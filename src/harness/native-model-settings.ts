import { FleetError } from '../application/errors.js';
import type { NativeSettingsFields } from '../application/native-conversation.js';
import type { NativeTranscript } from '../application/native-conversation.js';
import type { HarnessCapabilityDeps } from '../application/harness-capabilities.js';
import {
  settingsSnapshot,
  checkChoice,
  type Settings,
  type Change,
  type Setting,
} from '../session/model-settings.js';

/** The same choices drive the terminal controls, raw writes and live model picker. */
export function nativeFieldOptions(state: NativeTranscript, field: keyof NativeSettingsFields) {
  const { settings, settingsOptions: options } = state;
  if (field === 'effort') return settings?.model ? (options?.effort?.[settings.model] ?? []) : [];
  if (field === 'model') return options?.model ?? [];
  if (!settings?.[field]) {
    const other = field === 'sandbox' ? 'profile' : field === 'profile' ? 'sandbox' : undefined;
    if (!other || !settings?.[other] || !options?.[other]?.length) return [];
  }
  return options?.[field] ?? [];
}
export const nativeTraits = {
  claude: { observedEffort: true, backend: 'acp' },
  codex: { observedEffort: false, backend: 'codex-app-server' },
} as const;

interface Target {
  generation: string;
  read: () => NativeTranscript;
  busy: () => boolean;
  write?: (change: Change) => Promise<unknown>;
  run?: (change: Change) => Promise<unknown>;
}
async function codex(target: Target) {
  return {
    fields: (): Setting[] => {
      const state = target.read();
      const { settings } = state;
      return [
        {
          kind: 'model',
          value: settings?.model,
          options: target.write ? nativeFieldOptions(state, 'model') : [],
          effect: 'next_turn',
          scope: 'session',
        },
        {
          kind: 'effort',
          value: settings?.effort,
          options: target.write ? nativeFieldOptions(state, 'effort') : [],
          effect: 'next_turn',
          scope: 'session',
        },
      ];
    },
    apply: target.write,
  };
}
async function claude(target: Target, deps: HarnessCapabilityDeps) {
  const offered = await Promise.resolve()
    .then(() => deps.claudeModels?.())
    .catch(() => undefined);
  const models = offered?.state === 'known' ? offered.models : [];
  return {
    fields: (): Setting[] => {
      const { settings, commands } = target.read();
      const can = (kind: string) =>
        target.run &&
        commands?.some(
          (c) => c.name === kind && c.source === 'builtin' && c.scope === 'session_and_default',
        );
      const levels = models.find((m) => m.id === settings?.model)?.efforts ?? [];
      return [
        {
          kind: 'model',
          value: settings?.model,
          options: can('model') ? models.map((m) => ({ value: m.id, label: m.label })) : [],
          effect: 'immediate',
          scope: 'session_and_default',
        },
        {
          kind: 'effort',
          value: settings?.effort,
          observed: true,
          options: can('effort')
            ? levels.map((value) => ({
                value,
                scope: ['low', 'medium', 'high', 'xhigh'].includes(value)
                  ? ('model' as const)
                  : ('session' as const),
              }))
            : [],
          effect: 'next_turn',
          scope: 'model',
        },
      ];
    },
    apply: target.run,
  };
}
export async function nativeModelSettings(
  harness: 'claude' | 'codex',
  target: Target,
  deps: HarnessCapabilityDeps,
  change?: Change,
): Promise<Settings> {
  const adapter = await { codex, claude }[harness](target, deps);
  const snapshot = () => settingsSnapshot(target.generation, { fields: adapter.fields() });
  const state = snapshot();
  if (!change) return state;
  const error = checkChoice(state, change, target.busy());
  if (error || !adapter.apply) return { ...state, error: error ?? 'unsupported' };
  try {
    const result = await adapter.apply(change);
    const after = snapshot();
    const field = after.fields.find((f) => f.kind === change.kind);
    if (field?.observed || field?.value !== change.value ||
        (result && typeof result === 'object' && 'state' in result && result.state === 'unconfirmed'))
      after.error = 'unconfirmed';
    return after;
  } catch (error) {
    if (
      error instanceof FleetError &&
      ['forbidden', 'unauthorized', 'stale_state'].includes(error.code)
    )
      throw error;
    return { ...snapshot(), error: 'rejected' };
  }
}
