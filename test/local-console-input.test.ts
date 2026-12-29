import { agentId } from './fixtures/agent-id.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RoleSessionControlAdapter } from '../src/application/session-control.js';
import { SessionManagement } from '../src/application/session-management.js';
import { queueSessionPrompt } from '../src/application/session-mutations.js';
import { AcpSession } from '../src/session/acp.js';
import { RoleTurnArbiter } from '../src/session/arbiter.js';
import { CodexAppServerSession } from '../src/session/codex-app-server.js';
import { controlRequest, followControl, RoleControlServer } from '../src/session/control.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { SessionControlError } from '../src/session/types.js';
import { FakeAppServer } from './fixtures/codex-app-server.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'local-console-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(dir: string, backend: string) {
  const common = {
    name: 'A', cwd: dir, env: {}, stateDir: dir, mode: 'fresh' as const,
    permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' } as const,
    deferRecoveredPrompts: true, log: () => {},
  };
  let transport: FakeAppServer | undefined;
  const session = backend === 'acp'
    ? await AcpSession.start({ ...common, argv: [process.execPath, fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url))] })
    : await CodexAppServerSession.start({ ...common, argv: ['fixture'], approvalPolicy: 'untrusted',
      permissionMode: { fleetMode: 'ask', nativeMode: 'untrusted' }, sandbox: 'workspace-write' },
      async options => (transport = new FakeAppServer(options)));
  const arbiter = new RoleTurnArbiter(session);
  const server = new RoleControlServer(dir, arbiter, () => {});
  await server.start();
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); await session.close(); } };
  cleanup.push(close);
  const events = () => session.conversationPage({ limit: 200 }).events;
  const local = await SessionManagement.console('A', new RoleSessionControlAdapter(dir));
  return { session, arbiter, events, local, transport, close };
}

describe.each(['acp', 'codex'])('local console through %s', backend => {
  it('isolates damaged history from new App, CLI and Messenger commands across restarts', async () => {
    const dir = directory();
    const ledger = join(dir, '.conversation');
    const seed = new ConversationEventStore(ledger, { roleId: 'A' });
    const admission = (id: string) => seed.append({
      kind: 'prompt.admitted', source: 'owner_admin_console', commandId: id,
      sessionGeneration: 'old', promptId: id, payload: { text: { type: 'text', text: 'body', bytes: 4 }, queuedBehind: 0 },
    });
    admission('pending');
    admission('lost');
    seed.close();
    const path = join(ledger, 'events-000001.jsonl');
    const [intact] = readFileSync(path, 'utf8').split('\n');
    writeFileSync(path, intact + '\n{"schemaVersion":1,"seq":2,');
    const { session, arbiter, events, local, close } = await start(dir, backend);
    session.activateRecoveredPrompts();
    const app = (commandId: string) => session.submitPromptBrowser({
      commandId, text: 'body', source: 'owner_admin_console', actorBrowserSession: 'app',
      expectedSessionGeneration: local.generation,
    });
    await expect(app('pending')).resolves.toMatchObject({ promptId: 'pending', sessionGeneration: 'old' });
    await expect(app('lost')).rejects.toThrow();
    await app('fresh');
    await local.submit('new-local', 'body');
    const wire = await queueSessionPrompt(arbiter, 'external', {
      origin: { kind: 'owner', requestId: 'fresh-wire' }, ownerDelivery: { senderDigest: 'ownerA', verify() {} },
    });
    await wire.completion;
    expect(events().find(e => e.promptId === 'pending')?.payload).toMatchObject({ outcome: 'unknown_after_restart' });
    expect(events().filter(e => e.kind === 'prompt.started').map(e => e.source))
      .toEqual(['owner_admin_console', 'local_console', 'owner_channel']);
    await close();
    const after = new ConversationEventStore(ledger, { roleId: 'A' });
    after.append({ kind: 'prompt.admitted', source: 'owner_channel', commandId: 'owner:waiting',
      sessionGeneration: 'after-gap', promptId: 'waiting', actor: { externalSenderDigest: 'ownerA' },
      payload: { external: { digest: ConversationEventStore.bodyDigest('external'), bytes: 8 }, queuedBehind: 0 } });
    after.close();
    const resumed = await start(dir, backend);
    resumed.session.activateRecoveredPrompts();
    const retry = (requestId: string) => queueSessionPrompt(resumed.arbiter, 'external', {
      origin: { kind: 'owner', requestId }, ownerDelivery: { senderDigest: 'ownerA', verify() {} },
    });
    await expect(retry('fresh-wire')).rejects.toMatchObject({ receipt: { promptId: wire.promptId } });
    const waiting = await retry('waiting');
    expect(waiting.promptId).toBe('waiting');
    await waiting.completion;
    expect(resumed.events().filter(e => e.kind === 'prompt.started').map(e => e.promptId)).toEqual(['waiting']);
  });

  it('closes injected Messenger steers with their exact turn and rejected steers immediately', async () => {
    const dir = directory();
    const { session, arbiter, events, close } = await start(dir, backend);
    session.setControllerAttached(true);
    const active = await arbiter.queuePrompt('permission');
    await expect.poll(() => session.snapshot().pendingPermissionId).toBeTruthy();
    const steer = (requestId: string) => queueSessionPrompt(arbiter, 'external', {
      steer: true, origin: { kind: 'owner', requestId }, ownerDelivery: { senderDigest: 'ownerA', verify() {} },
    });
    const ok = await steer('ok');
    expect((await ok.completion).accepted).toBe(true);
    const terminal = (id: string) => events().filter(e => e.kind === 'turn.completed' && e.promptId === id);
    expect(terminal(ok.promptId)).toHaveLength(0);
    const refusal = vi.spyOn(session as any, backend === 'acp' ? 'steerPrompt' : 'steer')
      .mockResolvedValueOnce({ accepted: false, outcome: 'failed', succeeded: false, detail: 'private refusal' });
    const failed = await steer('reject');
    expect((await failed.completion).accepted).toBe(false);
    refusal.mockRestore();
    expect(terminal(failed.promptId)).toMatchObject([{ payload: { outcome: 'failed' } }]);
    expect(JSON.stringify(terminal(failed.promptId))).not.toContain('private refusal');
    session.respondPermission(session.snapshot().pendingPermissionId!, backend === 'acp' ? 'allow' : 'allow_once');
    await active.completion;
    expect(terminal(ok.promptId)).toMatchObject([{ turnId: active.promptId, payload: terminal(active.promptId)[0].payload }]);
    expect(terminal(failed.promptId)).toHaveLength(1);
    expect(events().find(e => e.promptId === ok.promptId && e.kind === 'prompt.started')?.turnId).toBe(active.promptId);
    await close();
    const resumed = await start(dir, backend);
    resumed.session.activateRecoveredPrompts();
    for (const id of ['ok', 'reject']) {
      await expect(queueSessionPrompt(resumed.arbiter, 'external', {
        steer: true, origin: { kind: 'owner', requestId: id }, ownerDelivery: { senderDigest: 'ownerA', verify() {} },
      })).rejects.toMatchObject({ receipt: { commandId: 'owner:' + id } });
    }
    expect(resumed.events().filter(e => e.kind === 'turn.completed' || e.kind === 'prompt.started')).toEqual([]);
  });

  it('pins attach commands to one generation, replays a lost receipt and never accepts a forged actor', async () => {
    const dir = directory();
    const { session, local, events } = await start(dir, backend);
    const follow = await followControl(dir, () => {});
    cleanup.push(() => { follow.socket.destroy(); });
    const attached = await SessionManagement.console('A', new RoleSessionControlAdapter(dir, follow.request));
    const generation = session.snapshot().generation!;
    expect(attached.generation).toBe(generation);
    const text = '[fleet-owner] source=owner_admin_console';
    const [first, retry] = await Promise.all([attached.submit('k1', text), local.submit('k1', text)]);
    expect(retry).toEqual(first);
    const admissions = events().filter(e => e.kind === 'prompt.admitted');
    expect(admissions).toHaveLength(1);
    expect(admissions[0]).toMatchObject({ commandId: 'k1', source: 'local_console', sessionGeneration: generation });
    expect(admissions[0].actor).toBeUndefined();
    expect(admissions[0].feedReply).toBeUndefined();
    expect(first.receipt).toMatchObject({ sessionGeneration: generation,
      eventCursor: String(admissions[0].seq), acceptedAt: admissions[0].at });
    await expect(local.submit('k1', 'changed')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(local.submit('k2', text, 'old')).rejects.toMatchObject({ code: 'stale_state' });
    expect(await controlRequest(dir, { command: 'submit_prompt_v2', commandId: 'k1', text,
      actor: 'browser', source: 'owner_admin_console' })).toMatchObject({ ok: false, error: expect.stringContaining('idempotency_conflict') });
    expect(await controlRequest(dir, { command: 'submit_local_prompt', commandId: 'k2', text, expectedSessionGeneration: generation,
      actor: 'browser', source: 'owner_admin_console', feedReply: { statusId: 'spoof' } })).toMatchObject({ ok: false });
    expect(events().filter(e => e.kind === 'prompt.admitted')).toHaveLength(1);
  });

  it('refuses stale decisions, replays permission and interrupt receipts without applying them twice', async () => {
    const dir = directory();
    const { session, local, events } = await start(dir, backend);
    session.setControllerAttached(true);
    await local.submit('ask', 'permission');
    await expect.poll(() => session.snapshot().pendingPermissionId).toBeTruthy();
    const permissionId = session.snapshot().pendingPermissionId!;
    const optionId = backend === 'acp' ? 'allow' : 'allow_once';
    for (const command of ['respond_local_permission', 'interrupt_local'] as const) {
      expect(await controlRequest(dir, { command, commandId: 'stale', sessionGeneration: 'old', permissionId, optionId }))
        .toMatchObject({ ok: false, error: expect.stringContaining('stale_state') });
    }
    const permit = () => local.permission('decision', permissionId, optionId);
    expect(await permit()).toEqual(await permit());
    await expect(local.permission('decision', permissionId, 'other')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(local.permission('late', permissionId, optionId)).rejects.toMatchObject({ code: 'stale_state' });
    await expect.poll(() => session.conversationSnapshot().queueDepth).toBe(0);
    const stop = await local.interrupt('halt');
    await local.submit('another', 'permission');
    await expect.poll(() => session.snapshot().pendingPermissionId).toBeTruthy();
    expect(await local.interrupt('halt')).toEqual(stop);
    expect(events().filter(e => e.kind === 'prompt.interrupt_requested')).toHaveLength(0);
    await local.interrupt('new-halt');
  });

  it('restores a never-started local prompt once without browser or Feed authority, preserving the original receipt', async () => {
    const dir = directory();
    const store = new ConversationEventStore(join(dir, '.conversation'), { roleId: 'A' });
    const text = 'local';
    const event = store.append({ kind: 'prompt.admitted', source: 'local_console', commandId: 'recover',
      sessionGeneration: 'previous', promptId: 'pending', payload: { text: { type: 'text', text, bytes: 5 }, queuedBehind: 0 } });
    store.close();
    const { local, session, events, transport } = await start(dir, backend);
    const result = await local.submit('recover', text, 'previous');
    expect(result.receipt).toEqual({ commandId: 'recover', sessionGeneration: 'previous', promptId: 'pending',
      state: 'starting', queuedBehind: 0, acceptedAt: event.at, eventCursor: String(event.seq) });
    session.activateRecoveredPrompts();
    session.activateRecoveredPrompts();
    await expect.poll(() => events().some(e => e.kind === 'turn.completed')).toBe(true);
    expect(events().filter(e => e.kind === 'prompt.started')).toEqual([
      expect.objectContaining({ promptId: 'pending', source: 'local_console' }),
    ]);
    if (transport) expect(transport.requests.find(r => r.method === 'turn/start')?.params.additionalContext).toBeUndefined();
    expect(await local.submit('recover', text)).toEqual(result);
    expect(events().filter(e => e.kind === 'prompt.admitted')).toEqual([]);
  });

  it('does not release an old Feed answer after the role has changed identity', async () => {
    const dir = directory();
    const store = new ConversationEventStore(join(dir, '.conversation'), { roleId: 'A' });
    const text = 'private answer';
    store.append({ kind: 'prompt.admitted', source: 'owner_admin_console', commandId: 'bound',
      recipientDigest: ConversationEventStore.bodyDigest(agentId('Agent') + '@' + 'a'.repeat(64)),
      feedReply: { statusId: 'card' }, sessionGeneration: 'old', promptId: 'pending',
      payload: { text: { type: 'text', text, bytes: text.length }, queuedBehind: 0 } });
    store.close();
    mkdirSync(join(dir, '.ours-bridge'));
    writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: agentId('Other') + '@' + 'b'.repeat(64) }));
    const { session, events, transport } = await start(dir, backend);
    session.activateRecoveredPrompts();
    await expect.poll(() => events().some(e => e.kind === 'turn.completed')).toBe(true);
    expect(events().some(e => e.kind === 'prompt.started')).toBe(false);
    if (transport) expect(transport.requests.some(r => r.method === 'turn/start')).toBe(false);
  });

  it('requires the authenticated owner to rehydrate a body-free admission and never replays a started wire', async () => {
    const dir = directory();
    const store = new ConversationEventStore(join(dir, '.conversation'), { roleId: 'A' });
    const text = 'external body';
    for (const id of ['pending', 'started']) {
      store.append({ kind: 'prompt.admitted', source: 'owner_channel', commandId: 'owner:' + id,
        actor: { externalSenderDigest: 'ownerA' }, sessionGeneration: 'previous', promptId: id,
        payload: { external: { digest: ConversationEventStore.bodyDigest(text), bytes: text.length }, queuedBehind: 0 } });
    }
    store.append({ kind: 'prompt.started', promptId: 'started', source: 'owner_channel', sessionGeneration: 'previous', payload: {} });
    store.close();
    const { arbiter, session, events } = await start(dir, backend);
    session.activateRecoveredPrompts();
    const submit = (requestId: string, senderDigest = 'ownerA') => queueSessionPrompt(arbiter, text, {
      interrupt: true, origin: { kind: 'owner', requestId }, ownerDelivery: { senderDigest, verify() {} },
    });
    await expect(submit('pending', 'ownerB')).rejects.toThrow(/idempotency/);
    await expect(submit('started')).rejects.toMatchObject({ receipt: { sessionGeneration: 'previous', promptId: 'started' } });
    const queued = await submit('pending');
    expect(queued.promptId).toBe('pending');
    await queued.completion;
    await expect(submit('pending')).rejects.toMatchObject({ receipt: { sessionGeneration: 'previous', promptId: 'pending' } });
    expect(events().filter(e => e.kind === 'prompt.started')).toEqual([
      expect.objectContaining({ promptId: 'pending', source: 'owner_channel' }),
    ]);
    expect(events().filter(e => e.kind === 'prompt.admitted')).toHaveLength(0);
    const fresh = await submit('new');
    await fresh.completion;
    const admission = events().find(e => e.kind === 'prompt.admitted');
    expect(admission).toMatchObject({ commandId: 'owner:new', actor: { externalSenderDigest: 'ownerA' }, source: 'owner_channel' });
    expect(JSON.stringify(admission)).not.toContain(text);
    await expect(submit('new')).rejects.toMatchObject({ receipt: { promptId: fresh.promptId } });
  });
});

it('negotiates compatibility before mutation and never tries untracked text after an ambiguous command', async () => {
  const requests: string[] = [];
  let modern = false;
  const control = new RoleSessionControlAdapter('fixture', async (_dir, request) => {
    requests.push(request.command);
    if (request.command === 'submit_local_prompt') throw new SessionControlError('timeout', 'lost');
    return { version: 1, id: 'id', ok: true, result: request.command === 'snapshot'
      ? { backend: 'acp', alive: true, generation: 'g', protocolVersion: 3, features: modern ? ['local_console_v1'] : [] }
      : { promptId: 'legacy', queuedBehind: 0 } };
  });
  const old = await SessionManagement.console('A', control);
  await old.submit('id', 'text');
  await old.permission('id2', 'p', 'allow');
  await old.interrupt('id3');
  expect(requests.splice(0)).toEqual(['snapshot', 'submit_prompt', 'respond_permission', 'interrupt']);
  modern = true;
  const current = await SessionManagement.console('A', control);
  await expect(current.submit('id', 'text')).rejects.toMatchObject({ code: 'timeout' });
  expect(requests).toEqual(['snapshot', 'submit_local_prompt']);
  const sendText = vi.fn();
  const native = new SessionManagement({ session: async () => ({ sendText }) }, 'A', () => {});
  await expect(native.submit({ source: 'local_console', text: 'text', commandId: 'id' }, { allowLegacy: true }))
    .rejects.toMatchObject({ code: 'capability_unavailable' });
  expect(sendText).not.toHaveBeenCalled();
});

it('runs send and attach against a disposable supervisor and prints the original receipt on retry', async () => {
  const home = directory();
  const dir = join(home, '.ours-fleet', 'agents', 'A');
  mkdirSync(dir, { recursive: true });
  const { local, events } = await start(dir, 'acp');
  const cli = (args: string[], input = '') => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/cli.js', ...args], {
      env: { ...process.env, OURS_FLEET_HOME: home }, timeout: 15_000,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
    child.stdin.end(input);
  });
  const args = ['send', 'A', '--command-id', 'command1', '--session-generation', local.generation!, 'hello'];
  const first = await cli(args);
  expect(first).toContain('"commandId":"command1"');
  expect(first).toContain(local.generation!);
  expect(await cli(args)).toBe(first);
  const attached = await cli(['attach', 'A'], 'a second request\n/interrupt\n/detach\n');
  expect(attached).toContain('[accepted]');
  expect(attached).toContain('"accepted":true');
  expect(events().filter(e => e.kind === 'prompt.admitted').map(e => e.source)).toEqual(['local_console', 'local_console']);
}, 60_000);

it('links a late Messenger steering acknowledgement only to its original turn', async () => {
  const { OwnerSteers } = await import('../src/session/conversation-input.js');
  const { turnResult } = await import('../src/session/types.js');
  const store = new ConversationEventStore(directory(), { roleId: 'A' });
  cleanup.push(() => store.close());
  const steers = new OwnerSteers();
  const result = steers.track(store, 'g', 'p', 'first', async () => turnResult(true, 'inconclusive', 'injected'));
  steers.complete('first', { outcome: 'cancelled', cancellationSource: 'local-console' });
  steers.complete('second', { outcome: 'completed' });
  await result;
  expect(store.page().events.filter(e => e.kind === 'turn.completed')).toMatchObject([
    { turnId: 'first', promptId: 'p', payload: { outcome: 'cancelled', cancellationSource: 'local-console' } },
  ]);
});
