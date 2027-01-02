import { agentId } from './fixtures/agent-id.mjs';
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
    cid = agentId('Assistant') + '@' + 'a'.repeat(64);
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
  requestId:'rename-1', action: 'profile.rename' as const,
  target: 'Atlas',
  params: {},
});
const restart = { action:'agent.restart' as const, target:'Atlas', params:{}, requestId:'restart-1' };
it('rechecks the personal binding at redemption without consulting a message', () => {
  const tickets = new OwnerTickets();
  const ticket=tickets.offer(binding,call('audit'));
  expect(()=>tickets.offer({...binding,agentFence:f=>f()},call('audit'))).toThrow();
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  expect(()=>tickets.take(ticket)).toThrow('forbidden');
  expect(tickets.take(ticket)).toBeUndefined();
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
import { checkTarget } from '../src/web/owner-consent.js';

it('rejects generation replacement and post-admission substitution', () => {
  const claims = new OwnerTickets(), source = 'audit';
  const data = call(source),
    key = claims.offer(binding, data);
  data.target = 'wrong';
  expect(claims.take(key)?.input.target).toBe('Atlas');
  const next = claims.offer(binding, call(source));
  writeFileSync(join(binding.runtime.dir, '.ours-bridge', 'descriptor.json'), '{}');
  expect(() => claims.take(next)).toThrow();
});
async function ownerEndpoint(managed = false, runtime = binding.runtime) {
  const dir = join(runtime.dir, '.ours-bridge');
  const desc = join(dir, 'descriptor.json');
  const params = { socket: socketPath(join(dir, 'g2.sock')), generation: 2, capability: 'test' };
  writeFileSync(desc, JSON.stringify({ ...params, cid: runtime.cid, role: runtime.role }));
  const endpoint = await startMcpEndpoint({
    ...params,
    runtime: { admit: async () => () => {} } as never,
    client: {} as never,
    identities: { list: async () => ['Assistant'] } as never,
    remoteDaemonFiles: true,
    personal: () => managed ? verifiedChatBinding(runtime) : binding,
    managedRuntime: managed ? () => runtime : undefined,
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
      reason: 'dependencies', waitsFor: 'other',
    });
    expect(api.getTask(taskId).task.blocked?.reason).toBe('dependencies');
    await command('unblock-1', 'task.unblock', key);
    expect(api.getTask(taskId).task.blocked).toBeUndefined();
    await command('block-2', 'task.block', key, {reason:'dependencies',waitsFor:'other'});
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
  const stored = vi.spyOn(api, 'memberRequest').mockImplementation(async (taskId, requestId) => ({
    operation: 'add' as const,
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
      operation: 'add',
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
  expect(await run('task.delete', id, { confirmation: 'different' })).toMatchObject({ state: 'rejected', code: 'invalid_request' });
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
  expect(initial).not.toHaveProperty('words');
  const run = vi.fn(async () => ({ state: 'running' }));
  const original = await runOnce(initial, run);
  const retry = tickets.take(tickets.offerWork(binding.runtime, {
    ...raw, source: 'old audit note',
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
      if (action === 'task.delete' || action === 'agent.fresh') checkTarget(claim);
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
    claim.input.requestId = 'decision-'+id;
    claim.input.action = 'session.permission';
    claim.input.params = { permissionId: id };
    await runOnce(claim, work);
    claim.input.requestId = 'progress-'+id;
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
    expect(await executeOwner(services as never,claim('Other'))).toMatchObject({state:'rejected',code:'invalid_request'});
    expect(remove).not.toHaveBeenCalled();
    expect(commands.execute).not.toHaveBeenCalled();
    expect(()=>checkTarget(claim('Atlas'))).not.toThrow();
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
  const cid = agentId(role) + '@' + 'a'.repeat(64);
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
  expect(rows.filter(m=>m[2]==='Yes')).toHaveLength(106);
  expect(rows.filter(m=>m[2]==='No')).toHaveLength(0);
  expect(rows.map((m) => m[1]).sort()).toEqual([...names].sort());
  expect(
    rows
      .filter((m) => m[2] === 'Yes')
      .map((m) => m[1])
      .sort(),
  ).toEqual([...reads, ...writes].filter((a) => !['help', 'receipt'].includes(a)).sort());
});
it('refuses administrative actions, forged actors and caller-supplied workspace scope on an agent ticket', () => {
  const tickets = new OwnerTickets();
  const raw = { action:'task.create' as const, target:'Work', requestId:'create', params:{} };
  for (const action of ['profile.probe','config.save','chat.inspect','login.start','contact.send'] as const)
    expect(() => tickets.offerWork(binding.runtime, { ...raw, action })).toThrow('forbidden');
  for (const request of [{reuseExistingIdentityAcknowledged:true},{unverifiedIdentityAcknowledged:true}])
    expect(() => tickets.offerWork(binding.runtime,{...raw,action:'agent.create',params:{request}})).toThrow('forbidden');
  const role='Other', dir=agentDir(role), runtime={...binding.runtime,role,dir,cid:agentId(role)+'@'+'a'.repeat(64)};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  for (const action of ['agent.save','agent.delete','session.command','session.interrupt','live.change','list.delete','layout.save'] as const)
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
    owner:grant.owner,hash:digest({...input,target:'msn-8'}),result,member:{taskId:'msn-8'},
  }));
  const start = vi.fn(async () => ({state:'running'}));
  const {lookupStoredOperation}=await import('../src/application/owner-operations.js');
  expect(lookupStoredOperation(key,grant)?.result).toEqual(result);
  expect(start).not.toHaveBeenCalled();
});

it.each([false, true])('runs managed MCP work without a chat or message and deduplicates all three operations (temporary=%s)', async temporary => {
  vi.stubEnv('OURS_FLEET_SUPERVISOR', 'none');
  vi.stubEnv('HOME', home);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '0');
  const role = temporary ? 'AnalystTmp' : 'Analyst';
  const cid = agentId(role) + '@' + 'b'.repeat(64);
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
  vi.spyOn(api, 'memberRequest').mockImplementation(async (taskId, requestId) => ({
    operation: 'add' as const,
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
    expect(claim).not.toHaveProperty('words');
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

it('publishes the request ID contract and keeps private and identity requests on protected admission', async () => {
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
    {...creation,params:{request:{permissions:{approval:'allow'},reuseExistingIdentityAcknowledged:true}}},
    {action:'session.native',target:'Atlas',params:{field:'account',value:'fixture'}},
    {action:'contact.send',target:'Atlas',params:{}},
    {action:'profile.probe',target:'Atlas',params:{}},
  ] as const) {
    expect(()=>tickets.offerWork(binding.runtime,{...input,requestId:'protected'})).toThrow('forbidden');
  }
  const {endpoint,desc} = await ownerEndpoint();
  const client = new Client({name:'assistant-contract',version:'1'});
  const execute = vi.fn(async ({actionId})=>({state:'accepted',roleId:'Atlas',actionId}));
  const respondPermissionV2 = vi.fn(async () => ({state:'accepted'}));
  const changeNativeSettings = vi.fn(async () => ({state:'accepted'}));
  const services = {commands:{execute},session:async()=>({respondPermissionV2,changeNativeSettings})} as unknown as WebServices;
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
    const decision = {action:'session.permission', target:'Atlas', requestId:'answer-1',
      params:{generation:'live',permissionId:'pending',optionId:'deny',confirmValue:'deny',confirmation:'Atlas'}};
    expect(JSON.stringify((await callTool(decision)).content)).toContain('accepted');
    expect(respondPermissionV2).toHaveBeenCalledOnce();
    for (const [field,value] of [['access','auto']]) {
      const native = {action:'session.native',target:'Atlas',requestId:'native-'+field,
        params:{generation:'live',confirmation:'Atlas',field,value,confirmValue:value}};
      expect(JSON.stringify((await callTool(native)).content)).toContain('accepted');
      expect(changeNativeSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({sessionGeneration:'live',[field]:value}),expect.any(Function));
    }
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20_000);

it('keeps App missions and workspace work available to a verified permanent Assistant with chat off', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', 'pause');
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
      { action:'agent.create', params: {request:{reuseExistingIdentityAcknowledged:true}} },
      { action:'session.native', params: {field:'access'} },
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
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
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
  registerOwnerTool(server, undefined, async () => () => {}, new OwnerTickets(), () => runtime);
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

const change = {kind:'permission', generation:'live', revision:'current', value:'bypassPermissions'};
const edit = {action:'live.change' as const, target:'Atlas', requestId:'mode-1',
  params:{...change, confirmation:'Atlas', confirmValue:change.value}};
const permissions = {approval:'allow', filesystem:'unrestricted'};
const createRequest = {name:'Atlas', permissions, brain:{ref:'brain'}, role:{ref:'role'}, highRiskAcknowledged:true};

it('limits permission operations to the current authenticated personal Assistant', async () => {
  const tickets = new OwnerTickets();
  const role='Other', dir=agentDir(role), runtime={...binding.runtime,role,dir,cid:agentId(role)+'@'+'a'.repeat(64)};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  for (const request of [
    edit, {...edit,action:'session.permission'},
    {...edit,action:'session.native' as const,params:{field:'access'}},
    {...edit,action:'config.save',params:{changes:{permissions}}},
  ] as const) {
    expect(()=>tickets.offerWork(runtime,request)).toThrow('forbidden');
    expect(()=>tickets.offerWork({...binding.runtime,task:true},request)).toThrow('forbidden');
    expect(()=>tickets.offerWork(binding.runtime,{...request,requestId:undefined})).toThrow();
    const ticket = tickets.offerWork(binding.runtime,request);
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
    expect(()=>tickets.take(ticket)).toThrow('forbidden');
    expect(()=>tickets.offerWork(binding.runtime,request)).toThrow('forbidden');
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  }
  const claim=tickets.take(tickets.offerWork(binding.runtime,edit))!;
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  expect(await executeOwner({} as never,claim)).toMatchObject({state:'rejected',code:'forbidden'});
});

it('applies a bound Assistant live.change to its own session without opening other permission operations', async () => {
  const tickets = new OwnerTickets();
  const target = 'Assistant', value = 'read-only';
  const selection = { ...change, value };
  const configureModel = vi.fn(async () => ({
    generation: selection.generation, revision: 'updated',
    fields: [{ kind: 'permission', value, scope: 'session', effect: 'next_turn', options: [{ value }] }],
  }));
  const session = vi.fn(async () => ({ configureModel }));
  const run = (action: string, requestId: string, params: object) => executeOwner(
    { session } as never,
    tickets.take(tickets.offerWork(binding.runtime, { action, requestId, target, params }))!,
  );
  const params = { ...selection, confirmation: target, confirmValue: value };
  expect(await run('live.change', 'wrong-value', { ...params, confirmValue: 'agent' })).toMatchObject({ state: 'rejected' });
  expect(await run('session.native', 'native-self', { field: 'access', value })).toMatchObject({ state: 'rejected' });
  expect(session).not.toHaveBeenCalled();
  const receipt = await run('live.change', 'self-live', params);
  expect(receipt).toMatchObject({ state: 'succeeded', effect: 'next_turn' });
  expect(receipt).not.toHaveProperty('fields');
  expect(session).toHaveBeenCalledWith(target);
  expect(configureModel.mock.calls[0]?.[0]).toEqual(selection);
  expect(await run('live.change', 'self-live', params)).toEqual(receipt);
  expect(configureModel).toHaveBeenCalledOnce();
});

it('checks structured permission changes and keeps receipts across rotation without a message', async () => {
  const tickets = new OwnerTickets();
  const settings = {generation:'live',revision:'new',fields:[
    {kind:'permission',value:change.value,effect:'immediate',options:[{value:change.value}]}]};
  const configureModel = vi.fn(async () => settings);
  const run = (input:typeof edit, runtime=binding.runtime) => executeOwner(
    {session:async()=>({configureModel})} as never,
    tickets.take(tickets.offerWork(runtime,input))!);
  for (const [index,input] of [
    {...edit,params:{...edit.params,confirmation:'Other'}},
    {...edit,params:{...edit.params,confirmValue:'other'}},
    {...edit,target:'Assistant',params:{...edit.params,confirmation:'Atlas'}},
  ].entries()) expect(await run({...input,requestId:'bad-'+index})).toMatchObject({state:'rejected'});
  expect(configureModel).not.toHaveBeenCalled();
  expect(await run(edit)).toMatchObject({state:'succeeded'});
  expect(configureModel.mock.calls[0]?.[0]).toEqual(change);
  const next={...binding.runtime,generation:3};
  writeFileSync(join(next.dir,'.ours-bridge','descriptor.json'), JSON.stringify(next));
  expect(await run(edit,next)).toMatchObject({state:'succeeded',effect:'immediate'});
  expect(configureModel).toHaveBeenCalledOnce();
  configureModel.mockResolvedValueOnce({...settings,generation:'other'});
  const mismatch={...edit,requestId:'mismatch'};
  expect(await run(mismatch,next)).toMatchObject({state:'uncertain',code:'unconfirmed'});
  await run(mismatch,next);
  expect(configureModel).toHaveBeenCalledTimes(2);
  configureModel.mockResolvedValueOnce({...settings,fields:[]});
  expect(await run({...edit,requestId:'missing-field'},next)).toMatchObject({state:'uncertain',code:'unconfirmed'});
});

it('prevents widening structured creation permissions and protects identity reuse', async () => {
  const tickets=new OwnerTickets();
  const preview=vi.fn(async()=>({effective:createRequest,prerequisites:[],identityBootstrap:{existingIdentity:'missing'}}));
  const create=vi.fn(async()=>({state:'accepted',roleId:'Atlas'}));
  const run=(request:typeof createRequest,requestId:string)=>executeOwner({creation:{preview,create}} as never,
    tickets.take(tickets.offerWork(binding.runtime,{action:'agent.create',target:'Atlas',requestId,
      params:{request,confirmation:'Atlas'}}))!);
  expect(await run({...createRequest,permissions:{approval:'ask',filesystem:'workspace'}},'wider')).toMatchObject({state:'rejected'});
  preview.mockResolvedValueOnce({effective:createRequest,prerequisites:[],identityBootstrap:{existingIdentity:'verified'}});
  expect(await run(createRequest,'identity')).toMatchObject({state:'rejected',reason:'identity_exists',
    message:expect.stringContaining('reuseExistingIdentityAcknowledged')});
  preview.mockResolvedValueOnce({effective:createRequest,prerequisites:[],identityBootstrap:{existingIdentity:'unknown'}});
  expect(await run(createRequest,'unknown')).toMatchObject({state:'rejected',reason:'identity_unverified',
    message:expect.stringContaining('unverifiedIdentityAcknowledged')});
  expect(create).not.toHaveBeenCalled();
  expect(await run({...createRequest,highRiskAcknowledged:undefined as never},'create')).toMatchObject({state:'accepted'});
  expect(create).toHaveBeenCalledOnce();
});

it('allows permission-only configuration with a pinned preview and protects mixed edits', async () => {
  const tickets=new OwnerTickets();
  const params={revision:'r1',changes:{permissions},confirmation:'Atlas'};
  const write=vi.fn(async()=>({newRevision:'r2',preflight:{ok:true}}));
  const configuration={path:join(home,'fleet.yaml'),read:()=>({revision:'r1',model:{agents:{Atlas:{}}}}),
    preview:async()=>({valid:true,impact:{required:true,roles:['Atlas']},preflight:{ok:true,checks:[]}}),write};
  const save={action:'config.save' as const,requestId:'save',target:'Atlas',params};
  for (const changes of [{permissions,coordinator:'Other'},{permissions,system:true},{team_limit:5}])
    expect(()=>tickets.offerWork(binding.runtime,{...save,params:{...params,changes}})).toThrow('forbidden');
  const run=(input:Parameters<OwnerTickets['offerWork']>[1])=>executeOwner({configuration} as never,
    tickets.take(tickets.offerWork(binding.runtime,input))!);
  const {previewHash}=await run({...save,action:'config.preview'});
  expect(previewHash).toBeTruthy();
  expect(await run({...save,requestId:'stale',params:{...params,previewHash:'old'}})).toMatchObject({state:'rejected'});
  expect(write).not.toHaveBeenCalled();
  expect(await run({...save,params:{...params,previewHash}})).toMatchObject({state:'succeeded'});
  expect(write).toHaveBeenCalledOnce();
});

it('allows reversible session management without a message only for the permanent workspace Assistant', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  const tickets = new OwnerTickets();
  const sessionRemoval = {
    removeRole:vi.fn(async()=>({removed:true})), removeNative:vi.fn(async()=>({removed:true})),
    list:()=>[{key:'hidden',name:'Atlas',harness:'codex',extra:'private'}], restore:vi.fn(),
  };
  const run = (input:Parameters<OwnerTickets['offerWork']>[1]) => executeOwner({sessionRemoval} as never,
    tickets.take(tickets.offerWork(binding.runtime,input))!);
  for (const [action,target] of [['session.hide','Atlas'],['session.hideNative','native-id'],
    ['session.removed','fleet'],['session.restore','hidden']] as const) {
    const input={action,target,params:action==='session.hideNative'?{harness:'codex'}:{}};
    const request={...input, ...(action==='session.removed'?{}:{requestId:action})};
    expect(()=>tickets.offerWork({...binding.runtime,task:true},request)).toThrow('forbidden');
    if (action!=='session.removed') expect(()=>tickets.offerWork(binding.runtime,input)).toThrow();
    const result=await run(request);
    expect(result.state).toBe('succeeded');
    if (action==='session.removed') expect(result.sessions).toEqual([{key:'hidden',name:'Atlas',harness:'codex'}]);
    else expect((await run(request)).state).toBe('succeeded');
  }
  expect(await run({action:'session.hide',target:'Assistant',params:{},requestId:'self'}))
    .toMatchObject({state:'rejected',code:'forbidden'});
  for (const fn of [sessionRemoval.removeRole,sessionRemoval.removeNative,sessionRemoval.restore])
    expect(fn).toHaveBeenCalledOnce();
});

it('covers every Owner action without message linkage and checks role, binding and request IDs', async () => {
  const {isWorkAction,isWorkspaceAction,assistantOperation,workOperation,lookupStoredOperation}=await import('../src/application/owner-operations.js');
  const tickets = new OwnerTickets();
  const taskRuntime={...binding.runtime,task:true};
  const foreign={...binding,scope:'wrong'};
  const actions=[...reads,...writes];
  // Classify new action names here explicitly. Narrower parameter-dependent
  // boundaries (permission controls, identity reuse, admin receipts) have
  // separate positive and negative tests.
  const mission = `help receipt privacy.get privacy.change choices agent.preview agent.create tasks task.get task.rooms lists list.suggest
    templates layouts layout.validate member.get member.preview session.linkStatus
    task.create task.edit task.move task.start task.block task.unblock task.review
    task.finish task.cancel task.delete task.files task.progress task.report task.layout
    room.open room.close room.cleanup member.add member.remove session.attach session.detach`.split(/\s+/);
  const workspace = `agents agent.removal agent.settings live.settings
    agent.start agent.stop agent.restart agent.fresh agent.cancelFresh
    agent.delete agent.save agent.rename agent.apply live.change session.interrupt session.command
    session.update session.resume session.native session.removed session.restore
    session.hide session.hideNative list.create list.prefix list.rename list.delete
    layout.save layout.delete`.split(/\s+/);
  const personal = `session.permission setup.status config.get config.preview topology.get
    topology.preview telegram.get login.status contact.list profiles devices
    config.save topology.draft topology.promote bot.edit contact.invite contact.accept
    setup.begin setup.cancel bot.delete route.edit route.delete channel.set channel.clear
    telegram.status login.start login.cancel device.logout contact.remove contact.send
    chat.inspect chat.seen card.answer session.send profile.check
    profile.probe profile.use profile.rename profile.delete device.revoke`.split(/\s+/);
  expect(actions.filter(isWorkAction).sort()).toEqual(mission.sort());
  expect(actions.filter(isWorkspaceAction).sort()).toEqual([...mission,...workspace].sort());
  expect(actions.filter(action=>!isWorkspaceAction(action)).sort()).toEqual(personal.sort());
  expect(new Set(actions).size).toBe(108);
  for (const action of actions) {
    const write = (writes as readonly string[]).includes(action);
    const input={action,target:'Atlas',params:{},...(write?{requestId:action}:{})};
    expect(assistantOperation.safeParse(input).success,action).toBe(true);
    expect(workOperation.safeParse(input).success,action).toBe(isWorkAction(action));
    if (!isWorkAction(action)) expect(()=>tickets.offerWork(taskRuntime,input),action).toThrow('forbidden');
    expect(()=>tickets.offer(foreign,input),action).toThrow('forbidden');
    const ticket=tickets.offer(binding,input);
    const claim=tickets.take(ticket)!;
    expect(tickets.take(ticket)).toBeUndefined();
    expect(claim.input.action).toBe(action);
    if (!write) continue;
    expect(assistantOperation.safeParse({...input,requestId:undefined}).success,action).toBe(false);
    const dispatch=vi.fn(async()=>({state:'accepted',...(action==='agent.delete'?{dependents:['Worker']}: {})}));
    const first=await runOnce(claim,dispatch);
    if (action==='agent.delete') expect(first.dependents).toEqual(['Worker']);
    const retry=tickets.take(tickets.offer(binding,{...input,source:'unrelated-audit-note'}))!;
    expect(await runOnce(retry,dispatch)).toEqual(first);
    expect(lookupStoredOperation(String(first.receipt),retry)?.result).toEqual(first);
    // Reading a private range again verifies its digest without storing the body.
    expect(dispatch,action).toHaveBeenCalledTimes(action==='chat.inspect'?2:1);
  }
}, 30_000);

it('requires a current personal binding to save Assistant permissions', async () => {
  const tickets = new OwnerTickets();
  const params = {revision:'r',harness:'codex',model:'test',effort:null, permissions};
  const input = {action:'agent.save', target:'Assistant', params, requestId:'save-policy'};
  const ticket = tickets.offerWork(binding.runtime, input);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  expect(() => tickets.take(ticket)).toThrow('forbidden');
  expect(() => tickets.offerWork(binding.runtime, input)).toThrow('forbidden');
});

it.each([false, true])('exposes new agent creation through authenticated MCP (mission=%s)', async task => {
  const role = task ? 'MissionMaker' : 'PermanentMaker';
  const runtime = {...binding.runtime, role, task, dir:agentDir(role,task), cid:agentId(role)+'@'+'a'.repeat(64)};
  mkdirSync(join(runtime.dir,'.ours-bridge'),{recursive:true});
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','pause');
  const { endpoint, desc } = await ownerEndpoint(true,runtime);
  const preview = vi.fn(async request => ({
    effective:request, prerequisites:[], identityBootstrap:{existingIdentity:'missing'},previewHash:'selection',
  }));
  const create = vi.fn(async request => ({state:'validating',actionId:'action-'+request.name,roleId:request.name}));
  const services = {creation:{preview,create},audit:{record:vi.fn()}};
  const web = await startWebControlServer({
    onRevokeAll() {},
    onOwnerTicket:(ticket,signature,read)=>ownerTicket(services as never,ticket,signature,read),
  });
  const client = new Client({name:'creation',version:'1'});
  try {
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:[resolve('dist/agent-ours/bridge.js')],cwd:home,
      env:{FLEET_OURS_BRIDGE_DESCRIPTOR:desc},stderr:'pipe',
    }));
    const tool = (await client.listTools()).tools.find(t=>t.name==='fleet_owner')!;
    const schema = JSON.stringify(tool.inputSchema);
    for (const action of ['agent.preview','agent.create','privacy.get','privacy.change']) expect(schema).toContain(action);
    for (const action of ['agent.save','agent.delete','agent.restart','chat.inspect','profile.use'])
      expect(schema).not.toContain(action);
    const invoke = async (request:unknown) => {
      const result = await client.callTool({name:'fleet_owner',arguments:{request}});
      expect(result.isError).not.toBe(true);
      return JSON.parse((result.content as Array<{text:string}>)[0].text);
    };
    const help = await invoke({action:'help',target:'agents',params:{}});
    expect(help.actions).toHaveProperty(['agent.create']);
    expect(help.actions).toHaveProperty(['agent.preview']);
    expect(help.actions).not.toHaveProperty(['agent.delete']);
    for (const [approval,filesystem] of [['auto','workspace'],['allow','unrestricted']]) {
      const target = 'New'+approval;
      const request = {name:target,lifetime:'permanent',permissions:{approval,filesystem},
        role:{ref:'Developer'},brain:{inline:{harness:'claude-code',session:'acp',model:'claude-sonnet-5-6',effort:'high'}},
        openAfterCreate:false};
      const input = {action:'agent.create',target,params:{request},requestId:target};
      const result = await invoke(input);
      expect(result).toMatchObject({roleId:target,actionId:'action-'+target});
      expect(await invoke(input)).toEqual(result);
      expect(await invoke({...input,params:{request:{...request,lifetime:'temporary'}}}))
        .toMatchObject({state:'rejected',code:'idempotency_conflict'});
      expect(create).toHaveBeenLastCalledWith(expect.objectContaining(request), 'selection',
        result.receipt, expect.any(String),expect.objectContaining({checkAccount:true}));
      for (const flag of ['reuseExistingIdentityAcknowledged','unverifiedIdentityAcknowledged']) {
        const denied = await client.callTool({name:'fleet_owner',arguments:{request:{
          ...input,requestId:flag,params:{request:{...request,[flag]:true}},
        }}});
        expect(denied.isError).toBe(true);
      }
    }
    expect(create).toHaveBeenCalledTimes(2);
    expect(services.audit.record).toHaveBeenCalledWith(expect.objectContaining({actorRole:role}));
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20000);

it('rechecks the creator, workspace and identity without extending personal-only reuse to work tickets', async () => {
  const tickets = new OwnerTickets();
  const role = 'Maker', dir = agentDir(role);
  const runtime = {...binding.runtime, role, dir, cid:agentId(role)+'@'+'a'.repeat(64)};
  const file = join(dir,'.ours-bridge','descriptor.json');
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(file,JSON.stringify(runtime));
  const input = {action:'agent.create' as const, target:'Atlas', params:{request:createRequest}, requestId:'new'};
  const admit = (requestId:string) => tickets.take(tickets.offerWork(runtime,{...input,requestId}))!;
  const preview = vi.fn(async () => ({
    effective:createRequest, prerequisites:[], identityBootstrap:{existingIdentity:'missing'},
  }));
  const create = vi.fn();
  const services = {creation:{preview,create}} as never;
  for (const field of ['owner','scope','cid','generation']) {
    const claim = {...admit(field),[field]:field==='generation'?3:'b'.repeat(64)};
    expect(await executeOwner(services,claim)).toMatchObject({state:'rejected',code:'forbidden'});
  }
  expect(preview).not.toHaveBeenCalled();
  for (const [existingIdentity,reason] of [['verified','name_taken'],['unknown','identity_check_unavailable']]) {
    preview.mockResolvedValueOnce({effective:createRequest, prerequisites:[],identityBootstrap:{existingIdentity}});
    const result = await executeOwner(services,admit(reason));
    expect(result).toMatchObject({state:'rejected',reason});
    expect(JSON.stringify(result)).not.toContain('Acknowledged');
  }
  expect(create).not.toHaveBeenCalled();
  preview.mockImplementationOnce(async () => {
    writeFileSync(file,JSON.stringify({...runtime,generation:3}));
    return {effective:createRequest, prerequisites:[], identityBootstrap:{existingIdentity:'missing'}};
  });
  expect(await executeOwner(services,admit('rotation'))).toMatchObject({state:'rejected',code:'forbidden'});
  expect(create).not.toHaveBeenCalled();
  const request = {...createRequest,reuseExistingIdentityAcknowledged:true};
  preview.mockResolvedValueOnce({effective:createRequest,prerequisites:[],identityBootstrap:{existingIdentity:'verified'}});
  create.mockResolvedValueOnce({state:'validating',actionId:'approved',roleId:'Atlas'});
  const personal = tickets.take(tickets.offer(binding,{...input,params:{request}}))!;
  expect(await executeOwner(services,personal)).toMatchObject({actionId:'approved'});
  expect(create).toHaveBeenCalledOnce();
});

it('reads only the creator’s current registration and safe settings, even if a name is recycled', async () => {
  const { writeMember, memberKey } = await import('../src/supervisor/catalog.js');
  const role = 'Maker', dir = agentDir(role);
  const runtime = {...binding.runtime, role, dir, cid:agentId(role)+'@'+'a'.repeat(64)};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  const tickets = new OwnerTickets();
  const input = {action:'agent.create' as const,target:'Atlas',params:{request:createRequest},requestId:'new'};
  const creator = tickets.take(tickets.offerWork(runtime,input))!;
  const stored = await runOnce(creator, async () => ({state:'validating',actionId:'abc',roleId:'Atlas'}));
  const receipt = {action:'receipt' as const, target:String(stored.receipt), params:{}};
  const claim = tickets.take(tickets.offerWork(runtime,receipt))!;
  const child = agentDir('Atlas');
  mkdirSync(child,{recursive:true});
  const provenance = (creationActionId:string) => writeFileSync(join(child,'creation.json'),
    JSON.stringify({creationActionId,role:'Atlas',lifetime:'permanent'}));
  const record = {version:1, key:memberKey('Atlas','permanent'), name:'Atlas', kind:'permanent',
    dir:child, desired:'running', incarnation:'a'.repeat(36), generation:'first'} as const;
  const live = {alive:true,runningHarness:'claude-code',runtimeModel:{value:'actual'},launchModel:'initial',
    reasoningEffort:{value:'high'},permissionMode:{nativeMode:'auto'},confirmed:['permissions'],pid:123,
    messages:['private-text'],cwd:'/private-path'};
  const snapshot = vi.fn(async () => live);
  const services = {commands:{get:()=>undefined},creation:{get:()=>({
    actionId:'abc',roleId:'Atlas',lifetime:'permanent',state:'session_reachable',stages:['private-text'],
  })},session:async()=>({snapshot})} as never;
  const read = () => executeOwner(services,claim);
  const other = tickets.take(tickets.offerWork(binding.runtime,receipt))!;
  await expect(executeOwner(services,other)).rejects.toThrow('forbidden');
  expect(await read()).toMatchObject({registered:false});
  provenance('abc');
  writeMember(record);
  const result = await read();
  expect(result).toMatchObject({registered:true,running:true,harness:'claude-code',model:'actual',
    launchModel:'initial',effort:'high',permission:'auto',permissionConfirmed:true});
  expect(JSON.stringify(result)).not.toMatch(/private|pid|stages/);
  snapshot.mockImplementationOnce(async () => {
    writeMember({...record,generation:'second'});
    return live;
  });
  expect(await read()).toMatchObject({observation:'unconfirmed'});
  provenance('different');
  expect(await read()).toMatchObject({registered:false});
  expect(snapshot).toHaveBeenCalledTimes(2);
});
