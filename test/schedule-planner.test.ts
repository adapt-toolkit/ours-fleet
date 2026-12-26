import { describe, expect, it } from 'vitest';
import {
  afterClockCorrection,
  collectSlots,
  planRule,
  type ScheduleRule,
} from '../src/reminders/planner.js';
const at = Date.parse;
const daily = { kind: 'calendar', time: '02:30', time_zone: 'America/New_York' } as const;

describe('single scheduling grid', () => {
  it('collapses clock jumps and downtime without drifting or replaying a consumed slot', () => {
    const start = at('2026-01-01T00:00Z');
    const rule: ScheduleRule = { kind: 'interval', interval_ms: 21600000, initial_delay_ms: 0 };
    const first = planRule(rule, start, 'role', 'rule');
    const range = collectSlots(first, start + 30 * 86400000 + 10);
    expect(range).toMatchObject({ count: 121, first: start, last: start + 30 * 86400000 });
    const next = range.next!;
    expect(next.dueAt).toBe(start + 121 * 21600000);
    expect(collectSlots(next, start)).toEqual({ count: 0, next });
    expect(collectSlots(next, next.dueAt)).toMatchObject({ count: 1, first: next.dueAt });
  });
  it('keeps initial delay and deterministic per-slot jitter over restarts', () => {
    const spec = {
      kind: 'interval',
      interval_ms: 60000,
      initial_delay_ms: 5000,
      jitter_ms: 4000,
    } as const;
    const cursor = planRule(spec, 120000, 'agent', 'cycle');
    expect(cursor.dueAt).toBeGreaterThanOrEqual(125000);
    expect(cursor.dueAt).toBeLessThanOrEqual(129000);
    expect(collectSlots(cursor, 185000 - 1)).toMatchObject({ count: 1 });
    const after = collectSlots(cursor, 185000 + 4000);
    expect(after.count).toBe(2);
    expect(after.next!.dueAt).toBeGreaterThanOrEqual(245000);
    expect(after.next!.dueAt).toBeLessThanOrEqual(249000);
    expect(collectSlots(JSON.parse(JSON.stringify(cursor)), 189000)).toEqual(after);
    expect(() => planRule({ ...spec, jitter_ms: 60000 }, 0, 'agent', 'cycle')).toThrow();
  });
  it('does not silently adjust impossible or ambiguous one-time inputs', () => {
    const input = {
      kind: 'once',
      time_zone: daily.time_zone,
      local_time: '2026-03-08T02:30',
    } as const;
    expect(() => planRule(input, 0)).toThrow(/does not exist/);
    const fall = { ...input, local_time: '2026-11-01T01:30' };
    expect(() => planRule(fall, 0)).toThrow(/twice/);
    const one = planRule({ ...fall, fold: 1 }, 0);
    expect(one.dueAt).toBe(at('2026-11-01T06:30Z'));
    expect(collectSlots(one, one.dueAt)).toMatchObject({ count: 1, next: undefined });
  });
  it('runs at the first valid spring instant and just once in a fall overlap', () => {
    const spring = planRule(daily, at('2026-03-08T00:00Z'));
    expect(spring.dueAt).toBe(at('2026-03-08T07:00Z'));
    expect(collectSlots(spring, spring.dueAt).next!.dueAt).toBe(at('2026-03-09T06:30Z'));
    const fall = planRule({ ...daily, time: '01:30' }, at('2026-11-01T00:00Z'));
    expect(fall.dueAt).toBe(at('2026-11-01T05:30Z'));
    expect(collectSlots(fall, at('2026-11-01T06:35Z')).next!.dueAt).toBe(at('2026-11-02T06:30Z'));
  });
  it('counts valid dates, explains gaps and accepts only realizable calendar filters', () => {
    const start = at('2026-01-01T00:00Z');
    const rule = { ...daily, time_zone: 'UTC', month_day: 31 };
    const january = planRule(rule, start);
    const march = collectSlots(january, at('2026-03-31T12:00Z'));
    expect(march).toMatchObject({ count: 2, skippedDates: 2 });
    expect(march.next!.dueAt).toBe(at('2026-05-31T02:30Z'));
    const feb = { ...rule, months: [2] };
    expect(() => planRule(feb, start)).toThrow();
    expect(planRule({ ...feb, month_day: 29 }, start).dueAt).toBe(at('2028-02-29T02:30Z'));
    expect(planRule({ ...daily, weekdays: [1] }, start).dueAt).toBe(at('2026-01-05T07:30Z'));
    expect(() => planRule({ ...rule, weekdays: [7] }, start)).toThrow();
    expect(() => planRule({ ...daily, weekdays: [] }, start)).toThrow();
    expect(() => planRule({ ...daily, time: '25:00' }, start)).toThrow();
  });
});

it('bounds sparse dispatch history even after thousands of busy windows', () => {
  let cursor = planRule({ kind: 'interval', interval_ms: 60000 }, 0);
  for (let i = 1; i <= 2000; i++) cursor = collectSlots(cursor, i * 120000, true).next!;
  if (cursor.kind !== 'interval') throw Error('wrong grid');
  expect(cursor.grid.issued!.length).toBeLessThanOrEqual(200);
  expect(cursor.grid.issued!.at(-1)).toEqual([3999, 3999]);
});
it('skips an issued leap day across a non-leap century after rollback', () => {
  const first = planRule(
    { ...daily, time_zone: 'UTC', months: [2], month_day: 29 },
    at('2091-02-01T00:00Z'),
  );
  const jumped = collectSlots(first, at('2096-03-01T00:00Z'), true).next!;
  const back = afterClockCorrection(jumped, at('2091-02-01T00:00Z'))!;
  expect(back.dueAt).toBe(first.dueAt);
  expect(collectSlots(back, back.dueAt, true).next!.dueAt).toBe(at('2104-02-29T02:30Z'));
});
