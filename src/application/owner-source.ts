import { digest } from '../assistant-chat/store.js';

// Retain no Owner text. Quotes, reference cards, code and file metadata
// never contribute words to a consent check.
const tokens = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
export function directWords(text: unknown) {
  if (typeof text !== 'string') return [];
  const clean = text.replace(/^\s*>.*$/gm, '').replace(/«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`/g, '');
  return tokens(clean)
    .slice(0, 1024)
    .map((t) => digest(t));
}
export function mentions(words: string[], value: string) {
  const wanted = tokens(value).map((t) => digest(t));
  return wanted.length > 0 && words.some((_, i) => wanted.every((v, n) => words[i + n] === v));
}
