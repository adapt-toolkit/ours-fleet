import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import type { ResolvedRoleLoop } from '../src/loops/config.js';
import { ReminderManager } from '../src/reminders/manager.js';
import { ReminderStore } from '../src/reminders/store.js';
import { AcpSession } from '../src/session/acp.js';
import { RoleTurnArbiter } from '../src/session/arbiter.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-agent.mjs');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function definition(overrides: Partial<ResolvedRoleLoop> = {}): ResolvedRoleLoop {
  return {
    name: 'health',
    role: 'Coordinator',
    intervalMs: 10 * 60_000,
    prompt: 'health pass',
    promptBytes: 11,
    promptHash: 'a'.repeat(64),
    enabled: true,
    initialDelayMs: 0,
    jitterMs: 0,
    sourceFile: '/private/fleet.yaml',
    definitionHash: 'a'.repeat(64),
    ...overrides,
  };
}

interface FakeTimer {
  callback: () => void;
  ms: number;
  cleared: boolean;
}

function fakeTimers() {
  const timers: FakeTimer[] = [];
  return {
    timers,
    setTimer: (callback: () => void, ms: number) => {
      const timer: FakeTimer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer: unknown) => {
      (timer as FakeTimer).cleared = true;
    },
    pending: (ms: number) => timers.find((timer) => timer.ms === ms && !timer.cleared),
  };
}

const settle = async (times = 12) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

async function startSession(
  stateDir: string,
  logs: string[],
  env: Record<string, string>,
  steeringOccupancyIdleMs?: number,
) {
  return AcpSession.start({
    name: 'Coordinator',
    argv: [process.execPath, fixture],
    cwd: stateDir,
    env,
    stateDir,
    mode: 'fresh',
    permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
    log: (line) => logs.push(line),
    cancelGraceMs: 150,
    cancelTerminateGraceMs: 150,
    ...(steeringOccupancyIdleMs === undefined ? {} : { steeringOccupancyIdleMs }),
  });
}

/**
 * An idle wake is now admitted as a turn Fleet owns. A turn only the adapter
 * knows about remains possible when steering races the end of an owned turn;
 * drive the steering request directly to hold the lease that covers it.
 */
const orphanSteeredTurn = (session: AcpSession) =>
  (session as unknown as { steerPrompt(text: string): Promise<{ detail?: string }> }).steerPrompt(
    '[fleet-monitor] new mail',
  );

const scheduled = (runId: string) =>
  ({ kind: 'self-reminder', revision: 1, reminderId: 'health', eventId: runId }) as const;

/**
 * FLEET-003. A mail wake delivered by `_session/steering` starts a turn inside
 * the adapter. Fleet issued that call without taking turn ownership, so
 * `readiness` stayed `idle`, `RoleTurnArbiter.tryReminder` admitted a
 * scheduled loop into an adapter that was already working, and the resulting
 * `session/prompt` never received a stopReason of its own. The loop's own
 * 300000 ms deadline then fired, `session/cancel` had no turn of its own to
 * end, `awaitCancellationSettlement` expired after 15000 ms, and a LIVE
 * production role was SIGTERMed — the observed 315000 ms shape.
 *
 * Only the loop deadline and the cancel grace are shortened; admission,
 * cancellation and settlement are real code.
 */
describe('FLEET-003 scheduled-loop admission after a steered wake', () => {
  it('does not admit a scheduled run into an adapter a steered wake is occupying', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-steer-admit-'));
    dirs.push(stateDir);
    const logs: string[] = [];
    const session = await startSession(stateDir, logs, {
      ACP_FIXTURE_STEERING_OCCUPIES: '1',
      ACP_FIXTURE_STEERING_TURN_MS: '4000',
    });
    const arbiter = new RoleTurnArbiter(session);

    // The wake. `submitPromptAfterTool` is the monitor's delivery path and it
    // steers when the adapter advertises support, exactly as in production.
    const wake = await session.submitPromptAfterTool('[fleet-monitor] new mail');
    expect(wake.detail).toBe('startedNewTurn');

    // THE BOUNDARY. The adapter is now running a turn nobody addressed by id.
    // Admission must see that; it must not hand the loop a prompt that can
    // never produce a stopReason.
    const attempt = await arbiter.tryReminder(
      'health pass',
      scheduled('sl_probe'),
      () => true,
      () => true,
    );
    expect(attempt.state).toBe('busy');

    // No adapter restart, no SIGTERM, no live-role downtime.
    expect(session.isAlive()).toBe(true);
    expect(logs.join('\n')).not.toContain('ACP_CANCEL_DEADLINE_EXCEEDED');

    await session.close();
  });

  it('defers the due template without cancelling the steered turn', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-steer-sigterm-'));
    dirs.push(stateDir);
    const logs: string[] = [];
    const session = await startSession(stateDir, logs, {
      ACP_FIXTURE_STEERING_OCCUPIES: '1',
      ACP_FIXTURE_STEERING_TURN_MS: '30000',
    });
    const arbiter = new RoleTurnArbiter(session);
    const clock = fakeTimers();
    const now = Date.parse('2027-01-01T00:00Z');
    const store = new ReminderStore(
      stateDir,
      {
        role: 'Coordinator',
        instance: 'i',
        cid: 'F'.repeat(64),
        action: 'a',
        lifetime: 'temporary',
      },
      () => now,
    );
    store.reconcile([definition()]);
    const manager = new ReminderManager('Coordinator', store, arbiter, {
      now: () => now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      log: (line) => logs.push(line),
    });

    await session.submitPromptAfterTool('[fleet-monitor] new mail');
    manager.start();
    await manager.poll();
    await settle();

    const event = store.list().reminders[0]!.event!;
    expect(store.inspect(event.id).event).toMatchObject({
      state: 'pending',
      deferred_reason: 'busy',
    });
    expect(session.isAlive()).toBe(true);
    expect(logs.join('\n')).not.toContain('ACP_CANCEL_DEADLINE_EXCEEDED');
    manager.stop();
    await session.close();
  });

  it('releases the lease on adapter silence, so the role is never stranded busy', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-steer-release-'));
    dirs.push(stateDir);
    const logs: string[] = [];
    const session = await startSession(
      stateDir,
      logs,
      {
        ACP_FIXTURE_STEERING_OCCUPIES: '1',
        ACP_FIXTURE_STEERING_TURN_MS: '250',
      },
      200,
    );
    const arbiter = new RoleTurnArbiter(session);

    const lifecycle: Array<{ status?: string; text?: string }> = [];
    session.subscribe((event) => {
      if (event.kind === 'state') lifecycle.push({ status: event.status, text: event.text });
    });
    expect((await orphanSteeredTurn(session)).detail).toBe('startedNewTurn');
    expect(lifecycle.at(-1)).toMatchObject({ status: 'running', text: 'steering-started turn' });
    expect(
      (
        await arbiter.tryReminder(
          'health pass',
          scheduled('sl_busy'),
          () => true,
          () => true,
        )
      ).state,
    ).toBe('busy');
    // Silence is not a turn boundary: admission may proceed, but activity is unknown, not idle.
    for (
      let i = 0;
      i < 100 && !lifecycle.some((entry) => entry.text?.includes('end unobserved'));
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      lifecycle.some(
        (entry) =>
          entry.status === 'idle' && entry.text?.includes('end unobserved (adapter silent)'),
      ),
    ).toBe(true);
    expect(session.snapshot()).toMatchObject({ readiness: 'idle', turnBoundary: 'unobserved' });

    // The clearing rule. Occupancy is a lease, not a latch: once the steered
    // turn goes quiet for the grace, the loop runs again on the next tick.
    let attempt = await arbiter.tryReminder(
      'health pass',
      scheduled('sl_after'),
      () => true,
      () => true,
    );
    for (let i = 0; i < 100 && attempt.state === 'busy'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      attempt = await arbiter.tryReminder(
        'health pass',
        scheduled('sl_after'),
        () => true,
        () => true,
      );
    }
    expect(attempt.state).toBe('admitted');
    if (attempt.state === 'admitted')
      expect((await attempt.queued.completion).outcome).toBe('completed');
    expect(logs.join('\n')).toContain('no longer holds the adapter (adapter silent)');
    // The completed owned turn is an observed boundary again.
    expect(session.snapshot().turnBoundary).toBeUndefined();
    expect(session.isAlive()).toBe(true);

    await session.close();
  });

  it('releases the lease at a real turn boundary without waiting for the silence grace', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-steer-boundary-'));
    dirs.push(stateDir);
    const logs: string[] = [];
    // A grace far longer than the test: only the turn-boundary path can free it.
    const session = await startSession(
      stateDir,
      logs,
      {
        ACP_FIXTURE_STEERING_OCCUPIES: '1',
        ACP_FIXTURE_STEERING_TURN_MS: '150',
      },
      10 * 60_000,
    );
    const arbiter = new RoleTurnArbiter(session);

    expect((await orphanSteeredTurn(session)).detail).toBe('startedNewTurn');
    expect(session.snapshot().readiness).toBe('running');
    // Once the steered turn is over the adapter answers prompts again; that
    // owned turn's completion is the boundary that clears the lease. The lease
    // is still held here — only the boundary, not the grace, can free it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(session.snapshot().readiness).toBe('running');
    expect((await session.submitPrompt('owner question')).outcome).toBe('completed');
    expect(logs.join('\n')).toContain('no longer holds the adapter (turn boundary)');
    expect(session.snapshot().readiness).toBe('idle');
    expect(session.snapshot().turnBoundary).toBeUndefined(); // An observed boundary ends it.
    expect(
      (
        await arbiter.tryReminder(
          'health pass',
          scheduled('sl_after'),
          () => true,
          () => true,
        )
      ).state,
    ).toBe('admitted');

    await session.close();
  });

  it('releases the lease when the session closes and when the adapter exits', async () => {
    const logs: string[] = [];
    const closeDir = mkdtempSync(join(tmpdir(), 'ours-fleet-steer-close-'));
    dirs.push(closeDir);
    const closing = await startSession(
      closeDir,
      logs,
      {
        ACP_FIXTURE_STEERING_OCCUPIES: '1',
        ACP_FIXTURE_STEERING_TURN_MS: '60000',
      },
      10 * 60_000,
    );
    expect((await orphanSteeredTurn(closing)).detail).toBe('startedNewTurn');
    expect(closing.snapshot().readiness).toBe('running');
    await closing.close();
    expect(logs.join('\n')).toContain('no longer holds the adapter (session closed)');

    const exitLogs: string[] = [];
    const exitDir = mkdtempSync(join(tmpdir(), 'ours-fleet-steer-exit-'));
    dirs.push(exitDir);
    const dying = await startSession(
      exitDir,
      exitLogs,
      {
        ACP_FIXTURE_STEERING_OCCUPIES: '1',
        ACP_FIXTURE_STEERING_TURN_MS: '60000',
      },
      10 * 60_000,
    );
    expect((await orphanSteeredTurn(dying)).detail).toBe('startedNewTurn');
    expect(dying.snapshot().readiness).toBe('running');
    process.kill(dying.pid!, 'SIGKILL');
    for (let i = 0; i < 200 && dying.isAlive(); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exitLogs.join('\n')).toContain('no longer holds the adapter (adapter exited)');
    await dying.close();
  });
});
