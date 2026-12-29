import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPair, generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { webSockets } from '@libp2p/websockets';
import { createLibp2p, type Libp2p } from 'libp2p';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createHostKey,
  createSealedEndpoint,
  fingerprint,
  hostPublicKey,
  SealedSocket,
  type Authorization,
  type SealedEndpoint,
  type SealedPeer,
} from '../../src/sealed/index.js';
import { ALIVE_PROTOCOL, HTTP_PROTOCOL } from '../../src/sealed/endpoint.js';
import type { Connection } from '../../src/sealed/stream-socket.js';

type Key = Awaited<ReturnType<typeof generateKeyPair<'Ed25519'>>>;
type Address = Parameters<Libp2p['dial']>[0];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const b64 = (raw: Uint8Array) => Buffer.from(raw).toString('base64url');
const read = async (message: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const part of message) parts.push(part as Buffer);
  return Buffer.concat(parts);
};
const listen = async (server: { listen(port: number, host: string): unknown }) => {
  server.listen(0, '127.0.0.1');
  await once(server as unknown as Server, 'listening');
  return ((server as unknown as Server).address() as AddressInfo).port;
};

/**
 * What a relay can read of a WebSocket: one direction, after the HTTP head, unmasked. Browsers mask
 * all they send, so a search in the raw bytes would miss even ordinary text.
 */
function readable(bytes: Buffer): string {
  const parts: Buffer[] = [];
  let at = bytes.indexOf('\r\n\r\n') + 4;
  while (at + 2 <= bytes.length) {
    const masked = (bytes[at + 1]! & 0x80) !== 0;
    let length = bytes[at + 1]! & 0x7f;
    let start = at + 2;
    if (length === 126) {
      length = bytes.readUInt16BE(start);
      start += 2;
    } else if (length === 127) {
      length = Number(bytes.readBigUInt64BE(start));
      start += 8;
    }
    const mask = masked ? bytes.subarray(start, (start += 4)) : undefined;
    const data = Buffer.from(bytes.subarray(start, start + length));
    if (mask) data.forEach((byte, i) => (data[i] = byte ^ mask[i % 4]!));
    parts.push(data);
    at = start + length;
  }
  return Buffer.concat(parts).toString('latin1');
}

/** A plain TCP relay in the place of Cloudflare: it records everything and can change it. */
async function relay(target: number) {
  const toDevice: Buffer[] = [];
  const toHost: Buffer[] = [];
  const sockets = new Set<Socket>();
  const state = { tamper: false };
  const server = createTcpServer((client) => {
    const host = connect({ port: target, host: '127.0.0.1', noDelay: true });
    client.setNoDelay(true);
    for (const socket of [client, host]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        client.destroy();
        host.destroy();
      });
    }
    client.on('data', (data) => {
      toHost.push(Buffer.from(data));
      if (state.tamper) data[data.length - 1]! ^= 1;
      host.write(data);
    });
    host.on('data', (data) => {
      toDevice.push(data);
      client.write(data);
    });
  });
  const port = await listen(server);
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { port, toDevice, toHost, state, cut: () => sockets.forEach((socket) => socket.destroy()) };
}

async function host(
  authorize: (publicKey: string) => Authorization,
  handler: (req: IncomingMessage, res: import('node:http').ServerResponse) => void,
  hostKey?: string,
) {
  const key = hostKey ?? createHostKey();
  const opened: string[] = [];
  const inner = createServer(handler);
  const endpoint: SealedEndpoint = await createSealedEndpoint({
    hostKey: key,
    server: inner,
    authorize,
    onConnection: (connection) => opened.push(connection.deviceId),
  });
  const outer = createServer((_req, res) => res.writeHead(404).end());
  outer.on('upgrade', (req, socket, head) => endpoint.handleUpgrade(req, socket, head));
  const port = await listen(outer);
  cleanups.push(async () => {
    await endpoint.close();
    outer.close();
  });
  return { key, endpoint, inner, opened, port };
}

async function device(key?: Key) {
  const node = await createLibp2p({
    privateKey: key ?? (await generateKeyPair('Ed25519')),
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: () => false },
    connectionMonitor: { enabled: false },
  });
  cleanups.push(() => node.stop());
  return node;
}

// Reuses the library's own address type without another direct dependency.
async function address(port: number, hostKey: string): Promise<Address> {
  const { multiaddr } = await import('@multiformats/multiaddr');
  const { publicKeyFromRaw } = await import('@libp2p/crypto/keys');
  const id = publicKeyFromRaw(Buffer.from(hostPublicKey(hostKey), 'base64url')).toString();
  return multiaddr(`/ip4/127.0.0.1/tcp/${port}/ws/p2p/${id}`) as unknown as Address;
}

async function call(
  connection: Connection,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
) {
  const stream = await connection.newStream(HTTP_PROTOCOL);
  const socket = new SealedSocket(stream, { publicKey: '', pairing: true });
  socket.on('error', () => {});
  const req = request({
    path,
    method: options.method ?? 'GET',
    headers: { host: 'workspace', connection: 'close', ...options.headers },
    createConnection: () => socket as unknown as Socket,
  });
  req.end(options.body);
  const [res] = (await once(req, 'response')) as [IncomingMessage];
  req.on('error', () => {}); // a cut after this point is reported by the response
  return res;
}

const peerOf = (req: IncomingMessage) => (req.socket as unknown as { sealed: SealedPeer }).sealed;

describe('sealed endpoint', () => {
  it('serves a proven device and shows the relay nothing readable', async () => {
    const pair = await generateKeyPair('Ed25519');
    const publicKey = b64(pair.publicKey.raw);
    const target = await host(
      (key) => (key === publicKey ? { deviceId: 'phone' } : undefined),
      async (req, res) => {
        const body = await read(req);
        res.setHeader('x-inner', 'ANSWER-HEADER-MARKER');
        res.end(JSON.stringify({ peer: peerOf(req), url: req.url, body: String(body) }));
      },
    );
    const way = await relay(target.port);
    const node = await device(pair);
    const connection = await node.dial(await address(way.port, target.key));
    const res = await call(connection, '/PATH-MARKER?q=1', {
      method: 'POST',
      headers: { 'x-device': 'another', authorization: 'CREDENTIAL-MARKER' },
      body: 'BODY-MARKER',
    });
    expect(JSON.parse(String(await read(res)))).toEqual({
      peer: { publicKey, deviceId: 'phone' },
      url: '/PATH-MARKER?q=1',
      body: 'BODY-MARKER',
    });
    expect(target.opened).toEqual(['phone']);
    for (const part of [way.toHost, way.toDevice]) {
      const text = readable(Buffer.concat(part));
      // The handshake names itself in plain text: this search finds what is readable.
      expect(text).toContain('/noise');
      expect(text.length).toBeGreaterThan(500);
      expect(text).not.toContain('MARKER');
      expect(text).not.toContain('HTTP/1.1');
    }
  });

  it('tells an unknown key that it is refused and never reaches the server', async () => {
    let requests = 0;
    const target = await host(
      () => undefined,
      (_req, res) => void (requests++, res.end()),
    );
    const connection = await (await device()).dial(await address(target.port, target.key));
    const res = await call(connection, '/');
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-ours-workspace-auth']).toBe('rejected');
    expect(requests).toBe(0);
    expect(target.opened).toEqual([]);
  });

  it('refuses when the decision itself fails', async () => {
    const target = await host(
      () => {
        throw new Error('records are not readable');
      },
      (_req, res) => void res.end(),
    );
    const connection = await (await device()).dial(await address(target.port, target.key));
    expect((await call(connection, '/')).statusCode).toBe(401);
  });

  it('marks a pairing connection, keeps it a pairing one, and limits their number', async () => {
    let paired: string | undefined;
    const target = await host(
      (key) => (key === paired ? { deviceId: 'new' } : 'pairing'),
      (req, res) => {
        const peer = peerOf(req);
        paired ??= peer.publicKey;
        res.end(JSON.stringify(peer));
      },
    );
    const pair = await generateKeyPair('Ed25519');
    const at = await address(target.port, target.key);
    const first = await (await device(pair)).dial(at);
    const pairing = { publicKey: b64(pair.publicKey.raw), pairing: true };
    expect(JSON.parse(String(await read(await call(first, '/pair'))))).toEqual(pairing);
    expect(JSON.parse(String(await read(await call(first, '/again'))))).toEqual(pairing);
    const second = await (await device(pair)).dial(at);
    expect(JSON.parse(String(await read(await call(second, '/'))))).toMatchObject({
      deviceId: 'new',
    });

    const others = await Promise.all(
      Array.from({ length: 17 }, async () => (await device()).dial(at)),
    );
    await expect
      .poll(() => others.filter((connection) => connection.status === 'open').length)
      .toBe(15);
  });

  it('ends open streams of a removed device at once and leaves other devices alone', async () => {
    const allowed = new Map<string, string>();
    let closed = 0;
    const target = await host(
      (key) => (allowed.has(key) ? { deviceId: allowed.get(key)! } : undefined),
      (req, res) => {
        req.socket.on('close', () => closed++);
        res.write('started');
      },
    );
    const at = await address(target.port, target.key);
    const open = async (id: string) => {
      const pair = await generateKeyPair('Ed25519');
      allowed.set(b64(pair.publicKey.raw), id);
      const node = await device(pair);
      const connection = await node.dial(at);
      const res = await call(connection, '/events');
      await once(res, 'data');
      return { pair, node, connection, res };
    };
    const lost = await open('lost');
    const kept = await open('kept');
    allowed.delete(b64(lost.pair.publicKey.raw));
    const failed = once(lost.res, 'error');
    expect(target.endpoint.closeDevice('lost')).toBe(1);
    await failed;
    await expect.poll(() => closed).toBe(1);
    expect(kept.connection.status).toBe('open');
    await expect.poll(() => lost.connection.status).not.toBe('open');
    const again = await lost.node.dial(at);
    expect((await call(again, '/events')).statusCode).toBe(401);
  });

  it('does not run a recorded write again, also after a restart with the same key', async () => {
    let writes = 0;
    const pair = await generateKeyPair('Ed25519');
    const handler = (_req: IncomingMessage, res: import('node:http').ServerResponse) =>
      void (writes++, res.end('ok'));
    const target = await host(() => ({ deviceId: 'phone' }), handler);
    const way = await relay(target.port);
    const connection = await (await device(pair)).dial(await address(way.port, target.key));
    await read(await call(connection, '/write', { method: 'POST', body: 'x' }));
    expect(writes).toBe(1);

    const replay = async (port: number) => {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.resume();
      for (const part of way.toHost.slice()) {
        if (!socket.destroyed) socket.write(part);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      socket.destroy();
    };
    await replay(target.port);
    expect(writes).toBe(1);
    const restarted = await host(() => ({ deviceId: 'phone' }), handler, target.key);
    await replay(restarted.port);
    expect(writes).toBe(1);
  });

  it('refuses another host key and a changed byte', async () => {
    let requests = 0;
    const target = await host(
      () => ({ deviceId: 'phone' }),
      (_req, res) => void (requests++, res.end('ok')),
    );
    const node = await device();
    await expect(node.dial(await address(target.port, createHostKey()))).rejects.toThrow();
    const way = await relay(target.port);
    const connection = await node.dial(await address(way.port, target.key));
    await read(await call(connection, '/'));
    way.state.tamper = true;
    await expect(
      Promise.race([
        call(connection, '/'),
        once(connection as unknown as EventTarget, 'close').then(() => {
          throw new Error('closed');
        }),
      ]),
    ).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it('holds back a large upload while the handler does not read', async () => {
    let release = () => {};
    const waiting = new Promise<void>((resolve) => (release = resolve));
    let received = 0;
    let buffered = 0;
    const target = await host(
      () => ({ deviceId: 'phone' }),
      async (req, res) => {
        await waiting;
        buffered = req.socket.readableLength + req.readableLength;
        for await (const part of req) received += (part as Buffer).length;
        res.end('done');
      },
    );
    const way = await relay(target.port);
    const connection = await (await device()).dial(await address(way.port, target.key));
    const size = 16 * 1024 * 1024;
    const answer = call(connection, '/upload', { method: 'POST', body: Buffer.alloc(size, 7) });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const sent = way.toHost.reduce((sum, part) => sum + part.length, 0);
    expect(sent).toBeLessThan(3 * 1024 * 1024);
    release();
    expect(String(await read(await answer))).toBe('done');
    expect(received).toBe(size);
    expect(buffered).toBeLessThan(1024 * 1024);
  });

  it('answers the liveness check and refuses a malformed upgrade', async () => {
    const target = await host(
      () => ({ deviceId: 'phone' }),
      (_req, res) => void res.end(),
    );
    const connection = await (await device()).dial(await address(target.port, target.key));
    const stream = await connection.newStream(ALIVE_PROTOCOL);
    const echoed = once(stream as unknown as EventTarget, 'message');
    stream.send(new Uint8Array([42]));
    const [event] = (await echoed) as [MessageEvent];
    expect([...event.data.subarray()]).toEqual([42]);

    const socket = connect(target.port, '127.0.0.1');
    socket.write('GET /sealed HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n');
    const [answer] = (await once(socket, 'data')) as [Buffer];
    expect(String(answer)).toContain('400 Bad Request');
  });

  it('derives the same public key as the library and rejects a damaged key', async () => {
    const key = createHostKey();
    const publicKey = hostPublicKey(key);
    const library = await generateKeyPairFromSeed('Ed25519', Buffer.from(key, 'base64url'));
    expect(publicKey).toBe(b64(library.publicKey.raw));
    expect(fingerprint(publicKey)).toMatch(/^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
    expect(() => hostPublicKey(key.slice(1))).toThrow('damaged');
    await expect(
      createSealedEndpoint({ hostKey: '', server: createServer(), authorize: () => undefined }),
    ).rejects.toThrow('damaged');
  });
});
