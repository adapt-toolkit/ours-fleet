// Isolated daemon and state only; no authenticated AI harness or production daemon.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SupervisorOursTools } from '../dist/application/supervisor-ours-tools.js';
import { attachOursClient } from '@ours.network/sdk/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { canonicalAddress, principalCidOf } from '../dist/ours-address.js';
import {
  prepareManagedAgent,
  readDefaultPrincipalCid,
  releaseManagedAgent,
  storeTemporaryLaunch,
} from '../dist/agent-ours/service.js';
const root = mkdtempSync(join(tmpdir(), 'fleet-daemon-managed-'));
const state = join(root, 'daemon');
mkdirSync(state, { mode: 0o700 });
const port = await new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const instance = randomUUID(),
  endpoint = `http://127.0.0.1:${port}`,
  credentialPath = join(root, 'token'),
  profile = join(root, 'profile.json'),
  config = join(root, 'daemon.json');
writeFileSync(config, JSON.stringify({ stateDir: state, port, apiVisibility: 'owner' }), {
  mode: 0o600,
});
// Exercise the current gateway profile contract through a task-isolated relay.
const gateway = createHttpServer((req, res) => {
  if (!req.url.startsWith('/daemon/')) { res.writeHead(404); res.end(); return; }
  const upstream = httpRequest(endpoint + req.url.slice('/daemon'.length), { method: req.method, headers: req.headers }, reply => {
    res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
  });
  upstream.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
const serverUrl = `http://127.0.0.1:${gateway.address().port}`;
writeFileSync(profile, JSON.stringify({ serverUrl, endpoint: serverUrl + '/daemon', expectedInstanceId: instance, credentialPath }), {
  mode: 0o600,
});
const env = {
  ...process.env,
  OURS_STATE_DIR: state,
  OURS_PORT: String(port),
  OURS_DAEMON_ID: instance,
  OURS_API_VISIBILITY: 'owner',
  OURS_CONFIG: config,
  OURS_BROKER_URL: 'ws://127.0.0.1:1',
};
for (const key of ['OURS_API_TOKEN', 'OURS_TLS_CERT', 'OURS_TLS_KEY', 'OURS_LISTEN_HOST'])
  delete env[key];
const child = spawn(
  process.execPath,
  [
    resolve(process.env.FLEET_DAEMON_CLI ?? 'node_modules/@ours.network/daemon/dist/cli.js'),
    'daemon',
    'serve',
    '--managed',
  ],
  { env, stdio: ['ignore', 'pipe', 'pipe'] },
);
const exited = once(child, 'exit');
let output = '';
for (const s of [child.stdout, child.stderr])
  s.on('data', (b) => {
    output = (output + b).slice(-12000);
  });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const watchdog = setTimeout(() => child.kill('SIGKILL'), 90000);
let control, managed, mcp;
const oldHome = process.env.OURS_FLEET_HOME;
process.env.OURS_FLEET_HOME = join(root, 'fleet');
try {
  let ready = false;
  for (let i = 0; i < 300; i++) {
    assert.equal(child.exitCode, null, output);
    try {
      const r = await fetch(endpoint + '/selection', { signal: AbortSignal.timeout(100) });
      if (r.ok && (await r.json()).instanceId === instance) {
        ready = true;
        break;
      }
    } catch {}
    await pause(100);
  }
  assert(ready, 'daemon readiness timeout: ' + output);
  copyFileSync(join(state, 'daemon-token'), credentialPath);
  control = await attachOursClient({
    endpoint,
    expectedInstanceId: instance,
    credentialPath,
    sessionMode: 'local',
    requiredCapabilities: ['local-pid-v1'],
  });
  await control.createIdentity({ name: 'TestRoot', type: 'human', bio: 'isolated test' });
  const role = {
    name: 'Agent',
    identity: 'Agent',
    harness: 'codex',
    sourceFile: 'test',
    bio: 'Custom public role bio',
    persona: 'Custom private role persona',
    env: { OURS_CONFIG: profile },
  };
  const dir = join(process.env.OURS_FLEET_HOME, '.ours-fleet', 'tmp', 'Agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.identity'), 'Agent');
  storeTemporaryLaunch(role, 'one');
  managed = await prepareManagedAgent(role, dir, true);
  const cid = managed.runtime.snapshot.cid;
  // The daemon chose the name of its default principal itself.
  const [main] = await control.listPrincipals();
  assert(main.default && main.name !== main.handle, main.name);
  assert.equal(await readDefaultPrincipalCid(role.env), principalCidOf(cid));
  const connect = async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve('dist/agent-ours/bridge.js')],
      cwd: dir,
      env: { FLEET_OURS_BRIDGE_DESCRIPTOR: managed.descriptor },
      stderr: 'pipe',
    });
    mcp = new Client({ name: 'probe', version: '1' });
    await mcp.connect(transport);
    assert((await mcp.listTools()).tools.some(tool => tool.name === 'send_message'));
    const identity = await mcp.callTool({ name: 'current_identity', arguments: {} });
    assert.equal(identity.isError, false);
    assert.equal(canonicalAddress(identity.structuredContent.address), cid);
    assert(JSON.stringify(identity).includes(role.bio));
    assert(JSON.stringify(identity).includes(role.persona));
  };
  await managed.runtime.startHarness(connect);
  const tools = new SupervisorOursTools();
  assert.equal((await tools.list('Agent')).identity.address, cid);
  assert.equal((await tools.call('Agent', { tool: 'current_identity' })).result.isError, false);
  assert.equal((await tools.call('Agent', { tool: 'generate_invite' })).result.isError, false);
  await assert.rejects(() => tools.call('Agent', { tool: 'choose_identity', arguments: { name: 'TestRoot' } }), /not exposed/);
  assert.equal((await tools.list('Agent')).identity.address, cid);
  await mcp.close();
  mcp = undefined;
  await managed.close(false);
  managed = undefined;
  managed = await prepareManagedAgent(role, dir, true);
  assert.equal(managed.runtime.snapshot.cid, cid);
  await managed.runtime.startHarness(connect);
  await mcp.close();
  mcp = undefined;
  await managed.close(false);
  managed = undefined;
  await releaseManagedAgent(role);
  assert(!(await control.listIdentities()).some((r) => r.name === 'Agent'));
  const permanent = { ...role, name: 'Permanent', identity: 'Permanent' };
  const permanentDir = join(process.env.OURS_FLEET_HOME, '.ours-fleet', 'agents', 'Permanent');
  mkdirSync(permanentDir, { recursive: true });
  writeFileSync(join(permanentDir, '.identity'), 'Permanent');
  managed = await prepareManagedAgent(permanent, permanentDir, false);
  const permanentCid = managed.runtime.snapshot.cid;
  const permanentProfile = await tools.call('Permanent', { tool: 'current_identity' });
  assert(JSON.stringify(permanentProfile).includes(permanent.bio));
  assert(JSON.stringify(permanentProfile).includes(permanent.persona));
  assert.equal((await tools.list('Permanent')).identity.address, permanentCid);
  assert.equal((await tools.call('Permanent', { tool: 'generate_invite' })).result.isError, false);
  await managed.close(true);
  managed = undefined;
  managed = await prepareManagedAgent(permanent, permanentDir, false);
  assert.equal(managed.runtime.snapshot.cid, permanentCid);
  await managed.close(true);
  managed = undefined;
  console.log(
    'PASS actual daemon + service + MCP bridge: temp restart retains CID; terminal cleans; permanent restart retains CID',
  );
} finally {
  await mcp?.close();
  await managed?.close(false);
  await control?.close();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(timer);
  clearTimeout(watchdog);
  gateway.closeAllConnections();
  await new Promise(resolve => gateway.close(resolve));
  if (oldHome === undefined) delete process.env.OURS_FLEET_HOME;
  else process.env.OURS_FLEET_HOME = oldHome;
  rmSync(root, { recursive: true, force: true });
}
