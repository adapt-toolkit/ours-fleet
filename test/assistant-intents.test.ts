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
it('accepts only current owner messages in this chat and generation', async () => {
  const ids = [
    message('assistant'),
    message('owner', 'other'),
    message('owner', binding.scope, 'failed'),
    message('owner', binding.scope, 'saved'),
  ];
  const id = message();
  expect(intents.sources()).toEqual([id]);
  for (const bad of [...ids, 'telegram:42', '../private'])
    await expect(intents.create(bad, [draft])).rejects.toThrow();
  active = [];
  await expect(intents.create(id, [draft])).rejects.toThrow();
  active = ['p5'];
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
it('reserves an original request without a task, binds the clarification, edits with CAS and refuses after start', async () => {
  const id = message();
  intents.reserve(id);
  expect(listTasks()).toHaveLength(0);
  active.push('spacer');
  const clarification = message();
  active = active.slice(-1);
  const [row] = await intents.create(clarification, [draft], id);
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
  choice: () => ({ brain: 'mine', version: 'v1', accountRef: 'secret-account' }),
};
it('fails closed until the sealed plan is saved for the correct chat intent and task version', async () => {
  const id = message();
  const [{ taskId }] = await intents.create(id, [draft]);
  const plan = { kind: 'single' };
  const attach = (source = id, expected = 1) =>
    intents.plan(source, taskId, expected, plan, teamInput);
  expect(() => startTask(taskId)).toThrow();
  expect(() => attach(message())).toThrow();
  expect(() => attach(id, 2)).toThrow('intent_stale_version');
  expect(() => updateTaskLayout(taskId, null, { name: 'fake', definition_hash: 'fake' })).toThrow();
  const result = attach();
  expect(attach()).toEqual(result);
  expect(JSON.stringify(result)).not.toContain('secret-account');
  const saved = getTask(taskId);
  expect(saved.layout?.run_id).toBe('task-' + taskId);
  expect(saved.assistant_team?.seats.map((x) => x.key)).toEqual(['developer']);
  expect(saved.layout?.name).toBe('assistant-single');
  expect(() => updateTaskLayout(taskId, saved.layout!.name, null)).toThrow();
  expect(() => intents.plan(id, taskId, 1, { kind: 'pair' }, teamInput)).toThrow();
  expect(startTask(taskId).state).toBe('provisioning');
});
it('refuses to seal an obsolete brief after a concurrent owner edit', async () => {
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
    const dir = join(stateRoot(), 'assistant-chat', 'intents');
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
function tool(resolve?: (wireId: string, cid: string) => Promise<TelegramDelivery | undefined>) {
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
    resolve ? { resolve } : undefined,
  );
  const invoke = async (request: unknown, telegramWireId?: string) => {
    const result = await call({ request, telegramWireId });
    if (result.isError) throw Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  return { start, invoke, released, description };
}
it('exposes owner sources, reservation, creation and launch only while the prompt remains active', async () => {
  const { invoke, released, start } = tool();
  const id = message();
  expect(await invoke({ action: 'sources' })).toEqual([id]);
  await invoke({ action: 'reserve', id });
  const answer = message();
  const [{ taskId, version }] = await invoke({
    action: 'create',
    id: answer,
    original: id,
    drafts: [draft],
  });
  expect(getTask(taskId).state).toBe('backlog');
  const request = { action: 'start', id: answer, taskId, version, team: { kind: 'single' } };
  await expect(invoke({ ...request, model: 'other' })).rejects.toThrow();
  await expect(invoke({ ...request, id: message() })).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
  expect(await invoke(request)).toMatchObject({
    taskId,
    status: 'in_progress',
    seats: ['developer'],
  });
  active = [];
  await expect(invoke(request)).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(1);
  expect(released).toHaveBeenCalledTimes(7);
});
it('supports a second owner turn to resume an unchanged task after choosing a Brain, but not a second creation', async () => {
  const [{ taskId, version }] = await intents.create(message(), [draft]);
  const id = message();
  active = active.slice(-1);
  const { invoke, start } = tool();
  await invoke({ action: 'continue', id, taskId, version, team: { kind: 'single' } });
  expect(start).toHaveBeenCalledTimes(1);
  await expect(intents.create(id, [draft])).rejects.toThrow();
  expect(listTasks()).toHaveLength(1);
});
it('records a post-start clarification once and leaves the sealed team and task brief intact', async () => {
  const id = message();
  const [{ taskId }] = await intents.create(id, [draft]);
  intents.plan(id, taskId, 1, { kind: 'single' }, teamInput);
  const started = startTask(taskId);
  const note = message();
  const { invoke, start } = tool();
  const request = { action: 'clarify', id: note, taskId, text: 'Include mobile.' };
  await invoke(request);
  await invoke(request);
  await expect(invoke({ ...request, text: 'Changed.' })).rejects.toThrow();
  await expect(intents.create(note, [draft])).rejects.toThrow();
  const task = getTask(taskId);
  expect(task.progress?.map((p) => p.text)).toEqual(['Include mobile.']);
  expect(task.brief).toBe(draft.brief);
  expect(task.assistant_team).toEqual(started.assistant_team);
  expect(start).not.toHaveBeenCalled();
});
import type { TelegramDelivery } from '../src/application/telegram-deliveries.js';
function telegram(updateId: number, edited = false, override: Partial<TelegramDelivery> = {}) {
  const sourceId = 'tg1_' + '0'.repeat(64);
  const receipt = {
    sourceId,
    id: edited ? 'tg1_' + String(updateId).padStart(64, '0') : sourceId,
    updateId,
    edited,
    current: () => true,
    routeVersion: 'a'.repeat(64),
    ...override,
  };
  return { receipt, id: receipt.id, client: new AssistantIntents(binding, undefined, receipt) };
}
it('pins the Telegram original to one task, rejects out of order updates and a different route', async () => {
  const first = telegram(10);
  const [{ taskId }] = await first.client.create(first.id, [draft]);
  expect((await first.client.create(first.id, [draft]))[0].taskId).toBe(taskId);
  const newest = telegram(12, true);
  await expect(newest.client.create(newest.id, [draft])).rejects.toThrow();
  expect(newest.client.edit(newest.id, taskId, 1, 'revised')).toEqual({ taskId, version: 2 });
  expect(newest.client.edit(newest.id, taskId, 1, 'revised').version).toBe(2);
  const stale = telegram(11, true);
  expect(() => stale.client.edit(stale.id, taskId, 2, 'stale')).toThrow();
  const other = telegram(13, true, { routeVersion: 'b'.repeat(64) });
  expect(() => other.client.edit(other.id, taskId, 2, 'rerouted')).toThrow();
  expect(getTask(taskId).brief).toBe('revised');
  expect(listTasks()).toHaveLength(1);
  await expect(intents.create(first.id, [draft])).rejects.toThrow();
});
it('does not trust a stale turn or let an edit address a different Telegram original', async () => {
  const first = telegram(10);
  const [{ taskId }] = await first.client.create(first.id, [draft]);
  for (const bad of [{ current: () => false }, { sourceId: 'tg1_' + 'b'.repeat(64) }]) {
    const next = telegram(11, true, bad);
    expect(() => next.client.edit(next.id, taskId, 1, 'other')).toThrow();
  }
  expect(getTask(taskId).brief).toBe(draft.brief);
});

it('accepts only authenticated Telegram deliveries for the bound Assistant and refuses launches without a live turn', async () => {
  const wire = 'a'.repeat(64),
    { receipt, id } = telegram(10);
  const { invoke, start } = tool(async (w, cid) =>
    w === wire && cid === binding.cid ? receipt : undefined,
  );
  const personal = message();
  await expect(invoke({ action: 'sources' }, 'b'.repeat(64))).rejects.toThrow('forbidden');
  expect(await invoke({ action: 'sources' }, wire)).toEqual({ id, sourceId: id, edited: false });
  await expect(invoke({ action: 'reserve', id: personal }, wire)).rejects.toThrow('forbidden');
  await expect(invoke({ action: 'reserve', id })).rejects.toThrow('forbidden');
  const [row] = await invoke({ action: 'create', id, drafts: [draft] }, wire);
  for (const action of ['start', 'continue']) {
    await expect(invoke({ action, id, ...row, team: { kind: 'single' } }, wire)).rejects.toThrow(
      'team_launch_telegram_turn',
    );
  }
  expect(getTask(row.taskId).assistant_team).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
});

it.each(['account', 'brain'])(
  'requires a new owner reply to rebind an unused %s grant',
  async (change) => {
    const id = message();
    const [{ taskId }] = await intents.create(id, [draft]);
    const plan = { kind: 'single' };
    const current = teamInput.choice('development');
    const next = {
      ...teamInput,
      choice: () => ({
        ...current,
        ...(change === 'account' ? { accountRef: 'changed' } : { version: 'v2' }),
      }),
    };
    intents.plan(id, taskId, 1, plan, teamInput);
    const old = getTask(taskId).assistant_team!.seal;
    expect(() => intents.plan(id, taskId, 1, plan, next)).toThrow('intent_grant_changed');
    const followup = message();
    await intents.continuePlan(followup, taskId, 1, plan, next);
    await intents.continuePlan(followup, taskId, 1, plan, next);
    expect(getTask(taskId).assistant_team!.seal).not.toBe(old);
    await expect(intents.continuePlan(followup, taskId, 1, plan, teamInput)).rejects.toThrow(
      'intent_grant_changed',
    );
    expect(listTasks()).toHaveLength(1);
  },
);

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

it('allows a Telegram launch only within the turn that received the delivery', async () => {
  const wire = 'c'.repeat(64),
    nextWire = 'd'.repeat(64);
  const first = message(),
    turn = active;
  const { receipt, id } = telegram(10);
  const second = telegram(11, false, {
    id: 'tg1_' + '1'.repeat(64),
    sourceId: 'tg1_' + '1'.repeat(64),
  });
  const { start, invoke } = tool(async (w) =>
    w === wire
      ? { ...receipt, inTurn: (ids) => ids === turn }
      : w === nextWire
        ? { ...second.receipt, inTurn: (ids) => ids === active }
        : undefined,
  );
  const [row] = await invoke({ action: 'create', id, drafts: [draft] }, wire);
  const request = { action: 'start', id, ...row, team: { kind: 'single' } };
  active = [first];
  await expect(invoke(request, wire)).rejects.toThrow('team_launch_telegram_turn');
  expect(getTask(row.taskId).assistant_team).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
  active = turn;
  await invoke(request, wire);
  expect(getTask(row.taskId).assistant_telegram_route).toBe(receipt.routeVersion);
  active = [first];
  await expect(invoke({ ...request, action: 'continue' }, wire)).rejects.toThrow(
    'team_launch_telegram_turn',
  );
  await invoke({ ...request, action: 'continue', id: second.id }, nextWire);
  expect(start).toHaveBeenCalledTimes(2);
});

it('accepts a manual backlog edit only on a fresh reply against the exact current brief', async () => {
  const id = message();
  const [{ taskId, version }] = await intents.create(id, [draft]);
  intents.plan(id, taskId, version, { kind: 'single' }, teamInput);
  updateTaskBrief(taskId, 'Manual', draft.brief);
  expect(getTask(taskId).assistant_team).toBeUndefined();
  expect(() => startTask(taskId)).toThrow();
  const { invoke, start } = tool();
  const request = {
    action: 'continue',
    id: message(),
    taskId,
    version,
    team: { kind: 'single' },
    expectedBrief: 'Manual',
  };
  await expect(invoke({ ...request, id })).rejects.toThrow();
  await expect(invoke({ ...request, expectedBrief: 'Older' })).rejects.toThrow(
    'intent_manual_change',
  );
  expect(start).not.toHaveBeenCalled();
  expect(await invoke(request)).toMatchObject({ taskId, version: 2 });
  expect(await invoke(request)).toMatchObject({ taskId, version: 2 });
  expect(getTask(taskId).brief).toBe('Manual');
  expect(listTasks()).toHaveLength(1);
  updateTaskBrief(taskId, 'Manual again', 'Manual');
  await expect(invoke({ ...request, expectedBrief: 'Manual again' })).rejects.toThrow();
  expect(getTask(taskId).assistant_team).toBeUndefined();
  expect(getTask(taskId).brief).toBe('Manual again');
});

it('routes an existing mission seat to the owner tool without accepting a coordinator-only team', async () => {
  const { invoke, description, start } = tool();
  const id = message();
  const [{ taskId, version }] = await invoke({ action: 'create', id, drafts: [draft] });
  const team = {kind: 'custom', seats: [
    {key:'lead',purpose:'coordination',work:'Coordinate this room',after:[]},
  ]};
  const route = /fleet_owner.*member\.preview.*member\.add.*session\.attach/;
  await expect(invoke({action:'start', id, taskId, version, team})).rejects.toThrow(
    new RegExp('team_plan_review.*' + route.source),
  );
  expect(description).toMatch(route);
  expect(start).not.toHaveBeenCalled();
});
