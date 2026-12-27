import type { CommonPermissions } from '../config.js';
import { getAdapter } from '../harness/registry.js';

export type PermissionChoice = CommonPermissions & { label: string; warnings: string[] };

// The same portable presets are used for setup, creation and changing harness.
// Never offer read-only when the adapter can only approximate it.
const presets = [
  { approval: 'ask', filesystem: 'workspace', label: 'Ask · Workspace' },
  { approval: 'ask', filesystem: 'read-only', label: 'Ask · Read only' },
  { approval: 'auto', filesystem: 'workspace', label: 'Auto · Workspace' },
  { approval: 'allow', filesystem: 'unrestricted', label: 'Allow · Full access' },
] as const;

export function permissionChoices(harness: string): PermissionChoice[] {
  const adapter = getAdapter(harness);
  return presets.flatMap(({ approval, filesystem, label }) => {
    const translation = adapter.translatePermissions({ approval, filesystem });
    if (!translation.supported || (filesystem === 'read-only' && !translation.exact)) return [];
    const warnings = [...translation.warnings];
    if (approval === 'allow')
      warnings.unshift('Full access can change files outside the workspace and run commands without asking.');
    if (approval === 'auto')
      warnings.unshift('Auto can approve changes without asking you.');
    return [{ approval, filesystem, label, warnings }];
  });
}

export function setupPermissions(value: unknown, harness: string): CommonPermissions | undefined {
  if (value === undefined) return undefined;
  const choices = permissionChoices(harness);
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every(key => key === 'approval' || key === 'filesystem')) {
    const { approval, filesystem } = value as Partial<CommonPermissions>;
    if (approval && filesystem && choices.some(c => c.approval === approval && c.filesystem === filesystem))
      return { approval, filesystem };
  }
  throw new Error('Choose a supported Assistant permission policy for this harness. Options: ' +
    choices.map(c => c.label).join(', '));
}
