import assert from 'node:assert/strict';
import test from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import protobuf from 'protobufjs/minimal.js';
import {
  SOUND_STICKER_BYTES,
  buildSoundStickerWrapper,
  installSoundStickerEncoder,
  sendSoundSticker,
} from '../src/soundSticker.js';

// Captured before the wrapper is installed, to prove other messages are untouched.
const originalEncode = proto.Message.encode;

/** Length-delimited fields of a protobuf message as [field number, bytes]. */
function fields(bytes) {
  const reader = protobuf.Reader.create(bytes);
  const out = [];
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if ((tag & 7) === 2) out.push([tag >>> 3, reader.bytes()]);
    else reader.skipType(tag & 7);
  }
  return out;
}
const field = (bytes, number) => fields(bytes).find(([n]) => n === number)?.[1];
const numbers = (bytes) => fields(bytes).map(([n]) => n);

/** Read 134 → 1 → 26 (sticker) → 26 (audio) out of an encoded Message. */
function readSoundSticker(bytes) {
  const stickerBytes = field(field(field(bytes, 134), 1), 26);
  return {
    sticker: proto.Message.StickerMessage.decode(stickerBytes),
    audio: proto.Message.AudioMessage.decode(field(stickerBytes, 26)),
  };
}

const STICKER = { mimetype: 'image/webp', isAnimated: true, fileLength: 1234, width: 512, height: 512 };
const AUDIO = { mimetype: 'audio/ogg; codecs=opus', seconds: 3, fileLength: 99 };

test('buildSoundStickerWrapper nests the audio inside the sticker', () => {
  const wrapper = buildSoundStickerWrapper(STICKER, AUDIO);
  const { sticker, audio } = readSoundSticker(originalEncode({}).uint32(134 * 8 + 2).bytes(wrapper).finish());
  assert.equal(sticker.isAnimated, true);
  assert.equal(sticker.width, 512);
  assert.equal(audio.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(audio.seconds, 3);
});

test('encoder: marked messages go out as field 134, everything else is unchanged', () => {
  installSoundStickerEncoder();
  installSoundStickerEncoder(); // idempotent

  const plain = { stickerMessage: STICKER, messageContextInfo: { messageSecret: Buffer.alloc(32, 1) } };
  assert.deepEqual(
    Buffer.from(proto.Message.encode(plain).finish()),
    Buffer.from(originalEncode.call(proto.Message, plain).finish()),
  );
  const text = { extendedTextMessage: { text: 'selam' } };
  assert.deepEqual(
    Buffer.from(proto.Message.encode(text).finish()),
    Buffer.from(originalEncode.call(proto.Message, text).finish()),
  );

  const marked = { ...plain, [SOUND_STICKER_BYTES]: buildSoundStickerWrapper(STICKER, AUDIO) };
  for (const message of [marked, { ...marked }]) {
    const bytes = proto.Message.encode(message).finish();
    assert.deepEqual(numbers(bytes), [35, 134], 'no plain stickerMessage (26), context kept');
    assert.equal(readSoundSticker(bytes).audio.seconds, 3);
  }

  // The copy Baileys sends to our own other devices keeps the sound too.
  const dsm = proto.Message.encode({
    deviceSentMessage: { destinationJid: '123@g.us', message: marked },
  }).finish();
  const inner = field(field(dsm, 31), 2);
  assert.deepEqual(numbers(inner), [35, 134]);
});

test('sendSoundSticker uploads both files and relays one sound sticker reply', async () => {
  const uploads = [];
  let relayed;
  const sock = {
    user: { id: '905550000000:1@s.whatsapp.net' },
    waUploadToServer: async (_path, { mediaType }) => {
      uploads.push(mediaType);
      return { mediaUrl: `https://mmg.whatsapp.net/${mediaType}`, directPath: `/v/${mediaType}` };
    },
    relayMessage: async (jid, content, options) => {
      relayed = { jid, content, options };
    },
  };
  const quoted = {
    key: { remoteJid: '123@g.us', id: 'Q1', participant: '905551112233@s.whatsapp.net' },
    message: { videoMessage: { caption: '!ses' } },
  };
  // Over 64 KiB so the sidecar has more than one block.
  const audio = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(70_000, 7)]);

  await sendSoundSticker(sock, '123@g.us', { sticker: Buffer.from('RIFF....WEBP'), audio, seconds: 2.4 }, { quoted });

  assert.deepEqual(uploads.sort(), ['audio', 'sticker']);
  assert.equal(relayed.jid, '123@g.us');
  assert.ok(relayed.options.messageId);
  // Baileys reads the plain field to tag the stanza mediatype="sticker".
  assert.ok(relayed.content.stickerMessage);

  const { sticker, audio: audioMessage } = readSoundSticker(proto.Message.encode(relayed.content).finish());
  assert.equal(sticker.isAnimated, true);
  assert.equal(sticker.contextInfo.stanzaId, 'Q1', 'sent as a reply');
  assert.equal(audioMessage.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(audioMessage.seconds, 3);
  assert.ok(!audioMessage.ptt);
  assert.equal(audioMessage.directPath, '/v/audio');
  // 70 004 bytes → 70 016 encrypted → 2 blocks × 10 bytes.
  assert.equal(audioMessage.streamingSidecar.length, 20);
});
