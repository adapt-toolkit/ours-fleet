/**
 * Telegram for Ours App through Fleet: authenticated routes only, targets resolved by Fleet (never from the request),
 * the token passed once and never returned, and the Owner's primary channel limited to a private chat that delivers to
 * Assistant and was paired from Telegram. The connector is a fake on loopback.
 */
import { agentId } from '../fixtures/agent-id.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { FleetError } from '../../src/application/errors.js';
import { ownerTelegramChannel } from '../../src/web/telegram-routes.js';

const boundary = { origin: 'http://127.0.0.1:49272', host: '127.0.0.1:49272' };
const headers = { host: '127.0.0.1:49272', origin: 'http://127.0.0.1:49272' };
const CID = 'A'.repeat(64);
const TOKEN = '123456:' + 'S'.repeat(35);

let root: string, previousHome: string | undefined, connector: Server, url: string;
const seen: Array<{ method: string; path: string; body: any }> = [];
let chats: any[] = [];
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ours-fleet-telegram-'));
  previousHome = process.env.OURS_FLEET_HOME; process.env.OURS_FLEET_HOME = root;
  seen.length = 0;
  chats = [
    { route: 'tg-dm', chatKey: '42', botToken: TOKEN, chatId: '42', chatType: 'private', title: 'Vit', target: { kind: 'agent', id: 'Assistant' }, connectedBy: { id: '42', label: 'Vit', verified: true } },
    { route: 'tg-group', chatKey: '-100', chatId: '-100', chatType: 'supergroup', title: 'Team', target: { kind: 'agent', id: 'Assistant' }, connectedBy: { id: '7', label: 'M', verified: true } },
    { route: 'tg-pasted', chatKey: '43', chatId: '43', chatType: 'private', title: 'P', target: { kind: 'agent', id: 'Assistant' }, connectedBy: { id: '', label: '', verified: false } },
  ];
  connector = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method!, path: req.url!, body });
    const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && req.url === '/bots') return send(200, { ok: true, bots: [{ name: 'ours', username: 'OursBot', polling: true, healthy: !!chats[0]?.revision, error: 'token_rejected', tokenMasked: 'leak', chats }] });
    if (req.method === 'GET' && req.url === '/connections') return send(200, { ok: true, connections: chats.map(c => ({ name: c.route, address: agentId(c.route) + '@' + 'B'.repeat(64) })) });
    if (req.method === 'POST' && req.url === '/bots' && body.name === 'conflicting')
      return send(409, { ok: false, error: 'invalid: ' + TOKEN, botToken: TOKEN, detail: 'PRIVATE_DIAGNOSTIC', tokenMasked:'leak' });
    if (req.method === 'POST' && req.url === '/bots') return send(201, { ok: true, name: body.name, username: 'OursBot' });
    if (req.method === 'PATCH' && req.url === '/bots/ours') return body.botToken === TOKEN ? send(200, { ok: true, name: 'ours', username: 'OursBot' }) : send(400, { ok: false, error: 'other_bot' });
    if (req.method === 'POST' && req.url === '/pairings') return send(201, { ok: true, code: 'ABCDEFGHJKMNPQRS', state: 'pending' });
    if (req.method === 'POST' && req.url === '/pairings/ABCDEFGHJKMNPQRS/confirm') return send(409, { ok: false, error: 'replace_required' });
    if (req.method === 'GET' && req.url === '/pairings/ABCDEFGHJKMNPQRS') return send(200, { ok: true, code: 'ABCDEFGHJKMNPQRS', state: 'observed', replaces: { route: 'tg-dm', target: { kind: 'agent', id: 'Assistant' } } });
    if (req.method === 'POST' && req.url === '/pairings/BBBBBBBBBBBBBBBB/confirm') return send(409, { ok: false, error: 'binding_changed' });
    if (req.method === 'PATCH' && req.url === '/connections/tg-group') return body.expectedRevision === 'i1.3' ? send(200, { ok: true, connection: { name: 'tg-group', revision: 'i1.4' } }) : send(409, { ok: false, error: 'binding_changed' });
    if (req.method === 'DELETE' && req.url?.startsWith('/connections/tg-group?')) return req.url.endsWith('expectedRevision=i1.4') ? send(200, { ok: true, removed: 'tg-group' }) : send(409, { ok: false, error: 'binding_changed' });
    return send(404, { ok: false, error: 'not found' });
  });
  connector.listen(0, '127.0.0.1');
  await once(connector, 'listening');
  url = `http://127.0.0.1:${(connector.address() as { port: number }).port}`;
});
afterEach(() => {
  connector.close();
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

it('lists, adds, pairs and chooses the primary channel only as an authenticated App session, with targets resolved by Fleet', async () => {
  const dir = mkdtempSync(join(root, 'web-'));
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const resolved: unknown[] = [];
  const server = await buildWebServer({
    audit: new AuditSink(join(dir, 'audit')),
    telegram: {
      connectorUrl: url,
      resolveTarget: async (target: { kind: string; id: string }) => {
        resolved.push(target);
        if (target.id === 'ghost') throw new FleetError('role_not_found', 'no identity');
        return { ...target, peerCid: CID, peerAgentId: agentId(target.id), label: target.id };
      },
    },
  } as any, boundary, { auth });
  try {
    const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
    const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
    const session = { ...headers, cookie, 'x-csrf-token': exchange.json().csrfToken as string, 'content-type': 'application/json' };
    // Like the App's client, a request without a body carries no content-type: Fastify parses a DELETE's body, and an
    // empty one declared as JSON is refused before the route runs (FST_ERR_CTP_EMPTY_JSON_BODY).
    const call = (method: string, path: string, payload?: unknown, h: Record<string, string> = session) =>
      server.app.inject({ method: method as any, url: path,
        headers: payload === undefined ? Object.fromEntries(Object.entries(h).filter(([key]) => key !== 'content-type')) : h,
        ...(payload === undefined ? {} : { payload }) });

    // Unauthenticated: refused, nothing reaches the connector.
    expect((await call('GET', '/api/v1/telegram/bots', undefined, headers)).statusCode).toBe(401);
    expect((await call('POST', '/api/v1/telegram/bots', { token: TOKEN }, { ...headers, 'content-type': 'application/json' })).statusCode).toBe(401);
    expect(seen).toEqual([]);

    // Listing never carries any part of a token.
    const listed = await call('GET', '/api/v1/telegram/bots');
    expect(listed.statusCode).toBe(200);
    expect(JSON.stringify(listed.json())).not.toContain('leak');
    expect(listed.body).not.toContain(TOKEN);
    const conflict = await call('POST', '/api/v1/telegram/bots', { name: 'conflicting', token: TOKEN });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body).not.toContain(TOKEN);
    expect(conflict.body).not.toContain('PRIVATE_DIAGNOSTIC');
    expect(conflict.body).not.toContain('leak');
    expect(listed.json().bots[0].chats.map((c: any) => c.mainOwnerChannel)).toEqual([false, false, false]);

    const settings = '/api/v1/telegram/statuses';
    const choice = { route: 'tg-dm', revision: 'r.1', workspace: 'https://app.test/nightly/workspace/a' };
    expect((await call('PUT', settings, choice, headers)).statusCode).toBe(401);
    expect((await call('GET', settings)).json().channel).toBeNull();
    for (const chat of chats) chat.revision = 'r.1';
    expect((await call('PUT', '/api/v1/telegram/owner-channel', { route:'tg-dm', revision:'old' })).statusCode).toBe(409);
    expect(ownerTelegramChannel()).toBeUndefined();
    for (const route of ['tg-pasted', 'tg-group', 'absent'])
      expect((await call('PUT', settings, { ...choice, route })).statusCode).toBe(409);
    expect((await call('PUT', settings, choice)).json().channel).toMatchObject(choice);
    expect((await call('GET', settings)).json().channel).toMatchObject(choice);
    expect((await call('PUT', settings, {route:null})).json().channel).toBeNull();
    for (const chat of chats) delete chat.revision;

    // Adding: the token goes to the connector once and is never echoed; a malformed one is refused locally.
    expect((await call('POST', '/api/v1/telegram/bots', { token: 'nope' })).statusCode).toBe(400);
    const added = await call('POST', '/api/v1/telegram/bots', { name: 'ours2', token: TOKEN });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({ name: 'ours2', username: 'OursBot' });
    expect(JSON.stringify(added.json())).not.toContain(TOKEN.slice(7));
    expect(seen.filter(r => r.method === 'POST' && r.path === '/bots').at(-1)!.body).toEqual({ name: 'ours2', botToken: TOKEN });

    // A rejected token is visible, and repairable with a new token for the same bot; neither response echoes it.
    expect(listed.json().bots[0]).toMatchObject({ healthy: false, error: 'token_rejected' });
    const repaired = await call('PATCH', '/api/v1/telegram/bots/ours', { token: TOKEN });
    expect(repaired.statusCode).toBe(200);
    expect(repaired.json()).toEqual({ name: 'ours', username: 'OursBot' });
    expect(seen.at(-1)!.body).toEqual({ botToken: TOKEN });
    const wrong = await call('PATCH', '/api/v1/telegram/bots/ours', { token: '999:' + 'W'.repeat(35) });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.message).toContain('different bot');
    expect(JSON.stringify(wrong.json())).not.toContain('W'.repeat(35));

    // Pairing: the connector receives Fleet's resolved identity, not anything the request claimed about it.
    const pairing = await call('POST', '/api/v1/telegram/pairings', { bot: 'ours', target: { kind: 'agent', id: 'Assistant', peerCid: 'F'.repeat(64) } });
    expect(pairing.statusCode).toBe(201);
    expect(seen.at(-1)!.body).toEqual({ botName: 'ours', target: { kind: 'agent', id: 'Assistant', peerCid: CID, peerAgentId: agentId('Assistant'), label: 'Assistant' } });
    expect((await call('POST', '/api/v1/telegram/pairings', { bot: 'ours', target: { kind: 'session', id: 'ghost' } })).statusCode).toBe(404);
    expect((await call('POST', '/api/v1/telegram/pairings', { bot: 'ours', target: { kind: 'room', id: 'x' } })).statusCode).toBe(400);
    // Confirm passes replace only when explicitly true; a needed replacement is a conflict.
    expect((await call('POST', '/api/v1/telegram/pairings/ABCDEFGHJKMNPQRS/confirm', { replace: 'yes' })).statusCode).toBe(409);
    expect(seen.at(-1)!.body).toEqual({ replace: false, expectedRoute: null, expectedRevision: null });
    // Replacing names the whole binding the person saw: route and revision.
    expect((await call('POST', '/api/v1/telegram/pairings/BBBBBBBBBBBBBBBB/confirm', { replace: true, expectedRoute: 'tg-x' })).statusCode).toBe(400);
    // The binding the person saw changed meanwhile: a retryable refusal naming it.
    const changed = await call('POST', '/api/v1/telegram/pairings/BBBBBBBBBBBBBBBB/confirm', { replace: true, expectedRoute: 'tg-x', expectedRevision: 'i1.2' });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error.message).toBe('This chat changed while you were confirming. Check it again.');
    expect(seen.at(-1)!.body).toEqual({ replace: true, expectedRoute: 'tg-x', expectedRevision: 'i1.2' });
    // Moving or disconnecting a chat is a compare-and-swap on the revision the person saw.
    expect((await call('PATCH', '/api/v1/telegram/connections/tg-group', { target: { kind: 'agent', id: 'Developer' } })).statusCode).toBe(400);
    const movedStale = await call('PATCH', '/api/v1/telegram/connections/tg-group', { target: { kind: 'agent', id: 'Developer' }, expectedRevision: 'i0.3' });
    expect(movedStale.statusCode).toBe(409);
    expect(movedStale.json().error.message).toBe('This chat changed while you were changing it. Check it again.');
    const moved = await call('PATCH', '/api/v1/telegram/connections/tg-group', { target: { kind: 'agent', id: 'Developer' }, expectedRevision: 'i1.3' });
    expect(moved.statusCode).toBe(200);
    expect(seen.at(-1)!.body).toEqual({ target: { kind: 'agent', id: 'Developer', peerCid: CID, peerAgentId: agentId('Developer'), label: 'Developer' }, expectedRevision: 'i1.3' });
    expect((await call('DELETE', '/api/v1/telegram/connections/tg-group')).statusCode).toBe(400);
    expect((await call('DELETE', '/api/v1/telegram/connections/tg-group?expectedRevision=i1.3')).statusCode).toBe(409);
    expect((await call('DELETE', '/api/v1/telegram/connections/tg-group?expectedRevision=i1.4')).statusCode).toBe(200);
    expect((await call('POST', '/api/v1/telegram/pairings/not-a-code/confirm', {})).statusCode).toBe(400);

    // Primary channel: a group, a pasted (unverified) chat or an unknown route are refused; a paired DM to Assistant is accepted.
    expect((await call('PUT', '/api/v1/telegram/owner-channel', { route: 'tg-group' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/v1/telegram/owner-channel', { route: 'tg-pasted' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/v1/telegram/owner-channel', { route: 'tg-none' })).statusCode).toBe(404);
    expect(ownerTelegramChannel()).toBeUndefined();
    const chosen = await call('PUT', '/api/v1/telegram/owner-channel', { route: 'tg-dm' });
    expect(chosen.statusCode).toBe(200);
    expect(ownerTelegramChannel()).toMatchObject({ route: 'tg-dm', bot: 'ours', chatId: '42', address: `${agentId('tg-dm')}@${'B'.repeat(64)}` });
    // No running Assistant in this test: the choice stands, and the response says Assistant was not told yet.
    expect(chosen.json().assistantNotified).toBe(false);
    // A pairing can never replace the primary channel's chat: refused before reaching the connector's confirm, and
    // the pairing shows it as the main channel.
    const before = seen.length;
    const replacing = await call('POST', '/api/v1/telegram/pairings/ABCDEFGHJKMNPQRS/confirm', { replace: true, expectedRoute: 'tg-dm', expectedRevision: 'i0.0' });
    expect(replacing.statusCode).toBe(409);
    expect(replacing.json().error.message).toContain('main channel');
    expect(seen.slice(before).some(r => r.path.endsWith('/confirm'))).toBe(false);
    expect((await call('GET', '/api/v1/telegram/pairings/ABCDEFGHJKMNPQRS')).json().replaces.mainOwnerChannel).toBe(true);
    expect((await call('GET', '/api/v1/telegram/bots')).json().bots[0].chats.map((c: any) => c.mainOwnerChannel)).toEqual([true, false, false]);
    // The bot carrying it cannot be removed, and its chat cannot move away from Assistant.
    expect((await call('DELETE', '/api/v1/telegram/bots/ours')).statusCode).toBe(409);
    expect((await call('PATCH', '/api/v1/telegram/connections/tg-dm', { target: { kind: 'agent', id: 'Developer' }, expectedRevision: 'i0.0' })).statusCode).toBe(409);
    expect((await call('DELETE', '/api/v1/telegram/owner-channel')).statusCode).toBe(200);
    expect(ownerTelegramChannel()).toBeUndefined();
  } finally { await server.app.close(); }
});

it('reports a connector that is not running as unavailable', async () => {
  const dir = mkdtempSync(join(root, 'web-'));
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const server = await buildWebServer({ audit: new AuditSink(join(dir, 'audit')),
    telegram: { connectorUrl: 'http://127.0.0.1:1', resolveTarget: async () => { throw new Error('unused'); } } } as any, boundary, { auth });
  try {
    const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
    const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
    const response = await server.app.inject({ method: 'GET', url: '/api/v1/telegram/bots', headers: { ...headers, cookie } });
    expect(response.json().error.message).toBe('The Telegram connector is not running on this host.');
  } finally { await server.app.close(); }
});

it('includes external failures in authenticated gateway settings and preserves Fleet warnings when Messenger is down', async () => {
  const credentialPath = join(root, 'credential');
  const profile = join(root, 'profile.json');
  writeFileSync(credentialPath, TOKEN, { mode: 0o600 });
  writeFileSync(profile, JSON.stringify({ endpoint: url + '/base/daemon', serverUrl: url + '/base',
    expectedInstanceId: '11111111-2222-3333-4444-555555555555', credentialPath }), { mode: 0o600 });
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(root));
  const server = await buildWebServer({ telegram: { resolveTarget: async () => { throw Error('unused'); } } } as any, boundary, { auth });
  try {
    vi.stubEnv('OURS_CONFIG', profile);
    vi.stubEnv('OURS_TG_CONTROL_URL', '');
    vi.stubEnv('OURS_TG_CONTROL_PORT', '');
    vi.stubEnv('OURS_TG_CONFIG', join(root, 'no-config'));
    const { setStatusChannel, sendTelegram } = await import('../../src/statuses/telegram.js');
    const channel = { route: 'dm', revision: 'r1', workspace: 'https://app.test/workspace/a', since: 'now' };
    setStatusChannel(channel);
    const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { ...headers, authorization: 'Bootstrap ' + server.auth.bootstrapSecret } });
    const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
    const path = '/api/v1/telegram/statuses';
    const get = async () => (await server.app.inject({method:'GET', url:path, headers:{...headers,cookie}})).json();
    const failedAt = '2026-01-03T10:11:12.000Z';
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({failedAt}))
      .mockResolvedValueOnce(Response.json({failedAt:null}))
      .mockResolvedValueOnce(Response.json({}, {status:409}))
      .mockResolvedValueOnce(Response.json({failedAt:'private detail'}));
    vi.stubGlobal('fetch', fetch);
    expect((await server.app.inject({method:'GET', url:path, headers})).statusCode).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
    const first = await get();
    expect(first.error).toContain(failedAt);
    expect(first.error).toContain('external agent');
    expect(String(fetch.mock.calls[0][0])).toBe(url + '/base/messenger/api/status-telegram');
    expect(fetch.mock.calls[0][1].headers['X-Ours-Api-Token']).toBe(TOKEN);
    expect((await get()).error).toBeUndefined();
    await sendTelegram(channel,'test');
    const unavailable = await get();
    expect(unavailable.channel).toEqual(channel);
    expect(unavailable.error).toMatch(/Fleet status.*Check the Messenger service/);
    expect(unavailable.error).not.toContain('private detail');
    setStatusChannel();
    expect((await get()).channel).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
    const put = () => server.app.inject({ method:'PUT', url:path, payload:channel,
      headers:{...headers,cookie,'x-csrf-token':exchange.json().csrfToken,'content-type':'application/json'} });
    const bots = { ok:true, bots:[{chats:[{...chats[0],route:'dm',revision:'r1'}]}] };
    const mismatch = {enabled:true,channel:{...channel,revision:'old'},failedAt:null};
    for (const result of [{enabled:false}, mismatch, {}]) {
      fetch.mockResolvedValueOnce(Response.json(bots)).mockResolvedValueOnce(Response.json(result));
      expect((await put()).json().error.message).toMatch(/Could not confirm external/);
      expect((await get()).channel).toBeNull();
    }
    fetch.mockResolvedValueOnce(Response.json(bots)).mockResolvedValueOnce(Response.json({enabled:true,channel}))
      .mockResolvedValueOnce(Response.json(mismatch));
    expect((await put()).statusCode).toBe(200);
    expect((await get()).error).toMatch(/different Telegram status settings/);
    setStatusChannel();
    const unsupported = {supported:false,enabled:false,channel:null,failedAt:null};
    fetch.mockResolvedValueOnce(Response.json(bots)).mockResolvedValueOnce(Response.json(unsupported))
      .mockResolvedValueOnce(Response.json(unsupported));
    expect((await put()).statusCode).toBe(200);
    expect(await get()).toEqual({channel:{...channel,since:expect.any(String)}});
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await server.app.close(); }
});
