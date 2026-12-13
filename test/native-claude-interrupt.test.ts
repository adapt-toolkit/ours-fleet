/**
 * The App's one fixed interrupt for a native Claude session: recorded for exactly the main-loop turn the session's plugin
 * last reported as running, handed to the plugin once, and never applied to another turn (LC #1090).
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { INTERRUPT_EXPIRY_MS, NativeClaudeConversation, validInterruptReport } from '../src/application/native-claude-conversation.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'claude-interrupt-')); });
afterEach(() => { vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });

const SESSION = '11111111-1111-4111-8111-111111111111';
const state = (extra: object = {}) => ({ transcriptPath: `/x/${SESSION}.jsonl`, lastMessageId: null, status: 'busy',
  correlations: {}, finished: [], ready: false, at: Date.now(), interruptSupport: true, turnId: 't1', ...extra });
const report = (extra: object = {}) => writeFileSync(join(directory, 'state.json'), JSON.stringify(state(extra)));
const bridge = (dir = directory) => new NativeClaudeConversation(dir, SESSION, () => {}, join(dir, 'projects'));

it('records the request for the running turn and hands it over once', async () => {
  report();
  expect(await bridge().interrupt('cmd-interrupt-1')).toEqual({ requested: true });
  expect((await bridge().pulse(state() as any) as any).interrupt).toEqual({ turnId: 't1' });
  // Once: the next exchange carries nothing.
  expect((await bridge().pulse(state() as any) as any).interrupt).toBeUndefined();
});

it('refuses when nothing runs, and when the plugin cannot stop a turn', async () => {
  report({ status: 'idle', turnId: null });
  expect(await bridge().interrupt('cmd-interrupt-2')).toEqual({ requested: false });
  expect(existsSync(join(directory, 'interrupt.json'))).toBe(false);
  report({ interruptSupport: undefined });
  await expect(bridge().interrupt('cmd-interrupt-3')).rejects.toMatchObject({ code: 'capability_unavailable' });
  report({ at: Date.now() - 60_000 });
  await expect(bridge().interrupt('cmd-interrupt-4')).rejects.toMatchObject({ code: 'capability_unavailable' });
});

it('never applies to a later turn: a request for t1 is dropped when the plugin now reports t2 or idle', async () => {
  report();
  await bridge().interrupt('cmd-interrupt-5');
  expect((await bridge().pulse(state({ turnId: 't2' }) as any) as any).interrupt).toBeUndefined();
  expect(existsSync(join(directory, 'interrupt.json'))).toBe(false);
  report();
  await bridge().interrupt('cmd-interrupt-6');
  expect((await bridge().pulse(state({ status: 'idle', turnId: null }) as any) as any).interrupt).toBeUndefined();
});

it('expires after its window', async () => {
  report();
  await bridge().interrupt('cmd-interrupt-7');
  const now = Date.now();
  vi.useFakeTimers({ now: now + INTERRUPT_EXPIRY_MS + 1_000, toFake: ['Date'] });
  expect((await bridge().pulse(state({ at: Date.now() }) as any) as any).interrupt).toBeUndefined();
});

it('a new participation generation never sees an older request (each generation has its own bridge directory)', async () => {
  report();
  await bridge().interrupt('cmd-interrupt-8');
  const next = mkdtempSync(join(tmpdir(), 'claude-interrupt-next-'));
  try {
    expect((await bridge(next).pulse(state() as any) as any).interrupt).toBeUndefined();
  } finally { rmSync(next, { recursive: true, force: true }); }
});

it('validates the plugin report', () => {
  expect(validInterruptReport({})).toBe(true);
  expect(validInterruptReport({ interruptSupport: true, turnId: null })).toBe(true);
  expect(validInterruptReport({ interruptSupport: true, turnId: 't-1' })).toBe(true);
  expect(validInterruptReport({ interruptSupport: true, turnId: 'bad turn' })).toBe(false);
  expect(validInterruptReport({ interruptSupport: false as never })).toBe(false);
});
