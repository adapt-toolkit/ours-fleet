import {directWords} from '../application/owner-source.js';
import { messageSource, type MessageSource } from '../session/message-activity.js';
import { readFileReference, type FileReferenceHandler } from '../file-delivery/reference.js';
import * as managedMcp from '@ours.network/mcp/server';
import type { FileDeliveryInput, DeliveredFile } from '../file-delivery/types.js';
import type { ToolRequestExtra } from '@ours.network/mcp/dist/types/mcp/tool.js';
import { connect, createServer, type Server } from 'node:net';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { createManagedOursMcpServer } from '@ours.network/mcp/server';
import type { ApplicationIdentityStore } from '@ours.network/mcp/application-identities';
import type { OursClient } from '@ours.network/sdk/client';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { FileCallbacks } from './file-rpc.js';
import { Wire } from './wire.js';
import type { AgentOursRuntime } from './runtime.js';
import { registerReminderTools, type ReminderToolBackend } from '../reminders/tools.js';
import { registerTaskTools, type TaskToolBinding } from '../rooms-tasks/task-tools.js';
import { registerStatusTools, type StatusToolBinding } from '../statuses/status-tools.js';

import type { ChatBinding, ManagedRuntime } from '../assistant-chat/binding.js';
import { registerIntentTool } from '../assistant-chat/intent-tool.js';
import { registerTeamTools } from '../assistant-chat/team-tools.js';
import { registerChatTools } from '../assistant-chat/tools.js';

export interface EndpointOptions {
  socket: string;
  capability: string;
  generation: number;
  runtime: AgentOursRuntime;
  client: OursClient;
  identities: ApplicationIdentityStore;
  remoteDaemonFiles: boolean;
  privateState?: readonly string[];
  currentChatFile?: (input: FileDeliveryInput, extra: ToolRequestExtra, files: FileCallbacks) => Promise<DeliveredFile>;
  /** Fleet self-reminders, bound later by the runner; tools refuse until then. */
  reminders?: () => ReminderToolBackend | undefined;
  /** Task Progress / To review tools for the task this agent was launched for. */
  task?: () => TaskToolBinding | undefined;
  /** Status publish/close/get for this agent, with or without a task. */
  status?: () => StatusToolBinding | undefined;
  personal?: () => ChatBinding | undefined;
  managedRuntime?: () => ManagedRuntime | undefined;
  currentTurn?: () => readonly string[] | undefined;
  messages?: (turn: readonly string[], source: MessageSource) => void;
  chatTools?: () => boolean;
  teamReadiness?: Parameters<typeof registerTeamTools>[3];
  teamInputs?: Parameters<typeof registerIntentTool>[3];
  teamStart?: Parameters<typeof registerIntentTool>[4];
  stage?: EndpointOptions['currentChatFile'];
}
const ORPHAN_PROBE_TIMEOUT_MS = 1_000;

function listenOnce(server: Server, path: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

/**
 * Identity of one file: device, inode and nanosecond change and birth times.
 * An inode number alone is reused at once after an unlink, so a socket bound
 * in its place can carry the same device and inode.
 */
type SocketIdentity = { dev: bigint; ino: bigint; ctimeNs: bigint; birthtimeNs: bigint };
const sameFile = (a: SocketIdentity, b: SocketIdentity) =>
  a.dev === b.dev && a.ino === b.ino && a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs;

/**
 * The identity of a socket file, never a symlink or other file, that refuses
 * connections; undefined when it is not provably dead.
 */
async function orphanSocket(path: string): Promise<SocketIdentity | undefined> {
  let found;
  try { found = await lstat(path, { bigint: true }); } catch { return undefined; }
  if (!found.isSocket()) return undefined;
  const dead = await new Promise<boolean>(resolve => {
    const probe = connect(path);
    const done = (orphan: boolean) => { clearTimeout(timer); probe.destroy(); resolve(orphan); };
    const timer = setTimeout(() => done(false), ORPHAN_PROBE_TIMEOUT_MS);
    probe.once('connect', () => done(false));
    probe.once('error', error => done((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
  });
  return dead ? { dev: found.dev, ino: found.ino, ctimeNs: found.ctimeNs, birthtimeNs: found.birthtimeNs } : undefined;
}

/**
 * Listen on the bridge socket. A close unlinks it, but a predecessor that ended
 * abruptly leaves the file behind, and every later start of the same generation
 * then fails with EADDRINUSE until the role is held down. Only a provably dead
 * socket is removed, once, and only if the path still names that same file;
 * a live listener, a symlink, any other file, an inconclusive probe or a path
 * replaced since the probe still fails as before. `afterProbe` is a test seam.
 */
export async function listenOnBridgeSocket(
  server: Server, path: string, hooks: { afterProbe?: () => Promise<void> } = {},
): Promise<void> {
  let original: unknown;
  try { return await listenOnce(server, path); }
  catch (error) {
    original = error;
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
  }
  const orphan = await orphanSocket(path);
  if (!orphan) throw original;
  await hooks.afterProbe?.();
  let now;
  try { now = await lstat(path, { bigint: true }); } catch { throw original; }
  if (!now.isSocket() || !sameFile(now, orphan)) throw original;
  await unlink(path);
  await listenOnce(server, path);
}

export async function startMcpEndpoint(
  options: EndpointOptions,
): Promise<{ close(): Promise<void>; readFileReference: FileReferenceHandler }> {
  // Every managed Agent offers current-chat delivery, so a package without the contract is a broken install, not a quiet downgrade.
  if (options.currentChatFile && (managedMcp as typeof managedMcp & { MANAGED_FILE_DELIVERY_VERSION?: number }).MANAGED_FILE_DELIVERY_VERSION !== 1)
    throw Error('INCOMPATIBLE_MANAGED_FILE_DELIVERY: installed @ours.network/mcp lacks MANAGED_FILE_DELIVERY_VERSION 1; reinstall Fleet with its pinned @ours.network/mcp');
  // The descriptor is published after listen. Verify the live binding per connection and response.
  const deliveries = options.managedRuntime || (options.personal && options.teamInputs && options.teamStart)
    ? new (await import('../application/telegram-deliveries.js')).TelegramDeliveries() : undefined;
  const owner=deliveries?new (await import('../application/owner-operations.js')).OwnerTickets():undefined;
  const ownerTool=owner?await import('../assistant-chat/owner-tool.js'):undefined;
  const currentTurn = () => options.currentTurn ? options.currentTurn() : options.personal?.()?.runtime.promptIds?.();
  async function observeInbox(payload: unknown, turn: readonly string[]) {
    const {cid,generation} = options.runtime.snapshot;
    if (!cid || generation !== options.generation || turn !== currentTurn()) return;
    const { verifiedMessagePeer } = await import('../assistant-chat/agent-scope.js');
    const source = await messageSource(payload,cid,verifiedMessagePeer,async wireId => {
      const delivery = await deliveries?.resolve(wireId,cid);
      return !!delivery?.inTurn?.(turn);
    });
    if (!source || turn !== currentTurn()) return;
    const now = options.runtime.snapshot;
    if (now.generation === generation && now.cid === cid && ['READY','SERVING'].includes(now.phase))
      options.messages?.(turn, source);
  }
  const sockets = new Set<Wire>();
  const readers = new Map<Wire, FileCallbacks>();
  let ownerReadBusy = false;
  const server: Server = createServer((socket) => {
    if (sockets.size >= 4) {
      socket.destroy();
      return;
    }
    const wire = new Wire(socket);
    sockets.add(wire);
    const files = new FileCallbacks(wire);
    let authenticated = false;
    let inFlight = 0;
    const ids = new Set<string | number>();
    const outbound=new Map<string|number,{turn:readonly string[];contact:string;question?:string[]}>();
    const inbox = new Map<string | number, readonly string[] | undefined>();
    const deadline = setTimeout(() => wire.close(), 5000);
    deadline.unref();
    const transport: Transport = {
      start: async () => {},
      send: async (message: JSONRPCMessage) => {
        let received = false, turn: readonly string[] | undefined;
        if (
          'id' in message &&
          message.id !== undefined &&
          ('result' in message || 'error' in message)
        ) {
          const pending=outbound.get(message.id);
          outbound.delete(message.id);
          if(pending&&pending.turn===currentTurn()&&'result' in message&&!message.result.isError)
            deliveries?.acknowledge(pending.turn,pending.contact,pending.question);
          turn = inbox.get(message.id);
          received = inbox.delete(message.id);
          ids.delete(message.id);
        }
        await wire.send({ kind: 'mcp', value: message });
        // Only a successful, correlated host response can attest to delivery.
        if (received && 'result' in message && !message.result.isError) {
          try {
            if (options.messages && turn?.length && turn === currentTurn())
              void observeInbox(message.result.structuredContent,turn).catch(()=>{});
            const bound = deliveries ? options.personal?.() : undefined;
            if (bound) deliveries?.accept(message.result.structuredContent, bound.cid,
              turn === bound.runtime.promptIds?.() ? turn : undefined);
          } catch { /* fail closed without losing the delivered inbox */ }
        }
      },
      close: async () => wire.close(),
    };
    // One admission path for every tool on this connection: the same
    // authentication, in-flight bound and managed-runtime fence.
    const admit = async () => {
      if (!authenticated || inFlight >= 32) throw Error('MCP_ADMISSION_LIMIT');
      inFlight++;
      try {
        const release = await options.runtime.admit();
        return () => {
          inFlight--;
          release();
        };
      } catch (error) {
        inFlight--;
        throw error;
      }
    };
    const mcp = createManagedOursMcpServer(options.client, 'managed-v1', options.identities, {
      remoteDaemonFiles: options.remoteDaemonFiles,
      ...(options.currentChatFile ? { currentChatFile: (input: FileDeliveryInput, extra: ToolRequestExtra) => options.currentChatFile!(input, extra, files) } : {}),
      fileContext: files,
      admit,
    });
    if (options.reminders) registerReminderTools(mcp, options.reminders, admit);
    if (options.task) registerTaskTools(mcp, options.task, admit);
    const personal = options.personal ?? (() => undefined);
    const managed = options.managedRuntime;
    if ((managed || personal()) && options.teamReadiness)
      registerTeamTools(mcp, personal, admit, options.teamReadiness, managed);
    if ((managed || personal()) && options.teamInputs && options.teamStart)
      registerIntentTool(mcp, personal, admit, options.teamInputs, options.teamStart, deliveries, managed);
    if (ownerTool && owner && (managed || personal()?.runtime.role === 'Assistant') && deliveries) {
      const register: (server: typeof mcp, bind: typeof personal, check: typeof admit,
        tickets: NonNullable<typeof owner>, receipts: NonNullable<typeof deliveries>,
        runtime?: EndpointOptions['managedRuntime']) => void = ownerTool.registerOwnerTool;
      register(mcp, personal, admit, owner, deliveries, managed);
    }
    if (options.personal && (options.personal() || options.chatTools?.()) && options.stage)
      registerChatTools(mcp, options.personal, admit, (input, extra) => options.stage!(input, extra, files));
    if (options.status) registerStatusTools(mcp, options.status, admit, {personal:!!options.personal?.()});
    wire.onClose = () => {
      clearTimeout(deadline);
      sockets.delete(wire);
      readers.delete(wire);
      files.close();
      transport.onclose?.();
    };
    wire.onFrame = (frame: any) => {
      if (!authenticated) {
        const actual =
          typeof frame?.capability === 'string' ? Buffer.from(frame.capability) : Buffer.alloc(0);
        const expected = Buffer.from(options.capability);
        if (
          frame?.kind !== 'hello' ||
          frame.generation !== options.generation ||
          actual.length !== expected.length ||
          !timingSafeEqual(actual, expected)
        )
          throw Error('UNAUTHORIZED_BRIDGE');
        if(frame.ownerTicket!==undefined){
          if(!owner||typeof frame.ownerTicket!=='string'||!/^[a-f0-9]{64}$/.test(frame.ownerTicket))throw Error('forbidden');
          const claim=owner.take(frame.ownerTicket);
          if(!claim)throw Error('forbidden');
          wire.onFrame=()=>wire.close();
          void wire.send({kind:'owner-claim',claim}).then(()=>socket.end(),()=>wire.close());
          return;
        }
        authenticated = true;
        clearTimeout(deadline);
        void mcp
          .connect(transport)
          .then(async () => { await wire.send({ kind: 'ready' }); if (!wire.socket.destroyed) readers.set(wire, files); })
          .catch(() => wire.close());
        return;
      }
      if (frame?.kind === 'fs-result') {
        files.receive(frame);
        return;
      }
      if (frame?.kind !== 'mcp') throw Error('UNKNOWN_BRIDGE_OPERATION');
      const message = JSONRPCMessageSchema.parse(frame.value);
      if ('method' in message && 'id' in message) {
        if (ids.has(message.id) || ids.size >= 64) throw Error('MCP_REQUEST_LIMIT');
        ids.add(message.id);
        if(deliveries && message.method==='tools/call' && message.params?.name==='send_message' && options.personal?.()?.runtime.role==='Assistant'){
          const args=message.params.arguments as {contact?:unknown;text?:unknown}|undefined;
          const turn=currentTurn();
          if(turn?.length&&typeof args?.contact==='string'&&typeof args.text==='string'&&args.text.trim())
            outbound.set(message.id,{turn,contact:args.contact,question:directWords(args.text)});
        }
        if ((deliveries || options.messages) && message.method === 'tools/call' && message.params?.name === 'get_messages')
          inbox.set(message.id, currentTurn());
      }
      transport.onmessage?.(message);
    };
  });
  await listenOnBridgeSocket(server, options.socket);
  await chmod(options.socket, 0o600);
  return {
    readFileReference: async (request, signal, checkCurrent) => {
      signal.throwIfAborted();
      if (ownerReadBusy) throw Error('FILE_READ_BUSY');
      // Every entry passed this endpoint's role/runtime capability and generation handshake.
      // Use the newest live connection once; never retry against another filesystem context.
      const files = [...readers.values()].at(-1);
      if (!files) throw Error('FILE_BRIDGE_UNAVAILABLE');
      ownerReadBusy = true;
      let release: (() => void) | undefined;
      try {
        release = await options.runtime.admit();
        return await readFileReference(request, {
          read: (path, ownerSignal) => files.readReference(path, ownerSignal),
          checkCurrent, privateState: options.privateState ?? [],
        }, signal);
      } finally { release?.(); ownerReadBusy = false; }
    },
    close: async () => {
      for (const socket of sockets) socket.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await unlink(options.socket).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    },
  };
}
