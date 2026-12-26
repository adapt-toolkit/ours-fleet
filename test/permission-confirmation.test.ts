import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ResolvedRole } from '../src/config.js';
import { makeClaudeCodeAdapter } from '../src/harness/claude-code.js';
import { makeCodexAdapter } from '../src/harness/codex.js';

const fixture = fileURLToPath(new URL('./fixtures/acp-permissions.mjs', import.meta.url));
let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
function trace() {
  return readFileSync(join(dir, 'observed'), 'utf8');
}
async function start(opts: {
  resumed?: string;
  defaultMode?: string;
  approval?: 'ask' | 'auto' | 'allow';
  override?: string;
  codex?: boolean;
  readonly?: boolean;
  load?: boolean;
  auto?: boolean;
  change?: string;
  conflict?: boolean;
  reconfigured?: boolean;
  fallback?: boolean;
  refuse?: boolean;
  missing?: boolean;
  hang?: boolean;
  unsupported?: boolean;
  stale?: boolean;
}) {
  dir = mkdtempSync(join(tmpdir(), 'permission-acp-'));
  const adapter = opts.codex ? makeCodexAdapter() : makeClaudeCodeAdapter();
  const role = {
    name: 'Test',
    harness: opts.codex ? 'codex' : 'claude-code',
    session: 'acp',
    permissionsDeclared: !opts.override,
    permissions: { approval: opts.approval ?? 'ask', filesystem: opts.readonly ? 'read-only' : 'workspace' },
    harness_options: opts.override ? { permission_mode: opts.override } : undefined,
  } as ResolvedRole;
  const prep = {
    env: {
      FIXTURE_MODE: JSON.stringify({
        ...opts,
        adapter: opts.codex ? 'codex' : 'claude-agent',
        sources: { resumed: opts.resumed, defaultMode: opts.defaultMode },
      }),
    },
  };
  const launch = adapter.agentSession.prepareLaunch(role, prep);
  if (opts.resumed) writeFileSync(join(dir, '.acp-session-id'), 'original\n');
  return adapter.agentSession.start({
    role,
    prep,
    launch: { ...launch, argv: [process.execPath, fixture] },
    cwd: dir,
    stateDir: dir,
    permissions: role.permissions,
    permissionMode: adapter.effectivePermissionMode!(role),
    mode: opts.resumed ? 'resume' : 'fresh',
    requireResume: !!opts.resumed,
    log() {},
  });
}

it.each([
  [{}, 'default'],
  [{ resumed: 'bypassPermissions' }, 'default'],
  [{ resumed: 'auto', load: true }, 'default'],
  [{ resumed: 'default' }, 'default'],
  [{ defaultMode: 'acceptEdits' }, 'default'],
  [{ defaultMode: 'bypassPermissions' }, 'default'],
  [{ auto: false }, 'default'],
  [{ approval: 'allow' }, 'bypassPermissions'],
  [{ approval: 'auto' }, 'auto'],
  [{ override: 'plan' }, 'plan'],
  [{ override: 'acceptEdits' }, 'acceptEdits'],
  [{ codex: true, resumed: 'agent-full-access' }, 'workspace-write'],
  [{ codex: true, resumed: 'agent-full-access', readonly: true }, 'read-only'],
] as const)('confirms %j as %s in the pinned ACP implementation before work', async (opts, expected) => {
  const session = await start({ ...opts, stale: true });
  try {
    expect(session.snapshot().permissionMode?.nativeMode).toBe(expected);
    await session.submitPrompt('test');
    expect(trace().trim().split('\n').slice(-3)).toEqual([
      'applied ' + expected,
      'session/prompt',
      'prompt ' + expected,
    ]);
    if (!('codex' in opts)) expect(trace()).toContain('native ' + expected);
  } finally {
    await session.close();
  }
});
it.each(['refuse', 'missing', 'hang', 'unsupported', 'conflict', 'fallback'] as const)(
  'blocks work on %s and keeps the previous ID',
  async (kind) => {
    const launch = start({
      resumed: 'bypassPermissions',
      approval: kind === 'fallback' ? 'auto' : 'ask',
      [kind]: true,
    });
    await expect(launch.then((s) => s.close())).rejects.toThrow(/permission mode/i);
    expect(readFileSync(join(dir, '.acp-session-id'), 'utf8')).toBe('original\n');
    expect(trace()).not.toContain('session/prompt');
    if (kind === 'fallback') expect(trace()).toContain('native acceptEdits');
  },
  10000,
);
it('tracks an effective mode change after a model reconfiguration', async () => {
  const session = await start({ approval: 'auto', reconfigured: true });
  try {
    await session.submitPrompt('change');
    expect(session.snapshot().permissionMode).toMatchObject({ nativeMode: 'acceptEdits', fleetMode: 'auto' });
  } finally {
    await session.close();
  }
});
it('observes authoritative mode events for the running session', async () => {
  const session = await start({ change: 'plan' });
  try {
    await session.submitPrompt('change');
    expect(session.snapshot().permissionMode).toMatchObject({ nativeMode: 'plan', fleetMode: 'ask' });
  } finally {
    await session.close();
  }
});
