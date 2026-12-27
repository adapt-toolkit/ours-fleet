import { canonicalAddress } from './ours-address.js';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import WebSocket from 'ws';
import { nativeParticipationRoot, wakePrompt, type NativeActivity } from './native-participation.js';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { clearCodexArchived, markCodexArchived } from './session-hidden.js';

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
    return parent.isDirectory() && parent.uid === uid;
  };
  if (uid === undefined || !socket.isSocket() || entry.uid !== uid || socket.uid !== uid
    || !privateParent(path) || !privateParent(target)) {
    throw new Error('The Codex Unix socket must be owned by this user in a private directory.');
  }
}

type ThreadResult = { thread?: { id?: string; name?:string|null; cwd?:string; ephemeral?: boolean; source?: unknown; status?: { type?: string; activeFlags?:string[] } } };
type Reply = { id?: number; method?: string; result?: unknown; error?: { message?: string } };

// A lost transport is not a provider rejection. Only a response for the
// matching JSON-RPC id can establish that the provider refused this request.
export class CodexRequestError extends Error {
  constructor(readonly delivery: 'not_sent' | 'rejected' | 'unconfirmed', message: string) {
    super(message);
  }
}

// Requests are sequential and use a separate connection. The native TUI keeps
// handling input, interrupts, approvals and all server-initiated requests.
export async function withCodex<T>(path: string, run: (request: (method: string, params: object) => Promise<unknown>, closed: Promise<void>) => Promise<T>): Promise<T> {
  // Only failures opening this exact transport may authorize default-daemon recovery. A callback's unrelated
  // ENOENT (for example writing metadata) must never be treated as evidence that Codex's socket is unavailable.
  const socketError = (error: unknown) => {
    if (error && typeof error === 'object' && ['ENOENT', 'ECONNREFUSED'].includes(String((error as NodeJS.ErrnoException).code)))
      Object.assign(error, { codexSocket: path });
    return error;
  };
  try { validateCodexSocket(path); } catch (error) { throw socketError(error); }
  const socket = new WebSocket(`ws+unix://${path}:/`, { handshakeTimeout: 2500, maxPayload: 32 * 1024 * 1024 });
  // Resolves when the App Server connection ends, for a caller that holds the connection open (a hosted thread).
  const closed = new Promise<void>(resolve => { socket.once('close', () => resolve()); });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.on('error', error => reject(socketError(error)));
    });
    let nextId = 0;
    async function request(method: string, params: object): Promise<unknown> {
      if (socket.readyState !== WebSocket.OPEN)
        throw new CodexRequestError('not_sent', 'Codex App Server disconnected.');
      const id = ++nextId;
      const frame = JSON.stringify({ id, method, params });
      return new Promise((resolve, reject) => {
        function cleanup() {
          clearTimeout(timeout);
          socket.off('message', receive);
          socket.off('close', closed);
        }
        function closed() {
          cleanup();
          reject(new CodexRequestError('unconfirmed', 'Codex App Server disconnected.'));
        }
        function receive(raw: WebSocket.RawData) {
          let reply: Reply;
          try { reply = JSON.parse(String(raw)) as Reply; } catch { return; }
          if (reply?.id !== id || reply.method) return;
          cleanup();
          if (reply.error) reject(new CodexRequestError('rejected', reply.error.message ?? 'Codex App Server rejected the request.'));
          else if (!('result' in reply)) reject(new CodexRequestError('unconfirmed', 'Missing Codex result.'));
          else resolve(reply.result);
        }
        const timeout = setTimeout(() => {
          cleanup();
          reject(new CodexRequestError('unconfirmed', `Codex App Server did not acknowledge ${method}.`));
        }, 3500);
        socket.on('message', receive);
        socket.once('close', closed);
        try {
          socket.send(frame, error => {
            if (error) {
              cleanup();
              reject(new CodexRequestError('unconfirmed', error.message));
            }
          });
        } catch (error) {
          cleanup();
          reject(new CodexRequestError('not_sent', (error as Error).message));
        }
      });
    }
    await request('initialize', { clientInfo: { name: 'ours_fleet', version: '0.1.0' },
      capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized', params: {} }));
    return await run(request, closed);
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
  // The stock TUI on the default daemon is expected to be classified as vscode (not yet qualified on a real
  // Codex version; see docs/native-session-participation.md).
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

export function codexActivity(status?: {type?:string;activeFlags?:string[]}):NativeActivity {
  if(status?.type==='idle')return 'idle';
  if(status?.type!=='active')return 'unknown';
  return status.activeFlags?.some(flag=>flag==='waitingOnApproval'||flag==='waitingOnUserInput')?'waiting':'running';
}

export async function listLoadedCodexThreads(path: string, metadata?: (id:string,value:{title?:string;cwd?:string;activity:NativeActivity})=>void): Promise<string[]> {
  return withCodex(path, async request => {
    const ids = await loadedThreads(request);
    const eligible: string[] = [];
    for (const id of ids) {
      try {
        const thread=await readThread(request,id);
        if (interactive(thread, id) && await hasOursIntegration(request, id)) {
          await queued(request, id);
          eligible.push(id);
          metadata?.(id,{title:thread?.name??'',cwd:thread?.cwd,activity:codexActivity(thread?.status)});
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

/** Read-only verification through the target runtime's actual MCP connection. */
export async function verifyCodexBinding(path: string, threadId: string, cid: string, name: string): Promise<boolean> {
  return withCodex(path, async request => {
    const result = await request('mcpServer/tool/call', {
      threadId, server: 'ours', tool: 'current_identity', arguments: {},
    }) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    const prefix = `Bound to "${name}" (`;
    const expected = canonicalAddress(cid);
    return !result.isError && !!result.content?.some(item => {
      if (item.type !== 'text' || !item.text?.startsWith(prefix)) return false;
      // The MCP display may uppercase the principal hex. The identity name is case-sensitive.
      const end = prefix.length + expected.length;
      return item.text.startsWith(', type ', end)
        && canonicalAddress(item.text.slice(prefix.length, end)) === expected;
    });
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

export async function cancelCodexWakes(path: string, threadId: string, grant: string): Promise<void> {
  await withCodex(path, async request => {
    for (const item of await queued(request, threadId)) {
      if (item.clientUserMessageId?.startsWith(`ours-fleet:${grant}:${threadId}:`))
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

/** A saved Codex thread the App can resume: interactive (terminal or editor), not archived, not loaded now. */
/** `reopenFailed`: a Finish from Ours archived this thread and could not unarchive it; Start unarchives it first. */
export interface SavedCodexThread { id: string; title: string; cwd?: string; updatedAt: string; reopenFailed?: true }

/**
 * Saved Codex threads on the standard App Server that are not running now, newest first. Read only; needs the App
 * Server to be up (the Codex daemon a terminal uses).
 */
export async function listSavedCodexThreads(path: string, limit = 50, archived: string[] = []): Promise<SavedCodexThread[]> {
  return withCodex(path, async request => {
    type Row = { id: string; name?: string | null; preview?: string; cwd?: string; updatedAt?: number; ephemeral?: boolean };
    const loaded = new Set(await loadedThreads(request));
    const page = await request('thread/list', { archived: false, sourceKinds: ['cli', 'vscode'], limit,
      sortKey: 'updated_at', sortDirection: 'desc' }) as { data: Row[] };
    const listed = new Set(page.data.map(thread => thread.id));
    // Threads a failed Finish left archived (Fleet's markers only, never other archived threads), read one by one.
    const kept: Array<Row & { reopenFailed?: true }> = [];
    for (const threadId of archived) {
      if (listed.has(threadId)) continue;
      try {
        const { thread } = await request('thread/read', { threadId, includeTurns: false }) as { thread: Row };
        if (thread?.id === threadId) kept.push({ ...thread, reopenFailed: true });
      } catch { /* gone or unreadable: not listed */ }
    }
    return [...page.data, ...kept].filter(thread => !thread.ephemeral && !loaded.has(thread.id)).map(thread => ({
      id: thread.id, title: (thread.name?.trim() || thread.preview?.trim() || 'Codex session').slice(0, 300),
      ...(thread.cwd ? { cwd: thread.cwd } : {}),
      updatedAt: new Date((thread.updatedAt ?? 0) * 1000).toISOString(),
      ...('reopenFailed' in thread && thread.reopenFailed ? { reopenFailed: true as const } : {}),
    })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  });
}

/** Unarchive a thread (a failed Finish left it archived) so it can be resumed. */
export async function unarchiveCodexThread(path: string, threadId: string): Promise<void> {
  await withCodex(path, async request => { await request('thread/unarchive', { threadId }); });
}

/**
 * Load a saved thread into the standard App Server (`thread/resume`) and keep this connection's subscription while
 * `signal` stands: Fleet hosts it there, so the existing native participation picks it up like a terminal thread.
 * On abort the subscription ends (`thread/unsubscribe`). Resolves when the hold ends; rejects if loading fails.
 */
export async function holdCodexThread(path: string, threadId: string, signal: AbortSignal,
  loaded?: () => Promise<void>, before?: () => Promise<void>): Promise<void> {
  await withCodex(path, async (request, closed) => {
    if (await sharedAccess(request, threadId) === 'unavailable')
      throw new Error('The active thread has no connected Ours tools.');
    await before?.();
    signal.throwIfAborted();
    const response = await request('thread/resume', { threadId, excludeTurns: true }) as ThreadResult;
    try {
      if (response?.thread?.id !== threadId) throw new Error('Codex returned a different conversation.');
      await loaded?.();
      await Promise.race([closed, new Promise<void>(resolve => {
        if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true });
      })]);
    } finally {
      // Only release our subscription, never archive a thread another client may own.
      await request('thread/unsubscribe', { threadId }).catch(() => undefined);
    }
  });
}

// A shared thread is safe to attach to only through its own Ours integration.
async function sharedAccess(request: Request, id: string): Promise<'absent' | 'shared' | 'unavailable'> {
  if (!(await loadedThreads(request)).includes(id)) return 'absent';
  const thread = await readThread(request, id);
  return interactive(thread, id) && await hasOursIntegration(request, id) ? 'shared' : 'unavailable';
}

export function sharedCodexAccess(path: string, id: string) {
  return withCodex(path, request => sharedAccess(request, id));
}

/** Whether the App Server still has this thread loaded. */
export async function codexThreadLoaded(path: string, threadId: string): Promise<boolean> {
  return withCodex(path, async request => (await loadedThreads(request)).includes(threadId));
}

/**
 * Finish a native Codex thread through the App Server's public thread lifecycle: end a running turn (exactly the turn
 * read as in progress), then `thread/archive` (which unloads the thread for every client, the terminal's included) and
 * at once `thread/unarchive` (it stays saved and listed, unloaded). Confirmed only when the App Server no longer lists
 * it as loaded. The thread, its history and its Ours identity stay; it is resumed later. Never a process signal. The
 * terminal window stays open; what is typed there afterwards does not run until the thread is resumed.
 */
export async function finishCodexThread(path: string, threadId: string): Promise<{ state: 'succeeded' | 'failed' | 'uncertain'; reason?: string }> {
  return withCodex(path, async request => {
    const loaded = await request('thread/read', { threadId, includeTurns: true }) as { thread: { turns?: Array<{ id?: string; status: string }> } };
    const running = [...(loaded.thread.turns ?? [])].reverse().find(turn => turn.status === 'inProgress' && typeof turn.id === 'string');
    if (running) await request('turn/interrupt', { threadId, turnId: running.id }).catch(() => undefined); // it may have just ended
    // Persist recovery intent before the first remote effect, including a web-process crash between the calls.
    markCodexArchived(threadId, 'Finish is reopening this retained session.');
    await request('thread/archive', { threadId });
    try { await request('thread/unarchive', { threadId }); clearCodexArchived(threadId); }
    catch (error) {
      const reason = `archived; unarchive failed: ${(error as Error)?.message ?? error}`;
      // Kept startable from Ours: the inactive list still shows it, and Start unarchives it first.
      try { markCodexArchived(threadId, reason); } catch { /* the failure is still answered */ }
      return { state: 'failed' as const, reason };
    }
    try {
      if ((await loadedThreads(request)).includes(threadId)) return { state: 'uncertain' as const, reason: 'Codex still lists this session as open.' };
    } catch { return { state: 'uncertain' as const }; }
    return { state: 'succeeded' as const };
  });
}
