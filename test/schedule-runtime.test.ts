import { readFileSync, writeFileSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ReminderManager, type ReminderAdmitter } from '../src/reminders/manager.js';
import { ReminderStore, type ReminderOwner } from '../src/reminders/store.js';
import { turnResult } from '../src/session/types.js';

const owner: ReminderOwner = {
  role: 'Dev',
  lifetime: 'temporary',
  instance: 'i',
  cid: 'F'.repeat(64),
  action: 'a',
};
const dirs: string[] = [];
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});
const interval = { kind: 'interval', interval_ms: 60000 } as const;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'grid-'));
  dirs.push(dir);
  let clock = Date.parse('2027-01-01T00:00Z');
  const now = () => clock;
  const open = () => new ReminderStore(dir, owner, now);
  const store = open();
  const wakes: string[] = [];
  const hooks: { busy?: boolean; onRelease?: () => void } = {};
  const admit: ReminderAdmitter = {
    async tryReminder(text, origin, beforeQueue, guard) {
      if (hooks.busy) return { state: 'busy' };
      expect(beforeQueue()).toBe(true);
      hooks.onRelease?.();
      if (!guard()) return { state: 'unavailable', error: 'refused', admitted: false };
      wakes.push(text);
      return {
        state: 'admitted',
        queued: {
          promptId: 'id' + wakes.length,
          queuedBehind: 0,
          completion: Promise.resolve(turnResult(true, 'completed')),
        },
      };
    },
  };
  const start = (s: ReminderStore) => {
    const mgr = new ReminderManager('Dev', s, admit, {
      now,
      setTimer: () => 0,
      clearTimer: () => {},
      log: () => {},
    });
    mgr.start();
    return mgr;
  };
  const run = start(store);
  return { store, wakes, open, start, run, hooks, tick: (delta: number) => (clock += delta) };
}
it('coalesces delayed schedules into one wake, retains full inspect instructions and advances on the grid', async () => {
  const { store, run, wakes, tick, hooks } = setup();
  const note = 'я'.repeat(8192);
  const input = { title: 'Observe', note, rule: interval };
  const created = store.create('a', input);
  expect(store.create('a', input).created).toBe(false);
  expect(() => store.create('bad', { ...input, note: note + 'a' })).toThrow();
  expect(() =>
    store.create('a', { ...input, rule: { ...interval, interval_ms: 60001 } }),
  ).toThrow();
  store.create('b', { title: 'Second', local_time: '2027-01-01T00:01', time_zone: 'UTC' });
  hooks.busy = true;
  tick(60000);
  await run.poll();
  expect(wakes).toHaveLength(0);
  hooks.busy = false;
  tick(2 * 3600000 + 100);
  await run.poll();
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).not.toContain(note);
  for (const r of store.list().reminders) {
    expect(wakes[0]).toContain(r.event!.id);
    if (r.id !== created.reminder.id) continue;
    const item = store.inspect(r.event!.id);
    expect(item.eligible).toBe(true);
    expect(item.reminder!.note).toBe(note);
    expect(item.event).toMatchObject({ count: 121, deferred_reason: 'busy' });
    expect(store.ack(r.event!.id, 1).duplicate).toBe(false);
    expect(store.ack(r.event!.id, 1).duplicate).toBe(true);
  }
  expect(store.list().reminders.find((r) => r.id === created.reminder.id)).toMatchObject({
    state: 'active',
    due_at: '2027-01-01T02:02:00.000Z',
  });
  tick(-3600000);
  await run.poll();
  expect(wakes).toHaveLength(1);
  tick(3660000);
  await run.poll();
  expect(wakes).toHaveLength(2);
});
it('refuses the whole unreleased batch if any revision was cancelled and rebuilds it', async () => {
  const { store, run, hooks, tick, wakes } = setup();
  const a = store.create('a', { title: 'A', rule: interval }).reminder;
  const b = store.create('b', { title: 'B', rule: interval }).reminder;
  hooks.onRelease = () => {
    store.cancel(a.id, 1);
    delete hooks.onRelease;
  };
  tick(60000);
  await run.poll();
  expect(wakes).toHaveLength(0);
  tick(61000);
  await run.poll();
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(b.id);
  expect(wakes[0]).not.toContain(a.id);
});
it('redelivers an uncertain one-off only once and warns on the next recurring event', async () => {
  const { store, run, open, start, wakes, tick } = setup();
  store.create('one', { title: 'A', local_time: '2027-01-01T00:01', time_zone: 'UTC' });
  store.create('repeat', { title: 'B', rule: interval });
  tick(60000);
  await run.poll();
  run.stop();
  const event = store.list().reminders.find((r) => r.title === 'A')!.event!.id;
  const restart = start(open());
  await restart.poll();
  restart.stop();
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).toContain(event);
  expect(wakes[1]).toMatch(/uncertain/);
  const again = start(open());
  await again.poll();
  expect(wakes).toHaveLength(2);
  tick(60000);
  await again.poll();
  expect(wakes).toHaveLength(3);
  expect(wakes[2]).not.toContain(event);
  expect(wakes[2]).toMatch(/uncertain/);
});
it('preserves local overrides including cancellation until a new template revision arrives', () => {
  const { store, open, tick } = setup();
  const template = {
    name: 'progress',
    role: owner.role,
    intervalMs: 900000,
    initialDelayMs: 0,
    jitterMs: 4000,
    enabled: true,
    prompt: 'Full instruction',
    promptHash: 'a'.repeat(64),
    definitionHash: 'b'.repeat(64),
    sourceFile: 'sealed',
    promptBytes: 16,
  };
  store.reconcile([template]);
  const first = store.list().reminders[0]!;
  expect(first).toMatchObject({
    title: 'progress',
    note: template.prompt,
    origin: 'config',
    overridden: false,
  });
  tick(60000);
  store.update(first.id, 1, { note: 'Local' });
  const next = open();
  next.reconcile([template]);
  expect(next.list().reminders[0]).toMatchObject({
    id: first.id,
    revision: 2,
    note: 'Local',
    overridden: true,
    due_at: first.due_at,
  });
  next.cancel(first.id, 2);
  next.reconcile([template]);
  expect(next.list().reminders).toHaveLength(0);
  next.reconcile([{ ...template, promptHash: 'c'.repeat(64), prompt: 'Revised' }]);
  expect(next.list().reminders[0]).toMatchObject({
    id: first.id,
    revision: 4,
    note: 'Revised',
    overridden: false,
  });
  next.reconcile([]);
  expect(next.list().reminders).toHaveLength(0);
});

it('refuses a damaged grid or linked state without replacing it', () => {
  const { store, open } = setup();
  const row = store.create('grid', { title: 'clock', rule: interval }).reminder;
  const file = JSON.parse(readFileSync(store.path, 'utf8'));
  file.reminders[row.id].cursor.grid.step = 0;
  const damaged = JSON.stringify(file);
  writeFileSync(store.path, damaged);
  expect(open).toThrow();
  expect(readFileSync(store.path, 'utf8')).toEqual(damaged);
  file.reminders[row.id].cursor.grid.step = 60000;
  writeFileSync(store.path, JSON.stringify(file));
  linkSync(store.path, store.path + '.copy');
  expect(open).toThrow();
});
