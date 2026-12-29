import { randomUUID } from 'node:crypto';
import { WorkspaceDeviceAuthError } from './workspace-devices.js';
import type { AuditSink } from './audit.js';
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { WebAuth } from './auth.js';
import { FleetError } from '../application/errors.js';
import type { SealedPeer } from '../sealed/index.js';

/** Each entry exposes one dedicated backend listener. Endpoint dispatch stays upstream. */
export interface ServiceTarget {
  prefix: string;
  origin: string;
  upstreamPrefix?: string;
  /** Server-side service credentials; never taken from browser headers. */
  headers?: Record<string, string>;
}
export interface GatewayOptions {
  auth: WebAuth;
  fleetOrigin: string;
  services: ServiceTarget[];
  /** Bounded unauthorized-response diagnostics: fixed service/action enums only. */
  audit?: Pick<AuditSink, 'record'>;
  /** Sent with every request to Fleet itself, which takes requests from this process's gateway only. */
  fleetHeaders?: Record<string, string>;
  /**
   * What the sealed channel under this connection proved. Who is asking comes from here alone;
   * whatever the request itself says about that is dropped. Without it nothing is served.
   */
  peer(request: IncomingMessage): SealedPeer | undefined;
}
export const PAIR_PATH = '/fleet/api/v1/devices/pair';
const PAIR_BODY_LIMIT = 4096;
/** Everything by which a request could claim an identity, an origin or a route of its own. */
const CLAIMS = /^(?:cookie|authorization|proxy-authorization|origin|referer|host|forwarded|via|x-real-ip|x-csrf-token|x-ours-.*|x-forwarded-.*|sec-fetch-.*|cf-.*|cdn-loop)$/;
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
function headersFor(message: IncomingMessage): OutgoingHttpHeaders {
  const denied = new Set([...hopHeaders, ...(message.headers.connection ?? '').split(',').map(x => x.trim().toLowerCase())]);
  return Object.fromEntries(Object.entries(message.headers).filter(([key]) => !denied.has(key)));
}

/** Raw transport deliberately runs outside Fastify's JSON parser and body limits. */
export function createPrefixGateway(options: GatewayOptions) {
  const auth = options.auth;
  let auditWindow = Date.now(), auditCount = 0;
  const rejected = (requestId: string, prefix: string, result: 'device_rejected' | 'gateway_rejected' | 'upstream_401') => {
    if (Date.now() - auditWindow >= 60_000) { auditWindow = Date.now(); auditCount = 0; }
    if (auditCount++ >= 60) return;
    void options.audit?.record({ requestId, action: 'gateway' + prefix.replaceAll('/', '.'), result, errorCode: 'unauthorized' }).catch(() => {});
  };
  const services = options.services.map(target => {
    if (!/^\/[a-z][a-z0-9-]*$/.test(target.prefix) || target.prefix === '/fleet') throw new Error('invalid service prefix');
    const origin = new URL(target.origin);
    if(target.upstreamPrefix && !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(target.upstreamPrefix))throw new Error('invalid upstream service prefix');
    if (!['http:', 'https:'].includes(origin.protocol) || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) throw new Error('service target must be an HTTP origin');
    return { ...target, origin: origin.origin };
  });
  if (new Set(services.map(x => x.prefix)).size !== services.length) throw new Error('duplicate service prefix');
  const select = (req: IncomingMessage) => {
    const raw = req.url ?? '/';
    if (!raw.startsWith('/') || raw.startsWith('//')) throw new Error('invalid request target');
    const path = raw.split('?')[0];
    const service = services.find(x => path === x.prefix || path.startsWith(x.prefix + '/'));
    const fleet = path === '/fleet/api' || path.startsWith('/fleet/api/');
    return { service, origin: service?.origin ?? options.fleetOrigin,
      path: service ? (service.upstreamPrefix || '')+(raw.slice(service.prefix.length) || '/').replace(/^\?/, '/?') : fleet ? raw.slice('/fleet'.length) : raw };
  };
  /** The request as its proven device makes it, and as nothing else. */
  const prepare = (req: IncomingMessage, upgrade = false) => {
    const route = select(req), peer = options.peer(req);
    if (!peer || peer.deviceId === undefined) throw new WorkspaceDeviceAuthError();
    const own = Object.fromEntries(Object.entries(headersFor(req)).filter(([name]) => !CLAIMS.test(name)));
    const authHeaders = { host: new URL(options.fleetOrigin).host, authorization: `Bearer ${auth.deviceToken(peer.deviceId)}` };
    const session = auth.authenticate({ headers: authHeaders } as FastifyRequest, Boolean(route.service) && !upgrade && !['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? 'GET'));
    const headers: OutgoingHttpHeaders = route.service
      ? { ...own, ...route.service.headers, host: new URL(route.origin).host }
      : { ...own, ...authHeaders, ...(auth.appOrigin ? { origin: auth.appOrigin } : {}), ...options.fleetHeaders };
    if (upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; }
    return { ...route, headers, session, authHeaders };
  };
  /** Links the key this connection proved. Answered here: only the connection can say which key that is. */
  const pair = async (req: IncomingMessage, res: ServerResponse, peer: SealedPeer) => {
    const reply = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req) { if ((size += chunk.length) > PAIR_BODY_LIMIT) throw new FleetError('invalid_request', 'device link request is too large'); chunks.push(chunk as Buffer); }
      let input: unknown; try { input = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* reported below */ }
      if (!input || typeof input !== 'object') throw new FleetError('invalid_request', 'device link body required');
      const linked = auth.pairWorkspaceDevice(peer.publicKey, input);
      void options.audit?.record({ requestId: randomUUID(), action: 'devices.pair', result: 'succeeded' }).catch(() => {});
      reply(200, linked);
    } catch (error) {
      const code = error instanceof FleetError ? error.code : 'internal';
      void options.audit?.record({ requestId: randomUUID(), action: 'devices.pair', result: 'rejected', errorCode: code }).catch(() => {});
      reply(code === 'rate_limited' ? 429 : code === 'forbidden' ? 403 : code === 'internal' ? 500 : 400, { error: { code, message: error instanceof FleetError ? error.message : 'Device could not be linked' } });
    }
  };
  const track = (authHeaders: IncomingMessage['headers'], session: { id: string; absoluteExpiresAt: number }, close: () => void, neutral = false) => {
    const unbind = auth.bindTransport(session, close);
    const timer = setInterval(() => {
      if (neutral) { if (!auth.sessionValid(session)) close(); }
      else try { auth.authenticate({ headers: authHeaders } as FastifyRequest); } catch { close(); }
    }, neutral ? 1000 : 30_000);
    timer.unref();
    return () => { clearInterval(timer); unbind(); };
  };
  const server = createServer((req, res) => {
    const requestId = randomUUID();
    let route: ReturnType<typeof prepare>;
    try {
      const peer = options.peer(req);
      if (peer && req.method === 'POST' && req.url === PAIR_PATH) { void pair(req, res, peer); return; }
      route = prepare(req);
    }
    catch (error) {
      const code = (error as { code?: string }).code;
      const deviceRejected = error instanceof WorkspaceDeviceAuthError;
      if (code === 'unauthorized') rejected(requestId, '/auth', deviceRejected ? 'device_rejected' : 'gateway_rejected');
      res.writeHead(code === 'unauthorized' ? 401 : 403, { 'content-type': 'application/json', 'cache-control': 'no-store',
        ...(code === 'unauthorized' ? { 'x-ours-request-id': requestId } : {}),
        ...(deviceRejected ? { 'x-ours-workspace-auth': 'rejected' } : {}) });
      res.end(JSON.stringify({ error: { code: code ?? 'forbidden', message: (error as Error).message } }));
      return;
    }
    const upstream = (route.origin.startsWith('https:') ? httpsRequest : httpRequest)(route.origin, {
      method: req.method, path: route.path, headers: route.headers,
    }, response => {
      const headers = headersFor(response);
      if (route.service) {
        delete headers['set-cookie'];
        // Only Fleet may assert device rejection; never trust a service's marker or correlation id.
        delete headers['x-ours-workspace-auth'];
        delete headers['x-ours-request-id'];
        if (response.statusCode === 401) {
          headers['x-ours-request-id'] = requestId;
          headers['x-ours-workspace-auth'] = 'service';
          rejected(requestId, route.service.prefix, 'upstream_401');
        }
        for (const key of Object.keys(headers)) if (key.startsWith('access-control-')) delete headers[key];
      }
      res.writeHead(response.statusCode ?? 502, headers);
      // Streaming headers, upstream errors included,
      // must reach the client before the first event or body byte arrives.
      res.flushHeaders();
      response.on('error', () => res.destroy());
      response.on('aborted', () => res.destroy());
      response.on('close', () => { if (!response.complete) res.destroy(); });
      response.pipe(res);
      res.on('close', () => response.destroy());
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'upstream_unavailable', message: 'Service is unavailable' } }));
    });
    const neutral = req.method === 'GET' && route.service?.prefix === '/notifications'
      && new URL(req.url ?? '/', 'http://gateway.invalid').searchParams.get('resources') === '1'
      && new URL(req.url ?? '/', 'http://gateway.invalid').pathname === '/notifications/api/v1/events';
    const untrack = track(route.authHeaders, route.session, () => { upstream.destroy(); res.destroy(); }, neutral);
    res.on('close', untrack);
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const sockets = new Set<Socket>();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    let route: ReturnType<typeof prepare>;
    try { route = prepare(req, true); }
    catch { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    const upstream = (route.origin.startsWith('https:') ? httpsRequest : httpRequest)(route.origin, {
      method: req.method, path: route.path, headers: route.headers,
    });
    upstream.on('upgrade', (response, peer, upstreamHead) => {
      const headers = headersFor(response);
      headers.connection = 'Upgrade'; headers.upgrade = 'websocket';
      delete headers['set-cookie'];
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(value => `${k}: ${value}\r\n`)).join('')}\r\n`);
      if (head.length) peer.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      const untrack = track(route.authHeaders, route.session, () => { peer.destroy(); socket.destroy(); });
      socket.on('close', untrack);
      peer.pipe(socket); socket.pipe(peer);
      peer.on('error', () => socket.destroy()); socket.on('error', () => peer.destroy());
      socket.on('close', () => peer.destroy()); peer.on('close', () => socket.destroy());
    });
    upstream.on('response', response => { socket.end(`HTTP/1.1 ${response.statusCode ?? 502} Rejected\r\nConnection: close\r\n\r\n`); response.destroy(); });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.end();
  });
  return { server, async close() { for (const socket of sockets) socket.destroy(); if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}
