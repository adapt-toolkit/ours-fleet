// Run the pinned adapters' v1 mode handlers with an isolated session.
// No credentials, native CLI, model server or network connection.
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const fixture = JSON.parse(process.env.FIXTURE_MODE);
const log = (message) => appendFileSync('observed', message + '\n');
const sessionId = 'original';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (params) => send({ method: 'session/update', params });
const root = dirname(require.resolve('@agentclientprotocol/' + fixture.adapter + '-acp/package.json'));
const dist = (file) => join(root, 'dist', file);
let agent, options;
if (fixture.adapter === 'claude-agent') {
  const { ClaudeAcpAgent } = await import(pathToFileURL(dist('v1/acp-agent.js')));
  const { SessionModeManager, resolveInitialPermissionMode } = await import(
    pathToFileURL(dist('session-mode.js'))
  );
  const logger = { log() {}, error() {} };
  const availability = { allowBypass: true, allowAuto: fixture.auto !== false };
  const initial = resolveInitialPermissionMode(fixture.sources, logger, availability).mode;
  const modes = {
    currentModeId: initial,
    availableModes: ['default', 'bypassPermissions', 'acceptEdits', 'plan', 'auto', 'dontAsk']
      .filter((id) => id !== 'auto' || availability.allowAuto)
      .map((id) => ({ id, name: id })),
  };
  const session = {
    modes,
    configOptions: [SessionModeManager.configOption(modes)],
    models: { currentModelId: 'test' },
    modelInfos: [{ value: 'test', supportsAutoMode: !fixture.fallback }],
    query: { setPermissionMode: async (mode) => log('native ' + mode) },
  };
  agent = new ClaudeAcpAgent({ sessionUpdate: async (params) => update(params) }, logger);
  agent.sessions[sessionId] = session;
  options = () => session.configOptions;
} else {
  // Codex ships a bundled executable without exports. Load only definitions
  // from that pinned build in the fixture's private cwd, excluding its CLI.
  const source = readFileSync(dist('index.js'), 'utf8');
  const end = source.lastIndexOf('// src/index.ts\nif (process.argv.includes("--version"))');
  if (end < 0) throw Error('Review updated Codex ACP entrypoint before running this fixture');
  writeFileSync('library.mjs', source.slice(0, end) + '\nexport {CodexAcpServer,AgentMode};');
  const { CodexAcpServer, AgentMode } = await import(pathToFileURL(join(process.cwd(), 'library.mjs')));
  agent = Object.create(CodexAcpServer.prototype);
  const modes = AgentMode.all();
  const state = {
    sessionId,
    agentMode: AgentMode.find('agent-full-access', modes),
    availableAgentModes: modes,
    clientCapabilities: { airClient: false },
    availableModels: [],
    currentModelId: 'test[medium]',
    supportedReasoningEfforts: [],
    collaborationMode: 'default',
  };
  agent.sessions = new Map([[sessionId, state]]);
  agent.instructionUpdates = new Set();
  agent.connection = { notify: async (_method, params) => update(params) };
  options = () => agent.createSessionConfigOptions(state);
}
const current = () => options().find((o) => o.id === 'mode').currentValue;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  log(method);
  try {
    let result = {};
    if (method === 'initialize')
      result = {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: fixture.load ? {} : { resume: {} } },
      };
    if (['session/new', 'session/resume', 'session/load'].includes(method)) {
      log('initial ' + current());
      result = { sessionId, configOptions: fixture.unsupported ? [] : options() };
    }
    if (method === 'session/set_config_option') {
      if (fixture.refuse) throw Error('denied');
      if (fixture.hang) continue;
      result = await agent.setSessionConfigOption(params);
      log('applied ' + current());
      if (fixture.missing) result = { configOptions: [] };
      if (fixture.conflict)
        update({
          sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' },
        });
      if (fixture.stale)
        update({
          sessionId: 'other',
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'bypassPermissions' },
        });
    }
    if (method === 'session/prompt') {
      log('prompt ' + current());
      if (fixture.reconfigured)
        update({
          sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: options().map((o) =>
              o.id === 'mode' ? { ...o, currentValue: 'acceptEdits' } : o,
            ),
          },
        });
      if (fixture.change)
        update({
          sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: fixture.change },
        });
      result = { stopReason: 'end_turn' };
    }
    send({ id, result });
  } catch (e) {
    log('error ' + e.message);
    send({ id, error: { code: -32602, message: 'mode failed' } });
  }
}
