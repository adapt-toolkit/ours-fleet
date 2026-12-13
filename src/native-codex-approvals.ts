import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { claimClaudeDecision, claudeDecisionPath, readClaudeDecision } from './application/native-claude-conversation.js';
import { validateCodexSocket } from './native-codex-wake.js';

/**
 * Tool approvals an ordinary native Codex session raises, answerable once from Ours App.
 *
 * Fleet's `serve-codex` worker for one loaded thread keeps one extra App Server connection that rejoins the running
 * thread (`thread/resume` with only its id: no configuration override). Approval requests Codex raises on that
 * thread are mirrored into the conversation's approval directory, held for one decision:
 *
 * - The App's decision is written as one decision file (the first stands). The worker answers Codex with it.
 * - The native terminal can answer first. Codex then announces `serverRequest/resolved`, and the request leaves
 *   without a verdict claimed for it.
 * - When the worker or its connection ends, every held request leaves without a verdict; Codex keeps waiting for the
 *   terminal.
 *
 * Fleet never answers a server request it did not mirror (dynamic tools, input requests, elicitations, auth) and
 * never answers without a decision.
 */

export const CODEX_APPROVAL_METHODS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval'] as const;
type ApprovalMethod = typeof CODEX_APPROVAL_METHODS[number];
type RequestId = string | number;
/**
 * answerable while held for the App; `sent` once the App's decision was written to Codex and Codex has not yet
 * confirmed it (serverRequest/resolved). Only that confirmation counts as applied.
 */
export type CodexApprovalAsk = { toolUseId: string; tool: string; title: string; at: number; answerable?: true;
  sent?: 'allow' | 'deny'; requestId: RequestId; method: ApprovalMethod; permissions?: Record<string, unknown> };
/** unconfirmed: the App's decision was sent, but Codex never confirmed applying it before the connection ended. */
export type CodexApprovalOutcome = { toolUseId: string; outcome: 'approved' | 'denied' | 'ended'; decidedBy?: 'app' | 'terminal'; unconfirmed?: true };

const FRESH_MS = 15_000;
/** At most this many requests are held for the App at once; further ones stay with the terminal only. */
const MAX_HELD = 50;

const askPath = (directory: string, toolUseId: string) =>
  join(directory, 'ask-' + createHash('sha256').update(toolUseId).digest('hex') + '.json');

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return undefined; }
}

/** What the conversation shows: the held asks while the worker is alive, and how earlier ones left. */
export function readCodexApprovals(directory: string): { asks: CodexApprovalAsk[]; outcomes: CodexApprovalOutcome[]; answers: boolean } {
  const alive = Number(readJson<{ at?: number }>(join(directory, 'alive.json'))?.at) || 0;
  const answers = Date.now() - alive <= FRESH_MS;
  const asks = answers && existsSync(directory)
    ? readdirSync(directory).filter(name => /^ask-[a-f0-9]+\.json$/.test(name))
      .flatMap(name => readJson<CodexApprovalAsk>(join(directory, name)) ?? []).sort((a, b) => a.at - b.at)
    : [];
  return { asks, outcomes: readJson<CodexApprovalOutcome[]>(join(directory, 'outcomes.json')) ?? [], answers };
}

/** The App's one decision for a held request; false when it is not held now or a decision already exists. */
export function decideCodexApproval(directory: string, toolUseId: string, decision: 'allow' | 'deny'): 'decided' | 'not_held' | 'answered' {
  const { asks, answers } = readCodexApprovals(directory);
  if (!answers || !asks.some(ask => ask.toolUseId === toolUseId && ask.answerable)) return 'not_held';
  return claimClaudeDecision(directory, { toolUseId, decision, by: 'app' }) ? 'decided' : 'answered';
}

function title(method: ApprovalMethod, params: Record<string, unknown>): string {
  const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const command = Array.isArray(params.command) ? params.command.map(String).join(' ') : text(params.command);
  const value = method === 'item/commandExecution/requestApproval'
    ? `Codex wants to run: ${command || text(params.reason) || 'a command'}`
    : method === 'item/fileChange/requestApproval'
      ? `Codex wants to apply file changes${text(params.reason) ? `: ${text(params.reason)}` : ''}`
      : `Codex wants additional permissions${text(params.reason) ? `: ${text(params.reason)}` : ''}`;
  return value.length > 300 ? value.slice(0, 299) + '…' : value;
}

/** Codex's response for a decision, in the shape each approval method takes. */
export function codexApprovalResponse(ask: Pick<CodexApprovalAsk, 'method' | 'permissions'>, decision: 'allow' | 'deny'): Record<string, unknown> {
  if (ask.method !== 'item/permissions/requestApproval') return { decision: decision === 'allow' ? 'accept' : 'decline' };
  const requested = ask.permissions ?? {};
  const permissions: Record<string, unknown> = {};
  if (decision === 'allow') {
    if (requested.network && typeof requested.network === 'object') permissions.network = requested.network;
    if (requested.fileSystem && typeof requested.fileSystem === 'object') permissions.fileSystem = requested.fileSystem;
  }
  return { permissions, scope: 'turn' };
}

/**
 * Hold the thread's approval requests for the App until `signal` aborts or the connection ends. Resolves when done;
 * never throws for a protocol hiccup (the requests then stay with the terminal).
 */
export async function observeCodexApprovals(socketPath: string, threadId: string, directory: string, signal: AbortSignal,
  log: (line: string) => void = () => {}): Promise<void> {
  validateCodexSocket(socketPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const held = new Map<string, CodexApprovalAsk>();
  const outcomes = readJson<CodexApprovalOutcome[]>(join(directory, 'outcomes.json')) ?? [];
  const settle = (toolUseId: string, outcome: CodexApprovalOutcome) => {
    held.delete(toolUseId);
    rmSync(askPath(directory, toolUseId), { force: true });
    // The decision answered exactly this callback; it can never answer another one.
    rmSync(claudeDecisionPath(directory, toolUseId), { force: true });
    outcomes.push(outcome);
    if (outcomes.length > 500) outcomes.splice(0, outcomes.length - 500);
    atomicPrivateWrite(join(directory, 'outcomes.json'), outcomes);
  };
  // Nothing from an earlier worker is held any more.
  for (const name of readdirSync(directory)) if (/^(ask|decision)-[a-f0-9]+\.json$/.test(name)) rmSync(join(directory, name), { force: true });
  if (signal.aborted) return;
  // Each connection's callbacks get identities of their own: a request is never confused with one from an earlier
  // connection, and a decision file can only ever answer the exact callback it was written for.
  const connection = randomUUID();
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 2500, maxPayload: 32 * 1024 * 1024 });
  let nextId = 0;
  const replies = new Map<number, (reply: { result?: unknown; error?: { message?: string } }) => void>();
  // Cancellation and a lost connection end every wait at once, including during setup.
  const closed = new Promise<void>(resolve => {
    const end = () => {
      for (const reply of replies.values()) reply({ error: { message: 'Codex approval connection closed' } });
      replies.clear();
      resolve();
    };
    signal.addEventListener('abort', () => { socket.terminate(); end(); }, { once: true });
    socket.once('close', end);
  });
  const call = (method: string, params: object) => new Promise<unknown>((resolve, reject) => {
    if (signal.aborted || socket.readyState !== WebSocket.OPEN) { reject(new Error('Codex approval connection closed')); return; }
    const id = ++nextId;
    const timer = setTimeout(() => { replies.delete(id); reject(new Error(`Codex App Server did not acknowledge ${method}.`)); }, 5000);
    replies.set(id, reply => { clearTimeout(timer); if (reply.error) reject(new Error(reply.error.message ?? method)); else resolve(reply.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const heartbeat = () => atomicPrivateWrite(join(directory, 'alive.json'), { at: Date.now(), pid: process.pid });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); }), closed]);
    if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
    socket.on('message', raw => {
      let message: { id?: RequestId; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      try { message = JSON.parse(String(raw)); } catch { return; }
      if (message.method === undefined && typeof message.id === 'number') { replies.get(message.id)?.(message); replies.delete(message.id); return; }
      const params = message.params ?? {};
      if (message.method === 'serverRequest/resolved' && params.threadId === threadId) {
        // Answered in the terminal (or ended by Codex) before the App: no verdict is claimed for it.
        // Codex settled the request: with the App's decision if one was sent to it, otherwise elsewhere (the terminal,
        // or Codex itself), and then no verdict is claimed.
        const ask = [...held.values()].find(row => row.requestId === params.requestId);
        if (ask) settle(ask.toolUseId, ask.sent
          ? { toolUseId: ask.toolUseId, outcome: ask.sent === 'allow' ? 'approved' : 'denied', decidedBy: 'app' }
          : { toolUseId: ask.toolUseId, outcome: 'ended' });
        return;
      }
      if (message.id === undefined || !CODEX_APPROVAL_METHODS.includes(message.method as ApprovalMethod) || params.threadId !== threadId) return;
      const method = message.method as ApprovalMethod;
      // One item can raise several callbacks (approvalId); each RPC is its own request with its own identity.
      const toolUseId = 'cx' + createHash('sha256').update(JSON.stringify([connection, threadId, params.turnId ?? null,
        params.itemId ?? null, params.approvalId ?? null, message.id])).digest('hex').slice(0, 32);
      if (held.has(toolUseId) || held.size >= MAX_HELD) return;
      const ask: CodexApprovalAsk = { toolUseId, requestId: message.id, method, title: title(method, params), at: Date.now(), answerable: true,
        tool: method === 'item/commandExecution/requestApproval' ? 'Shell' : method === 'item/fileChange/requestApproval' ? 'Apply patch' : 'Permissions',
        ...(method === 'item/permissions/requestApproval' && params.permissions && typeof params.permissions === 'object'
          ? { permissions: params.permissions as Record<string, unknown> } : {}) };
      held.set(toolUseId, ask);
      atomicPrivateWrite(askPath(directory, toolUseId), ask);
    });
    await call('initialize', { clientInfo: { name: 'ours_fleet_approvals', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized', params: {} }));
    // Rejoin the running thread to hear its requests; nothing about the thread is overridden.
    await call('thread/resume', { threadId, excludeTurns: true });
    heartbeat();
    await new Promise<void>(resolve => {
      void closed.then(resolve);
      let beat = 0;
      timer = setInterval(() => {
        if (++beat % 25 === 0) heartbeat();
        for (const ask of [...held.values()]) {
          if (ask.sent) continue;
          const decided = readClaudeDecision(directory, ask.toolUseId);
          if (!decided || (decided.decision !== 'allow' && decided.decision !== 'deny')) continue;
          socket.send(JSON.stringify({ id: ask.requestId, result: codexApprovalResponse(ask, decided.decision) }));
          // Written to Codex, not yet applied: shown as sent until Codex confirms (or ends) the request.
          const next: CodexApprovalAsk = { ...ask, sent: decided.decision };
          delete next.answerable;
          held.set(ask.toolUseId, next);
          atomicPrivateWrite(askPath(directory, ask.toolUseId), next);
        }
      }, 200);
    });
  } catch (error) {
    log(`Codex approvals for ${threadId} are unavailable: ${(error as Error).message}`);
  } finally {
    if (timer) clearInterval(timer);
    for (const ask of [...held.values()])
      settle(ask.toolUseId, { toolUseId: ask.toolUseId, outcome: 'ended', ...(ask.sent ? { unconfirmed: true as const } : {}) });
    rmSync(join(directory, 'alive.json'), { force: true });
    // Closing this connection ends only its own subscription; the terminal stays subscribed.
    socket.terminate();
  }
}
