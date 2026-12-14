import { expect, it, vi } from 'vitest';
import { linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodexDaemonRecovery, type CodexDaemonGrant, type CodexDaemonOptions } from '../src/native-codex-daemon.js';
import { withCodex } from '../src/native-codex-wake.js';

const home = '/private/codex-profile';
const socket = `${home}/app-server-control/app-server-control.sock`;
function fixture(run?: CodexDaemonOptions['run']) {
  let grant: CodexDaemonGrant | undefined = { grant: 'g1', codexSocket: socket, codexHome: home };
  let now = 0;
  const calls: Parameters<NonNullable<CodexDaemonOptions['run']>>[] = [];
  const recovery = new CodexDaemonRecovery({ home, platform: 'linux', authorization: () => grant, now: () => now,
    run: async (...args) => { calls.push(args); return run?.(...args); } });
  return { recovery, calls, grant: (next: CodexDaemonGrant | undefined) => { grant = next; }, at: (next: number) => { now = next; } };
}
const missing = { code: 'ENOENT', codexSocket: socket }, refused = { code: 'ECONNREFUSED', codexSocket: socket };

it('starts only the same-profile default daemon with a bounded public command', async () => {
  const f = fixture();
  expect(await f.recovery.recover(missing)).toBe(true);
  expect(f.calls).toHaveLength(1);
  const [command, args, options] = f.calls[0]!;
  expect([command, args]).toEqual(['codex', ['app-server', 'daemon', 'start']]);
  expect(options).toMatchObject({ timeout: 30_000, killSignal: 'SIGKILL', env: { CODEX_HOME: home } });
  expect(options.signal.aborted).toBe(false);
});

it('backs off failed starts from thirty seconds to ten minutes and resets after a successful discovery', async () => {
  const f = fixture(async () => { throw Error('start failed'); });
  let at = 0;
  for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
    f.at(at); await f.recovery.recover(refused);
    const count = f.calls.length;
    f.at(at + delay - 1); await f.recovery.recover(missing);
    expect(f.calls.length).toBe(count);
    at += delay;
  }
  expect(f.calls).toHaveLength(7);
  f.recovery.connected();
  await f.recovery.recover(missing);
  expect(f.calls).toHaveLength(8);
});

it('serializes attempts and allows recovery after a failed start', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(async () => gate);
  const first = f.recovery.recover(refused);
  await Promise.resolve();
  expect(await f.recovery.recover(missing)).toBe(false);
  expect(f.calls).toHaveLength(1);
  release(); expect(await first).toBe(true);
});

it('never starts without the original explicit default grant, on custom/legacy sockets or for other failures', async () => {
  for (const grant of [undefined, { grant: 'g1', codexSocket: socket },
    { grant: 'g1', codexSocket: '/private/custom.sock', codexHome: home },
    { grant: 'new', codexSocket: socket, codexHome: home },
    { grant: 'g1', codexSocket: socket, codexHome: '/other-profile' }]) {
    const f = fixture(); f.grant(grant);
    expect(await f.recovery.recover(missing)).toBe(false);
    expect(await f.recovery.start()).toBe(false);
    expect(f.calls).toEqual([]);
  }
  for (const error of [{ code: 'EACCES' }, Error('initialize timed out'), { code: 'EPROTO' },
    { code: 'ENOENT', path: '/unrelated/metadata' }, { code: 'ECONNREFUSED', codexSocket: '/another/socket' }]) {
    const f = fixture(); expect(await f.recovery.recover(error)).toBe(false); expect(f.calls).toEqual([]);
  }
});

it('honors stop and revocation without stopping the shared provider daemon', async () => {
  vi.useFakeTimers();
  try {
    let aborted = false;
    const f = fixture(async (_cmd, _args, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    }));
    const pending = f.recovery.recover(missing);
    await Promise.resolve();
    expect(f.calls).toHaveLength(1);
    f.grant(undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toBe(false);
    expect(aborted).toBe(true);
    expect(f.calls.map(c => c[1])).toEqual([['app-server', 'daemon', 'start']]);
    const stopped = fixture(); const controller = new AbortController(); controller.abort();
    expect(await stopped.recovery.recover(refused, controller.signal)).toBe(false);
    expect(stopped.calls).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('does not perform Linux daemon recovery on another platform', async () => {
  const run = vi.fn(async () => {});
  const recovery = new CodexDaemonRecovery({ authorization: () => ({ grant: 'g', codexSocket: socket, codexHome: home }), home, platform: 'darwin', run });
  expect(await recovery.start()).toBe(false); expect(await recovery.recover(missing)).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== 'linux')('recognizes actual absent and refused sockets from the public provider transport', async () => {
  const home = mkdtempSync(join(process.env.OURS_FLEET_SOCKET_ROOT ?? tmpdir(), 'cd-'));
  const socket = join(home, 'app-server-control', 'app-server-control.sock');
  const run = vi.fn(async () => {});
  const recovery = new CodexDaemonRecovery({ home, authorization: () => ({ grant: 'g', codexSocket: socket, codexHome: home }), run });
  const read = () => withCodex(socket, async () => []);
  const server = createServer();
  try {
    const absent = await read().catch(error => error);
    expect(absent).toMatchObject({ code: 'ENOENT' });
    expect(await recovery.recover(absent)).toBe(true);
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    const bound = join(home, 'bound.sock');
    server.listen(bound); await once(server, 'listening');
    // Keep a socket inode after its listener stops, as after an interrupted daemon, without spawning a provider.
    linkSync(bound, socket);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    const refused = await read().catch(error => error);
    expect(refused).toMatchObject({ code: 'ECONNREFUSED' });
    recovery.connected();
    expect(await recovery.recover(refused)).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  } finally { server.close(); rmSync(home, { recursive: true, force: true }); }
});
