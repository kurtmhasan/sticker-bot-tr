/**
 * Sending stickers with sound ("sound stickers", WhatsApp Nov 2026).
 *
 * A sound sticker is two uploads (an animated WebP and an Ogg Opus track)
 * linked in one message. The audio is NOT inside the .webp:
 *
 *   Message
 *    └─ 134  sound sticker wrapper (FutureProofMessage)
 *         └─ 1  Message
 *              └─ 26  StickerMessage (animated WebP)
 *                   └─ 26  AudioMessage (Ogg Opus + streamingSidecar)
 *
 * Fields 134 and StickerMessage.26 are missing from the protobuf in Baileys
 * 7.0.0-rc14 (WhiskeySockets/Baileys#2932), so their bytes are built here and
 * appended by a wrapped proto.Message.encode. The layout comes from community
 * reverse engineering (same approach as coelhobugado/whatsapp-figurinhas-com-som,
 * MIT) and may change with future WhatsApp versions. Remove this file once
 * Baileys ships the fields.
 */
import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  generateWAMessageFromContent,
  getMediaKeys,
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';

const FIELD_STICKER = 26; // Message.stickerMessage
const FIELD_STICKER_AUDIO = 26; // StickerMessage.<audio>, missing from Baileys' proto
const FIELD_SOUND_WRAPPER = 134; // Message.<sound sticker wrapper>, missing from Baileys' proto
const FIELD_FUTURE_PROOF_MESSAGE = 1;
const SIDECAR_CHUNK = 64 * 1024;
// Plain "audio/ogg" shows the sticker but never plays the sound.
const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

/**
 * Marks a Message object that must go out as a sound sticker; the value is the
 * prebuilt field-134 bytes. A Symbol survives the `{ ...message }` copies
 * Baileys makes (groups, retries) and protobufjs ignores it, so it never leaks
 * into other messages.
 */
export const SOUND_STICKER_BYTES = Symbol.for('whatsapp-sticker-bot.sound-sticker');

/** @param {number} value */
function varint(value) {
  const bytes = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest) byte |= 0x80;
    bytes.push(byte);
  } while (rest);
  return Buffer.from(bytes);
}

/** Length-delimited protobuf field (wire type 2). */
function lengthField(field, payload) {
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

/**
 * Bytes of the field-134 wrapper: 1 → 26 (sticker + its field 26 audio).
 * @param {import('@whiskeysockets/baileys').proto.Message.IStickerMessage} sticker
 * @param {import('@whiskeysockets/baileys').proto.Message.IAudioMessage} audio
 * @returns {Buffer}
 */
export function buildSoundStickerWrapper(sticker, audio) {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(sticker).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audio).finish()),
  ]);
  return lengthField(FIELD_FUTURE_PROOF_MESSAGE, lengthField(FIELD_STICKER, stickerBytes));
}

let encoderInstalled = false;

/**
 * Wrap proto.Message.encode: a marked message goes out with the field-134
 * wrapper instead of its plain stickerMessage; every other message is encoded
 * exactly as before. Baileys also encodes the copy for our own other devices
 * (deviceSentMessage) through this function, so that copy has sound too.
 */
export function installSoundStickerEncoder() {
  if (encoderInstalled) return;
  const original = proto.Message.encode;
  proto.Message.encode = function encode(message, writer) {
    const wrapper = message?.[SOUND_STICKER_BYTES];
    if (!wrapper) return original.call(proto.Message, message, writer);
    // stickerMessage stays on the object only so Baileys tags the stanza mediatype="sticker".
    const { stickerMessage: _onlyForBaileys, ...rest } = message;
    const out = original.call(proto.Message, rest, writer);
    out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper);
    return out;
  };
  encoderInstalled = true;
}

/**
 * streamingSidecar of the audio (Baileys doesn't make one for uploads): a
 * 10-byte HMAC-SHA256 per 64 KiB block of the encrypted file, each chained to
 * the 16 bytes before it (the IV for the first block). Re-encrypts with the
 * upload's mediaKey and checks the hash before trusting the result.
 * @param {Buffer} audio plain Ogg file
 * @param {Uint8Array} mediaKey
 * @param {Uint8Array} fileEncSha256
 * @returns {Promise<Buffer>}
 */
export async function createStreamingSidecar(audio, mediaKey, fileEncSha256) {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const hash = createHash('sha256').update(encrypted).update(mac).digest();
  const expected = Buffer.from(fileEncSha256);
  if (hash.length !== expected.length || !timingSafeEqual(hash, expected)) {
    throw new Error('re-encrypted sticker audio does not match the upload');
  }
  const parts = [];
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
    parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

/**
 * Upload both files and send them as one sound sticker.
 * @param {ReturnType<typeof import('@whiskeysockets/baileys').default>} sock
 * @param {string} jid
 * @param {{ sticker: Buffer, audio: Buffer, seconds: number }} media
 * @param {{ quoted?: import('@whiskeysockets/baileys').proto.IWebMessageInfo, logger?: unknown }} [options]
 */
export async function sendSoundSticker(sock, jid, { sticker, audio, seconds }, { quoted, logger } = {}) {
  if (!sock.user?.id) throw new Error('socket is not logged in yet');
  installSoundStickerEncoder();

  const uploadOptions = { upload: sock.waUploadToServer, logger, mediaUploadTimeoutMs: 60_000 };
  const [visual, sound] = await Promise.all([
    prepareWAMessageMedia({ sticker, isAnimated: true, width: 512, height: 512 }, uploadOptions),
    prepareWAMessageMedia(
      { audio, mimetype: AUDIO_MIMETYPE, seconds: Math.max(1, Math.ceil(seconds)) },
      uploadOptions,
    ),
  ]);
  const audioMessage = sound.audioMessage;
  if (!visual.stickerMessage || !audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
    throw new Error('could not prepare the sound sticker media');
  }
  audioMessage.streamingSidecar = await createStreamingSidecar(
    audio,
    audioMessage.mediaKey,
    audioMessage.fileEncSha256,
  );

  const message = generateWAMessageFromContent(jid, visual, { userJid: sock.user.id, quoted });
  const content = message.message;
  content.stickerMessage.isAnimated = true;
  content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(content.stickerMessage, audioMessage);
  await sock.relayMessage(jid, content, { messageId: message.key.id });
}
