import { agentId } from '../fixtures/agent-id.mjs';
import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { buildWebServer } from '../../src/web/server.js';
import { RoleRepository } from '../../src/application/role-repository.js';
import { FleetQueryService } from '../../src/application/fleet-query-service.js';
import { createTask, listTasks } from '../../src/rooms-tasks/task-state.js';
import { appendTaskProgress, setTaskReviewMarkdown } from '../../src/rooms-tasks/task-review.js';
import { publishStatus, recordAnswer, setAnswerDelivery } from '../../src/statuses/status-store.js';
import { writeV2Fixture } from '../v2-fixture.js';

const clean: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); });
const DEV = agentId('dev') + '@' + 'd'.repeat(64);

/** A real web server with one resource-events connection. */
async function live() {
  mkdirSync('.test-artifacts', { recursive: true });
  const root = resolve(mkdtempSync('.test-artifacts/status-live-'));
  const previous = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = root;
  clean.push(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  const config = join(root, 'fleet.yaml'); writeV2Fixture(config, 'roles:\n  Healthy: { session: acp }\n');
  const repository = new RoleRepository({ configPath: config, temporaryRoot: join(root, '.ours-fleet', 'tmp'), probeBackend: async () => ({}) });
  const query = new FleetQueryService({ repository, supervisor: { id: 'none', liveness: async () => ({ state: 'unknown', detail: 'fixture' }) } as any, control: async () => ({ ok: false, error: 'offline' }) as any });
  const task = createTask({ title: 'Mission', origin: { type: 'cli' }, start: false });
  const browser = { id: 'browser', absoluteExpiresAt: Date.now() + 60000 };
  const auth = { shutdown() {}, validateBoundary() {}, authenticate() { return browser; }, sessionValid() { return true; }, bindTransport() { return () => {}; } };
  const web = await buildWebServer({ query, repository, taskRooms: { listTasks, withLayoutRooms: (t: unknown) => t, listTaskLists: () => [] }, resourceScope: { paths: [root], roots: [] } } as any,
    { origin: 'http://127.0.0.1', host: '127.0.0.1' }, { auth: auth as any });
  const address = await web.app.listen({ host: '127.0.0.1', port: 0 });
  const abort = new AbortController();
  const reader = (await fetch(address + '/api/v1/resource-events', { signal: abort.signal })).body!.getReader();
  clean.push(async () => { abort.abort(); await reader.cancel().catch(() => {}); await web.close(); });
  let text = ''; const decoder = new TextDecoder();
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 8000;
    while (!predicate()) {
      const next = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(Error('no matching frame')), Math.max(1, deadline - Date.now())))]);
      if (next.done) throw Error('unexpected stream close'); text += decoder.decode(next.value, { stream: true });
    }
  };
  const frames = () => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  const feeds = () => frames().filter(frame => frame.viewId === 'feed' && ['snapshot', 'upsert'].includes(frame.kind)).map(frame => frame.payload);
  await until(() => text.includes('resource-connection'));
  const connection = frames()[0];
  const register = (descriptor: Record<string, unknown>) => fetch(address + '/api/v1/resource-subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ connectionId: connection.connectionId, viewId: descriptor.viewId, subscriptionEpoch: 1, descriptor }) });
  return { task, until, feeds, register };
}

it('a statuses view follows its scope live: publications, answers and To review re-project it; Progress never enters it', async () => {
  const { task, until, feeds, register } = await live();
  for (const bad of [{ scope: 'agent' }, { scope: 'mission' }, { scope: 'global', entityId: task.task_id }, { scope: 'team', entityId: 'x' }])
    expect((await register({ viewId: 'bad', resource: 'statuses', ...bad })).status, JSON.stringify(bad)).toBeGreaterThanOrEqual(400);
  expect((await register({ viewId: 'bad', resource: 'tasks', scope: 'global' })).status).toBeGreaterThanOrEqual(400);

  expect((await register({ viewId: 'feed', resource: 'statuses', scope: 'mission', entityId: task.task_id })).status).toBe(200);
  await until(() => feeds().length >= 1);
  expect(feeds()[0]).toMatchObject({ items: [], total: 0, caught_up: true });

  const q = publishStatus({ identityCid: DEV, role: 'dev-1', taskId: task.task_id }, { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }).status;
  publishStatus({ identityCid: DEV, role: 'dev-1' }, { kind: 'update', title: 'Elsewhere', body: '' });
  await until(() => feeds().some(feed => feed.items.some((item: any) => item.status_id === q.status_id)));
  recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes' });
  await until(() => feeds().some(feed => feed.items.find((item: any) => item.status_id === q.status_id)?.answer_delivery?.state === 'pending'));
  appendTaskProgress(task.task_id, { text: 'Milestone', author: { kind: 'agent', role: 'dev-1', identity_cid: DEV, surface: 'mcp' } });
  setTaskReviewMarkdown(task.task_id, { markdown: 'Ready', expectedMarkdown: '', author: { kind: 'agent', role: 'dev-1', identity_cid: DEV, surface: 'mcp' } });
  await until(() => feeds().some(feed => feed.items.some((item: any) => item.kind === 'review')));
  expect(feeds().some(feed => feed.items.some((item: any) => item.kind === 'progress'))).toBe(false);
  // The mission scope never shows the author's statuses outside the mission.
  expect(feeds().every(feed => feed.items.every((item: any) => item.title !== 'Elsewhere'))).toBe(true);
}, 30_000);

it('answer delivery outcomes reach every live view, also for a question beyond the first page', async () => {
  const { task, until, feeds, register } = await live();
  const author = { identityCid: DEV, role: 'dev-1', taskId: task.task_id };
  for (let i = 0; i < 100; i++) publishStatus(author, { kind: 'update', title: `Update ${i}`, body: '' });
  const q = publishStatus(author, { kind: 'question', title: 'Deploy?', body: '', interaction: { mode: 'text' } }).status;
  // Answered in the session: the feed shows it without a reload, delivery pending.
  const { status } = recordAnswer(q.status_id, { expectedRevision: 1, submissionId: 'sub-0001', text: 'yes', surface: 'session' });
  const commandId = status.answer!.delivery.command_id;
  expect((await register({ viewId: 'feed', resource: 'statuses', scope: 'mission', entityId: task.task_id })).status).toBe(200);
  await until(() => feeds().length >= 1);
  const first = feeds().at(-1);
  expect(first).toMatchObject({ total: 101, next_after: expect.any(String) });
  expect(first.items.map((item: any) => item.status_id)).not.toContain(q.status_id);
  const versions = [first.scope_version];
  const changed = async () => {
    await until(() => feeds().at(-1).scope_version !== versions.at(-1));
    versions.push(feeds().at(-1).scope_version);
  };
  // Not delivered (agent offline), then delivered after Try again: each outcome is a new live payload.
  setAnswerDelivery(q.status_id, 'sub-0001', { state: 'not_delivered', command_id: commandId, at: new Date().toISOString(), reason: 'agent not running' });
  await changed();
  setAnswerDelivery(q.status_id, 'sub-0001', { state: 'delivered', command_id: commandId, at: new Date().toISOString(), prompt_id: 'p1' });
  await changed();
  expect(new Set(versions).size).toBe(3);
  // The client reloading the page that holds it sees the same canonical delivery state.
  const { listFeed } = await import('../../src/statuses/status-feed.js');
  const page = listFeed({ kind: 'mission', taskId: task.task_id }, { after: first.next_after });
  expect(page.items.find(item => item.status_id === q.status_id)).toMatchObject({ answered: true, answer_delivery: { state: 'delivered' } });
}, 30_000);
