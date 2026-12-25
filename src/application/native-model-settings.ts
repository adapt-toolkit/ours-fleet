import type { NativeTranscript } from './native-conversation.js';
import type { HarnessCapabilityDeps } from './harness-capabilities.js';
import {
  settingsSnapshot,
  checkChoice,
  type Settings,
  type Change,
  type Setting,
} from '../session/model-settings.js';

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
      const { settings, settingsOptions: options } = target.read();
      return [
        {
          kind: 'model',
          value: settings?.model,
          options: target.write ? (options?.model ?? []) : [],
          effect: 'next_turn',
          scope: 'session',
        },
        {
          kind: 'effort',
          value: settings?.effort,
          options: target.write && settings?.model ? (options?.effort?.[settings.model] ?? []) : [],
          effect: 'next_turn',
          scope: 'session',
        },
      ];
    },
    apply: target.write,
  };
}
async function claude(target: Target, deps: HarnessCapabilityDeps) {
  const offered = await deps.claudeModels?.();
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
    await adapter.apply(change);
    const after = snapshot();
    const field = after.fields.find((f) => f.kind === change.kind);
    if (field?.observed || field?.value !== change.value) after.error = 'unconfirmed';
    return after;
  } catch {
    return { ...snapshot(), error: 'rejected' };
  }
}
