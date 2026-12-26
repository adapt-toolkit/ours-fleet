import { it, expect } from 'vitest';
import { permissionCompatibility } from '../src/permissions.js';
import type { ResolvedRole } from '../src/config.js';
import '../src/harness/claude-code.js';
import '../src/harness/codex.js';

function role(approval: string, harness = 'claude-code', extra = {}) {
  return {
    name: 'Example',
    harness,
    session: 'acp',
    permissions: { approval, filesystem: 'workspace' },
    ...extra,
  } as ResolvedRole;
}
it('identifies risks without revealing user commands or claiming runtime checks', () => {
  expect(permissionCompatibility(role('allow'))).toMatch(/root.*full access/i);
  expect(permissionCompatibility(role('auto'))).toMatch(/acceptEdits/);
  expect(permissionCompatibility(role('ask'))).toMatch(/default.*ask/i);
  expect(
    permissionCompatibility(role('ask', 'claude-code', { harness_options: { permission_mode: 'plan' } })),
  ).toBeUndefined();
  for (const harness of ['codex', 'claude-code']) {
    const custom = role('ask', harness, { session_options: { acp: { command: ['private-argument'] } } });
    const message = permissionCompatibility(custom);
    expect(message).toMatch(/custom ACP/);
    expect(message).not.toContain('private-argument');
  }
  expect(permissionCompatibility(role('allow', 'codex', { session: 'codex-app-server' }))).toBeUndefined();
});
