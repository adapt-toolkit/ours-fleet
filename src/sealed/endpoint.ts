import type { IncomingMessage, Server } from 'node:http';
import { connect as connectTcp } from 'node:net';
import type { Duplex } from 'node:stream';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { webSockets } from '@libp2p/websockets';
import { createLibp2p, type Libp2pOptions } from 'libp2p';
import { encodeKey, hostSeed } from './host-key.js';
import { SealedSocket, type Connection, type SealedPeer } from './stream-socket.js';

/** One HTTP/1.1 exchange, or one WebSocket, per stream. */
export const HTTP_PROTOCOL = '/ours/sealed-http/1';
/** Returns the bytes it gets; lets a device check a connection after it was in the background. */
export const ALIVE_PROTOCOL = '/ours/sealed-alive/1';

const PAIRING_MS = 60_000;
const MAX_PAIRING = 16;
const REFUSED_MS = 10_000;
const MAX_REFUSED = 16;
const MAX_CONNECTIONS = 300;
const MAX_STREAMS = 512;
// Must stay below the library's 4 MiB read buffer limit: it aborts a paused stream above that.
const MAX_STREAM_WINDOW = 2 * 1024 * 1024;
const PING_MS = 30_000;

export type Authorization = { deviceId: string } | 'pairing' | undefined;

export interface SealedConnection {
  readonly deviceId: string;
  /** Ends the connection with every request, stream and socket in it. */
  close(reason?: string): void;
}

export interface SealedEndpointOptions {
  /** From `createHostKey`. */
  hostKey: string;
  /** Receives every accepted stream as a connection; `req.socket.sealed` names the peer. */
  server: Server;
  /**
   * Decides for a key that the handshake has proven. Called when a connection opens; ending
   * connections that are already open is `closeDevice`.
   */
  authorize(publicKey: string): Authorization;
  onConnection?(connection: SealedConnection): void;
}

export interface SealedEndpoint {
  /** Takes over an HTTP upgrade request that the caller has matched to the sealed path. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Ends all connections of a device at once and returns how many there were. */
  closeDevice(deviceId: string): number;
  close(): Promise<void>;
}

type Admitted = { peer?: SealedPeer; timer?: NodeJS.Timeout };

// A refused device learns it inside the sealed channel, so nobody on the way can fake it.
// `x-ours-sealed` tells the App's transport to drop this connection before it tries again.
const REFUSED = Buffer.from(
  [
    'HTTP/1.1 401 Unauthorized',
    'x-ours-workspace-auth: rejected',
    'x-ours-sealed: refused',
    'content-length: 0',
    'connection: close',
    '\r\n',
  ].join('\r\n'),
);

// The library's debug output contains addresses and keys; it stays off whatever DEBUG says.
const silent = Object.assign(() => {}, {
  enabled: false,
  error: () => {},
  trace: () => {},
  newScope: () => silent,
}) as unknown as ReturnType<NonNullable<Libp2pOptions['logger']>['forComponent']>;

export async function createSealedEndpoint(options: SealedEndpointOptions): Promise<SealedEndpoint> {
  const { server, authorize, onConnection } = options;
  const admitted = new Map<Connection, Admitted>();
  const bridges = new Set<Duplex>();

  const node = await createLibp2p({
    privateKey: await generateKeyPairFromSeed('Ed25519', hostSeed(options.hostKey)),
    logger: { forComponent: () => silent },
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
    transports: [webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [
      yamux({
        maxInboundStreams: MAX_STREAMS,
        maxEarlyStreams: MAX_STREAMS,
        streamOptions: { maxStreamWindowSize: MAX_STREAM_WINDOW },
      }),
    ],
    connectionManager: {
      maxConnections: MAX_CONNECTIONS,
      maxIncomingPendingConnections: 64,
      // Every connection comes from this process, so a limit per address would be a global one.
      inboundConnectionThreshold: 1_000,
    },
    connectionMonitor: { pingInterval: PING_MS },
  });

  const countWhere = (test: (entry: Admitted) => boolean) =>
    [...admitted.values()].filter(test).length;

  function admit(connection: Connection): Admitted {
    const known = admitted.get(connection);
    if (known) return known;
    const entry: Admitted = {};
    const raw = connection.remotePeer.publicKey?.raw;
    const publicKey = raw && encodeKey(raw);
    let answer: Authorization;
    try {
      answer = publicKey ? authorize(publicKey) : undefined;
    } catch {
      answer = undefined;
    }
    const limit = (ms: number) => {
      entry.timer = setTimeout(() => connection.abort(new Error('Time is over')), ms);
      entry.timer.unref();
    };
    if (publicKey && answer && answer !== 'pairing') {
      const { deviceId } = answer;
      entry.peer = { publicKey, deviceId };
      admitted.set(connection, entry);
      onConnection?.({
        deviceId,
        close: (reason) => connection.abort(new Error(reason ?? 'Closed by the computer')),
      });
      return entry;
    }
    const pairing = publicKey !== undefined && answer === 'pairing';
    const full = pairing
      ? countWhere((other) => other.peer?.pairing === true) >= MAX_PAIRING
      : countWhere((other) => !other.peer) >= MAX_REFUSED;
    if (pairing && !full) entry.peer = { publicKey, pairing: true };
    admitted.set(connection, entry);
    if (full) connection.abort(new Error('Too many connections'));
    else limit(pairing ? PAIRING_MS : REFUSED_MS);
    return entry;
  }

  node.addEventListener('connection:open', (event) => void admit(event.detail));
  node.addEventListener('connection:close', (event) => {
    const connection = event.detail;
    clearTimeout(admitted.get(connection)?.timer);
    admitted.delete(connection);
    // Keys that were never paired must not collect in the library's peer list.
    if (node.getConnections(connection.remotePeer).length === 0)
      void node.peerStore.delete(connection.remotePeer).catch(() => {});
  });

  await node.handle(
    HTTP_PROTOCOL,
    (stream, connection) => {
      if (connection.status !== 'open') return stream.abort(new Error('Connection ended'));
      const { peer } = admit(connection);
      if (!peer) {
        stream.send(REFUSED);
        return void stream.close().catch(() => {});
      }
      const socket = new SealedSocket(stream, peer);
      // The HTTP server reports its own errors; a cut stream alone must not end the process.
      socket.on('error', () => {});
      server.emit('connection', socket);
    },
    { maxInboundStreams: MAX_STREAMS },
  );
  await node.handle(ALIVE_PROTOCOL, (stream) => {
    stream.addEventListener('message', (event) => {
      if (stream.writeStatus !== 'writable') return;
      stream.send(event.data);
      void stream.close().catch(() => {});
    });
  });

  const port = Number(/\/tcp\/(\d+)/.exec(String(node.getMultiaddrs()[0]))?.[1]);

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const key = request.headers['sec-websocket-key'];
    const version = request.headers['sec-websocket-version'];
    socket.on('error', () => socket.destroy());
    if (request.method !== 'GET' || !key || version !== '13' || bridges.size >= MAX_CONNECTIONS)
      return void socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
    const inner = connectTcp({ host: '127.0.0.1', port, noDelay: true });
    bridges.add(socket);
    inner.on('error', () => inner.destroy());
    inner.on('close', () => socket.destroy());
    socket.on('close', () => {
      bridges.delete(socket);
      inner.destroy();
    });
    if ('setNoDelay' in socket) (socket as { setNoDelay(on: boolean): void }).setNoDelay(true);
    // Only what the handshake needs. Without extensions there is no compression of sealed bytes.
    inner.write(
      `GET / HTTP/1.1\r\nhost: sealed\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${key}\r\n\r\n`,
    );
    if (head.length) inner.write(head);
    socket.pipe(inner).pipe(socket);
  }

  return {
    handleUpgrade,
    closeDevice(deviceId) {
      const open = [...admitted].filter(([, entry]) => entry.peer?.deviceId === deviceId);
      for (const [connection] of open) connection.abort(new Error('Device removed'));
      return open.length;
    },
    async close() {
      for (const connection of [...admitted.keys()]) connection.abort(new Error('Endpoint closed'));
      for (const socket of [...bridges]) socket.destroy();
      await node.stop();
    },
  };
}
