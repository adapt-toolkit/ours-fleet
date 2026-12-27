import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import {
  activateChat,
  verifiedChatBinding,
  type ChatBinding,
} from '../src/assistant-chat/binding.js';
import { openChat } from '../src/assistant-chat/store.js';
import { AssistantIntents } from '../src/application/assistant-intents.js';

let home: string, binding: ChatBinding, active: string[], intents: AssistantIntents;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'intent-'));
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  vi.stubEnv('OURS_FLEET_HOME', home);
  const dir = agentDir('Assistant'),
    cid = 'Assistant@' + 'a'.repeat(64);
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  writeFileSync(
    join(dir, '.ours-bridge', 'descriptor.json'),
    JSON.stringify({ role: 'Assistant', cid, generation: 2, capability: 'test' }),
  );
  active = [];
  const runtime = {
    role: 'Assistant',
    dir,
    cid,
    generation: 2,
    capability: 'test',
    task: false,
    promptIds: () => active,
  };
  activateChat(runtime);
  binding = verifiedChatBinding(runtime)!;
  intents = new AssistantIntents(binding);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function message(
  side: 'owner' | 'assistant' = 'owner',
  scope = binding.scope,
  delivery = 'working',
  text = 'Restart Atlas',
) {
  const s = openChat(stateRoot());
  try {
    const key = 'p' + (active.length + 1);
    const { message_id } = s.commit(scope, { side, key, text, files: [] });
    s.db
      .prepare('UPDATE entries SET promptId=?,delivery=? WHERE id=?')
      .run(key, delivery, message_id);
    active.push(key);
    return message_id;
  } finally {
    s.close();
  }
}
import { OwnerTickets, runOnce } from '../src/application/owner-operations.js';
import { readFileSync, readdirSync } from 'node:fs';
const call = (source: string) => ({
  source,
  action: 'session.permission' as const,
  target: 'Atlas',
  params: {},
});
const restart = { action:'agent.restart' as const, target:'Atlas', params:{}, requestId:'restart-1' };
it('requires a current gesture for permissions in the live personal Assistant and consumes each ticket once', () => {
  const claims = new OwnerTickets();
  const source = message();
  const claim = claims.offer(binding, call(source));
  expect(claims.take('bad')).toBeUndefined();
  expect(claims.take(claim)?.input).toEqual(call(source));
  expect(claims.take(claim)).toBeUndefined();
  for (const bad of [
    message('assistant'),
    message('owner', 'other'),
    message('owner', binding.scope, 'failed'),
  ])
    expect(() => claims.offer(binding, call(bad))).toThrow();
  expect(() => claims.offer({ ...binding, agentFence: (f) => f() }, call(source))).toThrow();
  const stale = claims.offer(binding, call(source));
  active = [];
  expect(() => claims.take(stale)).toThrow();
});
it('does not turn a quoted instruction or forwarded card into authority', () => {
  const claims = new OwnerTickets(),
    source = message();
  const s = openChat(stateRoot());
  try {
    for (const text of ['> Restart Atlas', '«Restart Atlas»', '   ']) {
      s.db.prepare('UPDATE entries SET text=? WHERE id=?').run(text, source);
      expect(() => claims.offer(binding, call(source))).toThrow();
    }
  } finally {
    s.close();
  }
});
it('deduplicates across concurrency, changed inputs and a lost response without recording private request data', async () => {
  const claims = new OwnerTickets(),
    source = message();
  const get = () => claims.take(claims.offer(binding, call(source)))!;
  const work = vi.fn(async () => {
    throw Error('private token');
  });
  const results = await Promise.all([runOnce(get(), work), runOnce(get(), work)]);
  expect(results.map((r) => r.state)).toEqual(['uncertain', 'uncertain']);
  expect((await runOnce(get(), work)).state).toBe('uncertain');
  expect(work).toHaveBeenCalledTimes(1);
  const different = get();
  different.input.params = { reason: 'private token' };
  await expect(runOnce(different, work)).rejects.toThrow('conflict');
  const dir = join(stateRoot(), 'assistant-chat', 'operations');
  const files = readdirSync(dir, { withFileTypes: true }).filter((x) => x.isFile());
  expect(files).toHaveLength(1);
  expect(readFileSync(join(dir, files[0].name), 'utf8')).not.toContain('private token');
});
it('replays the bounded receipt, not the action, when the result was delivered before restart', async () => {
  const claims = new OwnerTickets(),
    source = message();
  const get = () => claims.take(claims.offer(binding, call(source)))!;
  const work = vi.fn(async () => ({ state: 'accepted', actionId: 'abcdef' }));
  expect(await runOnce(get(), work)).toEqual(await runOnce(get(), work));
  expect(work).toHaveBeenCalledOnce();
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMcpEndpoint } from '../src/agent-ours/mcp-endpoint.js';
import { startWebControlServer, requestWebControl } from '../src/web/control.js';
import { ownerTicket, executeOwner } from '../src/web/owner-runner.js';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { writeV2Fixture } from './v2-fixture.js';
import { resolve } from 'node:path';
import type { WebServices } from '../src/web/server.js';
import { socketPath } from '../src/socket-path.js';
import { directWords } from '../src/application/owner-source.js';
import { requireChoice, requireTarget, requireExactTarget } from '../src/web/owner-consent.js';

it('uses original direct choices and ignores quoted choices or a different target', () => {
  const claims = new OwnerTickets(),
    source = message();
  const claim = claims.take(claims.offer(binding, call(source)))!;
  claim.words = directWords(
    'Перезапусти Atlas с чистого листа. Sonnet 5.6 medium.\n> Opus 5.9 high',
  );
  claim.input.action = 'session.permission';
  claim.input.params.confirmation = 'Atlas';
  expect(() => requireTarget(claim)).not.toThrow();
  expect(() => requireChoice(claim, 'Atlas')).not.toThrow();
  expect(() => requireChoice(claim, 'Opus')).toThrow();
  claim.words = directWords('Перезапусти Atlas-Dev');
  expect(() => requireTarget(claim)).toThrow();
  claim.input.target = 'Other';
  expect(() => requireTarget(claim)).toThrow();
});
it('rejects edited and stale Telegram, generation replacement, and post-admission substitution', () => {
  const claims = new OwnerTickets(),
    source = message();
  const id = 'tg1_' + 'b'.repeat(64),
    turn = active;
  const tg = {
    id,
    sourceId: id,
    edited: false,
    updateId: 1,
    routeVersion: 'v',
    direct: directWords('restart Atlas'),
    current: () => true,
    inTurn: (ids: readonly string[] | undefined) => ids === turn,
  };
  expect(() => claims.offer(binding, call(id), { ...tg, edited: true })).toThrow();
  const stale = claims.offer(binding, call(id), tg);
  active = [...active];
  expect(() => claims.take(stale)).toThrow();
  const data = call(source),
    key = claims.offer(binding, data);
  data.target = 'wrong';
  expect(claims.take(key)?.input.target).toBe('Atlas');
  const next = claims.offer(binding, call(source));
  writeFileSync(join(binding.runtime.dir, '.ours-bridge', 'descriptor.json'), '{}');
  expect(() => claims.take(next)).toThrow();
});
async function ownerEndpoint(managed = false) {
  const dir = join(binding.runtime.dir, '.ours-bridge');
  const desc = join(dir, 'descriptor.json');
  const params = { socket: socketPath(join(dir, 'g2.sock')), generation: 2, capability: 'test' };
  writeFileSync(desc, JSON.stringify({ ...params, cid: binding.cid, role: 'Assistant' }));
  const endpoint = await startMcpEndpoint({
    ...params,
    runtime: { admit: async () => () => {} } as never,
    client: {} as never,
    identities: { list: async () => ['Assistant'] } as never,
    remoteDaemonFiles: true,
    personal: () => managed ? verifiedChatBinding(binding.runtime) : binding,
    managedRuntime: managed ? () => binding.runtime : undefined,
    teamInputs: () => {
      throw Error('unused');
    },
    teamStart: async () => 'in_progress',
  });
  return { endpoint, desc };
}
it('executes block, unblock and block again without a message through MCP, Web and the isolated CLI deletion worker', async () => {
  for (const name of [
    'OURS_FLEET_PROXY_STATE_DIR',
    'OURS_FLEET_WORKER_LIFECYCLE_STATE_DIR',
    'OURS_CONFIG',
    'OURS_FLEET_SOCKET_ROOT',
  ])
    vi.stubEnv(name, undefined);
  vi.stubEnv('OURS_FLEET_SUPERVISOR', 'none');
  vi.stubEnv('HOME', home);
  const config = join(home, 'fleet.yaml');
  writeV2Fixture(config, {});
  const api = new TaskRoomApplicationService(config, { binPath: () => resolve('dist/cli.js') });
  const services = { taskRooms: api } as WebServices;
  const { endpoint, desc } = await ownerEndpoint();
  const web = await startWebControlServer({
    onRevokeAll() {},
    onOwnerTicket: (ticket, proof, read) => ownerTicket(services, ticket, proof, read),
  });
  const client = new Client({ name: 'lifecycle', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/agent-ours/bridge.js')],
        cwd: home,
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: desc },
        stderr: 'pipe',
      }),
    );
    expect((await client.listTools()).tools.some((t) => t.name === 'fleet_owner')).toBe(true);

    async function command(
      requestId: string,
      action: string,
      target: string,
      params: Record<string, unknown> = {},
    ) {
      const result = await client.callTool({
        name: 'fleet_owner',
        arguments: { request: { requestId, action, target, params } },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const data = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(data, action).toMatchObject({ state: 'succeeded' });
      return data;
    }
    const invalid = await client.callTool({name:'fleet_owner', arguments:{
      request:{ action:'task.create', target:'Bad', params:{} },
    }});
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain('requestId');
    expect(api.listTasks()).toEqual([]);
    await command('list-1', 'list.create', 'Archive');
    const { taskId } = await command('create-1', 'task.create', 'Verify');
    const initial = api.getTask(taskId).task;
    expect(initial.title).toBe('Verify');
    const key = initial.key!;
    await command('move-1', 'task.move', key, { list: 'Archive' });
    expect(api.getTask(taskId).task).toMatchObject({ key, list_name: 'Archive' });
    await command('block-1', 'task.block', key, {
      reason: 'dependencies',
    });
    expect(api.getTask(taskId).task.blocked?.reason).toBe('dependencies');
    await command('unblock-1', 'task.unblock', key);
    expect(api.getTask(taskId).task.blocked).toBeUndefined();
    await command('block-2', 'task.block', key, {reason:'dependencies'});
    expect(api.getTask(taskId).task.blocked?.reason).toBe('dependencies');
    await command('unblock-2','task.unblock',key);
    expect(
      await command('delete-1', 'task.delete', key, { confirmation: key }),
    ).toMatchObject({ deleted: true });
    expect(api.listTasks()).toEqual([]);
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20000);
it('redeems through the permanent supervisor, journals once, and survives a dropped web reply', async () => {
  const { endpoint, desc } = await ownerEndpoint();
  const execute = vi.fn(async ({ actionId }) => ({ state: 'accepted', roleId: 'Atlas', actionId }));
  const services = { commands: { execute } } as unknown as WebServices;
  let last = '',
    lastProof = '',
    lost = true;
  const web = await startWebControlServer({
    onRevokeAll() {},
    async onOwnerTicket(ticket, proof) {
      last = ticket;
      lastProof = proof;
      const result = await ownerTicket(services, ticket, proof);
      if (lost) {
        lost = false;
        throw Error('dropped');
      }
      return result;
    },
  });
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/agent-ours/bridge.js')],
        cwd: home,
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: desc },
        stderr: 'pipe',
      }),
    );
    expect((await client.listTools()).tools.some((t) => t.name === 'fleet_owner')).toBe(true);
    const invoke = () =>
      client.callTool({ name: 'fleet_owner', arguments: { request: restart } });
    expect((await invoke()).isError).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    await expect(
      requestWebControl({ command: 'owner-ticket', ticket: last, proof: '0'.repeat(64) }),
    ).rejects.toThrow();
    await expect(
      requestWebControl({ command: 'owner-ticket', ticket: last, proof: lastProof }),
    ).rejects.toThrow();
    expect(JSON.stringify((await invoke()).content)).toContain('accepted');
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20000);
it('moves one real mission with its key preserved and keeps progress under Assistant attribution', async () => {
  writeV2Fixture(join(home, 'fleet.yaml'), {});
  const api = new TaskRoomApplicationService();
  const services = { taskRooms: api } as WebServices;
  const claims = new OwnerTickets(),
    source = message();
  const grant = claims.take(claims.offerWork(binding.runtime, restart))!;
  const run = (
    action: typeof grant.input.action,
    target: string,
    params: Record<string, unknown> = {},
  ) => executeOwner(services, { ...grant, input: { source, action, target, requestId:action, params } });
  expect((await run('list.create', 'Archive')).state).toBe('succeeded');
  const task = await run('task.create', 'Verify');
  expect(task).toMatchObject({ state: 'succeeded' });
  expect(await run('task.create', 'Verify')).toEqual(task);
  const rows = api.listTasks();
  expect(rows).toHaveLength(1);
  expect(rows[0].origin.type).toBe('mcp');
  const id = rows[0].task_id;
  const add = vi
    .spyOn(api, 'addMember')
    .mockResolvedValue({ roleId: 'Test', state: 'running' } as never);
  const stored = vi.spyOn(api, 'memberAddition').mockImplementation(async (taskId, requestId) => ({
    taskId, requestId, roleId: 'Test', state: 'running' as const,
  }));
  const fields = { slot: 'test', role: 'QA', agentTemplate: 'Test', configurationRevision: 'reviewed' };
  const byId = await run('member.add', id, fields);
  expect(byId.state).toBe('running');
  expect(await run('member.add', rows[0].key!, fields)).toEqual(byId);
  await expect(run('member.add', id, {...fields,slot:'retry'})).rejects.toThrow('conflict');
  expect(add).toHaveBeenCalledOnce();
  expect(add.mock.calls[0][1]).toMatchObject(fields);
  for (const action of ['member.add', 'receipt'] as const) {
    stored.mockResolvedValueOnce({
      taskId: id,
      requestId: String(byId.receipt),
      roleId: 'Test',
      state: 'failed',
      error: 'private diagnostic',
      reason: 'check_expired',
      retryable: true,
    });
    const result =
      action === 'receipt'
        ? await run(action, String(byId.receipt))
        : await run(action, id, fields);
    expect(result).toEqual({ ...byId, state: 'failed', reason: 'check_expired', retryable: true });
  }
  expect(add).toHaveBeenCalledOnce();
  const revoked = await executeOwner(services, { ...grant, scope: 'different',
    input: { source, action: 'member.add', target: id, params: fields } });
  expect(revoked.state).toBe('rejected');
  expect(revoked).not.toHaveProperty('roleId');
  stored.mockRejectedValue(Error('room changed'));
  const replay = await run('member.add', id, fields);
  expect(replay.state).toBe('uncertain');
  expect(replay).not.toHaveProperty('roleId');
  const staleReceipt = await run('receipt', String(byId.receipt));
  expect(staleReceipt).not.toHaveProperty('roleId');
  expect(staleReceipt.state).toBe('uncertain');
  expect(add).toHaveBeenCalledOnce();
  expect((await run('task.move', id, { list: 'Archive' })).state).toBe('succeeded');
  expect(api.getTask(id).task).toMatchObject({ key: rows[0].key, list_name: 'Archive' });
  expect((await run('task.edit', id, { brief: 'New brief', expectedBrief: '' })).state).toBe(
    'succeeded',
  );
  expect(api.getTask(id).task.brief).toEqual('New brief');
  expect((await run('task.progress', id, { text: 'Moved' })).state).toBe('succeeded');
  expect(api.getTask(id).task.progress?.at(-1)?.author.role).toBe('Assistant');
  expect(await run('task.delete', id, { confirmation: 'different' })).toMatchObject({ state: 'rejected', code: 'forbidden' });
});
it('records one self restart without a stored message, confirmation or reply', async () => {
  const request = { ...restart, target: 'Assistant' };
  const claims = new OwnerTickets();
  const execute = vi.fn(async ({ actionId }) => ({
    state: 'accepted',
    roleId: 'Assistant',
    actionId,
  }));
  const self = () =>
    executeOwner(
      { commands: { execute } } as unknown as WebServices,
      claims.take(claims.offer(binding, request))!,
    );
  const first = await self();
  expect(first.state).toBe('accepted');
  expect(await self()).toEqual(first);
  expect(execute).toHaveBeenCalledOnce();
});
import '../src/harness/codex.js';
import { getAdapter } from '../src/harness/registry.js';
import { RoleCreationService } from '../src/application/role-creation-service.js';
vi.mock('../src/agent-ours/service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  preparePermanentAssignment: vi.fn(async () => 'unverified'),
  prepareManagedAgent: async () => ({
    descriptor: '/test/descriptor',
    privatePaths: [],
    runtime: { startHarness: async (start: () => void) => start(), admit: async () => () => {} },
    close: async () => {},
  }),
  releaseManagedAgent: async () => {},
}));
it.each(['permanent', 'temporary'])(
  'creates one %s role using the Web preview service without touching live agents',
  async (lifetime) => {
    const configPath = join(home, 'fleet.yaml');
    mkdirSync(join(home, '.ours-fleet', 'tmp'), { recursive: true });
    writeV2Fixture(configPath, 'defaults: { harness: codex, session: acp }\nroles: {}\n');
    const name = 'FixtureAtlas', model = 'gpt-6.1-sol';
    const claims = new OwnerTickets();
    const backend = {
      id: 'none',
      init: async () => [],
      install: async () => ({ created: true, detail: 'created' }),
      start: async () => {},
      status: async () => 'running',
      liveness: async () => ({ state: 'running', detail: 'fixture' }),
    };
    const creation = new RoleCreationService({
      configPath,
      ops: { backend: backend as never, binPath: '/bin/true', log() {} },
      binPath: '/bin/true',
      identityProvisioner: {
        async exists() {
          return false;
        },
        async create() {
          throw Error('unexpected');
        },
        async remove() {
          throw Error('unexpected');
        },
      },
      tempLauncher() {},
      allowedCwdRoots: [home],
      journalDir: join(home, 'web-actions'),
      probeReady: async () => 'ready',
    });
    const check = vi
      .spyOn(getAdapter('codex'), 'checkPrereqs')
      .mockResolvedValue({ ok: true, checks: [] });
    const create = vi.spyOn(creation, 'create');
    const services = {
      creation,
      codexModels: async () => ({ state: 'known', models: [model] }),
      subscriptions: {
        check: async () => ({ health: { state: 'ok' } }),
        list: async () => [{ provider: 'codex', activeProfileId: 'private' }],
      },
    } as unknown as WebServices;
    const request = {
      name,
      lifetime,
      brain: { inline: { harness: 'codex', session: 'acp', model, effort: 'medium' } },
      role: { inline: { mission: 'Test fixture' } },
      permissions: { approval: 'ask', filesystem: 'workspace' },
      openAfterCreate: false,
      monitor:
        lifetime === 'permanent'
          ? {
              mode: 'fleet',
              interrupt: true,
              batch_ms: 1000,
              inject: 'notification',
              wake_sources: ['message_received', 'inbound_error'],
            }
          : { mode: 'native' },
    };
    const run = (action: 'agent.preview' | 'agent.create', previewHash?: unknown) =>
      executeOwner(services, claims.take(claims.offerWork(binding.runtime, {
        action, requestId: previewHash === 'outdated' ? 'stale' : 'create', target: name,
        params: { request, ...(previewHash ? { previewHash } : {}) },
      }))!);
    try {
      const preview = await run('agent.preview');
      expect(preview.previewHash).toBeTruthy();
      expect(create).not.toHaveBeenCalled();
      expect(await run('agent.create', 'outdated')).toMatchObject({
        state: 'rejected',
        code: 'stale_state',
      });
      const selection = lifetime === 'permanent' ? preview.previewHash : undefined;
      const result = await run('agent.create', selection);
      expect(result).toMatchObject({ roleId: name });
      expect(await run('agent.create', selection)).toEqual(result);
      expect(create).toHaveBeenCalledOnce();
      await vi.waitFor(
        () =>
          expect(creation.get(String(result.actionId))).toMatchObject({
            state: 'session_reachable',
          }),
        { timeout: 5000 },
      );
    } finally {
      check.mockRestore();
    }
  },
  15000,
);
import { groups } from '../src/assistant-chat/owner-help.js';
import { reads, writes } from '../src/application/owner-operations.js';
it('provides guidance on demand for each exposed action', () => {
  expect(
    Object.values(groups)
      .flatMap((group) => Object.keys(group))
      .sort(),
  ).toEqual([...reads, ...writes].filter((action) => action !== 'help').sort());
});

import { FleetError } from '../src/application/errors.js';
it('uses the authenticated actor and request ID independently of wording, preview and message sources', async () => {
  const tickets = new OwnerTickets();
  const raw = {
    action: 'member.add' as const, target: 'MSN-2', requestId: 'reviewer-1',
    params: { slot: 'seat', role: 'Reviewer', agentTemplate: 'Agent', brain: 'custom' },
  };
  const initial = tickets.take(tickets.offerWork(binding.runtime, raw))!;
  expect(initial.actor).toEqual({ role: 'Assistant', temporary: false, task: false, workspaceOwner: true });
  expect(initial.words).toEqual([]);
  const run = vi.fn(async () => ({ state: 'running' }));
  const original = await runOnce(initial, run);
  const retry = tickets.take(tickets.offerWork(binding.runtime, {
    ...raw, source: 'old audit note', confirmedProposal: 'agent.restart',
  }))!;
  expect(await runOnce(retry, run)).toEqual(original);
  for (const change of [{target:'MSN-3'}, {params:{...raw.params,slot:'other'}}, {params:{...raw.params,configurationRevision:'new'}}]) {
    const conflicting = tickets.take(tickets.offerWork(binding.runtime, { ...raw, ...change }))!;
    await expect(runOnce(conflicting, run)).rejects.toMatchObject({code:'idempotency_conflict'});
  }
  expect(run).toHaveBeenCalledOnce();
  const next = tickets.take(tickets.offerWork(binding.runtime, {...raw, requestId:'reviewer-2'}))!;
  expect(await runOnce(next, run)).not.toEqual(original);
  expect(run).toHaveBeenCalledTimes(2);
  const pending = tickets.offerWork(binding.runtime, raw);
  writeFileSync(join(binding.runtime.dir, '.ours-bridge', 'descriptor.json'), '{}');
  expect(() => tickets.take(pending)).toThrow('forbidden');
  expect(() => tickets.offerWork(binding.runtime, raw)).toThrow('forbidden');
});

it('uses the exact target in the immediately preceding proposal, without classifying the Russian answer', () => {
  const claims = new OwnerTickets();
  const chat = openChat(stateRoot());
  try {
    const previous = chat.commit(binding.scope, {
      side: 'assistant',
      key: 'proposal',
      text: 'Удалить профиль Dev? Его память пропадёт.',
      files: [],
    });
    const source = message();
    function claim(
      answer: string,
      target = 'Dev',
      confirmedProposal?: 'profile.delete' | 'profile.use',
    ) {
      chat.db.prepare('UPDATE entries SET text=? WHERE id=?').run(answer, source);
      return claims.take(
        claims.offer(binding, {
          source,
          action: 'profile.delete',
          target,
          confirmedProposal,
          params: { confirmation: target },
        }),
      )!;
    }
    for (const answer of [
      'Да',
      'Да, согласен',
      'хорошо',
      'ага',
      'конечно',
      'да, удаляй',
      'да, давай',
      '👍',
    ]) {
      expect(() => requireTarget(claim(answer, 'Dev', 'profile.delete'))).not.toThrow();
    }
    expect(() => requireTarget(claim('Да'))).toThrow();
    expect(() => claim('Да', 'Dev', 'profile.use')).toThrow();
    expect(() => requireTarget(claim('Да', 'Other', 'profile.delete'))).toThrow();
    expect(() => requireTarget(claim('Удали Иру', 'Ira'))).toThrow();
    expect(() => requireTarget(claim('Удали «Dev»'))).not.toThrow();
    expect(() => claim('«Да»', 'Dev', 'profile.delete')).toThrow();
    chat.db
      .prepare('UPDATE entries SET at=? WHERE id=?')
      .run(Date.now() - 31 * 60000, previous.message_id);
    expect(() => claim('Да', 'Dev', 'profile.delete')).toThrow();
  } finally {
    chat.close();
  }
});
it('does not interpret a condition or a problem description as a refusal', () => {
  const claims = new OwnerTickets();
  const chat = openChat(stateRoot());
  const source = message();
  try {
    for (const [text, action, target] of [
      [
        'Создай миссию: App не открывается на телефоне',
        'task.create',
        'App не открывается на телефоне',
      ],
      ['Заблокируй MSN-4, пока нет ответа от банка', 'task.block', 'MSN-4'],
      ['Поставь Dev gpt-6.1-sol, чтобы не тратить лишнего', 'agent.save', 'Dev'],
      ['Перезапусти Dev, он не отвечает', 'agent.restart', 'Dev'],
      ['Перезапусти «Developer» с чистого листа', 'agent.fresh', 'Developer'],
      ['Сбрось Dev и запусти заново', 'agent.fresh', 'Dev'],
      ['Удали MSN-8 и все её файлы', 'task.delete', 'MSN-8'],
    ] as const) {
      chat.db.prepare('UPDATE entries SET text=? WHERE id=?').run(text, source);
      const claim = claims.take(
        claims.offer(binding, { source, action, target, requestId: action, params: { confirmation: target } }),
      )!;
      expect(claim).toBeDefined();
      if (action === 'task.delete' || action === 'agent.fresh') requireExactTarget(claim);
    }
  } finally {
    chat.close();
  }
});
it('retries a definite refusal and separates different permission and progress records', async () => {
  const claims = new OwnerTickets(),
    source = message();
  const claim = claims.take(claims.offer(binding, call(source)))!;
  const work = vi
    .fn()
    .mockRejectedValueOnce(new FleetError('role_not_found', 'private'))
    .mockResolvedValue({ state: 'accepted' });
  expect(await runOnce(claim, work)).toMatchObject({ state: 'rejected', reason: 'role_not_found' });
  expect(await runOnce(claim, work)).toMatchObject({ state: 'accepted' });
  for (const id of ['one', 'two']) {
    claim.input.action = 'session.permission';
    claim.input.params = { permissionId: id };
    await runOnce(claim, work);
    claim.input.action = 'task.progress';
    claim.input.params = { text: id };
    await runOnce(claim, work);
  }
  expect(work).toHaveBeenCalledTimes(6);
});
it('does not starve emergency revocation with Assistant reads', async () => {
  const revoke = vi.fn();
  const web = await startWebControlServer({
    onRevokeAll: revoke,
    onOwnerTicket: async () => ({ state: 'succeeded' }),
  });
  try {
    for (let i = 0; i < 35; i++)
      await requestWebControl({
        command: 'owner-ticket',
        read: true,
        ticket: 'a'.repeat(64),
        proof: 'b'.repeat(64),
      });
    await requestWebControl('revoke-all');
    expect(revoke).toHaveBeenCalledOnce();
  } finally {
    await web.close();
  }
});
it('does not retry after an effect even if a later service reports conflict', async () => {
  const claims = new OwnerTickets(),
    source = message();
  const claim = claims.take(claims.offer(binding, call(source)))!;
  const work = vi.fn(async (_key: string, changed: () => void): Promise<never> => {
    changed();
    throw new FleetError('conflict', 'private');
  });
  expect(await runOnce(claim, work)).toMatchObject({ state: 'uncertain', code: 'unconfirmed' });
  expect(await runOnce(claim, work)).toMatchObject({ state: 'uncertain' });
  expect(work).toHaveBeenCalledOnce();
});
it.each(['agent.delete','agent.fresh','agent.apply','list.delete','layout.delete'] as const)(
  'checks the repeated target for %s without matching words or a proposal', async action => {
    const tickets = new OwnerTickets();
    const commands = {execute:vi.fn(async () => ({state:'accepted', actionId:'accepted'}))};
    const remove = vi.fn(async () => ({role:'Atlas'}));
    const services = { commands, removal:{remove}, taskRooms:{deleteTaskList:remove}, roomLayouts:{remove} };
    const claim = (confirmation:string) => tickets.take(tickets.offerWork(binding.runtime,{
      action,target:'Atlas',requestId:'remove-'+confirmation,params:{confirmation,revision:'r',fresh:true},
    }))!;
    expect(await executeOwner(services as never,claim('Other'))).toMatchObject({state:'rejected',code:'forbidden'});
    expect(remove).not.toHaveBeenCalled();
    expect(commands.execute).not.toHaveBeenCalled();
    expect(()=>requireExactTarget(claim('Atlas'))).not.toThrow();
    if (action !== 'agent.apply') {
      expect((await executeOwner(services as never,claim('Atlas'))).state).toMatch(/accepted|succeeded/);
    }
  },
);

it('does not expose fleet_owner to a new personal agent even with team callbacks', async () => {
  const role = 'Analyst';
  const dir = join(home, 'agent');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const descriptor = join(dir, 'descriptor.json');
  const params = { socket: socketPath(join(dir, 'g2.sock')), generation: 2, capability: 'test' };
  const cid = role + '@' + 'a'.repeat(64);
  writeFileSync(descriptor, JSON.stringify({ ...params, cid, role }), { mode: 0o600 });
  const endpoint = await startMcpEndpoint({
    ...params,
    runtime: { admit: async () => () => {} } as never,
    client: {} as never,
    identities: { list: async () => [role] } as never,
    remoteDaemonFiles: true,
    personal: () => ({
      ...binding,
      cid,
      personalText: true,
      agentFence: (work) => work(),
      runtime: { ...binding.runtime, role, dir, cid },
    }),
    teamInputs: () => {
      throw Error('unused');
    },
    teamStart: async () => 'in_progress',
    stage: async () => {
      throw Error('unused');
    },
  });
  const client = new Client({ name: 'agent', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/agent-ours/bridge.js')],
        cwd: home,
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor },
        stderr: 'pipe',
      }),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('fleet_agent_reply_text');
    expect(names).not.toContain('fleet_owner');
  } finally {
    await client.close();
    await endpoint.close();
  }
});

it('accounts for every action in the inventory separately from verification depth', () => {
  const inventory = readFileSync('docs/assistant-operations.md', 'utf8');
  const coverage = readFileSync('docs/assistant-operation-coverage.md', 'utf8');
  const names = new Set(
    inventory
      .split('\n')
      .filter((line) => line.startsWith('| '))
      .flatMap((line) => Array.from(line.split('|')[2]!.matchAll(/`([.\w]+)`/g), (m) => m[1])),
  );
  const rows = Array.from(coverage.matchAll(/^\| `([.\w]+)` \| (Yes|No|Internal) \|/gm));
  expect(rows.filter(m=>m[2]==='Internal').map(m=>m[1])).toEqual(['binding.control']);
  expect(rows.filter(m=>m[2]==='Yes')).toHaveLength(104);
  expect(rows.filter(m=>m[2]==='No')).toHaveLength(0);
  expect(rows.map((m) => m[1]).sort()).toEqual([...names].sort());
  expect(
    rows
      .filter((m) => m[2] === 'Yes')
      .map((m) => m[1])
      .sort(),
  ).toEqual([...reads, ...writes].filter((a) => !['help', 'receipt'].includes(a)).sort());
});
it('pins a private proposal to the preceding Assistant entry and live owner turn at redemption', () => {
  const claims = new OwnerTickets();
  const proposal = message(
    'assistant',
    binding.scope,
    'delivered',
    'Отправить Atlas «Точный текст.»',
  );
  const source = message('owner', binding.scope, 'working', 'Да, отправь');
  const input = {
    source,
    action: 'session.send' as const,
    confirmedProposal: 'session.send' as const,
    target: 'Atlas',
    params: { confirmation: 'Atlas', generation: 'g', text: 'Точный текст.' },
  };
  expect(() => claims.offer(binding, { ...input, confirmedProposal: undefined })).toThrow();
  expect(() =>
    claims.offer(binding, { ...input, params: { ...input.params, text: 'Точный текст' } }),
  ).toThrow();
  expect(claims.take(claims.offer(binding, input))?.input).toEqual(input);
  const ticket = claims.offer(binding, input);
  const db = openChat(stateRoot());
  try {
    db.db.prepare('UPDATE entries SET at=? WHERE id=?').run(Date.now() - 31 * 60000, proposal);
  } finally {
    db.close();
  }
  expect(() => claims.take(ticket)).toThrow();
  const unrelated = message('owner', binding.scope, 'working', 'Да');
  expect(() => claims.offer(binding, { ...input, source: unrelated })).toThrow();
});

it('refuses administrative actions, forged actors and caller-supplied workspace scope on an agent ticket', () => {
  const tickets = new OwnerTickets();
  const raw = { action:'task.create' as const, target:'Work', requestId:'create', params:{} };
  for (const action of ['profile.probe','config.save','chat.inspect','login.start','session.permission','contact.send'] as const)
    expect(() => tickets.offerWork(binding.runtime, { ...raw, action })).toThrow('forbidden');
  for (const field of ['approvals','sandbox','profile'])
    expect(() => tickets.offerWork(binding.runtime, { ...raw, action:'session.native',params:{field} })).toThrow('forbidden');
  for (const request of [{permissions:{approval:'allow'}},{permissions:{filesystem:'unrestricted'}},
      {highRiskAcknowledged:true},{reuseExistingIdentityAcknowledged:true},{unverifiedIdentityAcknowledged:true}])
    expect(() => tickets.offerWork(binding.runtime,{...raw,action:'agent.create',params:{request}})).toThrow('forbidden');
  const role='Other', dir=agentDir(role), runtime={...binding.runtime,role,dir,cid:role+'@'+'a'.repeat(64)};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  for (const action of ['agent.create','agent.delete','session.command','session.interrupt','live.change','list.delete','layout.save'] as const)
    expect(() => tickets.offerWork(runtime, {...raw,action})).toThrow('forbidden');
  for (const field of ['actor','scope','owner','cid','generation'])
    expect(() => tickets.offerWork(binding.runtime, { ...raw, [field]:'supplied' })).toThrow();
  expect(() => tickets.offerWork({...binding.runtime,capability:'other'}, raw)).toThrow('forbidden');
});

it('separates named templates in one mission request but never launches twice by renaming a slot', async () => {
  const tickets = new OwnerTickets();
  const source = message('owner', binding.scope, 'working', 'Add Check and Build to MSN-8 with effort high');
  const grant = tickets.take(tickets.offerWork(binding.runtime, restart))!;
  const add = (agentTemplate:string,slot:string) => ({
    ...grant, input:{source,requestId:agentTemplate,action:'member.add' as const,target:'MSN-8',params:{agentTemplate,slot}},
  });
  const start = vi.fn(async () => ({state:'running'}));
  const first = await runOnce(add('Check','one'), start);
  expect(await runOnce(add('Check','one'), start)).toEqual(first);
  expect(await runOnce(add('Build','two'),start)).not.toEqual(first);
  for (const slot of ['renamed','Add','Check','high'])
    await expect(runOnce(add('Check',slot),start)).rejects.toThrow('conflict');
  expect(start).toHaveBeenCalledTimes(2);
});

it('still finds a member receipt keyed by a named slot before the role inference update', async () => {
  const {digest}=await import('../src/assistant-chat/store.js');
  const tickets = new OwnerTickets();
  const source = message('owner',binding.scope,'working','Add Check slot QA to MSN-8');
  const grant = tickets.take(tickets.offer(binding,call(source)))!;
  const input={source,action:'member.add' as const,target:'MSN-8',params:{agentTemplate:'Check',slot:'QA'}};
  const key=digest([grant.owner,source,input.action,'msn-8','QA']);
  const result={state:'running',receipt:key};
  const dir=join(stateRoot(),'assistant-chat','operations');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,key+'.json'),JSON.stringify({
    owner:grant.owner,hash:digest({...input,target:'msn-8'}),result,memberAddition:true,
  }));
  const start = vi.fn(async () => ({state:'running'}));
  expect(await runOnce({...grant,input},start)).toEqual(result);
  expect(start).not.toHaveBeenCalled();
});

it.each([false, true])('runs managed MCP work without a chat or message and deduplicates all three operations (temporary=%s)', async temporary => {
  vi.stubEnv('OURS_FLEET_SUPERVISOR', 'none');
  vi.stubEnv('HOME', home);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '0');
  const role = temporary ? 'AnalystTmp' : 'Analyst';
  const cid = role + '@' + 'b'.repeat(64);
  const dir = agentDir(role, temporary);
  const bridge = join(dir, '.ours-bridge');
  mkdirSync(bridge, { recursive: true, mode: 0o700 });
  const descriptor = join(bridge, 'descriptor.json');
  const runtime = { role, cid, generation: 1, capability: 'local-fixture', task: false, dir };
  const socket = socketPath(join(bridge, 'g1.sock'));
  writeFileSync(descriptor, JSON.stringify({ ...runtime, socket }), { mode: 0o600 });
  const config = join(home, 'fleet.yaml');
  writeV2Fixture(config, {});
  const api = new TaskRoomApplicationService(config);
  const launch = vi.spyOn(api, 'launchTaskLayoutOperation').mockResolvedValue(undefined as never);
  const add = vi.spyOn(api, 'addMember').mockResolvedValue({ roleId: 'Tester', state: 'running' } as never);
  vi.spyOn(api, 'memberAddition').mockImplementation(async (taskId, requestId) => ({
    taskId, requestId, roleId: 'Tester', state: 'running' as const,
  }));
  const endpoint = await startMcpEndpoint({
    socket, generation: runtime.generation, capability: runtime.capability,
    runtime: { admit: async () => () => {} } as never,
    client: {} as never, identities: { list: async () => [role] } as never,
    remoteDaemonFiles: true, managedRuntime: () => runtime,
  });
  const services = { taskRooms: api } as WebServices;
  const web = await startWebControlServer({
    onRevokeAll() {},
    onOwnerTicket: (ticket, signature, read) => ownerTicket(services, ticket, signature, read),
  });
  const client = new Client({ name: 'managed-work', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [resolve('dist/agent-ours/bridge.js')], cwd: home,
      env: { FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor }, stderr: 'pipe',
    }));
    const tools = (await client.listTools()).tools;
    const tool = tools.find(t => t.name === 'fleet_owner');
    expect(tool).toBeDefined();
    expect(JSON.stringify(tool!.inputSchema)).not.toContain('profile.probe');
    const callWork = async (request: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'fleet_owner', arguments: { request } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    const create = { requestId: 'create-1', action: 'task.create', target: 'Trial', params: {} };
    const first = await callWork(create);
    expect(first).toMatchObject({ state: 'succeeded', taskId: expect.any(String) });
    expect(await callWork({ ...create, source: 'audit' })).toEqual(first);
    expect(api.listTasks()).toHaveLength(1);
    const target = first.taskId;
    const room = { requestId: 'room-1', action: 'room.open', target, params: { room: 'review' } };
    const opened = await callWork(room);
    expect(opened).toMatchObject({ state: 'accepted' });
    expect(await callWork(room)).toEqual(opened);
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0][0].actor).toMatchObject({ kind: 'agent', surface: 'mcp', role, cid, generation: 1 });
    const member = {
      requestId: 'participant-1', action: 'member.add', target,
      params: { slot: 'qa', role: 'QA', agentTemplate: 'Test' },
    };
    const started = await callWork(member);
    expect(started).toMatchObject({ state: 'running', roleId: 'Tester' });
    expect(await callWork(member)).toEqual(started);
    expect(await callWork({ action:'receipt', target:started.receipt, params:{} })).toEqual(started);
    expect(add).toHaveBeenCalledOnce();
    expect(await callWork({ ...member, params:{...member.params, slot:'new'} }))
      .toMatchObject({state:'rejected', code:'idempotency_conflict'});
    expect(add).toHaveBeenCalledOnce();
    if (temporary) {
      const other = await api.createTask({ actor: { kind: 'local_control', surface: 'web' },
        origin: { type: 'web' }, title: 'Parent', backlog: true, noRoom: true });
      const inspect = { action: 'task.get', target: other.task_id, params: {} };
      expect(await callWork(inspect)).toMatchObject({ state: 'rejected', code: 'forbidden' });
      Object.assign(runtime, { task: true, assignment: {
        role, taskOwned: true, taskId: other.task_id, identityCid: cid,
      } });
      expect(await callWork(inspect)).toMatchObject({ state: 'succeeded', task: { title: 'Parent' } });
      expect(await callWork({ ...inspect, action: 'task.delete', requestId:'delete-parent', params: { confirmation: other.task_id } }))
        .toMatchObject({ state: 'rejected', code: 'forbidden' });
      Object.assign(runtime, { assignment: { role, taskOwned: true, taskId: other.task_id, identityCid: 'different' } });
      expect(await callWork(inspect)).toMatchObject({ state: 'rejected', code: 'forbidden' });
    }
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20000);

it('requires explicit work request IDs and distinguishes block after unblock from a retry', async () => {
  const tickets = new OwnerTickets();
  const raw = { action:'task.block' as const, target:'MSN-4', params:{ reason:'waiting' } };
  expect(() => tickets.offerWork(binding.runtime, raw)).toThrow(/requestId/);
  const admit = (requestId:string, action:'task.block'|'task.unblock'='task.block') =>
    tickets.take(tickets.offerWork(binding.runtime, {...raw,action,requestId}))!;
  const effects: string[] = [];
  const apply = (claim:ReturnType<typeof admit>) => runOnce(claim, async () => {
    effects.push(claim.input.action);
    return {state:'succeeded'};
  });
  const first = await apply(admit('block-1'));
  expect(await apply(admit('block-1'))).toEqual(first);
  await apply(admit('unblock-1','task.unblock'));
  expect(await apply(admit('block-2'))).not.toEqual(first);
  expect(effects).toEqual(['task.block','task.unblock','task.block']);
});

it('authorizes ordinary workspace operations by the active personal runtime without an Owner message', () => {
  const tickets = new OwnerTickets();
  for (const action of [
    'agents','agent.preview','agent.create','agent.settings','agent.start','agent.stop','agent.restart',
    'agent.save','agent.apply','agent.fresh','agent.delete','agent.removal','agent.cancelFresh',
    'session.interrupt','session.command','session.update','session.resume','live.settings','live.change',
    'list.create','list.rename','list.prefix','list.delete','layout.save','layout.delete',
  ] as const) {
    const claim = tickets.take(tickets.offerWork(binding.runtime, {
      action, requestId:action, target:'Atlas', params:{},
    }))!;
    expect(claim.actor?.workspaceOwner,action).toBe(true);
    expect(claim.words).toEqual([]);
  }
});

it('dispatches compact without parsing the words почисти контекст', async () => {
  const tickets = new OwnerTickets();
  const runNativeCommand = vi.fn(async (_input:unknown) => ({state:'accepted'}));
  const result = await executeOwner({session:async()=>({runNativeCommand})} as never,
    tickets.take(tickets.offerWork(binding.runtime, {
      action:'session.command', requestId:'compact-1', target:'Atlas',
      params:{generation:'live',command:'/compact'},
    }))!);
  expect(result).toMatchObject({state:'accepted'});
  expect(runNativeCommand.mock.calls[0]?.[0]).toMatchObject({command:'compact',sessionGeneration:'live'});
});

it('publishes the request ID contract and keeps private and elevated requests on protected admission', async () => {
  const { assistantOperation, workOperation } = await import('../src/application/owner-operations.js');
  const { z } = await import('zod');
  for (const [schema,action] of [[assistantOperation,'agent.restart'],[workOperation,'task.create']] as const) {
    const json = z.toJSONSchema(schema,{io:'input'}) as {anyOf:Array<{properties:{action:{enum:string[]}},required:string[]}>};
    const branch = json.anyOf.find(part => part.properties.action.enum.includes(action));
    expect(branch?.required).toContain('requestId');
    expect(schema.safeParse({action,target:'Atlas',params:{}}).success).toBe(false);
    expect(schema.safeParse({action,target:'Atlas',params:{},requestId:'same-1'}).success).toBe(true);
    expect(schema.safeParse({action:'tasks',target:'fleet',params:{}}).success).toBe(true);
  }
  const tickets = new OwnerTickets();
  const creation = {action:'agent.create' as const,target:'Atlas',params:{request:{permissions:{approval:'ask'}}}};
  expect(assistantOperation.safeParse(creation).success).toBe(false);
  for (const input of [
    {...creation,params:{request:{permissions:{approval:'allow'},highRiskAcknowledged:true}}},
    {action:'session.native',target:'Atlas',params:{field:'sandbox',value:'workspace-write'}},
    {action:'session.permission',target:'Atlas',params:{}},
    {action:'contact.send',target:'Atlas',params:{}},
    {action:'profile.probe',target:'Atlas',params:{}},
  ] as const) {
    expect(()=>tickets.offer(binding,{...input,requestId:'protected'})).toThrow('forbidden');
  }
  const {endpoint,desc} = await ownerEndpoint();
  const client = new Client({name:'assistant-contract',version:'1'});
  const execute = vi.fn(async ({actionId})=>({state:'accepted',roleId:'Atlas',actionId}));
  const services = {commands:{execute}} as unknown as WebServices;
  const web = await startWebControlServer({
    onRevokeAll(){},
    onOwnerTicket:(ticket,proof,read)=>ownerTicket(services,ticket,proof,read),
  });
  try {
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:[resolve('dist/agent-ours/bridge.js')],cwd:home,
      env:{FLEET_OURS_BRIDGE_DESCRIPTOR:desc},stderr:'pipe',
    }));
    const callTool = (request:unknown) => client.callTool({name:'fleet_owner',arguments:{request}});
    const invalid = await callTool({action:'agent.restart',target:'Atlas',params:{}});
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain('requestId');
    expect(execute).not.toHaveBeenCalled();
    const result = await callTool(restart);
    expect(JSON.stringify(result.content)).toContain('accepted');
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20_000);

it('keeps App missions and workspace work available to a verified permanent Assistant with chat off', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', 'legacy');
  writeV2Fixture(join(home, 'fleet.yaml'), {});
  const api = new TaskRoomApplicationService();
  const task = await api.createTask({ actor: { kind: 'local_control', surface: 'web' },
    origin: { type: 'web' }, title: 'From App', backlog: true, noRoom: true });
  const execute = vi.fn(async ({actionId}) => ({state:'accepted',roleId:'Atlas',actionId}));
  const services = { taskRooms: api, commands: {execute} } as unknown as WebServices;
  const { endpoint, desc } = await ownerEndpoint(true);
  const client = new Client({ name: 'workspace-assistant', version: '1' });
  const web = await startWebControlServer({
    onRevokeAll() {},
    onOwnerTicket: (ticket, signature, read) => ownerTicket(services, ticket, signature, read),
  });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [resolve('dist/agent-ours/bridge.js')], cwd: home,
      env: { FLEET_OURS_BRIDGE_DESCRIPTOR: desc }, stderr: 'pipe',
    }));
    const tool = (await client.listTools()).tools.find(t => t.name === 'fleet_owner')!;
    const schema = JSON.stringify(tool.inputSchema);
    for (const action of ['agent.restart', 'list.create', 'layout.save', 'session.command'])
      expect(schema).toContain(action);
    for (const action of ['profile.probe', 'chat.inspect', 'contact.send', 'session.permission'])
      expect(schema).not.toContain(action);
    const invoke = (request: unknown) => client.callTool({ name:'fleet_owner', arguments:{request} });
    const read = async (action: string, target: string) => {
      const result = await invoke({action, target, params:{}});
      expect(result.isError).not.toBe(true);
      return JSON.parse((result.content as Array<{text:string}>)[0].text);
    };
    expect((await read('tasks','fleet')).tasks).toContainEqual(expect.objectContaining({taskId:task.task_id}));
    expect((await read('task.get',task.task_id)).task.title).toBe('From App');
    expect((await read('help','sessions')).actions).not.toHaveProperty(['session.permission']);
    for (const extra of [
      { requestId: undefined }, { action:'chat.inspect' },
      { action:'agent.create', params: {request:{highRiskAcknowledged:true}} },
      { action:'session.native', params: {field:'sandbox'} },
      { action:'receipt', params: {administration:true} },
    ]) expect((await invoke({...restart, ...extra})).isError).toBe(true);
    for (const mode of ['legacy','pause','1']) {
      vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT',mode);
      expect(JSON.stringify((await invoke(restart)).content)).toContain('accepted');
    }
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20_000);

it('replays a pre-upgrade Assistant work receipt in legacy and paused modes without changing the receipt', async () => {
  const {digest} = await import('../src/assistant-chat/store.js');
  const {WorkspaceDeviceStore} = await import('../src/web/workspace-devices.js');
  const devices = new WorkspaceDeviceStore();
  const owner = digest(['fleet-agent', devices.workspaceId, binding.scope, 'Assistant', false, binding.cid]);
  devices.close();
  const tickets = new OwnerTickets();
  const original = tickets.take(tickets.offerWork(binding.runtime, restart))!;
  const run = vi.fn(async () => ({state:'succeeded'}));
  const result = await runOnce({...original, owner, scope:binding.scope}, run);
  const pending = tickets.offerWork(binding.runtime, restart);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','legacy');
  const grant = tickets.take(pending)!;
  for (const mode of ['legacy','pause','1']) {
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', mode);
    const claim = tickets.take(tickets.offerWork(binding.runtime, restart))!;
    expect(claim.owner).toBe(grant.owner);
    expect(await runOnce(claim, run)).toEqual(result);
    expect(await executeOwner({} as WebServices, {...claim, input:{
      action:'receipt', target:String(result.receipt), params:{}, source:'',
    }})).toEqual(result);
    await expect(runOnce({...claim, input:{...claim.input,target:'Other'}},run))
      .rejects.toMatchObject({code:'idempotency_conflict'});
  }
  expect(run).toHaveBeenCalledOnce();
});

it('shows protected help only while the personal Assistant binding is active', async () => {
  const tickets = new OwnerTickets();
  const claim = tickets.take(tickets.offerWork(binding.runtime, {
    action:'help', target:'sessions', params:{},
  }))!;
  const help = async () => (await executeOwner({} as WebServices, claim)).actions;
  expect(await help()).toHaveProperty(['session.permission']);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  expect(await help()).not.toHaveProperty(['session.permission']);
  expect(await help()).toHaveProperty(['session.command']);
});

it('does not delegate workspace authority to temporary or assigned Assistant runtimes', () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  const tickets = new OwnerTickets();
  const temp = {...binding.runtime, dir:agentDir('Assistant',true)};
  mkdirSync(join(temp.dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(temp.dir,'.ours-bridge','descriptor.json'),JSON.stringify(temp));
  for (const runtime of [temp, {...binding.runtime,task:true}]) {
    expect(() => tickets.offerWork(runtime,restart)).toThrow('forbidden');
    const claim = tickets.take(tickets.offerWork(runtime,{action:'tasks', target:'fleet', params:{}}))!;
    expect(claim.actor?.workspaceOwner).toBeFalsy();
  }
  const pending = tickets.offerWork(binding.runtime,restart);
  binding.runtime.task = true;
  expect(() => tickets.take(pending)).toThrow('forbidden');
});

it('keeps discovery available without granting Assistant powers for a legacy descriptor', async () => {
  const { registerOwnerTool } = await import('../src/assistant-chat/owner-tool.js');
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = new McpServer({ name:'legacy', version:'1' });
  const client = new Client({ name:'legacy', version:'1' });
  const runtime = binding.runtime;
  writeFileSync(join(runtime.dir,'.ours-bridge','descriptor.json'),
    JSON.stringify({ generation:runtime.generation, capability:runtime.capability }));
  registerOwnerTool(server, undefined, async () => () => {}, new OwnerTickets(), undefined, () => runtime);
  const [left,right] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(left);
    await client.connect(right);
    const tool = (await client.listTools()).tools.find(t => t.name === 'fleet_owner')!;
    const schema = JSON.stringify(tool.inputSchema);
    expect(schema).toContain('task.get');
    expect(schema).not.toContain('agent.restart');
    expect(schema).not.toContain('chat.inspect');
    const result = await client.callTool({ name:'fleet_owner', arguments:{request:restart} });
    expect(result.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});

it('reports the same safe plugin prerequisite in preview and create and rechecks the reviewed plan', async () => {
  const configPath = join(home, 'fleet.yaml');
  writeV2Fixture(configPath, 'defaults: { harness: codex, session: acp }\nroles: {}\n');
  const claims = new OwnerTickets();
  const creation = new RoleCreationService({
    configPath, binPath: '/bin/false', ops: {} as never,
    identityProvisioner: { exists: async () => false } as never,
  });
  const model = 'gpt-6.2-sol';
  const services = {
    creation, codexModels: async () => ({state: 'known', models: [model]}),
    subscriptions: {
      check: async () => ({health: {state: 'ok'}}),
      list: async () => [{provider: 'codex', activeProfileId: 'fixture'}],
    },
  } as unknown as WebServices;
  const request = {
    name: 'PluginFixture', lifetime: 'permanent',
    brain: {inline: {harness: 'codex', session: 'acp', model, effort: 'medium'}},
    role: {inline: {mission: 'Fixture'}}, permissions: {approval: 'ask', filesystem: 'workspace'},
    openAfterCreate: false,
  };
  const run = (action: 'agent.preview' | 'agent.create', previewHash?: unknown) =>
    executeOwner(services, claims.take(claims.offerWork(binding.runtime, {
      action, requestId: 'plugin-fixture', target: request.name, params: {request, ...(previewHash ? {previewHash} : {})},
    }))!);
  const check = vi.spyOn(getAdapter('codex'), 'checkPrereqs').mockResolvedValue({ok:true, checks:[]});
  try {
    const preview = await run('agent.preview');
    expect(preview.previewHash).toBeTruthy();
    for (const reason of ['plugin_check_unknown','plugin_unavailable'] as const) {
      check.mockResolvedValue({ok:false, installed:true, allowExistingLaunch:reason === 'plugin_check_unknown',
        checks:[{name:'ours plugin', ok:false, reason, detail:'private-runtime-text'}]});
      for (const action of ['agent.preview','agent.create'] as const) {
        const result = await run(action, action === 'agent.create' ? preview.previewHash : undefined);
        expect(result).toMatchObject({state:'rejected', code:'prerequisite_unavailable', reason, message:expect.stringMatching(/plugin/i)});
        expect(JSON.stringify(result)).not.toContain('private-runtime-text');
      }
    }
  } finally { check.mockRestore(); }
});

it('binds a live permission edit to a direct owner source and explicit target and choice', async () => {
  const tickets = new OwnerTickets();
  const source = message('owner', binding.scope, 'working', 'Поменяй Атласу режим на полный доступ');
  const change = {kind:'permission', generation:'live', revision:'current', value:'bypassPermissions'};
  const edit = { action:'live.change' as const, target:'Atlas', requestId:'mode-1', source,
    params:{...change, confirmation:'Atlas', confirmValue:change.value} };
  expect(() => tickets.offerWork(binding.runtime, edit)).toThrow('forbidden');
  expect(() => tickets.offer(binding, {...edit,source:''})).toThrow();
  const configureModel = vi.fn(async () => ({generation:'live',revision:'new',fields:[
    {kind:'permission', value:change.value, options:[{value:change.value}]}]}));
  const run = (params: typeof edit.params, requestId:string) => executeOwner(
    {session:async()=>({configureModel})} as never,
    tickets.take(tickets.offer(binding, {...edit,params, requestId}))!);
  expect(await run({...edit.params, confirmation:'Other'}, 'mode-2')).toMatchObject({state:'rejected'});
  expect(configureModel).not.toHaveBeenCalled();
  expect(await run(edit.params,'mode-1')).toMatchObject({state:'succeeded'});
  expect(configureModel.mock.calls[0]?.[0]).toEqual(change);
  await run(edit.params,'mode-1');
  expect(configureModel).toHaveBeenCalledTimes(1);
});
