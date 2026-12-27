import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NativeConversations } from '../src/application/native-conversations.js';
import { nativeParticipationRoot, type NativeHarness } from '../src/native-participation.js';
let dir: string;
let service: NativeConversations;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ns-'));
  vi.stubEnv('OURS_FLEET_HOME', dir);
  service = new NativeConversations();
});
afterEach(() => {
  service.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function registry(harness: NativeHarness) {
  const row = {
    name: 'session-first',
    nativeId: '11111111-1111-4111-8111-111111111111',
    harness,
    cid: 'session-first@' + 'f'.repeat(64),
    generation: 'first',
    lastSeen: 123,
  };
  const locator = { ...row, grant: 'g' };
  const grant = { grant: 'g', codexSocket: join(dir, 'no-socket') };
  const registry = {
    list: () => [{ ...row }],
    participant: () => ({ ...locator }),
    authorization: () => ({ ...grant }),
    claudeInputAvailable: () => false,
    claudeActivity: () => 'waiting',
    claudePermissionsObserved: () => true,
    claudePermissionsAnswered: () => false,
    claudeInterruptAvailable: () => true,
    claudeFinishAvailable: () => false,
    claudeClient: () => 'claude-app',
    conversationDirectory: () => undefined,
  };
  Object.assign(service, { registry });
  return { row, locator, grant };
}

it.each(['claude', 'codex'] as const)(
  'tracks the exact %s binding across cache hits',
  async (harness) => {
    const { row, locator, grant } = registry(harness);
    const session = await service.session(row.name);
    expect(session).toBeDefined();
    expect(await service.session(row.name)).toBe(session);
    expect((await session!.snapshot()).alive).toBe(true);
    locator.nativeId = '22222222-2222-4222-8222-222222222222';
    expect((await session!.snapshot()).alive).toBe(false);
    expect(await service.session(row.name)).toBeUndefined();
    row.nativeId = locator.nativeId;
    row.generation = locator.generation = 'second';
    const replacement = await service.session(row.name);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(session);
    grant.grant = 'revoked';
    expect((await replacement!.snapshot()).alive).toBe(false);
    expect(await service.session(row.name)).toBeUndefined();
  },
);

it('refuses a provider change between listing and resolution', async () => {
  const { row, locator } = registry('codex');
  locator.harness = 'claude';
  expect(await service.session(row.name)).toBeUndefined();
});
it('projects terminal capabilities and runtime ownership independently', () => {
  const { row } = registry('claude');
  expect(service.list()[0]).toMatchObject({
    inputAvailable: false,
    activity: 'waiting',
    permissions: false,
    permissionsObserved: true,
    interruptAvailable: true,
    finishAvailable: false,
    nativeClient: 'claude-app',
    nativeRuntime: 'external',
  });
  service.runtime(row.name, true);
  service.hosted(row.name, true);
  expect(service.list()[0]).toMatchObject({
    permissions: true,
    finishAvailable: true,
    nativeRuntime: 'hosted',
  });
});
it('does not open a codex terminal without a socket', async () => {
  const { grant, row } = registry('codex');
  expect(service.list()[0]).toMatchObject({
    inputAvailable: true,
    permissions: false,
    permissionsObserved: false,
    interruptAvailable: true,
    finishAvailable: true,
    nativeClient: 'terminal',
  });
  grant.codexSocket = '';
  expect(await service.session(row.name)).toBeUndefined();
});

it.each(['claude', 'codex'] as const)(
  'retires the cached %s transport when its endpoint changes',
  async (harness) => {
    const { row, locator, grant } = registry(harness);
    const session = await service.session(row.name);
    if (harness === 'claude') Object.assign(locator, { activation: 'new-activation' });
    else grant.codexSocket = join(dir, 'another-socket');
    expect((await session!.snapshot()).alive).toBe(false);
    const fresh = await service.session(row.name);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(session);
  },
);
it.each([undefined, 'first'])(
  'reads the original participant transcript location with generation %s',
  async (generation) => {
    const { row, locator, grant } = registry('codex');
    Object.assign(row, { generation });
    Object.assign(locator, { generation });
    expect(await service.session(row.name)).toBeDefined();
    const key = row.cid + ':' + grant.grant + (generation ? ':' + generation : '');
    const path = join(
      nativeParticipationRoot(),
      'native-conversations',
      createHash('sha256').update(key).digest('hex'),
      '.conversation',
    );
    expect(existsSync(path)).toBe(true);
  },
);

it('uses one projection per participant for lease, capabilities, and waiting status', async () => {
  const { row } = registry('claude');
  const registryRef = await service.participation();
  const activity = vi.spyOn(registryRef, 'claudeActivity').mockReturnValue('running');
  const list = vi.spyOn(registryRef, 'list');
  const participant = vi.spyOn(registryRef, 'participant');
  expect(await service.refreshMembership()).toMatchObject([
    { name: row.name, activity: 'running', permissionsObserved: true },
  ]);
  expect(activity).toHaveBeenCalledTimes(1);
  expect(list).toHaveBeenCalledTimes(1);
  expect(participant).toHaveBeenCalledTimes(1);
});
