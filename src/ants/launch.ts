import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { claudeAuthStatus } from '../harness/claude-subscription-cli.js';
import { HOME_ENV } from '../harness/subscription-profiles.js';
import { defaultBinaries, profileEnv } from '../subscriptions/cli.js';
import { claudeRateWindows } from '../subscriptions/observed.js';
import { profileHome } from '../subscriptions/store.js';
import type { AntLimits } from './config.js';
import { cleanText, type Tokens, type UsageSample } from './state.js';
import { overLimit, recordUsage, rejected, sampleOfWindows, type ActiveProfile } from './usage.js';

/** A round gets what its tools need from the host, and nothing that belongs to the agent hosting it. */
const ENVIRONMENT = /^(?:HOME|PATH|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TZ|TMPDIR|XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS|(?:https?|no|all)_proxy|(?:HTTPS?|NO|ALL)_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(?:FILE|DIR)|OURS_FLEET_HOME)$/;
export function roundEnvironment(profile: ActiveProfile, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(base).filter(([name]) => ENVIRONMENT.test(name)));
  return {
    ...profileEnv(HOME_ENV.claude, profile.id, profileHome('claude', profile.id), kept),
    // Fleet's own Claude hooks leave such a session alone, so it is never registered or shown.
    FLEET_OURS_MANAGED: '1',
    DISABLE_AUTOUPDATER: '1',
  };
}

export const FINDINGS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'severity', 'title', 'detail', 'evidence', 'why', 'ref'],
        properties: {
          key: { type: 'string', description: 'Short stable name of the subject and problem, e.g. "ci:acme/app:main-red". No dates, counts or wording that changes between checks.' },
          severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          title: { type: 'string', description: 'One line.' },
          detail: { type: 'string', description: 'What is the case, in at most five sentences.' },
          evidence: { type: 'string', description: 'Where you saw it: path, command, link, or time of the message.' },
          why: { type: 'string', description: 'Why it matters now.' },
          suggestion: { type: 'string', description: 'A sensible next step.' },
          ref: { type: 'string', description: 'The id in square brackets of the one input line it is mainly about, without the brackets. Empty if there is none.' },
        },
      },
    },
  },
} as const;

export interface LaunchRequest {
  model: string;
  effort: string;
  tools: readonly string[];
  system: string;
  prompt: string;
  cwd: string;
  profile: ActiveProfile;
  timeoutMs: number;
  pauseAt: AntLimits['pauseAt'];
  signal?: AbortSignal;
  now(): number;
}
export interface LaunchResult {
  status: 'ok' | 'error' | 'timeout' | 'paused' | 'stopped';
  findings: unknown[];
  tokens?: Tokens;
  costUsd?: number;
  turns?: number;
  /** Last values reported during the round, and the first ones of windows reported more than once. */
  usageStart?: UsageSample;
  usage?: UsageSample;
  error?: string;
  /** It ended before the model was asked, so it says nothing about the account's usage reports. */
  unpaid?: true;
}
export type Launch = (request: LaunchRequest) => Promise<LaunchResult>;

const MAX_LINE = 8 * 1024 * 1024;
type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
const whole = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const add = (into: Tokens, usage: Usage | undefined) => {
  into.input += whole(usage?.input_tokens);
  into.output += whole(usage?.output_tokens);
  into.cacheRead += whole(usage?.cache_read_input_tokens);
  into.cacheWrite += whole(usage?.cache_creation_input_tokens);
};

export function claudeArguments(request: Pick<LaunchRequest, 'model' | 'effort' | 'tools' | 'system'>): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    // A fresh session that leaves no transcript and loads no plugins, skills, connectors or hooks of the user
    // (what an administrator's managed settings add still applies).
    '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands',
    '--dangerously-skip-permissions',
    '--model', request.model, '--effort', request.effort, '--tools', request.tools.join(','),
    '--json-schema', JSON.stringify(FINDINGS_SCHEMA), '--system-prompt', request.system,
  ];
}

/**
 * Leads the round's process group. When Fleet's own process ends in any way,
 * its channel closes and the whole group goes with it, so a round never
 * outlives the lock that Fleet held for it. It also keeps the time limit.
 */
const GUARD = `
const end = () => { try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); } };
const [limit, program, ...args] = process.argv.slice(1);
process.on('disconnect', end);
process.on('SIGTERM', () => {});
setTimeout(end, Number(limit)).unref();
const child = require('node:child_process').spawn(program, args, { stdio: 'inherit' });
child.on('error', error => { console.error('cannot start claude: ' + (error.code || error.message)); process.exit(127); });
child.on('exit', code => process.exit(code === null ? 1 : code));
if (!process.connected) end();
`;

/** One headless Claude session on the active subscription. Never throws. */
export const launchClaude: Launch = async request => {
  const env = roundEnvironment(request.profile);
  if (request.signal?.aborted) return { status: 'stopped', findings: [] };
  // Settings or an administrator can select another credential. Only a subscription may pay for a round.
  let login: string | undefined;
  try {
    const status = await claudeAuthStatus(defaultBinaries().claude, env);
    if (!status.loggedIn) login = 'claude is not signed in';
    else if (status.authMethod !== 'claude.ai') login = `claude does not use a subscription login (${status.authMethod ?? 'unknown'})`;
  } catch (error) { login = `cannot check the claude login: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`; }
  if (request.signal?.aborted) return { status: 'stopped', findings: [] };
  return login ? { status: 'error', findings: [], error: cleanText(login, 300), unpaid: true } : session(request, env);
};

const session = (request: LaunchRequest, env: NodeJS.ProcessEnv): Promise<LaunchResult> => new Promise(resolve => {
  const child = spawn(process.execPath, ['-e', GUARD, String(request.timeoutMs + 10_000), defaultBinaries().claude, ...claudeArguments(request)], {
    cwd: request.cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], detached: true,
  }) as ChildProcessWithoutNullStreams;
  let ending: Exclude<LaunchResult['status'], 'ok'> | undefined;
  let detail: string | undefined;
  let usageStart: UsageSample | undefined, usage: UsageSample | undefined;
  let result: Record<string, unknown> | undefined;
  const messages = new Map<string, Usage>();
  let stderr = '';
  let force: ReturnType<typeof setTimeout> | undefined;
  // The whole process group: commands the session started must not outlive it.
  const signalGroup = (name: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, name); } catch { /* already gone */ }
  };
  const end = (status: NonNullable<typeof ending>, why?: string) => {
    if (ending) return;
    ending = status; detail = why;
    signalGroup('SIGTERM');
    force = setTimeout(() => signalGroup('SIGKILL'), 3_000);
  };
  const stop = () => end('stopped');
  request.signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => end('timeout', `no result after ${Math.round(request.timeoutMs / 1000)}s`), request.timeoutMs);

  const event = (line: string) => {
    let value: Record<string, unknown> | null;
    try { value = JSON.parse(line) as Record<string, unknown> | null; } catch { return; }
    if (!value || typeof value !== 'object') return;
    if (value.type === 'assistant') {
      const message = value.message as { id?: string; usage?: Usage } | undefined;
      if (message?.id && message.usage) messages.set(message.id, message.usage);
    } else if (value.type === 'rate_limit_event') {
      const info = value.rate_limit_info;
      const sample = sampleOfWindows(claudeRateWindows(info));
      if (Object.keys(sample).length) {
        for (const name of ['fiveHour', 'weekly'] as const)
          if (sample[name] !== undefined && usage?.[name] !== undefined && usageStart?.[name] === undefined) usageStart = { ...usageStart, [name]: usage[name] };
        usage = { ...usage, ...sample };
      }
      if (Object.keys(sample).length || rejected(info))
        try { recordUsage(request.profile, info, request.now()); } catch { /* the sample above still counts */ }
      const over = overLimit(sample, request.pauseAt) ?? (rejected(info) ? 'subscription limit reached' : undefined);
      if (over) end('paused', over);
    } else if (value.type === 'result') result = value;
  };
  let pending = '', skipping = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    pending += chunk;
    for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) {
      // This runs inside the agent's own process: nothing that claude prints may throw out of it.
      if (!skipping) try { event(pending.slice(0, at)); }
      catch (error) { end('error', cleanText(`claude sent an event that cannot be read: ${(error as Error).message}`, 300)); }
      skipping = false;
      pending = pending.slice(at + 1);
    }
    if (pending.length > MAX_LINE) { pending = ''; skipping = true; }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
  child.stdin.on('error', () => { /* the exit explains it */ });
  child.stdin.end(request.prompt);

  let settled = false;
  const settle = (code: number | null, failure?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (force) clearTimeout(force);
    signalGroup('SIGKILL');
    request.signal?.removeEventListener('abort', stop);
    try { resolve(outcome(code, failure)); }
    catch (error) { resolve({ status: 'error', findings: [], ...(usage ? { usage } : {}), error: cleanText(`claude sent a result that cannot be read: ${(error as Error).message}`, 300) }); }
  };
  const outcome = (code: number | null, failure?: string): LaunchResult => {
    const tokens: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const models = result?.modelUsage as Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number } | null> | undefined;
    if (models && Object.keys(models).length) for (const item of Object.values(models)) add(tokens, {
      input_tokens: item?.inputTokens, output_tokens: item?.outputTokens,
      cache_read_input_tokens: item?.cacheReadInputTokens, cache_creation_input_tokens: item?.cacheCreationInputTokens,
    });
    else for (const item of messages.values()) add(tokens, item);
    const common = {
      ...(Object.values(tokens).some(Boolean) ? { tokens } : {}),
      ...(typeof result?.total_cost_usd === 'number' ? { costUsd: result.total_cost_usd } : {}),
      ...(typeof result?.num_turns === 'number' ? { turns: result.num_turns } : {}),
      ...(usage ? { usage } : {}), ...(usageStart ? { usageStart } : {}),
    };
    const findings = (result?.structured_output as { findings?: unknown } | undefined)?.findings;
    if (ending) return { status: ending, findings: [], ...common, ...(detail ? { error: detail } : {}) };
    if (result?.subtype === 'success' && result.is_error !== true && Array.isArray(findings))
      return { status: 'ok', findings, ...common };
    return {
      status: 'error', findings: [], ...common,
      error: cleanText(failure ?? (typeof result?.result === 'string' && result.result && result.is_error === true ? result.result
        : stderr.startsWith('cannot start claude') ? stderr : result ? `no usable result (${String(result.subtype)})` : stderr || `claude exited with code ${code}`), 300),
    };
  };
  child.once('error', error => settle(null, `cannot start claude: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
  child.once('close', code => settle(code));
  // Something the session left running may hold its output open.
  child.once('exit', () => { force ??= setTimeout(() => signalGroup('SIGKILL'), 2_000); });
});
