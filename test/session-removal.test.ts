import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRemovalService, type SessionRemovalDeps } from '../src/application/session-removal.js';
import { hiddenSession, isNativeHidden, isRoleHidden, nativeSessionKey, roleSessionKey } from '../src/session-hidden.js';
import { lastMissionForNative, readAssociation } from '../src/application/session-missions.js';
import type { AssociationReceipt } from '../src/application/session-missions.js';

const P = 'c'.repeat(64);
const CLAUDE = '00000000-0000-4000-8000-0000000000a1';
const CODEX = 'thread-0003-inactive';
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'fleet-session-removal-')); process.env.OURS_FLEET_HOME = home; });
afterEach(() => { delete process.env.OURS_FLEET_HOME; rmSync(home, { recursive: true, force: true }); });

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const associations = () => join(home, '.ours-fleet', 'session-associations');
function link(roleId: string, native?: { harness: 'claude' | 'codex'; nativeId: string }) {
  mkdirSync(join(associations(), 'links'), { recursive: true });
  writeFileSync(join(associations(), 'links', `${sha(`role:${roleId}`)}.json`), JSON.stringify({ version: 1, roleId, cid: `${roleId}@${P}`,
    taskId: 'task-1', roomId: '01ROOM', state: 'attached', requestId: 'req-attach-1', updatedAt: 'x', ...(native ? { native } : {}) }));
}
function history(native: { harness: 'claude' | 'codex'; nativeId: string }) {
  mkdirSync(join(associations(), 'history'), { recursive: true });
  writeFileSync(join(associations(), 'history', `${sha(`native:${native.harness}:${native.nativeId}`)}.json`), JSON.stringify({ taskId: 'task-1', at: 'x' }));
}
const nativeRow = (id: string, harness: 'claude' | 'codex', nativeId: string) => ({
  role: { id, config: { name: 'Terminal work', harness: 'claude-code' }, nativeParticipation: { harness, cid: `${id}@${P}`, nativeId } },
  status: { supervisor: { liveness: 'unknown' } },
}) as never;
const durableRow = (id: string, liveness: string) => ({
  role: { id, lifetime: 'temporary', durableSession: true, config: { name: 'Ours session', harness: 'codex' } },
  status: { supervisor: { liveness } },
}) as never;

function fixture(rows: unknown[], overrides: Partial<SessionRemovalDeps> = {}) {
  const calls: string[] = [];
  let listed = rows;
  const deps: SessionRemovalDeps = {
    rows: async () => listed as never,
    finish: async (roleId,_,_guard,native) => {
      calls.push(native ? `finish:${roleId}` : `stop:${roleId}`);
      listed=native?[]:[durableRow(roleId,'stopped')];
      return {state:'succeeded'};
    },
    detach: async input => {
      calls.push(`detach:${input.roleId}:${input.taskId}`);
      rmSync(join(associations(), 'links', `${sha(`role:${input.roleId}`)}.json`), { force: true });
      return { requestId: input.requestId, operation: 'detach', roleId: input.roleId, taskId: input.taskId, state: 'succeeded', hash: 'h', updatedAt: 'x' } satisfies AssociationReceipt;
    },
    forgetNative: async (harness, id) => { calls.push(`forget:${harness}:${id}`); },
    managedStateExists: () => true,
    ...overrides,
  };
  return { service: new SessionRemovalService(deps), calls, setRows: (next: unknown[]) => { listed = next; } };
}

describe('session removal (hide, reversible)', () => {
  it('a native session: Finish, detach, then hide; identity, key and history stay; Restore brings back the same session, standalone and in no mission', async () => {
    const native = { harness: 'claude' as const, nativeId: CLAUDE };
    link('claude-terminal-1', native); history(native);
    const { service, calls } = fixture([nativeRow('claude-terminal-1', 'claude', CLAUDE)]);
    expect(await service.removeRole('claude-terminal-1', 'remove-action-1')).toEqual({ removed: true, key: nativeSessionKey('claude', CLAUDE), restorable: true });
    expect(calls).toEqual(['finish:claude-terminal-1', 'detach:claude-terminal-1:task-1', `forget:claude:${CLAUDE}`]);
    expect(isNativeHidden('claude', CLAUDE)).toBe(true);
    expect(hiddenSession(nativeSessionKey('claude', CLAUDE))).toMatchObject({ origin: 'native', harness: 'claude', name: 'Terminal work', nativeId: CLAUDE, cid: `claude-terminal-1@${P}` });
    expect(lastMissionForNative('claude', CLAUDE)).toBe('task-1'); // history kept
    expect(service.list()).toEqual([expect.objectContaining({ key: nativeSessionKey('claude', CLAUDE), name: 'Terminal work', harness: 'claude', restorable: true })]);
    expect(service.restore(nativeSessionKey('claude', CLAUDE))).toMatchObject({ restored: true, key: nativeSessionKey('claude', CLAUDE), nativeId: CLAUDE });
    expect(isNativeHidden('claude', CLAUDE)).toBe(false);
    expect(readAssociation('claude-terminal-1')).toBeUndefined(); // no mission rejoin
    expect(calls.filter(call => call.startsWith('finish') || call.startsWith('stop'))).toEqual(['finish:claude-terminal-1']); // no restart
    expect(service.list()).toEqual([]);
  });

  it('an unconfirmed or failed Finish removes nothing', async () => {
    for (const outcome of [{ state: 'uncertain' as const }, { state: 'failed' as const, reason: 'the built-in /exit command is unavailable' }]) {
      const { service, calls } = fixture([nativeRow('claude-terminal-2', 'claude', CLAUDE)], { finish: async () => outcome });
      await expect(service.removeRole('claude-terminal-2')).rejects.toMatchObject({ code: 'backend_failure', options: { details: { finish: outcome.state } } });
      expect(isNativeHidden('claude', CLAUDE)).toBe(false);
      expect(calls).toEqual([]);
    }
  });

  it('a failed or unanswered detach removes nothing', async () => {
    link('claude-terminal-3', { harness: 'claude', nativeId: CLAUDE });
    const { service } = fixture([nativeRow('claude-terminal-3', 'claude', CLAUDE)], {
      detach: async input => ({ requestId: input.requestId, operation: 'detach', roleId: input.roleId, taskId: input.taskId, state: 'running', hash: 'h', updatedAt: 'x' }),
    });
    await expect(service.removeRole('claude-terminal-3')).rejects.toMatchObject({ options: { details: { settling: true, status: 'checking' } } });
    expect(isNativeHidden('claude', CLAUDE)).toBe(false);
    expect(readAssociation('claude-terminal-3')).toMatchObject({ state: 'attached' });
  });

  it('a session started in Ours is stopped, then hidden with its state kept; it is restorable only while that state exists', async () => {
    let exists = true;
    const { service, calls } = fixture([durableRow('ours-session-1', 'running')], { managedStateExists: () => exists });
    expect(await service.removeRole('ours-session-1')).toEqual({ removed: true, key: roleSessionKey('ours-session-1'), restorable: true });
    expect(calls).toEqual(['stop:ours-session-1']);
    expect(isRoleHidden('ours-session-1')).toBe(true);
    exists = false;
    expect(service.list()).toEqual([expect.objectContaining({ key: roleSessionKey('ours-session-1'), origin: 'ours', restorable: false })]);
    expect(() => service.restore(roleSessionKey('ours-session-1'))).toThrow(/can no longer be restored/);
    exists = true;
    expect(service.restore(roleSessionKey('ours-session-1'))).toMatchObject({ restored: true, roleId: 'ours-session-1' });
    expect(isRoleHidden('ours-session-1')).toBe(false);
  });

  it('a configured agent is not a session: its destructive Delete stays with RoleRemovalService', async () => {
    const { service, calls } = fixture([{ role: { id: 'assistant', configured: true, lifetime: 'permanent' }, status: { supervisor: { liveness: 'running' } } }]);
    expect(await service.removeRole('assistant')).toBeUndefined();
    expect(await service.removeRole('nobody')).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('an inactive native session is hidden without a Finish; a running one is refused', async () => {
    const { service, calls, setRows } = fixture([nativeRow('codex-live', 'codex', CODEX)]);
    await expect(service.removeNative('codex', CODEX)).rejects.toMatchObject({ code: 'conflict' });
    setRows([]);
    expect(await service.removeNative('codex', CODEX, 'Saved work')).toMatchObject({ removed: true, key: nativeSessionKey('codex', CODEX) });
    expect(calls).toEqual([`forget:codex:${CODEX}`]);
    await expect(service.removeNative('claude', 'not-a-uuid')).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('a failure to end the live registration unhides the session again', async () => {
    const { service } = fixture([], { forgetNative: async () => { throw new Error('daemon unreachable'); } });
    await expect(service.removeNative('codex', CODEX)).rejects.toMatchObject({ code: 'backend_failure' });
    expect(isNativeHidden('codex', CODEX)).toBe(false);
  });

  it('hidden sessions are left out of the session listing until Restore', async () => {
    const { FleetQueryService } = await import('../src/application/fleet-query-service.js');
    const query = new FleetQueryService({ repository: { list: async () => [] } as never, supervisor: {} as never,
      nativeParticipants: async () => [{ harness: 'claude' as const, cid: `claude-terminal-4@${P}`, name: 'claude-terminal-4', nativeId: CLAUDE, lastSeen: Date.now() }] });
    const { service } = fixture([]);
    await service.removeNative('claude', CLAUDE);
    expect(await query.list(true)).toEqual([]);
    service.restore(nativeSessionKey('claude', CLAUDE));
    expect((await query.list(true)).map(row => row.role.id)).toEqual(['claude-terminal-4']);
  });
});

it('never hides a new native activation using a prior successful receipt',async()=>{
  const {service,calls}=fixture([nativeRow('Native','claude',CLAUDE)],{
    finish:async()=>({state:'succeeded'}),
  });
  await expect(service.removeRole('Native','old-receipt')).rejects.toMatchObject({code:'stale_state'});
  expect(calls).toEqual([]);
  expect(isNativeHidden('claude',CLAUDE)).toBe(false);
});
it('never hides a managed session that has resumed since the stop',async()=>{
  const {service}=fixture([durableRow('Ours','running')],{finish:async()=>({state:'succeeded'})});
  await expect(service.removeRole('Ours','old-receipt')).rejects.toMatchObject({code:'stale_state'});
  expect(isRoleHidden('Ours')).toBe(false);
});
