import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { DAY, HOUR, MIN, configure, look } from './ants-fixture.js';
import { isProblem } from '../src/ants/logs.js';
import { stateRoot } from '../src/paths.js';

afterEach(() => vi.unstubAllEnvs());
const iso = (at: number) => new Date(at).toISOString();

interface Box { id: string; service: string; project?: string; folder?: string; instance?: string; policy?: string; state?: object; restarts?: number; log?: string }
/** Answers like docker. `calls` keeps what was asked. */
function engine(boxes: Box[], journal: object[] = []) {
  const calls: string[][] = [], down = { on: false };
  const exec = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    const ok = (stdout: string) => ({ stdout, code: 0 }), box = boxes.find(item => args.includes(item.id));
    if (command === 'journalctl') return ok(journal.map(item => JSON.stringify(item)).join('\n'));
    if (down.on || (command !== 'docker' && command !== 'sh')) return { stdout: '', code: 1 };
    if (args[0] === 'ps') return ok(boxes.map(item => [item.id, item.project ?? 'ours-workspace', item.folder ?? '/srv/ours/runtime', item.service, item.instance ?? 'i1', '3.0.7'].join('\t')).join('\n'));
    if (args[0] === 'inspect') return ok(`${JSON.stringify({ Status: 'running', ExitCode: 0, OOMKilled: false, StartedAt: '2020-01-01T00:00:00Z', Health: { Status: 'healthy' }, ...box!.state })}\t${box!.restarts ?? 0}\t${box!.policy ?? 'unless-stopped'}\n`);
    return ok(box!.log ?? '');
  };
  return { exec, calls, down };
}
const client = (project: string, folder: string, entries: object[]) => {
  const root = join(stateRoot(), 'cache'), dir = join(root, 'claude-cli-nodejs', project, folder);
  vi.stubEnv('XDG_CACHE_HOME', root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.jsonl'), entries.map(item => JSON.stringify(item)).join('\n'));
};

it('tells problem lines from lines that say all is well', () => {
  for (const line of ['delivery failed', 'TypeError: x is undefined', 'connect ECONNREFUSED 127.0.0.1:1', 'Unhandled rejection', 'container is unhealthy']) expect([line, isProblem(line)]).toEqual([line, true]);
  for (const line of ['{"outcome":"succeeded","failure":null}', 'finished with 0 errors', 'every service is ready', 'no failures', 'connection timeout is 30 s']) expect([line, isProblem(line)]).toEqual([line, false]);
});

it('reads the logs of the ours containers and asks nobody while they are fine', async () => {
  await provision();
  const now = Date.now(), at = iso(now - HOUR), fine = `${at} service ready\n`;
  const box: Box = { id: 'c1', service: 'cowork', log: fine }, host = engine([box, { id: 'd1', service: 'daemon', log: fine }, { id: 'p1', service: 'prepare', policy: 'no', state: { Status: 'exited', Health: undefined } }]);
  const first = await look('ours', now, configure(), { exec: host.exec });
  expect(first).toMatchObject({ quiet: true });
  // The first look goes back some hours, the next one to where the last one was.
  const since = () => host.calls.filter(call => call[0] === 'sh').map(call => call[4]);
  expect(since()[0]).toBe(iso(now - 6 * HOUR));
  box.log = `${at} observation failed: Error: stream 17 ended\n${at}     at follow (daemon.js:12:3)\n${at}     at run (daemon.js:9:1)\n${at}     at other (x.js:1:1)\n${at} observation failed: Error: stream 18 ended\n`;
  const second = await look('ours', now + MIN, configure(), { exec: host.exec, marks: first.marks });
  expect(since().at(-1)).toBe(iso(now));
  expect(second.text).toContain('installed version 3.0.7');
  expect(second.text).toMatch(/- 2x ours-workspace cowork: observation failed: Error: stream 18 ended/);
  expect(second.text).not.toContain('workspace daemon');
  // The same problem again is nothing new, until it comes much more often.
  const again = await look('ours', now + 2 * MIN, configure(), { exec: host.exec, marks: second.marks });
  expect(again.digest).toBe(second.digest);
  box.log = box.log.repeat(6);
  expect((await look('ours', now + 2 * MIN, configure(), { exec: host.exec, marks: second.marks })).digest).not.toBe(second.digest);
});

it('keeps the first lines of a stack trace with its error, and removes credentials', async () => {
  await provision();
  const now = Date.now(), at = iso(now - MIN);
  const host = engine([{ id: 'c1', service: 'cowork', log: `${at} Error: bad answer, token=canary-value\n${at}     at follow (daemon.js:12:3)\n${at}     at run (daemon.js:9:1)\n${at}     at third (x.js:1:1)\n` }]);
  const { text } = await look('ours', now, configure(), { exec: host.exec });
  expect(text).toContain('1x ours-workspace cowork: Error: bad answer, token=[REDACTED] | at follow (daemon.js:12:3) | at run (daemon.js:9:1)');
  expect(text).not.toMatch(/canary|third/);
});

it('reports containers that are down, unhealthy, restarted or out of memory', async () => {
  await provision();
  const now = Date.now();
  const boxes: Box[] = [
    { id: 'a1', service: 'daemon', state: { Status: 'exited', ExitCode: 1 } }, { id: 'b1', service: 'messenger', state: { Health: { Status: 'unhealthy' } } },
    { id: 'c1', service: 'cowork', restarts: 2 }, { id: 'd1', service: 'telegram', state: { OOMKilled: true } },
  ], host = engine(boxes);
  const first = await look('ours', now, configure(), { exec: host.exec });
  expect(first.text).toContain('daemon: is exited with exit code 1, but should always run');
  expect(first.text).toContain('messenger: runs, but its health check fails');
  expect(first.text).toContain('telegram: was ended because it used too much memory');
  // Restarts from long ago are old news.
  expect(first.text).not.toContain('cowork');
  boxes[2]!.restarts = 5;
  expect((await look('ours', now + MIN, configure(), { exec: host.exec, marks: first.marks })).text).toContain('cowork: was restarted 3 times');
});

it('notices that the container engine is gone, but not that it was never there', async () => {
  await provision();
  const now = Date.now(), host = engine([{ id: 'a1', service: 'daemon' }]);
  const first = await look('ours', now, configure(), { exec: host.exec });
  host.down.on = true;
  expect(await look('ours', now, configure(), { exec: host.exec })).toMatchObject({ quiet: true });
  const gone = await look('ours', now + MIN, configure(), { exec: host.exec, marks: first.marks });
  expect(gone.text).toContain('docker does not answer');
  expect((await look('ours', now + 2 * MIN, configure(), { exec: host.exec, marks: gone.marks })).text).toContain('docker does not answer');
});

it('leaves containers of other software alone', async () => {
  await provision();
  const now = Date.now(), log = `${iso(now - MIN)} canary failed`;
  const host = engine([{ id: 'x1', service: 'db', project: 'shop', log }, { id: 'x2', service: 'db', project: 'ours-blog', folder: '/srv/blog', instance: '', log }, { id: 'x3', service: 'db', folder: '', log }]);
  expect(await look('ours', now, configure(), { exec: host.exec })).toMatchObject({ quiet: true });
  expect(host.calls.filter(call => call[0] === 'sh' || call[1] === 'inspect')).toEqual([]);
});

it('reads a log again from the same place when that failed', async () => {
  await provision();
  const now = Date.now(), host = engine([{ id: 'a1', service: 'daemon' }]);
  const broken = async (command: string, args: string[]) => command === 'sh' ? { stdout: '', code: 1 } : host.exec(command, args);
  const first = await look('ours', now, configure(), { exec: broken, marks: { 'log:a1': now - 2 * HOUR } });
  expect(first.text).toContain('daemon: its log cannot be read');
  expect(first.marks!['log:a1']).toBe(now - 2 * HOUR);
});

it.runIf(process.platform === 'linux')('reads what Claude Code noted about the ours tools of agents, and of nobody else', async () => {
  await provision();
  const now = Date.now(), own = stateRoot().replace(/[^A-Za-z0-9]/g, '-'), timestamp = iso(now - MIN), { exec } = engine([]);
  const broken = { error: 'the daemon returned a non-JSON response (HTTP 502)', timestamp };
  client(`${own}-agents-Reader`, 'mcp-logs-plugin-ours-network-ours', [
    broken, { error: 'Server stderr: ours: MCP server ready\n', timestamp }, { debug: 'Calling canary failed', timestamp }, { error: 'canary old', timestamp: iso(now - 2 * DAY) }]);
  client(`${own}-agents-Analyst`, 'mcp-logs-ours-fleet', [broken]);
  client(`${own}-agents-Reader`, 'mcp-logs-mail', [{ error: 'canary mail', timestamp }]);
  client('-home-me-private', 'mcp-logs-ours', [{ error: 'canary private', timestamp }]);
  const first = await look('ours', now, configure(), { exec });
  expect(first.text).toContain('- 2x ours tools: the daemon returned a non-JSON response (HTTP 502) [in Analyst, Reader]');
  expect(first.text).not.toMatch(/canary|ready/);
  expect(await look('ours', now + MIN, configure(), { exec, marks: first.marks })).toMatchObject({ quiet: true });
});

it.runIf(process.platform === 'linux')('reads everything the Fleet services print, also without a level', async () => {
  await provision();
  const now = Date.now(), __REALTIME_TIMESTAMP = String((now - MIN) * 1000), entry = { PRIORITY: '6', USER_UNIT: 'ours-fleet-web.service', __REALTIME_TIMESTAMP };
  const host = engine([], [{ ...entry, MESSAGE: 'listening' }, { ...entry, MESSAGE: 'TypeError: cannot read x' }, { ...entry, MESSAGE: [...Buffer.from('request 7 failed')] }, { ...entry, PRIORITY: '4', USER_UNIT: 'ours-fleet.service', MESSAGE: 'left-over process 12' },
    { ...entry, PRIORITY: '4', MESSAGE: "pw.conf: can't load config client-rt.conf: No such file" }]);
  const { text, marks } = await look('fleet', now, configure(), { exec: host.exec });
  for (const line of ['1x ours-fleet-web: TypeError: cannot read x', '1x ours-fleet-web: request 7 failed', '1x ours-fleet: left-over process 12']) expect(text).toContain(line);
  expect(text).not.toMatch(/listening|pw\.conf/);
  expect(marks!['journal:']).toBe(now);
  expect((await look('fleet', now, configure(), { exec: async () => ({ stdout: '', code: 1 }), marks: { 'journal:': now - HOUR } })).marks!['journal:']).toBe(now - HOUR);
});

it('reads new lines of Fleet\'s log files and of the Codex server', async () => {
  await provision();
  const codex = join(stateRoot(), 'codex'), server = join(codex, 'app-server-daemon', 'daemon.stderr.log'), own = join(stateRoot(), 'logs', 'fleet.log'), { exec } = engine([]), now = Date.now();
  vi.stubEnv('CODEX_HOME', codex);
  for (const path of [server, own]) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'canary failed long ago\n'); }
  const first = await look('fleet', now, configure(), { exec });
  expect(first).toMatchObject({ quiet: true });
  appendFileSync(server, '{"stage":"installer_run","outcome":"succeeded","failure":null}\n\x1b[31mERROR\x1b[0m failed to refresh models\n');
  appendFileSync(own, 'web: start failed\n');
  const { text } = await look('fleet', now + MIN, configure(), { exec, marks: first.marks });
  expect(text).toContain('1x codex daemon: ERROR failed to refresh models');
  expect(text).toContain('1x fleet: web: start failed');
  expect(text).not.toMatch(/canary|succeeded/);
});
