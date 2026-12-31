import { safe, choices } from './model-options.js';
import type { Adapter, Kind, Setting } from '../session/model-settings.js';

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
