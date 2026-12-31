import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const launch = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: launch,
}));

import type { Exec } from '../../src/exec.js';
import { startWorkspaceTunnel, tunnelDirection, type TunnelInspection } from '../../src/web/workspace-tunnel.js';
import { stateRoot } from '../../src/paths.js';

let dir: string;
let stop: (() => Promise<void>) | undefined;
const currentConnector: Exec = async () => ({code:0,stdout:'cloudflared version 2026.10.2 (built fixture)',stderr:''});
const origin = 'https://fixture.ours-tunnel.com', port = 49271, metrics = 40001;
const rule = (service: string, hostname = 'fixture.ours-tunnel.com') => ({ hostname, service });
const settings = (ingress: unknown[], extra = {}) => ({ version: 1, config: { ingress, 'warp-routing': {}, originRequest: {}, ...extra } });
const own = settings([rule(`http://127.0.0.1:${port}`), rule('http_status:404')]);
let reported: unknown;
const inspection: TunnelInspection = { port: async () => metrics, read: async () => reported };
const running = (pid = 12345) => { const child = failedChild(); Object.assign(child, { pid }); vi.mocked(child.kill).mockImplementation(signal => { child.emit('exit', null, signal); child.emit('close', null, signal); return true; }); return child; };
const start = async (exec: Exec = currentConnector) => { const tunnel = await startWorkspaceTunnel(origin, port, exec, inspection); stop = () => tunnel.close(); return tunnel; };
const failedChild = () => Object.assign(new EventEmitter(), {
  pid: undefined, exitCode: null, signalCode: null, kill: vi.fn(() => false),
}) as unknown as ChildProcess;

beforeEach(() => {
  vi.useFakeTimers();
  launch.mockReset(); reported = own;
  dir = mkdtempSync(join(tmpdir(), 'workspace-tunnel-'));
  vi.stubEnv('OURS_FLEET_HOME', dir);
  const workspace = join(stateRoot(), 'workspace');
  mkdirSync(workspace, { recursive: true });
  const tokenFile = join(workspace, 'connector');
  writeFileSync(tokenFile, 'fixture-connector', { mode: 0o600 });
  writeFileSync(join(workspace, 'tunnel.json'), JSON.stringify({ origin, tokenFile }));
});

afterEach(async () => {
  const closing = stop?.();
  await vi.runAllTimersAsync();
  await closing;
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('handles repeated spawn errors and schedules only one retry per child', async () => {
  const first = failedChild(), second = failedChild();
  launch.mockReturnValueOnce(first).mockReturnValueOnce(second);
  await start(currentConnector);
  const missing = Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' });
  first.emit('error', missing);
  expect(() => first.emit('error', missing)).not.toThrow();
  first.emit('close', -2, null);
  expect(launch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenLastCalledWith('cloudflared', [
    'tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${metrics}`, 'run', '--token-file', join(stateRoot(), 'workspace', 'connector'),
  ], { stdio: 'ignore' });
  await stop!();
  second.emit('error', missing);
  second.emit('close', -2, null);
  await vi.advanceTimersByTimeAsync(30000);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(second.kill).not.toHaveBeenCalled();
});

it('stops before a pending failed spawn reports its error without signalling a nonexistent process', async () => {
  const child = failedChild();
  launch.mockReturnValue(child);
  await start(currentConnector);
  const closing = stop!();
  child.emit('error', Object.assign(new Error('spawn cloudflared ENOENT'), { code: 'ENOENT' }));
  child.emit('close', -2, null);
  await vi.advanceTimersByTimeAsync(5000);
  await closing;
  expect(child.kill).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('closes a real missing-executable spawn promptly without leaving retry work', () => {
  const module = pathToFileURL(resolve('dist/web/workspace-tunnel.js')).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { startWorkspaceTunnel } from ${JSON.stringify(module)};
    // A verified connector that disappears before spawn: the real spawn fails with ENOENT.
    const { close: stop } = await startWorkspaceTunnel(${JSON.stringify(origin)}, 49271, async () => ({ code: 0, stdout: 'cloudflared version 2026.10.2', stderr: '' }));
    const started = performance.now();
    await stop();
    await new Promise(resolve => setTimeout(resolve, 25));
    console.log(JSON.stringify({ elapsed: performance.now() - started }));
  `], { env: { ...process.env, PATH: dir }, encoding: 'utf8', timeout: 10000 });
  expect(JSON.parse(output).elapsed).toBeLessThan(2000);
}, 15000);

it.each([
  ['missing', null, /cloudflared could not be verified \(not found\).*2026\.10\.2 or later.*emudhra-certificate-compromise.*update-cloudflared/],
  ['unsafe', 'cloudflared version 2026.7.2 (built 2026-07-15-1200 UTC)', /cloudflared version 2026\.7\.2 is not permitted/],
])('refuses a real %s connector on PATH before starting it or scheduling retries', (_, version, refusal) => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  if (version) writeFileSync(join(bin, 'cloudflared'), `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version}"; else touch "$0.ran"; fi\n`, { mode: 0o700 });
  const module = pathToFileURL(resolve('dist/web/workspace-tunnel.js')).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { startWorkspaceTunnel } from ${JSON.stringify(module)};
    try { await startWorkspaceTunnel(${JSON.stringify(origin)}, 49271); process.exitCode=2; }
    catch(error) { console.log(error.message); }
  `], { env: { ...process.env, PATH: bin }, encoding:'utf8',timeout:10000 });
  expect(output).toMatch(refusal);
  expect(existsSync(join(bin, 'cloudflared.ran'))).toBe(false);
},15000);

it.each([
  [{ code: 0, stdout: 'cloudflared version 2026.7.2' }, /cloudflared version 2026\.7\.2 is not permitted/],
  [{ code: 0, stdout: 'cloudflared version 2026.10.2-rc.1' }, /cloudflared with an unrecognized version is not permitted/],
  [{ code: 1, stdout: '' }, /cloudflared could not be verified \(version check failed\)/],
])('rejects an installed unsafe or unverifiable connector %j without spawning a tunnel', async (result, found) => {
  const refusal = startWorkspaceTunnel(origin, port, async () => ({ ...result, stderr: '' }));
  await expect(refusal).rejects.toThrow(found);
  await expect(refusal).rejects.toThrow(/2026\.10\.2 or later.*emudhra-certificate-compromise.*update-cloudflared/);
  expect(launch).not.toHaveBeenCalled();
});

it('rechecks before reconnecting, keeps refusing a downgraded connector and resumes once it is upgraded', async () => {
  const unsafe = { code: 0, stdout: 'cloudflared version 2026.7.2', stderr: '' };
  const exec = vi.fn<Exec>().mockResolvedValueOnce({ code: 0, stdout: 'cloudflared version 2026.10.2', stderr: '' })
    .mockResolvedValueOnce(unsafe).mockResolvedValueOnce(unsafe)
    .mockResolvedValue({ code: 0, stdout: 'cloudflared version 2026.10.3', stderr: '' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const first = failedChild(), second = failedChild();
  launch.mockReturnValueOnce(first).mockReturnValueOnce(second);
  await start(exec);
  first.emit('exit', 1, null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(exec).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/cloudflared version 2026\.7\.2 is not permitted.*emudhra-certificate-compromise/));
  expect(vi.getTimerCount()).toBe(1);
  // The same refusal is not logged again on every retry.
  await vi.advanceTimersByTimeAsync(2000);
  expect(exec).toHaveBeenCalledTimes(3);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4000);
  expect(exec).toHaveBeenCalledTimes(4);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenLastCalledWith('cloudflared', ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${metrics}`, 'run', '--token-file', join(stateRoot(), 'workspace', 'connector')], { stdio: 'ignore' });
  log.mockRestore();
});

it('stopping during a pending reconnect check never starts the connector', async () => {
  let release!: (value: { code: number; stdout: string; stderr: string }) => void;
  const exec = vi.fn<Exec>().mockResolvedValueOnce({ code: 0, stdout: 'cloudflared version 2026.10.2', stderr: '' })
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const child = failedChild();
  launch.mockReturnValue(child);
  await start(exec);
  child.emit('exit', 1, null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(exec).toHaveBeenCalledTimes(2);
  await stop!();
  release({ code: 0, stdout: 'cloudflared version 2026.10.2', stderr: '' });
  await vi.advanceTimersByTimeAsync(30000);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('stopping while a refused connector waits for its retry clears the retry', async () => {
  const exec = vi.fn<Exec>().mockResolvedValueOnce({ code: 0, stdout: 'cloudflared version 2026.10.2', stderr: '' })
    .mockResolvedValue({ code: 127, stdout: '', stderr: '' });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const child = failedChild();
  launch.mockReturnValue(child);
  await start(exec);
  child.emit('exit', 1, null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/cloudflared could not be verified \(not found\)/));
  expect(vi.getTimerCount()).toBe(1);
  await stop!();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(30000);
  expect(exec).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

it('waits for a running child to close and never retries after shutdown', async () => {
  const child = failedChild();
  Object.assign(child, { pid: 12345 });
  vi.mocked(child.kill).mockImplementation(() => {
    child.emit('exit', null, 'SIGTERM');
    child.emit('close', null, 'SIGTERM');
    return true;
  });
  launch.mockReturnValue(child);
  await start(currentConnector);
  await stop!();
  child.emit('error', new Error('late child error'));
  await vi.advanceTimersByTimeAsync(30000);
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(launch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('accepts only settings that lead to this workspace\'s own address', () => {
  const check = (value: unknown) => tunnelDirection(value, 'fixture.ours-tunnel.com', port);
  for (const value of [own, settings([]), settings([rule('http_status:503', '')]), { version: -1, config: {} }]) expect(check(value)).toEqual({ state: 'own' });
  const elsewhere = { state: 'elsewhere', reason: 'it leads to another address on this computer or network' };
  for (const service of ['http://127.0.0.1:49272', 'http://localhost:49271', 'https://127.0.0.1:49271', 'http://127.0.0.1:49271/x', 'tcp://127.0.0.1:49271', 'ssh://localhost:22', 'unix:/run/docker.sock', 'http://192.168.1.1', 'hello_world', 'bastion', 'socks-proxy', '', undefined])
    expect(check(settings([rule(`http://127.0.0.1:${port}`), { hostname: 'fixture.ours-tunnel.com', service }])), String(service)).toEqual(elsewhere);
  expect(check(settings([rule(`http://127.0.0.1:${port}`, 'other.example')]))).toEqual(elsewhere);
  expect(check(settings([null]))).toEqual(elsewhere);
  expect(check(settings([rule(`http://127.0.0.1:${port}`)], { 'warp-routing': { enabled: true } }))).toEqual({ state: 'elsewhere', reason: 'it opens a private network route' });
  for (const value of [undefined, null, {}, { config: 'x' }, settings('x' as never)]) expect(check(value)).toEqual({ state: 'unknown' });
});

it('stops the connector within a second of being led elsewhere and does not start it again by itself', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {}), child = running(), next = running(12346);
  launch.mockReturnValueOnce(child).mockReturnValueOnce(next);
  const tunnel = await start();
  await vi.advanceTimersByTimeAsync(60_000); expect(child.kill).not.toHaveBeenCalled();
  reported = settings([rule('http://127.0.0.1:5432')]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(vi.mocked(child.kill).mock.calls).toEqual([['SIGKILL']]);
  expect(log.mock.calls).toEqual([[expect.stringContaining('it leads to another address')]]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(launch).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  // Only a request from this computer opens it again, and it is watched like the first.
  tunnel.reopen(); await vi.advanceTimersByTimeAsync(0); expect(launch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(300); expect(next.kill).toHaveBeenCalledWith('SIGKILL');
  log.mockRestore();
});

it('keeps the tunnel through a long failure to look, recovers by itself and still stops a real diversion', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {}), child = running();
  const read = vi.spyOn(inspection, 'read'); launch.mockReturnValue(child); await start();
  await vi.advanceTimersByTimeAsync(20_000);
  read.mockRejectedValue(new Error('The operation was aborted due to timeout'));
  await vi.advanceTimersByTimeAsync(600_000);
  read.mockResolvedValue({ unexpected: 'format' }); await vi.advanceTimersByTimeAsync(600_000);
  expect(child.kill).not.toHaveBeenCalled(); expect(launch).toHaveBeenCalledTimes(1);
  expect(log.mock.calls).toEqual([[expect.stringContaining('cannot be checked')]]);
  read.mockResolvedValue(own); await vi.advanceTimersByTimeAsync(5_000);
  expect(log.mock.calls.at(-1)).toEqual(['Workspace tunnel settings can be checked again.']); expect(child.kill).not.toHaveBeenCalled();
  read.mockResolvedValue(settings([rule('ssh://localhost:22')])); await vi.advanceTimersByTimeAsync(1_000);
  expect(vi.mocked(child.kill).mock.calls).toEqual([['SIGKILL']]);
  read.mockRestore(); log.mockRestore();
});

it('lets setup correct an earlier address without ending the tunnel for good', async () => {
  const child = running(), next = running(12346); launch.mockReturnValueOnce(child).mockReturnValueOnce(next);
  reported = settings([rule('http://127.0.0.1:49999')]);
  const tunnel = await start(); tunnel.reopen();
  await vi.advanceTimersByTimeAsync(300); expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  reported = own; await vi.advanceTimersByTimeAsync(5_000);
  expect(launch).toHaveBeenCalledTimes(2); expect(next.kill).not.toHaveBeenCalled();
});
