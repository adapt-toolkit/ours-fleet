import { z } from 'zod';
import { deterministicJitter } from './jitter.js';
import { canonicalTimeZone, ReminderScheduleError, resolveSchedule, wallAt } from './schedule.js';

const DAY = 86_400_000;
const filter = (max: number) =>
  z
    .array(z.int().min(1).max(max))
    .min(1)
    .max(max)
    .refine((values) => new Set(values).size === values.length, 'Duplicate filter');
export const ruleSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('once'),
    local_time: z.string(),
    time_zone: z.string(),
    fold: z.union([z.literal(0), z.literal(1)]).optional(),
  }),
  z.strictObject({
    kind: z.literal('interval'),
    interval_ms: z
      .int()
      .min(60000)
      .max(30 * DAY),
    initial_delay_ms: z
      .int()
      .min(0)
      .max(30 * DAY)
      .optional(),
    jitter_ms: z.int().min(0).max(3600000).optional(),
  }),
  z.strictObject({
    kind: z.literal('calendar'),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    time_zone: z.string(),
    weekdays: filter(7).optional(),
    month_day: z.int().min(1).max(31).optional(),
    months: filter(12).optional(),
  }),
]);
export type ScheduleRule = z.infer<typeof ruleSchema>;
type Calendar = Extract<ScheduleRule, { kind: 'calendar' }>;
type Grid = {
  role: string;
  name: string;
  anchor: number;
  step: number;
  jitter: number;
  issued?: Issued;
};
export type Cursor =
  | { kind: 'once'; dueAt: number }
  | { kind: 'interval'; grid: Grid; slot: number; dueAt: number }
  | {
      kind: 'calendar';
      rule: Calendar;
      day: number;
      dueAt: number;
      skippedDates: number;
      issued?: Issued;
    };

function interval(grid: Grid, slot: number): Cursor {
  const nominal = grid.anchor + slot * grid.step;
  const dueAt = nominal + deterministicJitter(grid.role, grid.name, nominal, grid.jitter);
  return { kind: 'interval', grid, slot, dueAt };
}

// The one-off resolver deliberately refuses a gap. For a repeating local
// time only, search for the first valid minute that still belongs to this day.
function calendarInstant(day: number, rule: Calendar): number | undefined {
  const date = new Date(day).toISOString().slice(0, 10);
  try {
    return resolveSchedule(date + 'T' + rule.time, rule.time_zone, 0).dueAt;
  } catch (err) {
    if (!(err instanceof ReminderScheduleError) || err.code !== 'nonexistent_local_time') throw err;
  }
  let lo = day - DAY,
    hi = day + 2 * DAY;
  const target = Date.parse(date + 'T' + rule.time + 'Z');
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (wallAt(mid, rule.time_zone) < target) lo = mid;
    else hi = mid;
  }
  return wallAt(hi, rule.time_zone) < day + DAY ? hi : undefined;
}

function calendar(rule: Calendar, day: number, after: number, issued?: Issued): Cursor {
  let skippedDates = 0,
    range = 0;
  // Even February 29 across a non-leap century recurs within eight years.
  for (let tries = 0; tries <= 8 * 366; tries++, day += DAY) {
    // Restart the search horizon beyond dates already released, e.g.
    // February 29 followed by a non-leap century.
    while (issued && range < issued.length && issued[range]![0] <= day / DAY) {
      const end = issued[range++]![1];
      if (end >= day / DAY) {
        day = (end + 1) * DAY;
        tries = 0;
      }
    }
    const d = new Date(day);
    if (rule.months && !rule.months.includes(d.getUTCMonth() + 1)) continue;
    if (rule.weekdays && !rule.weekdays.includes(d.getUTCDay() || 7)) continue;
    if (rule.month_day && d.getUTCDate() !== rule.month_day) {
      if (d.getUTCDate() < rule.month_day && new Date(day + DAY).getUTCDate() === 1) skippedDates++;
      continue;
    }
    const instant = calendarInstant(day, rule);
    if (instant === undefined) {
      skippedDates++;
      continue;
    }
    if (instant > after)
      return { kind: 'calendar', rule, day, dueAt: instant, skippedDates, issued };
  }
  throw new ReminderScheduleError('invalid_calendar', 'No possible date for these filters');
}

export function planRule(input: ScheduleRule, created: number, role = '', name = ''): Cursor {
  const rule = ruleSchema.parse(input);
  switch (rule.kind) {
    case 'once':
      return {
        kind: 'once',
        dueAt: resolveSchedule(rule.local_time, rule.time_zone, rule.fold).dueAt,
      };
    case 'interval': {
      const { interval_ms: step, initial_delay_ms: delay = step, jitter_ms: jitter = 0 } = rule;
      if (jitter >= step)
        throw new ReminderScheduleError(
          'invalid_interval',
          'Jitter must be less than the interval',
        );
      return interval({ role, name, anchor: created + delay, step, jitter }, 0);
    }
    case 'calendar': {
      if (rule.month_day && rule.weekdays)
        throw new ReminderScheduleError('invalid_calendar', 'Select weekdays or day of month');
      rule.time_zone = canonicalTimeZone(rule.time_zone);
      return calendar(rule, Math.floor(wallAt(created, rule.time_zone) / DAY) * DAY, created);
    }
  }
}

type Slots = {
  count: number;
  first?: number;
  last?: number;
  skippedDates?: number;
  next: Cursor | undefined;
};
export function collectSlots(cursor: Cursor, now: number, released = false): Slots {
  const first = cursor.dueAt;
  if (first > now) return { count: 0, next: cursor };
  if (cursor.kind === 'once') return { count: 1, first, last: first, next: undefined };
  if (cursor.kind === 'interval') {
    const { grid, slot } = cursor;
    let end = Math.floor((now - grid.anchor) / grid.step);
    // Jitter is smaller than the spacing, so only the final nominal slot may be early.
    if (interval(grid, end).dueAt > now) end--;
    let count = end - slot + 1;
    for (const [a, b] of grid.issued ?? []) {
      count -= Math.max(0, Math.min(end, b) - Math.max(slot, a) + 1);
    }
    const next = firstUnused(grid, end + 1);
    for (const [a, b] of (grid.issued ?? []).slice().reverse())
      if (end >= a && end <= b) end = a - 1;
    return {
      count,
      first,
      last: interval(grid, end).dueAt,
      next: interval(released ? remember(grid, end, next) : grid, next),
    };
  }
  let next: Cursor = cursor,
    count = 0,
    last = first,
    lastDay = cursor.day / DAY,
    skippedDates = 0;
  while (next.kind === 'calendar' && next.dueAt <= now) {
    count++;
    last = next.dueAt;
    lastDay = next.day / DAY;
    next = calendar(next.rule, next.day + DAY, last, next.issued);
    if (next.kind === 'calendar') skippedDates += next.skippedDates;
  }
  if (released && next.kind === 'calendar') next = remember(next, lastDay, next.day / DAY);
  return { count, first, last, skippedDates, next };
}

/** Validate a persisted grid before any arithmetic or dispatch. */
export function validCursor(
  input: ScheduleRule,
  cursor: Cursor,
  role: string,
  name: string,
  historical = false,
): boolean {
  try {
    const rule = ruleSchema.parse(input);
    if (!cursor || cursor.kind !== rule.kind || !Number.isSafeInteger(cursor.dueAt)) return false;
    if (rule.kind === 'interval' && cursor.kind === 'interval') {
      const { grid, slot } = cursor;
      return (
        grid.role === role &&
        grid.name === name &&
        Number.isSafeInteger(grid.anchor) &&
        Number.isSafeInteger(slot) &&
        slot >= 0 &&
        grid.step === rule.interval_ms &&
        grid.jitter === (rule.jitter_ms ?? 0) &&
        grid.jitter < grid.step &&
        validIssued(grid, slot) &&
        interval(grid, slot).dueAt === cursor.dueAt
      );
    }
    if (rule.kind === 'calendar' && cursor.kind === 'calendar') {
      // Preserve historical zone aliases even if the current IANA table
      // now canonicalizes them differently or no longer knows them.
      rule.time_zone = historical ? cursor.rule.time_zone : canonicalTimeZone(rule.time_zone);
      if (typeof rule.time_zone !== 'string') return false;
      if (
        !Number.isSafeInteger(cursor.day) ||
        cursor.day % DAY !== 0 ||
        !validIssued({ issued: cursor.issued, anchor: 0, step: DAY }, cursor.day / DAY) ||
        JSON.stringify(rule) !== JSON.stringify(cursor.rule) ||
        !Number.isSafeInteger(cursor.skippedDates) ||
        cursor.skippedDates < 0
      )
        return false;
      if (historical) return true;
      const check = calendar(rule, cursor.day, cursor.dueAt - 1);
      return check.kind === 'calendar' && check.day === cursor.day && check.dueAt === cursor.dueAt;
    }
    return rule.kind === 'once' && (historical || planRule(rule, 0).dueAt === cursor.dueAt);
  } catch {
    return false;
  }
}

// Preserve only slots which were actually released. An overdue wake represents
// its final slot. Earlier slots are missed, so a corrected wall clock can still
// run those slots normally. Consecutive releases occupy a single range.
type Issued = [number, number][];
const MAX_RANGES = 200;
type History = { issued?: Issued };
function remember<T extends History>(grid: T, slot: number, nextSlot: number): T {
  const issued: Issued = [];
  for (const [a, b] of [...(grid.issued ?? []), [slot, slot] as [number, number]].sort(
    (a, b) => a[0] - b[0],
  )) {
    const tail = issued.at(-1);
    if (tail && a <= tail[1] + 1) tail[1] = Math.max(tail[1], b);
    else issued.push([a, b]);
  }
  // Compact the oldest gaps conservatively. Never cover the next slot
  // on the corrected clock, and never forget a previously issued slot.
  while (issued.length > MAX_RANGES) {
    const i = issued[0]![1] < nextSlot && nextSlot < issued[1]![0] ? 1 : 0;
    issued.splice(i, 2, [issued[i]![0], issued[i + 1]![1]]);
  }
  return { ...grid, issued };
}
function firstUnused(grid: History, n: number) {
  for (const [a, b] of grid.issued ?? []) if (n >= a && n <= b) n = b + 1;
  return n;
}
function validIssued(grid: Pick<Grid, 'issued' | 'anchor' | 'step'>, slot: number) {
  if (!grid.issued) return grid.issued === undefined;
  let previous = -1;
  return (
    Array.isArray(grid.issued) &&
    grid.issued.every((pair) => {
      if (!Array.isArray(pair) || pair.length !== 2) return false;
      const [a, b] = pair;
      if (
        !Number.isSafeInteger(a) ||
        !Number.isSafeInteger(b) ||
        a <= previous ||
        a > b ||
        (a <= slot && slot <= b) ||
        !Number.isSafeInteger(grid.anchor + grid.step * b)
      )
        return false;
      previous = b;
      return true;
    })
  );
}
export function afterClockCorrection(cursor: Cursor, now: number) {
  if (cursor.kind === 'calendar' && cursor.dueAt > now && cursor.issued?.length) {
    const last = cursor.issued.at(-1)![1];
    if (last < Math.floor(now / DAY) - 1) return;
    const today = Math.floor(wallAt(now, cursor.rule.time_zone) / DAY);
    if (today > last) return;
    const next = calendar(cursor.rule, today * DAY, now, cursor.issued);
    if (next.dueAt < cursor.dueAt) return next;
  }
  if (cursor.kind !== 'interval' || cursor.slot === 0) return;
  const { grid, slot } = cursor;
  if (cursor.dueAt - now <= grid.step || interval(grid, slot - 1).dueAt <= now) return;
  let next = Math.max(0, Math.floor((now - grid.anchor) / grid.step));
  if (interval(grid, next).dueAt <= now) next++;
  next = firstUnused(grid, next);
  if (next < slot) return interval(grid, next);
}

// An IANA rule update can change the offset or canonical zone of an otherwise
// valid wall-clock slot. Recompute that local date, never restart from today.
export function revisedWallSlot(input: ScheduleRule, cursor: Cursor): Cursor | undefined {
  const rule = ruleSchema.parse(input);
  if (rule.kind === 'once' && cursor.kind === 'once') return planRule(rule, 0);
  if (
    rule.kind === 'calendar' &&
    cursor.kind === 'calendar' &&
    Number.isSafeInteger(cursor.day) &&
    cursor.day % DAY === 0 &&
    Number.isSafeInteger(cursor.skippedDates) &&
    cursor.skippedDates >= 0
  ) {
    const prior = ruleSchema.parse(cursor.rule);
    if (prior.kind !== 'calendar') return;
    rule.time_zone = canonicalTimeZone(rule.time_zone);
    prior.time_zone = canonicalTimeZone(prior.time_zone);
    if (JSON.stringify(prior) !== JSON.stringify(rule)) return;
    const current = calendar(rule, cursor.day, -Infinity, cursor.issued);
    if (current.kind === 'calendar') current.skippedDates += cursor.skippedDates;
    return current;
  }
}
