import { digest } from '../assistant-chat/store.js';
const aliases: Record<string, string> = {
  повторно: 'reuse',
  опус: 'opus',
  соннет: 'sonnet',
  сонет: 'sonnet',
  клод: 'claude',
  кодекс: 'codex',
  средний: 'medium',
  среднем: 'medium',
  средняя: 'medium',
  средним: 'medium',
  высокий: 'high',
  высоком: 'high',
  высокая: 'high',
  высоким: 'high',
  низкий: 'low',
  низком: 'low',
  низкая: 'low',
  низким: 'low',
};
const tokens = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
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
const synonyms = new Map(Object.entries(aliases).map(([k, v]) => [digest(k), digest(v)]));
export function choiceMentioned(words: string[], value: string) {
  const normalized = words.map((w) => synonyms.get(w) ?? w);
  return (
    mentions(normalized, value) ||
    (value.startsWith('claude-') && mentions(normalized, value.slice(7)))
  );
}
export const anyWords = (words: string[], ...terms: string[]) =>
  terms.some((t) => mentions(words, t));
export function affirmative(words: string[]) {
  return [
    'yes',
    'ok',
    'agreed',
    'go ahead',
    'yes please',
    'да',
    'да согласен',
    'да согласна',
    'согласен',
    'согласна',
    'да сделай',
    'подтверждаю',
    'да подтверждаю',
    'давай',
    'ок',
  ].some((v) => tokens(v).length === words.length && mentions(words, v));
}
export const negative = (words: string[]) =>
  anyWords(words, 'нет', 'не', 'отказываюсь', 'no', 'never', 'not', 'don t', 'dont', 'нельзя');

// A bare yes authorizes only the action named in the immediate proposal.
// Never infer a different operation from its target alone.
export function acceptsProposal(action: string, words: string[], target: string) {
  if (negative(words) || !mentions(words, target)) return false;
  const includes = (...v: string[]) => anyWords(words, ...v);
  switch (action) {
    case 'agent.create':
    case 'agent.preview':
      return includes('создать', 'создам', 'создаю', 'создадим', 'create');
    case 'agent.save':
    case 'live.change':
    case 'session.native':
      return includes(
        'выбрать',
        'выберу',
        'модель',
        'установлю',
        'сменить',
        'сохранить',
        'change',
        'model',
        'effort',
        'save',
      );
    case 'agent.delete':
    case 'task.delete':
    case 'task.files':
    case 'task.cancel':
    case 'list.delete':
    case 'layout.delete':
    case 'agent.stop':
    case 'agent.fresh':
    case 'agent.restart':
    case 'agent.apply':
      return true; // requireTarget checks the verb and consequence.
    case 'member.add':
      return includes('добавить', 'добавлю', 'запущу', 'add', 'launch');
    default:
      return false;
  }
}
