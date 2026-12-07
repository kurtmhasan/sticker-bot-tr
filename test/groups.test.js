import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveRequest } from '../src/bot.js';

const GROUP = { isGroup: true, cutoutEnabled: true };
const DM = { isGroup: false, cutoutEnabled: true };

const TIKTOK = 'https://vm.tiktok.com/ZMabc123/';
const SHORTS = 'https://youtube.com/shorts/abcDEF12345';
const REEL = 'https://www.instagram.com/reel/C1a2B3c4D5e/';

/** Run resolveRequest on a message the way handleMessage does. */
function resolve(message, options, remoteJid = options.isGroup ? '123@g.us' : '905551112233@s.whatsapp.net') {
  const msg = { key: { remoteJid, id: 'MSG', participant: '905550000000@s.whatsapp.net' }, message };
  return resolveRequest(msg, message, options);
}

/** A text message written as a reply ("Yanıtla") to `quotedMessage`. */
function reply(text, quotedMessage) {
  return {
    extendedTextMessage: {
      text,
      contextInfo: {
        stanzaId: 'QUOTED',
        participant: '905551112233@s.whatsapp.net',
        quotedMessage,
      },
    },
  };
}

test('group: media and links without a command are left alone', () => {
  assert.equal(resolve({ imageMessage: { mimetype: 'image/jpeg' } }, GROUP), null);
  assert.equal(resolve({ videoMessage: { caption: 'çok iyi 0:42' } }, GROUP), null);
  assert.equal(resolve({ conversation: REEL }, GROUP), null);
  assert.equal(resolve({ conversation: 'https://x.com/user/status/123' }, GROUP), null);
  assert.equal(resolve({ conversation: 'selam' }, GROUP), null);
  // A reply without a command is just chat, even if it quotes a video.
  assert.equal(resolve(reply('haha', { videoMessage: {} }), GROUP), null);
});

test('group: !s in the caption converts that media (case-insensitive)', () => {
  const req = resolve({ imageMessage: { caption: '!S' } }, GROUP);
  assert.equal(req.mediaSpec.type, 'media');
  assert.equal(req.mediaSpec.isAnimated, false);
  assert.equal(req.cut, false);
  assert.equal(req.startSeconds, 0);

  const video = resolve({ videoMessage: { caption: '!s 0:42' } }, GROUP);
  assert.equal(video.mediaSpec.isAnimated, true);
  assert.equal(video.startSeconds, 42);
});

test('group: !s next to a link, with an optional start time', () => {
  const shorts = resolve({ conversation: `!s ${SHORTS} 1:05` }, GROUP);
  assert.equal(shorts.mediaSpec.type, 'video-url');
  assert.equal(shorts.mediaSpec.link.platform, 'youtube');
  assert.equal(shorts.startSeconds, 65);

  const x = resolve({ conversation: '!s https://x.com/user/status/123 0:05' }, GROUP);
  assert.equal(x.mediaSpec.type, 'x-url');
  assert.equal(x.startSeconds, 5);
});

test('group: !s as a reply converts the quoted media or link', () => {
  const video = resolve(reply('!s', { videoMessage: { mimetype: 'video/mp4' } }), GROUP);
  assert.equal(video.mediaSpec.type, 'media');
  assert.equal(video.sourceMsg.key.id, 'QUOTED');
  assert.ok(video.sourceContent.videoMessage);
  assert.equal(video.startSeconds, 0);

  const tiktok = resolve(reply('!s 0:42', { conversation: `bak ${TIKTOK}` }), GROUP);
  assert.equal(tiktok.mediaSpec.type, 'video-url');
  assert.equal(tiktok.mediaSpec.link.platform, 'tiktok');
  assert.equal(tiktok.startSeconds, 42);

  // No time in the reply: a time written next to the quoted link is used.
  const reel = resolve(reply('!s', { conversation: `${REEL} 0:10` }), GROUP);
  assert.equal(reel.mediaSpec.link.platform, 'instagram');
  assert.equal(reel.startSeconds, 10);
});

test('group: !s with nothing to convert asks for media', () => {
  assert.deepEqual(resolve({ conversation: '!s' }, GROUP), { needSource: true });
  assert.deepEqual(resolve(reply('!s', { conversation: 'selam' }), GROUP), { needSource: true });
});

test('group: !kes works in the caption and as a reply', () => {
  assert.equal(resolve({ imageMessage: { caption: '!kes' } }, GROUP).cut, true);
  assert.equal(resolve(reply('!KES', { imageMessage: {} }), GROUP).cut, true);
  // Feature switched off: still a command, converted without cutting.
  const off = resolve({ imageMessage: { caption: '!kes' } }, { ...GROUP, cutoutEnabled: false });
  assert.equal(off.cut, false);
  assert.equal(off.mediaSpec.type, 'media');
});

test('group: !ses asks for a sound sticker, in the caption, next to a link or as a reply', () => {
  const video = resolve({ videoMessage: { caption: '!SES 0:03' } }, GROUP);
  assert.equal(video.sound, true);
  assert.equal(video.cut, false);
  assert.equal(video.startSeconds, 3);

  const link = resolve({ conversation: `!ses ${TIKTOK}` }, GROUP);
  assert.equal(link.sound, true);
  assert.equal(link.mediaSpec.link.platform, 'tiktok');

  assert.equal(resolve(reply('!ses', { videoMessage: {} }), GROUP).sound, true);
  assert.deepEqual(resolve({ conversation: '!ses' }, GROUP), { needSource: true });
  assert.equal(resolve({ videoMessage: { caption: '!s' } }, GROUP).sound, false);
});

test('private chat: everything converts automatically, as before', () => {
  assert.equal(resolve({ imageMessage: {} }, DM).mediaSpec.type, 'media');
  assert.equal(resolve({ videoMessage: {} }, DM).mediaSpec.isAnimated, true);

  const link = resolve({ conversation: `${TIKTOK} 0:42` }, DM);
  assert.equal(link.mediaSpec.link.platform, 'tiktok');
  assert.equal(link.startSeconds, 42);

  assert.equal(resolve({ conversation: 'selam' }, DM), null);
  assert.equal(resolve({ imageMessage: { caption: '!kes' } }, DM).cut, true);
  assert.equal(resolve({ videoMessage: {} }, DM).sound, false);
  assert.equal(resolve({ videoMessage: { caption: '!ses' } }, DM).sound, true);
});
