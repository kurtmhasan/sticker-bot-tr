const COMMAND_REGEX = /^!(s|kes|ses)(?:\s|$)/i;
const URL_REGEX = /(?:https?:\/\/|www\.)\S+/gi;
const TIME_REGEX = /^(?:(\d+):([0-5]\d):([0-5]\d)|(\d+):([0-5]\d)|(\d+))$/;

/**
 * Parse a start time like "42", "0:42", "1:05" or "1:02:03" out of a
 * message. URLs and a leading !s/!kes/!ses are ignored, so digits inside links
 * (or "?t=30") are never read as a time.
 * @param {string | null | undefined} text
 * @returns {number | null} seconds, or null when no time is given
 */
export function parseStartTime(text) {
  if (typeof text !== 'string') return null;
  const rest = text.replace(URL_REGEX, ' ').trim().replace(COMMAND_REGEX, '');
  for (const token of rest.split(/\s+/)) {
    const m = TIME_REGEX.exec(token);
    if (!m) continue;
    if (m[1] !== undefined) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (m[4] !== undefined) return Number(m[4]) * 60 + Number(m[5]);
    return Number(m[6]);
  }
  return null;
}

/**
 * Parse a message text/caption into a bot command.
 * @param {string | null | undefined} text
 * @returns {{ name: 's' | 'kes' | 'ses' | null, startSeconds: number | null }}
 */
export function parseCommand(text) {
  const match = typeof text === 'string' ? COMMAND_REGEX.exec(text.trim()) : null;
  return {
    name: match ? /** @type {'s' | 'kes' | 'ses'} */ (match[1].toLowerCase()) : null,
    startSeconds: parseStartTime(text),
  };
}
