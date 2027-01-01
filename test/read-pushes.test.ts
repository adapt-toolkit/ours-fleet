import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { publish } from '../src/assistant-chat/tools.js';
import { AssistantProducer } from '../src/notifications/assistant-producer.js';
import { ReadPushes } from '../src/notifications/read-pushes.js';
import { TaskNotificationProducer } from '../src/notifications/task-producer.js';
import { acknowledgeTaskProgress, contributionEventRead, createTask, updateTaskContribution } from '../src/rooms-tasks/task-state.js';

let home: string;
const config = { origin: 'https://example.invalid', token: 'a'.repeat(40) };
const signal = new AbortController().signal;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'read-push-')); vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1'); vi.stubEnv('OURS_FLEET_HOME', home); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); });
/** Records calls as [route, event IDs]. */
function service(status: () => number = () => 200) {
  const calls: [string, string[]][] = [];
  const post = vi.fn(async (url: unknown, init: any) => {
    const body = JSON.parse(init.body), path = String(url).split('/').at(-1)!;
    calls.push([path, body.eventIds ?? [body.eventId]]);
    return path === 'resolve' ? new Response('{}', { status: status() }) : Response.json({ id: 'ok' });
  });
  return { calls, post: post as unknown as typeof fetch };
}

it('cancels the push of a chat message once the owner has read it, and only that one', async () => {
  const cid = agentId('Assistant') + '@' + 'a'.repeat(64), dir = agentDir('Assistant');
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid, generation: 2, capability: 'test' }));
  const runtime = { role: 'Assistant', dir, cid, generation: 2, capability: 'test', task: false };
  activateChat(runtime);
  const b = verifiedChatBinding(runtime)!, chat = openChat(stateRoot()), { calls, post } = service();
  vi.stubGlobal('fetch', post);
  const [read, unread] = ['a', 'b'].map(key => publish(b, { request_key: key, text: 'Hi' }).message_id);
  const producer = new AssistantProducer(config, () => {});
  try {
    await vi.waitFor(() => expect(calls.filter(([path]) => path === 'send')).toHaveLength(2));
    chat.seen(b.scope, [read]);
    await vi.waitFor(() => expect(calls).toContainEqual(['resolve', ['assistant:' + read]]), { timeout: 4000 });
    expect(calls.flat(2)).toContain('assistant:' + unread);
    expect(calls.filter(([path]) => path === 'resolve')).toHaveLength(1);
  } finally { await producer.close(); chat.close(); }
}, 15_000);

it('cancels Progress and To review pushes after they are read', async () => {
  const task = createTask({ title: 'Work', brief: 'b' }), { calls, post } = service();
  const entry = { id: 'entry-1', at: new Date().toISOString(), author: { kind: 'agent', role: 'A' }, text: 'Done' };
  updateTaskContribution(task.task_id, record => { record.progress = [...(record.progress ?? []), entry as any]; return { value: null, changed: true }; });
  const event = `task:${task.task_id}:progress:entry-1`;
  const producer = new TaskNotificationProducer(config, () => {}, post);
  try {
    await vi.waitFor(() => expect(calls.flat(2)).toContain(event));
    expect(contributionEventRead(event)).toBe(false);
    acknowledgeTaskProgress(task.task_id, ['entry-1']);
    expect(contributionEventRead(event)).toBe(true);
    await vi.waitFor(() => expect(calls).toContainEqual(['resolve', [event]]), { timeout: 4000 });
  } finally { await producer.close(); }
  expect(contributionEventRead(`task:${task.task_id}:some-uuid`)).toBe(false);
  expect(contributionEventRead('task:0mmissing:progress:x')).toBe(false);
}, 15_000);

it('tries again after an outage, and gives up on a service that cannot cancel', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let status = 503;
  const { calls, post } = service(() => status), pushes = new ReadPushes(config, post);
  pushes.accepted('one');
  expect(await pushes.cancel(ids => ids, signal)).toBe(true);
  expect(await pushes.cancel(ids => ids, signal)).toBe(true);
  expect(calls).toHaveLength(1);
  vi.setSystemTime(Date.now() + 5000); status = 400;
  expect(await pushes.cancel(ids => ids, signal)).toBe(false);
  expect(await pushes.cancel(ids => ids, signal)).toBe(false);
  expect(calls).toHaveLength(2);
});
