// Run after npm run build. A Claude desktop-style session (long-lived stream-json `claude`, entrypoint claude-desktop)
// with the bundled ours-fleet-native plugin: App input submitted through Fleet's own conversation path must start a
// turn in that same session. A run nested in a Claude session (CLAUDECODE / CLAUDE_CODE_CHILD_SESSION) gets no watcher.
// Uses a fresh daemon, profile and local model fixture; nothing outside its temporary directory is touched.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { attachOursClient } from '@ours.network/sdk/client';
import { nativeClientFor } from '@ours.network/mcp/dist/native-session.js';
import { NativeParticipation } from '../dist/native-participation.js';
import { NativeConversations } from '../dist/application/native-conversations.js';
import { claudeNativeHooks } from '../dist/native-participation-cli.js';
import { nativeTerminalModel } from './fixtures/native-terminal-model.mjs';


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

let peer, model;
const sessions = [];
let diagnostics = '';
// One `claude` the way the desktop app runs it: stream-json in and out, kept open between turns.
function desktopSession(env, cwd, extra = []) {
  // CLAUDE_DESKTOP_BIN selects the desktop app's own Claude build; DESKTOP_ARGV=exact drops -p, as the app launches it.
  const print = process.env.DESKTOP_ARGV === 'exact' ? [] : ['-p'];
  const proc = spawn(process.env.CLAUDE_DESKTOP_BIN || 'claude', [...print, '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--replay-user-messages', '--verbose', '--model', 'claude-sonnet-4-6', '--plugin-dir', resolve('contrib/claude-native'), ...extra],
  { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-24000); });
  proc.say = text => proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  sessions.push(proc);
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
  // Fleet's App side (NativeConversations) reads the same profile and state as the session's hooks.
  Object.assign(process.env, { OURS_CONFIG: profileFile, OURS_MCP_CONFIG: environment.OURS_MCP_CONFIG });
  peer = await attachOursClient({ endpoint, expectedInstanceId, credentialPath, sessionMode: 'external', leaseToken: randomUUID() });
  const human = await peer.createRootIdentity({ name: 'TestHuman', bio: '', exposeLocal: true,
    localAutoAccept: true, skipIfRootExists: false });
  await peer.chooseIdentity({ name: human.info.name, force: false });
  const registry = new NativeParticipation(profile, join(root, '.ours-fleet', 'native-participation'),
    (p, id) => nativeClientFor(p, id, environment), { add: async () => {}, remove: async () => {} });
  await cli('enable', '--human-cid', human.info.cid, '--authorize-registration-and-wake');

  const work = join(root, 'work');
  mkdirSync(work, { mode: 0o700 });
  model = nativeTerminalModel({ replyTo: human.info.cid });
  const modelUrl = `http://127.0.0.1:${await listen(model.server)}`;
  const claudeDir = join(root, '.claude');
  mkdirSync(claudeDir, { mode: 0o700 });
  writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true,
    customApiKeyResponses: { approved: ['fixture-unused'] },
    projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify(claudeNativeHooks(process.execPath, resolve('dist/cli.js'))));
  const base = { ...environment, TMPDIR: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ANTHROPIC_API_KEY: 'fixture-unused', ANTHROPIC_BASE_URL: modelUrl,
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1' };
  const alive = nativeId => { const bridge = registry.claudeBridge(nativeId); return bridge && existsSync(join(bridge.directory, 'alive.json')); };
  const known = new Set();
  const joinedSession = async () => {
    const row = await until(() => registry.list().find(row => row.harness === 'claude' && !known.has(row.name)),
      'the desktop-style session did not join', 60_000);
    known.add(row.name);
    return row;
  };

  // 1. Desktop: the plugin starts its watcher although the session reports itself as non-interactive.
  const desktop = desktopSession({ ...base, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, work);
  desktop.say('desktop first turn fixture');
  const joined = await joinedSession();
  const nativeId = registry.participant(joined.name).nativeId;
  await until(() => model.calls.some(raw => raw.includes('desktop first turn fixture')), 'the desktop session did not run its first turn', 60_000);
  await until(() => alive(nativeId), 'the plugin started no Fleet watcher in the desktop session (no alive.json)', 30_000);
  console.log('PASS desktop-style session joined and runs the Fleet watcher');

  // 2. App input through Fleet's own conversation path while the session's state exchange is stale (>15 s): only the
  //    live watcher keeps it admissible. It must run as a turn in this same conversation, and Fleet's projection must
  //    show the correlated user message and the turn's completion.
  const bridgeFile = (id, name) => JSON.parse(readFileSync(join(registry.claudeBridge(id).directory, name), 'utf8'));
  const conversations = new NativeConversations();
  await conversations.initialize();
  async function deliver(id, row, text) {
    await until(() => { const state = bridgeFile(id, 'state.json');
      return state.status === 'idle' && Date.now() - state.at > 15_500; }, 'the session did not settle idle with a stale state exchange', 60_000);
    const heartbeat = bridgeFile(id, 'alive.json');
    assert(Date.now() - heartbeat.at < 10_000, 'no fresh watcher heartbeat');
    const state = bridgeFile(id, 'state.json');
    assert(Date.now() - state.at > 15_000, 'state exchange is not stale at submission');
    const conversation = await conversations.session(row.name);
    assert(conversation, 'Fleet does not see the desktop participant');
    const receipt = await conversation.submitPromptV2({ commandId: randomUUID(), text,
      actorBrowserSession: 'fixture-browser', source: 'owner_admin_console', expectedIdentityCid: row.cid });
    await until(() => model.calls.some(raw => raw.includes(text)), `App input "${text}" did not reach the session as a turn`, 60_000);
    await until(async () => {
      const events = (await conversation.conversationPage({ limit: 1000 })).events;
      return events.some(e => e.kind === 'turn.completed' && e.promptId === receipt.promptId)
        && events.some(e => JSON.stringify(e.payload ?? {}).includes(text));
    }, `Fleet did not project the user message and completion for "${text}"`, 60_000);
  }
  await deliver(nativeId, joined, 'app input to the desktop session fixture');
  console.log('PASS App input admitted with the identity fence on a stale state exchange (watcher heartbeat only), run as a turn in the same desktop session, projected and completed');

  // 2b. The desktop app replaces the process with `--resume <session>`: the resumed process starts a new watcher and
  //     App input reaches the same conversation again.
  const ended = once(desktop, 'exit');
  desktop.stdin.end();
  desktop.kill('SIGTERM');
  await ended;
  const resumed = desktopSession({ ...base, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, work, ['--resume', nativeId]);
  resumed.say('resumed turn fixture');
  await until(() => model.calls.some(raw => raw.includes('resumed turn fixture')), 'the resumed desktop session did not run its turn', 60_000);
  const rejoined = await until(() => registry.list().find(row => row.harness === 'claude' && registry.participant(row.name)?.nativeId === nativeId),
    'the resumed desktop session is not a participant', 60_000);
  known.add(rejoined.name);
  await until(() => { try { return Date.now() - bridgeFile(nativeId, 'alive.json').at < 10_000; } catch { return false; } },
    'the resumed desktop process started no Fleet watcher', 30_000);
  await deliver(nativeId, rejoined, 'app input after desktop resume fixture');
  console.log('PASS resumed desktop process restarts the watcher and App input reaches the same conversation',
    rejoined.cid === joined.cid ? '(same CID)' : '(re-registered CID)');

  // 3. A one-shot run nested in a Claude session inherits the desktop entrypoint but also Claude's child markers.
  for (const marker of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']) {
    const nested = desktopSession({ ...base, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', [marker]: '1' }, work);
    nested.say(`nested run fixture ${marker}`);
    const row = await joinedSession();
    await until(() => model.calls.some(raw => raw.includes(`nested run fixture ${marker}`)), `the nested ${marker} run did not run its turn`, 60_000);
    await sleep(8000);
    assert(!alive(registry.participant(row.name).nativeId), `a run nested with ${marker} started a Fleet watcher`);
    nested.stdin.end();
    console.log('PASS nested run with', marker, 'gets no Fleet watcher');
  }
  conversations.close();
  console.log('PASS Claude desktop-style session: watcher, App input delivery, resume, nested-run exclusion');
} catch (error) {
  console.error(diagnostics.slice(-6000));
  throw error;
} finally {
  model?.release?.();
  model?.server.closeAllConnections();
  model?.server.close();
  await peer?.close();
  await Promise.all([...sessions, daemon].map(async proc => {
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
