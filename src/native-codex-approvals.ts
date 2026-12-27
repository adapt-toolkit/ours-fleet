import { codexConfirmation, confirmationResponse } from './session/codex-confirmation.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { claimNativeDecision, nativeDecisionPath, readNativeDecision, MAX_OFFERED } from './session/native-decisions.js';
import { permissionOfferKey } from './session/native-requests.js';
import { canonicalJson } from './canonical-json.js';
import { validateCodexSocket } from './native-codex-wake.js';
import { CodexLiveProjection } from './native-codex-live.js';

/**
 * Tool approvals an ordinary native Codex session raises, answerable once from Ours App.
 *
 * Fleet's `serve-codex` worker for one loaded thread keeps one extra App Server connection that rejoins the running
 * thread (`thread/resume` with only its id: no configuration override). Approval requests Codex raises on that
 * thread are mirrored into the conversation's approval directory, held for one decision:
 *
 * - The App's decision is written as one decision file (the first stands). The worker answers Codex with it.
 * - The native terminal can answer first. Codex then announces `serverRequest/resolved`, and the request leaves
 *   without a verdict claimed for it. That notification names no actor or verdict, so once the App's decision was
 *   also sent, the request leaves as answered with the winner unknown: never as the App's verdict applied.
 * - A lost connection is an infrastructure fault, not an answer: unanswered requests stay held (reconnecting) while
 *   the worker reconnects. A request Codex delivers again on the new connection (same thread, turn, item and
 *   approval id) keeps its identity and its App card. A reconnecting request leaves only when Codex shows it is no
 *   longer pending: its item or turn completed, or the thread is not waiting on any approval (the resumed thread's
 *   status, or `thread/status/changed`). Requests still held when the worker ends leave without a verdict; Codex keeps
 *   waiting for the terminal.
 *
 * Fleet never answers a server request it did not mirror (dynamic tools, input requests, interactive forms, auth) and
 * never answers without a decision.
 */

export const CODEX_APPROVAL_METHODS = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'mcpServer/elicitation/request'] as const;
type ApprovalMethod = typeof CODEX_APPROVAL_METHODS[number];
type RequestId = string | number;
/**
 * answerable while held for the App; `sent` once the App's decision was written to Codex and Codex has not yet
 * settled it (serverRequest/resolved). `reconnecting` while the connection that carried it is being re-established.
 * `native` names the callback (thread, turn, item, approval id) so a re-delivery after a reconnect is recognised.
 */
export type CodexApprovalAsk = { toolUseId: string; tool: string; title: string; at: number; answerable?: true;
  sent?: 'allow' | 'deny'; reconnecting?: true; requestId: RequestId; method: ApprovalMethod; native: string; offerDigest?: string;
  turnId: string | null; itemId: string | null; permissions?: Record<string, unknown>;
  /** Command approvals: the decisions Codex offers, in its order, each exactly as offered (answered verbatim). */
  offered?: unknown[];
  /** How `offered` was obtained: Codex's own list (`availableDecisions`, possibly empty) or the pinned legacy fallback. */
  offeredFrom?: 'codex' | 'fallback';
  /** What the App shows for each offered decision; an entry this cannot describe exactly makes the request terminal-only. */
  choices?: CodexChoice[] };
/**
 * One decision Codex offers for a command (or the fixed responses a file change or permission grant takes). `detail`:
 * the exact prefix tokens or network host the offered amendment carries.
 */
export type CodexChoice = { kind: 'accept' | 'acceptForSession' | 'acceptWithExecpolicyAmendment' | 'applyNetworkPolicyAmendment' | 'decline' | 'cancel'
  | 'grantTurn' | 'grantSession'; detail?: string; allow?: false };
/**
 * unconfirmed: the App's decision was sent, but the connection ended before Codex settled the request.
 * unattributed: Codex settled it after the App's decision was sent; whose answer it applied is unknown.
 */
export type CodexApprovalOutcome = { toolUseId: string; outcome: 'approved' | 'denied' | 'ended'; decidedBy?: 'app' | 'terminal';
  unconfirmed?: true; unattributed?: true };

const FRESH_MS = 15_000;
/** At most this many requests are held for the App at once; further ones stay with the terminal only. */
const MAX_HELD = 50;

const askPath = (directory: string, toolUseId: string) =>
  join(directory, 'ask-' + createHash('sha256').update(toolUseId).digest('hex') + '.json');

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return undefined; }
}

/**
 * What the conversation shows: the held asks and how earlier ones left. `answers` while the worker's heartbeat is
 * fresh; `stale` when the worker is still registered but stopped beating, so its asks are unknown now (not gone).
 */
/**
 * The thread's settings exactly as Codex reported them to this worker's connection: the `thread/resume` response when it
 * rejoined, then every `thread/settings/updated` notification (the only readback of a settings change; the update RPC's
 * empty reply only acknowledges it). `at` is when this worker recorded them.
 */
/** `profile`: the active named permissions profile (`activePermissionProfile.id`), which stands in for the sandbox. */
export type CodexThreadSettings = { model?: string; effort?: string; approvalPolicy?: string; sandbox?: string; profile?: string; cwd?: string; at: number };
const settingText = (value: unknown, max = 200): string | undefined => {
  // A policy is a name, or one tagged variant (its tag is the name).
  const name = typeof value === 'string' ? value
    : value && typeof value === 'object' ? (typeof (value as { type?: unknown }).type === 'string' ? (value as { type: string }).type : Object.keys(value)[0]) : undefined;
  return name && name.length <= max ? name : undefined;
};
/** The resume response names the sandbox `sandbox`; thread settings name it `sandboxPolicy`. */
export function codexSettingsFrom(value: Record<string, unknown> | undefined, effortKey: 'effort' | 'reasoningEffort', sandboxKey: 'sandbox' | 'sandboxPolicy' = effortKey === 'effort' ? 'sandboxPolicy' : 'sandbox'): Omit<CodexThreadSettings, 'at'> {
  if (!value || typeof value !== 'object') return {};
  const model = typeof value.model === 'string' && value.model && value.model.length <= 200 ? value.model : undefined;
  const effort = settingText(value[effortKey], 32), approvalPolicy = settingText(value.approvalPolicy, 64), sandbox = settingText(value[sandboxKey], 64);
  const active = value.activePermissionProfile as { id?: unknown } | null | undefined;
  const profile = active && typeof active.id === 'string' && active.id && active.id.length <= 200 ? active.id : undefined;
  // The thread's working folder: the permission profiles it may use are listed for it.
  const cwd = typeof value.cwd === 'string' && value.cwd && value.cwd.length <= 4096 ? value.cwd : undefined;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(approvalPolicy ? { approvalPolicy } : {}), ...(sandbox ? { sandbox } : {}), ...(profile ? { profile } : {}), ...(cwd ? { cwd } : {}) };
}
export function readCodexSettings(directory: string): CodexThreadSettings | undefined {
  const row = readJson<CodexThreadSettings>(join(directory, 'settings.json'));
  return row && Number.isFinite(row.at) ? row : undefined;
}

export function readCodexApprovals(directory: string): { asks: CodexApprovalAsk[]; outcomes: CodexApprovalOutcome[]; answers: boolean; stale: boolean } {
  const beat = readJson<{ at?: number; pid?: number; connected?: boolean }>(join(directory, 'alive.json'));
  const fresh = !!beat && Date.now() - (Number(beat.at) || 0) <= FRESH_MS;
  const answers = fresh && beat?.connected === true;
  // A worker that stopped beating but still runs is stale; one that is gone (killed without its cleanup) holds nothing.
  const stale = !!beat && !fresh && running(Number(beat.pid) || 0);
  const asks = (fresh || stale) && existsSync(directory)
    ? readdirSync(directory).filter(name => /^ask-[a-f0-9]+\.json$/.test(name))
      .flatMap(name => readJson<CodexApprovalAsk>(join(directory, name)) ?? []).sort((a, b) => a.at - b.at)
    : [];
  return { asks, outcomes: readJson<CodexApprovalOutcome[]>(join(directory, 'outcomes.json')) ?? [], answers, stale };
}

function running(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * The App's one decision for a held request. `unreachable` (the worker stopped beating) and `reconnecting` (its
 * connection to Codex is being re-established) are retryable: the request is still waiting in Codex.
 */
export function decideCodexApproval(directory: string, toolUseId: string, decision: 'allow' | 'deny', choice: { offered?: number; scope?: 'session' } = {}, expectedOffer?: string): 'decided' | 'not_held' | 'answered' | 'unreachable' | 'reconnecting' | 'not_offered' {
  const { asks, answers, stale } = readCodexApprovals(directory);
  const ask = asks.find(row => row.toolUseId === toolUseId);
  if (!answers) return ask ? (!stale && ask.reconnecting ? 'reconnecting' : 'unreachable') : 'not_held';
  if (!ask?.answerable) return 'not_held';
  if (ask.reconnecting) return 'reconnecting';
  if (expectedOffer !== undefined && permissionOfferKey(ask) !== expectedOffer) return 'not_offered';
  // Only a choice this exact request offers, answered as offered: never a richer or reconstructed one.
  if (choice.offered !== undefined) {
    const offered = ask.choices?.[choice.offered];
    if (!offered || offered.kind === 'grantTurn' || offered.kind === 'grantSession') return 'not_offered';
    const allows = offered.kind !== 'decline' && offered.kind !== 'cancel' && offered.allow !== false;
    if (allows !== (decision === 'allow')) return 'not_offered';
  }
  if (choice.scope !== undefined && (ask.method !== 'item/permissions/requestApproval' || decision !== 'allow')) return 'not_offered';
  return claimNativeDecision(directory, { toolUseId, decision, by: 'app', ...(choice.offered !== undefined ? { offered: choice.offered } : {}),
    ...(choice.scope ? { scope: choice.scope } : {}) }) ? 'decided' : 'answered';
}

/**
 * The requests one `serve-codex` worker holds for the App, across its reconnects to the App Server. Created once per
 * worker (it clears whatever an earlier worker left), ended once when the worker stops.
 */
export class CodexApprovalHolder {
  readonly held = new Map<string, CodexApprovalAsk>();
  private readonly outcomes: CodexApprovalOutcome[];
  private readonly beat: NodeJS.Timeout;
  private attached = false;
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.outcomes = readJson<CodexApprovalOutcome[]>(join(directory, 'outcomes.json')) ?? [];
    // Nothing from an earlier worker is held any more.
    for (const name of readdirSync(directory)) if (/^(ask|decision)-[a-f0-9]+\.json$/.test(name)) rmSync(join(directory, name), { force: true });
    this.heartbeat();
    this.beat = setInterval(() => this.heartbeat(), 5_000);
    this.beat.unref?.();
  }
  private heartbeat() { atomicPrivateWrite(join(this.directory, 'alive.json'), { at: Date.now(), pid: process.pid, connected: this.attached }); }
  /** Only a completed initialize/thread-resume subscription certifies attachment. */
  connected() { this.attached = true; this.heartbeat(); }
  /** Record the thread's settings as Codex just reported them (nothing reported: nothing recorded). */
  settings(reported: Omit<CodexThreadSettings, 'at'>) {
    if (Object.keys(reported).length) atomicPrivateWrite(join(this.directory, 'settings.json'), { ...reported, at: Date.now() } satisfies CodexThreadSettings);
  }
  put(ask: CodexApprovalAsk) { this.held.set(ask.toolUseId, ask); atomicPrivateWrite(askPath(this.directory, ask.toolUseId), ask); }
  settle(toolUseId: string, outcome: CodexApprovalOutcome) {
    this.held.delete(toolUseId);
    rmSync(askPath(this.directory, toolUseId), { force: true });
    // The decision answered exactly this request; it can never answer another one.
    rmSync(nativeDecisionPath(this.directory, toolUseId), { force: true });
    this.outcomes.push(outcome);
    if (this.outcomes.length > 500) this.outcomes.splice(0, this.outcomes.length - 500);
    atomicPrivateWrite(join(this.directory, 'outcomes.json'), this.outcomes);
  }
  /** A held request Codex delivered again on a new connection, if it is one still waiting to be. */
  redelivered(native: string): CodexApprovalAsk | undefined {
    return [...this.held.values()].find(ask => ask.reconnecting && ask.native === native);
  }
  /**
   * The connection carrying the held requests is gone. One the App's decision was sent on cannot be followed any more
   * (Codex may or may not have applied it); the others stay held, reconnecting, keeping their App cards.
   */
  disconnected() {
    this.attached = false;
    this.heartbeat();
    for (const ask of [...this.held.values()]) {
      if (ask.sent) this.settle(ask.toolUseId, { toolUseId: ask.toolUseId, outcome: 'ended', unconfirmed: true });
      else if (!ask.reconnecting) this.put({ ...ask, reconnecting: true });
    }
  }
  /**
   * Codex says these reconnecting requests are no longer pending (their item or turn completed, or the thread waits on
   * no approval at all): they leave without a verdict. Nothing else ends a reconnecting request but the worker's end.
   */
  ended(match: (ask: CodexApprovalAsk) => boolean) {
    for (const ask of [...this.held.values()]) if (ask.reconnecting && match(ask)) this.settle(ask.toolUseId, { toolUseId: ask.toolUseId, outcome: 'ended' });
  }
  /** The worker stops: nothing is held for the App any more; Codex keeps waiting for the terminal. */
  end() {
    clearInterval(this.beat);
    for (const ask of [...this.held.values()])
      this.settle(ask.toolUseId, { toolUseId: ask.toolUseId, outcome: 'ended', ...(ask.sent ? { unconfirmed: true as const } : {}) });
    rmSync(join(this.directory, 'alive.json'), { force: true });
  }
}

function offeredFields(method: ApprovalMethod, params: Record<string, unknown>): Pick<CodexApprovalAsk, 'offered' | 'offeredFrom' | 'choices'> {
  if (method !== 'item/commandExecution/requestApproval') { const choices = codexChoices(method); return choices ? { choices } : {}; }
  const { offered, from } = codexOffered(params);
  const choices = codexChoices(method, offered);
  // A list with a decision this cannot describe exactly is answered in the terminal only (choices absent).
  return { offered: JSON.parse(JSON.stringify(offered)) as unknown[], offeredFrom: from, ...(choices ? { choices } : {}) };
}

/** Codex's thread status says an approval is pending (`active` with the `waitingOnApproval` flag). */
function waitingOnApproval(status: unknown): boolean {
  const value = status as { type?: unknown; activeFlags?: unknown } | null;
  return !!value && value.type === 'active' && Array.isArray(value.activeFlags) && value.activeFlags.includes('waitingOnApproval');
}

function title(method: ApprovalMethod, params: Record<string, unknown>): string {
  const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (method === 'mcpServer/elicitation/request')
    return (text(params.serverName) + ': ' + text(params.message)).slice(0, 2000);
  const command = Array.isArray(params.command) ? params.command.map(String).join(' ') : text(params.command);
  const value = method === 'item/commandExecution/requestApproval'
    ? `Codex wants to run: ${command || text(params.reason) || 'a command'}`
    : method === 'item/fileChange/requestApproval'
      ? `Codex wants to apply file changes${text(params.reason) ? `: ${text(params.reason)}` : ''}`
      : `Codex wants additional permissions${text(params.reason) ? `: ${text(params.reason)}` : ''}`;
  return value.length > 300 ? value.slice(0, 299) + '…' : value;
}

const SIMPLE_DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'] as const;
/** One offered command decision as the App describes it, or undefined when it is not a decision this knows exactly. */
export function codexChoice(value: unknown): CodexChoice | undefined {
  if (typeof value === 'string') return (SIMPLE_DECISIONS as readonly string[]).includes(value) ? { kind: value as CodexChoice['kind'] } : undefined;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1) return undefined;
  const exec = (value as { acceptWithExecpolicyAmendment?: { execpolicy_amendment?: unknown } }).acceptWithExecpolicyAmendment;
  if (exec) {
    const prefix = exec.execpolicy_amendment;
    return Array.isArray(prefix) && prefix.length && prefix.every(t => typeof t === 'string')
      ? { kind: 'acceptWithExecpolicyAmendment', detail: prefix.join(' ').slice(0, 300) } : undefined;
  }
  const network = (value as { applyNetworkPolicyAmendment?: { network_policy_amendment?: { host?: unknown; action?: unknown } } }).applyNetworkPolicyAmendment;
  if (network) {
    const amendment = network.network_policy_amendment;
    if (!amendment || typeof amendment.host !== 'string' || !amendment.host) return undefined;
    // A deny amendment blocks the host; it is not an approval.
    return { kind: 'applyNetworkPolicyAmendment', detail: amendment.host.slice(0, 300), ...(amendment.action === 'deny' ? { allow: false as const } : {}) };
  }
  return undefined;
}
/**
 * The decisions a command request offers: Codex's own ordered `availableDecisions` when present (an empty list offers
 * the App nothing), otherwise the pinned App Server's documented fallback (never the whole enum): with network context,
 * accept, acceptForSession, the first proposed allow-network amendment, cancel; with additional permissions, accept,
 * cancel; otherwise accept, the proposed prefix amendment, cancel.
 */
export function codexOffered(params: Record<string, unknown>): { offered: unknown[]; from: 'codex' | 'fallback' } {
  if (Array.isArray(params.availableDecisions)) return { offered: params.availableDecisions.slice(0, MAX_OFFERED + 1), from: 'codex' };
  const present = (value: unknown) => value !== undefined && value !== null;
  if (present(params.networkApprovalContext)) {
    const amendments = Array.isArray(params.proposedNetworkPolicyAmendments) ? params.proposedNetworkPolicyAmendments : [];
    const allow = amendments.find(a => a && typeof a === 'object' && (a as { action?: unknown }).action === 'allow');
    return { offered: ['accept', 'acceptForSession', ...(allow ? [{ applyNetworkPolicyAmendment: { network_policy_amendment: allow } }] : []), 'cancel'], from: 'fallback' };
  }
  if (present(params.additionalPermissions)) return { offered: ['accept', 'cancel'], from: 'fallback' };
  const prefix = Array.isArray(params.proposedExecpolicyAmendment) && params.proposedExecpolicyAmendment.length ? params.proposedExecpolicyAmendment : undefined;
  return { offered: ['accept', ...(prefix ? [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: prefix } }] : []), 'cancel'], from: 'fallback' };
}
/** The App's choices for one request: offered command decisions, a file change's fixed set, or a grant's turn/session. */
export function codexChoices(method: ApprovalMethod, offered?: unknown[]): CodexChoice[] | undefined {
  if (method === 'mcpServer/elicitation/request') return [{ kind: 'accept' }, { kind: 'decline' }];
  // The native file menu (identical in the pinned versions): proceed, don't ask again for these files, or No (cancel).
  if (method === 'item/fileChange/requestApproval') return [{ kind: 'accept' }, { kind: 'acceptForSession' }, { kind: 'cancel' }];
  if (method === 'item/permissions/requestApproval') return [{ kind: 'grantTurn' }, { kind: 'grantSession' }, { kind: 'decline' }];
  if (!offered || offered.length > MAX_OFFERED) return undefined;
  const choices = offered.map(codexChoice);
  return choices.every(Boolean) ? choices as CodexChoice[] : undefined;
}

/**
 * Codex's response for a decision, in the shape each approval method takes. `offered`: the index of the offered
 * command decision, sent exactly as Codex offered it; `scope: 'session'`: a grant for the session instead of the turn.
 */
export function codexApprovalResponse(ask: Pick<CodexApprovalAsk, 'method' | 'permissions' | 'offered'>, decision: 'allow' | 'deny',
  choice: { offered?: number; scope?: 'session' } = {}): Record<string, unknown> {
  if (ask.method === 'mcpServer/elicitation/request') return confirmationResponse(decision === 'allow' ? 'accept' : 'decline');
  if (ask.method === 'item/commandExecution/requestApproval' && choice.offered !== undefined && ask.offered && choice.offered < ask.offered.length)
    return { decision: ask.offered[choice.offered] };
  if (ask.method === 'item/fileChange/requestApproval' && choice.offered !== undefined)
    return { decision: (['accept', 'acceptForSession', 'cancel'] as const)[choice.offered] ?? (decision === 'allow' ? 'accept' : 'decline') };
  if (ask.method !== 'item/permissions/requestApproval') return { decision: decision === 'allow' ? 'accept' : 'decline' };
  const requested = ask.permissions ?? {};
  const permissions: Record<string, unknown> = {};
  if (decision === 'allow') {
    if (requested.network && typeof requested.network === 'object') permissions.network = requested.network;
    if (requested.fileSystem && typeof requested.fileSystem === 'object') permissions.fileSystem = requested.fileSystem;
  }
  return { permissions, scope: decision === 'allow' && choice.scope === 'session' ? 'session' : 'turn' };
}

/**
 * Hold the thread's approval requests for the App on one App Server connection, until `signal` aborts or the
 * connection ends. Resolves when done; never throws for a protocol hiccup. Every listener it adds is removed before it
 * resolves, so a worker can call it again and again on the same signal.
 */
export async function observeCodexApprovals(socketPath: string, threadId: string, holder: CodexApprovalHolder, signal: AbortSignal,
  log: (line: string) => void = () => {}): Promise<void> {
  if (signal.aborted) return;
  try { validateCodexSocket(socketPath); }
  catch (error) {
    holder.disconnected();
    log(`Codex approvals for ${threadId} are unavailable: ${(error as Error).message}`);
    return;
  }
  // Each connection's callbacks get identities of their own: a request is never confused with one from an earlier
  // connection, and a decision file can only ever answer the exact request it was written for.
  const connection = randomUUID();
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 2500, maxPayload: 32 * 1024 * 1024 });
  let nextId = 0;
  const replies = new Map<number, (reply: { result?: unknown; error?: { message?: string } }) => void>();
  let ended!: () => void;
  // Cancellation and a lost connection end every wait at once, including during setup.
  const closed = new Promise<void>(resolve => {
    ended = () => {
      for (const reply of replies.values()) reply({ error: { message: 'Codex approval connection closed' } });
      replies.clear();
      resolve();
    };
  });
  const aborted = () => { socket.terminate(); ended(); };
  signal.addEventListener('abort', aborted, { once: true });
  socket.once('close', ended);
  // A failed handshake also closes the socket; the error itself is only logged.
  socket.on('error', () => {});
  const call = (method: string, params: object) => new Promise<unknown>((resolve, reject) => {
    if (signal.aborted || socket.readyState !== WebSocket.OPEN) { reject(new Error('Codex approval connection closed')); return; }
    const id = ++nextId;
    const timer = setTimeout(() => { replies.delete(id); reject(new Error(`Codex App Server did not acknowledge ${method}.`)); }, 5000);
    replies.set(id, reply => { clearTimeout(timer); if (reply.error) reject(new Error(reply.error.message ?? method)); else resolve(reply.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
  let poll: NodeJS.Timeout | undefined;
  // The running turn's agent messages as this connection hears them stream (before Codex persists them).
  const live = new CodexLiveProjection(holder.directory, threadId);
  live.reset();
  try {
    await Promise.race([new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); }), closed]);
    if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
    socket.on('message', raw => {
      let message: { id?: RequestId; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      try { message = JSON.parse(String(raw)); } catch { return; }
      if (message.method === undefined && typeof message.id === 'number') { replies.get(message.id)?.(message); replies.delete(message.id); return; }
      const params = message.params ?? {};
      live.observe(message.method, params);
      // Proof from Codex that held requests from a lost connection are no longer pending.
      if (message.method === 'item/completed' && params.threadId === threadId) {
        const itemId = (params.item as { id?: unknown } | undefined)?.id;
        if (typeof itemId === 'string') holder.ended(ask => ask.itemId === itemId);
        return;
      }
      if (message.method === 'turn/completed' && params.threadId === threadId) {
        const turnId = (params.turn as { id?: unknown } | undefined)?.id;
        if (typeof turnId === 'string') holder.ended(ask => ask.turnId === turnId);
        return;
      }
      if (message.method === 'thread/status/changed' && params.threadId === threadId) {
        if (!waitingOnApproval(params.status)) holder.ended(() => true);
        return;
      }
      if (message.method === 'thread/settings/updated' && params.threadId === threadId) {
        holder.settings(codexSettingsFrom(params.threadSettings as Record<string, unknown> | undefined, 'effort'));
        return;
      }
      if (message.method === 'serverRequest/resolved' && params.threadId === threadId) {
        // Codex settled the request. The notification names neither who answered nor how, so it proves nothing about
        // a decision the App sent: the terminal may have answered first. No verdict is claimed either way.
        const ask = [...holder.held.values()].find(row => !row.reconnecting && row.requestId === params.requestId);
        if (ask) holder.settle(ask.toolUseId, { toolUseId: ask.toolUseId, outcome: 'ended', ...(ask.sent ? { unattributed: true as const } : {}) });
        return;
      }
      if (message.id === undefined || !CODEX_APPROVAL_METHODS.includes(message.method as ApprovalMethod) || params.threadId !== threadId) return;
      const method = message.method as ApprovalMethod;
      const confirmation = method === 'mcpServer/elicitation/request';
      if (confirmation && (!codexConfirmation(params) || typeof params.serverName !== 'string' || !params.serverName.trim()
        || typeof params.message !== 'string' || !params.message.trim())) return;
      // MCP confirmations may share a turn and have no item ID. Never carry a decision
      // between requests. Include the callback and its contents without storing raw tool arguments.
      const native = confirmation
        ? createHash('sha256').update(JSON.stringify([method, message.id, params])).digest('hex')
        : JSON.stringify([threadId, params.turnId ?? null, params.itemId ?? null, params.approvalId ?? null]);
      // A repeated callback ID only identifies a slot. Preserve the App card
      // and its answer only when the complete request is still identical.
      const offerDigest = createHash('sha256').update(canonicalJson([method, params])).digest('hex');
      const again = holder.redelivered(native);
      if (again && again.offerDigest !== offerDigest) {
        holder.settle(again.toolUseId, { toolUseId: again.toolUseId, outcome: 'ended' });
      } else if (again) {
        const next: CodexApprovalAsk = { ...again, requestId: message.id };
        delete next.reconnecting;
        holder.put(next);
        return;
      }
      // One item can raise several callbacks (approvalId); each RPC is its own request with its own identity.
      const toolUseId = 'cx' + createHash('sha256').update(JSON.stringify([connection, threadId, params.turnId ?? null,
        params.itemId ?? null, params.approvalId ?? null, message.id])).digest('hex').slice(0, 32);
      if (holder.held.has(toolUseId) || holder.held.size >= MAX_HELD) return;
      holder.put({ toolUseId, requestId: message.id, method, native, offerDigest, title: title(method, params), at: Date.now(), answerable: true,
        turnId: typeof params.turnId === 'string' ? params.turnId : null, itemId: typeof params.itemId === 'string' ? params.itemId : null,
        tool: confirmation ? 'MCP' : method === 'item/commandExecution/requestApproval' ? 'Shell' : method === 'item/fileChange/requestApproval' ? 'Apply patch' : 'Permissions',
        ...(method === 'item/permissions/requestApproval' && params.permissions && typeof params.permissions === 'object'
          ? { permissions: params.permissions as Record<string, unknown> } : {}),
        ...offeredFields(method, params) });
    });
    await call('initialize', { clientInfo: { name: 'ours_fleet_approvals', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: 'initialized', params: {} }));
    // Rejoin the running thread to hear its requests; nothing about the thread is overridden.
    const resumed = await call('thread/resume', { threadId, excludeTurns: true }) as { thread?: { status?: unknown } } & Record<string, unknown> | undefined;
    holder.settings(codexSettingsFrom(resumed, 'reasoningEffort'));
    // A rejoined thread that is not waiting on any approval has no pending request: held ones from a lost connection
    // ended meanwhile. Otherwise they stay held until Codex delivers them again or shows that they ended.
    if (resumed?.thread?.status !== undefined && !waitingOnApproval(resumed.thread.status)) holder.ended(() => true);
    if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
    holder.connected();
    await new Promise<void>(resolve => {
      void closed.then(resolve);
      poll = setInterval(() => {
        for (const ask of [...holder.held.values()]) {
          if (ask.sent || ask.reconnecting) continue;
          const decided = readNativeDecision(holder.directory, ask.toolUseId);
          if (!decided || (decided.decision !== 'allow' && decided.decision !== 'deny')) continue;
          if (socket.readyState !== WebSocket.OPEN) return;
          socket.send(JSON.stringify({ id: ask.requestId, result: codexApprovalResponse(ask, decided.decision,
            { ...(decided.offered !== undefined ? { offered: decided.offered } : {}), ...(decided.scope ? { scope: decided.scope } : {}) }) }));
          // Written to Codex, not yet applied: shown as sent until Codex settles (or the connection ends) the request.
          const next: CodexApprovalAsk = { ...ask, sent: decided.decision };
          delete next.answerable;
          holder.put(next);
        }
      }, 200);
    });
  } catch (error) {
    log(`Codex approvals for ${threadId} are unavailable: ${(error as Error).message}`);
  } finally {
    signal.removeEventListener('abort', aborted);
    socket.removeAllListeners();
    socket.on('error', () => {});
    if (poll) clearInterval(poll);
    // What this connection heard stream is not kept past it: persisted history stays the record.
    live.reset();
    // Held requests wait for the next connection (or the worker's end).
    holder.disconnected();
    // Closing this connection ends only its own subscription; the terminal stays subscribed.
    socket.terminate();
  }
}
