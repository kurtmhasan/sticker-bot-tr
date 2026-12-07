import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import webp from 'node-webpmux';
import { BotError } from '../src/errors.js';
import { convertToSoundSticker, convertToSticker } from '../src/stickerConverter.js';
import { extractXStatusUrl } from '../src/xExtractor.js';

const execFileAsync = promisify(execFile);

test('extractXStatusUrl parses x.com and twitter.com status links', () => {
  const x = extractXStatusUrl('Mira esto https://x.com/usuario_1/status/1234567890?s=20');
  assert.deepEqual(x, {
    url: 'https://x.com/usuario_1/status/1234567890',
    user: 'usuario_1',
    statusId: '1234567890',
  });

  const tw = extractXStatusUrl('https://twitter.com/jack/status/20');
  assert.equal(tw?.statusId, '20');
  assert.equal(extractXStatusUrl('https://google.com'), null);
});

test('convertToSticker creates 512x512 transparent-padded static WebP with dcss EXIF', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-img-'));
  try {
    const samplePng = join(workDir, 'rect.png');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=800x400:d=1',
      '-frames:v',
      '1',
      samplePng,
    ]);
    const inputBuf = await readFile(samplePng);
    const stickerBuf = await convertToSticker(inputBuf, {
      isAnimated: false,
      ext: 'png',
      packName: 'dcss-stickers',
      author: 'dcss',
    });

    assert.ok(stickerBuf.length > 0 && stickerBuf.length <= 100 * 1024);

    const img = new webp.Image();
    await img.load(stickerBuf);
    assert.equal(img.width, 512);
    assert.equal(img.height, 512);

    const exifText = img.exif.toString('utf8');
    assert.ok(exifText.includes('dcss-stickers'));
    assert.ok(exifText.includes('dcss'));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('convertToSticker creates animated WebP under 500KB with EXIF', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-vid-'));
  try {
    const sampleMp4 = join(workDir, 'clip.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=640x360:rate=15',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      sampleMp4,
    ]);
    const inputBuf = await readFile(sampleMp4);
    const stickerBuf = await convertToSticker(inputBuf, {
      isAnimated: true,
      ext: 'mp4',
      packName: 'dcss-stickers',
      author: 'dcss',
      maxVideoSeconds: 8,
    });

    assert.ok(stickerBuf.length > 0 && stickerBuf.length <= 500 * 1024);

    const img = new webp.Image();
    await img.load(stickerBuf);
    assert.equal(img.width, 512);
    assert.equal(img.height, 512);
    assert.ok(img.hasAnim);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

/** Make a small lavfi test clip and return its bytes. */
async function makeClip(workDir, name, seconds, extraArgs = []) {
  const path = join(workDir, name);
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${seconds}:size=160x120:rate=15`,
    ...extraArgs,
    path,
  ]);
  return readFile(path);
}

async function frameCount(stickerBuf) {
  const img = new webp.Image();
  await img.load(stickerBuf);
  return img.hasAnim ? img.frames.length : 1;
}

test('convertToSticker startSeconds skips the beginning of a video', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-ss-'));
  try {
    const clip = await makeClip(workDir, 'clip.mp4', 4, ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    const full = await frameCount(await convertToSticker(clip, { isAnimated: true, ext: 'mp4' }));
    const late = await frameCount(await convertToSticker(clip, { isAnimated: true, ext: 'mp4', startSeconds: 2 }));
    assert.ok(full >= 55, `full clip frames: ${full}`);
    assert.ok(late > 0 && late <= full - 20, `frames from 2s: ${late} (full ${full})`);

    await assert.rejects(
      convertToSticker(clip, { isAnimated: true, ext: 'mp4', startSeconds: 10 }),
      BotError,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('convertToSticker startSeconds works on GIF input', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-gif-'));
  try {
    const gif = await makeClip(workDir, 'clip.gif', 3);
    const late = await frameCount(await convertToSticker(gif, { isAnimated: true, ext: 'gif', startSeconds: 1 }));
    assert.ok(late > 0 && late < 40, `gif frames from 1s: ${late}`);

    await assert.rejects(
      convertToSticker(gif, { isAnimated: true, ext: 'gif', startSeconds: 5 }),
      BotError,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

/** codec, channels, sample rate and duration of an audio buffer, via ffprobe. */
async function probeAudio(workDir, audio) {
  const path = join(workDir, 'probe.ogg');
  await writeFile(path, audio);
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,codec_name,channels,sample_rate:format=duration',
    '-of',
    'json',
    path,
  ]);
  const info = JSON.parse(stdout);
  return { streams: info.streams, duration: Number(info.format.duration) };
}

test('convertToSoundSticker returns the sticker plus the clip sound as mono 48 kHz Ogg Opus', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-sound-'));
  try {
    const clip = await makeClip(workDir, 'clip.mp4', 3, [
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-shortest',
    ]);
    const made = await convertToSoundSticker(clip, { ext: 'mp4', startSeconds: 1 });

    assert.ok((await frameCount(made.sticker)) > 1, 'sticker is animated');
    assert.ok(Math.abs(made.seconds - 2) < 0.2, `clip seconds: ${made.seconds}`);
    assert.equal(made.audio.subarray(0, 4).toString('latin1'), 'OggS');

    const { streams, duration } = await probeAudio(workDir, made.audio);
    assert.equal(streams.length, 1, 'only one audio stream, no video/cover art');
    assert.equal(streams[0].codec_name, 'opus');
    assert.equal(streams[0].channels, 1);
    assert.equal(streams[0].sample_rate, '48000');
    assert.ok(Math.abs(duration - made.seconds) < 0.2, `audio ${duration}s vs clip ${made.seconds}s`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('convertToSoundSticker gives audio=null for a silent video', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-test-silent-'));
  try {
    const clip = await makeClip(workDir, 'clip.mp4', 2, ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    const made = await convertToSoundSticker(clip, { ext: 'mp4' });
    assert.equal(made.audio, null);
    assert.ok((await frameCount(made.sticker)) > 1);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
