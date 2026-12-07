import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotError } from '../src/errors.js';
import { extractVideoLink, fetchVideoFromLink } from '../src/linkExtractor.js';

test('extractVideoLink matches Instagram links', () => {
  const cases = [
    ['https://www.instagram.com/reel/C1a2B3c4D5e/?igsh=MWx0dWZ4', 'https://www.instagram.com/reel/C1a2B3c4D5e/'],
    ['bak şuna https://instagram.com/reels/C1a2B3c4D5e çok iyi', 'https://www.instagram.com/reels/C1a2B3c4D5e/'],
    ['https://m.instagram.com/p/AbC_-123/', 'https://www.instagram.com/p/AbC_-123/'],
    ['http://www.instagram.com/tv/XyZ987', 'https://www.instagram.com/tv/XyZ987/'],
    ['https://www.instagram.com/some.user_1/reel/C1a2B3c4D5e/?utm_source=ig_web', 'https://www.instagram.com/reel/C1a2B3c4D5e/'],
  ];
  for (const [text, url] of cases) {
    assert.deepEqual(extractVideoLink(text), { platform: 'instagram', url }, text);
  }
});

test('extractVideoLink matches YouTube Shorts links only', () => {
  const cases = [
    ['https://youtube.com/shorts/dQw4w9WgXcQ?si=abc123', 'https://www.youtube.com/shorts/dQw4w9WgXcQ'],
    ['izle: https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://www.youtube.com/shorts/dQw4w9WgXcQ'],
    ['https://m.youtube.com/shorts/dQw4w9WgXcQ/', 'https://www.youtube.com/shorts/dQw4w9WgXcQ'],
  ];
  for (const [text, url] of cases) {
    assert.deepEqual(extractVideoLink(text), { platform: 'youtube', url }, text);
  }
});

test('extractVideoLink matches TikTok links', () => {
  const cases = [
    ['https://www.tiktok.com/@kul.lanici_1/video/7234567890123456789?is_from_webapp=1&sender_device=pc', 'https://www.tiktok.com/@kul.lanici_1/video/7234567890123456789'],
    ['https://tiktok.com/@user/video/7234567890123456789', 'https://www.tiktok.com/@user/video/7234567890123456789'],
    ['https://m.tiktok.com/v/7234567890123456789.html?u_code=x', 'https://www.tiktok.com/@/video/7234567890123456789'],
    ['https://m.tiktok.com/v/7234567890123456789', 'https://www.tiktok.com/@/video/7234567890123456789'],
    ['şuna bak https://vm.tiktok.com/ZMabc123/ haha', 'https://vm.tiktok.com/ZMabc123/'],
    ['https://vt.tiktok.com/ZSabc123', 'https://vt.tiktok.com/ZSabc123/'],
    ['https://www.tiktok.com/t/ZTabc123/?k=1', 'https://www.tiktok.com/t/ZTabc123/'],
  ];
  for (const [text, url] of cases) {
    assert.deepEqual(extractVideoLink(text), { platform: 'tiktok', url }, text);
  }
});

test('extractVideoLink ignores other links', () => {
  const cases = [
    '',
    undefined,
    'merhaba',
    'https://x.com/user/status/1234567890',
    'https://twitter.com/user/status/1234567890?s=20',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://www.instagram.com/someuser/',
    'https://www.instagram.com/reels/audio/123456/',
    'https://www.tiktok.com/@someuser',
    'https://www.tiktok.com/tag/funny',
    'https://example.com/reel/abc',
    'https://notinstagram.com/reel/abc',
    'https://google.com',
  ];
  for (const text of cases) {
    assert.equal(extractVideoLink(text), null, String(text));
  }
});

test('extractVideoLink returns the first link in the text', () => {
  const text = 'https://vm.tiktok.com/ZMabc123/ ve https://www.instagram.com/reel/C1a2B3c4D5e/';
  assert.equal(extractVideoLink(text).platform, 'tiktok');
});

// ---- downloader with a fake yt-dlp ----

/**
 * Create a fake yt-dlp script. It records its args, then behaves per `mode`.
 * @param {'ok' | 'fail' | 'big' | 'skip-big'} mode
 */
async function makeFakeYtDlp(mode) {
  const dir = await mkdtemp(join(tmpdir(), 'wsb-fake-ytdlp-'));
  const argsFile = join(dir, 'args.json');
  const script = join(dir, 'yt-dlp');
  await writeFile(script, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
const out = args[args.indexOf('-o') + 1];
const mode = ${JSON.stringify(mode)};
if (mode === 'fail') {
  process.stderr.write('[instagram] abc: Downloading webpage\\nERROR: [instagram] abc: Requested content is not available\\n');
  process.exit(1);
}
if (mode === 'skip-big') {
  process.stdout.write('[download] File is larger than max-filesize (999 bytes > 10 bytes). Aborting.\\n');
  process.exit(0);
}
const size = mode === 'big' ? 64 : 8;
fs.writeFileSync(out.replace('%(ext)s', 'webm'), Buffer.alloc(size, 7));
`);
  await chmod(script, 0o755);
  return { dir, script, argsFile };
}

async function ytdlpTempDirs() {
  return (await readdir(tmpdir())).filter((n) => n.startsWith('wsb-ytdlp-')).sort();
}

const LINK = { platform: 'instagram', url: 'https://www.instagram.com/reel/C1a2B3c4D5e/' };

test('fetchVideoFromLink returns the file yt-dlp wrote with its real ext', async () => {
  const fake = await makeFakeYtDlp('ok');
  const before = await ytdlpTempDirs();
  try {
    const result = await fetchVideoFromLink(LINK, { ytdlpPath: fake.script, maxBytes: 1024 });
    assert.equal(result.length, 1);
    assert.equal(result[0].kind, 'video');
    assert.equal(result[0].ext, 'webm');
    assert.deepEqual(result[0].buffer, Buffer.alloc(8, 7));

    const args = JSON.parse(await readFile(fake.argsFile, 'utf8'));
    assert.ok(args.includes('--no-playlist'));
    assert.ok(args.includes('--no-progress'));
    assert.equal(args[args.indexOf('--js-runtimes') + 1], 'node');
    assert.equal(args[args.indexOf('--max-filesize') + 1], '1024');
    assert.ok(!args.includes('--merge-output-format'));
    assert.equal(args.at(-1), LINK.url);

    assert.deepEqual(await ytdlpTempDirs(), before, 'temp dir removed');
  } finally {
    await rm(fake.dir, { recursive: true, force: true });
  }
});

test('fetchVideoFromLink throws BotError when yt-dlp fails', async () => {
  const fake = await makeFakeYtDlp('fail');
  const before = await ytdlpTempDirs();
  try {
    await assert.rejects(
      fetchVideoFromLink(LINK, { ytdlpPath: fake.script, maxBytes: 1024 }),
      (err) => err instanceof BotError && /indiremedim/.test(err.message),
    );
    assert.deepEqual(await ytdlpTempDirs(), before, 'temp dir removed');
  } finally {
    await rm(fake.dir, { recursive: true, force: true });
  }
});

test('fetchVideoFromLink throws BotError when the file is too big', async () => {
  for (const mode of ['big', 'skip-big']) {
    const fake = await makeFakeYtDlp(mode);
    const before = await ytdlpTempDirs();
    try {
      await assert.rejects(
        fetchVideoFromLink(LINK, { ytdlpPath: fake.script, maxBytes: 10 }),
        (err) => err instanceof BotError && /çok büyük/.test(err.message),
        mode,
      );
      assert.deepEqual(await ytdlpTempDirs(), before, 'temp dir removed');
    } finally {
      await rm(fake.dir, { recursive: true, force: true });
    }
  }
});

test('fetchVideoFromLink with withAudio asks yt-dlp for video+audio merged to mp4', async () => {
  const fake = await makeFakeYtDlp('ok');
  try {
    await fetchVideoFromLink(LINK, { ytdlpPath: fake.script, maxBytes: 1024, withAudio: true });
    const args = JSON.parse(await readFile(fake.argsFile, 'utf8'));
    assert.ok(args[args.indexOf('-f') + 1].startsWith('bv*[height<=?720][vcodec^=avc]+ba/'));
    assert.equal(args[args.indexOf('--merge-output-format') + 1], 'mp4');
  } finally {
    await rm(fake.dir, { recursive: true, force: true });
  }
});

test('fetchVideoFromLink passes a private copy of the cookies file to yt-dlp', async () => {
  const fake = await makeFakeYtDlp('ok');
  const cookiesFile = join(fake.dir, 'youtube.txt');
  await writeFile(cookiesFile, '# Netscape HTTP Cookie File\n');
  try {
    await fetchVideoFromLink(LINK, { ytdlpPath: fake.script, maxBytes: 1024, cookiesFile });
    const args = JSON.parse(await readFile(fake.argsFile, 'utf8'));
    const passed = args[args.indexOf('--cookies') + 1];
    assert.ok(args.includes('--cookies'));
    assert.notEqual(passed, cookiesFile, 'yt-dlp never writes to the original');
    assert.ok(passed.endsWith('cookies.txt'));

    // Configured but missing: download still runs, just without cookies.
    await fetchVideoFromLink(LINK, { ytdlpPath: fake.script, maxBytes: 1024, cookiesFile: join(fake.dir, 'yok.txt') });
    assert.ok(!JSON.parse(await readFile(fake.argsFile, 'utf8')).includes('--cookies'));
  } finally {
    await rm(fake.dir, { recursive: true, force: true });
  }
});
