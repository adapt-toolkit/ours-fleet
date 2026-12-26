#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const APPROVAL_ENV = 'OURS_FLEET_CODEX_APPROVAL';
const SANDBOX_ENV = 'OURS_FLEET_CODEX_SANDBOX';
const REAL_CODEX_ENV = 'OURS_FLEET_REAL_CODEX_PATH';
const ACP_MANIFEST_ENV = 'OURS_FLEET_CODEX_ACP_MANIFEST';
const DISABLE_INHERITED_MCP_ENV = 'OURS_FLEET_CODEX_DISABLE_INHERITED_MCP';

/**
 * Codex 0.145 can finish a tool-enabled turn without emitting the documented
 * `turn/completed` notification. Keep this short: the authoritative
 * `thread/read` reconciliation below, rather than elapsed time, is what makes
 * inference safe.
 */
const TERMINAL_RECONCILE_QUIET_MS = 2_000;
const MAX_LATE_TERMINAL_DEDUPLICATIONS = 1_024;

const APPROVAL_POLICIES = new Set(['untrusted', 'on-request', 'never']);
const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);

type JsonObject = Record<string, unknown>;
type JsonRpcId = string | number;

interface RecoverableTurn {
  threadId: string;
  turnId: string;
  turn: JsonObject;
  openItems: Set<string>;
  openServerRequests: Set<JsonRpcId>;
  finalAssistantItem?: JsonObject;
  idleObserved: boolean;
  reconcileTimer?: ReturnType<typeof setTimeout>;
  reconcileRequestId?: JsonRpcId;
}

interface TerminalRecoveryOptions {
  sendToCodex(line: string): void;
  emitToClient(line: string): void;
  log(line: string): void;
  quietMs?: number;
}

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const jsonRpcId = (value: unknown): JsonRpcId | undefined =>
  typeof value === 'string' || typeof value === 'number' ? value : undefined;

const stringField = (value: unknown, field: string): string | undefined =>
  isObject(value) && typeof value[field] === 'string' ? value[field] as string : undefined;

const turnKey = (threadId: string, turnId: string): string => `${threadId}\0${turnId}`;

/**
 * Reconcile Codex's missing terminal notification without guessing from a
 * wall-clock timeout. A candidate needs the exact turn's authoritative final
 * assistant item, no live items or server requests, and a quiet period. The
 * proxy then asks app-server for the current thread snapshot. Only a terminal
 * stored turn, or an idle thread containing that exact turn, may synthesize the
 * missing notification.
 *
 * This lives in the authenticated bundled-Codex proxy, not the generic ACP
 * session: only here are App Server thread/turn IDs and item lifecycles visible.
 */
export class CodexTerminalRecovery {
  private readonly turns = new Map<string, RecoverableTurn>();
  private readonly pendingTurnStarts = new Map<JsonRpcId, string>();
  private readonly serverRequests = new Map<JsonRpcId, string>();
  private readonly reconcileRequests = new Map<JsonRpcId, string>();
  private readonly inferredTurns = new Set<string>();
  private reconcileSequence = 0;

  constructor(private readonly options: TerminalRecoveryOptions) {}

  observeClientLine(line: string): void {
    const message = this.parse(line);
    if (!message) return;
    const id = jsonRpcId(message.id);
    if (message.method === 'turn/start' && id !== undefined) {
      const threadId = stringField(message.params, 'threadId');
      if (threadId) this.pendingTurnStarts.set(id, threadId);
      return;
    }
    if (id === undefined || message.method !== undefined) return;
    const key = this.serverRequests.get(id);
    if (!key) return;
    this.serverRequests.delete(id);
    const turn = this.turns.get(key);
    turn?.openServerRequests.delete(id);
    if (turn) this.scheduleReconciliation(turn);
  }

  /** Return false when an internal response or late duplicate was consumed. */
  observeServerLine(line: string): boolean {
    const message = this.parse(line);
    if (!message) return true;
    const id = jsonRpcId(message.id);
    if (id !== undefined && message.method === undefined) {
      const reconcileKey = this.reconcileRequests.get(id);
      if (reconcileKey) {
        this.reconcileRequests.delete(id);
        this.handleReconcileResponse(reconcileKey, message);
        return false;
      }
      const threadId = this.pendingTurnStarts.get(id);
      if (threadId) {
        this.pendingTurnStarts.delete(id);
        const turn = isObject(message.result) && isObject(message.result.turn)
          ? message.result.turn : undefined;
        const turnId = stringField(turn, 'id');
        if (turn && turnId) this.ensureTurn(threadId, turnId, turn);
      }
      return true;
    }

    if (message.method === 'turn/started') {
      const threadId = stringField(message.params, 'threadId');
      const turn = isObject(message.params) && isObject(message.params.turn)
        ? message.params.turn : undefined;
      const turnId = stringField(turn, 'id');
      if (threadId && turn && turnId) this.ensureTurn(threadId, turnId, turn);
      return true;
    }

    if (message.method === 'turn/completed') {
      const threadId = stringField(message.params, 'threadId');
      const turn = isObject(message.params) && isObject(message.params.turn)
        ? message.params.turn : undefined;
      const turnId = stringField(turn, 'id');
      if (!threadId || !turnId) return true;
      const key = turnKey(threadId, turnId);
      if (this.inferredTurns.delete(key)) {
        this.options.log(
          `suppressed late turn/completed after inferred terminal (${threadId}/${turnId})`);
        return false;
      }
      this.finishTurn(key);
      return true;
    }

    if (message.method === 'thread/status/changed') {
      const threadId = stringField(message.params, 'threadId');
      const status = isObject(message.params) && isObject(message.params.status)
        ? message.params.status : undefined;
      if (threadId && status?.type === 'idle') {
        for (const turn of this.turns.values()) {
          if (turn.threadId !== threadId) continue;
          turn.idleObserved = true;
          this.scheduleReconciliation(turn);
        }
      }
      return true;
    }

    const params = isObject(message.params) ? message.params : undefined;
    const threadId = stringField(params, 'threadId');
    const routedTurnId = stringField(params, 'turnId');
    const routed = threadId && routedTurnId
      ? this.turns.get(turnKey(threadId, routedTurnId)) : undefined;

    if (routed && message.method === 'item/started') {
      const item = isObject(params?.item) ? params.item : undefined;
      const itemId = stringField(item, 'id');
      if (itemId) routed.openItems.add(itemId);
      // Work after a final answer invalidates that candidate. A later exact
      // final answer can establish a new one.
      if (item?.type !== 'agentMessage' || item?.phase !== 'final_answer')
        routed.finalAssistantItem = undefined;
      this.cancelReconciliation(routed);
    } else if (routed && message.method === 'item/completed') {
      const item = isObject(params?.item) ? params.item : undefined;
      const itemId = stringField(item, 'id');
      if (itemId) routed.openItems.delete(itemId);
      if (item?.type === 'agentMessage' && item.phase === 'final_answer'
          && typeof item.text === 'string' && item.text.length > 0)
        routed.finalAssistantItem = item;
      this.scheduleReconciliation(routed);
    }

    // App-server requests (approvals, elicitation, user input) are obligations
    // the client still owes. Never infer while one for this turn is unresolved.
    if (routed && id !== undefined && typeof message.method === 'string') {
      this.serverRequests.set(id, turnKey(routed.threadId, routed.turnId));
      routed.openServerRequests.add(id);
      this.cancelReconciliation(routed);
    }
    return true;
  }

  close(): void {
    for (const turn of this.turns.values()) this.cancelReconciliation(turn);
    this.turns.clear();
    this.pendingTurnStarts.clear();
    this.serverRequests.clear();
    this.reconcileRequests.clear();
    this.inferredTurns.clear();
  }

  private parse(line: string): JsonObject | undefined {
    try {
      const parsed: unknown = JSON.parse(line);
      return isObject(parsed) ? parsed : undefined;
    } catch { return undefined; }
  }

  private ensureTurn(threadId: string, turnId: string, turn: JsonObject): RecoverableTurn {
    const key = turnKey(threadId, turnId);
    const existing = this.turns.get(key);
    if (existing) {
      existing.turn = turn;
      return existing;
    }
    const created: RecoverableTurn = {
      threadId, turnId, turn, openItems: new Set(), openServerRequests: new Set(),
      idleObserved: false,
    };
    this.turns.set(key, created);
    return created;
  }

  private candidate(turn: RecoverableTurn): boolean {
    return turn.finalAssistantItem !== undefined
      && turn.openItems.size === 0 && turn.openServerRequests.size === 0
      && turn.reconcileRequestId === undefined;
  }

  private cancelReconciliation(turn: RecoverableTurn): void {
    if (turn.reconcileTimer) clearTimeout(turn.reconcileTimer);
    turn.reconcileTimer = undefined;
  }

  private scheduleReconciliation(turn: RecoverableTurn): void {
    this.cancelReconciliation(turn);
    if (!this.candidate(turn)) return;
    turn.reconcileTimer = setTimeout(
      () => this.reconcile(turn), this.options.quietMs ?? TERMINAL_RECONCILE_QUIET_MS);
    turn.reconcileTimer.unref?.();
  }

  private reconcile(turn: RecoverableTurn): void {
    turn.reconcileTimer = undefined;
    if (!this.candidate(turn)) return;
    const id = `ours-fleet-terminal-reconcile-${++this.reconcileSequence}`;
    const key = turnKey(turn.threadId, turn.turnId);
    turn.reconcileRequestId = id;
    this.reconcileRequests.set(id, key);
    this.options.sendToCodex(JSON.stringify({
      id, method: 'thread/read', params: { threadId: turn.threadId, includeTurns: true },
    }));
  }

  private handleReconcileResponse(key: string, message: JsonObject): void {
    const tracked = this.turns.get(key);
    if (!tracked) return;
    tracked.reconcileRequestId = undefined;
    if (!this.candidate(tracked)) return;
    const thread = isObject(message.result) && isObject(message.result.thread)
      ? message.result.thread : undefined;
    const turns = thread && Array.isArray(thread.turns) ? thread.turns : [];
    const snapshot = turns.find(candidate =>
      isObject(candidate) && candidate.id === tracked.turnId) as JsonObject | undefined;
    if (!snapshot) {
      this.scheduleReconciliation(tracked);
      return;
    }
    const status = typeof snapshot.status === 'string' ? snapshot.status : undefined;
    const threadStatus = thread && isObject(thread.status) ? thread.status.type : undefined;
    const storedTerminal = status === 'completed' || status === 'failed' || status === 'interrupted';
    if (!storedTerminal && threadStatus !== 'idle' && !tracked.idleObserved) {
      // A final answer can precede stop hooks or other short-lived runtime
      // effects. Keep reconciling while the exact thread still reports active;
      // never convert elapsed time alone into success.
      this.scheduleReconciliation(tracked);
      return;
    }

    const inferredTurn: JsonObject = storedTerminal ? snapshot : {
      ...snapshot,
      status: 'completed',
      error: null,
      completedAt: snapshot.completedAt ?? new Date().toISOString(),
    };
    this.inferredTurns.add(key);
    if (this.inferredTurns.size > MAX_LATE_TERMINAL_DEDUPLICATIONS) {
      const oldest = this.inferredTurns.values().next().value as string | undefined;
      if (oldest) this.inferredTurns.delete(oldest);
    }
    this.options.log(
      `inferred missing turn/completed after authoritative reconciliation (${tracked.threadId}/${tracked.turnId})`);
    this.options.emitToClient(JSON.stringify({
      method: 'turn/completed',
      params: { threadId: tracked.threadId, turn: inferredTurn },
      _meta: { oursFleet: { terminalSource: 'inferred_missing_notification' } },
    }));
    this.finishTurn(key);
  }

  private finishTurn(key: string): void {
    const turn = this.turns.get(key);
    if (!turn) return;
    this.cancelReconciliation(turn);
    if (turn.reconcileRequestId !== undefined) {
      this.reconcileRequests.delete(turn.reconcileRequestId);
      turn.reconcileRequestId = undefined;
    }
    for (const id of turn.openServerRequests) this.serverRequests.delete(id);
    this.turns.delete(key);
  }
}

function sandboxMode(policy: unknown): string | undefined {
  if (!isObject(policy)) return undefined;
  if (policy.type === 'readOnly') return 'read-only';
  if (policy.type === 'workspaceWrite') return 'workspace-write';
  if (policy.type === 'dangerFullAccess') return 'danger-full-access';
  return undefined;
}

/**
 * codex-acp 1.1.x couples approval and sandboxing in three ACP mode presets.
 * Fleet keeps the preset's sandbox policy, but restores the independently
 * configured approval policy on the request Codex actually executes.
 */
// This proxy is also deployed as a standalone file. Keep its checks local.
export const replyTool = 'fleet_agent_reply_text';
export function canAddCodexReply(server: JsonObject) {
  const { enabled, disabled_tools, enabled_tools, default_tools_approval_mode, tools } = server;
  if ((enabled !== undefined && enabled !== true) || default_tools_approval_mode !== undefined)
    return false;
  if (disabled_tools !== undefined && (!Array.isArray(disabled_tools) || disabled_tools.includes(replyTool)))
    return false;
  if (enabled_tools !== undefined && (!Array.isArray(enabled_tools) || !enabled_tools.includes(replyTool)))
    return false;
  if (tools === undefined) return true;
  if (!isObject(tools)) return false;
  const policy = tools[replyTool];
  return policy === undefined || (isObject(policy) && policy.approval_mode === undefined && policy.enabled !== false);
}

function rewriteMessage(
  value: unknown, approval: string, expectedSandbox: string, disableInheritedMcp: boolean,
  managedOursTools?: JsonObject,
): unknown {
  if (Array.isArray(value))
    return value.map(candidate =>
      rewriteMessage(candidate, approval, expectedSandbox, disableInheritedMcp, managedOursTools));
  if (!isObject(value) || !isObject(value.params)) return value;
  if (value.method === 'turn/start') {
    if (sandboxMode(value.params.sandboxPolicy) !== expectedSandbox) return value;
    return { ...value, params: { ...value.params, approvalPolicy: approval } };
  }
  if (disableInheritedMcp
      && (value.method === 'thread/start' || value.method === 'thread/resume')) {
    const config = isObject(value.params.config) ? value.params.config : {};
    return {
      ...value,
      params: { ...value.params, config: { ...config, mcp_servers: {} } },
    };
  }
  if (managedOursTools
      && (value.method === 'thread/start' || value.method === 'thread/resume')) {
    const config = isObject(value.params.config) ? value.params.config : {};
    const servers = isObject(config.mcp_servers) ? config.mcp_servers : {};
    const ours = servers.ours;
    // Policy cannot create or re-enable a connector that ACP did not inject.
    if (!isObject(ours) || ours.enabled === false) return value;
    const tools = isObject(ours.tools) ? { ...ours.tools } : {};
    for (const [name, policy] of Object.entries(managedOursTools)) {
      if (name === replyTool && !canAddCodexReply(ours)) continue;
      if (isObject(policy)) tools[name] = {
        ...(isObject(tools[name]) ? tools[name] : {}), ...policy,
      };
    }
    return { ...value, params: { ...value.params, config: { ...config,
      mcp_servers: { ...servers, ours: { ...ours, tools } },
    } } };
  }
  return value;
}

/** Transform one app-server NDJSON request; malformed input passes through. */
export function rewriteCodexAppServerRequest(
  line: string, approval: string, expectedSandbox: string, disableInheritedMcp = false,
  managedOursTools?: JsonObject,
): string {
  try {
    return JSON.stringify(
      rewriteMessage(JSON.parse(line), approval, expectedSandbox, disableInheritedMcp, managedOursTools));
  } catch {
    return line;
  }
}

/** ACP only carries transport fields; read policy from Fleet's complete config. */
export function managedCodexToolPolicy(env: NodeJS.ProcessEnv): JsonObject | undefined {
  if (env.FLEET_OURS_MANAGED !== '1') return undefined;
  try {
    const config: unknown = JSON.parse(env.CODEX_CONFIG ?? '{}');
    const servers = isObject(config) ? config.mcp_servers : undefined;
    const ours = isObject(servers) ? servers.ours : undefined;
    return isObject(ours) && ours.enabled !== false && isObject(ours.tools)
      ? ours.tools : undefined;
  } catch {
    // Invalid config never grants tool approval. ACP owns config diagnostics.
    return undefined;
  }
}

function requiredChoice(name: string, allowed: Set<string>): string {
  const value = process.env[name];
  if (value && allowed.has(value)) return value;
  throw new Error(`${name} must be one of: ${[...allowed].join(', ')}`);
}

export const CODEX_RESUME_PROVIDER_ERROR =
  'This chat uses a different provider. Switch back to the original provider or start a new chat.';
export const CODEX_RESUME_RETRY =
  'Could not verify this chat’s provider. Check the configuration and retry.';
type ReadResult = (result?: JsonObject, error?: JsonObject) => void;

// ACP supplies the provider even when resuming with no model selection.
// Only a redundant override can safely be omitted to retain the saved model
// and effort. Keep the metadata queries private to this proxy instance.
export class ResumeProviderCheck {
  private readonly prefix = 'fleet-resume-' + randomUUID() + '-';
  private sequence = 0;
  private readonly pending = new Map<string, {
    timer: NodeJS.Timeout;
    complete: ReadResult;
  }>();

  constructor(
    private readonly send: (line: string) => void,
    private readonly reply: (line: string) => void,
    private readonly forward: (line: string) => void,
    private readonly onIdle: () => void,
  ) {}

  get busy(): boolean { return this.pending.size !== 0; }

  private read(method: string, params: JsonObject, complete: ReadResult): void {
    const id = this.prefix + ++this.sequence;
    const timer = setTimeout(() => this.resolve(id), 30_000);
    this.pending.set(id, { timer, complete });
    this.send(JSON.stringify({ id, method, params }));
  }

  private resolve(id: string, result?: JsonObject, error?: JsonObject): void {
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    clearTimeout(request.timer);
    request.complete(result, error);
    if (!this.busy) this.onIdle();
  }

  consume(line: string): boolean {
    if (!line.includes(this.prefix)) return false;
    let message: unknown;
    try { message = JSON.parse(line); } catch { return false; }
    if (!isObject(message) || typeof message.id !== 'string'
        || !message.id.startsWith(this.prefix) || 'method' in message) return false;
    this.resolve(message.id, !message.error && isObject(message.result) ? message.result : undefined,
      isObject(message.error) ? message.error : undefined);
    return true; // Also suppress replies that arrive after timeout.
  }

  close(): void {
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  handle(line: string): void {
    let request: unknown;
    try { request = JSON.parse(line); } catch { return this.forward(line); }
    if (!isObject(request) || request.method !== 'thread/resume' || !isObject(request.params))
      return this.forward(line);
    const { params, id } = request;
    const config = isObject(params.config) ? params.config : {};
    const threadId = stringField(params, 'threadId');
    const reject = (error: JsonObject = { code: -32600, message: CODEX_RESUME_RETRY }) =>
      this.reply(JSON.stringify({ id, error }));
    if (!threadId || params.path != null || params.history != null || jsonRpcId(id) == null)
      return reject();
    const verify = (provider: unknown) => {
      if (typeof provider !== 'string' || !provider.trim()) return reject();
      this.read('thread/read', { threadId, includeTurns: false }, (result, error) => {
        // Preserve the server's missing-rollout error for ACP's live-thread fallback.
        if (error) return reject(error);
        const saved = stringField(result?.thread, 'modelProvider');
        if (stringField(result?.thread, 'id') !== threadId || !saved?.trim()) return reject();
        if (saved !== provider) return reject({ code: -32600, message: CODEX_RESUME_PROVIDER_ERROR });
        if (params.model != null || config.model != null || config.model_reasoning_effort != null
            || params.reasoningEffort != null || params.effort != null) return this.forward(line);
        delete params.modelProvider;
        delete config.model_provider;
        this.forward(JSON.stringify(request));
      });
    };
    if (params.modelProvider != null && config.model_provider != null
        && params.modelProvider !== config.model_provider) return reject();
    const selected = params.modelProvider ?? config.model_provider;
    if (selected != null) return verify(selected);
    // A raw caller may rely entirely on -c or config.toml. Let Codex resolve
    // startup precedence instead of parsing TOML or command-line syntax here.
    this.read('config/read', { includeLayers: false }, (result, error) => {
      if (error) return reject(error);
      if (!isObject(result?.config)) return reject();
      const provider = result.config.model_provider;
      if (provider == null) return this.forward(line);
      verify(provider);
    });
  }
}

function realCodexLaunch(): { command: string; args: string[]; shell?: boolean } {
  const configured = process.env[REAL_CODEX_ENV];
  const args = process.argv.slice(2);
  if (configured) {
    // Never interpolate caller-provided config overrides into cmd.exe.
    if (process.platform === 'win32' && !/\.exe$/i.test(configured)) {
      if (args.length > 1) throw new Error('Use a Codex executable for startup overrides on Windows');
      return { command: configured, args, shell: true };
    }
    return { command: configured, args };
  }
  const manifest = process.env[ACP_MANIFEST_ENV];
  if (!manifest)
    throw new Error(`${ACP_MANIFEST_ENV} is required when ${REAL_CODEX_ENV} is unset`);
  const entry = createRequire(manifest).resolve('@openai/codex/bin/codex.js');
  return { command: process.execPath, args: [entry, ...args] };
}

export function runCodexAppServerProxy(): void {
  if (process.argv[2] !== 'app-server')
    throw new Error('the fleet Codex proxy may only be launched as CODEX_PATH app-server');
  const approval = requiredChoice(APPROVAL_ENV, APPROVAL_POLICIES);
  const expectedSandbox = requiredChoice(SANDBOX_ENV, SANDBOX_MODES);
  const disableInheritedMcp = process.env[DISABLE_INHERITED_MCP_ENV] === '1';
  const managedOursTools = managedCodexToolPolicy(process.env);
  const launch = realCodexLaunch();
  const env = { ...process.env };
  delete env.CODEX_PATH;
  delete env[APPROVAL_ENV];
  delete env[SANDBOX_ENV];
  delete env[REAL_CODEX_ENV];
  delete env[ACP_MANIFEST_ENV];
  delete env[DISABLE_INHERITED_MCP_ENV];

  const child = spawn(launch.command, launch.args, {
    env, shell: launch.shell, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.pipe(process.stderr, { end: false });
  const input = createInterface({ input: process.stdin });
  const output = createInterface({ input: child.stdout });
  let finished = false;
  let clientBackpressured = false;
  const writeToClient = (line: string) => {
    if (finished) return;
    if (!process.stdout.write(line + '\n')) {
      if (!clientBackpressured) {
        clientBackpressured = true;
        output.pause();
        process.stdout.once('drain', () => {
          clientBackpressured = false;
          if (!finished) output.resume();
        });
      }
    }
  };
  let childBackpressured = false;
  const pendingChildLines: string[] = [];
  const writeToChild = (line: string) => {
    if (finished || child.stdin.destroyed) return;
    if (childBackpressured) {
      pendingChildLines.push(line);
      return;
    }
    if (!child.stdin.write(line + '\n')) {
      childBackpressured = true;
      input.pause();
      child.stdin.once('drain', () => {
        childBackpressured = false;
        while (!childBackpressured && pendingChildLines.length > 0) {
          const pending = pendingChildLines.shift()!;
          if (!child.stdin.write(pending + '\n')) childBackpressured = true;
        }
        if (!finished && !childBackpressured) input.resume();
        endIfDrained();
      });
    }
  };
  const recovery = new CodexTerminalRecovery({
    sendToCodex: writeToChild,
    emitToClient: writeToClient,
    log: line => process.stderr.write(`ours-fleet Codex terminal recovery: ${line}\n`),
  });
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    resumes.close();
    recovery.close();
    input.close();
    process.stdin.destroy();
    // stdout/stderr are often pipes under Fleet and tests. Setting exitCode
    // before their pending writes flush can drop the child's last diagnostic
    // or protocol line. Empty writes provide ordered flush barriers.
    // Let readable `data`/`line` callbacks queued with the child's `close`
    // notification run before placing the barriers.
    setImmediate(() => {
      process.stdout.write('', () => {
        process.stderr.write('', () => { process.exitCode = code; });
      });
    });
  };
  let spawnFailed = false;
  child.once('error', error => {
    spawnFailed = true;
    process.stderr.write(`ours-fleet Codex app-server proxy: ${error.message}\n`);
  });
  // `exit` can precede the final stdout/stderr chunks. Wait for `close`, which
  // is emitted only after the child's stdio streams have closed, so a fast
  // failure cannot lose its diagnostic or the last protocol envelope.
  child.once('close', (code, signal) => {
    finish(spawnFailed ? 1 : code ?? (signal ? 1 : 0));
  });

  // A child can close its input before Node delivers its exit event. Its exit
  // status is the authoritative failure; do not let the resulting EPIPE race it.
  child.stdin.on('error', () => {});
  let inputClosed = false;
  const endIfDrained = () => {
    if (inputClosed && !resumes.busy && !childBackpressured && !child.stdin.destroyed)
      child.stdin.end();
  };
  const resumes = new ResumeProviderCheck(writeToChild, writeToClient, line => {
    if (finished) return;
    const rewritten = rewriteCodexAppServerRequest(
      line, approval, expectedSandbox, disableInheritedMcp, managedOursTools);
    recovery.observeClientLine(rewritten);
    writeToChild(rewritten);
  }, endIfDrained);
  input.on('line', line => { if (!finished) resumes.handle(line); });
  output.on('line', line => {
    if (!finished && !resumes.consume(line) && recovery.observeServerLine(line)) writeToClient(line);
  });
  input.once('close', () => {
    inputClosed = true;
    endIfDrained();
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => child.kill(signal));
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  try { runCodexAppServerProxy(); }
  catch (error) {
    process.stderr.write(`ours-fleet Codex app-server proxy: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
