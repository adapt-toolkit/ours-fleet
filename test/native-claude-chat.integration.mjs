// Run after npm run build. Real Claude Code CLI + the bundled Agent SDK + a fresh real Ours daemon + the
// ours-fleet-native plugin installed at user scope the way the installer does it, with a loopback model.
// The CLI runs from a native-installer layout (…/claude/versions/<version>, started as `claude`) or, with
// CLAUDE_LAYOUT=npm, from the npm launcher (…/@anthropic-ai/claude-code/bin/claude.exe).
//
//  A. App resume of an inactive session: message-free activation -> ready with the verified roleId, no model request;
//     two consecutive App messages through the normal role conversation; busy -> idle activity; an approval the App
//     cannot answer is denied; the session stays chat-ready after each answer; process exit returns it to inactive;
//     a new activation reuses the same persistent role. A Feed turn keeps its actual answer without a chat recency bump.
//  B. An ordinary (non-Fleet) desktop-style session: native-side input and two App messages in the same conversation.
//  C. A registration written before activation proofs is adopted with its running process's proof.
// CLAUDE_FEED_CRASH_ONLY=1 takes the focused restart path after the first ordinary turn.
// Nothing outside its temporary directory is touched. CLAUDE_BIN selects the Claude binary (default: `claude` on PATH).
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const crashFeed = process.env.CLAUDE_FEED_CRASH_ONLY === '1';
const keepFixture = process.env.KEEP_FIXTURE === '1';
const log = (step, data = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), step, ...data }));
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
async function until(condition, message, timeout = 60_000) {
  const end = Date.now() + timeout;
  do { const value = await condition(); if (value) return value; await sleep(100); } while (Date.now() < end);
  throw new Error(message);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'ours-native-chat-')));
const state = join(root, 'state'), daemonConfig = join(root, 'daemon.json'), profileFile = join(root, 'profile.json'), credentialPath = join(root, 'token');
const claudeDir = join(root, '.claude'), work = join(root, 'work'), bin = join(root, 'bin');
for (const dir of [claudeDir, work, bin, join(root, 'share', 'claude', 'versions')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
// Native installer layout: a versioned binary reached through a `claude` link on PATH.
const realClaude = realpathSync(process.env.CLAUDE_BIN || execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim());
const version = execFileSync(realClaude, ['--version'], { encoding: 'utf8' }).trim().split(/\s+/)[0];
const versioned = join(root, 'share', 'claude', 'versions', version);
// CLAUDE_LAYOUT=npm runs the npm launcher (claude.exe reached through a `claude` link) instead.
const layout = process.env.CLAUDE_LAYOUT === 'npm' ? 'npm' : 'native';
if (layout === 'native') {
  try { linkSync(realClaude, versioned); } catch { copyFileSync(realClaude, versioned); }
  symlinkSync(versioned, join(bin, 'claude'));
} else symlinkSync(realClaude, join(bin, 'claude'));

// Loopback model: replies with a marker per request. A prompt naming a script runs its tool calls in order, one per
// request, each with an exact id, then answers with text: APP_WRITE_ALLOW / APP_WRITE_DENY ask for a Write of their own
// file; IDENTITY_PROBE calls the Ours MCP current_identity and the Fleet MCP fleet_assistant, then sends the host
// Assistant a message with the Ours MCP send_message.
const model = { calls: [], hold: 0 };
const deniedPath = join(work, 'must-not-be-written.txt'), allowedPath = join(work, 'approved-in-the-app.txt');
const scripts = {
  APP_WRITE_ALLOW: [{ name: 'Write', input: { file_path: allowedPath, content: 'approved' } }],
  APP_WRITE_DENY: [{ name: 'Write', input: { file_path: deniedPath, content: 'no' } }],
  IDENTITY_PROBE: [{ name: 'mcp__ours__current_identity', input: {} }, { name: 'mcp__ours-fleet__fleet_assistant', input: {} },
    { name: 'mcp__ours__send_message', input: {} }], // contact set once the host Assistant exists
};
let scriptRun = 0;
const modelServer = createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!req.url.split('?')[0].endsWith('/messages')) { res.writeHead(404).end(); return; }
  const body = JSON.parse(raw);
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', id: 'msg_aux', model: body.model, role: 'assistant', content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  const conversational = Array.isArray(body.tools) && body.tools.length > 0;
  if (conversational) model.calls.push(raw);
  if (conversational && model.hold) await sleep(model.hold);
  // The prompt this request answers: the last user message that is not only tool results.
  const messages = body.messages ?? [];
  const asked = messages.findLastIndex(m => m.role === 'user' && !(Array.isArray(m.content) && m.content.every(b => b.type === 'tool_result')));
  const prompt = JSON.stringify(messages[asked] ?? '');
  // The script named last: Claude can carry an interrupted turn's text into the next prompt's user message.
  const script = conversational ? Object.entries(scripts).filter(([key]) => prompt.includes(key))
    .sort((a, b) => prompt.lastIndexOf(b[0]) - prompt.lastIndexOf(a[0]))[0] : undefined;
  const done = messages.slice(asked + 1).filter(m => m.role === 'assistant').length;
  if (script && done === 0) scriptRun++;
  const step = script?.[1][done];
  const tool = !!step;
  const block = tool ? { type: 'tool_use', id: `toolu_${script[0]}_${scriptRun}_${done}`, name: step.name, input: step.input }
    : { type: 'text', text: `FIXTURE_REPLY_${model.calls.length}` };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const message = { id: `msg_${model.calls.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } };
  event('message_start', { type: 'message_start', message });
  event('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
  event('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
  event('content_block_stop', { type: 'content_block_stop', index: 0 });
  event('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  event('message_stop', { type: 'message_stop' });
  res.end();
});
const modelUrl = `http://127.0.0.1:${await listen(modelServer)}`;

// Real daemon behind a /daemon gateway, as the host profile expects.
const portProbe = tcpServer(); const port = await listen(portProbe); portProbe.close();
const endpoint = `http://127.0.0.1:${port}`, expectedInstanceId = randomUUID();
mkdirSync(state, { mode: 0o700 });
writeFileSync(daemonConfig, JSON.stringify({ stateDir: state, port, apiVisibility: 'owner' }), { mode: 0o600 });
const daemon = spawn(process.execPath, [resolve('node_modules/@ours.network/daemon/dist/cli.js'), 'daemon', 'serve', '--managed'], {
  env: { PATH: process.env.PATH, HOME: root, OURS_STATE_DIR: state, OURS_PORT: String(port), OURS_DAEMON_ID: expectedInstanceId,
    OURS_API_VISIBILITY: 'owner', OURS_CONFIG: daemonConfig, OURS_BROKER_URL: 'ws://127.0.0.1:1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let daemonLog = '';
for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { daemonLog = (daemonLog + chunk).slice(-4000); });
const gateway = createServer(async (req, res) => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(endpoint + req.url.slice('/daemon'.length), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
    res.writeHead(upstream.status, Object.fromEntries(upstream.headers)); res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
});
const serverUrl = `http://127.0.0.1:${await listen(gateway)}`;

// This process is Fleet's web runtime: same environment the service gives Fleet and its Claude children.
const fleetEnv = { PATH: `${bin}:${process.env.PATH}`, HOME: root, OURS_FLEET_HOME: root, CLAUDE_CONFIG_DIR: claudeDir,
  OURS_MCP_CONFIG: join(root, 'mcp', 'config.json'), OURS_CONFIG: profileFile, TMPDIR: root,
  ANTHROPIC_API_KEY: 'fixture-unused', ANTHROPIC_BASE_URL: modelUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1', LANG: 'C.UTF-8' };
const mcpCli = process.env.OURS_MCP_CLI ? resolve(process.env.OURS_MCP_CLI) : resolve('node_modules/@ours.network/mcp/dist/cli.js');
for (const key of Object.keys(process.env)) if (!['NODE_OPTIONS'].includes(key)) delete process.env[key];
Object.assign(process.env, fleetEnv);
const fleetCli = (...args) => run(process.execPath, [resolve('dist/cli.js'), ...args], { env: fleetEnv });

const { NativeParticipation, nativeHostProfile } = await import('../dist/native-participation.js');
const { NativeConversations } = await import('../dist/application/native-conversations.js');
const { claudeChatActivityAt, claudeFeedReplyPath } = await import('../dist/application/native-claude-conversation.js');
const { ClaudeSessionCatalogue } = await import('../dist/harness/claude-session-catalogue.js');
const { ClaudeSessionResume } = await import('../dist/harness/claude-session-resume.js');
const { InstalledNativeClaude } = await import('../dist/harness/native-claude-sdk.js');
const { claudeNativeHooks } = await import('../dist/native-participation-cli.js');

const sessions = [];
let diagnostics = '';
let resume, assistantClient;
const conversations = new NativeConversations();
try {
  await until(async () => {
    assert.equal(daemon.exitCode, null, daemonLog);
    try { return (await fetch(endpoint + '/selection', { signal: AbortSignal.timeout(200) })).ok; } catch { return false; }
  }, 'Ours daemon did not start', 20_000);
  copyFileSync(join(state, 'daemon-token'), credentialPath);
  writeFileSync(profileFile, JSON.stringify({ serverUrl, endpoint: serverUrl + '/daemon', expectedInstanceId, credentialPath }), { mode: 0o600 });
  // The host's Assistant: the agent whose address Fleet saved when it created it. Nothing about it is configured
  // for terminal sessions, and its name does not matter: it is renamed here before any session joins.
  const { attachOursClient } = await import('@ours.network/sdk');
  assistantClient = await attachOursClient({ endpoint: serverUrl + '/daemon', expectedInstanceId, credentialPath, sessionMode: 'external', leaseToken: randomUUID() });
  const { info: assistantInfo } = await assistantClient.createIdentity({ name: 'Assistant', type: 'agent' });
  const assistantCid = assistantInfo.address;
  const { saveAddress } = await import('../dist/agent-ours/saved-identity.js');
  const { binderKey } = await import('../dist/agent-ours/state.js');
  const savedDir = join(root, '.ours-fleet', 'private-ours', binderKey(expectedInstanceId, 'Assistant'));
  mkdirSync(savedDir, { recursive: true, mode: 0o700 });
  saveAddress(savedDir, expectedInstanceId, 'Assistant', assistantCid);
  await assistantClient.renameAgent({ id: assistantInfo.id, newName: 'Brian' });
  assert.equal(assistantInfo.principal, 'default');
  const probeText = 'NATIVE_TO_ASSISTANT_' + randomUUID();
  scripts.IDENTITY_PROBE[2].input = { address: assistantCid, text: probeText };
  await fleetCli('participation', 'enable', '--authorize-registration-and-wake');
  assert.equal(existsSync(join(root, '.ours-fleet', 'native-participation')) && execFileSync('sh', ['-c',
    `find ${JSON.stringify(join(root, '.ours-fleet', 'native-participation'))} -name coordinator.json | wc -l`], { encoding: 'utf8' }).trim(), '0',
    'no terminal-session coordinator is configured');

  // Claude profile as the installer leaves it: participation hooks plus the user-scope ours-fleet-native plugin.
  writeFileSync(join(root, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ['fixture-unused'] },
    projects: { [work]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    // As the installer registers them: Fleet's native MCP and the Ours MCP (OURS_MCP_CLI selects a local MCP build).
    mcpServers: {
      'ours-fleet': { type: 'stdio', command: process.execPath, args: [resolve('dist/cli.js'), 'participation', 'mcp'], env: { OURS_CONFIG: profileFile, OURS_MCP_CONFIG: fleetEnv.OURS_MCP_CONFIG } },
      ours: { type: 'stdio', command: process.execPath, args: [mcpCli, 'proxy'], env: { OURS_CONFIG: profileFile, OURS_MCP_CONFIG: fleetEnv.OURS_MCP_CONFIG } } } }));
  copyFileSync(join(root, '.claude.json'), join(claudeDir, '.claude.json'));
  const hooks = claudeNativeHooks(process.execPath, resolve('dist/cli.js'));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ ...hooks, permissions: { defaultMode: 'default' } }));
  const installed = await run(join(bin, 'claude'), ['plugin', 'install', 'ours-fleet-native', '--marketplace', resolve('contrib'), '--scope', 'user', '--json'],
    { env: fleetEnv, cwd: root }).catch(error => error);
  log('plugin-install', { code: installed.code ?? 0, stdout: String(installed.stdout ?? '').slice(0, 400), stderr: String(installed.stderr ?? '').slice(0, 400) });
  const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ ...settings, hooks: hooks.hooks, permissions: { defaultMode: 'default' } }));
  assert.ok(Object.keys(settings.enabledPlugins ?? {}).some(name => name.startsWith('ours-fleet-native@')), 'plugin enabled at user scope');

  // A saved native session with its original context.
  const archivedId = randomUUID(), firstUser = randomUUID();
  const project = join(claudeDir, 'projects', work.replace(/[^\w-]/g, '-'));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, archivedId + '.jsonl'), [
    { type: 'user', uuid: firstUser, sessionId: archivedId, cwd: work, parentUuid: null, isSidechain: false, userType: 'external',
      timestamp: '2026-12-11T00:00:00Z', message: { role: 'user', content: 'ORIGINAL_CONTEXT_' + archivedId } },
    { type: 'assistant', uuid: randomUUID(), sessionId: archivedId, cwd: work, parentUuid: firstUser, isSidechain: false, userType: 'external',
      timestamp: '2026-12-11T00:00:01Z', message: { id: 'msg_original', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'ORIGINAL_REPLY' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');

  // Fleet's catalogue/resume wiring, as in the web runtime.
  await conversations.initialize();
  const registry = await conversations.participation();
  const transport = new InstalledNativeClaude();
  let hosted;
  if (crashFeed) {
    const host = transport.host.bind(transport);
    transport.host = async request => { hosted = await host(request); return hosted; };
  }
  const catalogue = new ClaudeSessionCatalogue({ transport, managed: () => new Set(), resuming: () => resume.active(),
    resumeEnabled: async () => !!registry.authorization(), originDirectory: join(root, 'origins'),
    chatActivityAt: claudeChatActivityAt,
    bridged: async () => (await Promise.all(registry.list().filter(row => row.harness === 'claude').map(async row => {
      const roleId = await registry.chatReadyClaudeRole(row.nativeId);
      return roleId === row.name ? { id: row.nativeId, roleId, title: row.title, cwd: row.cwd, timestamp: row.lastSeen, activity: registry.claudeActivity(row.nativeId) } : undefined;
    }))).flatMap(row => row ?? []) });
  resume = new ClaudeSessionResume(join(root, 'resumes'), transport, catalogue, async () => registry, {}, conversations);

  async function appTurn(roleId, text, expectBusy = true, feedReply) {
    const conversation = await conversations.session(roleId);
    assert(conversation, `Fleet has no conversation for role ${roleId}`);
    const cid = (await registry.verifiedSession('claude', registry.participant(roleId).nativeId)).cid;
    const before = model.calls.length;
    model.hold = expectBusy ? 2500 : 0;
    const receipt = await conversation.submitPromptV2({ commandId: randomUUID(), text, actorBrowserSession: 'fixture-browser', source: 'owner_admin_console', expectedIdentityCid: cid, feedReply });
    const nativeId = registry.participant(roleId).nativeId;
    if (expectBusy) await until(() => registry.claudeActivity(nativeId) === 'running', `activity did not become running for "${text}"`, 30_000);
    await until(() => model.calls.slice(before).some(raw => raw.includes(text)), `App input "${text}" did not reach the model`);
    await until(async () => {
      const events = (await conversation.conversationPage({ limit: 1000 })).events;
      return events.some(e => e.kind === 'turn.completed' && e.promptId === receipt.promptId);
    }, `Fleet did not project completion of "${text}"`);
    await until(() => registry.claudeActivity(nativeId) === 'idle', `activity did not return to idle after "${text}"`, 30_000);
    model.hold = 0;
    return receipt;
  }

  // ---- A. Message-free activation of the inactive session.
  const inactiveRow = (await catalogue.session(archivedId)).session;
  assert.equal(inactiveRow.state, 'inactive'); assert.equal(inactiveRow.input, 'resume'); assert.equal(inactiveRow.activity, undefined);
  const callsBefore = model.calls.length;
  const started = await resume.start(archivedId, 'activate-1');
  assert.deepEqual(started, { id: archivedId, requestId: 'activate-1', state: 'starting', settled: false });
  const ready = await until(() => { const r = resume.receipt(archivedId, 'activate-1'); assert.notEqual(r.state, 'failed', JSON.stringify(r)); return r.state === 'ready' && r; },
    'message-free activation did not become ready', 90_000);
  const roleId = ready.roleId;
  assert.ok(roleId, 'ready carries the verified roleId');
  assert.equal(model.calls.length, callsBefore, 'activation sent no model turn');
  const activeRow = (await catalogue.session(archivedId)).session;
  assert.deepEqual({ state: activeRow.state, input: activeRow.input, roleId: activeRow.roleId, activity: activeRow.activity },
    { state: 'active', input: 'bridge', roleId, activity: 'idle' });
  const roleRow = registry.list().find(row => row.name === roleId);
  assert.equal(roleRow.nativeId, archivedId, 'role row carries the exact native session id');
  log('A.ready', { roleId, row: activeRow });

  await appTurn(roleId, 'APP_FIRST_MESSAGE');
  assert.ok(model.calls.at(-1).includes('ORIGINAL_CONTEXT_' + archivedId), 'resumed turn carries the original context');
  assert.equal((await catalogue.session(archivedId)).session.input, 'bridge', 'still chat-ready after the first answer');
  log('A.first-turn', { activity: registry.claudeActivity(archivedId) });
  if (crashFeed) {
    const { withFileLock } = await import('../dist/atomic-file.js');
    const { conversationActivity, conversationPreview } = await import('../dist/application/conversation-history.js');
    const { dirname } = await import('node:path');
    const savedTranscript = join(project, archivedId + '.jsonl');
    const before = model.calls.length;
    const originalRole = await conversations.session(roleId);
    const bridge = registry.claudeBridge(archivedId);
    const prior = await conversationPreview(dirname(bridge.directory), new AbortController().signal);
    assert.ok(prior.text.startsWith('FIXTURE_REPLY_'), 'previous ordinary answer has a preview');
    const childPid = await until(() => hosted?.pid, 'No fixture Claude child PID');
    const answerText = 'FIXTURE_REPLY_' + (before + 1);
    model.hold = 2500;
    await originalRole.submitPromptV2({ commandId: randomUUID(), text: 'CRASH_FEED_REPLY', actorBrowserSession: 'fixture-browser',
      source: 'owner_admin_console', expectedIdentityCid: bridge.cid, feedReply: { statusId: 'st_crash_fixture' } });
    await until(() => model.calls.slice(before).some(raw => raw.includes('CRASH_FEED_REPLY')), 'Feed prompt never reached the loopback model');
    const quietRow = await withFileLock(join(bridge.directory, 'pulse.lock'), async () => {
      // The exact fixture Claude can append the local answer, but Fleet cannot accept the plugin's attribution pulse.
      const saved = await until(() => readFileSync(savedTranscript, 'utf8').trim().split('\n')
        .flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
        .find(row => row.type === 'assistant' && row.message?.content?.some(block => block.text === answerText)),
        'Claude did not persist the fixture answer while bridge exchange was blocked', 8000);
      assert.equal(saved.sessionId, archivedId);
      const attributionFile = claudeFeedReplyPath(archivedId) + '.messages';
      const attribution = existsSync(attributionFile) ? JSON.parse(readFileSync(attributionFile, 'utf8')) : {};
      assert.ok(!attribution[saved.uuid], 'the exact assistant row was unreported when Claude exited');
      process.kill(childPid, 'SIGKILL');
      return saved;
    });
    model.hold = 0;
    await resume.close();
    await until(async () => (await catalogue.session(archivedId)).session.state === 'inactive', 'crashed native session did not become inactive');
    resume = new ClaudeSessionResume(join(root, 'resumes'), transport, catalogue, async () => registry, {}, conversations);
    await resume.start(archivedId, 'after-crash');
    const recovered = await until(() => {
      const row = resume.receipt(archivedId, 'after-crash');
      assert.notEqual(row.state, 'failed', JSON.stringify(row));
      return row.state === 'ready' && row;
    }, 'same native session did not reopen', 90000);
    assert.equal(recovered.roleId, roleId, 'same native and Ours session identity after crash');
    const exact = await conversations.session(roleId);
    const directory = dirname(registry.claudeBridge(archivedId).directory);
    const signal = new AbortController().signal;
    const ledger = await exact.conversationPage({ limit: 1000 });
    const retained = ledger.events.find(event => event.messageId === 'native:' + quietRow.uuid);
    assert.equal(retained?.payload.content.text, answerText);
    assert.equal(retained.chatActivityUnverified, true);
    assert.equal(retained.feedReply, undefined, 'an unavailable exact UUID report is not synthesized');
    assert.equal(retained.promptId, undefined);
    assert.deepEqual(await conversationPreview(directory, signal), prior);
    assert.equal((await conversationActivity(directory, signal)).at, prior.at);
    const quietRecency = (await catalogue.session(archivedId)).session.chatActivityAt;
    await appTurn(roleId, 'ORDINARY_AFTER_CRASH', false);
    const ordinary = await conversationPreview(directory, signal);
    const ordinaryRecency = (await catalogue.session(archivedId)).session.chatActivityAt;
    assert.ok(ordinary.text.startsWith('FIXTURE_REPLY_') && ordinary.text !== answerText && ordinary.text !== prior.text);
    assert.ok(ordinaryRecency > quietRecency, 'new ordinary input restores native chat recency');
    assert.equal((await exact.conversationPage({ limit: 1000 })).events.find(event => event.messageId === retained.messageId)?.chatActivityUnverified, true);
    log('Feed.crash-recovery', { nativeId: archivedId, savedAnswerUuid: quietRow.uuid, quietRecency, ordinaryRecency, priorPreview: prior.text, ordinaryPreview: ordinary.text });
    console.log('native Claude Feed crash recovery (' + layout + ' layout, Claude ' + version + '): PASS');
  } else {
  const previousRecency = (await catalogue.session(archivedId)).session.updatedAt;
  const quietOrigin = { statusId: 'st_fixture_feed' };
  const quiet = await appTurn(roleId, 'EXACT_FEED_REPLY', true, quietOrigin);
  const quietRow = (await catalogue.session(archivedId)).session;
  assert.ok(quietRow.chatActivityAt && quietRow.chatActivityAt <= previousRecency, 'Feed reply does not advance chat recency');
  const afterQuiet = (await (await conversations.session(roleId)).conversationPage({ limit: 1000 })).events;
  const quietEvents = afterQuiet.filter(event => event.promptId === quiet.promptId);
  assert.ok(quietEvents.some(event => event.kind === 'message.replace'
    && event.payload.role === 'assistant' && event.payload.content.text.startsWith('FIXTURE_REPLY_')),
    'the assistant answer remains in history under the exact Feed prompt');
  assert.ok(quietEvents.every(event => event.feedReply?.statusId === quietOrigin.statusId), 'Feed origin survives the bridge');
  await appTurn(roleId, 'APP_SECOND_MESSAGE');
  const ordinaryRecency = (await catalogue.session(archivedId)).session.chatActivityAt;
  assert.ok(ordinaryRecency > quietRow.chatActivityAt, 'ordinary chat still advances recency');
  log('A.feed-reply', { promptId: quiet.promptId, quietRecency: quietRow.chatActivityAt, ordinaryRecency });
  assert.equal((await catalogue.session(archivedId)).session.roleId, roleId, 'same role after the second answer');
  // Tool approvals of the hosted runtime are answered in the App: one exact card per tool call, applied once.
  const approvals = [];
  async function answering(roleId, decide, work) {
    const conversation = await conversations.session(roleId);
    let stop = false;
    const loop = (async () => {
      while (!stop) {
        const { snapshot } = await conversation.conversationPage({ limit: 1 });
        for (const ask of snapshot.pendingPermissions) {
          const optionId = decide(ask);
          approvals.push({ toolCallId: ask.toolCallId, title: ask.title, optionId });
          await conversation.respondPermissionV2({ commandId: randomUUID(), permissionId: ask.permissionId, optionId, sessionGeneration: snapshot.sessionGeneration });
        }
        await sleep(100);
      }
    })();
    try { return await work(); } finally { stop = true; await loop; }
  }
  assert.ok(conversations.list().find(row => row.name === roleId).permissions, 'the hosted role advertises App approvals');
  assert.ok((await (await conversations.session(roleId)).describe()).features.includes('permissions'));
  await answering(roleId, () => 'allow_once', () => appTurn(roleId, 'APP_WRITE_ALLOW please', false));
  assert.equal(readFileSync(allowedPath, 'utf8'), 'approved', 'the App-approved Write ran once');
  await answering(roleId, () => 'reject_once', () => appTurn(roleId, 'APP_WRITE_DENY please', false));
  assert.equal(existsSync(deniedPath), false, 'the App-denied Write did not run');
  assert.deepEqual(approvals.map(a => [a.toolCallId, a.optionId]), [['toolu_APP_WRITE_ALLOW_1_0', 'allow_once'], ['toolu_APP_WRITE_DENY_2_0', 'reject_once']]);
  const ledger = (await (await conversations.session(roleId)).conversationPage({ limit: 1000 })).events;
  assert.deepEqual(ledger.filter(e => e.kind === 'permission.resolved').map(e => [e.permissionId, e.payload.decision]),
    [['claude-toolu_APP_WRITE_ALLOW_1_0', 'allowed'], ['claude-toolu_APP_WRITE_DENY_2_0', 'denied']]);
  assert.deepEqual(approvals.map(a => a.title), [`Claude wants to use Write: ${allowedPath}`, `Claude wants to use Write: ${deniedPath}`]);
  log('A.app-approvals', { approvals });
  // The model knows its own identity without any tool call, and the session's MCP servers act as it.
  const told = model.calls.find(raw => raw.includes('APP_FIRST_MESSAGE'));
  assert.ok(told.includes(`already bound to its own persistent Ours identity \\"${roleId}\\"`) || told.includes(`already bound to its own persistent Ours identity \"${roleId}\"`),
    'the first App turn carries the verified identity context');
  assert.ok(told.includes(assistantCid),
    `and the renamed host Assistant found by its saved address: ${told.slice(told.indexOf('already bound'), told.indexOf('already bound') + 600)}`);
  const probeFrom = model.calls.length;
  await answering(roleId, () => 'allow_once', () => appTurn(roleId, 'IDENTITY_PROBE', false));
  const results = new Map();
  for (const raw of model.calls.slice(probeFrom)) for (const m of JSON.parse(raw).messages ?? [])
    for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === 'tool_result') results.set(b.tool_use_id, { error: !!b.is_error, text: JSON.stringify(b.content) });
  const identity = [...results].find(([id]) => id.startsWith('toolu_IDENTITY_PROBE') && id.endsWith('_0'))?.[1];
  const coordinator = [...results].find(([id]) => id.startsWith('toolu_IDENTITY_PROBE') && id.endsWith('_1'))?.[1];
  const sent = [...results].find(([id]) => id.startsWith('toolu_IDENTITY_PROBE') && id.endsWith('_2'))?.[1];
  log('A.identity-probe', { identity, coordinator, sent });
  assert.equal(identity?.error, false, 'MCP current_identity succeeded in the resumed session');
  assert.ok(identity.text.includes(`Bound to \\"${roleId}\\"`) && identity.text.includes('type agent') && identity.text.includes('principal \\"default\\"'), identity.text);
  assert.equal(coordinator?.error, false, 'MCP fleet_assistant succeeded in the resumed session');
  assert.ok(coordinator.text.includes(assistantCid) && coordinator.text.includes(roleId), coordinator.text);
  // Direct same-Principal delivery over the session's own identity: the Assistant has it, from this participant.
  assert.equal(sent?.error, false, `MCP send_message to the Assistant succeeded: ${sent?.text}`);
  const delivered = await until(async () => (await assistantClient.listHistory()).items
    .find(item => item.direction === 'in' && JSON.stringify(item).includes(probeText)), 'the Assistant did not receive the native message', 30_000);
  assert.ok(JSON.stringify(delivered).includes(roleId), 'delivered from the native participant identity');
  log('A.assistant-delivery', { from: delivered.from ?? delivered.peer, transport: delivered.transport });
  const transcript = readFileSync(join(project, archivedId + '.jsonl'), 'utf8');
  for (const text of ['APP_FIRST_MESSAGE', 'APP_SECOND_MESSAGE']) assert.equal(transcript.split(text).length - 1 >= 1, true, `${text} in the exact session transcript`);
  assert.equal(execFileSync('sh', ['-c', `ls ${JSON.stringify(project)} | wc -l`], { encoding: 'utf8' }).trim(), '1', 'no forked session file');
  log('A.two-turns', { calls: model.calls.length, transcriptLines: transcript.trim().split('\n').length });

  // Exit: stopping Fleet's runtime returns the exact session to inactive/resume.
  await resume.close();
  await until(async () => (await catalogue.session(archivedId)).session.state === 'inactive', 'session did not return to inactive after exit', 30_000);
  assert.equal(registry.claudeActivity(archivedId), 'unknown');
  assert.equal((await catalogue.session(archivedId)).session.input, 'resume');
  log('A.exit', { row: (await catalogue.session(archivedId)).session });
  resume = new ClaudeSessionResume(join(root, 'resumes'), transport, catalogue, async () => registry, {}, conversations);
  await resume.start(archivedId, 'activate-2');
  const again = await until(() => { const r = resume.receipt(archivedId, 'activate-2'); assert.notEqual(r.state, 'failed', JSON.stringify(r)); return r.state === 'ready' && r; }, 'reactivation not ready', 90_000);
  assert.equal(again.roleId, roleId, 'the persistent identity and role survive a later activation');
  await appTurn(roleId, 'APP_AFTER_REACTIVATION');
  log('A.reactivated', { roleId });
  await resume.close();

  // ---- B. An ordinary desktop-style session (not Fleet-hosted) from the same native-installer layout.
  function desktopSession(extra = []) {
    const proc = spawn(join(bin, 'claude'), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--replay-user-messages', '--verbose',
      '--model', 'claude-sonnet-4-6', ...extra], { env: { ...fleetEnv, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, cwd: work, stdio: ['pipe', 'pipe', 'pipe'] });
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-24000); });
    proc.say = text => proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    sessions.push(proc);
    return proc;
  }
  const known = new Set(registry.list().map(row => row.name));
  const desktop = desktopSession();
  desktop.say('NATIVE_SIDE_FIRST');
  const joined = await until(() => registry.list().find(row => row.harness === 'claude' && !known.has(row.name)), 'the ordinary session did not join', 90_000);
  await until(() => registry.claudeInputAvailable(joined.nativeId), 'the ordinary session plugin bridge is not live', 60_000);
  await until(() => registry.claudeActivity(joined.nativeId) === 'idle', 'ordinary session did not settle idle', 60_000);
  assert.ok(registry.claudeBridge(joined.nativeId).activation.startsWith('p-'), 'ordinary session admitted with its process proof');
  log('B.joined', { nativeId: joined.nativeId, activation: 'p-…' });
  await appTurn(joined.name, 'APP_TO_ORDINARY_ONE');
  await appTurn(joined.name, 'APP_TO_ORDINARY_TWO');
  desktop.say('NATIVE_SIDE_SECOND');
  await until(() => model.calls.some(raw => raw.includes('NATIVE_SIDE_SECOND')), 'native-side input after App turns did not run');
  const row = (await catalogue.session(joined.nativeId)).session;
  assert.deepEqual({ state: row.state, input: row.input, roleId: row.roleId }, { state: 'active', input: 'bridge', roleId: joined.name });
  log('B.two-app-turns-and-native', { row });

  // ---- C. The same open session as an earlier Fleet registered it (no activation), adopted with its process proof.
  const before = registry.claudeBridge(joined.nativeId);
  const sessionFile = execFileSync('grep', ['-rl', '--include=session-*.json', `"nativeId":"${joined.nativeId}"`, join(root, '.ours-fleet', 'native-participation')], { encoding: 'utf8' }).trim();
  const legacy = JSON.parse(readFileSync(sessionFile, 'utf8')); delete legacy.activation;
  writeFileSync(sessionFile, JSON.stringify(legacy));
  assert.equal(registry.list().some(r => r.nativeId === joined.nativeId), false, 'a legacy registration is outside live participation');
  assert.deepEqual(registry.legacyClaudeSessions(), [joined.nativeId]);
  let roster = [];
  try { roster = await transport.live(); } catch (error) { log('C.roster-unavailable', { error: error.message }); }
  const rosterPid = roster.find(r => r.id === joined.nativeId)?.pid;
  log('C.roster', { listed: roster.map(r => ({ id: r.id === joined.nativeId ? 'this-session' : 'other', pid: !!r.pid })) });
  const pid = rosterPid ?? desktop.pid;
  assert.equal(await registry.adoptLegacyClaude(joined.nativeId, pid), true, 'adopted with the running process proof');
  assert.equal(registry.claudeBridge(joined.nativeId).activation, before.activation, 'the adopted proof equals the one its own hooks derive');
  await appTurn(joined.name, 'APP_AFTER_ADOPTION');
  log('C.adopted', { pidSource: rosterPid ? 'claude agents --json' : 'spawned process (not listed by this CLI roster)' });

  desktop.stdin.end(); desktop.kill('SIGTERM'); await once(desktop, 'exit');
  await until(async () => !registry.list().some(r => r.nativeId === joined.nativeId) || registry.claudeActivity(joined.nativeId) === 'unknown', 'ended session still reports activity', 120_000);
  log('B.exit', { activity: registry.claudeActivity(joined.nativeId) });
  console.log(`native Claude chat integration (${layout} layout, Claude ${version}): PASS`);
  }
} catch (error) {
  console.error(diagnostics.slice(-6000));
  console.error(daemonLog.slice(-2000));
  throw error;
} finally {
  conversations.close();
  await resume?.close().catch(() => {});
  await assistantClient?.close().catch(() => {});
  for (const proc of [...sessions, daemon]) if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  gateway.closeAllConnections(); gateway.close(); modelServer.closeAllConnections(); modelServer.close();
  if (!keepFixture) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
