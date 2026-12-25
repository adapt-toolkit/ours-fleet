// After npm run build: node test/managed-codex-resume.integration.mjs /path/to/codex
// Linux, Codex 0.166.0 and 0.177.4. No account, external model, or live Fleet.
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, cpSync, writeFileSync, rmSync, chmodSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve, join, dirname } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
assert.ok(process.argv[2], 'explicit Codex binary required');
const codex = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'codex-resume-'));
process.env.OURS_FLEET_HOME = join(home, 'fleet');
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
const adapter = resolve('node_modules/@agentclientprotocol/codex-acp/dist/index.js');
const proxy = join(home, 'proxy.mjs');
cpSync('dist/harness/codex-app-server-proxy.js', proxy);
chmodSync(proxy, 0o700);
const cwd = join(home, 'work'),
  ch = join(home, 'codex'),
  snapshot = join(home, 'seed');
mkdirSync(cwd);
mkdirSync(ch);
const denied = 'http://127.0.0.1:1';
const env = {
  HOME: home,
  PATH: dirname(process.execPath) + ':/usr/bin:/bin',
  TMPDIR: home,
  CODEX_HOME: ch,
  NO_PROXY: '127.0.0.1,localhost',
  HTTP_PROXY: denied,
  HTTPS_PROXY: denied,
  ALL_PROXY: denied,
  OPENAI_BASE_URL: denied + '/v1',
  RUST_LOG: 'error',
  CODEX_PATH: proxy,
  OURS_FLEET_REAL_CODEX_PATH: codex,
  OURS_FLEET_CODEX_APPROVAL: 'never',
  OURS_FLEET_CODEX_SANDBOX: 'read-only',
};
const version = execFileSync(codex, ['--version'], { env, cwd, encoding: 'utf8' }).trim();
console.log(
  'version',
  version,
  'adapter',
  JSON.parse(readFileSync('node_modules/@agentclientprotocol/codex-acp/package.json')).version,
);
let records = [],
  seq = 0;
const servers = {};
for (const provider of ['fixture_a', 'fixture_b']) {
  const server = (servers[provider] = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || req.url != '/v1/responses') {
      res.writeHead(404);
      res.end();
      return;
    }
    const raw = Buffer.concat(chunks);
    const data = JSON.parse(raw.toString());
    records.push({
      provider,
      path: req.url,
      model: data.model,
      effort: data.reasoning?.effort,
      bodySha256: createHash('sha256').update(raw).digest('hex'),
    });
    const id = 'resp_' + ++seq,
      output = {
        type: 'message',
        id: 'msg_' + seq,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Local fixture OK.' }],
      };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (v) => res.write('data: ' + JSON.stringify(v) + '\n\n');
    emit({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
    emit({ type: 'response.output_item.added', output_index: 0, item: output });
    emit({ type: 'response.output_item.done', output_index: 0, item: output });
    emit({
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        output: [output],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    res.end();
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
}
function configure(provider, seed) {
  const cfg = [
    'model_provider = "' + provider + '"',
    'model = "' + (seed ? 'gpt-5.2-codex' : 'gpt-5.4') + '"',
    'model_reasoning_effort = "' + (seed ? 'low' : 'high') + '"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    'check_for_update_on_startup = false',
    '[analytics]',
    'enabled = false',
    '[features]',
    'shell_tool = false',
    'js_repl = false',
    '[projects."' + cwd + '"]',
    'trust_level = "trusted"',
  ];
  for (const [name, server] of Object.entries(servers))
    cfg.push(
      '[model_providers.' + name + ']',
      'name = "' + name + '"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    );
  writeFileSync(join(ch, 'config.toml'), cfg.join('\n') + '\n');
  writeFileSync(join(ch, 'environments.toml'), 'include_local = false\n');
}
function client(type, provider, config) {
  const acp = type === 'acp',
    args = ['app-server', ...(provider ? ['-c', 'model_provider="' + provider + '"'] : [])];
  const p = spawn(acp ? process.execPath : type === 'direct' ? codex : proxy, acp ? [adapter] : args, {
    cwd,
    env: {
      ...env,
      ...(acp && provider ? { MODEL_PROVIDER: provider } : {}),
      ...(acp && config ? { CODEX_CONFIG: JSON.stringify(config) } : {}),
    },
    stdio: 'pipe',
  });
  let id = 0,
    stderr = '',
    done = false,
    terminal;
  let pending = new Map();
  const exit = new Promise((r) => p.once('close', r));
  p.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-2000);
  });
  const send = (v) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
  p.stdin.on('error', () => {});
  createInterface({ input: p.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === 'turn/completed') {
      terminal = msg.params.turn.status;
      done = true;
    }
    if (msg.method && msg.id != null) {
      send({ id: msg.id, error: { code: -32601, message: 'No tools in fixture' } });
      return;
    }
    if (pending.has(msg.id)) pending.get(msg.id)(msg);
  });
  async function rpc(method, params) {
    const n = ++id;
    const msg = await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(Error('Timeout ' + method + ' ' + stderr.slice(-380))), 12000);
      pending.set(n, (v) => {
        clearTimeout(timer);
        pending.delete(n);
        ok(v);
      });
      send({ method, id: n, params });
    });
    if (msg.error)
      throw Object.assign(Error(method + ': ' + (msg.error.data?.details ?? msg.error.message)), {
        code: msg.error.code,
        method,
      });
    return msg.result;
  }
  return {
    rpc,
    async init() {
      await rpc(
        'initialize',
        acp
          ? { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'probe', version: '1' } }
          : { clientInfo: { name: 'probe', version: '1' }, capabilities: { experimentalApi: true } },
      );
      if (!acp) send({ method: 'initialized', params: {} });
    },
    async prompt(threadId) {
      if (acp) {
        const result = await rpc('session/prompt', {
          sessionId: threadId,
          prompt: [{ type: 'text', text: 'Fixture test' }],
        });
        return result.stopReason;
      }
      await rpc('turn/start', {
        threadId,
        input: [{ type: 'text', text: 'Fixture test', text_elements: [] }],
      });
      for (let i = 0; i < 400 && !done; i++) await wait(20);
      if (!done) throw Error('Missing turn/completed ' + stderr.slice(-320));
      return terminal;
    },
    async stop() {
      p.stdin.end();
      const timer = setTimeout(() => p.kill('SIGTERM'), 1800);
      await exit;
      clearTimeout(timer);
    },
  };
}
let threadId;
const a = 'fixture_a',
  b = 'fixture_b',
  saved = ['gpt-5.2-codex', 'low'],
  pins = ['gpt-5.3-codex', 'medium'];
async function scenario(
  label,
  {
    type = 'proxy',
    provider,
    config,
    model,
    startup = provider,
    defaultProvider = a,
    expected = saved,
    fresh = false,
    reject = false,
    load = false,
  } = {},
) {
  const seed = label === 'seed';
  if (!seed) {
    rmSync(ch, { force: true, recursive: true });
    cpSync(snapshot, ch, { recursive: true });
  }
  configure(defaultProvider, seed);
  records = [];
  const c = client(type, startup, config);
  let session = threadId;
  try {
    await c.init();
    if (type === 'acp') {
      if (fresh) session = (await c.rpc('session/new', { cwd, mcpServers: [] })).sessionId;
      else
        await c.rpc(load ? 'session/load' : 'session/resume', { sessionId: threadId, cwd, mcpServers: [] });
    } else {
      const resolved = (await c.rpc('config/read', { includeLayers: false })).config.model_provider;
      assert.equal(resolved, startup ?? defaultProvider);
      const response = await c.rpc(fresh ? 'thread/start' : 'thread/resume', {
        cwd,
        ...(fresh ? {} : { threadId }),
        modelProvider: provider,
        config,
        model,
      });
      if (fresh) session = response.thread.id;
      if (seed) threadId = session;
    }
    assert.equal(reject, false, 'incompatible provider accepted: ' + label);
    assert.equal(await c.prompt(session), type === 'acp' ? 'end_turn' : 'completed');
  } catch (e) {
    if (!reject) throw e;
    assert.equal(
      e.method,
      type === 'acp' ? (load ? 'session/load' : 'session/resume') : 'thread/resume',
      e.message,
    );
    assert.equal(e.code, type === 'acp' ? -32603 : -32600);
    if (label.endsWith('conflict')) assert.match(e.message, /retry/);
    else if (type !== 'direct') assert.match(e.message, /Switch back to the original provider/);
  } finally {
    await c.stop();
  }
  const sent = records.map((r) => [r.provider, r.model, r.effort]);
  assert.deepEqual(sent, reject ? [] : [[fresh && !seed ? b : a, ...expected]], label);
  console.log(label, sent);
  if (seed) cpSync(ch, snapshot, { recursive: true });
}
try {
  await scenario('seed', { type: 'direct', fresh: true });
  await scenario('control', { type: 'direct', provider: b, reject: true });
  const absent = '00000000-0000-4000-8000-000000000001';
  records = [];
  let original;
  for (const type of ['direct', 'proxy']) {
    const missing = client(type, a);
    try {
      await missing.init();
      const request = type === 'direct'
        ? missing.rpc('thread/read', { threadId: absent, includeTurns: false })
        : missing.rpc('thread/resume', { threadId: absent, modelProvider: a, cwd });
      await assert.rejects(request, (error) => {
        const detail = error.message.slice(error.method.length + 2);
        assert.equal(error.code, -32600);
        if (type === 'direct') original = detail;
        else assert.equal(detail, original);
        return true;
      });
      assert.equal(records.length, 0);
    } finally { await missing.stop(); }
  }
  console.log('Missing thread error preserved');
  for (const type of ['proxy', 'acp']) {
    const check = (label, params) => scenario(type + ' ' + label, { type, ...params });
    await check('different', { provider: b, reject: true });
    await check('different nested', { config: { model_provider: b }, reject: true });
    await check('different default', { defaultProvider: b, reject: true });
    await check('conflict', { provider: a, config: { model_provider: b }, reject: true });
    await check('same', { provider: a });
    await check('same nested', { config: { model_provider: a } });
    await check('same both', { provider: a, config: { model_provider: a } });
    await check('omitted', {});
    await check('pins', {
      provider: a,
      config: { model: pins[0], model_reasoning_effort: pins[1] },
      expected: pins,
    });
    await check('new', { fresh: true, provider: b, expected: ['gpt-5.4', 'high'] });
  }
  await scenario('startup only', { startup: b, reject: true });
  await scenario('pinned model', { provider: a, model: pins[0], expected: [pins[0], 'high'] });
  await scenario('pinned effort', {
    provider: a,
    config: { model_reasoning_effort: 'medium' },
    expected: ['gpt-5.4', 'medium'],
  });
  await scenario('load', { type: 'acp', load: true, provider: b, reject: true });
  await scenario('load original', { type: 'acp', load: true, provider: a });
  // The direct Fleet transport is independent of CODEX_PATH and ACP.
  const { CodexAppServerSession } = await import('../dist/session/codex-app-server.js');
  for (const [provider, nested] of [[a], [b], [a, a], [a, b]]) {
    rmSync(ch, { force: true, recursive: true });
    cpSync(snapshot, ch, { recursive: true });
    configure(provider, false);
    const stateDir = mkdtempSync(join(home, 'native-'));
    const idFile = join(stateDir, '.session-id');
    writeFileSync(idFile, threadId + '\n');
    records = [];
    const start = () => CodexAppServerSession.start({
      name: 'NativeFixture', argv: [codex, 'app-server'], cwd,
      env: { ...env, FLEET_OURS_MANAGED: '1' }, stateDir, mode: 'resume', requireResume: true,
      permissions: { approval: 'deny', filesystem: 'workspace' },
      permissionMode: { fleetMode: 'deny', nativeMode: 'never' },
      config: nested ? { model_provider: nested } : {},
      approvalPolicy: 'never', sandbox: 'read-only', log: () => {},
    });
    if ((nested ?? provider) === b) {
      await assert.rejects(start(), /Switch back to the original provider/);
      assert.equal(records.length, 0);
    } else {
      const session = await start();
      try {
        assert.equal((await session.submitPrompt('Fixture test')).succeeded, true);
        assert.deepEqual(records.map(r => [r.provider, r.model, r.effort]), [[a, ...saved]]);
      } finally { await session.close(); }
    }
    assert.equal(readFileSync(idFile, 'utf8').trim(), threadId);
    console.log('native', provider, nested, records.length);
  }
  rmSync(ch, { force: true, recursive: true });
  cpSync(snapshot, ch, { recursive: true });
  configure(a, false);
  const { AcpSession } = await import('../dist/session/acp.js');
  const stateDir = join(home, 'agent');
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, '.acp-session-id'), threadId + '\n');
  records = [];
  await assert.rejects(
    AcpSession.start({
      name: 'Test',
      argv: [process.execPath, adapter],
      cwd,
      env: { ...env, MODEL_PROVIDER: b },
      inheritEnvironment: false,
      stateDir,
      mode: 'resume',
      requireResume: true,
      permissions: { approval: 'deny', filesystem: 'workspace', unattended: 'deny' },
      permissionMetadataSource: 'codex-acp',
      log: () => {},
    }),
    /Switch back to the original provider/,
  );
  assert.equal(records.length, 0);
  assert.equal(readFileSync(join(stateDir, '.acp-session-id'), 'utf8').trim(), threadId);
  console.log('Fleet error and saved id OK');
} finally {
  for (const server of Object.values(servers)) {
    server.closeAllConnections();
    server.close();
  }
}
