import { safe, choices } from './model-options.js';
import type { Adapter, Values } from '../session/model-settings.js';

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
