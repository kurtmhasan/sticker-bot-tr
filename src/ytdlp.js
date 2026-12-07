import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BotError } from './errors.js';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_BYTES = 30 * 1024 * 1024;
const TOO_BIG_MESSAGE = 'Bu medya çok büyük, çıkartma yapamıyorum.';

// Plain stickers are silent, so take one video stream (no audio merge), ≤720p.
// Prefer H.264: cheapest to decode on the 1-core server.
const FORMAT = 'bv*[height<=?720][vcodec^=avc]/bv*[height<=?720]/b[height<=?720]/bv*/b';
// Sound stickers (!ses) need the audio too: same video choice plus the best
// audio, merged into one file by ffmpeg.
const FORMAT_WITH_AUDIO =
  'bv*[height<=?720][vcodec^=avc]+ba/bv*[height<=?720]+ba/b[height<=?720]/bv*+ba/b';

/** Last few non-empty lines of yt-dlp output, for one concise log line. */
function tail(text, lines = 3) {
  return String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-lines)
    .join(' | ')
    .slice(0, 500);
}

let warnedMissingCookies = false;

/**
 * Copy the cookies file into workDir and return the yt-dlp args for it.
 * A configured but missing file is logged once and skipped.
 * @param {string | undefined} cookiesFile
 * @param {string} workDir
 * @returns {Promise<string[]>}
 */
async function prepareCookies(cookiesFile, workDir) {
  if (!cookiesFile) return [];
  const copy = join(workDir, 'cookies.txt');
  try {
    await copyFile(cookiesFile, copy);
  } catch (err) {
    if (!warnedMissingCookies) {
      warnedMissingCookies = true;
      console.warn(`[StickerBot] YTDLP_COOKIES okunamadı (${cookiesFile}): ${err.code || err.message}. Çerezsiz devam ediliyor.`);
    }
    return [];
  }
  return ['--cookies', copy];
}

/**
 * Download a single video stream with yt-dlp.
 * Throws BotError when the file is too big; any other failure is logged
 * (platform + stderr tail) and thrown as a plain Error for the caller to wrap.
 * @param {string} url
 * cookiesFile (optional): Netscape cookies.txt of a throwaway account, for
 * sites that block server IPs (YouTube: "Sign in to confirm you're not a bot").
 * yt-dlp writes the cookie jar back when it exits, so it gets a private copy:
 * the original can stay read-only and parallel downloads never clash.
 * @param {{
 *   ytdlpPath?: string,
 *   maxBytes?: number,
 *   platform?: string,
 *   withAudio?: boolean,
 *   cookiesFile?: string,
 * }} [options]
 * @returns {Promise<Array<{ kind: 'video', buffer: Buffer, ext: string }>>}
 */
export async function downloadWithYtDlp(url, options = {}) {
  const ytdlpPath = options.ytdlpPath || 'yt-dlp';
  const maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
  const platform = options.platform || 'link';
  const formatArgs = options.withAudio
    ? ['-f', FORMAT_WITH_AUDIO, '--merge-output-format', 'mp4']
    : ['-f', FORMAT];
  const workDir = await mkdtemp(join(tmpdir(), 'wsb-ytdlp-'));
  let output = '';
  try {
    const cookieArgs = await prepareCookies(options.cookiesFile, workDir);
    try {
      const { stdout, stderr } = await execFileAsync(ytdlpPath, [
        '--no-playlist',
        '--no-progress',
        '--js-runtimes', 'node',
        '--max-filesize', String(maxBytes),
        ...formatArgs,
        ...cookieArgs,
        '-o', join(workDir, 'media.%(ext)s'),
        url,
      ], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
      output = `${stdout}\n${stderr}`;
    } catch (err) {
      const reason = err.killed ? 'timeout' : tail(err.stderr) || err.message;
      console.error(`[StickerBot] yt-dlp failed (${platform}): ${reason}`);
      throw err;
    }

    const files = (await readdir(workDir)).filter(
      (name) => name.startsWith('media.') && !name.endsWith('.part') && !name.endsWith('.ytdl'),
    );
    if (files.length === 0) {
      // --max-filesize makes yt-dlp skip the download but still exit 0.
      if (/max-filesize/i.test(output)) throw new BotError(TOO_BIG_MESSAGE);
      console.error(`[StickerBot] yt-dlp wrote no file (${platform}): ${tail(output)}`);
      throw new Error('yt-dlp wrote no file');
    }

    const filePath = join(workDir, files[0]);
    if ((await stat(filePath)).size > maxBytes) throw new BotError(TOO_BIG_MESSAGE);
    const buffer = await readFile(filePath);
    const ext = files[0].slice('media.'.length) || 'mp4';
    return [{ kind: 'video', buffer, ext }];
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
