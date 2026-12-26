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
  const hooks: { busy?: boolean; crash?: boolean; onRelease?: () => void } = {};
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
          completion: hooks.crash
            ? new Promise<never>(() => {})
            : Promise.resolve(turnResult(true, 'completed')),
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
  const { store, run, open, start, wakes, tick, hooks } = setup();
  hooks.crash = true;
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

it('does not replay a delivered wake with a durable turn result even without ack', async () => {
  const { store, run, tick, open, start, wakes } = setup();
  store.create('one', { title: 'Once', local_time: '2027-01-01T00:01', time_zone: 'UTC' });
  store.create('again', { title: 'Repeat', rule: interval });
  tick(60000);
  await run.poll();
  run.stop();
  const restored = open();
  for (const row of restored.list().reminders) {
    expect(restored.inspect(row.event!.id).event).toMatchObject({
      state: 'dispatched',
      turn_outcome: 'completed',
    });
  }
  const next = start(restored);
  await next.poll();
  expect(wakes).toHaveLength(1);
  tick(60000);
  await next.poll();
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).not.toMatch(/uncertain/);
});
it('resolves changed zone offsets in isolation and records the reason', () => {
  const { store, open } = setup();
  store.create('other', { title: 'Healthy', rule: interval });
  const { id, due_at } = store.create('calendar', {
    title: 'Changed',
    rule: { kind: 'calendar', time: '13:10', time_zone: 'Europe/London' },
  }).reminder;
  const file = JSON.parse(readFileSync(store.path, 'utf8'));
  const row = file.reminders[id];
  row.cursor.dueAt += 3600000;
  row.dueAt = new Date(row.cursor.dueAt).toISOString();
  writeFileSync(store.path, JSON.stringify(file));
  const recovered = open();
  expect(recovered.list().reminders).toHaveLength(2);
  expect(recovered.list().reminders.find((r) => r.id === id)).toMatchObject({
    due_at,
    adjustment: { reason: 'zone_rules_changed', previous_due_at: row.dueAt },
  });
  expect(
    open()
      .list()
      .reminders.find((r) => r.id === id)?.due_at,
  ).toBe(due_at);
});
it('does not accrue slots while a template is disabled', () => {
  const { store, tick } = setup();
  store.reconcile([
    {
      role: 'Dev',
      name: 'Check',
      prompt: 'Test',
      promptBytes: 4,
      intervalMs: 900000,
      initialDelayMs: 0,
      jitterMs: 0,
      promptHash: 'a'.repeat(64),
      definitionHash: 'b'.repeat(64),
      enabled: true,
      sourceFile: 'sealed',
    },
  ]);
  store.templateAction('Check', 'disable');
  tick(7 * 86400000 + 10);
  store.templateAction('Check', 'enable');
  expect(store.sweep()).toEqual([]);
  tick(900000);
  expect(store.sweep()).toMatchObject([{ count: 1 }]);
});
it('recovers the original cadence after a large forward and backward jump and skips dispatched slots', async () => {
  const { store, run, open, start, tick, wakes } = setup();
  store.create('clock', { title: 'Clock', rule: interval });
  tick(60000);
  await run.poll();
  const year = 365 * 86400000;
  tick(year);
  await run.poll();
  run.stop();
  tick(-year);
  const again = open(),
    manager = start(again);
  await manager.poll();
  expect(wakes).toHaveLength(2);
  tick(60000);
  await manager.poll();
  expect(wakes).toHaveLength(3);
  tick(year - 120000);
  await manager.poll();
  expect(wakes).toHaveLength(4);
  tick(60000);
  await manager.poll();
  expect(wakes).toHaveLength(4);
  tick(60000);
  await manager.poll();
  expect(wakes).toHaveLength(5);
});

it.each(['failed', 'cancelled', 'interrupted'])(
  'retries a %s turn once, then respects completion',
  async (outcome) => {
    const { store, run, open, start, wakes, tick, hooks } = setup();
    hooks.crash = true;
    const { id } = store.create('one', {
      title: 'Once',
      local_time: '2027-01-01T00:01',
      time_zone: 'UTC',
    }).reminder;
    store.create('again', { title: 'Repeat', rule: interval });
    tick(60000);
    await run.poll();
    run.stop();
    const rows = store.list().reminders;
    const event = rows.find((r) => r.id === id)!.event!.id;
    store.recordOutcome(
      rows.map((r) => r.event!.id),
      outcome,
    );
    hooks.crash = false;
    const restored = open(),
      next = start(restored);
    await next.poll();
    expect(wakes[1]).toContain(event);
    expect(wakes[1]).toMatch(/uncertain/);
    next.stop();
    const last = open();
    expect(last.inspect(event).event).toMatchObject({
      previous_turn_outcome: outcome,
      turn_outcome: 'completed',
    });
    const resumed = start(last);
    await resumed.poll();
    expect(wakes).toHaveLength(2);
    tick(60000);
    await resumed.poll();
    expect(wakes[2]).toMatch(/uncertain/);
    expect(wakes[2]).not.toContain(event);
  },
);
it('isolates a wall time that becomes a gap without changing closed history', () => {
  const { store, open } = setup();
  const once = { title: 'Gap', local_time: '2027-03-28T01:30', time_zone: 'UTC' };
  const live = store.create('live', once).reminder;
  const closed = store.create('closed', once).reminder;
  store.cancel(closed.id, 1);
  store.create('other', { title: 'OK', rule: interval });
  const file = JSON.parse(readFileSync(store.path, 'utf8'));
  for (const id of [live.id, closed.id]) {
    const row = file.reminders[id];
    row.rule.time_zone = row.timeZone = 'Europe/London';
  }
  writeFileSync(store.path, JSON.stringify(file));
  expect(open().list().reminders).toMatchObject([{ title: 'OK' }]);
  expect(
    open()
      .list({ state: 'closed' })
      .reminders.find((r) => r.id === live.id),
  ).toMatchObject({ revision: 2, closed_reason: 'zone_rules_unresolvable' });
  expect(JSON.parse(readFileSync(store.path, 'utf8')).reminders[closed.id]).toEqual(
    file.reminders[closed.id],
  );
});
it('restores daily wall slots after clock rollback without replay of the future date', async () => {
  const { store, run, open, start, tick, wakes } = setup();
  store.create('calendar', {
    title: 'Daily',
    rule: { kind: 'calendar', time: '15:00', time_zone: 'UTC' },
  });
  const hour = 3600000,
    year = 365 * 24 * hour;
  tick(year + 15 * hour);
  await run.poll();
  run.stop();
  tick(-year - 15 * hour);
  const restored = open(),
    manager = start(restored);
  await manager.poll();
  expect(restored.list().reminders[0]).toMatchObject({
    local_time: '15:00',
    due_at: '2027-01-01T15:00:00.000Z',
  });
  for (let h = 0; h < 50; h++) {
    tick(hour);
    await manager.poll();
  }
  expect(wakes).toHaveLength(3);
  tick(year - 50 * hour - 9 * hour);
  await manager.poll();
  expect(wakes).toHaveLength(4);
  tick(24 * hour);
  await manager.poll();
  expect(wakes).toHaveLength(4);
  tick(24 * hour);
  await manager.poll();
  expect(wakes).toHaveLength(5);
});
it('preserves a closed calendar with an aliased zone when reopening the store', () => {
  const { store, open } = setup();
  const row = store.create('calendar', {
    title: 'Closed',
    rule: { kind: 'calendar', time: '15:00', time_zone: 'US/Eastern' },
  }).reminder;
  store.cancel(row.id, 1);
  expect(open().list({ state: 'closed' }).reminders).toMatchObject([
    { id: row.id, state: 'cancelled' },
  ]);
});
