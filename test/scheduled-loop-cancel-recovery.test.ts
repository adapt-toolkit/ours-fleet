import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { ReminderStore } from '../src/reminders/store.js';
import { ReminderManager } from '../src/reminders/manager.js';
import { AcpSession } from '../src/session/acp.js';
import { RoleTurnArbiter } from '../src/session/arbiter.js';
import { ACP_CANCEL_DEADLINE_EXCEEDED } from '../src/session/types.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-agent.mjs');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Unified schedule cancellation over ACP', () => {
  it.each([false, true])(
    'releases admission after cancellation even if the adapter ignores it (%s)',
    async (stubborn) => {
      const stateDir = mkdtempSync(join(tmpdir(), 'ours-fleet-loop-acp-'));
      dirs.push(stateDir);
      const logs: string[] = [];
      const session = await AcpSession.start({
        name: 'Coordinator',
        argv: [process.execPath, fixture],
        cwd: stateDir,
        env: {},
        stateDir,
        mode: 'fresh',
        permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
        log: (line) => logs.push(line),
        cancelGraceMs: 150,
        cancelTerminateGraceMs: 150,
      });
      const arbiter = new RoleTurnArbiter(session);
      let clock = Date.parse('2027-01-01T00:00Z');
      const now = () => clock;
      const store = new ReminderStore(
        stateDir,
        {
          role: 'Coordinator',
          instance: 'i',
          cid: 'F'.repeat(64),
          action: 'a',
          lifetime: 'temporary',
        },
        now,
      );
      store.create('test', {
        title: stubborn ? 'stubborn block 60000' : 'block 60000',
        note: 'private note',
        rule: { kind: 'interval', interval_ms: 60000 },
      });
      const manager = new ReminderManager('Coordinator', store, arbiter, {
        now,
        setTimer: () => 0,
        clearTimer: () => {},
        log: (line) => logs.push(line),
      });
      try {
        clock += 60000;
        manager.start();
        await manager.poll();
        for (let i = 0; i < 100 && session.snapshot().readiness !== 'running'; i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(session.snapshot().readiness).toBe('running');
        const event = store.list().reminders[0]!.event!;
        expect(store.inspect(event.id).event.state).toBe('dispatched');
        await arbiter.interrupt('local-console');
        for (let i = 0; i < 200 && !store.inspect(event.id).event.turn_outcome; i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(store.inspect(event.id).event.turn_outcome).toMatch(
          stubborn ? /failed|cancelled/ : /cancelled/,
        );
        expect(store.list().reminders[0]!.due_at).toBe(new Date(clock + 60000).toISOString());
        if (stubborn) {
          for (let i = 0; i < 200 && session.exitResult() === null; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          expect(session.isAlive()).toBe(false);
          expect(session.exitResult()?.detail).toContain(ACP_CANCEL_DEADLINE_EXCEEDED);
        } else expect(session.isAlive()).toBe(true);
        const attempt = await arbiter.tryReminder(
          'future work',
          { kind: 'self-reminder', eventId: 'late', reminderId: 'x', revision: 1 },
          () => true,
          () => true,
        );
        expect(attempt.state).toBe(stubborn ? 'unavailable' : 'admitted');
        if (attempt.state === 'admitted') await attempt.queued.completion;
        expect(logs.join(' ')).not.toContain('private note');
      } finally {
        manager.stop();
        await session.close();
      }
    },
  );
});
