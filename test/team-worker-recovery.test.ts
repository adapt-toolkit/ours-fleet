import { it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaskLayouts } from '../src/application/task-layouts.js';
import { layoutRunPath } from '../src/rooms-tasks/layout-service.js';
import { createTask, startTask, getTask } from '../src/rooms-tasks/task-state.js';

it('retries an interrupted start only with proof its worker exited, without exposing process data', async () => {
  const home = mkdtempSync(join(tmpdir(), 'team-worker-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  try {
    const task = createTask({
      title: 'Test',
      start: false,
      origin: { type: 'web' },
      layout: { name: 'example', definition_hash: '0'.repeat(64) },
    });
    const started = startTask(task.task_id);
    const id = started.layout!.run_id;
    const path = layoutRunPath(id).replace(/\.json$/, '.op.json');
    const launch = vi.fn(async () => {});
    let running: any;
    class Inspect extends TaskLayouts {
      override async initializeRooms() {
        running = JSON.parse(readFileSync(path, 'utf8'));
        throw Error('interrupted');
      }
    }
    const layouts = new Inspect(undefined, { launch });
    await expect(layouts.run(started, 'start')).rejects.toThrow('interrupted');
    expect(running.worker?.pid).toBe(process.pid);
    const retry = async (worker: unknown) => {
      writeFileSync(path, JSON.stringify({ ...running, worker }));
      const read = layouts.readOperation(id);
      expect(read).not.toHaveProperty('worker');
      return layouts.launch(getTask(task.task_id), 'start');
    };
    expect((await retry(running.worker)).id).toBe(running.id);
    expect((await retry(undefined)).id).toBe(running.id);
    expect(launch).not.toHaveBeenCalled();
    const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    expect(gone.status).toBe(0);
    expect((await retry({ pid: gone.pid })).id).not.toBe(running.id);
    expect(launch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
