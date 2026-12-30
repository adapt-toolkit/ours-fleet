// A person's message reaches the real harness right after its current tool call.
// The real ACP adapter, harness and tool run; only the model is a local script,
// so no account is used. Run after build:
//   node test/human-after-tool.integration.mjs claude|codex|codex-app-server [approval]
// `approval`: the message arrives while the tool still waits for permission.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AcpSession } from '../dist/session/acp.js';
import { CodexAppServerSession } from '../dist/session/codex-app-server.js';

const harness = process.argv[2], approval = process.argv[3] === 'approval';
assert(['claude', 'codex', 'codex-app-server'].includes(harness), 'harness required');
const require = createRequire(import.meta.url);
const packageDir = name => dirname(require.resolve(`${name}/package.json`));
const root = mkdtempSync(join(tmpdir(), 'ours-human-after-tool-'));
const config = join(root, 'config'), stateDir = join(root, 'state'), cwd = join(root, 'work');
for (const path of [config, stateDir, cwd]) mkdirSync(path);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const QUESTION = 'PERSON-QUESTION-7f3a', FIRST = 'FIRST-TOOL-DONE', SECOND = 'SECOND-TOOL-DONE';
const seen = [];
const since = Date.now();
const note = (what, extra = {}) => { seen.push({ at: Date.now() - since, what, ...extra }); };

/**
 * The model wants two long tool calls. Once it sees the question it answers at
 * once; if the question only arrived after the turn, both tools would run first.
 */
function decide(body) {
  const question = body.includes(QUESTION), first = body.includes(`${FIRST}\\n`) || body.includes(`${FIRST}"`);
  const second = body.includes(`${SECOND}\\n`) || body.includes(`${SECOND}"`);
  note('model request', { question, first, second });
  if (seen.length > 40) throw new Error('model loop');
  if (question) return { text: 'ANSWER-TO-PERSON' };
  if (second) return { text: 'WORK-FINISHED' };
  // Split markers keep the command itself from looking like its output.
  return { command: first ? `sleep 6; echo SECOND-"TOOL-DONE"` : `touch file; sleep 3; echo FIRST-"TOOL-DONE"` };
}
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
};
let sequence = 0;
const model = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const id = `r${++sequence}`;
  if (req.method === 'POST' && req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
    const main = JSON.parse(body).tools?.some(tool => tool.name === 'Bash');
    const next = main ? decide(body) : { text: 'side request' };
    const block = next.command ? { type: 'tool_use', id: `toolu_${id}`, name: 'Bash', input: {} } : { type: 'text', text: '' };
    const delta = next.command
      ? { type: 'input_json_delta', partial_json: JSON.stringify({ command: next.command, description: 'fixture' }) }
      : { type: 'text_delta', text: next.text };
    return sse(res, [
      { type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'claude-fixture',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: next.command ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
  }
  if (req.method === 'POST' && req.url.endsWith('/responses')) {
    // Codex also asks for a session title, without tools, after the turn.
    const main = JSON.parse(body).tools?.some(tool => tool.name === 'exec_command') && !body.includes('creating a title');
    const next = main ? decide(body) : { text: '{"title":"fixture"}' };
    const shell = { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: next.command, yield_time_ms: 20_000,
      ...(approval ? { sandbox_permissions: 'require_escalated', justification: 'fixture' } : {}) }) };
    const item = next.command ? { ...shell, id: `fc_${id}`, call_id: `call_${id}` }
      : { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: next.text }] };
    return sse(res, [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]);
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${model.address().port}`;

const base = { PATH: process.env.PATH, HOME: root, NO_PROXY: '127.0.0.1,localhost',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' };
let argv, env;
if (harness === 'claude') {
  writeFileSync(join(config, 'settings.json'), JSON.stringify(approval ? {} : { permissions: { allow: ['Bash'] } }));
  argv = [process.execPath, join(packageDir('@agentclientprotocol/claude-agent-acp'), 'dist', 'index.js')];
  env = { ...base, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'fixture-unused',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
} else {
  const provider = { name: 'fixture', base_url: `${url}/v1`, wire_api: 'responses', requires_openai_auth: false };
  writeFileSync(join(config, 'config.toml'), `model = "gpt-fixture"\nmodel_provider = "fixture"\napproval_policy = "${approval ? 'on-request' : 'never'}"\n`
    + `sandbox_mode = "${approval ? 'read-only' : 'danger-full-access'}"\n[model_providers.fixture]\n`
    + Object.entries(provider).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('\n') + '\n');
  const codex = join(packageDir('@openai/codex'), 'bin', 'codex.js');
  argv = harness === 'codex' ? [process.execPath, join(packageDir('@agentclientprotocol/codex-acp'), 'dist', 'index.js')]
    : [process.execPath, codex, 'app-server'];
  env = { ...base, CODEX_HOME: config, MODEL_PROVIDER: 'fixture', INITIAL_AGENT_MODE: approval ? 'read-only' : 'agent-full-access',
    CODEX_CONFIG: JSON.stringify({ model: 'gpt-fixture', model_provider: 'fixture', model_providers: { fixture: provider } }),
    OPENAI_API_KEY: 'fixture-unused', DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: 'api-key', _meta: { 'api-key': { apiKey: 'fixture-unused' } } }) };
}
const options = { name: 'A', harness: harness === 'claude' ? 'claude-code' : 'codex', argv, cwd, env, stateDir, mode: 'fresh',
  ...(harness === 'claude' ? { modeId: 'default' } : {}),
  inheritEnvironment: false, persistent: true, steeringKeepsTool: harness !== 'claude', permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
  log: line => { if (/human message|error|exited/i.test(line)) note('log', { line: line.slice(0, 300) }); } };
const watchdog = setTimeout(() => { console.error('timeout', JSON.stringify(seen, null, 1)); process.exit(1); }, 50_000);
let session;
try {
  session = harness === 'codex-app-server'
    ? await CodexAppServerSession.start({ ...options,
        ...(approval ? { approvalPolicy: 'on-request', sandbox: 'read-only' } : { approvalPolicy: 'never', sandbox: 'danger-full-access' }) })
    : await AcpSession.start(options);
  let approvals = 0;
  session.subscribe(event => {
    if (event.kind !== 'permission' || event.status !== 'pending') return;
    approvals++;
    note('permission asked');
    setTimeout(() => {
      note('permission allowed', { stillOpen: session.respondPermission(event.permissionId,
        event.options.find(option => option.kind.startsWith('allow')).optionId) });
    }, 1_500);
  });
  const work = await session.queuePrompt('Do the long work.', { origin: { kind: 'fleet-monitor' } });
  for (let i = 0; i < 300 && !session.snapshot().activity.activeToolCalls; i++) await pause(50);
  assert.equal(session.snapshot().activity.activeToolCalls, 1, 'the first tool is running: ' + JSON.stringify(seen));
  await pause(300);
  note('person sends');
  const receipt = await session.submitPromptBrowser({ commandId: 'person-1', text: QUESTION,
    actorBrowserSession: 'browser', source: 'owner_admin_console' });
  assert.notEqual(session.snapshot().readiness, 'idle');
  const result = await work.completion;
  note('turn ended', { outcome: result.outcome });
  await pause(200);
  const events = session.conversationPage({ limit: 1_000 }).events;
  const own = events.filter(event => event.promptId === receipt.promptId).map(event => [event.kind, event.turnId === work.promptId, event.payload.outcome]);
  console.log(JSON.stringify({ harness, seen, own }, null, 1));
  assert.equal(approvals > 0, approval, 'approval scenario');
  if (approval) assert(seen.find(row => row.what === 'permission allowed').stillOpen, 'the message left the approval open');
  const asked = seen.find(row => row.what === 'model request' && row.question);
  assert(asked, 'the model saw the message');
  assert(asked.first, 'the running tool finished and kept its output');
  assert(!asked.second, 'the message did not wait for the rest of the turn');
  assert.equal(result.outcome, 'completed');
  assert.match(result.output, /ANSWER-TO-PERSON/);
  assert.deepEqual(own.slice(1), [['prompt.started', true, undefined], ['turn.completed', true, 'completed']]);
  assert.equal(events.filter(event => event.kind === 'prompt.interrupt_requested').length, 0);
  console.log(`PASS ${harness}${approval ? ' approval' : ''}`);
} finally {
  clearTimeout(watchdog);
  await session?.close().catch(() => {});
  model.closeAllConnections();
  model.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
