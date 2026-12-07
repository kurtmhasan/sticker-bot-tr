import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCommand, parseStartTime } from '../src/commands.js';

test('parseCommand recognizes !s and !kes only at the start', () => {
  assert.equal(parseCommand('!kes').name, 'kes');
  assert.equal(parseCommand('!KES lütfen').name, 'kes');
  assert.equal(parseCommand('  !s ').name, 's');
  assert.equal(parseCommand('!S').name, 's');
  assert.equal(parseCommand('!ses').name, 'ses');
  assert.equal(parseCommand('!SES https://vm.tiktok.com/ZM123/').name, 'ses');
  for (const text of ['!kesme', 'bunu !kes', '!sil', '!stop', '!id', '!sesli', '', undefined, null]) {
    assert.equal(parseCommand(text).name, null, String(text));
  }
});

test('parseCommand reads the start time next to a link', () => {
  assert.deepEqual(parseCommand('!s https://youtube.com/shorts/abc 0:42'), { name: 's', startSeconds: 42 });
  assert.deepEqual(parseCommand('!S https://x.com/a/status/123 1:05'), { name: 's', startSeconds: 65 });
  assert.deepEqual(parseCommand('!kes'), { name: 'kes', startSeconds: null });
  assert.deepEqual(parseCommand('!s'), { name: 's', startSeconds: null });
  assert.deepEqual(parseCommand('!ses 0:42'), { name: 'ses', startSeconds: 42 });
  assert.deepEqual(parseCommand('https://vm.tiktok.com/ZM123/ 0:42'), { name: null, startSeconds: 42 });
});

test('parseStartTime ignores digits inside links', () => {
  assert.equal(parseStartTime('!s https://youtu.be/abc?t=30'), null);
  assert.equal(parseStartTime('https://x.com/a/status/1234567890'), null);
  assert.equal(parseStartTime('www.youtube.com/watch?v=12 7'), 7);
  assert.equal(parseStartTime('!s 42'), 42);
});

test('parseStartTime accepts m:ss and h:mm:ss, rejects invalid times', () => {
  assert.equal(parseStartTime('1:02:03'), 3723);
  assert.equal(parseStartTime('12:30'), 750);
  assert.equal(parseStartTime('0:00'), 0);
  assert.equal(parseStartTime('1:75'), null);
  assert.equal(parseStartTime('1:60:00'), null);
  assert.equal(parseStartTime('42s'), null);
  assert.equal(parseStartTime('1.5'), null);
  assert.equal(parseStartTime(''), null);
  assert.equal(parseStartTime(undefined), null);
});
