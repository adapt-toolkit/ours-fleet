import { appendFileSync, chmodSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { provision } from './agent-chat-fixture.js';
import { DAY, HOUR, MIN, configure, look, named } from './ants-fixture.js';
import { isProblem } from '../src/ants/logs.js';
import { runRound } from '../src/ants/rounds.js';
import { readState } from '../src/ants/state.js';
import { agentDir, stateRoot } from '../src/paths.js';

afterEach(() => vi.unstubAllEnvs());
const iso = (at: number) => new Date(at).toISOString();

interface Box { id: string; service: string; project?: string; folder?: string; instance?: string; root?: string; unreadable?: boolean; policy?: string; state?: object; restarts?: number; log?: string }
/** Answers like docker. `calls` keeps what was asked. */
function engine(boxes: Box[], journal: object[] = []) {
  const calls: string[][] = [], down = { on: false };
  const exec = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    const ok = (stdout: string) => ({ stdout, code: 0 }), box = boxes.find(item => args.includes(item.id));
    if (command === 'journalctl') return ok(journal.map(item => JSON.stringify(item)).join('\n'));
    if (down.on || (command !== 'docker' && command !== 'sh')) return { stdout: '', code: 1 };
    if (args[0] === 'ps') return ok(boxes.map(item => [item.id, item.project ?? 'ours-workspace', item.folder ?? '/srv/ours/runtime', item.service, item.instance ?? 'i1', '3.0.7', item.root ?? '/srv/ours'].join('\t')).join('\n'));
    if (args[0] === 'inspect') return box!.unreadable ? { stdout: '', code: 1 } : ok(`${JSON.stringify({ Status: 'running', ExitCode: 0, OOMKilled: false, StartedAt: '2020-01-01T00:00:00Z', Health: { Status: 'healthy' }, ...box!.state })}\t${box!.restarts ?? 0}\t${box!.policy ?? 'unless-stopped'}\n`);
    return ok(box!.log ?? '');
  };
  return { exec, calls, down };
}
/** What Claude Code notes about a tool server in the work folder of an agent. */
const slug = (folder: string) => folder.replace(/[^A-Za-z0-9]/g, '-');
function client(agent: string, server: string, entries: object[], project = join(stateRoot(), 'work', agent)) {
  const root = join(stateRoot(), 'cache'), dir = join(root, 'claude-cli-nodejs', slug(project), `mcp-logs-${server}`), file = join(dir, 'a.jsonl');
  vi.stubEnv('XDG_CACHE_HOME', root);
  mkdirSync(dir, { recursive: true });
  if (agent && project !== agentDir(agent)) { mkdirSync(project, { recursive: true }); writeFileSync(join(agentDir(agent), '.cwd'), project); }
  writeFileSync(file, entries.map(item => `${JSON.stringify(item)}\n`).join(''));
  return file;
}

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

it('notices once that containers are gone', async () => {
  await provision();
  const now = Date.now(), boxes: Box[] = [{ id: 'a1', service: 'daemon' }, { id: 'b1', service: 'cowork' }], host = engine(boxes);
  const first = await look('ours', now, configure(), { exec: host.exec });
  boxes.length = 0;
  const second = await look('ours', now, configure(), { exec: host.exec, marks: first.marks });
  expect(second.text).toContain('docker has 0 ours containers, it had 2 at the last look');
  expect(await look('ours', now, configure(), { exec: host.exec, marks: second.marks })).toMatchObject({ quiet: true });
});

it('leaves containers of other software alone', async () => {
  await provision();
  const now = Date.now(), log = `${iso(now - MIN)} canary failed`;
  const blog = { project: 'ours-blog', folder: '/srv/blog/runtime', instance: '', root: '', log };
  const host = engine([{ id: 'x1', service: 'db', project: 'shop', log }, { ...blog, id: 'x2', service: 'db' }, { ...blog, id: 'x3', service: 'daemon' }, { id: 'x4', service: 'daemon', folder: '', log },
    { id: 'x5', service: 'daemon', root: '/srv/other', log }, { id: 'x6', service: 'daemon', instance: '', log }]);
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
  const now = Date.now(), timestamp = iso(now - MIN), { exec } = engine([]);
  const broken = { error: 'the daemon returned a non-JSON response (HTTP 502)', timestamp };
  client('Reader', 'plugin-ours-network-ours', [
    broken, { error: 'Server stderr: ours: MCP server ready\n', timestamp }, { debug: 'Calling canary failed', timestamp }, { error: 'canary old', timestamp: iso(now - 2 * DAY) }]);
  client('Analyst', 'ours-fleet', [broken], agentDir('Analyst'));
  const canary = [{ error: 'canary failed', timestamp }];
  client('Reader', 'mail', canary);
  client('Reader', 'plugin-ours-other', canary);
  for (const project of ['/home/me/private', `${stateRoot()}-backup`, join(stateRoot(), 'work', 'Reader-old')]) client('', 'ours', canary, project);
  const linked = client('Reader', 'ours', []), foreign = join(stateRoot(), 'foreign.jsonl');
  writeFileSync(foreign, JSON.stringify(canary[0]));
  symlinkSync(foreign, join(linked, '..', 'b.jsonl'));
  const first = await look('ours', now, configure(), { exec });
  expect(first.text).toContain('- 2x ours tools: the daemon returned a non-JSON response (HTTP 502) [in Analyst, Reader]');
  expect(first.text).not.toMatch(/canary|ready/);
  expect(await look('ours', now + MIN, configure(), { exec, marks: first.marks })).toMatchObject({ quiet: true });
});

it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('loses no note of Claude Code that is unfinished or cannot be read', async () => {
  await provision();
  const { exec } = engine([]), now = Date.now(), note = (error: string, at: number) => JSON.stringify({ error, timestamp: iso(at) }), path = client('Reader', 'ours', []);
  let marks: Record<string, number> | undefined;
  const next = async () => { const found = await look('ours', Date.now(), configure(), { exec, ...(marks ? { marks } : {}) }); marks = found.marks; return found.text; };
  const first = note('first failed', now);
  writeFileSync(path, first.slice(0, 20));
  expect(await next()).toBe('');
  appendFileSync(path, `${first.slice(20)}\n`);
  expect(await next()).toContain('1x ours tools: first failed');
  expect(await next()).toBe('');
  // One that was never read, and one that was.
  const other = client('Reader', 'ours-fleet', []);
  writeFileSync(other, `${note('second failed', Date.now())}\n`);
  appendFileSync(path, `${note('third failed', Date.now())}\n`);
  for (const file of [path, other]) chmodSync(file, 0);
  expect(await next()).toContain('Reader: what Claude Code noted about its ours tools cannot be read');
  for (const file of [path, other]) chmodSync(file, 0o600);
  const both = await next();
  expect([both.includes('second failed'), both.includes('third failed'), both.includes('first failed')]).toEqual([true, true, false]);
});

it('reads a new file whose time lags behind the clock', async () => {
  await provision();
  const { exec } = engine([]), last = 1_800_000_000_000, note = (at: number) => ({ error: `note of ${at - last} failed`, timestamp: iso(at) });
  const path = client('Reader', 'ours', [note(last - HOUR), note(last + 1)]);
  utimesSync(path, new Date(last - 1), new Date(last - 1));
  const first = await look('ours', last + MIN, configure(), { exec, marks: { 'client:': last } });
  expect(first.text).toContain('note of 1 failed');
  expect(first.text).not.toContain(`note of -${HOUR}`);
  expect(await look('ours', last + 2 * MIN, configure(), { exec, marks: first.marks })).toMatchObject({ quiet: true });
});

it('does not follow a link in place of Claude Code\'s folder', async () => {
  await provision();
  const { exec } = engine([]), now = Date.now(), file = client('Reader', 'ours', [{ error: 'canary failed', timestamp: iso(now - MIN) }]), folder = join(file, '..', '..', '..');
  renameSync(folder, `${folder}-moved`);
  symlinkSync(`${folder}-moved`, folder);
  expect(await look('ours', now, configure(), { exec })).toMatchObject({ quiet: true });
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

it('takes an older installation by its record', async () => {
  await provision();
  const now = Date.now(), root = join(stateRoot(), 'older'), folder = join(root, 'runtime'), box = { id: 'a1', service: 'daemon', folder, instance: '', root: '', log: `${iso(now - MIN)} delivery failed` };
  const record = { schema: 2, instanceId: 'i1', project: 'ours-workspace', workDir: folder, services: ['daemon'] }, host = engine([box]);
  mkdirSync(root, { recursive: true });
  for (const [change, found] of [[{}, true], [{ project: 'ours-other' }, false], [{ workDir: '/elsewhere' }, false], [{ services: ['cowork'] }, false]] as const) {
    writeFileSync(join(root, 'installation.json'), JSON.stringify({ ...record, ...change }));
    expect([change, (await look('ours', now, configure(), { exec: host.exec })).text.includes('delivery failed')]).toEqual([change, found]);
  }
});

it('goes on where the last good look was when a container or the engine could not be asked', async () => {
  await provision();
  const now = Date.now(), box: Box = { id: 'a1', service: 'daemon', unreadable: true }, host = engine([box]), marks = { 'engine:docker': 1, 'log:a1': now - 9 * HOUR, 'restarts:a1': 2 };
  const unread = await look('ours', now, configure(), { exec: host.exec, marks });
  expect(unread.marks).toMatchObject(marks);
  expect(unread.text).toContain('daemon: its state cannot be read');
  expect(unread.text).not.toContain('(all run)');
  host.down.on = true;
  const gone = await look('ours', now, configure(), { exec: host.exec, marks });
  expect(gone.marks).toMatchObject(marks);
  Object.assign(box, { unreadable: false, restarts: 3 }); host.down.on = false;
  expect((await look('ours', now, configure(), { exec: host.exec, marks: gone.marks })).text).toContain('daemon: was restarted 1 times');
  expect(host.calls.find(call => call[0] === 'sh')![4]).toBe(iso(now - 9 * HOUR));
});

it.runIf(process.platform === 'linux')('never shows a key that was printed over several entries', async () => {
  await provision();
  const now = Date.now(), entry = (MESSAGE: string) => ({ MESSAGE, PRIORITY: '3', USER_UNIT: 'ours-fleet-web.service' }), body = `${'CANARY'.repeat(10)}AAAA`;
  const host = engine([], ['start failed', '-----BEGIN PRIVATE KEY-----', body, body, 'CANARYshor==', '-----END PRIVATE KEY-----'].map(entry));
  const { text } = await look('fleet', now, configure(), { exec: host.exec });
  expect(text).toContain('1x ours-fleet-web: start failed');
  expect(text).not.toMatch(/CANARY|REDACTED/);
});

it.runIf(process.platform === 'linux')('says when the journal cannot be read any more', async () => {
  await provision();
  const now = Date.now(), exec = async () => ({ stdout: '', code: 1 });
  const never = await look('fleet', now, configure(), { exec });
  expect(never).toMatchObject({ quiet: true });
  expect((await look('fleet', now, configure(), { exec, marks: never.marks })).quiet).toBe(true);
  expect((await look('fleet', now, configure(), { exec, marks: { 'journal:': now - HOUR } })).text).toContain('journal of the Fleet services cannot be read');
});

it('loses no line of a file that is still being written, replaced or unreadable', async () => {
  await provision();
  const path = join(stateRoot(), 'logs', 'fleet.log'), { exec } = engine([]), now = Date.now();
  let marks: Record<string, number> | undefined;
  const next = async () => { const found = await look('fleet', now, configure(), { exec, ...(marks ? { marks } : {}) }); marks = found.marks; return found.text; };
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, 'ready\n'.repeat(30));
  await next();
  appendFileSync(path, 'TypeErr');
  expect(await next()).toBe('');
  appendFileSync(path, 'or: first\n');
  expect(await next()).toContain('TypeError: first');
  // Another file under the same name, longer than the old one.
  renameSync(path, `${path}.1`);
  writeFileSync(path, `Error: second\n${'ready\n'.repeat(60)}`);
  expect(await next()).toContain('Error: second');
  // The same file, emptied and written anew.
  writeFileSync(path, `Error: third\n${'fine\n'.repeat(100)}`);
  expect(await next()).toContain('Error: third');
  if (process.getuid?.() !== 0) {
    appendFileSync(path, 'Error: fourth\n');
    chmodSync(path, 0);
    expect(await next()).toContain('fleet: its log cannot be read');
    chmodSync(path, 0o600);
    expect(await next()).toContain('Error: fourth');
  }
  expect(await next()).toBe('');
});

it('tells status codes and more agents apart, but not numbers', async () => {
  await provision();
  const now = Date.now(), timestamp = iso(now - MIN), { exec } = engine([]);
  const digest = async (error: string, ...agents: string[]) => { for (const agent of agents) client(agent, 'ours', [{ error, timestamp }]); return (await look('ours', now, configure(), { exec })).digest; };
  const first = await digest('request 17 failed (HTTP 502)', 'Reader');
  expect(await digest('request 18 failed (HTTP 502)', 'Reader')).toBe(first);
  expect(await digest('request 18 failed (HTTP 401)', 'Reader')).not.toBe(first);
  expect(await digest('request 18 failed (HTTP 502)', 'Reader', 'Analyst')).not.toBe(first);
});

it('asks again about a problem that was over in between', async () => {
  await provision();
  const config = configure(), ant = named(config, 'fleet'), clock = { now: Date.now() }, path = join(agentDir('Reader'), 'supervisor.log'), { exec } = engine([]);
  let asked = 0;
  const round = async (line: string) => {
    appendFileSync(path, line);
    clock.now += HOUR;
    await runRound(ant, config, { now: () => clock.now, collect: (_ant: unknown, at: number) => look('fleet', at, config, { exec, ...(readState().ants.fleet?.marks ? { marks: readState().ants.fleet!.marks } : {}) }), launch: async () => { asked++; return { status: 'ok', findings: [], usage: { fiveHour: 1, weekly: 1 } }; } } as never);
    return asked;
  };
  writeFileSync(path, '');
  await round('');
  const before = asked;
  expect([await round('delivery 1 failed\n'), await round('delivery 2 failed\n'), await round('fine\n'), await round('delivery 3 failed\n')].map(count => count - before)).toEqual([1, 1, 1, 2]);
});
