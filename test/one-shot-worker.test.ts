import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn(), real: undefined as unknown as typeof import('node:child_process') }));
vi.mock('node:child_process', async original => {
  io.real = await original<typeof import('node:child_process')>();
  return { ...io.real, spawn: io.spawn, execFile: io.execFile };
});
import type { Exec } from '../src/exec.js';
import { launchFleetWorker, removeFinishedLaunchdWorkers } from '../src/rooms-tasks/external-worker.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'one-shot-worker-'));
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  vi.stubEnv('OURS_FLEET_SUPERVISOR', 'launchd');
  vi.stubEnv('OURS_FLEET_HOME', dir);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('launching a worker on macOS', () => {
  it('starts one detached process and submits no launchd job', async () => {
    vi.stubEnv('UNRELATED_SECRET', 'hidden');
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    io.spawn.mockImplementation(() => { queueMicrotask(() => child.emit('spawn')); return child; });

    await launchFleetWorker(['task', '_layout', 'example', 'start'], 'task-layout-example', '/config', '/cli');

    expect(io.execFile).not.toHaveBeenCalled();
    expect(io.spawn).toHaveBeenCalledOnce();
    const [command, args, options] = io.spawn.mock.calls[0];
    expect([command, args]).toEqual([process.execPath, ['/cli', 'task', '_layout', 'example', 'start', '-c', '/config']]);
    expect(options).toMatchObject({ detached: true, stdio: 'ignore',
      env: { OURS_FLEET_EXTERNAL_WORKER: 'task-layout-example', OURS_FLEET_HOME: dir } });
    expect(options.env).not.toHaveProperty('UNRELATED_SECRET');
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it('runs a failing worker exactly once', async () => {
    io.spawn.mockImplementation(io.real.spawn);
    const marker = join(dir, 'runs'), cli = join(dir, 'worker.mjs');
    writeFileSync(cli, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(marker)}, 'run\\n'); process.exit(1);`);
    await launchFleetWorker([], 'task-layout-example', undefined, cli);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), 10_000);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(readFileSync(marker, 'utf8')).toBe('run\n');
  });
});

describe('removing worker jobs an older release left in launchd', () => {
  const LAYOUT = 'network.ours.fleet.task-layout-0myabc.1a2b3c4d';
  /** `launchctl print` of a submitted job, with the arguments the older release passed. */
  const job = (operation: string, home: string, state = 'not running') => [
    'gui/501/label = {', `\tstate = ${state}`, '\tprogram = /usr/bin/env', '\targuments = {',
    '\t\t/usr/bin/env', '\t\tHOME=/Users/someone', `\t\tOURS_FLEET_HOME=${home}`,
    `\t\tOURS_FLEET_EXTERNAL_WORKER=${operation}`, '\t\t/usr/local/bin/node', '\t}', '}',
  ].join('\n');
  function launchd(list: string, jobs: Record<string, string>) {
    const removed: string[] = [];
    const exec: Exec = async (_cmd, args) => {
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
      if (args[0] === 'list') return ok('PID\tStatus\tLabel\n' + list);
      if (args[0] === 'remove') { removed.push(args[1]); return ok(''); }
      const found = jobs[args[1].split('/').pop()!];
      return found ? ok(found) : { code: 1, stdout: '', stderr: 'Operation not permitted' };
    };
    return { exec, removed };
  }

  it('removes a finished job of this Fleet home', async () => {
    const { exec, removed } = launchd(`-\t0\t${LAYOUT}\n`, { [LAYOUT]: job('task-layout-0myabc', dir) });
    expect(await removeFinishedLaunchdWorkers(exec)).toEqual([LAYOUT]);
    expect(removed).toEqual([LAYOUT]);
  });

  it.each([
    ['a running job', `4711\t0\t${LAYOUT}\n`, LAYOUT, job('task-layout-0myabc', '__HOME__', 'running')],
    ['a job that started again after the listing', `-\t0\t${LAYOUT}\n`, LAYOUT, job('task-layout-0myabc', '__HOME__', 'running')],
    ['a job of another Fleet home', `-\t0\t${LAYOUT}\n`, LAYOUT, job('task-layout-0myabc', '/Users/other')],
    ['a job that is not a Fleet worker', `-\t0\t${LAYOUT}\n`, LAYOUT, job('something-else', '__HOME__')],
    ['a job that cannot be inspected', `-\t0\t${LAYOUT}\n`, 'none', ''],
    ['the Fleet services', '-\t0\tnetwork.ours.fleet\n-\t0\tnetwork.ours.fleet.web\n-\t0\tnetwork.ours.fleet.watchdogs\n'
      + '-\t0\tnetwork.ours.fleet.temp.agent\n', 'network.ours.fleet.web', job('web', '__HOME__')],
  ])('leaves %s alone', async (_what, list, label, printed) => {
    const { exec, removed } = launchd(list, { [label]: printed.replace('__HOME__', dir) });
    expect(await removeFinishedLaunchdWorkers(exec)).toEqual([]);
    expect(removed).toEqual([]);
  });
});
