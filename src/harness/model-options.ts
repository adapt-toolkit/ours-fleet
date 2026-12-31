import type { Choice } from '../session/model-settings.js';

export function safe(s: unknown): s is string {
  return typeof s === 'string' && s.length > 0 && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s);
}
export function choices(source: unknown): Choice[] {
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
