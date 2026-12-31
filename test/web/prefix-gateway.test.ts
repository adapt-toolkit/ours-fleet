import { request as sendHttp, createServer, type Server, type RequestListener } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createPrefixGateway } from '../../src/web/prefix-gateway.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { WorkspaceDeviceStore } from '../../src/web/workspace-devices.js';
import { PEER, deviceKey, pair, peer } from './device-fixture.js';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); cleanups.length = 0; });
async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function setup(handler: RequestListener) {
  const backend = createServer(handler); const origin = await listen(backend);
  cleanups.push(async () => { backend.closeAllConnections(); await new Promise<void>(resolve => backend.close(() => resolve())); });
  const dir = mkdtempSync(join(tmpdir(), 'gateway-')), store = new WorkspaceDeviceStore(dir);
  const auth = new WebAuth('http://localhost', 'localhost', Date.now, new TrustedDeviceStore(join(dir, 'trusted')), undefined, store, 'https://app.ours.network');
  auth.setBoundary(origin, new URL(origin).host);
  const gateway = createPrefixGateway({ auth, fleetOrigin: origin, fleetHeaders: { 'x-ours-gateway': 'passage' }, peer: peer(auth), services: [{ prefix: '/messenger', origin, headers: { 'x-ours-api-token': 'server-credential' } }] });
  const publicOrigin = await listen(gateway.server);
  const { publicKey, device } = pair(store), headers = { [PEER]: publicKey };
  cleanups.push(async () => { await gateway.close(); auth.shutdown(); rmSync(dir, { recursive: true, force: true }); }); return { backend, gateway, auth, store, device, publicKey, publicOrigin, headers };
}
describe('generic service prefix transport', () => {
  it('never forwards a browser-supplied notification producer selector', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const { publicOrigin, headers } = await setup((req, res) => { seen.push(req.headers); res.end('{}'); });
    const status = await new Promise<number>((resolve, reject) => {
      const req = sendHttp(publicOrigin + '/messenger/api/v1/summary', { headers: { ...headers, 'x-ours-notifications-producer': 'p'.repeat(43) } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end();
    });
    expect(status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]['x-ours-notifications-producer']).toBeUndefined();
    expect(seen[0]['x-ours-api-token']).toBe('server-credential');
  });
  it('passes unknown encoded paths and large binary bodies with server credentials', async () => {
    let url: string | undefined; let requestHeaders: any;
    const s = await setup((req, res) => {
      url = req.url; requestHeaders = req.headers;
      const chunks: Buffer[] = []; req.on('data', chunk => chunks.push(chunk)); req.on('end', () => {
        res.writeHead(418, { 'content-type': 'application/octet-stream', 'x-backend': 'yes' }); res.end(Buffer.concat(chunks));
      });
    });
    const bytes = Buffer.alloc(2 * 1024 * 1024, 171);
    const response = await fetch(s.publicOrigin + '/messenger/future/a%2Fb?q=a%2Bb', { method: 'POST', body: bytes,
      headers: { ...s.headers, 'x-ours-api-token': 'attacker', 'x-forwarded-host': 'attacker', cookie: 'ofs_session=forged', authorization: 'Bearer forged' } });
    expect(response.status).toBe(418); expect(response.headers.get('x-backend')).toBe('yes');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes); expect(url).toBe('/future/a%2Fb?q=a%2Bb');
    expect(requestHeaders.cookie).toBeUndefined(); expect(requestHeaders.authorization).toBeUndefined();
    expect(requestHeaders['x-forwarded-host']).toBeUndefined(); expect(requestHeaders['x-ours-api-token']).toBe('server-credential');
  });
  it('takes who is asking from the connection alone, for services and for Fleet itself', async () => {
    const seen: Array<Record<string, unknown>> = []; const s = await setup((req, res) => { seen.push(req.headers); res.end('ok'); });
    const claims = { authorization: `Bearer ${s.auth.deviceToken(s.device.id)}`, cookie: 'ofs_session=forged', origin: 'https://app.ours.network', 'x-ours-gateway': 'passage', 'x-ours-device': s.device.id };
    // No channel, an unknown key and a removed device get nothing, whatever the request says it is.
    for (const headers of [claims, { ...claims, [PEER]: deviceKey() }]) for (const path of ['/messenger/api/status', '/fleet/api/v1/roles', '/']) {
      const refused = await fetch(s.publicOrigin + path, { headers }); expect(refused.status, path).toBe(401);
      expect(refused.headers.get('x-ours-workspace-auth')).toBe('rejected'); await refused.text();
    }
    expect(seen).toHaveLength(0);
    const forged = { ...s.headers, authorization: 'Bearer forged', cookie: 'ofs_session=forged', origin: 'https://evil.example', host: 'evil.example', 'x-ours-gateway': 'forged', 'cf-ray': '1', 'x-forwarded-for': '203.0.113.1', 'sec-fetch-site': 'cross-site', 'x-resource-view': 'kept' };
    expect((await fetch(s.publicOrigin + '/fleet/api/v1/roles', { method: 'POST', headers: forged })).status).toBe(200);
    expect(seen[0]).toMatchObject({ 'x-ours-gateway': 'passage', origin: 'https://app.ours.network', authorization: claims.authorization, 'x-resource-view': 'kept' });
    for (const name of ['cookie', 'cf-ray', 'x-forwarded-for', 'sec-fetch-site']) expect(seen[0][name], name).toBeUndefined();
    expect(seen[0].host).not.toBe('evil.example');
    expect((await fetch(s.publicOrigin + '/messenger/api/status', { headers: forged })).status).toBe(200);
    for (const name of ['cookie', 'authorization', 'origin', 'x-ours-gateway']) expect(seen[1][name], name).toBeUndefined();
    s.auth.revokeWorkspaceDevice(s.device.id);
    expect((await fetch(s.publicOrigin + '/messenger/api/status', { headers: s.headers })).status).toBe(401);
    expect(seen).toHaveLength(2);
  });
  it('lets an unknown key ask only to be linked, and answers a repeated request the same', async () => {
    let calls = 0; const s = await setup((_req, res) => { calls++; res.end('ok'); });
    const publicKey = deviceKey(), code = s.store.mint(), url = s.publicOrigin + '/fleet/api/v1/devices/pair';
    const ask = (body: string, headers: Record<string, string> = { [PEER]: publicKey }, method = 'POST') => fetch(url, { method, headers, ...(method === 'POST' ? { body } : {}) });
    const body = JSON.stringify({ ...code, label: 'phone' });
    expect((await ask(body, {})).status).toBe(401); expect((await ask('', undefined, 'GET')).status).toBe(401);
    for (const [value, status] of [['', 400], ['null', 400], ['[', 400], [' '.repeat(5000), 400], [JSON.stringify({ ...code, enrollment: deviceKey(), label: 'phone' }), 403], [JSON.stringify({ ...code, workspaceId: 'other', label: 'phone' }), 403]] as const)
      expect((await ask(value)).status, value.slice(0, 20)).toBe(status);
    const linked = await (await ask(body)).json(); expect(linked).toMatchObject({ workspaceId: code.workspaceId, device: { label: 'phone' } });
    // The answer was lost: the same key asks again, now as a linked device.
    expect(await (await ask(body)).json()).toEqual(linked);
    expect((await ask(body, { [PEER]: deviceKey() })).status).toBe(403);
    expect(calls).toBe(0);
    expect((await fetch(s.publicOrigin + '/messenger/api/status', { headers: { [PEER]: publicKey } })).status).toBe(200);
  });
  it('streams immediately, cancels upstream and revokes open streams', async () => {
    let closed = 0;
    const s = await setup((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ready\n\n'); res.on('close', () => closed++); });
    const abort = new AbortController(); const response = await fetch(s.publicOrigin + '/messenger/events', { headers: s.headers, signal: abort.signal });
    const reader = response.body!.getReader(); expect(new TextDecoder().decode((await reader.read()).value)).toContain('ready');
    abort.abort(); await new Promise(resolve => setTimeout(resolve, 30)); expect(closed).toBe(1);
    const response2 = await fetch(s.publicOrigin + '/messenger/events', { headers: s.headers }); const reader2 = response2.body!.getReader(); await reader2.read();
    s.auth.revokeWorkspaceDevice(s.device.id); await expect(reader2.read()).rejects.toThrow(); await new Promise(resolve => setTimeout(resolve, 30)); expect(closed).toBe(2);
  });
  it('terminates downstream when an upstream response is cut off', async () => {
    const s = await setup((_req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.write('partial'); setTimeout(() => res.destroy(), 20); });
    const response = await fetch(s.publicOrigin + '/messenger/interrupted', { headers: s.headers, signal: AbortSignal.timeout(1000) });
    await expect(response.arrayBuffer()).rejects.not.toThrow(/timeout/i);
  });
  it('proxies WebSocket bytes and closes the device\'s connections when it is removed', async () => {
    const s = await setup((_req, res) => res.end()); const upstream = new WebSocketServer({ server: s.backend });
    upstream.on('connection', socket => socket.on('message', (bytes, binary) => socket.send(bytes, { binary })));
    const socket = new WebSocket(s.publicOrigin.replace('http:', 'ws:') + '/messenger/brand-new-ws', { headers: s.headers });
    await once(socket, 'open'); const reply = once(socket, 'message'); socket.send(Buffer.from([0, 1, 255])); expect((await reply)[0]).toEqual(Buffer.from([0, 1, 255]));
    const closed = once(socket, 'close'); s.auth.revokeWorkspaceDevice(s.device.id); await closed; await new Promise<void>(resolve => upstream.close(() => resolve()));
  });
});
