import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acknowledgeTaskReview, beginTaskDeletionIntent, contributionUnread, createTask, getTask, tasksDir,
} from '../src/rooms-tasks/task-state.js';
import { appendTaskProgress, setTaskReviewMarkdown } from '../src/rooms-tasks/task-review.js';
import { listTaskContributions, readTaskContributions } from '../src/rooms-tasks/task-contributions.js';

const author = { kind: 'agent', role: 'dev-1', surface: 'mcp' } as const;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  mkdirSync('.test-artifacts', { recursive: true });
  process.env.OURS_FLEET_HOME = mkdtempSync(join('.test-artifacts', 'task-contributions-'));
});
afterEach(() => { if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous; });
const create = (title = 'Mission') => createTask({ title, origin: { type: 'cli' }, start: false });
// These fixtures assert chronological order. In the same millisecond
// production orders by ID, and generated UUIDs do not encode creation order.
let timestamp = Date.UTC(2026, 0, 1);
function nextEntry<T>(write: () => T): T {
  vi.useFakeTimers({ toFake: ['Date'], now: ++timestamp });
  try { return write(); } finally { vi.useRealTimers(); }
}
const progress = (id: string, text: string) =>
  nextEntry(() => appendTaskProgress(id, { text, author }).entry);
const review = (id: string, markdown: string) =>
  nextEntry(() => setTaskReviewMarkdown(id, { markdown, expectedMarkdown: getTask(id).review?.markdown ?? '', author }));
const file = (id: string) => join(tasksDir(), `${id}.json`);
const all = (unread = false) => {
  const items = [];
  let page = listTaskContributions({ limit: 2, unread });
  items.push(...page.items);
  while (page.next_cursor) { page = listTaskContributions({ limit: 2, unread, before: page.next_cursor }); items.push(...page.items); }
  return items;
};

it('lists the current To review revision of every task newest first, with canonical read state, and never Progress', () => {
  const a = create('Alpha'), b = create('Beta');
  review(a.task_id, 'first   request\nline');
  progress(b.task_id, 'milestone');
  review(b.task_id, '# Ready\n\nbody');
  acknowledgeTaskReview(a.task_id, 1);
  const items = all();
  expect(items.map(item => item.id)).toEqual([`r:${b.task_id}:1`, `r:${a.task_id}:1`]);
  expect(items[0]).toMatchObject({ kind: 'review', task_id: b.task_id, mission_key: getTask(b.task_id).key, task_title: 'Beta', excerpt: 'Ready', unread: true, revision: 1 });
  expect(items[1]).toMatchObject({ excerpt: 'first request', unread: false });
  // Progress keeps its own marker on the mission and adds nothing to the notification total.
  expect(contributionUnread(getTask(b.task_id))).toEqual({ progress: 1, review: true });
  expect(listTaskContributions().unread_total).toBe(1);
  // The unread filter covers every page and task; a read row leaves it.
  expect(all(true).map(item => item.id)).toEqual([`r:${b.task_id}:1`]);
  // A new revision is a new item at the top; the older revision is gone.
  review(a.task_id, 'Second package');
  expect(all().map(item => item.id)).toEqual([`r:${a.task_id}:2`, `r:${b.task_id}:1`]);
});

it('a cursor is a position: it survives its own item being read or filtered out', () => {
  const tasks = ['one', 'two', 'three', 'four'].map(title => { const task = create(title); review(task.task_id, title); return task; });
  const first = listTaskContributions({ limit: 2, unread: true });
  expect(first.items.map(item => item.excerpt)).toEqual(['four', 'three']);
  acknowledgeTaskReview(tasks[2].task_id, 1); acknowledgeTaskReview(tasks[3].task_id, 1);
  const next = listTaskContributions({ limit: 2, unread: true, before: first.next_cursor! });
  expect(next.items.map(item => item.excerpt)).toEqual(['two', 'one']);
  expect(() => listTaskContributions({ before: 'not-a-cursor' })).toThrow('invalid cursor');
  expect(() => listTaskContributions({ limit: 101 })).toThrow();
});

it('the bulk read acknowledges exactly the captured cutoff: later review revisions and Progress stay unread', () => {
  const a = create('Alpha'), b = create('Beta'), quiet = create('Quiet');
  review(a.task_id, 'v1'); review(b.task_id, 'v1');
  progress(a.task_id, 'entry'); progress(quiet.task_id, 'entry');
  const { cutoff } = listTaskContributions({ limit: 1 });
  expect(cutoff.sort((x, y) => x.task_id.localeCompare(y.task_id)))
    .toEqual([{ task_id: a.task_id, review: 1 }, { task_id: b.task_id, review: 1 }].sort((x, y) => x.task_id.localeCompare(y.task_id)));
  // A review edit after the capture, before its row was ever paged to.
  review(b.task_id, 'v2');
  expect(readTaskContributions(cutoff)).toEqual(expect.arrayContaining([
    { task_id: a.task_id, status: 'read', read: 1 },
    // The captured revision 1 is acknowledged, but revision 2 is current and stays unread: nothing counted.
    { task_id: b.task_id, status: 'read', read: 0 },
  ]));
  expect(getTask(b.task_id).contribution_reads?.review_revision).toBe(1);
  expect(contributionUnread(getTask(a.task_id))).toEqual({ progress: 1, review: false });
  expect(all(true).map(item => item.id)).toEqual([`r:${b.task_id}:2`]);
  // Repeating the same cutoff changes nothing more.
  expect(readTaskContributions(cutoff).every(result => result.status === 'read' && result.read === 0)).toBe(true);
});

it('a cutoff that names a revision its task never had reads nothing for that task only', () => {
  const a = create('Alpha'), b = create('Beta');
  review(a.task_id, 'v1'); review(b.task_id, 'v1');
  expect(readTaskContributions([{ task_id: a.task_id, review: 1 }, { task_id: b.task_id, review: 2 }]))
    .toEqual([{ task_id: a.task_id, status: 'read', read: 1 }, { task_id: b.task_id, status: 'changed' }]);
  expect(contributionUnread(getTask(b.task_id)).review).toBe(true);
  // An older acknowledgement never clears a newer revision, through either route.
  review(b.task_id, 'v2');
  expect(readTaskContributions([{ task_id: b.task_id, review: 1 }])).toEqual([{ task_id: b.task_id, status: 'read', read: 0 }]);
  expect(contributionUnread(getTask(b.task_id)).review).toBe(true);
  expect(acknowledgeTaskReview(b.task_id, 2).review).toBe(false);
});

it('a task pending deletion or deleted lists nothing, counts nothing and is reported, without blocking other tasks', () => {
  const doomed = create('Doomed'), gone = create('Gone'), kept = create('Kept');
  for (const task of [doomed, gone, kept]) review(task.task_id, 'package');
  const { cutoff } = listTaskContributions();
  expect(listTaskContributions().unread_total).toBe(3);
  beginTaskDeletionIntent(doomed.task_id, { kind: 'local_control', surface: 'cli' });
  rmSync(file(gone.task_id));
  const page = listTaskContributions();
  expect(page.items.map(item => item.task_title)).toEqual(['Kept']);
  expect(page.unread_total).toBe(1);
  expect(readTaskContributions(cutoff)).toEqual(expect.arrayContaining([
    { task_id: doomed.task_id, status: 'deleting' }, { task_id: gone.task_id, status: 'gone' },
    { task_id: kept.task_id, status: 'read', read: 1 },
  ]));
});

it('completed and pre-upgrade tasks are listed with their saved state; the retained projection follows every record change', () => {
  const task = create();
  review(task.task_id, 'before upgrade');
  // An earlier release stored no read state: everything it had counts as read.
  const record = JSON.parse(readFileSync(file(task.task_id), 'utf8')); delete record.contribution_reads; record.state = 'done';
  writeFileSync(file(task.task_id), JSON.stringify(record));
  expect(all()).toEqual([expect.objectContaining({ revision: 1, unread: false, task_state: 'done' })]);
  expect(listTaskContributions().unread_total).toBe(0);
  // Same size, rewritten in place: still observed.
  const same = JSON.parse(readFileSync(file(task.task_id), 'utf8')); same.title = 'Renamed!'.slice(0, record.title.length).padEnd(record.title.length, 'x');
  writeFileSync(file(task.task_id), JSON.stringify(same));
  expect(all()[0].task_title).toBe(same.title);
  // The first later change snapshots the older package read; only the new revision is unread.
  review(task.task_id, 'after upgrade');
  expect(all(true).map(item => item.revision)).toEqual([2]);
  // A corrupt record is counted as unavailable, never as read or empty.
  writeFileSync(file(task.task_id), '{');
  expect(listTaskContributions()).toMatchObject({ items: [], unavailable: 1 });
});

it('serves the list and the bulk read only to an authenticated session, with the cutoff on the first page', async () => {
  const { buildWebServer } = await import('../src/web/server.js');
  const { WebAuth } = await import('../src/web/auth.js');
  const { TrustedDeviceStore } = await import('../src/web/device-store.js');
  const { TaskRoomApplicationService } = await import('../src/application/task-room-service.js');
  const tasks = ['one', 'two', 'three'].map(title => { const task = create(title); review(task.task_id, title); return task; });
  const boundary = { origin: 'http://127.0.0.1:49273', host: '127.0.0.1:49273' };
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(process.env.OURS_FLEET_HOME!, 'auth')));
  const server = await buildWebServer({ taskRooms: new TaskRoomApplicationService(undefined) } as any, boundary, { auth });
  try {
    const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
    const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
    const headers = { host: boundary.host, origin: boundary.origin, cookie, 'x-csrf-token': exchange.json().csrfToken };
    const anonymous = { host: boundary.host, origin: boundary.origin };
    const get = (url: string, h: Record<string, string> = headers) => server.app.inject({ method: 'GET', url, headers: h });
    const read = (payload: unknown, h: Record<string, string> = headers) => server.app.inject({ method: 'POST', url: '/api/v1/contributions/read', headers: h, payload: payload as any });

    expect((await get('/api/v1/contributions', anonymous)).statusCode).toBe(401);
    const first = (await get('/api/v1/contributions?limit=2&unread=true')).json();
    expect(first).toMatchObject({ unread_total: 3, unavailable: 0, cutoff: expect.arrayContaining(tasks.map(task => ({ task_id: task.task_id, review: 1 }))) });
    expect(first.items.map((item: any) => item.excerpt)).toEqual(['three', 'two']);
    const second = (await get(`/api/v1/contributions?limit=2&unread=true&before=${first.next_cursor}`)).json();
    expect(second).not.toHaveProperty('cutoff');
    expect(second.items.map((item: any) => item.excerpt)).toEqual(['one']);
    for (const bad of ['limit=0', 'limit=101', 'limit=x', 'unread=yes', 'before=%7B'])
      expect((await get(`/api/v1/contributions?${bad}`)).statusCode).toBe(400);

    expect((await read({ cutoff: first.cutoff }, { host: boundary.host, origin: boundary.origin, cookie })).statusCode).toBe(403);
    for (const bad of [{}, { cutoff: 'x' }, { cutoff: [{ ...first.cutoff[0], extra: 1 }] }, { cutoff: [first.cutoff[0], first.cutoff[0]] },
      { cutoff: Array.from({ length: 201 }, (_, i) => ({ task_id: `0aaaaaaaa${String(i).padStart(8, '0')}`, review: 0 })) }])
      expect((await read(bad)).statusCode).toBe(400);
    const last = first.cutoff.at(-1).task_id;
    review(last, 'late');
    const done = await read({ cutoff: first.cutoff });
    expect(done.json()).toEqual({ results: first.cutoff.map((item: any) => ({ task_id: item.task_id, status: 'read', read: item.task_id === last ? 0 : 1 })) });
    expect((await get('/api/v1/contributions?unread=true')).json()).toMatchObject({ unread_total: 1, items: [{ excerpt: 'late' }] });
    expect((await read({ cutoff: [{ task_id: 'nope', review: 0 }] })).statusCode).toBe(400);
    const absent = '0aaaaaaaa00000000';
    expect((await read({ cutoff: [{ task_id: absent, review: 0 }] })).json().results).toEqual([{ task_id: absent, status: 'gone' }]);
  } finally { await server.app.close(); }
}, 30_000);

it('one unreadable task fails alone in a bulk read, and an unreadable task directory is an error, never an empty list', () => {
  const a = create('Alpha'), b = create('Beta'), c = create('Gamma');
  for (const task of [a, b, c]) review(task.task_id, 'package');
  const { cutoff } = listTaskContributions();
  writeFileSync(file(b.task_id), '{');
  const order = [a.task_id, b.task_id, c.task_id];
  expect(readTaskContributions(order.map(id => cutoff.find(item => item.task_id === id)!))).toEqual([
    { task_id: a.task_id, status: 'read', read: 1 }, { task_id: b.task_id, status: 'failed' }, { task_id: c.task_id, status: 'read', read: 1 },
  ]);
  const dir = tasksDir();
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, 'not a directory');
  expect(() => listTaskContributions()).toThrow();
  rmSync(dir);
  expect(listTaskContributions()).toMatchObject({ items: [], unread_total: 0, unavailable: 0 });
});
