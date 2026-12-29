import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createPrefixGateway } from '../../src/web/prefix-gateway.js';
import { WebAuth } from '../../src/web/auth.js';
import { WorkspaceDeviceStore } from '../../src/web/workspace-devices.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { PEER, pair, peer } from './device-fixture.js';

for (const status of [200, 401, 502]) {
  it(`forwards upstream ${status} headers before the first service body byte`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-response-headers-'));
    const appOrigin = 'https://app.ours.network', store = new WorkspaceDeviceStore(dir);
    const auth = new WebAuth('http://localhost', 'localhost', Date.now, new TrustedDeviceStore(join(dir, 'trusted')), undefined, store, appOrigin);
    const device = pair(store);
    let upstreamResponse: ServerResponse | undefined, wroteBody = false;
    const backend = createServer((_req, res) => {
      upstreamResponse = res;
      res.writeHead(status, { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*', 'x-ours-workspace-auth': 'rejected' });
      res.flushHeaders(); // The first event or error body is deliberately held.
    });
    backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
    const upstreamOrigin = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
    const gateway = createPrefixGateway({ auth, peer: peer(auth), fleetOrigin: upstreamOrigin, services: [{ prefix: '/messenger', origin: upstreamOrigin }] });
    gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening');
    const origin = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
    auth.setBoundary(upstreamOrigin, new URL(upstreamOrigin).host);
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetch(origin + '/messenger/api/events', {
        headers: { [PEER]: device.publicKey }, signal: controller.signal,
      });
      expect(wroteBody).toBe(false);
      expect(response.status).toBe(status);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(response.headers.get('x-ours-workspace-auth')).toBe(status === 401 ? 'service' : null);
      expect(store.valid(device.device.id)).toBe(true);
      if (status === 200) {
        wroteBody = true; upstreamResponse!.write('event: sync_required\ndata: {}\n\n');
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('sync_required');
        const closed = once(upstreamResponse!, 'close'); controller.abort(); await closed;
      } else {
        const read = response.body!.getReader().read(); upstreamResponse!.destroy();
        await expect(read).rejects.toThrow(); // Preserve transport failure after headers; never manufacture a healthy body.
      }
    } finally {
      clearTimeout(deadline); controller.abort(); await gateway.close(); auth.shutdown();
      backend.closeAllConnections(); await new Promise<void>(resolve => backend.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

it('forwards resource binding headers and keeps a neutral stream open until its device is removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-neutral-'));
  let now = Date.now(); const store = new WorkspaceDeviceStore(dir, () => now);
  const auth = new WebAuth('http://localhost', 'localhost', () => now, new TrustedDeviceStore(join(dir, 'trusted')), undefined, store, 'https://app.ours.network');
  const backend = createServer((req, res) => {
    expect(req.headers['x-resource-baseline']).toBe('baseline');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'X-Resource-Producer': 'generation', 'X-Resource-Revision': '7',
      'X-Resource-Source-Generation': 'generation', 'X-Resource-Source-Position': '7' }); res.flushHeaders();
  });
  backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
  const upstream = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
  const gateway = createPrefixGateway({ auth, peer: peer(auth), fleetOrigin: upstream, services: [{ prefix: '/notifications', origin: upstream }] });
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening');
  const origin = `http://127.0.0.1:${(gateway.server.address() as { port: number }).port}`;
  auth.setBoundary(upstream, new URL(upstream).host);
  const { publicKey, device } = pair(store);
  const controller = new AbortController();
  try {
    const response = await fetch(origin + '/notifications/api/v1/events?resources=1', {
      headers: { [PEER]: publicKey, 'X-Resource-Baseline': 'baseline' }, signal: controller.signal,
    });
    expect(response.status).toBe(200); expect(response.headers.get('x-resource-producer')).toBe('generation');
    const reading = response.body!.getReader().read(); let settled = false; void reading.catch(() => {}).finally(() => { settled = true; });
    now += 400 * 86_400_000; await new Promise(resolve => setTimeout(resolve, 1100)); expect(settled).toBe(false);
    auth.revokeWorkspaceDevice(device.id);
    const deadline = setTimeout(() => controller.abort(Error('neutral stream outlived its device')), 2500);
    try { await expect(reading).rejects.not.toThrow('neutral stream outlived its device'); }
    finally { clearTimeout(deadline); }
  } finally {
    controller.abort(); await gateway.close(); auth.shutdown(); backend.closeAllConnections();
    await new Promise<void>(resolve => backend.close(() => resolve())); rmSync(dir, { recursive: true, force: true });
  }
});
