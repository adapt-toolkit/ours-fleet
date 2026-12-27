import { it, expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTempSupervisor } from '../src/temp-supervisor-recovery.js';
import '../src/harness/claude-code.js';
import { agentDir } from '../src/paths.js';
import { TEMP_STOP_REQUEST_FILE } from '../src/temp-lifecycle.js';
import { runTemp, SupervisorRecycleRequiredError } from '../src/runner.js';
it('replaces the worker PID after recycle without changing the logical agent argument', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-recycle-')),
    entry = join(root, 'worker.cjs'),
    record = join(root, 'attempts');
  writeFileSync(
    entry,
    `const fs=require('node:fs');const p=${JSON.stringify(record)};const first=!fs.existsSync(p);fs.appendFileSync(p,JSON.stringify({pid:process.pid,args:process.argv.slice(2)})+'\\n');process.exitCode=first?75:0;`,
  );
  try {
    await runTempSupervisor('Temporary', entry, async () => {
      throw new SupervisorRecycleRequiredError();
    });
    const rows = readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
    expect(rows).toHaveLength(2);
    expect(rows[0].pid).not.toBe(rows[1].pid);
    for (const row of rows) expect(row.args).toEqual(['_run-temp-worker', 'Temporary']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('does not replace a supervisor after an ordinary failure', async () => {
  await expect(
    runTempSupervisor('Temporary', '/unused', async () => {
      throw Error('startup failed');
    }),
  ).rejects.toThrow('startup failed');
});

it.each(['advance', 'hold', 'stop', 'operator-stop'] as const)(
  'does not replace a supervisor after exhaustion or a stop during retry (%s)',
  async scenario => {
    const home = mkdtempSync(join(tmpdir(), 'fleet-temp-retry-'));
    vi.stubEnv('OURS_FLEET_HOME', home);
    try {
      const dir = agentDir('Temporary', true);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'role.yaml'), JSON.stringify({
        name: 'Temporary', harness: 'claude-code', session: 'acp', model_chain: ['primary', 'backup'],
      }));
      let attempts = 0;
      let stopped = false;
      await runTemp('Temporary', {
        suspendOnStop: true, shouldStop: () => stopped,
        sleep: async () => {
          if (scenario === 'stop') stopped = true;
          if (scenario === 'operator-stop') writeFileSync(join(dir, TEMP_STOP_REQUEST_FILE), JSON.stringify({ reason: scenario }));
        },
      }, async () => {
        attempts++;
        const transition = scenario === 'advance' && attempts === 1;
        return {
          elapsedSecs: 1, mode: 'resume', rotated: false,
          modelRecovery: transition ? 'advance' : scenario === 'hold' ? 'hold' : undefined,
          exit: transition || attempts > 1
            ? { version: 1, class: 'clean', detail: 'closed' }
            : { version: 1, class: 'program-exit', detail: 'failed' },
        };
      });
      expect(attempts).toBe(scenario === 'advance' ? 2 : 1);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
