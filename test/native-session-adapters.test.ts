import { agentId } from './fixtures/agent-id.mjs';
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
    cid: agentId('session-first') + '@' + 'f'.repeat(64),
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

it('blocks input to a joined external Codex participant on a competing writer before dispatch while history stays readable',async()=>{
  const writers=await import('../src/codex-desktop.js');
  const {NativeCodexConversation}=await import('../src/application/native-codex-conversation.js');
  const read=vi.spyOn(NativeCodexConversation.prototype,'read').mockResolvedValue({status:'idle',messages:[],queued:[],finished:[]} as never);
  const submit=vi.spyOn(NativeCodexConversation.prototype,'submit').mockResolvedValue(undefined as never);
  const owner=vi.spyOn(writers,'codexOwnership').mockResolvedValue('elsewhere');
  try{
    const {row}=registry('codex');
    const session=(await service.session(row.name))!;
    await expect(session.submitPromptV2({commandId:'command-01',text:'Hi',source:'owner_admin_console',actorBrowserSession:'b'}))
      .rejects.toMatchObject({code:'conflict',options:{details:{reason:'active_session'}}});
    expect(owner).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  }finally{owner.mockRestore();read.mockRestore();submit.mockRestore();}
});

it.each(['claude', 'codex'] as const)(
  'refuses a command absent from the %s terminal without sending a prompt',
  async harness => {
    const { row } = registry(harness);
    const session = (await service.session(row.name))!;
    const submit = vi.spyOn(session, 'submitPromptV2');
    const sessionGeneration = (await session.snapshot()).sessionId!;
    await expect(session.runNativeCommand({
      sessionGeneration, command: 'not-offered', commandId: 'native-command-01',
    })).rejects.toMatchObject({ code: 'capability_unavailable' });
    expect(submit).not.toHaveBeenCalled();
  },
);
