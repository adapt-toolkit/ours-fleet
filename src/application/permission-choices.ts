import type { CommonPermissions } from '../config.js';
import { accessLabels, type PermissionMode } from '../permission-labels.js';
import { getAdapter } from '../harness/registry.js';

export type { PermissionMode };
export type PermissionChoice = CommonPermissions & {
  id: PermissionMode; label: string; description: string; warnings: string[];
};

// The three product modes for setup, agent creation, settings and changing harness.
// Each adapter translates the pair to its own policy; its flags never reach the owner.
const modes = [
  { id: 'ask', approval: 'ask', filesystem: 'workspace',
    description: 'Asks you before making changes.' },
  { id: 'auto', approval: 'auto', filesystem: 'workspace',
    description: 'Handles routine steps without asking and decides when to check with you.' },
  { id: 'allow', approval: 'allow', filesystem: 'unrestricted',
    description: 'Never asks. Can change any file on this computer and run any command.' },
] as const;
const labels = new Map(accessLabels);

export function permissionChoices(harness: string): PermissionChoice[] {
  const adapter = getAdapter(harness);
  return modes.flatMap(mode => {
    const translation = adapter.translatePermissions({ approval: mode.approval, filesystem: mode.filesystem });
    if (!translation.supported) return [];
    // Say in plain words when the adapter only approximates the workspace boundary.
    const warnings = !translation.exact && mode.filesystem === 'workspace'
      ? ['This tool may not fully limit changes to the working folder.'] : [];
    return [{ ...mode, label: labels.get(mode.id)!, warnings }];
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
