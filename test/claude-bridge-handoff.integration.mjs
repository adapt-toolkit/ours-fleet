// Run after npm run build. Positive real-CLI case of the Claude bridge hand-off against a fresh real daemon:
// a joined terminal session, one queued App input, `participation claude-bridge` returns that command exactly once,
// claims it exactly once, answers well inside the plugin's 10 s budget, and a second exchange returns nothing.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { nativeClientFor } from '@ours.network/mcp/dist/native-session.js';
import { NativeParticipation } from '../dist/native-participation.js';
import { NativeClaudeConversation } from '../dist/application/native-claude-conversation.js';

const root = mkdtempSync(join(tmpdir(), 'ours-bridge-handoff-'));
process.env.OURS_FLEET_HOME = root;
const state = join(root, 'state'), config = join(root, 'daemon.json'), profileFile = join(root, 'profile.json'), credentialPath = join(root, 'token');
const environment = { PATH: process.env.PATH, HOME: root, OURS_FLEET_HOME: root, OURS_MCP_CONFIG: join(root, 'mcp', 'config.json'), OURS_CONFIG: profileFile };
const run = promisify(execFile);
const cli = (...args) => run(process.execPath, [resolve('dist/cli.js'), 'participation', ...args], { env: environment });
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
async function until(condition, message, timeout = 15_000) {
  const end = Date.now() + timeout;
  do { const value = await condition(); if (value) return value; await sleep(100); } while (Date.now() < end);
  throw new Error(message);
}
/** The plugin's exact exchange: one process per pulse, state on stdin, one JSON answer on stdout. */
function bridge(session, ready) {
  return new Promise((resolveRun, reject) => {
    const started = Date.now();
    const proc = spawn(process.execPath, [resolve('dist/cli.js'), 'participation', 'claude-bridge', session], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => { stdout += d; }); proc.stderr.on('data', d => { stderr += d; });
    const kill = setTimeout(() => proc.kill('SIGKILL'), 10_000);
    proc.on('error', reject);
    proc.on('exit', (code, signal) => { clearTimeout(kill); resolveRun({ code, signal, ms: Date.now() - started, stdout, stderr }); });
    proc.stdin.end(JSON.stringify({ transcriptPath: join(root, `${session}.jsonl`), lastMessageId: null, status: 'idle', correlations: {}, finished: [], ready }));
  });
}

const portProbe = tcpServer(); const port = await listen(portProbe); portProbe.close();
const endpoint = `http://127.0.0.1:${port}`, expectedInstanceId = randomUUID();
mkdirSync(state, { mode: 0o700 });
writeFileSync(config, JSON.stringify({ stateDir: state, port, apiVisibility: 'owner' }), { mode: 0o600 });
const daemon = spawn(process.execPath, [resolve('node_modules/@ours.network/daemon/dist/cli.js'), 'daemon', 'serve', '--managed'], {
  env: { PATH: process.env.PATH, HOME: root, OURS_STATE_DIR: state, OURS_PORT: String(port), OURS_DAEMON_ID: expectedInstanceId,
    OURS_API_VISIBILITY: 'owner', OURS_CONFIG: config, OURS_BROKER_URL: 'ws://127.0.0.1:1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-4000); });
const gateway = createServer(async (req, res) => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(endpoint + req.url.slice('/daemon'.length), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    res.writeHead(upstream.status, Object.fromEntries(upstream.headers)); res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
});
const serverUrl = `http://127.0.0.1:${await listen(gateway)}`;
const profile = { serverUrl, endpoint: serverUrl + '/daemon', expectedInstanceId, credentialPath };
try {
  await until(async () => {
    assert.equal(daemon.exitCode, null, log);
    try { return (await fetch(endpoint + '/selection', { signal: AbortSignal.timeout(200) })).ok; } catch { return false; }
  }, 'Ours daemon did not start');
  copyFileSync(join(state, 'daemon-token'), credentialPath);
  writeFileSync(profileFile, JSON.stringify(profile), { mode: 0o600 });
  const registry = new NativeParticipation(profile, join(root, '.ours-fleet', 'native-participation'), (p, id) => nativeClientFor(p, id, environment),
    { add: async () => {}, remove: async () => {} });
  await cli('enable', '--authorize-registration-and-wake');
  const session = randomUUID();
  assert.equal(await registry.start('claude', session), true, 'the terminal session joined with its own identity');
  const joined = registry.claudeBridge(session);
  assert(joined, 'joined bridge location');

  // The plugin's first exchange (no input yet), then the App queues one input for the live plugin.
  const first = await bridge(session, false);
  assert.equal(first.code, 0, first.stderr); assert.deepEqual(JSON.parse(first.stdout), {});
  await new NativeClaudeConversation(joined.directory, session, () => {}).submit('Owner prompt from the App', 'client-1');

  const handed = await bridge(session, true);
  console.log(JSON.stringify({ step: 'hand-off', code: handed.code, ms: handed.ms, stdout: handed.stdout.trim(), stderr: handed.stderr.trim() }));
  assert.equal(handed.code, 0, handed.stderr);
  assert.equal(handed.stderr, '');
  assert(handed.ms < 7_500, `answered in ${handed.ms} ms`);
  assert.deepEqual(JSON.parse(handed.stdout).command, { text: 'Owner prompt from the App', clientId: 'client-1', sequence: 1 });
  const inputs = () => readdirSync(joined.directory).filter(name => /^input-[a-f0-9]+\.json$/.test(name))
    .map(name => JSON.parse(readFileSync(join(joined.directory, name), 'utf8')));
  assert.deepEqual(inputs().map(row => [row.clientId, row.claimed === true]), [['client-1', true]], 'claimed exactly once');

  const again = await bridge(session, true);
  console.log(JSON.stringify({ step: 'second pulse', code: again.code, ms: again.ms, stdout: again.stdout.trim(), stderr: again.stderr.trim() }));
  assert.equal(again.code, 0, again.stderr); assert.deepEqual(JSON.parse(again.stdout), {}, 'no duplicate hand-off');
  assert.deepEqual(inputs().map(row => [row.clientId, row.claimed === true]), [['client-1', true]]);
  await cli('leave', 'claude', session);
  console.log('claude-bridge hand-off integration: PASS');
} finally {
  daemon.kill(); gateway.close();
  rmSync(root, { recursive: true, force: true });
}
