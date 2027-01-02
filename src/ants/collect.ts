import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statfsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, freemem, homedir, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { redactLogLine } from '../application/log-service.js';
import { resolveAgentChat } from '../assistant-chat/agent-scope.js';
import { agentDir, agentsRoot, stateRoot } from '../paths.js';
import { SELF_REMINDERS_FILE } from '../reminders/store.js';
import { listTasks } from '../rooms-tasks/task-state.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import type { AntDefinition } from './config.js';

/**
 * The scripted half of a round: gather what is cheap to gather without a model.
 * `digest` covers only what would change the verdict. While it stays the same
 * there is nothing new to understand, and the model is not asked.
 */
export interface Collected {
  text: string;
  digest?: string;
  /** The ant cannot do anything useful until this is set. */
  missing?: string;
}
export type CollectExec = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv; signal: AbortSignal }) => Promise<{ stdout: string; code: number }>;
export interface CollectDeps { now: number; exec?: CollectExec; env?: NodeJS.ProcessEnv; signal?: AbortSignal; /** For all commands together. */ timeoutMs?: number }
/** Never rejects. A command that is missing, too slow or cancelled has a code other than 0. */
const execute: CollectExec = (command, args, options) => new Promise(resolve => {
  execFile(command, args, { env: options.env ?? process.env, signal: options.signal, killSignal: 'SIGKILL', maxBuffer: 10 * 1024 * 1024 },
    (error, stdout) => resolve({ stdout: String(stdout), code: error ? typeof error.code === 'number' ? error.code : 1 : 0 }));
});

const DAY = 86_400_000, HOUR = 3_600_000;
const CHAT_DAYS = 14, CHAT_CHARS = 60_000, MESSAGE_CHARS = 1_200;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const clean = (text: string, max: number) => {
  const safe = redactLogLine(text).text.replace(/\s*\n\s*/g, ' / ').trim();
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
};
const section = (title: string, lines: string[], none = '(nothing)') => `## ${title}\n${lines.length ? lines.join('\n') : none}`;
const age = (now: number, at: string) => {
  const ms = Math.max(0, now - Date.parse(at));
  return ms >= 2 * DAY ? `${Math.floor(ms / DAY)}d` : `${Math.floor(ms / HOUR)}h`;
};

/** The recipient's own conversation with the Owner, newest last. Never another agent's. */
function chat(recipient: string, now: number): { lines: string[]; last: string } | undefined {
  const path = join(stateRoot(), 'assistant-chat', 'chat.db');
  const state = resolveAgentChat(recipient);
  if (state.mode !== 'personal' || !existsSync(path)) return undefined;
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db: DatabaseSync = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT seq,side,text,at FROM entries WHERE scope=? AND at>? ORDER BY seq DESC LIMIT 1500')
      .all(state.binding.scope, now - CHAT_DAYS * DAY);
    const lines: string[] = [];
    let size = 0;
    for (const row of rows) {
      const line = `${new Date(Number(row.at)).toISOString().slice(0, 16)}Z ${row.side === 'assistant' ? 'AGENT' : 'OWNER'}: ${clean(String(row.text), MESSAGE_CHARS)}`;
      if ((size += line.length) > CHAT_CHARS) break;
      lines.push(line);
    }
    return { lines: lines.reverse(), last: String(rows[0]?.seq ?? '') };
  } finally { db.close(); }
}

const lastChange = (task: TaskRecord) => [task.created_at, task.started_at, task.blocked?.at, task.progress?.at(-1)?.at, task.review?.updated_at]
  .filter((at): at is string => !!at).sort().at(-1)!;

function tasks(now: number) {
  const open = listTasks().filter(task => !['done', 'cancelled'].includes(task.state));
  return {
    lines: open.map(task => `- ${task.key ?? task.task_id} [${task.state}${task.blocked ? ', blocked' : ''}] ${clean(task.title, 160)}`
      + ` (created ${age(now, task.created_at)} ago, last change ${age(now, lastChange(task))} ago)`),
    // Long silence is itself a change worth a look, so its stage is part of the digest.
    digest: open.map(task => {
      const quiet = now - Date.parse(lastChange(task));
      return [task.task_id, task.state, !!task.blocked, [3 * HOUR, DAY, 3 * DAY, 7 * DAY].filter(limit => quiet > limit).length];
    }),
  };
}

function reminders(recipient: string): string[] {
  try {
    const store = JSON.parse(readFileSync(join(agentDir(recipient), SELF_REMINDERS_FILE), 'utf8')) as {
      reminders?: Record<string, { state?: string; title?: string; dueAt?: string }> };
    return Object.values(store.reminders ?? {}).filter(item => item.state === 'active').slice(0, 60)
      .map(item => `- ${clean(String(item.title ?? ''), 200)} (next ${String(item.dueAt ?? 'unknown')})`);
  } catch { return []; }
}

function tail(path: string, bytes: number): string {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return ''; }
  try {
    const size = fstatSync(fd).size, length = Math.min(size, bytes), buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return size > length ? text.slice(text.indexOf('\n') + 1) : text;
  } catch { return ''; } finally { closeSync(fd); }
}

function memory(ant: AntDefinition, now: number): Collected {
  const conversation = chat(ant.recipient, now);
  const work = tasks(now), due = reminders(ant.recipient);
  return {
    digest: hash([conversation?.last, work.digest, due.length]),
    text: [
      section(`Conversation with the Owner, last ${CHAT_DAYS} days, oldest first`, conversation?.lines ?? [], '(not available)'),
      section('Open missions', work.lines),
      section('Reminders the agent already has', due),
      section('End of the agent\'s work log', [clean(tail(join(agentDir(ant.recipient), 'WORKLOG.md'), 8_000), 8_000)].filter(Boolean)),
    ].join('\n\n'),
  };
}

const LOG_PROBLEM = /\b(?:error|failed|failure|fatal|panic|refused|denied|timed out|unavailable|held down|crash(?:ed)?)\b/i;
/** Recurring problem lines of the agents' supervisor logs, with numbers and ids folded together. */
function logProblems(): Array<{ line: string; count: number; kind: string }> {
  let names: string[] = [];
  try { names = readdirSync(agentsRoot()); } catch { /* no agents yet */ }
  const seen = new Map<string, { line: string; count: number }>();
  for (const name of names) for (const line of tail(join(agentsRoot(), name, 'supervisor.log'), 128 * 1024).split('\n')) {
    if (!LOG_PROBLEM.test(line)) continue;
    const kind = `${name}: ${line.replace(/[0-9a-f]{8,}/gi, '#').replace(/\d+/g, '#')}`.slice(0, 200);
    const entry = seen.get(kind);
    if (entry) { entry.count++; entry.line = line; } else seen.set(kind, { line, count: 1 });
  }
  return [...seen].map(([kind, value]) => ({ kind, ...value })).sort((a, b) => b.count - a.count).slice(0, 25);
}

async function health(ant: AntDefinition, deps: CollectDeps): Promise<Collected> {
  const limit = AbortSignal.timeout(deps.timeoutMs ?? 30_000), signal = deps.signal ? AbortSignal.any([deps.signal, limit]) : limit;
  const run = (command: string, args: string[]) => (deps.exec ?? execute)(command, args, { signal, ...(deps.env ? { env: deps.env } : {}) });
  const disks = [...new Set(['/', homedir()])].flatMap(path => {
    try { const fs = statfsSync(path); return [{ path, used: Math.round(100 * (1 - fs.bavail / fs.blocks)), freeGb: Math.round(fs.bavail * fs.bsize / 1e9) }]; }
    catch { return []; }
  });
  const memoryFree = Math.round(100 * freemem() / totalmem()), load = loadavg()[1]! / availableParallelism();
  const units: string[] = [];
  if (process.platform === 'linux') for (const scope of [['--user'], []]) {
    const result = await run('systemctl', [...scope, '--failed', '--no-legend', '--plain', '--no-pager']);
    if (result.code === 0) units.push(...result.stdout.split('\n').filter(Boolean).map(line => `${scope.length ? 'user' : 'system'}: ${clean(line, 200)}`));
  }
  const ci: string[] = [], ciState: unknown[] = [];
  const lists = await Promise.all(ant.repositories.map(async repository => ({
    repository, result: await run('gh', ['run', 'list', '-R', repository, '--limit', '15', '--json', 'name,headBranch,status,conclusion,createdAt,url']),
  })));
  for (const { repository, result } of lists) {
    let runs: Array<{ name: string; headBranch: string; status: string; conclusion: string; createdAt: string; url: string }> = [];
    try { runs = JSON.parse(result.stdout) as typeof runs; } catch { /* reported below */ }
    if (result.code !== 0) { ci.push(`- ${repository}: cannot read CI (gh exit ${result.code})`); ciState.push([repository, 'unreadable']); continue; }
    // Only the newest run of each workflow and branch says how it stands now.
    const latest = [...new Map(runs.reverse().map(item => [`${item.name}\0${item.headBranch}`, item])).values()];
    for (const item of latest) {
      ci.push(`- ${repository} ${clean(item.name, 80)} on ${clean(item.headBranch, 80)}: ${item.conclusion || item.status} (${age(deps.now, item.createdAt)} ago) ${item.url}`);
      if (!['success', 'skipped', 'neutral', ''].includes(item.conclusion)) ciState.push([repository, item.name, item.headBranch, item.url]);
    }
  }
  const work = tasks(deps.now), problems = logProblems();
  return {
    digest: hash([
      disks.map(disk => [disk.path, disk.used >= 80 ? Math.floor(disk.used / 5) : 0]), memoryFree < 8, load > 2,
      units.map(unit => unit.split(/\s+/).slice(0, 2)).sort(), ciState, work.digest, problems.map(item => item.kind).sort(),
    ]),
    text: [
      section('Host', [
        ...disks.map(disk => `- disk ${disk.path}: ${disk.used}% used, ${disk.freeGb} GB free`),
        `- memory: ${memoryFree}% free; load per CPU over 5 minutes: ${load.toFixed(2)}`,
      ]),
      section('Failed services', units.map(unit => `- ${unit}`)),
      section('Latest CI runs', ci, ant.repositories.length ? '(nothing)' : '(no repositories configured)'),
      section('Open missions', work.lines),
      section('Repeated problem lines in agents\' supervisor logs', problems.map(item => `- ${item.count}x ${item.kind.split(':')[0]}: ${clean(item.line, 300)}`)),
    ].join('\n\n'),
  };
}

export async function collect(ant: AntDefinition, deps: CollectDeps): Promise<Collected> {
  switch (ant.name) {
    case 'memory': return memory(ant, deps.now);
    case 'health': return health(ant, deps);
    case 'scout': return ant.interests
      ? { text: section('What the Owner is interested in', [ant.interests]) }
      : { text: '', missing: 'interests are not set' };
    default: return { text: '' };
  }
}
