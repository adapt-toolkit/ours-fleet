import { redactLogLine } from '../application/log-service.js';

/** `redactLogLine` reads no more than this of one text. */
const WINDOW = 16 * 1024;

/** Key blocks run over many lines. One whose beginning or end is missing is removed up to the edge of the text. */
export const withoutKeys = (text: string) => text
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
  .replace(/^[\s\S]*-----END [A-Z ]*PRIVATE KEY-----/, '[REDACTED]');

/**
 * A text without credentials, for taking any part of it. This comes before every cut: a cut can leave a value
 * without the name that gives it away. Of a long text only the beginning and the end are kept.
 */
export function redact(text: string): string {
  const whole = withoutKeys(text);
  if (whole.length <= WINDOW) return redactLogLine(whole).text;
  // The end may start inside a value. It begins at the next word, and its first part is dropped for values of several words.
  const end = whole.slice(-WINDOW), word = end.search(/[\s,;]/);
  return `${redactLogLine(whole.slice(0, WINDOW)).text} […] ${word < 0 ? '' : redactLogLine(end.slice(word)).text.slice(WINDOW / 4)}`;
}
/** The same for data. Its texts come first, because quotes inside them are escaped afterwards. */
export const redactJson = (value: unknown): string => typeof value === 'string' ? redact(value)
  : redact(JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? redact(item) : item) ?? '');
