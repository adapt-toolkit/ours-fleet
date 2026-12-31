import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ModelListProblem, OfferedModels, UsageWindow } from '../subscriptions/cli.js';

/** Minimal stdio JSON-RPC client for `codex app-server` (the supported transport). */
export class CodexAppServer {
  private id = 0;
  private buffer = '';
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(method: string, params: unknown) => void>();
  private closed = false;

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.on('data', chunk => this.onData(String(chunk)));
    child.stdin.on('error', () => { /* child exited; pending calls reject on close */ });
    child.stderr.resume();
    child.once('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('codex app-server exited'));
      this.pending.clear();
    });
  }

  static async start(bin: string, env: NodeJS.ProcessEnv, initializeTimeoutMs = 20_000): Promise<CodexAppServer> {
    const child = spawn(bin, ['app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const server = new CodexAppServer(child);
    // A server that does not answer is not handed out, so nobody else can close it: end it here.
    try { await server.call('initialize', { clientInfo: { name: 'ours-fleet', title: 'Ours Fleet', version: '1' } }, initializeTimeoutMs); }
    catch (error) { server.close(); throw error; }
    child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
    return server;
  }

  call<T = unknown>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('codex app-server exited'));
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v as T); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  onNotification(fn: (method: string, params: unknown) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close(): void {
    if (!this.closed) this.child.kill();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let i = this.buffer.indexOf('\n'); i >= 0; i = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, i).trim();
      this.buffer = this.buffer.slice(i + 1);
      if (!line) continue;
      let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number } };
      try { message = JSON.parse(line); } catch { continue; }
      if (typeof message.id === 'number' && this.pending.has(message.id) && !message.method) {
        const p = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) p.reject(Object.assign(new Error(String(message.error.message ?? 'codex error').slice(0, 300)), { rpcCode: message.error.code }));
        else p.resolve(message.result);
      } else if (message.method) {
        for (const fn of this.listeners) fn(message.method, message.params);
      }
    }
  }
}

/** One-shot use of an app-server for a profile. */
export async function withCodex<T>(bin: string, env: NodeJS.ProcessEnv, fn: (s: CodexAppServer) => Promise<T>, initializeTimeoutMs?: number): Promise<T> {
  const server = await CodexAppServer.start(bin, env, initializeTimeoutMs);
  try { return await fn(server); } finally { server.close(); }
}

interface ModelPage { data?: unknown; nextCursor?: unknown }

/**
 * Ask this Codex executable, with this profile's environment, which models it offers (`model/list`,
 * the call the ACP adapter itself uses). Nothing is inferred when it does not answer.
 */
export async function codexOfferedModels(bin: string, env: NodeJS.ProcessEnv, budgetMs = 45_000): Promise<OfferedModels> {
  const result = await discoverCodexModels(bin, env, budgetMs);
  return result.state === 'known' ? { state: 'known', models: result.models.map(row => row.id) } : result;
}

export async function codexTeamModels(bin: string, env: NodeJS.ProcessEnv, budgetMs = 5_000) {
  const result = await discoverCodexModels(bin, env, budgetMs);
  if (result.state !== 'known') throw Error('Model list unavailable');
  return result.models;
}

async function discoverCodexModels(bin: string, env: NodeJS.ProcessEnv, budgetMs: number) {
  // One budget for the whole question: onboarding waits for this answer.
  const deadline = Date.now() + budgetMs;
  const left = () => Math.max(1, deadline - Date.now());
  try {
    return await withCodex(bin, env, async server => {
      const models = new Map<string, string[]>();
      let cursor: string | null = null;
      while (Date.now() < deadline) {
        const answer: ModelPage | undefined = await server.call<ModelPage | undefined>('model/list', { cursor, limit: null }, left());
        if (!Array.isArray(answer?.data)) return { state: 'unknown', reason: 'Codex did not return a model list', problem: 'refused' } as const;
        for (const model of answer.data as Array<{ id?: unknown; hidden?: unknown; supportedReasoningEfforts?: unknown }>) {
          if (!model || typeof model.id !== 'string' || !model.id || model.hidden === true) continue;
          const efforts = Array.isArray(model.supportedReasoningEfforts)
            ? model.supportedReasoningEfforts.flatMap(e => typeof e?.reasoningEffort === 'string' ? [e.reasoningEffort] : []) : [];
          const previous = models.get(model.id);
          models.set(model.id, previous ? previous.filter(effort => efforts.includes(effort)) : efforts);
        }
        cursor = typeof answer.nextCursor === 'string' && answer.nextCursor ? answer.nextCursor : null;
        if (!cursor) return { state: 'known', models: [...models].map(([id, efforts]) => ({ id, efforts })) } as const;
      }
      return { state: 'unknown', reason: 'Codex did not finish listing its models in time', problem: 'timeout' } as const;
    }, left());
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', reason, problem: listProblem(error, reason) } as const;
  }
}

function listProblem(error: unknown, reason: string): ModelListProblem {
  if ((error as { syscall?: unknown })?.syscall?.toString().startsWith('spawn')) return 'program';
  if (reason.endsWith(' timed out')) return 'timeout';
  return reason === 'codex app-server exited' ? 'stopped' : 'refused';
}

interface CodexWindow { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }
interface CodexSnapshot { limitId?: string | null; limitName?: string | null; primary?: CodexWindow | null; secondary?: CodexWindow | null }

/** Flatten `account/rateLimits/read` into display windows. */
export function codexUsageWindows(result: {
  rateLimits?: CodexSnapshot; rateLimitsByLimitId?: Record<string, CodexSnapshot | undefined> | null;
}): UsageWindow[] {
  const snapshots = result.rateLimitsByLimitId && Object.keys(result.rateLimitsByLimitId).length
    ? Object.entries(result.rateLimitsByLimitId) : [['codex', result.rateLimits] as const];
  const windows: UsageWindow[] = [];
  for (const [limitId, snap] of snapshots) {
    if (!snap) continue;
    for (const [slot, w] of [['primary', snap.primary], ['secondary', snap.secondary]] as const) {
      if (!w || typeof w.usedPercent !== 'number') continue;
      windows.push({
        id: `${limitId}:${slot}`,
        label: `${snap.limitName ?? limitId} · ${windowName(w.windowDurationMins ?? undefined)}`,
        usedPercent: w.usedPercent,
        windowMins: w.windowDurationMins ?? undefined,
        resetsAt: typeof w.resetsAt === 'number' ? new Date(w.resetsAt * 1000).toISOString() : undefined,
      });
    }
  }
  return windows;
}

export function windowName(mins?: number): string {
  if (!mins) return 'window';
  if (mins === 300) return '5h';
  if (mins === 10_080) return 'weekly';
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}
