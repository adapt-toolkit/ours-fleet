import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeParticipation } from '../src/native-participation.js';
import { ClaudeBridgeDeadlineError, NativeClaudeConversation } from '../src/application/native-claude-conversation.js';
import { claudeHandoff, lastHandoffFailure, missedHandoffDeadlines, pendingAbandonedHandoffs } from '../src/native-participation-cli.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const ACTIVATION = '22222222-2222-4222-8222-222222222222';
const principalCid = 'a'.repeat(64);
let home: string, oldHome: string | undefined;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'bridge-deadline-')); oldHome = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = home; });
afterEach(() => { vi.useRealTimers(); if (oldHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = oldHome; rmSync(home, { recursive: true, force: true }); });

/** A registry whose fake daemon can stall identity lookups (a busy session guard, a slow gateway, a held lock). */
function fixture() {
  const bound = new Map<string, any>();
  const stall: { gate?: Promise<void>; release?: () => void; closeGate?: Promise<void>; closeEntered?: () => void } = {};
  const connect = async (_profile: unknown, session: string) => ({
    currentIdentity: async () => {
      if (stall.gate) await stall.gate;
      const value = bound.get(session); if (!value) throw Object.assign(Error('not bound'), { code: 'NOT_BOUND' }); return value;
    },
    ensureSessionIdentity: async ({ sessionHandle, persistent }: { sessionHandle: string; persistent: boolean }) => {
      expect(persistent).toBe(true);
      const name = 'session-' + sessionHandle.slice(2, 26);
      const value = { name, type: 'agent', principal: 'default', principalCid, address: `${agentId(name)}@${principalCid}`, temporary: false };
      bound.set(session, value); return value;
    },
    close: async () => { stall.closeEntered?.(); if (stall.closeGate) await stall.closeGate; },
  } as any);
  const registry = new NativeParticipation({ expectedInstanceId: '00000000-0000-4000-8000-000000000000' } as any,
    join(home, '.ours-fleet', 'native-participation'), connect, { add: async () => {}, remove: async () => {} } as any, () => new Set());
  return { registry, stall };
}

async function joined() {
  const f = fixture();
  await f.registry.authorize();
  expect(await f.registry.start('claude', SESSION, undefined, ACTIVATION)).toBe(true);
  const me = f.registry.list()[0]!;
  const dir = mkdtempSync(join(home, 'conv-'));
  const transcript = join(dir, `${SESSION}.jsonl`); writeFileSync(transcript, '');
  const state = { transcriptPath: transcript, lastMessageId: null, status: 'idle' as const, ready: true, correlations: {}, finished: [] } as any;
  const claims = () => readdirSync(join(dir, 'bridge')).filter(n => n.startsWith('input-'))
    .map(n => JSON.parse(readFileSync(join(dir, 'bridge', n), 'utf8')).claimed === true);
  return { ...f, me, dir, state, claims };
}

it('answers within the hand-off deadline when the live verification stalls, and leaves the input queued and unclaimed', async () => {
  const { registry, stall, me, dir, state, claims } = await joined();
  const bridge = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir, claudeHandoff(registry, SESSION, me.cid, Date.now() + 150));
  await bridge.pulse(state);
  await bridge.submit('App prompt', 'client-1');
  stall.gate = new Promise(resolve => { stall.release = resolve; });
  const started = Date.now();
  expect(await bridge.pulse(state)).toEqual({});
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(pendingAbandonedHandoffs()).toBe(1);
  const missed = missedHandoffDeadlines();
  expect(missed).toBeGreaterThan(0);
  // The abandoned verification completes later: it must not claim an input the plugin was never handed.
  stall.release!(); stall.gate = undefined;
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(pendingAbandonedHandoffs()).toBe(0);
  expect(claims()).toEqual([false]);
  // The next exchange (its own process and deadline) hands it off exactly once.
  const next = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir, claudeHandoff(registry, SESSION, me.cid, Date.now() + 5_000));
  expect((await next.pulse(state)).command).toMatchObject({ text: 'App prompt', clientId: 'client-1' });
  expect(claims()).toEqual([true]);
  expect((await next.pulse(state)).command).toBeUndefined();
});

it('reports a claim made inside the verification even when its cleanup outlasts the deadline', async () => {
  const { registry, stall, me, dir, state, claims } = await joined();
  // Prepare the input before starting this exchange's deadline; CI scheduling must not consume its setup budget.
  const setup = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir);
  await setup.pulse(state);
  await setup.submit('App prompt', 'client-1');
  let releaseClose!: () => void;
  stall.closeGate = new Promise(resolve => { releaseClose = resolve; });
  const closing = new Promise<void>(resolve => { stall.closeEntered = resolve; });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const bridge = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir,
      claudeHandoff(registry, SESSION, me.cid, Date.now() + 150));
    const pulse = bridge.pulse(state);
    // The verified claim happened, but close is held: the deadline must report that claim without awaiting cleanup.
    await closing;
    await vi.advanceTimersByTimeAsync(151);
    expect((await pulse).command).toMatchObject({ text: 'App prompt' });
    expect(claims()).toEqual([true]);
    expect(pendingAbandonedHandoffs()).toBe(1);
    releaseClose(); stall.closeGate = undefined;
    await vi.waitFor(() => expect(pendingAbandonedHandoffs()).toBe(0));
  } finally { releaseClose(); vi.useRealTimers(); }
});

it('stops waiting for a pulse.lock left by an interrupted exchange at the deadline, holding and changing nothing', async () => {
  const { registry, me, dir, state, claims } = await joined();
  const bridgeDir = join(dir, 'bridge');
  await new NativeClaudeConversation(bridgeDir, SESSION, () => {}, dir).pulse(state);
  const before = readFileSync(join(bridgeDir, 'state.json'), 'utf8');
  await new NativeClaudeConversation(bridgeDir, SESSION, () => {}, dir).submit('App prompt', 'client-1');
  // A bridge killed inside pulse(): its pid is gone but the stamp is fresh, so the lock is not stale for 10 s.
  const lock = join(bridgeDir, 'pulse.lock');
  mkdirSync(lock); writeFileSync(join(lock, 'ts'), String(Date.now())); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ token: 't', pid: 2 ** 22 + 7 }));
  const deadlineAt = Date.now() + 200;
  const bridge = new NativeClaudeConversation(bridgeDir, SESSION, () => {}, dir, claudeHandoff(registry, SESSION, me.cid, deadlineAt), deadlineAt);
  const started = Date.now();
  await expect(bridge.pulse({ ...state, status: 'busy' })).rejects.toBeInstanceOf(ClaudeBridgeDeadlineError);
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(readFileSync(join(bridgeDir, 'state.json'), 'utf8')).toBe(before);
  expect(claims()).toEqual([false]);
  expect(existsSync(lock)).toBe(true);
  expect(readdirSync(bridgeDir).filter(name => name.startsWith('pulse.lock.claim'))).toEqual([]);
});

it('reports why a hand-off verification failed instead of answering as if healthy, and keeps the input queued', async () => {
  const { registry, me, dir, state, claims } = await joined();
  const failing = { withVerifiedSession: async () => { throw new Error('The operation was aborted due to timeout'); } } as any;
  const bridge = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir, claudeHandoff(failing, SESSION, me.cid, Date.now() + 5_000));
  await bridge.pulse(state);
  await bridge.submit('App prompt', 'client-1');
  expect(await bridge.pulse(state)).toEqual({});
  expect(lastHandoffFailure()).toBe('The operation was aborted due to timeout');
  expect(claims()).toEqual([false]);
  const live = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir, claudeHandoff(registry, SESSION, me.cid, Date.now() + 5_000));
  expect((await live.pulse(state)).command).toMatchObject({ text: 'App prompt' });
});

it('refuses the claim by the clock when the deadline has passed, even if the verification completes before any timer', async () => {
  const { registry, me, dir, state, claims } = await joined();
  await new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir).pulse(state);
  await new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir).submit('App prompt', 'client-1');
  // A verification that commits in microtasks, after an already elapsed deadline.
  const instant = { withVerifiedSession: async (_h: string, _s: string, commit: (self: { cid: string }) => unknown) => commit({ cid: me.cid }) } as any;
  const missed = missedHandoffDeadlines();
  const late = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir, claudeHandoff(instant, SESSION, me.cid, Date.now() - 1));
  expect(await late.pulse(state)).toEqual({});
  expect(claims()).toEqual([false]);
  expect(missedHandoffDeadlines()).toBe(missed + 1);
  const next = new NativeClaudeConversation(join(dir, 'bridge'), SESSION, () => {}, dir, claudeHandoff(registry, SESSION, me.cid, Date.now() + 5_000));
  expect((await next.pulse(state)).command).toMatchObject({ text: 'App prompt' });
});

it('does not enter a free pulse.lock after the deadline and changes nothing', async () => {
  const { dir, state, claims } = await joined();
  const bridgeDir = join(dir, 'bridge');
  await new NativeClaudeConversation(bridgeDir, SESSION, () => {}, dir).pulse(state);
  await new NativeClaudeConversation(bridgeDir, SESSION, () => {}, dir).submit('App prompt', 'client-1');
  const before = readFileSync(join(bridgeDir, 'state.json'), 'utf8');
  const expired = new NativeClaudeConversation(bridgeDir, SESSION, () => {}, dir, undefined, Date.now() - 1);
  await expect(expired.pulse({ ...state, status: 'busy' })).rejects.toBeInstanceOf(ClaudeBridgeDeadlineError);
  expect(readFileSync(join(bridgeDir, 'state.json'), 'utf8')).toBe(before);
  expect(claims()).toEqual([false]);
  expect(existsSync(join(bridgeDir, 'pulse.lock'))).toBe(false);
});
