import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { buildWebServer } from '../../src/web/server.js';
import { RoleRepository } from '../../src/application/role-repository.js';
import { FleetQueryService } from '../../src/application/fleet-query-service.js';
import { createTask, listTasks } from '../../src/rooms-tasks/task-state.js';
import { appendTaskProgress } from '../../src/rooms-tasks/task-review.js';
import { publishStatus, recordAnswer } from '../../src/statuses/status-store.js';
import { writeV2Fixture } from '../v2-fixture.js';

const clean: Array<() => void> = [];
afterEach(() => { for (const fn of clean.splice(0).reverse()) fn(); });
const DEV = 'D'.repeat(64);

it('a statuses view follows its scope live: publications, answers and mission Progress re-project it', async () => {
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
  let text = '';
  const abort = new AbortController(); let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(address + '/api/v1/resource-events', { signal: abort.signal }); reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const until = async (predicate: (text: string) => boolean) => {
      const deadline = Date.now() + 8000;
      while (!predicate(text)) {
        const next = await Promise.race([reader!.read(), new Promise<never>((_, reject) => setTimeout(() => reject(Error('no matching frame')), Math.max(1, deadline - Date.now())))]);
        if (next.done) throw Error('unexpected stream close'); text += decoder.decode(next.value, { stream: true });
      }
    };
    const frames = () => text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    const feeds = () => frames().filter(frame => frame.viewId === 'feed' && ['snapshot', 'upsert'].includes(frame.kind)).map(frame => frame.payload);
    await until(t => t.includes('resource-connection'));
    const connection = frames()[0];
    const register = (descriptor: Record<string, unknown>) => fetch(address + '/api/v1/resource-subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: connection.connectionId, viewId: descriptor.viewId, subscriptionEpoch: 1, descriptor }) });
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
    await until(() => feeds().some(feed => feed.items.find((item: any) => item.status_id === q.status_id)?.answered === true));
    appendTaskProgress(task.task_id, { text: 'Milestone', author: { kind: 'agent', role: 'dev-1', identity_cid: DEV, surface: 'mcp' } });
    await until(() => feeds().some(feed => feed.items.some((item: any) => item.kind === 'progress')));
    // The mission scope never shows the author's statuses outside the mission.
    expect(feeds().every(feed => feed.items.every((item: any) => item.title !== 'Elsewhere'))).toBe(true);
  } finally { abort.abort(); await reader?.cancel().catch(() => {}); await web.close(); }
}, 30_000);
