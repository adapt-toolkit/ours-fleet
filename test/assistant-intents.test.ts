import { listFeed } from '../src/statuses/status-feed.js';
import { listTaskContributions } from '../src/rooms-tasks/task-contributions.js';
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
import {
  createTask,
  getTask,
  listTasks,
  startTask,
  updateTaskBrief,
} from '../src/rooms-tasks/task-state.js';
import { AssistantIntents } from '../src/application/assistant-intents.js';

let home: string, binding: ChatBinding, active: string[], intents: AssistantIntents;
const draft = { title: 'Export', brief: 'Export the report' };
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
) {
  const s = openChat(stateRoot());
  try {
    const key = 'p' + (active.length + 1);
    const { message_id } = s.commit(scope, { side, key, text: 'same request', files: [] });
    s.db
      .prepare('UPDATE entries SET promptId=?,delivery=? WHERE id=?')
      .run(key, delivery, message_id);
    active.push(key);
    return message_id;
  } finally {
    s.close();
  }
}
it('checks generation without a live message', async () => {
  const id = message();
  active = [];
  writeFileSync(join(binding.runtime.dir, '.ours-bridge', 'descriptor.json'), '{}');
  await expect(intents.create(id, [draft])).rejects.toThrow();
  expect(listTasks()).toHaveLength(0);
});
it('pins all ordinals before creation, resumes after a lost response and keeps one task per result', async () => {
  const id = message();
  const first = new AssistantIntents(binding, (input) => {
    createTask(input);
    throw Error('lost');
  });
  await expect(first.create(id, [draft, { title: 'Check', brief: 'Review' }])).rejects.toThrow(
    'lost',
  );
  const [saved] = listTasks();
  expect(saved.state).toBe('backlog');
  await expect(intents.create(id, [draft])).rejects.toThrow();
  const rows = await intents.create(id, [draft, { title: 'Check', brief: 'Review' }]);
  expect(rows[0].taskId).toBe(saved.task_id);
  expect(rows[0].taskId).not.toBe(rows[1].taskId);
  expect(listTasks()).toHaveLength(2);
  expect(rows.every((x) => x.version === 1)).toBe(true);
});
it('keeps distinct requests with identical words separate and handles racing callers', async () => {
  const id = message(),
    other = message();
  const [a, b] = await Promise.all(
    [intents, new AssistantIntents(binding)].map(async (client) => client.create(id, [draft])),
  );
  expect(a).toEqual(b);
  expect((await intents.create(other, [draft]))[0].taskId).not.toBe(a[0].taskId);
  expect(listTasks()).toHaveLength(2);
});
it('creates directly, edits with CAS and refuses after start', async () => {
  const clarification = message();
  const [row] = await intents.create(clarification, [draft]);
  expect((await intents.create(clarification, [draft]))[0].taskId).toBe(row.taskId);
  const update = message();
  const edited = intents.edit(update, row.taskId, 1, 'New details');
  expect(edited.version).toBe(2);
  expect(getTask(row.taskId).brief).toBe('New details');
  expect(intents.edit(update, row.taskId, 1, 'New details')).toEqual(edited);
  expect(() => intents.edit(message(), row.taskId, 1, 'Stale')).toThrow();
  await expect(intents.create(update, [draft])).rejects.toThrow();
  expect(() => startTask(row.taskId)).toThrow();
  intents.plan(clarification, row.taskId, 2, { kind: 'single' }, teamInput);
  startTask(row.taskId);
  expect(() => intents.edit(message(), row.taskId, 2, 'Changed after start')).toThrow();
  expect(getTask(row.taskId).brief).toBe('New details');
  expect(listTasks()).toHaveLength(1);
});
it('refuses to overwrite a manual edit and never treats a question as work', async () => {
  const id = message();
  await expect(intents.create(id, [])).rejects.toThrow();
  expect(listTasks()).toHaveLength(0);
  const [row] = await intents.create(id, [draft]);
  updateTaskBrief(row.taskId, 'Manual', draft.brief);
  expect(() => intents.edit(message(), row.taskId, 1, 'New')).toThrow();
  expect(getTask(row.taskId).brief).toBe('Manual');
});
import '../src/harness/codex.js';
import { updateTaskLayout } from '../src/rooms-tasks/task-state.js';
import type { TeamInput } from '../src/application/team-plan.js';
const teamInput: TeamInput = {
  cfg: {
    agentTemplates: {
      Developer: {
        role: { inline: { mission: 'Build' } },
        brain: { inline: { model: 'old' } },
        coordinator: 'Assistant',
      },
    },
    agentTemplateRoleRefs: { Developer: 'Developer' },
    brainPresets: { mine: { model: 'gpt-5.4', harness: 'codex', session: 'acp' } },
  } as unknown as TeamInput['cfg'],
  limit: 4,
  choice: () => ({ brain: 'mine', version: 'v1' }),
};
it('binds an approved plan to the task and version independently of the creating request', async () => {
  const id = message();
  const [{ taskId }] = await intents.create(id, [draft]);
  const plan = { kind: 'single' };
  const attach = (source = id, expected = 1) =>
    intents.plan(source, taskId, expected, plan, teamInput);
  expect(() => startTask(taskId)).toThrow();
  expect(() => attach(message(), 2)).toThrow('intent_stale_version');
  expect(() => attach(id, 2)).toThrow('intent_stale_version');
  expect(() => updateTaskLayout(taskId, null, { name: 'fake', definition_hash: 'fake' })).toThrow();
  const result = attach(message());
  expect(attach()).toEqual(result);
  const saved = getTask(taskId);
  expect(saved.layout?.run_id).toBe('task-' + taskId);
  expect(saved.assistant_team?.seats.map((x) => x.key)).toEqual(['developer']);
  expect(saved.layout?.name).toBe('assistant-single');
  expect(() => updateTaskLayout(taskId, saved.layout!.name, null)).toThrow();
  expect(() => intents.plan(id, taskId, 1, { kind: 'pair' }, teamInput)).toThrow();
  expect(startTask(taskId).state).toBe('provisioning');
});
it('refuses to plan an obsolete brief after a concurrent owner edit', async () => {
  const id = message();
  const [{ taskId }] = await intents.create(id, [draft]);
  updateTaskBrief(taskId, 'Manual', draft.brief);
  expect(() => intents.plan(id, taskId, 1, { kind: 'single' }, teamInput)).toThrow(
    'intent_manual_change',
  );
  expect(getTask(taskId).layout).toBeUndefined();
});
import { readFileSync, readdirSync } from 'node:fs';
it.each([true, false])(
  'completes interrupted edit before a subsequent CAS with the original prompt expired (written=%s)',
  async (written) => {
    const [{ taskId }] = await intents.create(message(), [draft]);
    const edit = message();
    intents.edit(edit, taskId, 1, 'first change');
    const dir = join(stateRoot(), 'mission-operations');
    const file = join(
      dir,
      readdirSync(dir).find((x) => x.endsWith('.json'))!,
    );
    const journal = JSON.parse(readFileSync(file, 'utf8'));
    journal.edits[edit].done = false;
    Object.assign(journal.requests[Object.keys(journal.requests)[0]].slots[0], {
      version: 1,
      current: draft.brief,
    });
    writeFileSync(file, JSON.stringify(journal));
    if (!written) updateTaskBrief(taskId, draft.brief, 'first change');
    const next = message();
    active = active.slice(-1);
    expect(new AssistantIntents(binding).edit(next, taskId, 2, 'second change')).toEqual({
      taskId,
      version: 3,
    });
    expect(getTask(taskId).brief).toBe('second change');
    expect(JSON.parse(readFileSync(file, 'utf8')).edits[edit].done).toBe(true);
  },
);
import { registerIntentTool } from '../src/assistant-chat/intent-tool.js';
function tool() {
  const released = vi.fn();
  const start = vi.fn(async (_taskId: string) => 'in_progress');
  let description = '';
  let call!: (input: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  registerIntentTool(
    {
      registerTool(name: string, _def: unknown, f: typeof call) {
        expect(name).toBe('fleet_assistant_task');
        description = (_def as {description: string}).description;
        call = f;
      },
    } as never,
    () => binding,
    async () => released,
    () => teamInput,
    start,
  );
  const invoke = async (request: unknown, telegramWireId?: string) => {
    const result = await call({ request, telegramWireId });
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { start, invoke, released, description };
}
it('uses request IDs independently of chat or Telegram audit context', async () => {
  const { invoke, start } = tool();
  const id = message();
  await expect(invoke({action:'sources'})).rejects.toThrow();
  active = [];
  const create = { action: 'create', requestId: 'draft', drafts: [draft] };
  const [row] = await invoke({ ...create, source: id });
  expect(await invoke(create, 'a'.repeat(64))).toEqual([row]);
  await expect(invoke({ ...create, drafts: [{ ...draft, title: 'Changed' }] })).rejects.toThrow();
  const launch = { action: 'start', requestId: 'launch', ...row, team: { kind: 'single' } };
  await expect(invoke({ ...launch, model: 'other' })).rejects.toThrow();
  await expect(invoke({ ...launch, actor: { role: 'Other' } })).rejects.toThrow();
  expect(await invoke(launch)).toMatchObject({ taskId: row.taskId, status: 'in_progress' });
  expect(await invoke(launch)).toMatchObject({ seats: ['developer'] });
  await expect(invoke({ ...launch, version: 2 })).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(1);
  expect(listTasks()).toHaveLength(1);
});
it('records a post-start clarification once and leaves the approved team and task brief intact', async () => {
  const id = message();
  const [{ taskId }] = await intents.create(id, [draft]);
  intents.plan(id, taskId, 1, { kind: 'single' }, teamInput);
  const started = startTask(taskId);
  const note = message();
  const { invoke, start } = tool();
  const request = { action: 'clarify', requestId: 'clarify', source: note, taskId, text: 'Include mobile.' };
  await invoke(request);
  await invoke(request);
  await expect(invoke({ ...request, text: 'Changed.' })).rejects.toThrow();
  const task = getTask(taskId);
  expect(task.progress?.map((p) => p.text)).toEqual(['Include mobile.']);
  // Like every Progress entry, it is one Feed card, one unread item and one notification, also after the replay.
  expect(listFeed({ kind: 'global' }).items.map((item) => [item.kind, item.title])).toEqual([['progress', 'Include mobile.']]);
  expect(listTaskContributions().unread_total).toBe(1);
  expect(task.notification_events?.filter((event) => event.body === 'Include mobile.')).toHaveLength(1);
  expect(task.brief).toBe(draft.brief);
  expect(task.assistant_team).toEqual(started.assistant_team);
  expect(start).not.toHaveBeenCalled();
});
it('does not persist Telegram routing on a work request', async () => {
  const { invoke } = tool();
  const [row] = await invoke({ action: 'create', requestId: 'a', drafts: [draft] });
  await invoke({ action: 'start', requestId: 'b', ...row, team: { kind: 'single' } }, 'f'.repeat(64));
  expect(getTask(row.taskId).assistant_telegram_route).toBeUndefined();
});

it('keeps the saved team for the same request and replaces it only for another choice', async () => {
  const id = message();
  const [{ taskId }] = await intents.create(id, [draft]);
  const plan = { kind: 'single' };
  const current = teamInput.choice('development');
  intents.plan(id, taskId, 1, plan, teamInput);
  const saved = getTask(taskId);
  // An upgrade or a setting edit changes what the same request compiles to.
  const upgraded = { ...teamInput, choice: () => ({ ...current, version: 'v2' }) };
  expect(intents.plan(id, taskId, 1, plan, upgraded)).toEqual({
    taskId, version: 1, seats: ['developer'],
  });
  expect(getTask(taskId).assistant_team).toEqual(saved.assistant_team);
  const followup = message();
  await intents.continuePlan(followup, taskId, 1, plan, upgraded);
  await intents.continuePlan(followup, taskId, 1, plan, teamInput);
  expect(getTask(taskId).assistant_team).toEqual(saved.assistant_team);
  const other = { ...teamInput, choice: () => ({ ...current, selection: 'mine' }) };
  expect(() => intents.plan(id, taskId, 1, plan, other)).toThrow('intent_manual_change');
  await intents.continuePlan(message(), taskId, 1, plan, other);
  expect(getTask(taskId).assistant_team!.seats[0].selection).toBe('mine');
  expect(listTasks()).toHaveLength(1);
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMcpEndpoint } from '../src/agent-ours/mcp-endpoint.js';
import { TelegramDeliveries } from '../src/application/telegram-deliveries.js';
import { resolve } from 'node:path';
it('records only the get_messages result on a bridge activated after endpoint creation', async () => {
  const descriptor = join(home, 'desc.json');
  const params = { socket: join(home, 'm.sock'), capability: 'test', generation: 2 };
  const batch = {
    messages: [
      { wire_id: 'c'.repeat(64), message_kind: 'text', direction: 'in', from: { address: 'BOT' } },
    ],
    remaining: 0,
  };
  const accepted = vi.spyOn(TelegramDeliveries.prototype, 'accept').mockImplementation(() => {});
  let live = false;
  const endpoint = await startMcpEndpoint({
    ...params,
    runtime: { admit: async () => () => {} } as never,
    client: { getMessages: async () => batch } as never,
    identities: { list: async () => ['Assistant'] } as never,
    remoteDaemonFiles: true,
    personal: () => (live ? binding : undefined),
    teamInputs: () => teamInput,
    teamStart: async () => 'in_progress',
  });
  live = true;
  writeFileSync(descriptor, JSON.stringify(params));
  const client = new Client({ name: 'test', version: '1' });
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
    await client.listTools();
    expect(accepted).not.toHaveBeenCalled();
    const response = await client.callTool({ name: 'get_messages', arguments: {} });
    expect(response.isError).toBe(false);
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining(batch), binding.cid, active);
    expect(accepted).toHaveBeenCalledTimes(1);
  } finally {
    accepted.mockRestore();
    await client.close();
    await endpoint.close();
  }
}, 20000);

it('adopts an App brief change under the task lock and replays the saved revision', async () => {
  const { start, invoke } = tool();
  const [row] = await invoke({ action: 'create', requestId: 'a', drafts: [draft] });
  updateTaskBrief(row.taskId, 'Updated in App', draft.brief);
  const request = { action: 'continue', requestId: 'b', ...row, team: { kind: 'single' } };
  await expect(invoke({ ...request, requestId: 'stale', expectedBrief: 'Older' })).rejects.toThrow();
  expect(await invoke(request)).toMatchObject({ taskId: row.taskId, version: 2 });
  expect(await invoke(request)).toMatchObject({ taskId: row.taskId, version: 2 });
  expect(getTask(row.taskId).brief).toBe('Updated in App');
  expect(start).toHaveBeenCalledTimes(1);
  expect(listTasks()).toHaveLength(1);
});

import { WorkspaceDeviceStore } from '../src/web/workspace-devices.js';
import { digest } from '../src/assistant-chat/store.js';
it('continues a pre-upgrade App task after a question card with no eligible chat source', async () => {
  const devices = new WorkspaceDeviceStore();
  const scope = digest(['personal', devices.workspaceId, binding.scope, binding.cid]);
  devices.close();
  const id = 'ap1_' + '1'.repeat(32);
  const key = 'assistant-' + digest([scope, id, 0]);
  const task = createTask({ ...draft, origin: { type: 'web' }, start: false, assistant_intent: true, idempotency_key: key });
  const taskId = task.task_id;
  const dir = join(stateRoot(), 'assistant-chat', 'intents');
  mkdirSync(dir, { recursive: true });
  const slot = { ...draft, current: draft.brief, key, taskId, version: 1 };
  writeFileSync(join(dir, scope + '.json'), JSON.stringify({
    requests: { [id]: { confirmedBy: id, original: id, slots: [slot] } }, answers: {}, edits: {},
  }));
  active = ['status-answer-prompt'];
  const { invoke, start } = tool();
  const request = { action: 'continue', requestId: 'launch', taskId, version: 1, team: { kind: 'single' } };
  expect(await invoke(request)).toMatchObject({ taskId, status: 'in_progress' });
  expect(await invoke(request)).toMatchObject({ taskId, status: 'in_progress' });
  expect(start).toHaveBeenCalledOnce();
  expect(listTasks()).toHaveLength(1);
});

it('scopes operations to the workspace and bridge identity across generations', async () => {
  const create = { action: 'create', requestId: 'create-1', drafts: [draft] };
  const [row] = await tool().invoke(create);
  const descriptor = join(binding.runtime.dir, '.ours-bridge', 'descriptor.json');
  const former = { ...binding.runtime };
  binding.runtime.generation++;
  writeFileSync(descriptor, JSON.stringify(binding.runtime));
  expect(await tool().invoke(create)).toEqual([row]);
  await expect(new AssistantIntents(former).create(message(), [draft])).rejects.toThrow('forbidden');
  binding.runtime.cid = agentId('Other') + '@' + 'b'.repeat(64);
  writeFileSync(descriptor, JSON.stringify(binding.runtime));
  const other = tool();
  const [second] = await other.invoke(create);
  expect(second.taskId).not.toEqual(row.taskId);
  await expect(other.invoke({ action: 'start', requestId: 'launch', ...row, team: { kind: 'single' } })).rejects.toThrow('intent_conflict');
  expect(other.start).not.toHaveBeenCalled();
});

it('retains the first audit reference and resumes a lost create without duplicating work', async () => {
  const payload = { drafts: [draft] };
  const run = vi.fn(async (id: string) => {
    const rows = await intents.create(id, payload.drafts);
    if (run.mock.calls.length === 1) throw Error('reply lost');
    return rows;
  });
  await expect(intents.operation('create', 'research', payload, run, 'first')).rejects.toThrow('reply lost');
  const result = await intents.operation('create', 'research', payload, run, 'other');
  expect(await intents.operation('create', 'research', payload, run)).toEqual(result);
  expect(run).toHaveBeenCalledTimes(2);
  expect(listTasks()).toHaveLength(1);
  const receipts = join(stateRoot(), 'mission-operations', 'receipts');
  const receipt = JSON.parse(readFileSync(join(receipts, readdirSync(receipts)[0]), 'utf8'));
  expect(receipt.sourceDigest).toBe(digest('first'));
  expect(JSON.stringify(receipt)).not.toContain('first');
});
