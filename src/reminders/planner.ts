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
type Grid = { role: string; name: string; anchor: number; step: number; jitter: number };
export type Cursor =
  | { kind: 'once'; dueAt: number }
  | { kind: 'interval'; grid: Grid; slot: number; dueAt: number }
  | { kind: 'calendar'; rule: Calendar; day: number; dueAt: number; skippedDates: number };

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

function calendar(rule: Calendar, day: number, after: number): Cursor {
  let skippedDates = 0;
  // Even February 29 across a non-leap century recurs within eight years.
  for (let tries = 0; tries <= 8 * 366; tries++, day += DAY) {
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
    if (instant > after) return { kind: 'calendar', rule, day, dueAt: instant, skippedDates };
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
export function collectSlots(cursor: Cursor, now: number): Slots {
  const first = cursor.dueAt;
  if (first > now) return { count: 0, next: cursor };
  if (cursor.kind === 'once') return { count: 1, first, last: first, next: undefined };
  if (cursor.kind === 'interval') {
    const { grid, slot } = cursor;
    let end = Math.floor((now - grid.anchor) / grid.step);
    // Jitter is smaller than the spacing, so only the final nominal slot may be early.
    if (interval(grid, end).dueAt > now) end--;
    return {
      count: end - slot + 1,
      first,
      last: interval(grid, end).dueAt,
      next: interval(grid, end + 1),
    };
  }
  let next: Cursor = cursor,
    count = 0,
    last = first,
    skippedDates = 0;
  while (next.kind === 'calendar' && next.dueAt <= now) {
    count++;
    last = next.dueAt;
    next = calendar(next.rule, next.day + DAY, last);
    if (next.kind === 'calendar') skippedDates += next.skippedDates;
  }
  return { count, first, last, skippedDates, next };
}

/** Validate a persisted grid before any arithmetic or dispatch. */
export function validCursor(
  input: ScheduleRule,
  cursor: Cursor,
  role: string,
  name: string,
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
        interval(grid, slot).dueAt === cursor.dueAt
      );
    }
    if (rule.kind === 'calendar' && cursor.kind === 'calendar') {
      rule.time_zone = canonicalTimeZone(rule.time_zone);
      if (
        !Number.isSafeInteger(cursor.day) ||
        cursor.day % DAY !== 0 ||
        JSON.stringify(rule) !== JSON.stringify(cursor.rule) ||
        !Number.isSafeInteger(cursor.skippedDates) ||
        cursor.skippedDates < 0
      )
        return false;
      const check = calendar(rule, cursor.day, cursor.dueAt - 1);
      return check.kind === 'calendar' && check.day === cursor.day && check.dueAt === cursor.dueAt;
    }
    return rule.kind === 'once' && planRule(rule, 0).dueAt === cursor.dueAt;
  } catch {
    return false;
  }
}
