import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import webp from 'node-webpmux';
import { BotError } from './errors.js';

const execFileAsync = promisify(execFile);

const STATIC_LIMIT_BYTES = 100 * 1024;
const ANIMATED_LIMIT_BYTES = 500 * 1024;
// Kill ffmpeg if it hangs so one bad file can't block the bot / hog the CPU.
const FFMPEG_OPTS = { timeout: 90_000 };
const START_TOO_LATE_TEXT =
  'Video o kadar uzun değil: başlangıç zamanı videonun süresini aşıyor.';
// Sound sticker audio above ~1 MB is shown but never plays (community tests).
const SOUND_LIMIT_BYTES = 950 * 1000;

/**
 * Read a media file's duration in seconds with ffprobe.
 * @param {string} path
 * @returns {Promise<number | null>} null when ffprobe can't tell
 */
async function probeDuration(path) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      path,
    ], FFMPEG_OPTS);
    const seconds = Number.parseFloat(stdout);
    return Number.isFinite(seconds) ? seconds : null;
  } catch {
    return null;
  }
}

/**
 * True when the file has at least one audio stream.
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function probeHasAudio(path) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=index',
      '-of',
      'csv=p=0',
      path,
    ], FFMPEG_OPTS);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Build WhatsApp-compatible EXIF metadata buffer for stickers.
 * @param {string} packName
 * @param {string} author
 * @returns {Buffer}
 */
export function buildExifBuffer(packName, author) {
  const json = {
    'sticker-pack-id': 'com.dcss.whatsapp.stickerbot',
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis: ['✨'],
  };

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const exif = Buffer.concat([exifAttr, jsonBuf]);
  exif.writeUIntLE(jsonBuf.length, 14, 4);
  return exif;
}

/**
 * Attach WhatsApp EXIF metadata to a WebP buffer.
 * @param {Buffer} webpBuffer
 * @param {string} packName
 * @param {string} author
 * @returns {Promise<Buffer>}
 */
export async function attachExif(webpBuffer, packName, author) {
  const img = new webp.Image();
  await img.load(webpBuffer);
  img.exif = buildExifBuffer(packName, author);
  return img.save(null);
}

/**
 * Build the FFmpeg video/image filter that preserves aspect ratio with
 * 100% transparent borders inside a 512x512 canvas.
 * @param {number | null} fps
 * @returns {string}
 */
function buildTransparentContainFilter(fps = null) {
  const parts = [];
  if (fps) {
    parts.push(`fps=${fps}`);
  }
  parts.push(
    'scale=512:512:force_original_aspect_ratio=decrease',
    'format=rgba',
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0',
    'format=yuva420p',
  );
  return parts.join(',');
}

/**
 * Encode a video/GIF into an animated 512x512 WebP that fits the sticker limit,
 * trying smaller frame rates and shorter clips until it does.
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {{ maxVideoSeconds: number, startSeconds: number }} options
 * @returns {Promise<{ webpBuffer: Buffer, seconds: number }>} seconds = clip length used
 */
async function encodeAnimated(inputPath, outputPath, { maxVideoSeconds, startSeconds }) {
  // Probe once: fail fast when the start is past the end, and know the real clip length.
  const total = await probeDuration(inputPath);
  if (startSeconds > 0 && total !== null && startSeconds >= total) {
    throw new BotError(START_TOO_LATE_TEXT);
  }
  const passes = [
    { fps: 15, quality: 60, duration: maxVideoSeconds },
    { fps: 12, quality: 40, duration: Math.min(maxVideoSeconds, 6) },
    { fps: 10, quality: 25, duration: Math.min(maxVideoSeconds, 5) },
  ];
  let webpBuffer;
  let usedDuration = passes[passes.length - 1].duration;
  for (const pass of passes) {
    await execFileAsync('ffmpeg', [
      '-y',
      '-ss',
      String(startSeconds),
      '-t',
      String(pass.duration),
      '-i',
      inputPath,
      '-vf',
      buildTransparentContainFilter(pass.fps),
      '-vcodec',
      'libwebp',
      '-loop',
      '0',
      '-preset',
      'default',
      '-an',
      '-vsync',
      '0',
      '-q:v',
      String(pass.quality),
      outputPath,
    ], FFMPEG_OPTS);
    webpBuffer = await readFile(outputPath);
    // ffmpeg exits 0 with an empty file when seeking past the end.
    if (webpBuffer.length === 0) {
      if (startSeconds > 0) throw new BotError(START_TOO_LATE_TEXT);
      throw new Error('ffmpeg produced an empty sticker');
    }
    if (webpBuffer.length <= ANIMATED_LIMIT_BYTES) {
      usedDuration = pass.duration;
      break;
    }
  }
  const left = total === null ? usedDuration : total - startSeconds;
  return { webpBuffer, seconds: Math.min(usedDuration, left) };
}

/**
 * Convert an image, GIF, or video buffer into a 512x512 WhatsApp WebP sticker
 * with transparent padding and EXIF pack/author metadata.
 * @param {Buffer} inputBuffer
 * @param {{
 *   isAnimated: boolean,
 *   ext?: string,
 *   packName?: string,
 *   author?: string,
 *   maxVideoSeconds?: number,
 *   startSeconds?: number,
 * }} options
 * @returns {Promise<Buffer>}
 */
export async function convertToSticker(inputBuffer, options) {
  const {
    isAnimated,
    ext = isAnimated ? 'mp4' : 'png',
    packName = 'dcss-stickers',
    author = 'dcss',
    maxVideoSeconds = 8,
    startSeconds = 0,
  } = options;

  const workDir = await mkdtemp(join(tmpdir(), 'wsb-conv-'));
  const inputPath = join(workDir, `input.${ext}`);
  const outputPath = join(workDir, 'output.webp');

  try {
    await writeFile(inputPath, inputBuffer);

    let webpBuffer;
    if (!isAnimated) {
      const qualities = [80, 55, 35];
      for (const quality of qualities) {
        await execFileAsync('ffmpeg', [
          '-y',
          '-i',
          inputPath,
          '-vf',
          buildTransparentContainFilter(null),
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-compression_level',
          '6',
          '-q:v',
          String(quality),
          outputPath,
        ], FFMPEG_OPTS);
        webpBuffer = await readFile(outputPath);
        if (webpBuffer.length <= STATIC_LIMIT_BYTES) break;
      }
    } else {
      ({ webpBuffer } = await encodeAnimated(inputPath, outputPath, {
        maxVideoSeconds,
        startSeconds,
      }));
    }

    return attachExif(webpBuffer, packName, author);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Cut the clip's own sound for a sound sticker: Ogg Opus, mono, 48 kHz (the
 * voice-note format every WhatsApp client plays), with short fades so the loop
 * doesn't click. aresample first_pts=0 makes the Ogg start at zero: some phones
 * refuse audio that starts shifted ("Couldn't play sticker sound").
 * @param {string} inputPath
 * @param {string} outputPath
 * @param {{ startSeconds: number, seconds: number }} clip
 * @returns {Promise<Buffer>}
 */
async function extractStickerAudio(inputPath, outputPath, { startSeconds, seconds }) {
  const fadeOutStart = Math.max(0, seconds - 0.12).toFixed(3);
  await execFileAsync('ffmpeg', [
    '-y',
    '-ss',
    String(startSeconds),
    '-t',
    seconds.toFixed(3),
    '-i',
    inputPath,
    // Only the first audio stream: no cover art / video sneaking into the Ogg.
    '-map',
    '0:a:0',
    '-vn',
    '-sn',
    '-dn',
    '-ac',
    '1',
    '-ar',
    '48000',
    '-af',
    `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${fadeOutStart}:d=0.12`,
    '-c:a',
    'libopus',
    '-b:a',
    '64k',
    '-application',
    'audio',
    '-map_metadata',
    '-1',
    '-f',
    'ogg',
    outputPath,
  ], FFMPEG_OPTS);
  const audio = await readFile(outputPath);
  if (audio.length === 0) throw new Error('ffmpeg produced empty sticker audio');
  if (audio.length > SOUND_LIMIT_BYTES) throw new Error('sticker audio is too large');
  return audio;
}

/**
 * Turn a video into an animated sticker plus the matching part of its sound.
 * When the video has no sound, `audio` is null and only the sticker is made.
 * @param {Buffer} inputBuffer
 * @param {{
 *   ext?: string,
 *   packName?: string,
 *   author?: string,
 *   maxVideoSeconds?: number,
 *   startSeconds?: number,
 * }} options
 * @returns {Promise<{ sticker: Buffer, audio: Buffer | null, seconds: number }>}
 *   seconds = length of the clip (and of the audio)
 */
export async function convertToSoundSticker(inputBuffer, options = {}) {
  const {
    ext = 'mp4',
    packName = 'dcss-stickers',
    author = 'dcss',
    maxVideoSeconds = 8,
    startSeconds = 0,
  } = options;

  const workDir = await mkdtemp(join(tmpdir(), 'wsb-sound-'));
  const inputPath = join(workDir, `input.${ext}`);
  try {
    await writeFile(inputPath, inputBuffer);
    const { webpBuffer, seconds } = await encodeAnimated(inputPath, join(workDir, 'output.webp'), {
      maxVideoSeconds,
      startSeconds,
    });
    const audio = (await probeHasAudio(inputPath))
      ? await extractStickerAudio(inputPath, join(workDir, 'audio.ogg'), { startSeconds, seconds })
      : null;
    return { sticker: await attachExif(webpBuffer, packName, author), audio, seconds };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
