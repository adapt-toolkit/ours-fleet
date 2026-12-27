import { it, expect, vi } from 'vitest';
import { nativeMembershipMonitor } from '../src/application/native-membership.js';

function setup() {
  const terminal = {
    name: 'N',
    nativeId: 'n',
    generation: 'first',
    cid: 'N@one',
    harness: 'claude' as const,
    lastSeen: 1,
    activity: 'idle' as const,
    permissions: false,
    permissionsObserved: false,
    inputAvailable: false,
    interruptAvailable: false,
    finishAvailable: false,
    nativeRuntime: 'external' as const,
  };
  const desktop = {
    name: 'D',
    nativeId: 'd',
    path: '/fake',
    grant: 'g',
    title: 'Desktop',
    cid: '',
    harness: 'codex' as const,
    lastSeen: 1,
    activity: 'idle' as const,
    permissions: false,
    permissionsObserved: false,
    inputAvailable: false,
    interruptAvailable: false,
    finishAvailable: false,
    nativeRuntime: 'external' as const,
    nativeClient: 'codex-app' as const,
  };
  const rows: Array<typeof desktop | typeof terminal> = [terminal, desktop];
  const changed = vi.fn(),
    retireEndedPermissions = vi.fn(),
    adopt = vi.fn(async () => {});
  const refreshMembership = vi.fn(async () => rows);
  const tick = nativeMembershipMonitor(
    { refreshMembership, retireEndedPermissions },
    adopt,
    changed,
  );
  return {
    terminal,
    desktop,
    rows,
    changed,
    tick,
    retireEndedPermissions,
    adopt,
    refreshMembership,
  };
}
it('notifies capability, title, activity and generation changes but ignores heartbeats and order', async () => {
  const { tick, terminal, desktop, rows, changed, retireEndedPermissions, refreshMembership } =
    setup();
  await tick();
  terminal.lastSeen++;
  rows.reverse();
  await tick();
  expect(changed).toHaveBeenCalledTimes(1);
  for (const key of [
    'permissions',
    'permissionsObserved',
    'inputAvailable',
    'interruptAvailable',
    'finishAvailable',
  ] as const) {
    terminal[key] = true;
    await tick();
  }
  desktop.title = 'New';
  await tick();
  Object.assign(terminal, { activity: 'running' });
  await tick();
  expect(changed).toHaveBeenCalledTimes(8);
  expect(retireEndedPermissions).toHaveBeenCalledTimes(1);
  terminal.generation = 'second';
  await tick();
  rows.pop();
  await tick();
  expect(changed).toHaveBeenCalledTimes(10);
  expect(retireEndedPermissions).toHaveBeenCalledTimes(3);
  expect(refreshMembership).toHaveBeenCalledTimes(11);
});
it('does not overlap checks or convert an unavailable grant into a removal', async () => {
  const { tick, changed, retireEndedPermissions, refreshMembership, adopt } = setup();
  await Promise.all([tick(), tick()]);
  expect(adopt).toHaveBeenCalledTimes(1);
  refreshMembership.mockRejectedValueOnce(Error('read failed'));
  await expect(tick()).rejects.toThrow('read failed');
  await tick();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(retireEndedPermissions).toHaveBeenCalledTimes(1);
});
it('retries failed permission retirement on the next pass', async () => {
  const { tick, changed, retireEndedPermissions } = setup();
  retireEndedPermissions.mockImplementationOnce(() => {
    throw Error('locked');
  });
  await expect(tick()).rejects.toThrow('locked');
  await tick();
  expect(changed).toHaveBeenCalledTimes(1);
  expect(retireEndedPermissions).toHaveBeenCalledTimes(2);
});
