import { socketPath as privateSocketPath } from '../socket-path.js';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { FleetError, safeLine } from '../application/errors.js';
import { stateRoot } from '../paths.js';

export type WebControlCommand = 'revoke-all' | 'link-device' | 'list-devices' | 'reopen-tunnel';

export const webControlPath = (dir = join(stateRoot(), 'web')) => privateSocketPath(join(dir, 'control.sock'));

export interface WebControlServer {
  path: string;
  close(): Promise<void>;
}

export async function startWebControlServer(options: {
  dir?: string;
  onOwnerTicket?(ticket: string, proof:string,read:boolean): Promise<Record<string,unknown>>;
  onLinkDevice?(): Record<string, unknown> | Promise<Record<string, unknown>>;
  onListDevices?(): Record<string, unknown>;
  onRemoveDevice?(id: string): Record<string, unknown>;
  onReopenTunnel?(): void;
  onRevokeAll(): void | Promise<void>;
  now?: () => number;
  rateLimit?: number;
}): Promise<WebControlServer> {
  const dir = options.dir ?? join(stateRoot(), 'web');
  const path = webControlPath(dir);
  const now = options.now ?? Date.now;
  const rateLimit = options.rateLimit ?? 10;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(path, { force: true });
  let windowStart = now();
  let used = 0, ownerRead=0, ownerWrite=0;
  const server = createServer(socket => {
    let body = '';
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on('data', chunk => {
      body += chunk.toString('utf8');
      if (body.length > 4_096) return socket.destroy();
      if (!body.includes('\n')) return;
      socket.pause();
      void (async () => {
        try {
          if (now() - windowStart >= 60_000) { windowStart = now(); used = ownerRead = ownerWrite = 0; }
          const parsed = JSON.parse(body.slice(0, body.indexOf('\n'))) as { command?: unknown };
          if(parsed.command!=='owner-ticket'&&++used>rateLimit)throw new FleetError('rate_limited','local web control rate limit exceeded');
          let result: Record<string,unknown> | undefined;
          if(parsed.command==='owner-ticket' && options.onOwnerTicket){
            const {ticket,proof}=parsed as {ticket?:unknown;proof?:unknown};
            if(typeof ticket!=='string'||typeof proof!=='string'||!/^(?:[tp]\.[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.)?[a-f0-9]{64}$/.test(ticket)||!/^[a-f0-9]{64}$/.test(proof))
              throw new FleetError('forbidden','Invalid ticket');
            const read=(parsed as {read?:unknown}).read===true;
            if(read?++ownerRead>120:++ownerWrite>30)throw new FleetError('rate_limited','Owner action rate limit exceeded');
            socket.setTimeout(60_000);
            try{result=await options.onOwnerTicket(ticket,proof,read)}
            catch{throw new FleetError('rejected','Owner action unconfirmed. Inspect state before retrying.')}
          }
          else if (parsed.command === 'link-device' && options.onLinkDevice) result = await options.onLinkDevice();
          else if (parsed.command === 'list-devices' && options.onListDevices) result = options.onListDevices();
          else if (parsed.command === 'remove-device' && options.onRemoveDevice) {
            const { id } = parsed as { id?: unknown };
            if (typeof id !== 'string' || !/^[\w-]{43}$/.test(id)) throw new FleetError('invalid_request', 'device ID is not valid');
            result = options.onRemoveDevice(id);
          }
          else if (parsed.command === 'reopen-tunnel' && options.onReopenTunnel) options.onReopenTunnel();
          else if (parsed.command === 'revoke-all') await options.onRevokeAll();
          else throw new FleetError('invalid_request', 'unknown local web control command');
          socket.end(JSON.stringify({ ok: true, result }) + '\n');
        } catch (error) {
          const code = error instanceof FleetError ? error.code : 'internal';
          const message = safeLine(error instanceof Error ? error.message : String(error));
          socket.end(JSON.stringify({ ok: false, error: { code, message } }) + '\n');
        }
      })();
    });
  });
  await listen(server, path);
  chmodSync(path, 0o600);
  let closed = false;
  return {
    path,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(path, { force: true });
    },
  };
}

export async function requestWebControl(
  command: WebControlCommand | {command:'remove-device';id:string} | {command:'owner-ticket';ticket:string;proof:string;read?:boolean},
  path = webControlPath(),
  timeoutMs = 5_000,
): Promise<Record<string,unknown> | void> {
  return await new Promise<Record<string,unknown> | void>((resolve, reject) => {
    const socket = createConnection(path);
    let response = '';
    let settled = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new FleetError('timeout', 'local web control request timed out'));
    }, timeoutMs);
    const finish = (error?: Error, result?: Record<string,unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    socket.once('connect', () => socket.write(JSON.stringify(typeof command==='string'?{command}:command) + '\n'));
    socket.setEncoding('utf8');
    socket.on('data', chunk => { response += chunk; });
    socket.once('error', error => finish(new FleetError(
      'control_unavailable', `running web console control is unavailable: ${safeLine(error.message)}`,
    )));
    socket.once('end', () => {
      try {
        const parsed = JSON.parse(response) as { ok?: boolean; result?: Record<string,unknown>; error?: { code?: string; message?: string } };
        if (!parsed.ok) throw new FleetError(
          parsed.error?.code === 'rate_limited' ? 'rate_limited' : 'rejected',
          parsed.error?.message ?? 'local web control request was rejected',
        );
        finish(undefined, parsed.result);
      } catch (error) { finish(error as Error); }
    });
  });
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
