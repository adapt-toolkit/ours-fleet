import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { WebAuth } from './auth.js';

/** Where a tunnel's WebSocket becomes a sealed channel. */
export const SEALED_PATH = '/sealed';
const IDENTITY_PATH = '/fleet/api/v1/workspace/identity';
/** Fleet-to-Fleet control on one computer; it proves itself with the binding's own credential and refuses forwarded requests. */
const BINDING_PATH = /^\/api\/v1\/layout-bindings\/[A-Za-z0-9_-]{1,128}\/control$/;

/**
 * The one address a workspace's tunnel leads to. Whoever runs the tunnel reads and writes everything
 * here, so it offers exactly the sealed channel and the workspace's public name. There is no
 * readable way in, whatever a request claims to be or whoever it claims to come from.
 */
export function createWorkspaceEndpoint(options: {
  auth: WebAuth;
  fleetOrigin: string;
  fleetHeaders: Record<string, string>;
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
}): { server: Server; close(): Promise<void> } {
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    if (path === IDENTITY_PATH && (req.method === 'GET' || req.method === 'HEAD')) { reply(200, options.auth.workspaceIdentity()); return; }
    if (req.method === 'POST' && BINDING_PATH.test(path)) {
      const upstream = httpRequest(options.fleetOrigin, { method: 'POST', path, headers: { ...req.headers, ...options.fleetHeaders, host: new URL(options.fleetOrigin).host } }, response => {
        res.writeHead(response.statusCode ?? 502, { 'content-type': response.headers['content-type'] ?? 'application/json', 'cache-control': 'no-store' });
        response.pipe(res);
      });
      upstream.on('error', () => { if (!res.headersSent) reply(502, { error: { code: 'upstream_unavailable', message: 'Service is unavailable' } }); else res.destroy(); });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
      return;
    }
    req.resume();
    reply(403, { error: { code: 'forbidden', message: 'This workspace answers through its sealed channel only. Update the App and this computer to the same release.' } });
  });
  const sockets = new Set<Socket>();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    // The channel proves both ends by itself. The page's origin is checked too, so that no other
    // site can make a visitor's browser open one.
    if (req.url !== SEALED_PATH || (req.headers.origin !== undefined && req.headers.origin !== options.auth.appOrigin)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    options.upgrade(req, socket, head);
  });
  return { server, async close() { for (const socket of sockets) socket.destroy(); if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); } };
}
