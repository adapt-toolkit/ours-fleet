import type { Operation } from './owner-operations.js';
import { directWords, mentions } from './owner-source.js';
import { FleetError } from './errors.js';

export const privateActions = [
  'bot.edit','contact.invite','contact.accept','setup.begin','setup.cancel',
  'bot.delete','route.edit','route.delete','channel.set','channel.clear','telegram.status',
  'login.start',
  'login.cancel',
  'device.logout',
  'contact.remove',
  'contact.send',
  'chat.inspect',
  'chat.seen',
  'card.answer',
  'session.send',
  'privacy.change',
] as const;
export function isPrivate(action: string) {
  return (privateActions as readonly string[]).includes(action);
}
function refuse(): never {
  throw new FleetError('forbidden', 'A precise private App request is required');
}

// Only the supervisor can read the original message or immediately preceding
// proposal. Never send that source, or its other private contents, over control.
export function checkPrivateRequest(input: Operation, raw: unknown) {
  const { target, action, params: p } = input;
  const includesTarget = (text: string) => action.startsWith('login.')
    ? text.toLowerCase().includes(target)
    : text.includes(target);
  if (action === 'telegram.get' || action === 'setup.status' || action === 'privacy.get' || action === 'login.status' || action === 'contact.list') {
    if (
      !input.source.startsWith('ap1_') ||
      typeof raw !== 'string' ||
      !includesTarget(raw) ||
      !mentions(directWords(raw), target)
    )
      refuse();
    return;
  }
  if (!isPrivate(action)) return;
  if (!input.source.startsWith('ap1_') || typeof raw !== 'string' || p.confirmation !== target)
    refuse();
  let directive = raw;
  if (action === 'session.send' || action === 'card.answer' || action === 'contact.send') {
    if (typeof p.text !== 'string' || !p.text.trim()) refuse();
    // Only a whole, immutable payload is a match. Substring and token checks
    // could silently change casing, punctuation or a sentence after a newline.
    const text = p.text;
    // Do not mistake punctuation inside an exact room label for a payload delimiter.
    let search = directive;
    if (action === 'contact.send' && typeof p.peer === 'string') {
      const i = directive.indexOf(p.peer);
      if (i < 0 || /[\r\n]/.test(p.peer)) refuse();
      search = directive.slice(0, i) + 'x'.repeat(p.peer.length) + directive.slice(i + p.peer.length);
    }
    const boundary = /: |:\n|\n|«|“|"/u.exec(search);
    if (!boundary) refuse();
    const [opening] = boundary;
    const closing = opening === '«' ? '»' : opening === '“' ? '”' : opening === '"' ? '"' : '';
    const rest = directive.slice(boundary.index + opening.length);
    const quoted = closing ? opening + rest : rest;
    const pair = quoted[0] === '«' ? '»' : quoted[0] === '“' ? '”' : quoted[0] === '"' ? '"' : '';
    if (pair && (quoted.endsWith(pair) || quoted.endsWith(pair + '.'))) {
      const inner = quoted.slice(1, quoted.endsWith('.') ? -2 : -1);
      const multiple = inner.includes(quoted[0]!) || inner.includes(pair);
      if ((multiple ? quoted : inner) !== text) refuse();
    } else if (closing || rest !== text) refuse();
    directive = directive.slice(0, boundary.index);
  }
  const words = directWords(directive);
  if (!mentions(words, target) || !includesTarget(directive)) refuse();
  const needs = (v: unknown) => {
    if ((typeof v !== 'string' && typeof v !== 'number') || !mentions(words, String(v))) refuse();
  };
  // Bind the type of the operation to the actual shape of the request.
  // Never reuse a card reply as a console prompt, or an inspection range
  // as permission to advance a read cursor.
  for (const other of privateActions) if (other !== action && mentions(words, other)) refuse();
  const cards = directive.match(/\bst_[a-z0-9]{8,64}\b/g) ?? [];
  if (action !== 'card.answer' && cards.length) refuse();
  if (action === 'contact.send' || action === 'contact.remove') {
    if (typeof p.peer !== 'string' || p.peer === target || !directive.includes(p.peer)) refuse();
    needs(p.peer);
  }
  if (action === 'card.answer') {
    if (cards.length !== 1 || cards[0] !== p.card) refuse();
    needs(p.card);
    needs(p.revision);
  }
  if (action === 'chat.inspect' || action === 'chat.seen') {
    const explicit = Array.from(directive.matchAll(/(?:^|[\s(])#(\d+)\b/gu), (m) => m[1]);
    const limits = explicit.length
      ? explicit
      : (directive.replace(target, ' ').match(/(?<![\p{L}\p{N}_])\d+(?![\p{L}\p{N}_])/gu) ?? []);
    const expected = action === 'chat.inspect' ? [p.from, p.through] : [p.through];
    if (limits.length !== expected.length) refuse();
    expected.forEach((value, i) => {
      needs(value);
      if (limits[i] !== String(value)) refuse();
    });
  }
  if (action === 'privacy.change') {
    needs(p.action);
    if (p.acknowledgeRestart === true) needs('acknowledgeRestart');
    if (p.action === 'legacy') needs('confirmPrivateTranscript');
    if (p.action === 'recover') needs('confirmNewHistory');
  }
}
