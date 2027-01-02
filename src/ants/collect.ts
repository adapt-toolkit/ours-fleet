import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statfsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, freemem, homedir, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { resolveAgentChat } from '../assistant-chat/agent-scope.js';
import { agentDir, agentsRoot, stateRoot } from '../paths.js';
import { SELF_REMINDERS_FILE } from '../reminders/store.js';
import { getTask } from '../rooms-tasks/task-state.js';
import { canonicalAddress } from '../ours-address.js';
import { listAllStatuses, type StatusRecord } from '../statuses/status-store.js';
import { parseAntsConfig, type AntDefinition, type AntsConfig } from './config.js';
import { INSIDE, openMissions } from './inside.js';
import { isOpen, missions } from './instances.js';
import { tailOf } from './ledger.js';
import { redact, withoutKeys } from './redact.js';

/**
 * The scripted half of a round: gather what is cheap to gather without a model.
 * `digest` covers only what would change the verdict. While it stays the same
 * there is nothing new to understand, and the model is not asked.
 */
export interface Collected {
  text: string;
  digest?: string;
  /** Nothing to look at: the model is not asked. */
  quiet?: true;
  /** With `quiet`: what was found before is over. If the same comes again, it is looked at again. */
  over?: true;
  /** While the input is the same, time alone brings nothing new, not even after a day. */
  timeless?: true;
  /** What code found by itself. It needs no model, so it is used whether or not one is asked. */
  findings?: unknown[];
  /** Ids of the lines shown. A finding can name one of them, and no other. */
  refs?: ReadonlySet<string>;
  /** A finding that names none of `refs` is dropped. */
  refRequired?: true;
  /** Adds to a model's finding what only code may decide. */
  complete?(finding: Record<string, unknown>): unknown;
  /** Part of what is needed for a verdict could not be shown, so findings are only journaled. */
  incomplete?: true;
  /** Where to go on reading next time; kept once this input was used. */
  marks?: Record<string, number>;
  /** The ant cannot do anything useful until this is set. */
  missing?: string;
}
export type CollectExec = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv; signal: AbortSignal }) => Promise<{ stdout: string; code: number }>;
export interface CollectInput {
  now: number; exec?: CollectExec; env?: NodeJS.ProcessEnv; signal?: AbortSignal;
  /** For all commands together. */
  timeoutMs?: number;
  config?: AntsConfig; lastModelAt?: string; marks?: Record<string, number>;
}
export interface CollectDeps extends CollectInput {
  config: AntsConfig;
  /** Kinds that are switched on: what one of them covers, the others leave out. */
  enabled: ReadonlySet<string>;
  run(command: string, args: string[]): Promise<{ stdout: string; code: number }>;
}
/** Never rejects. A command that is missing, too slow or cancelled has a code other than 0. */
const execute: CollectExec = (command, args, options) => new Promise(resolve => {
  execFile(command, args, { env: options.env ?? process.env, signal: options.signal, killSignal: 'SIGKILL', maxBuffer: 10 * 1024 * 1024 },
    (error, stdout) => resolve({ stdout: String(stdout), code: error ? typeof error.code === 'number' ? error.code : 1 : 0 }));
});

const DAY = 86_400_000, HOUR = 3_600_000;
const MEMORY_DAYS = 14, CHAT_CHARS = 80_000, LOG_CHARS = 40_000, MISSION_CHARS = 24_000, UPDATES = 60;
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 24);
export const clean = (text: string, max: number) => {
  const safe = redact(text).replace(/\s*\n\s*/g, ' / ').trim();
  return safe.length > max ? `${safe.slice(0, max - 1)}…` : safe;
};
/** Promises and questions tend to stand at the end of a message, its subject at the beginning. */
export const ends = (text: string, max: number) => {
  const safe = clean(text, Infinity);
  return safe.length > max ? `${safe.slice(0, Math.floor(max * 0.5))} […] ${safe.slice(-Math.floor(max * 0.5))}` : safe;
};
export const slug = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 120);
export const lines = (text: string, max: number) => withoutKeys(text).split('\n').map(line => clean(line, max)).filter(Boolean);
export const section = (title: string, content: string[], none = '(nothing)') => `## ${title}\n${content.length ? content.join('\n') : none}`;
export const age = (now: number, at: string) => {
  const ms = Math.max(0, now - Date.parse(at));
  return ms >= 2 * DAY ? `${Math.floor(ms / DAY)}d` : ms >= HOUR ? `${Math.floor(ms / HOUR)}h` : `${Math.floor(ms / 60_000)}min`;
};

/**
 * Text about these checks themselves. An agent writes down what it did with a
 * finding; read again, that would come back as a new finding, and so on.
 */
const KINDS = 'agent|context|memory|memory-files|corrections|questions|mission|waiting|fleet|health|scout';
const ABOUT_CHECKS = new RegExp(`\\bn-[0-9a-f]{8}\\b|\\[fleet-notes\\]|\\bfleet[- ]notes?\\b|\\bbackground checks?\\b|\\b(?:${KINDS}) ants?\\b|\\bants? (?:report|config|round|input|finding|note)s?\\b|\\bants?['’]s? (?:input|finding|report)`, 'i');
export const aboutChecks = (text: string) => ABOUT_CHECKS.test(text);

// ── The Owner's conversation with one agent ────────────────────────────────

export interface ChatRow { seq: number; owner: boolean; text: string; at: number; /** It shows a status card, which has a state of its own. */ card: boolean }
function withChat<T>(agent: string, read: (db: DatabaseSync, scope: string) => T): T | undefined {
  const path = join(stateRoot(), 'assistant-chat', 'chat.db');
  const state = resolveAgentChat(agent);
  if (state.mode !== 'personal' || !existsSync(path)) return undefined;
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db: DatabaseSync = new sqlite.DatabaseSync(path, { readOnly: true });
  try { return read(db, state.binding.scope); } finally { db.close(); }
}
/** Oldest first. Undefined when this agent has no conversation of its own. */
const chat = (agent: string, since: number) => withChat(agent, (db, scope): ChatRow[] =>
  db.prepare('SELECT seq,side,text,at,statusId FROM entries WHERE scope=? AND at>? ORDER BY seq DESC LIMIT 1500').all(scope, since)
    .map(row => ({ seq: Number(row.seq), owner: row.side !== 'assistant', text: String(row.text), at: Number(row.at), card: !!row.statusId })).reverse());
export const chatRows = (agent: string, since: number): ChatRow[] => chat(agent, since) ?? [];
/** Undefined when the conversation cannot be read. */
export const ownerWroteSince = (agent: string, seq: number): boolean | undefined => withChat(agent, (db, scope) =>
  db.prepare("SELECT 1 FROM entries WHERE scope=? AND seq>? AND side<>'assistant' LIMIT 1").get(scope, seq) !== undefined);

export const chatScope = (agent: string) => { const state = resolveAgentChat(agent); return state.mode === 'personal' ? state.binding.scope : undefined; };
/** Published by this very agent: an earlier one of the same name had another identity and another conversation. */
export function ownStatus(status: StatusRecord, role: string, binding = resolveAgentChat(role).binding): boolean {
  if (status.author.role !== role) return false;
  if (binding && canonicalAddress(binding.cid) !== canonicalAddress(status.author.identity_cid)) return false;
  return !status.personal || (!!binding && status.personal.scope === binding.scope);
}

// ── What an agent wrote down ───────────────────────────────────────────────

/** Open reminders, so that nobody says an agent will forget what it is going to be reminded of. */
export function reminders(recipient: string, now: number): string[] {
  try {
    const store = JSON.parse(readFileSync(join(agentDir(recipient), SELF_REMINDERS_FILE), 'utf8')) as {
      reminders?: Record<string, { state?: string; title?: string; note?: string; dueAt?: string }> };
    return Object.values(store.reminders ?? {}).filter(item => item.state === 'active').slice(0, 60)
      .map(item => `- ${clean(String(item.title ?? ''), 200)} (next ${String(item.dueAt ?? 'unknown')}${Date.parse(item.dueAt ?? '') < now - HOUR ? ', OVERDUE' : ''})${item.note ? `: ${clean(item.note, 240)}` : ''}`);
  } catch { return []; }
}

/**
 * Entries of a work log since a moment, newest kept first when they do not all
 * fit. `from`: the log is complete from here on. Undefined when it was cut and
 * has no dates to tell where.
 */
export function workLog(dir: string, since: number, max: number, refs?: Set<string>): { lines: string[]; from: number | undefined } {
  const file = tailOf(join(dir, 'WORKLOG.md'), 256 * 1024);
  const entries: Array<{ at?: number; text: string }> = [];
  let at: number | undefined;
  for (const raw of withoutKeys(file.text).split('\n')) {
    const date = /\b(20\d\d-\d\d-\d\d)(?:[T ](\d\d:\d\d))?/.exec(raw.slice(0, 60));
    const parsed = date ? Date.parse(`${date[1]}T${date[2] ?? '00:00'}Z`) : NaN;
    if (Number.isFinite(parsed)) at = parsed;
    const text = clean(raw, 900);
    if (text && !aboutChecks(raw)) entries.push({ text, ...(at !== undefined ? { at } : {}) });
  }
  // A day without a time covers all of that day.
  const wanted = entries.filter(entry => entry.at === undefined || entry.at >= since - DAY), shown: typeof entries = [];
  // Fleet moves the older part of a long log into an archive and leaves the end here.
  let rotated = false;
  try { rotated = JSON.parse(readFileSync(join(dir, '.worklog-rotation.json'), 'utf8')).tailOmittedPrefixBytes > 0; } catch { /* never rotated */ }
  let size = 0, cut = (file.cut || rotated) && (entries.find(entry => entry.at !== undefined)?.at ?? Infinity) > since;
  for (const entry of wanted.reverse()) {
    if ((size += entry.text.length) > max) { cut = true; break; }
    shown.push(entry);
  }
  const oldest = shown.filter(entry => entry.at !== undefined).at(-1)?.at;
  return {
    from: cut ? oldest : since,
    lines: [...(cut ? [`(older entries left out; complete from ${oldest === undefined ? 'an unknown time' : new Date(oldest).toISOString().slice(0, 16)})`] : []),
      ...shown.reverse().map(entry => { const ref = `w${hash(entry.text).slice(0, 7)}`; refs?.add(ref); return `[${ref}] ${entry.text}`; })],
  };
}

// ── memory ─────────────────────────────────────────────────────────────────

/** Missions that ended in the period with what they delivered: most promises are kept in one of them. */
function finished(since: number): { lines: string[]; from: number } {
  const out: string[] = [];
  let size = 0;
  for (const item of missions().filter(entry => entry.endedAt && Date.parse(entry.endedAt) >= since).sort((a, b) => b.endedAt!.localeCompare(a.endedAt!))) {
    let task: ReturnType<typeof getTask>;
    // What it delivered is unknown, so nothing from before its end can be judged.
    try { task = getTask(item.id); } catch { return { lines: out, from: Date.parse(item.endedAt!) + 1 }; }
    const progress = task.progress ?? [], shown = progress.filter((entry, index) => entry.result || index >= progress.length - 3);
    const links = [...new Set(JSON.stringify([shown.filter(entry => entry.result).map(entry => entry.text), task.review?.markdown, task.brief]).match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g) ?? [])].slice(0, 8);
    const text = [
      `- ${item.label} [${item.state} ${item.endedAt!.slice(0, 16)}Z] ${clean(item.title, 200)}`,
      ...(task.outcome?.summary ? [`  outcome: ${clean(task.outcome.summary, 400)}`] : []),
      ...shown.slice(-8).map(entry => `  ${entry.at.slice(0, 16)}Z ${entry.result ? 'result: ' : ''}${clean(entry.text, 400)}`),
      ...(task.review ? [`  review card: ${clean(task.review.markdown, 1_400)}`] : []),
      ...(links.length ? [`  links: ${links.join(' ')}`] : []),
    ].join('\n');
    if ((size += text.length) > MISSION_CHARS) return { lines: out, from: Date.parse(item.endedAt!) + 1 };
    out.push(text);
  }
  return { lines: out, from: since };
}

/**
 * A promise counts as forgotten only if nothing shown settles it, so each part
 * must cover the same time. What does not fit is cut at the old end, and the
 * conversation is then shown only from where all parts are complete.
 */
function memory(ant: AntDefinition, deps: CollectDeps): Collected {
  const { now } = deps, since = now - MEMORY_DAYS * DAY, refs = new Set<string>();
  const { binding } = resolveAgentChat(ant.recipient);
  let updates: string[] = [], updatesFrom: number | undefined = since;
  try {
    // Cards of another agent's own conversation with the Owner stay out.
    const all = listAllStatuses().filter(status => status.kind === 'update' && Date.parse(status.created_at) >= since && (!status.personal || ownStatus(status, ant.recipient, binding)));
    updates = all.slice(-UPDATES).map(status => `- ${status.created_at.slice(0, 16)}Z ${status.author.role}: ${clean(`${status.title}. ${status.body}`, 400)}`);
    if (all.length > UPDATES) updatesFrom = Date.parse(all.at(-UPDATES - 1)!.created_at) + 1;
  } catch { updatesFrom = undefined; }
  const incomplete = updatesFrom === undefined;
  const rows = chat(ant.recipient, since), log = workLog(agentDir(ant.recipient), since, LOG_CHARS, refs), done = finished(since);
  const shown: Array<{ at: number; line: string; ref: string }> = [];
  let size = 0, start = Math.max(log.from ?? since, done.from, updatesFrom ?? since);
  for (const row of [...rows ?? []].reverse()) {
    const line = `[m${row.seq}] ${new Date(row.at).toISOString().slice(0, 16)}Z ${row.owner ? 'OWNER' : 'AGENT'}: ${ends(row.text, row.owner ? 700 : 420)}`;
    if ((size += line.length) > CHAT_CHARS) { start = Math.max(start, row.at + 1); break; }
    shown.push({ at: row.at, line, ref: `m${row.seq}` });
  }
  const conversation = shown.filter(row => row.at >= start).reverse();
  for (const row of conversation) refs.add(row.ref);
  const due = reminders(ant.recipient, now), open = openMissions(now);
  return {
    refs, ...(log.from === undefined || incomplete ? { incomplete: true as const } : {}),
    digest: hash([rows?.at(-1)?.seq, missions().filter(isOpen).map(item => [item.id, item.state, !!item.blocked, [3 * HOUR, DAY, 3 * DAY, 7 * DAY].filter(limit => now - Date.parse(item.lastChange) > limit).length]), due.length,
      // What may settle a promise counts as much as the promise.
      log.lines, done.lines, updates]),
    text: [
      `All parts below are complete from ${new Date(start).toISOString().slice(0, 16)}Z on.${log.from === undefined ? ' The work log is not: part of it is missing.' : ''}${incomplete ? ' The updates of agents could not be read.' : ''}`,
      section('Conversation with the Owner, oldest first', conversation.map(row => row.line), '(not available)'),
      section('Missions that ended, with what they delivered', done.lines),
      section('Missions that are open', open),
      section('Updates that agents published', updates),
      section('Reminders the agent already has', due),
      section('The agent\'s work log', log.lines),
    ].join('\n\n'),
  };
}

const LOG_PROBLEM = /\b(?:error|failed|failure|fatal|panic|refused|denied|timed out|unavailable|held down|crash(?:ed)?)\b/i;
/** Recurring problem lines of the agents' supervisor logs, with numbers and ids folded together. */
function logProblems(): Array<{ line: string; count: number; kind: string }> {
  let names: string[] = [];
  try { names = readdirSync(agentsRoot()); } catch { /* no agents yet */ }
  const seen = new Map<string, { line: string; count: number }>();
  for (const name of names) for (const line of tailOf(join(agentsRoot(), name, 'supervisor.log'), 128 * 1024).text.split('\n')) {
    if (!LOG_PROBLEM.test(line)) continue;
    const kind = `${name}: ${line.replace(/[0-9a-f]{8,}/gi, '#').replace(/\d+/g, '#')}`.slice(0, 200);
    const entry = seen.get(kind);
    if (entry) { entry.count++; entry.line = line; } else seen.set(kind, { line, count: 1 });
  }
  return [...seen].map(([kind, value]) => ({ kind, ...value })).sort((a, b) => b.count - a.count).slice(0, 25);
}

async function health(ant: AntDefinition, deps: CollectDeps): Promise<Collected> {
  const { run } = deps;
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
  // With these switched on, the same things would be reported twice.
  const withMissions = !deps.enabled.has('mission'), withLogs = !deps.enabled.has('fleet');
  const work = withMissions ? openMissions(deps.now) : [], problems = withLogs ? logProblems() : [];
  // Long silence is itself a change worth a look, so its stage is part of the digest.
  const stages = withMissions ? missions().filter(item => item.state === 'backlog' || isOpen(item)).map(item =>
    [item.id, item.state, !!item.blocked, [3 * HOUR, DAY, 3 * DAY, 7 * DAY].filter(limit => deps.now - Date.parse(item.lastChange) > limit).length]) : [];
  return {
    digest: hash([
      disks.map(disk => [disk.path, disk.used >= 80 ? Math.floor(disk.used / 5) : 0]), memoryFree < 8, load > 2,
      units.map(unit => unit.split(/\s+/).slice(0, 2)).sort(), ciState, stages, problems.map(item => item.kind).sort(),
    ]),
    text: [
      section('Host', [
        ...disks.map(disk => `- disk ${disk.path}: ${disk.used}% used, ${disk.freeGb} GB free`),
        `- memory: ${memoryFree}% free; load per CPU over 5 minutes: ${load.toFixed(2)}`,
      ]),
      section('Failed services', units.map(unit => `- ${unit}`)),
      section('Latest CI runs', ci, ant.repositories.length ? '(nothing)' : '(no repositories configured)'),
      ...(withMissions ? [section('Open missions', work)] : []),
      ...(withLogs ? [section('Repeated problem lines in agents\' supervisor logs', problems.map(item => `- ${item.count}x ${item.kind.split(':')[0]}: ${clean(item.line, 300)}`))] : []),
    ].join('\n\n'),
  };
}

export async function collect(ant: AntDefinition, input: CollectInput): Promise<Collected> {
  const limit = AbortSignal.timeout(input.timeoutMs ?? 30_000), signal = input.signal ? AbortSignal.any([input.signal, limit]) : limit;
  const config = input.config ?? parseAntsConfig('ants: {}');
  const deps: CollectDeps = {
    ...input, config, enabled: new Set(config.ants.filter(item => item.enabled).map(item => item.kind)),
    run: (command, args) => (input.exec ?? execute)(command, args, { signal, ...(input.env ? { env: input.env } : {}) }),
  };
  const inside = INSIDE[ant.kind];
  if (inside) return inside(ant, deps);
  switch (ant.kind) {
    case 'memory': return memory(ant, deps);
    case 'health': return health(ant, deps);
    case 'scout': return ant.interests
      ? { text: section('What the Owner is interested in', [ant.interests]) }
      : { text: '', missing: 'interests are not set' };
    default: return { text: '' };
  }
}
