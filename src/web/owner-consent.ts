import type { Admission } from '../application/owner-operations.js';
import {
  directWords,
  mentions,
  anyWords,
  choiceMentioned,
  negative,
} from '../application/owner-source.js';
import { FleetError } from '../application/errors.js';

export class ConsentMissing extends FleetError {
  constructor(readonly field: 'target' | 'choice' | 'consequence' | 'coordinator' | 'request') {
    super('forbidden', 'Missing explicit Owner consent');
  }
}
export function requireTarget(a: Admission) {
  const { target, action, params } = a.input,
    w = a.words;
  if (negative(w)) throw new ConsentMissing('request');
  if (params.confirmation !== target || !mentions(w, target)) throw new ConsentMissing('target');
  const remove = ['удали', 'удалить', 'удаляю', 'удалим', 'remove', 'delete', 'erase'];
  const restart = ['перезапусти', 'перезапустить', 'перезапущу', 'перезапуск', 'restart', 'reboot'];
  const fresh = [
    'с чистого листа',
    'с нуля',
    'без контекста',
    'без сохранения контекста',
    'fresh',
    'without context',
    'from scratch',
  ];
  if (action.endsWith('.delete') || action === 'task.files') {
    if (!anyWords(w, ...remove)) throw new ConsentMissing('consequence');
    if (action === 'task.files' && !anyWords(w, 'файлы', 'каталог', 'папку', 'files', 'folder'))
      throw new ConsentMissing('consequence');
    if (action === 'task.delete' && anyWords(w, 'файлы', 'каталог', 'папку', 'files', 'folder'))
      throw new ConsentMissing('consequence');
  }
  if (action === 'agent.fresh' || action === 'agent.restart' || action === 'agent.apply') {
    if (
      !anyWords(w, ...restart) ||
      anyWords(w, ...fresh) !== (action === 'agent.fresh' || params.fresh === true)
    )
      throw new ConsentMissing('consequence');
  }
  if (action === 'task.cancel' && !anyWords(w, 'отмени', 'отменить', 'отменю', 'cancel'))
    throw new ConsentMissing('consequence');
  if (action === 'agent.stop' && !anyWords(w, 'останови', 'остановить', 'остановлю', 'stop'))
    throw new ConsentMissing('consequence');
}
export function requireChoice(a: Admission, ...values: unknown[]) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || negative(a.words) || !choiceMentioned(a.words, value))
      throw new ConsentMissing('choice');
  }
}

// Resolve inflected names only against the server's own current directory.
// A collision never permits a destructive operation.
export function matchRole(a: Admission, ids: string[]) {
  const target = a.input.target;
  if (mentions(a.words, target)) return a;
  const names: Record<string, string> = {
    a: 'а',
    b: 'б',
    v: 'в',
    g: 'г',
    d: 'д',
    e: 'е',
    z: 'з',
    i: 'и',
    y: 'й',
    k: 'к',
    l: 'л',
    m: 'м',
    n: 'н',
    o: 'о',
    p: 'п',
    r: 'р',
    s: 'с',
    t: 'т',
    u: 'у',
    f: 'ф',
    h: 'х',
  };
  const matches = ids.filter((id) => {
    const chars = Array.from(id.toLowerCase(), (c) => names[c]);
    if (!chars.length || chars.some((c) => !c)) return false;
    const name = chars.join('');
    return (
      mentions(a.words, name) || (name.endsWith('а') && mentions(a.words, name.slice(0, -1) + 'у'))
    );
  });
  if (matches.length !== 1 || matches[0] !== target) throw new ConsentMissing('target');
  return { ...a, words: [...a.words, ...directWords(target)] };
}
