import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SELF_REMINDERS_FILE, validReminderSnapshot, type StoreFile } from './store.js';

export interface TemplateControl {
  status(): ReturnType<typeof templateStatus>;
  runNow(name: string): Promise<TemplateAction>;
  disable(name: string): TemplateAction;
  enable(name: string): TemplateAction;
}
export interface TemplateAction {
  state: 'queued' | 'disabled' | 'enabled' | 'unavailable';
  runId?: string;
}

// The existing operator CLI projects only configured schedules and never
// receives their notes, agent request keys, or unrelated personal schedules.
export function templateStatus(state: StoreFile, failed = false) {
  const rows = Object.values(state.reminders).filter((r) => r.template && !r.template.removed);
  const loops = Object.fromEntries(
    rows.map((row) => {
      const events = Object.values(state.events).filter((e) => e.reminderId === row.id);
      const last = events.at(-1);
      return [
        row.template!.key,
        {
          enabled: row.state === 'active',
          nextDueAt: row.dueAt,
          lastOutcome: last?.turnOutcome ?? last?.state ?? null,
          deferred: last?.deferredReason ?? null,
          occurrences: last?.count ?? 0,
        },
      ];
    }),
  );
  return {
    role: state.owner.role,
    loops,
    clock: { lastWallMs: state.checkpoint },
    health: failed ? 'failed' : state.health,
    anomaly: failed ? 'persist_failed' : null,
  };
}
export function readScheduledLoops(dir: string) {
  try {
    if (
      ['.self-reminders.json', '.scheduled-loops.json', '.schedule-conversion.pending'].some((k) =>
        lstatSync(join(dir, k), { throwIfNoEntry: false }),
      )
    )
      return;
    const path = join(dir, SELF_REMINDERS_FILE);
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 16 * 1024 * 1024 ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      return;
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (validReminderSnapshot(data)) return templateStatus(data);
  } catch {
    /* No trustworthy local snapshot. */
  }
}
export function storedLoopHealth(view: ReturnType<typeof templateStatus>, now: number) {
  const ageMs = Math.max(0, now - view.clock.lastWallMs);
  const scheduled = Object.values(view.loops).some((row) => row.enabled);
  const stale = scheduled && ageMs > 300000;
  return { health: stale ? 'stale' : view.health, recorded: view.health, stale, ageMs, scheduled };
}
