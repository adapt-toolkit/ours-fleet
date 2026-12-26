import { digest } from '../assistant-chat/store.js';
const tokens = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu) ?? [];
// Retain only fingerprints of words, never the source text. Preserve a quoted
// identifier in a sentence. A quotation by itself is never an instruction.
export function directWords(text: unknown) {
  if (typeof text !== 'string') return [];
  const body = text.replace(/^\s*>.*$/gm, '').replace(/```[\s\S]*?```/g, '');
  const quote = /«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`/g;
  if (!tokens(body.replace(quote, '')).length) return [];
  const clean = body.replace(quote, (q) =>
    /^[\p{L}\p{N}_.-]+$/u.test(q.slice(1, -1)) ? q.slice(1, -1) : '',
  );
  return tokens(clean)
    .slice(0, 1024)
    .map((t) => digest(t));
}
export function mentions(words: string[], value: string) {
  const wanted = tokens(value).map((t) => digest(t));
  return wanted.length > 0 && words.some((_, i) => wanted.every((v, n) => words[i + n] === v));
}
