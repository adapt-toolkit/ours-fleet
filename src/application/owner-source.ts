import { digest } from '../assistant-chat/store.js';
const tokens = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu) ?? [];
// Retain only fingerprints of words, never the source text. Preserve a quoted
// identifier in a sentence. A quotation by itself is never an instruction.
export function directWords(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  // Bind the exact trailing instruction without admitting it as target,
  // interval or role evidence. Keep only the fingerprint on the ticket.
  const marker = /\n(?:Инструкция|Instruction):[ \n]/iu.exec(text);
  if (marker) {
    const head = directWords(text.slice(0, marker.index));
    if (head.length) head.push(digest(['instruction', text.slice(marker.index + marker[0].length)]));
    return head;
  }
  const body = text.replace(/^\s*>.*$/gm, '').replace(/```[\s\S]*?```/g, '');
  const quote = /«[^»]*»|“[^”]*”|"[^"]*"|`[^`]*`/g;
  const direct = body.replace(quote, ' ').trim();
  if (!direct) return [];
  // Treat a quoted identifier as a unit. A phrase inside quotes cannot
  // authorize any of its individual words, including a shorter role ID.
  const quoted = Array.from(body.matchAll(quote), ([value]) =>
    digest(['quoted', tokens(value.slice(1, -1))]),
  );
  return [
    ...tokens(body.replace(quote, ' / ')).map((t) => digest(t)),
    ...quoted,
    digest(['nonempty']),
  ].slice(0, 1024);
}
export function mentionPosition(words: string[], value: string) {
  const name = tokens(value);
  if (!name.length) return -1;
  const wanted = name.map((t) => digest(t));
  const position = words.findIndex((_, i) => wanted.every((v, n) => words[i + n] === v));
  return position >= 0 ? position : words.indexOf(digest(['quoted', name]));
}
export function mentions(words: string[], value: string) {
  return mentionPosition(words, value) >= 0;
}
