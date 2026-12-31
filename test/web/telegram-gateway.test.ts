/**
 * Telegram through the Ours server gateway, as the installer lays it out in gateway mode (installer lib/gateway.mjs):
 * the connector has no host port; the gateway serves it at `<serverUrl>/tg-connector/` (prefix stripped) only when the
 * request carries the host's Ours API credential (`X-Ours-Api-Token`, checked by the daemon), and answers 401 without
 * it, 404 for a route it does not serve, and 502 when the connector does not answer. The gateway here is a stand-in
 * with exactly that contract; the host finds it through its gateway client profile, as installed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { connectorEndpoint } from '../../src/web/telegram-routes.js';

const boundary = { origin: 'http://127.0.0.1:49272', host: '127.0.0.1:49272' };
const headers = { host: '127.0.0.1:49272', origin: 'http://127.0.0.1:49272' };
const INSTANCE = '11111111-2222-3333-4444-555555555555';
const ISSUED = 'issued-credential-' + 'c'.repeat(24);

let root: string, gateway: Server, origin: string, mode: 'up' | 'down' | 'disabled';
const seen: Array<{ path: string; token?: string }> = [];
const saved: Record<string, string | undefined> = {};
const setEnv = (key: string, value: string | undefined) => {
  if (!(key in saved)) saved[key] = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
};
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ours-fleet-tg-gateway-'));
  seen.length = 0; mode = 'up';
  gateway = createServer((req, res) => {
    const token = req.headers['x-ours-api-token'] as string | undefined;
    seen.push({ path: req.url!, token });
    const html = (status: number, title: string) => { res.writeHead(status, { 'content-type': 'text/html' }); res.end(`<html><title>${title}</title></html>`); };
    const prefix = '/base/tg-connector/';
    if (!req.url!.startsWith(prefix) || mode === 'disabled') return html(404, '404 Not Found');
    if (token !== ISSUED) return html(401, '401 Authorization Required');
    if (mode === 'down') return html(502, '502 Bad Gateway');
    // The connector itself, behind the rewrite.
    const path = '/' + req.url!.slice(prefix.length);
    res.writeHead(path === '/bots' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(path === '/bots' ? { ok: true, bots: [{ name: 'ours', username: 'OursBot', polling: true, chats: [] }] } : { ok: false, error: 'not found' }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
  const credentialPath = join(root, 'daemon-token'), profilePath = join(root, 'profile.json');
  writeFileSync(credentialPath, ISSUED + '\n', { mode: 0o600 });
  writeFileSync(profilePath, JSON.stringify({ endpoint: origin + '/base/daemon', serverUrl: origin + '/base', expectedInstanceId: INSTANCE, credentialPath }), { mode: 0o600 });
  setEnv('OURS_FLEET_HOME', root);
  setEnv('OURS_CONFIG', profilePath);
  setEnv('OURS_TG_CONFIG', join(root, 'no-local-connector.json'));
  setEnv('OURS_TG_CONTROL_URL', undefined);
  setEnv('OURS_TG_CONTROL_PORT', undefined);
});
afterEach(() => {
  gateway.close();
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; delete saved[key]; }
  rmSync(root, { recursive: true, force: true });
});

it('resolves a gateway installation to <serverUrl>/tg-connector with the host credential; explicit and local setups keep their direct address', () => {
  const gatewayEndpoint = connectorEndpoint(process.env);
  expect(gatewayEndpoint.via).toBe('gateway');
  expect(gatewayEndpoint.base).toBe(origin + '/base/tg-connector');
  expect(gatewayEndpoint.credential!()).toBe(ISSUED);
  // A connector installed on this host, or an explicit address, is used directly, without a credential.
  const localConfig = join(root, 'local.json');
  writeFileSync(localConfig, JSON.stringify({ controlPort: 4051 }));
  expect(connectorEndpoint({ ...process.env, OURS_TG_CONFIG: localConfig })).toEqual({ base: 'http://127.0.0.1:4051', via: 'local' });
  expect(connectorEndpoint({ ...process.env, OURS_TG_CONTROL_URL: 'http://127.0.0.1:5051/' })).toEqual({ base: 'http://127.0.0.1:5051', via: 'local' });
  // No profile and no local connector: the connector's default loopback port.
  expect(connectorEndpoint({ OURS_TG_CONFIG: join(root, 'none.json'), OURS_CONFIG: join(root, 'missing-profile.json') })).toEqual({ base: 'http://127.0.0.1:3051', via: 'local' });
});

it('reaches Telegram through the gateway with the credential, and names unreachable, refused, disabled and down distinctly', async () => {
  const dir = mkdtempSync(join(root, 'web-'));
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const server = await buildWebServer({
    audit: new AuditSink(join(dir, 'audit')),
    telegram: { resolveTarget: async () => { throw new Error('unused'); } },
  } as any, boundary, { auth });
  try {
    const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
    const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
    const list = () => server.app.inject({ method: 'GET', url: '/api/v1/telegram/bots', headers: { ...headers, cookie } });

    const listed = await list();
    expect(listed.statusCode).toBe(200);
    expect(listed.json().bots[0]).toMatchObject({ name: 'ours', username: 'OursBot' });
    expect(seen.at(-1)).toEqual({ path: '/base/tg-connector/bots', token: ISSUED });

    const reason = async () => {
      const r = await list();
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      expect(r.body).not.toContain(ISSUED);
      return { status: r.statusCode, message: String(r.json().error?.message ?? '') };
    };
    // A credential the gateway refuses.
    writeFileSync(process.env.OURS_CONFIG!.replace('profile.json', 'daemon-token'), 'wrong\n', { mode: 0o600 });
    expect((await reason()).message).toMatch(/refused this host's Ours credential/);
    writeFileSync(process.env.OURS_CONFIG!.replace('profile.json', 'daemon-token'), ISSUED, { mode: 0o600 });
    // Telegram not enabled on the server (the gateway has no route for it).
    mode = 'disabled';
    expect((await reason()).message).toMatch(/Telegram is not enabled on this Ours server/);
    // The connector container not answering behind the gateway.
    mode = 'down';
    expect((await reason()).message).toMatch(/not answering through the Ours server gateway \(HTTP 502\)/);
    // The gateway itself unreachable.
    mode = 'up';
    const closed = once(gateway, 'close');
    gateway.close(); gateway.closeAllConnections();
    await closed;
    expect((await reason()).message).toMatch(/server gateway is not answering/);
    // None of them is the old blanket "not running", and no response carries the credential.
    for (const r of seen) expect(r.path.startsWith('/base/tg-connector/')).toBe(true);
  } finally {
    await server.app.close();
  }
});
