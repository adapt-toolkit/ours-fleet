import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import WebSocket from 'ws';
import { nativeParticipationRoot, wakePrompt, type NativeToolRead, type NativeToolResult } from './native-participation.js';
import { atomicPrivateWrite } from './agent-ours/state.js';

export function validateCodexSocket(path: string): void {
  if (!isAbsolute(path) || normalize(path) !== path || path.includes(':')) {
    throw new Error('Provide a normalized absolute Codex Unix socket path.');
  }
  const uid = process.getuid?.();
  const entry = lstatSync(path);
  const target = realpathSync(path);
  const socket = lstatSync(target);
  // Current Codex uses a private short-path socket and a symlink at --listen.
  // Both entry and endpoint must be protected by their enclosing directories.
  const privateParent = (endpoint: string) => {
    const parent = lstatSync(dirname(endpoint));
    return parent.isDirectory() && parent.uid === uid && !(parent.mode & 0o077);
  };
  if (uid === undefined || !socket.isSocket() || entry.uid !== uid || socket.uid !== uid
    || !privateParent(path) || !privateParent(target)) {
    throw new Error('The Codex Unix socket must be owned by this user in a private directory.');
  }
}

type ThreadResult = { thread?: { id?: string; name?:string|null; cwd?:string; ephemeral?: boolean; source?: unknown; status?: { type?: string } } };
type Reply = { id?: number; method?: string; result?: unknown; error?: { message?: string } };

// Requests are sequential and use a separate connection. The native TUI keeps
// handling input, interrupts, approvals and all server-initiated requests.
export async function withCodex<T>(path: string, run: (request: (method: string, params: object) => Promise<unknown>) => Promise<T>): Promise<T> {
  validateCodexSocket(path);
  const socket = new WebSocket(`ws+unix://${path}:/`, { handshakeTimeout: 2500, maxPayload: 32 * 1024 * 1024 });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.on('error', reject);
    });
    let nextId = 0;
    async function request(method: string, params: object): Promise<unknown> {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        function cleanup() {
          clearTimeout(timeout);
          socket.off('message', receive);
          socket.off('close', closed);
        }
        function closed() {
          cleanup();
          reject(new Error('Codex App Server disconnected.'));
        }
        function receive(raw: WebSocket.RawData) {
          let reply: Reply;
          try { reply = JSON.parse(String(raw)) as Reply; } catch { return; }
          if (reply?.id !== id || reply.method) return;
          cleanup();
          if (reply.error) reject(new Error(reply.error.message ?? 'Codex App Server rejected the request.'));
          else resolve(reply.result);
        }
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error(`Codex App Server did not acknowledge ${method}.`));
        }, 3500);
        socket.on('message', receive);
        socket.once('close', closed);
        socket.send(JSON.stringify({ id, method, params }), (error) => {
          if (error) {
            cleanup();
            reject(error);
          }
        });
      });
    }
    await request('initialize', { clientInfo: { name: 'ours_fleet', version: '0.1.0' },
      capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized', params: {} }));
    return await run(request);
  } finally {
    socket.terminate();
  }
}

async function loadedThreads(request: (method: string, params: object) => Promise<unknown>): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await request('thread/loaded/list', { limit: 100, cursor }) as {
      data: string[]; nextCursor: string | null;
    };
    ids.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

async function readThread(request: (method: string, params: object) => Promise<unknown>, threadId: string) {
  const { thread } = await request('thread/read', { threadId, includeTurns: false }) as ThreadResult;
  return thread;
}

function interactive(thread: ThreadResult['thread'], threadId: string): boolean {
  // The stock TUI on the default daemon is classified as vscode by Codex 0.172.
  // Skip exec/internal threads; separately verify this runtime's Ours integration.
  return thread?.id === threadId && !thread.ephemeral
    && (thread.source === 'cli' || thread.source === 'vscode');
}

async function hasOursIntegration(request: Request, threadId: string): Promise<boolean> {
  const result = await request('mcpServerStatus/list', {
    threadId, serverName: 'ours', detail: 'toolsAndAuthOnly',
  }) as { data: Array<{ name: string; runtimeStatus: string; tools: Record<string, unknown> }> };
  return result.data.some(server => server.name === 'ours' && server.runtimeStatus === 'connected'
    && Object.hasOwn(server.tools, 'get_messages') && Object.hasOwn(server.tools, 'send_message'));
}

export async function listLoadedCodexThreads(path: string, metadata?: (id:string,value:{title?:string;cwd?:string})=>void): Promise<string[]> {
  return withCodex(path, async request => {
    const ids = await loadedThreads(request);
    const eligible: string[] = [];
    for (const id of ids) {
      try {
        const thread=await readThread(request,id);
        if (interactive(thread, id) && await hasOursIntegration(request, id)) {
          await queued(request, id);
          eligible.push(id);
          metadata?.(id,{title:thread?.name??'',cwd:thread?.cwd});
        }
      } catch (error) {
        // Ignore a confirmed unload race, not a missing capability or bad reply.
        if ((await loadedThreads(request)).includes(id)) throw error;
      }
    }
    return eligible;
  });
}

export async function inspectCodexThread(path: string, threadId: string): Promise<'idle' | 'busy' | 'absent'> {
  return withCodex(path, request => inspectThread(request, threadId));
}

/**
 * The thread's own Ours identity, read through its live MCP connection (the read-only
 * current_identity tool). Fleet never opens or allocates the native attachment itself.
 */
export async function readCodexIdentity(path: string, threadId: string): Promise<{ text?: string; error?: string }> {
  return withCodex(path, async request => {
    const result = await request('mcpServer/tool/call', {
      threadId, server: 'ours', tool: 'current_identity', arguments: {},
    }) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    const text = result.content?.find(item => item.type === 'text')?.text;
    return result.isError ? { error: text ?? 'current_identity failed' } : { text };
  });
}

/** One read-only Ours tool call on the thread's own MCP connection, bracketed by current_identity readbacks. */
export async function readCodexOursTool(path: string, threadId: string, tool: string, args: object,
  expect: { name: string; cid: string }, allowed: () => boolean): Promise<NativeToolRead> {
  return withCodex(path, async request => {
    const call = async (name: string, value: object) => await request('mcpServer/tool/call', {
      threadId, server: 'ours', tool: name, arguments: value,
    }) as NativeToolResult;
    const text = (result: NativeToolResult) => result.content?.find(item => item.type === 'text')?.text;
    const before = text(await call('current_identity', {}));
    // The read runs only while the thread is still bound to the participant's identity.
    // ...and only while participation for it is still granted.
    if (!before?.startsWith(`Bound to "${expect.name}" (${expect.cid})`) || !allowed()) return { before, result: { isError: true, content: [] } };
    const result = await call(tool, args);
    const after = text(await call('current_identity', {}));
    return { before, result, after };
  });
}

/** Read-only verification through the target runtime's actual MCP connection. */
export async function verifyCodexBinding(path: string, threadId: string, cid: string, name: string): Promise<boolean> {
  return withCodex(path, async request => {
    const result = await request('mcpServer/tool/call', {
      threadId, server: 'ours', tool: 'current_identity', arguments: {},
    }) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    return !result.isError && !!result.content?.some(item => item.type === 'text'
      && item.text?.startsWith(`Bound to "${name}" (${cid})`));
  });
}

async function inspectThread(request: (method: string, params: object) => Promise<unknown>,
  threadId: string): Promise<'idle' | 'busy' | 'absent'> {
  if (!(await loadedThreads(request)).includes(threadId)) return 'absent';
  const thread = await readThread(request, threadId);
  if (!interactive(thread, threadId) || thread?.status?.type === 'notLoaded') return 'absent';
  return thread?.status?.type === 'idle' ? 'idle' : 'busy';
}

type Request = (method: string, params: object) => Promise<unknown>;
type Queued = { id: string; clientUserMessageId?: string };

async function queued(request: Request, threadId: string): Promise<Queued[]> {
  const result: Queued[] = [];
  let cursor: string | null = null;
  do {
    const page = await request('thread/queue/list', { threadId, cursor, limit: 100 }) as {
      data: Queued[]; nextCursor: string | null;
    };
    result.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

export async function cancelCodexWakes(path: string, threadId: string, grant: string, cid?:string): Promise<void> {
  await withCodex(path, async request => {
    for (const item of await queued(request, threadId)) {
      if (item.clientUserMessageId?.startsWith(`ours-fleet:${grant}:${threadId}:`) || (cid&&item.clientUserMessageId?.startsWith(`ours-fleet-human:${cid}:`)))
        await request('thread/queue/delete', { threadId, queuedSubmissionId: item.id });
    }
  });
}

export async function wakeCodexThread(path: string, threadId: string, wakeId: string): Promise<boolean> {
  return withCodex(path, async request => {
    if (await inspectThread(request, threadId) === 'absent') return false;
    const digest = createHash('sha256').update(JSON.stringify([path, threadId, wakeId])).digest('hex');
    const receipt = join(nativeParticipationRoot(), 'codex-wakes', digest + '.json');
    if (existsSync(receipt)) {
      if ((JSON.parse(readFileSync(receipt, 'utf8')) as { accepted?: boolean }).accepted) return true;
      if ((await queued(request, threadId)).some(item => item.clientUserMessageId === wakeId)) return true;
      let cursor: string | null = null;
      do {
        const page = await request('thread/items/list', { threadId, cursor, limit: 100, sortDirection: 'desc' }) as {
          data: Array<{ item: { type: string; clientId?: string } }>; nextCursor: string | null;
        };
        if (page.data.some(({item}) => item.type === 'userMessage' && item.clientId === wakeId)) return true;
        cursor = page.nextCursor;
      } while (cursor);
      // Queue correlation IDs are not idempotency keys. An uncertain submission
      // must not be blindly repeated, which could start a duplicate agent turn.
      throw new Error('Codex wake acknowledgment is uncertain; waiting for queue/history reconciliation.');
    }
    // Verify support before persisting a submission intent.
    await queued(request, threadId);
    mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
    atomicPrivateWrite(receipt, { accepted: false });
    await request('thread/queue/add', { threadId, clientUserMessageId: wakeId,
      input: [{ type: 'text', text: wakePrompt, text_elements: [] }] });
    atomicPrivateWrite(receipt, { accepted: true });
    return true;
  });
}
