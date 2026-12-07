import { BotError } from './errors.js';
import { downloadWithYtDlp } from './ytdlp.js';

// Each pattern maps a match to a clean URL (no tracking query) that yt-dlp accepts.
const PATTERNS = [
  {
    platform: 'instagram',
    // instagram.com/reel/ID, /reels/ID, /p/ID, /tv/ID (optionally /<user>/reel/ID)
    regex: /https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:(?!share\/)[A-Za-z0-9_.]+\/)?(reels?(?!\/audio\/)|p|tv)\/([A-Za-z0-9_-]+)/i,
    toUrl: (m) => `https://www.instagram.com/${m[1].toLowerCase()}/${m[2]}/`,
  },
  {
    platform: 'youtube',
    // Shorts only; watch / youtu.be links are out of scope
    regex: /https?:\/\/(?:www\.|m\.)?youtube\.com\/shorts\/([A-Za-z0-9_-]+)/i,
    toUrl: (m) => `https://www.youtube.com/shorts/${m[1]}`,
  },
  {
    platform: 'tiktok',
    regex: /https?:\/\/(?:www\.|m\.)?tiktok\.com\/@([\w.-]+)\/video\/(\d+)/i,
    toUrl: (m) => `https://www.tiktok.com/@${m[1]}/video/${m[2]}`,
  },
  {
    platform: 'tiktok',
    // Old mobile form; yt-dlp only knows www.tiktok.com/@/video/ID for it
    regex: /https?:\/\/m\.tiktok\.com\/v\/(\d+)/i,
    toUrl: (m) => `https://www.tiktok.com/@/video/${m[1]}`,
  },
  {
    platform: 'tiktok',
    // App share links: vm./vt. short links and www.tiktok.com/t/CODE (yt-dlp follows the redirect)
    regex: /https?:\/\/(?:(vm|vt)\.tiktok\.com|(?:www\.)?tiktok\.com\/t)\/([A-Za-z0-9]+)/i,
    toUrl: (m) => (m[1]
      ? `https://${m[1].toLowerCase()}.tiktok.com/${m[2]}/`
      : `https://www.tiktok.com/t/${m[2]}/`),
  },
];

/**
 * Find the first Instagram / YouTube Shorts / TikTok video link in text.
 * @param {string} text
 * @returns {{ platform: 'instagram' | 'youtube' | 'tiktok', url: string } | null}
 */
export function extractVideoLink(text) {
  if (!text) return null;
  let best = null;
  for (const { platform, regex, toUrl } of PATTERNS) {
    const m = text.match(regex);
    if (m && (!best || m.index < best.index)) {
      best = { index: m.index, platform, url: toUrl(m) };
    }
  }
  return best && { platform: best.platform, url: best.url };
}

/**
 * Download the video behind a link found by extractVideoLink (via yt-dlp).
 * @param {{ platform: string, url: string }} link
 * @param {{ ytdlpPath?: string, maxBytes?: number, withAudio?: boolean, cookiesFile?: string }} [options]
 * @returns {Promise<Array<{ kind: 'video', buffer: Buffer, ext: string }>>}
 */
export async function fetchVideoFromLink(link, { ytdlpPath, maxBytes, withAudio, cookiesFile } = {}) {
  if (!link?.url) {
    throw new BotError('Geçerli bir Instagram, YouTube Shorts ya da TikTok linki bulamadım.');
  }
  try {
    return await downloadWithYtDlp(link.url, {
      ytdlpPath,
      maxBytes,
      withAudio,
      cookiesFile,
      platform: link.platform,
    });
  } catch (err) {
    if (err instanceof BotError) throw err;
    throw new BotError(
      'Bu linkten video indiremedim. Gönderi gizli/silinmiş olabilir, video içermiyor olabilir ya da site sunucumuzu engelliyor olabilir.',
    );
  }
}
