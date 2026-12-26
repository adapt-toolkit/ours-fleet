import { createHash } from 'node:crypto';
export type Kind = 'model' | 'effort';
export type Choice = { value: string; label?: string; scope?: Setting['scope']; resetEffort?: boolean };
export type Values = Partial<Record<Kind, string>>;
export type Change = { generation: string; revision: string; kind: Kind; value: string };
export type Setting = {
  kind: Kind;
  value?: string;
  options: Choice[];
  scope?: 'model' | 'session' | 'agent' | 'session_and_default';
  effect?: 'immediate' | 'next_turn' | 'restart';
  observed?: boolean;
};
export type Settings = {
  generation: string;
  revision: string;
  fields: Setting[];
  profileState?: 'offline' | 'restart_required';
  warning?: 'saved_unavailable' | 'saved_unconfirmed' | 'choose_model';
  error?: 'busy' | 'stale' | 'unsupported' | 'rejected' | 'offline' | 'unconfirmed' | 'restart_required' | 'discovery_failed' | 'account_unavailable';
};
export type Adapter = { fields: Setting[]; apply: (k: Kind, v: string) => Promise<Adapter> };
export type Configure = (change?: Change) => Promise<Settings>;
export function settingsSnapshot(generation: string, adapter: Pick<Adapter, 'fields'>): Settings {
  const fields = adapter.fields;
  return {
    generation,
    revision: createHash('sha256')
      .update(JSON.stringify([generation, fields]))
      .digest('hex'),
    fields,
  };
}
export function checkChoice(state: Settings, change: Change, busy: boolean): Settings['error'] {
  if (change.generation !== state.generation || change.revision !== state.revision) return 'stale';
  if (busy) return 'busy';
  if (
    !state.fields.find((f) => f.kind === change.kind)?.options.some((o) => o.value === change.value)
  )
    return 'unsupported';
}
export async function boundedSetting<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Setting response timed out')), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export async function changeSettings(
  generation: string,
  adapter: Adapter,
  change: Change,
  busy: boolean,
): Promise<Settings> {
  const state = settingsSnapshot(generation, adapter);
  const error = checkChoice(state, change, busy);
  if (error) return { ...state, error };
  try {
    const next = settingsSnapshot(generation, await adapter.apply(change.kind, change.value));
    if (next.fields.find((f) => f.kind === change.kind)?.value !== change.value)
      next.error = 'rejected';
    return next;
  } catch (e) {
    return {
      ...state,
      error: typeof (e as { code?: unknown })?.code === 'number' ? 'rejected' : 'unconfirmed',
    };
  }
}
function safe(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s);
}
function choices(source: unknown): Choice[] {
  const result = new Map<string, Choice>();
  if (Array.isArray(source))
    for (const item of source) {
      if (result.size >= 512) break;
      if (safe(item?.value))
        result.set(item.value, {
          value: item.value,
          ...(safe(item.name) ? { label: item.name } : {}),
        });
    }
  return [...result.values()];
}
// ACP providers advertise different identifiers for the same category. Never forward a client configId.
type Option = {
  category?: string | null;
  id: string;
  type?: string;
  currentValue?: unknown;
  options?: unknown;
};
export function acpSettings(
  source: Option[],
  request: (id: string, value: string) => Promise<Option[]>,
): Adapter {
  const ids = new Map<Kind, string>();
  const fields: Setting[] = [];
  for (const opt of source) {
    const kind =
      opt.category === 'model' ? 'model' : opt.category === 'thought_level' ? 'effort' : undefined;
    if (
      !kind ||
      opt.type !== 'select' ||
      !safe(opt.id) ||
      ids.has(kind) ||
      ['mode', 'agent', 'permission', 'permissions'].includes(opt.id)
    )
      continue;
    if (source.filter((other) => other.id === opt.id).length !== 1) continue;
    ids.set(kind, opt.id);
    const options = choices(
      Array.isArray(opt.options)
        ? opt.options.flatMap((i) => (Array.isArray(i?.options) ? i.options : [i]))
        : [],
    );
    fields.push({
      kind,
      value: safe(opt.currentValue) ? opt.currentValue : undefined,
      options,
      scope: 'session',
      effect: 'immediate',
    });
  }
  return {
    fields,
    async apply(kind, value) {
      const response = await request(ids.get(kind)!, value);
      return acpSettings(response, request);
    },
  };
}
export interface CodexModel {
  id: string;
  displayName?: string;
  hidden?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
}
export function appServerSettings(
  rows: CodexModel[],
  current: Values,
  store: (next: Values) => void,
): Adapter {
  const models = rows.filter((m) => m && !m.hidden && safe(m.id));
  const efforts = (model?: string) => {
    const levels = models.find((m) => m.id === model)?.supportedReasoningEfforts;
    return choices(Array.isArray(levels) ? levels.map((v) => ({ value: v?.reasoningEffort })) : []);
  };
  return {
    fields: [
      {
        kind: 'model',
        value: current.model,
        options: choices(models.map((m) => ({ value: m.id, name: m.displayName }))),
        effect: 'next_turn',
        scope: 'session',
      },
      {
        kind: 'effort',
        value: current.effort,
        options: efforts(current.model),
        effect: 'next_turn',
        scope: 'session',
      },
    ],
    async apply(kind, value) {
      const next = { ...current, [kind]: value };
      if (kind === 'model' && !efforts(value).some((e) => e.value === next.effort))
        next.effort = undefined;
      store(next);
      return appServerSettings(rows, next, store);
    },
  };
}
