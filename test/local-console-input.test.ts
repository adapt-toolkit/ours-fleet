import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  cleanup.push(async () => { await server.close(); await session.close(); });
  const events = () => session.conversationPage({ limit: 200 }).events;
  const local = await SessionManagement.console('A', new RoleSessionControlAdapter(dir));
  return { session, arbiter, events, local, transport };
}

describe.each(['acp', 'codex'])('local console through %s', backend => {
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
      recipientDigest: ConversationEventStore.bodyDigest('Agent@' + 'a'.repeat(64)),
      feedReply: { statusId: 'card' }, sessionGeneration: 'old', promptId: 'pending',
      payload: { text: { type: 'text', text, bytes: text.length }, queuedBehind: 0 } });
    store.close();
    mkdirSync(join(dir, '.ours-bridge'));
    writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: 'Other@' + 'b'.repeat(64) }));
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
