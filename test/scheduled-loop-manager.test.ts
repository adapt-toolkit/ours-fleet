import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, it, expect } from 'vitest';
import { ReminderStore, type ReminderOwner } from '../src/reminders/store.js';
import { readScheduledLoops } from '../src/reminders/template-control.js';
import { ReminderManager } from '../src/reminders/manager.js';
import { turnResult } from '../src/session/types.js';
import { replaceFileAtomically } from '../src/atomic-file.js';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const start = Date.parse('2027-01-01T00:00Z');
const owner: ReminderOwner = {
  role: 'Coordinator',
  instance: 'i',
  cid: 'F'.repeat(64),
  action: 'a',
  lifetime: 'temporary',
};
const template = {
  role: owner.role,
  name: 'health',
  prompt: 'private note',
  promptBytes: 12,
  intervalMs: 60000,
  initialDelayMs: 0,
  jitterMs: 0,
  promptHash: 'a'.repeat(64),
  definitionHash: 'b'.repeat(64),
  enabled: true,
  sourceFile: 'sealed',
};
function setup(unrelatedFiles: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'scheduler-'));
  dirs.push(dir);
  for (const name of unrelatedFiles) writeFileSync(join(dir, name), 'ignored', { mode: 0o600 });
  const clock = { time: start },
    now = () => clock.time;
  const faults = { write: 0, failAt: Infinity, stopOnQueue: false, busy: false };
  const open = () =>
    new ReminderStore(
      dir,
      owner,
      now,
      () => {},
      (path, data) => {
        if (++faults.write === faults.failAt) throw Error('ENOSPC sensitive');
        replaceFileAtomically(path, data, 0o600, {}, { durable: true });
      },
    );
  const store = open();
  const logs: string[] = [],
    wakes: string[] = [],
    timers: number[] = [];
  const manager = new ReminderManager(
    owner.role,
    store,
    {
      async tryReminder(text, origin, mark, guard) {
        if (faults.busy) return { state: 'busy' };
        expect(origin.kind).toBe('self-reminder');
        if (!mark()) return { state: 'unavailable', error: 'mark', admitted: false };
        if (faults.stopOnQueue) manager.stop();
        if (!guard()) return { state: 'unavailable', error: 'guard', admitted: false };
        wakes.push(text);
        return {
          state: 'admitted',
          queued: {
            promptId: 'id',
            queuedBehind: 0,
            completion: Promise.resolve(turnResult(true, 'completed')),
          },
        };
      },
    },
    {
      now,
      log: (line) => logs.push(line),
      setTimer: (_, ms) => timers.push(ms),
      clearTimer: () => {},
    },
  );
  manager.reconcile([template]);
  manager.start();
  return { dir, clock, open, store, manager, logs, wakes, timers, faults };
}
it.each([1, 2, 3, 4, 5])(
  'does not duplicate a template after write failure at transition %i',
  async (failure) => {
    const { manager, faults, clock, wakes, timers, logs, store } = setup();
    faults.failAt = faults.write + failure;
    await manager.poll();
    expect(wakes.length).toBe(failure <= 3 ? 0 : 1);
    expect(timers.at(-1)).toBeGreaterThanOrEqual(0);
    expect(timers.at(-1)).toBeLessThanOrEqual(60000);
    clock.time += 30000;
    await manager.poll();
    await manager.poll();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).not.toContain(template.prompt);
    expect(logs.join(' ')).not.toMatch(/sensitive|private note/);
    expect(store.status().loops.health.nextDueAt).toBe(new Date(start + 60000).toISOString());
  },
);
it('keeps the previous grid through an instruction-only reload and resets it for a new cadence', async () => {
  const { manager, clock, store } = setup();
  await manager.poll();
  clock.time += 17000;
  manager.reconcile([{ ...template, prompt: 'edited', promptHash: 'c'.repeat(64) }]);
  expect(store.list().reminders[0]!.due_at).toBe(new Date(start + 60000).toISOString());
  manager.reconcile([
    { ...template, initialDelayMs: 30000, intervalMs: 90000, definitionHash: 'd'.repeat(64) },
  ]);
  expect(store.list().reminders[0]!.due_at).toBe(new Date(clock.time + 30000).toISOString());
});
it('retains the same id and cadence for a manual run and records the outcome', async () => {
  const { manager, clock, store, wakes } = setup();
  await manager.poll();
  clock.time += 5000;
  const row = store.list().reminders[0]!;
  await manager.runNow('health');
  await manager.poll();
  expect(wakes).toHaveLength(2);
  expect(store.list().reminders).toHaveLength(1);
  const latest = store.list().reminders[0]!;
  expect(latest).toMatchObject({ id: row.id, due_at: row.due_at });
  expect(store.inspect(latest.event!.id).event).toMatchObject({
    manual: true,
    turn_outcome: 'completed',
  });
  expect(store.inspect(latest.event!.id).history).toHaveLength(2);
});
it('carries a busy outage of 1000 slots in a single wake without changing cadence', async () => {
  const { manager, clock, faults, wakes, store } = setup();
  faults.busy = true;
  await manager.poll();
  clock.time += 999 * 60000;
  await manager.poll();
  expect(wakes).toHaveLength(0);
  faults.busy = false;
  await manager.poll();
  await manager.poll();
  expect(wakes).toHaveLength(1);
  const row = store.list().reminders[0]!;
  expect(store.inspect(row.event!.id).event).toMatchObject({
    count: 1000,
    deferred_reason: 'busy',
  });
  expect(row.due_at).toBe(new Date(start + 1000 * 60000).toISOString());
});
it('does not release after stop and retains operator disable across restarts', async () => {
  const { manager, faults, wakes, open } = setup();
  faults.stopOnQueue = true;
  await manager.poll();
  expect(wakes).toHaveLength(0);
  manager.disable('health');
  const next = open();
  next.reconcile([template]);
  expect(next.status().loops.health.enabled).toBe(false);
  next.templateAction('health', 'enable');
  expect(next.status().loops.health.enabled).toBe(true);
});
it('uses only the current schedule for dispatch, status and restart', async () => {
  const { dir, manager, wakes, open } = setup([
    '.self-reminders.json', '.scheduled-loops.json', '.schedule-conversion.pending',
  ]);
  await manager.poll();
  expect(wakes).toHaveLength(1);
  const due = new Date(start + 60000).toISOString();
  expect(readScheduledLoops(dir)?.loops.health.nextDueAt).toBe(due);
  manager.stop();
  expect(open().status().loops.health.nextDueAt).toBe(due);
});
