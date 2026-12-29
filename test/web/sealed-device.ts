import { request, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { generateKeyPair, publicKeyFromRaw } from '@libp2p/crypto/keys';
import { webSockets } from '@libp2p/websockets';
import { multiaddr } from '@multiformats/multiaddr';
import { createLibp2p, type Libp2p } from 'libp2p';
import { HTTP_PROTOCOL } from '../../src/sealed/endpoint.js';
import { SealedSocket, type Connection } from '../../src/sealed/stream-socket.js';

interface Code { hostKey: string; enrollment: string; workspaceId: string }
/** A device as the App is one: its own key, the code's host key, and every request inside the sealed channel. */
export async function sealedDevice(origin: string, code: Code, path = 'sealed') {
  const node = await createLibp2p({
    privateKey: await generateKeyPair('Ed25519'), transports: [components => { const transport = webSockets()(components); transport.dialFilter = addresses => addresses; return transport; }], connectionEncrypters: [noise()],
    streamMuxers: [yamux()], connectionGater: { denyDialMultiaddr: () => false }, connectionMonitor: { enabled: false },
  });
  const id = publicKeyFromRaw(Buffer.from(code.hostKey, 'base64url')).toString();
  const address = multiaddr(`/ip4/127.0.0.1/tcp/${new URL(origin).port}/ws/http-path/${encodeURIComponent(path)}/p2p/${id}`) as unknown as Parameters<Libp2p['dial']>[0];
  let connection: Connection | undefined;
  const open = async () => connection?.status === 'open' ? connection : (connection = await node.dial(address, { force: true, signal: AbortSignal.timeout(5_000) }));
  const call = async (url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    // A connection the computer has just ended is replaced once; nothing was sent on it.
    const stream = await open().then(at => at.newStream(HTTP_PROTOCOL)).catch(async () => { connection = undefined; return (await open()).newStream(HTTP_PROTOCOL); });
    const socket = new SealedSocket(stream, { publicKey: '', pairing: true });
    const message = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ method: options.method ?? 'GET', path: url, headers: { Host: 'sealed', Connection: 'close', ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...options.headers }, createConnection: () => socket as unknown as Socket }, resolve);
      req.on('error', reject); req.end(options.body);
    });
    const parts: Buffer[] = []; for await (const part of message) parts.push(part as Buffer);
    return new Response(message.statusCode === 204 ? null : Buffer.concat(parts), { status: message.statusCode, headers: message.headers as Record<string, string> });
  };
  return {
    request: call,
    /** Links this key; like the App, everything after it goes through a new connection. */
    async pair(label: string, enrollment = code.enrollment) {
      const response = await call('/fleet/api/v1/devices/pair', { method: 'POST', body: JSON.stringify({ enrollment, workspaceId: code.workspaceId, label }) });
      await connection?.close(); connection = undefined;
      return response;
    },
    async close() { await node.stop(); },
  };
}
