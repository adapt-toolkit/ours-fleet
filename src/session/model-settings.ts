import { createHash } from 'node:crypto';
export type Kind = 'model' | 'effort' | 'permission';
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
export type ActivePermissionEffect = 'immediate' | 'next_turn';

/** Shared by the admission boundary and transports also used without an arbiter. */
export function settingBusy(
  change: Change,
  state: Pick<import('./types.js').SessionSnapshot, 'alive' | 'readiness'>,
  effect: ActivePermissionEffect | undefined,
  blocked: boolean,
  queued: boolean,
): boolean {
  if (blocked || !state.alive) return true;
  if (state.readiness === 'idle' && !queued) return false;
  if (state.readiness !== 'idle' && state.readiness !== 'running' && state.readiness !== 'awaiting_permission') return true;
  return change.kind !== 'permission' || (effect !== 'immediate' && effect !== 'next_turn');
}
export type Adapter = { fields: Setting[]; apply: (k: Kind, v: string) => Promise<Adapter> };
export type Configure = (change?: Change, guard?:()=>void) => Promise<Settings>;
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
export const SETTING_TIMEOUT_MS = 3000;
export async function boundedSetting<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Setting response timed out')), SETTING_TIMEOUT_MS);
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
