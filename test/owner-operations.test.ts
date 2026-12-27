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
    JSON.stringify({ cid, generation: 2, capability: 'test' }),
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
  action: 'agent.restart' as const,
  target: 'Atlas',
  params: {},
});
it('requires a current owner gesture in the live permanent Assistant and consumes each ticket once', () => {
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
import { requireChoice, requireTarget } from '../src/web/owner-consent.js';

it('uses original direct choices and ignores quoted choices or a different target', () => {
  const claims = new OwnerTickets(),
    source = message();
  const claim = claims.take(claims.offer(binding, call(source)))!;
  claim.words = directWords(
    'Перезапусти Atlas с чистого листа. Sonnet 5.6 medium.\n> Opus 5.9 high',
  );
  claim.input.action = 'agent.fresh';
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
async function ownerEndpoint() {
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
    personal: () => binding,
    teamInputs: () => {
      throw Error('unused');
    },
    teamStart: async () => 'in_progress',
  });
  return { endpoint, desc };
}
it('executes a mission lifecycle from stored owner messages through MCP, Web and the isolated CLI deletion worker', async () => {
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
      text: string,
      action: string,
      target: string,
      params: Record<string, unknown> = {},
    ) {
      const source = message('owner', binding.scope, 'working', text);
      const result = await client.callTool({
        name: 'fleet_owner',
        arguments: { request: { source, action, target, params } },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const data = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(data, action).toMatchObject({ state: 'succeeded' });
      return data;
    }
    await command('Create list Archive', 'list.create', 'Archive');
    const { taskId } = await command('Create mission Verify', 'task.create', 'Verify');
    const initial = api.getTask(taskId).task;
    expect(initial.title).toBe('Verify');
    const key = initial.key!;
    await command('Move ' + key + ' to Archive', 'task.move', key, { list: 'Archive' });
    expect(api.getTask(taskId).task).toMatchObject({ key, list_name: 'Archive' });
    await command('Block ' + key + ' for dependencies', 'task.block', key, {
      reason: 'dependencies',
    });
    expect(api.getTask(taskId).task.blocked?.reason).toBe('dependencies');
    await command('Unblock ' + key, 'task.unblock', key);
    expect(api.getTask(taskId).task.blocked).toBeUndefined();
    expect(
      await command('Delete mission ' + key, 'task.delete', key, { confirmation: key }),
    ).toMatchObject({ deleted: true });
    expect(api.listTasks()).toEqual([]);
  } finally {
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 20000);
it('redeems through the permanent supervisor, journals once, and survives a dropped web reply', async () => {
  const source = message(),
    { endpoint, desc } = await ownerEndpoint();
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
      client.callTool({ name: 'fleet_owner', arguments: { request: call(source) } });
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
  const grant = claims.take(claims.offer(binding, call(source)))!;
  const run = (
    action: typeof grant.input.action,
    target: string,
    params: Record<string, unknown> = {},
  ) => executeOwner(services, { ...grant, input: { source, action, target, params } });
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
  expect((await run('task.delete', id, { confirmation: id })).state).not.toBe('succeeded');
});
it('requires a stored reply before stopping Assistant and records exactly one command', async () => {
  const source = message(),
    request = { ...call(source), target: 'Assistant', params: { confirmation: 'Assistant' } };
  const claims = new OwnerTickets();
  const chat = openChat(stateRoot());
  try {
    chat.db
      .prepare('UPDATE entries SET text=? WHERE id=?')
      .run('Перезапусти Assistant с контекстом', source);
    expect(() => claims.offer(binding, request)).toThrow();
    chat.commit(binding.scope, {
      side: 'assistant',
      key: 'ack',
      text: 'Перезапущу Assistant с контекстом.',
      files: [],
      promptId: active[0],
    });
  } finally {
    chat.close();
  }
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
    const name = 'FixtureAtlas',
      model = 'gpt-6.1-sol',
      source = message();
    const chat = openChat(stateRoot());
    try {
      chat.db
        .prepare('UPDATE entries SET text=? WHERE id=?')
        .run('Создай агента FixtureAtlas ' + lifetime + ' на gpt-6.1-sol medium', source);
    } finally {
      chat.close();
    }
    const claims = new OwnerTickets();
    const grant = claims.take(claims.offer(binding, call(source)))!;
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
      executeOwner(services, {
        ...grant,
        input: {
          source,
          action,
          target: name,
          params: { request, confirmation: name, ...(previewHash ? { previewHash } : {}) },
        },
      });
    try {
      const preview = await run('agent.preview');
      expect(preview.previewHash).toBeTruthy();
      expect(create).not.toHaveBeenCalled();
      expect(await run('agent.create', 'outdated')).toMatchObject({
        state: 'rejected',
        code: 'stale_state',
      });
      const result = await run('agent.create', preview.previewHash);
      expect(result).toMatchObject({ roleId: name });
      expect(await run('agent.create', preview.previewHash)).toEqual(result);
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
it('uses the preceding member proposal as evidence and checks named choices without a fixed summary', async () => {
  const { memberSettingsMatch, sameMemberChoice } =
    await import('../src/application/owner-member-choice.js');
  const { requireChoice } = await import('../src/web/owner-consent.js');
  const chat = openChat(stateRoot());
  const tickets = new OwnerTickets();
  try {
    chat.commit(binding.scope, {
      side: 'assistant',
      key: 'member-proposal',
      files: [],
      text: 'В MSN-2 добавить Reviewer с ролью Reviewer, шаблоном Agent и Brain test? Модель primary, затем backup, усилие low.',
    });
    const source = message();
    chat.db.prepare('UPDATE entries SET text=? WHERE id=?').run('Да', source);
    const selection = {
      slot: 'Reviewer',
      role: 'Reviewer',
      agentTemplate: 'Agent',
      brain: 'test',
      requestId: 'reviewed',
    };
    const a = tickets.take(
      tickets.offer(binding, {
        source,
        action: 'member.add',
        target: 'MSN-2',
        confirmedProposal: 'member.add',
        params: selection,
      }),
    )!;
    requireChoice(a, 'MSN-2', 'Reviewer', 'Agent', 'test');
    const shown = {
      harness: 'codex',
      session: 'acp',
      model: 'primary',
      fallbacks: ['backup'],
      effort: 'low',
      previewHash: 'old',
    };
    expect(memberSettingsMatch(a, selection, shown)).toBe(true);
    expect(memberSettingsMatch(a, selection, { ...shown, effort: 'high' })).toBe(false);
    expect(
      memberSettingsMatch(a, selection, { ...shown, model: 'backup', fallbacks: ['primary'] }),
    ).toBe(false);
    const plainCommand = { ...a, input: { ...a.input, confirmedProposal: undefined } };
    expect(sameMemberChoice(a, 'task', selection, shown)).toBe(false);
    expect(sameMemberChoice(plainCommand, 'task', selection, shown)).toBe(true);
    expect(
      sameMemberChoice(plainCommand, 'task', selection, { ...shown, previewHash: 'new' }),
    ).toBe(true);
    expect(sameMemberChoice(plainCommand, 'task', selection, { ...shown, effort: 'high' })).toBe(
      false,
    );
    const plain = {
      ...a,
      words: directWords('Добавь Reviewer в MSN-2, роль Reviewer, шаблон Agent с его Brain'),
    };
    expect(memberSettingsMatch(plain, { ...selection, brain: undefined }, shown)).toBe(true);
    expect(memberSettingsMatch({...plain, words:directWords('Use effort high')},
      {...selection,slot:'high'},shown)).toBe(false);
    expect(sameMemberChoice(plainCommand,'task',{...selection,slot:'retry'},
      {...shown,effort:'high'})).toBe(false);
    for(const text of ['High priority review','Low risk review','High priority review low risk']) {
      const current = {...plain, words:directWords(text)};
      expect(memberSettingsMatch(current,selection,{...shown,effort:'medium'})).toBe(true);
    }
    for(const text of ['effort high priority review','High priority review effort high','low risk review effort low','low risk review "high"']) {
      const current={...plain, words:directWords(text)};
      expect(memberSettingsMatch(current,selection,{...shown,effort:'medium'})).toBe(false);
    }
    const custom = { ...a, input: { ...a.input, params: { ...selection, model: 'other-custom' } } };
    expect(memberSettingsMatch(custom, selection, shown)).toBe(false);
  } finally {
    chat.close();
  }
});

it('uses the exact target in the immediately preceding proposal, without classifying the Russian answer', () => {
  const claims = new OwnerTickets();
  const chat = openChat(stateRoot());
  try {
    const previous = chat.commit(binding.scope, {
      side: 'assistant',
      key: 'proposal',
      text: 'Удалить агента Dev? Его память пропадёт.',
      files: [],
    });
    const source = message();
    function claim(
      answer: string,
      target = 'Dev',
      confirmedProposal?: 'agent.delete' | 'agent.fresh',
    ) {
      chat.db.prepare('UPDATE entries SET text=? WHERE id=?').run(answer, source);
      return claims.take(
        claims.offer(binding, {
          source,
          action: 'agent.delete',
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
      expect(() => requireTarget(claim(answer, 'Dev', 'agent.delete'))).not.toThrow();
    }
    expect(() => requireTarget(claim('Да'))).toThrow();
    expect(() => claim('Да', 'Dev', 'agent.fresh')).toThrow();
    expect(() => requireTarget(claim('Да', 'Other', 'agent.delete'))).toThrow();
    expect(() => requireTarget(claim('Удали Иру', 'Ira'))).toThrow();
    expect(() => requireTarget(claim('Удали «Dev»'))).not.toThrow();
    expect(() => claim('«Да»', 'Dev', 'agent.delete')).toThrow();
    chat.db
      .prepare('UPDATE entries SET at=? WHERE id=?')
      .run(Date.now() - 31 * 60000, previous.message_id);
    expect(() => claim('Да', 'Dev', 'agent.delete')).toThrow();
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
        claims.offer(binding, { source, action, target, params: { confirmation: target } }),
      )!;
      expect(claim).toBeDefined();
      if (action === 'task.delete' || action === 'agent.fresh') requireTarget(claim);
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
it('uses an exact quoted list name without extracting a target from a quoted instruction', () => {
  const claims = new OwnerTickets(),
    source = message();
  const claim = claims.take(claims.offer(binding, call(source)))!;
  claim.input.action = 'list.delete';
  claim.input.target = 'Ours App';
  claim.input.params.confirmation = 'Ours App';
  for (const phrase of ['Удалить список «Ours App»?', 'Удали список "Ours App"']) {
    claim.words = directWords(phrase);
    expect(() => requireTarget(claim)).not.toThrow();
  }
  claim.words = directWords('Он сказал «Удали список Ours App»');
  expect(() => requireTarget(claim)).toThrow();
});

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

it('only infers a member role from the reviewed template and never from the proposed slot', async () => {
  writeV2Fixture(join(home, 'fleet.yaml'), {});
  const api = new TaskRoomApplicationService();
  const source = message();
  const claims = new OwnerTickets();
  const grant = claims.take(claims.offer(binding, call(source)))!;
  const run = (action: typeof grant.input.action, target: string, text: string, params = {}) =>
    executeOwner({taskRooms:api} as WebServices, {
      ...grant, words:directWords(text), input:{source,action,target,params},
    });
  await run('task.create','Verify','Verify');
  const id = api.listTasks()[0].task_id;
  const approve = vi.spyOn(api,'addMember').mockImplementation(async (_, __, ___, ____, authorize) => {
    authorize!({harness:'codex',session:'acp',model:'primary',fallbacks:[],
      effort:'low',previewHash:'old'}, 'Reviewer');
    return {roleId:'seat', state:'running'} as never;
  });
  vi.spyOn(api,'memberAddition').mockImplementation(async (taskId,requestId) =>
    ({taskId,requestId,roleId:'seat',state:'running' as const}));
  const fields = { slot:'seat2', role:'Reviewer',agentTemplate:'Check',configurationRevision:'r' };
  const ask = 'Add Check to ' + id;
  for (const [words, params] of [
    ['Add Check', fields], ['Add to '+id, fields],
    [ask,{...fields,role:'Developer'}], [ask,{...fields,brain:'different'}],
  ] as const) {
    expect(await run('member.add',id,words,params)).toMatchObject({state:'rejected', reason:'confirm_choice'});
  }
  expect(await run('member.add',id,ask,fields)).toMatchObject({state:'running',roleId:'seat'});
  expect(approve).toHaveBeenCalledTimes(5);
});

it('separates named templates in one mission request but never launches twice by renaming a slot', async () => {
  const tickets = new OwnerTickets();
  const source = message('owner', binding.scope, 'working', 'Add Check and Build to MSN-8 with effort high');
  const grant = tickets.take(tickets.offer(binding, call(source)))!;
  const add = (agentTemplate:string,slot:string) => ({
    ...grant, input:{source,action:'member.add' as const,target:'MSN-8',params:{agentTemplate,slot}},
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
