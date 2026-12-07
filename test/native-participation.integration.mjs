// Run after npm run build. Uses a fresh daemon, profile and local model fixture.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { attachOursClient } from '@ours.network/sdk/client';
import { nativeClientFor } from '@ours.network/mcp/dist/native-session.js';
import { NativeParticipation, wakePrompt } from '../dist/native-participation.js';
import { claudeNativeHooks } from '../dist/native-participation-cli.js';
import { listAllStatuses } from '../dist/statuses/status-store.js';
import { listLoadedCodexThreads, inspectCodexThread, wakeCodexThread } from '../dist/native-codex-wake.js';
import { nativeTerminalModel } from './fixtures/native-terminal-model.mjs';

const host = process.argv[2];
assert(!host || ['claude', 'codex'].includes(host));

const root = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'ours-native-'));
process.env.OURS_FLEET_HOME = root;
const state = join(root, 'state');
const config = join(root, 'daemon.json');
const profileFile = join(root, 'profile.json');
const credentialPath = join(root, 'token');
const environment = { PATH: process.env.PATH, HOME: root, OURS_FLEET_HOME: root,
  OURS_MCP_CONFIG: join(root, 'mcp', 'config.json'), OURS_CONFIG: profileFile, CODEX_HOME: root };
const run = promisify(execFile);
const cli = (...args) => run(process.execPath, [resolve('dist/cli.js'), 'participation', ...args], { env: environment });
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
async function until(condition, message, timeout = 15_000) {
  const end = Date.now() + timeout;
  do {
    const value = await condition();
    if (value) return value;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error(message);
}

const portProbe = tcpServer();
const port = await listen(portProbe);
portProbe.close();
const endpoint = `http://127.0.0.1:${port}`;
const expectedInstanceId = randomUUID();
mkdirSync(state, { mode: 0o700 });
writeFileSync(config, JSON.stringify({ stateDir: state, port, apiVisibility: 'owner' }), { mode: 0o600 });
const daemon = spawn(process.execPath, [resolve('node_modules/@ours.network/daemon/dist/cli.js'), 'daemon', 'serve', '--managed'], {
  env: { PATH: process.env.PATH, HOME: root, OURS_STATE_DIR: state,
    OURS_PORT: String(port), OURS_DAEMON_ID: expectedInstanceId, OURS_API_VISIBILITY: 'owner',
    OURS_CONFIG: config, OURS_BROKER_URL: 'ws://127.0.0.1:1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-2000); });
const gateway = createServer(async (req, res) => {
  try {
    assert(req.url.startsWith('/daemon/'));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(endpoint + req.url.slice('/daemon'.length), {
      method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
});
const serverUrl = `http://127.0.0.1:${await listen(gateway)}`;
const profile = { serverUrl, endpoint: serverUrl + '/daemon', expectedInstanceId, credentialPath };
let peer;
let server, terminal, codexDiscovery, model;
let diagnostics = '';
function child(command, args, env, cwd = root) {
  const proc = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => {
    diagnostics = (diagnostics + chunk).slice(-24000);
  });
  return proc;
}
try {
  await until(async () => {
    assert.equal(daemon.exitCode, null, log);
    try { return (await fetch(endpoint + '/selection', { signal: AbortSignal.timeout(200) })).ok; }
    catch { return false; }
  }, 'Ours daemon did not start');
  copyFileSync(join(state, 'daemon-token'), credentialPath);
  writeFileSync(profileFile, JSON.stringify(profile), { mode: 0o600 });
  peer = await attachOursClient({ endpoint, expectedInstanceId, credentialPath, sessionMode: 'external', leaseToken: randomUUID() });
  const human = await peer.createRootIdentity({ name: 'TestHuman', bio: '', exposeLocal: true,
    localAutoAccept: true, skipIfRootExists: false });
  await peer.chooseIdentity({ name: human.info.name, force: false });
  const directory = join(root, '.ours-fleet', 'native-participation');
  const registry = new NativeParticipation(profile, directory, (p, id) => nativeClientFor(p, id, environment),
    { add: async () => {}, remove: async () => {} });
  const nativeId = randomUUID();
  assert.equal(await registry.start('claude', nativeId), false);
  await cli('enable', '--human-cid', 'wrong-root', '--authorize-registration-and-wake');
  assert.equal(await registry.start('claude', nativeId), false);
  await cli('disable');
  await cli('enable', '--human-cid', human.info.cid, '--authorize-registration-and-wake');
  assert.equal(registry.list().length, 0);
  assert.equal(await registry.start('claude', nativeId), true);
  assert.equal(await registry.start('claude', nativeId), true);
  const [participant] = registry.list();
  assert.equal(participant.harness, 'claude');
  const native = await nativeClientFor(profile, nativeId, environment);
  assert.equal((await native.currentIdentity()).cid, participant.cid);
  assert.equal((await native.currentIdentity()).rootCid, human.info.cid);
  await peer.sendMessage({ contact: participant.cid, text: 'fixture inbound' });
  let pendingWakeId;
  await assert.rejects(() => registry.poll('claude', nativeId, async id => {
    pendingWakeId = id; throw new Error('lost host acknowledgment');
  }), /lost host acknowledgment/);
  await peer.sendMessage({ contact: participant.cid, text: 'newer notification while acknowledgment uncertain' });
  let wakes = 0;
  assert.equal(await registry.poll('claude', nativeId, async id => {
    assert.equal(id, pendingWakeId, 'new mail changed the unacknowledged wake identity');
    wakes++; return true;
  }), 'wake');
  assert.equal(wakes, 1);
  assert.equal(await registry.poll('claude', nativeId, async id => {
    assert.notEqual(id, pendingWakeId, 'new mail was incorrectly covered by the old acknowledgment');
    return true;
  }), 'wake');
  assert.match(JSON.stringify(await native.getMessages()), /fixture inbound/);
  await native.sendMessage({ contact: human.info.cid, text: 'fixture reply' });
  assert.match(JSON.stringify(await peer.getMessages()), /fixture reply/);
  await cli('leave', 'claude', nativeId);
  assert.equal(registry.list().length, 0);
  await assert.rejects(() => native.currentIdentity(), { code: 'NOT_BOUND' });
  assert.equal(await registry.start('claude', nativeId), false);
  for (const throws of [false, true]) {
    const rejectedId = randomUUID();
    assert.equal(await registry.start('claude', rejectedId, async () => {
      if (throws) throw new Error('native MCP unavailable');
      return false;
    }), false);
    const rejected = await nativeClientFor(profile, rejectedId, environment);
    await assert.rejects(() => rejected.currentIdentity(), { code: 'NOT_BOUND' });
    await rejected.close();
  }
  const faultRegistry = new NativeParticipation(profile, join(root, 'fault-registry'),
    (p, id) => nativeClientFor(p, id, environment), { add: async () => {}, remove: async () => {} });
  await faultRegistry.authorize(human.info.cid, join(root, 'missing.sock'));
  const faultId = randomUUID();
  assert.equal(await faultRegistry.start('codex', faultId), true);
  await assert.rejects(() => faultRegistry.leave('codex', faultId), /ENOENT/);
  const faultClient = await nativeClientFor(profile, faultId, environment);
  await assert.rejects(() => faultClient.currentIdentity(), { code: 'NOT_BOUND' });
  assert.equal(faultRegistry.list().length, 0);
  await faultClient.close();
  console.log('PASS real daemon: authorization, same logical owner and CID, pending wake retry, bidirectional mail, withdrawal');
  if (host) {
    await cli('disable');
    const work = join(root, 'work');
    mkdirSync(work, { mode: 0o700 });
    // A managed coordinator as Fleet records it (supervisor descriptor + identity). The Human root's own Ours client
    // stands in for that agent's endpoint so the round trip is observable; only its recorded CID is consulted.
    const coordinatorDir = join(root, '.ours-fleet', 'agents', 'FleetCoordinator');
    mkdirSync(join(coordinatorDir, '.ours-bridge'), { recursive: true });
    writeFileSync(join(coordinatorDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ socket: '/unused', capability: 'unused',
      generation: 1, role: 'FleetCoordinator', identity: human.info.name, cid: human.info.cid }));
    writeFileSync(join(coordinatorDir, '.identity'), human.info.name);
    const fleet = { trigger: 'fleet tools fixture', title: `Native status fixture ${host}`, coordinatorCid: human.info.cid,
      message: `hello coordinator from native ${host}` };
    model = nativeTerminalModel({ replyTo: human.info.cid, fleet });
    const modelUrl = `http://127.0.0.1:${await listen(model.server)}`;
    const socketDir = join(root, 'app-server-control');
    mkdirSync(socketDir, { mode: 0o700 });
    const socket = join(socketDir, 'app-server-control.sock');
    const env = { ...environment, TERM: 'xterm-256color', TMPDIR: root, CODEX_HOME: root,
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1' };
    const enable = ['enable', '--human-cid', human.info.cid, '--authorize-registration-and-wake'];
    let args;
    const mcp = resolve('node_modules/@ours.network/mcp/dist/cli.js');
    if (host === 'claude') {
      Object.assign(env, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        ANTHROPIC_API_KEY: 'fixture-unused', ANTHROPIC_BASE_URL: modelUrl });
      const claudeDir = join(root, '.claude');
      mkdirSync(claudeDir, { mode: 0o700 });
      writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true,
        customApiKeyResponses: { approved: ['fixture-unused'] },
        projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
      writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify(claudeNativeHooks(process.execPath, resolve('dist/cli.js'))));
      const mcpConfig = join(root, 'claude-mcp.json');
      writeFileSync(mcpConfig, JSON.stringify({ mcpServers: {
        ours: { command: process.execPath, args: [mcp, 'proxy'] },
        'ours-fleet': { command: process.execPath, args: [resolve('dist/cli.js'), 'participation', 'mcp'] },
      } }));
      await cli(...enable);
      await cli('coordinator', 'FleetCoordinator');
      args = ['claude', '--model', 'claude-sonnet-4-6', '--mcp-config', mcpConfig,
        '--allowedTools', 'mcp__ours__get_messages', 'mcp__ours__send_message',
        'mcp__ours-fleet__fleet_coordinator', 'mcp__ours-fleet__fleet_status_publish'];
    } else {
      writeFileSync(join(root, 'config.toml'), `model = "gpt-5.4"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = ${JSON.stringify(modelUrl + '/v1')}
wire_api = "responses"
requires_openai_auth = false
[mcp_servers.ours]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(mcp)}, "proxy"]
[mcp_servers.ours.env]
OURS_CONFIG = ${JSON.stringify(profileFile)}
OURS_MCP_CONFIG = ${JSON.stringify(environment.OURS_MCP_CONFIG)}
[mcp_servers.ours-fleet]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(resolve('dist/cli.js'))}, "participation", "mcp"]
[mcp_servers.ours-fleet.env]
OURS_CONFIG = ${JSON.stringify(profileFile)}
OURS_MCP_CONFIG = ${JSON.stringify(environment.OURS_MCP_CONFIG)}
OURS_FLEET_HOME = ${JSON.stringify(root)}
[projects.${JSON.stringify(work)}]
trust_level = "trusted"
`);
      server = child('codex', ['app-server', '--listen', 'unix://'], env, work);
      await until(() => existsSync(socket), 'Codex App Server did not expose a socket');
      await cli(...enable, '--codex');
      await cli('coordinator', 'FleetCoordinator');
      codexDiscovery = child(process.execPath, [resolve('dist/cli.js'), 'participation', 'serve-codex'], env, work);
      args = ['codex'];
    }
    terminal = child('python3', [resolve('test/fixtures/native-terminal.py'), ...args], env, work);
    const joined = await until(() => registry.list().find(row => row.harness === host),
      `${host} was not discovered before the first prompt`, 30_000);
    assert.equal(model.calls.length, 0, 'model was already called before registration');
    await peer.sendMessage({ contact: joined.cid, text: 'first native wake fixture' });
    await until(() => model.calls.some(raw => raw.includes(wakePrompt)), `${host} did not wake in the quiet terminal`, 30_000);
    if (host === 'codex') {
      await until(() => diagnostics.includes('Action Required'), 'Codex did not display its MCP approval in the live terminal');
      await until(() => diagnostics.includes('get_messages'), 'Codex approval dialog has not rendered the requested tool');
      assert(!model.calls.some(raw => raw.includes('first native wake fixture')), 'tool ran before native approval');
      terminal.stdin.write('\r');
    }
    await until(() => model.calls.some(raw => raw.includes('first native wake fixture')),
      `${host} model did not receive mail from the native Ours MCP`, 30_000);
    if (host === 'codex') {
      await until(() => diagnostics.includes('send_message'), 'Codex did not display the native reply approval');
      terminal.stdin.write('\r');
    }
    await until(async () => JSON.stringify(await peer.getMessages()).includes('reply from the same native conversation'),
      'reply did not arrive from the registered conversation', 30_000);
    console.log('PASS', host, 'bidirectional mail through the original conversation MCP');
    console.log('PASS', host, 'real terminal discovered before first input and received an automatic model turn');
    const originalThread = host === 'codex' ? (await listLoadedCodexThreads(socket))[0] : undefined;
    if (originalThread) await until(async () => await inspectCodexThread(socket, originalThread) === 'idle',
      'first Codex wake did not finish');
    await sleep(1000);
    model.hold();
    const old = model.calls.length;
    terminal.stdin.write('operator-originated fixture');
    await sleep(150);
    terminal.stdin.write('\r');
    await until(() => model.calls.slice(old).some(raw => raw.includes('operator-originated fixture')),
      `${host} did not accept operator input after joining`);
    const before = model.calls.length;
    await peer.sendMessage({ contact: joined.cid, text: 'second native wake fixture, during manual turn' });
    await sleep(1800);
    assert.equal(model.calls.length, before, 'mail must not start a parallel model request');
    if (originalThread) {
      assert.equal(await wakeCodexThread(socket, originalThread, 'ours-fleet:race-probe'), true,
        'the host must accept a queued wake without steering the active human turn');
      await sleep(300);
      assert.equal(model.calls.length, before, 'queued wake must not interrupt or steer the active turn');
    }
    model.release();
    await until(() => model.calls.length > before, `${host} lost the wake while the operator turn was busy`, 30_000);
    assert.match(model.calls[before], /A peer sent mail to this session on ours.network/);
    if (originalThread) {
      const native = await nativeClientFor(profile, originalThread, environment);
      assert.equal((await native.currentIdentity()).cid, joined.cid, 'same thread and temporary CID after both wakes');
      await until(async () => await inspectCodexThread(socket, originalThread) === 'idle', 'Codex wake did not finish');
    }
    const displayed = JSON.parse((await cli('ls', '--json')).stdout);
    assert(displayed.some(row => row.cid === joined.cid && row.harness === host));
    await sleep(1000);
    model.hold();
    terminal.stdin.write('operator interrupt fixture');
    await sleep(150);
    terminal.stdin.write('\r');
    await until(() => model.calls.some(raw => raw.includes('operator interrupt fixture')),
      'original terminal did not accept operator input');
    terminal.stdin.write('\x1b');
    await until(() => model.cancelled.some(raw => raw.includes('operator interrupt fixture')),
      'original terminal did not interrupt the operator turn while registered');
    model.release();

    // Fleet tools from the same native conversation: discover the configured coordinator, publish a status as this
    // participant, message the coordinator by CID, and consume its reply after the wake.
    if (originalThread) await until(async () => await inspectCodexThread(socket, originalThread) === 'idle', 'Codex interrupt did not settle');
    await sleep(1000);
    const fleetCalls = model.calls.length;
    terminal.stdin.write(fleet.trigger);
    await sleep(150);
    terminal.stdin.write('\r');
    const approve = async step => {
      await until(() => model.fleetSteps.length >= step, `${host} did not request Fleet step ${step}`, 30_000);
      if (host === 'codex') { await sleep(1500); terminal.stdin.write('\r'); }
    };
    for (const step of [1, 2, 3]) await approve(step);
    assert(model.fleetSteps.slice(0, 3).every(step => step.located), `${host} did not expose ${JSON.stringify(model.fleetSteps)}`);
    const published = await until(() => listAllStatuses().find(status => status.title === fleet.title),
      `${host} status was not published`, 30_000);
    assert.equal(published.author.identity_cid, joined.cid.toUpperCase(), 'status must be attributed to the participant itself');
    assert.equal(published.author.role, joined.name);
    assert.notEqual(published.author.identity_cid, human.info.cid.toUpperCase(), 'never the coordinator');
    assert(model.calls.slice(fleetCalls).some(raw => raw.includes(human.info.cid) && raw.includes('FleetCoordinator')),
      `${host} model did not receive the coordinator from fleet_coordinator`);
    const received = await until(async () => {
      const messages = (await peer.getMessages()).messages ?? [];
      return messages.find(message => String(message.text ?? message.body).includes(fleet.message));
    }, `${host} message did not reach the coordinator`, 30_000);
    assert.equal(received.from.id.toUpperCase(), joined.cid.toUpperCase(), 'coordinator must see the participant as sender');
    if (originalThread) await until(async () => await inspectCodexThread(socket, originalThread) === 'idle', 'Codex Fleet turn did not finish');
    await sleep(1000);
    await peer.sendMessage({ contact: joined.cid, text: `coordinator reply fixture ${host}` });
    await approve(4);
    await until(() => model.calls.some(raw => raw.includes(`coordinator reply fixture ${host}`)),
      `${host} did not read the coordinator reply through its own Ours MCP`, 30_000);
    console.log('PASS', host, 'own-identity status, configured coordinator discovery and authenticated send/reply round trip');

    await cli('disable');
    assert.equal(registry.list().length, 0);
    assert.equal(terminal.exitCode, null, 'revoking broke the original terminal');
    terminal.stdin.write('operator after withdrawal fixture');
    await sleep(150);
    terminal.stdin.write('\r');
    await until(() => model.calls.some(raw => raw.includes('operator after withdrawal fixture')),
      'original terminal did not accept input after withdrawal');
    console.log('PASS', host, 'busy-turn wake, native interruption and continued human input after withdrawal');

    if (host === 'codex') {
      await cli(...enable, '--codex');
      if (codexDiscovery.exitCode === null) await once(codexDiscovery, 'exit');
      codexDiscovery = child(process.execPath, [resolve('dist/cli.js'), 'participation', 'serve-codex'], env, work);
      await until(() => registry.list().some(row => row.harness === host), 'existing integrated runtime did not rejoin');
      terminal.kill('SIGTERM');
      await until(() => registry.list().length === 0, 'discovery kept the disconnected idle runtime registered', 135_000);
      console.log('PASS codex disconnected runtime retired without an observer subscription');
      await cli('disable');
    }

  }
} catch (error) {
  if (model?.fleetSteps) console.error('Fleet steps:', JSON.stringify(model.fleetSteps));
  if (process.env.FLEET_FIXTURE_DUMP && model) writeFileSync(process.env.FLEET_FIXTURE_DUMP, JSON.stringify(model.calls));
  if (host === 'claude' && model?.calls.at(-1)) {
    const { tools = [] } = JSON.parse(model.calls.at(-1));
    console.error('Claude fixture tool names:', tools.map(tool => tool.name).filter(name => /mcp__/.test(name)).join(', '));
  }
  if (host === 'codex' && model?.calls[0]) {
    const { tools = [] } = JSON.parse(model.calls[0]);
    console.error('Codex fixture tool names:', tools.map(tool => tool.name ?? tool.type).join(', '));
  }
  console.error(error.message, diagnostics.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').slice(-12000));
  process.exitCode = 1;
} finally {
  model?.release();
  model?.server.closeAllConnections();
  model?.server.close();
  await peer?.close();
  await Promise.all([terminal, codexDiscovery, server, daemon].filter(Boolean).map(async proc => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = once(proc, 'exit');
    proc.kill('SIGTERM');
    const killed = setTimeout(() => proc.kill('SIGKILL'), 2500);
    try { await exited; } finally { clearTimeout(killed); }
  }));
  gateway.closeAllConnections();
  gateway.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
