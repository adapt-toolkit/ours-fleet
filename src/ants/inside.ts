import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentChat } from '../assistant-chat/agent-scope.js';
import { agentDir, agentsRoot } from '../paths.js';
import { findStatus, listAllStatuses, statusAwaitsOwner, type StatusRecord } from '../statuses/status-store.js';
import { reviewAsked } from '../statuses/mission-questions.js';
import { readPin } from '../subscriptions/store.js';
import { getTask } from '../rooms-tasks/task-state.js';
import { age, chatRows, chatScope, clean, ends, hash, lines, ownerWroteSince, ownStatus, reminders, section, slug, workLog, type CollectDeps, type Collected, type ChatRow } from './collect.js';
import type { AntDefinition } from './config.js';
import { agents, isOpen, missionMembers, missions, type Mission } from './instances.js';
import { compactions, growth, readSession, tailOf, type Session, type ToolCall, type Turn } from './ledger.js';
import { Problems, clientLogs, containers, newLines, serviceFiles, serviceJournal } from './logs.js';
import { redact } from './redact.js';
import { muted, readState } from './state.js';

/** The checks that look at Fleet's own agents and missions. None of them gets a tool: what is collected here is all they see. */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const QUIET: Collected = { text: '', quiet: true };

// ── Sessions ───────────────────────────────────────────────────────────────

const SOURCE: Record<string, string> = {
  owner_admin_console: 'OWNER', owner_channel: 'OWNER', fleet_monitor: 'MAIL', scheduled_loop: 'REMINDER', startup: 'START', local_console: 'CONSOLE',
};
const ownNotes = (now: number) => new Set((readState().turns ?? []).filter(item => now - Date.parse(item.at) < 3 * DAY).map(item => item.prompt));

const failures = (turn: Turn) => turn.tools.filter(tool => tool.status === 'failed' && !tool.output.startsWith('The turn was cancelled'));
/** Turns of the agent's own work: not the greeting at a start, and not the ones in which Fleet handed over notes. */
const working = (session: Session, now: number): Turn[] => {
  const notes = ownNotes(now);
  return session.turns.filter(turn => !notes.has(turn.id) && !(turn.sources.every(source => source === 'startup') && !turn.tools.length));
};
/** Of a reminder's turn Fleet records nothing but the number of its tools, unless something failed. */
const readable = (turn: Turn) => !!turn.text.trim() || !!turn.prompts.length || !!turn.errors.length || !!failures(turn).length
  || turn.tools.some(tool => tool.said) || (!!turn.endedAt && turn.outcome !== 'completed') || (!turn.endedAt && !!turn.tools.length);

function renderTurn(turn: Turn, ref: string, rerun: ReadonlySet<ToolCall>): string {
  const failed = failures(turn), said = turn.tools.filter(tool => tool.said), long = turn.tools.length > 60 ? 2 : 1;
  const checks = turn.tools.filter(tool => tool.status === 'completed' && !tool.said && CHECK.test(tool.input));
  const shown = new Set([...failed.slice(-3 * long), ...checks.slice(-3 * long), ...said.slice(-4 * long)]);
  return [
    `[${ref}] ${turn.at.slice(0, 16)}Z from ${turn.sources.map(source => SOURCE[source] ?? 'unknown').join('+')}${turn.prompts.length ? `: ${clean(turn.prompts.join(' | '), 600)}` : ''}`,
    ...(turn.tools.length ? [`  used ${turn.tools.length} tools${failed.length ? `, ${failed.length} failed` : ''}`] : []),
    // In the order in which they happened: a check that failed after it passed is not settled.
    ...turn.tools.filter(tool => shown.has(tool)).map(tool => tool.status === 'failed' ? `  FAILED ${clean(tool.input || tool.name, 220)} -> ${clean(tool.output, 260) || '(no output recorded)'}${rerun.has(tool) ? ' (LATER the same command ended without an error)' : ''}`
      : tool.said ? `  SENT ${clean(tool.said, 600)}`
        : `  RAN ${clean(tool.input, 160)} -> ${clean(tool.output, 300) || '(no output recorded)'}`),
    ...turn.errors.slice(-2).map(error => `  ERROR ${clean(error, 300)}`),
    ...(turn.text.trim() ? [`  SAID ${clean(redact(turn.text).slice(-900 * long), 900 * long)}`] : []),
    ...(!turn.endedAt ? ['  still running'] : turn.outcome !== 'completed' ? [`  ended: ${turn.outcome}`] : []),
  ].join('\n');
}
/** Commands whose result is a verdict. Without the runs that succeeded, a report of success would look made up. */
const CHECK = /\b(?:tests?|vitest|jest|pytest|checks?|build|lint|tsc|typecheck|verify|ci)\b/i;
/** Failed calls after which the very same command succeeded. Decided here, because a model does not reliably keep the order. */
function reruns(turns: readonly Turn[]): Set<ToolCall> {
  const succeeded = new Set<string>(), found = new Set<ToolCall>();
  for (const tool of turns.flatMap(turn => turn.tools).reverse()) {
    if (tool.command && tool.status === 'completed') succeeded.add(tool.command);
    else if (tool.command && tool.status === 'failed' && succeeded.has(tool.command)) found.add(tool);
  }
  return found;
}
/** The newest turns that fit, oldest first. */
function renderTurns(turns: readonly Turn[], max: number, prefix: string, refs: Set<string>): string[] {
  const shown: string[] = [];
  const rerun = reruns(turns);
  let size = 0;
  for (const turn of turns.filter(readable).reverse()) {
    const ref = `${prefix}${turn.id.slice(0, 8)}`, text = renderTurn(turn, ref, rerun);
    if ((size += text.length) > max && shown.length) { shown.push('(earlier turns left out)'); break; }
    refs.add(ref);
    shown.push(text);
  }
  const silent = turns.filter(turn => !readable(turn)).length;
  return [...(silent ? [`(${silent} turns from reminders are not shown, Fleet keeps no content of them)`] : []), ...shown.reverse()];
}
/** The same call again and again, or the same failure: counted here, because models miscount. */
function repeats(turns: readonly Turn[]): string[] {
  const calls = new Map<string, number>(), fails = new Map<string, number>();
  for (const turn of turns) for (const tool of turn.tools) {
    if (tool.input && !tool.said) { const key = clean(`${tool.name === tool.input ? '' : `${tool.name} `}${tool.input}`, 200); calls.set(key, (calls.get(key) ?? 0) + 1); }
    if (tool.status === 'failed' && tool.output) { const key = clean(tool.output.replace(/\d+/g, '#'), 160); fails.set(key, (fails.get(key) ?? 0) + 1); }
  }
  const top = (map: Map<string, number>, least: number, what: string) => [...map].filter(([, count]) => count >= least)
    .sort((a, b) => b[1] - a[1]).slice(0, 5).map(([key, count]) => `- ${what} ${count} times: ${key}`);
  return [...top(calls, 5, 'same call'), ...top(fails, 3, 'same failure')];
}
/** Changes with each finished turn, and slowly while a long one runs. */
const progress = (turns: readonly Turn[]) => {
  const last = turns.at(-1);
  return last && [last.id, last.endedAt ?? Math.floor(last.tools.length / 25)];
};
/** From shortly before the last look, so that each round reads what is new and a little of what led to it. */
const windowStart = (deps: CollectDeps) => {
  const last = Date.parse(deps.lastModelAt ?? '');
  return Math.max(deps.now - DAY, Math.min(deps.now - 2 * HOUR, (Number.isFinite(last) ? last : 0) - 30 * MIN));
};

function agent(ant: AntDefinition, deps: CollectDeps): Collected {
  const name = ant.subject!, self = ant.recipient === name, since = windowStart(deps);
  const session = readSession(agentDir(name), since);
  const all = working(session, deps.now), turns = self ? all : all.filter(turn => !turn.personal);
  const refs = new Set<string>(), log = workLog(agentDir(name), since - 12 * HOUR, 10_000, refs), seen = turns.filter(readable);
  if (!seen.length) return QUIET;
  return {
    digest: hash([progress(seen)]), refs,
    text: [
      section(`Recent session of ${name}, since ${new Date(since).toISOString().slice(0, 16)}Z`, renderTurns(turns, 36_000, 't', refs)),
      section('Repeated calls and failures (counted by a script)', repeats(turns)),
      section('Its work log for that time', log.lines),
      ...(self ? [section('Reminders it already has', reminders(name, deps.now))] : []),
      ...(self ? [section('Missions that are open', openMissions(deps.now))] : []),
    ].join('\n\n'),
  };
}

// ── Context ────────────────────────────────────────────────────────────────

const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`, k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
const sizeOf = (path: string) => { try { return statSync(path).size; } catch { return 0; } };
/** Where Claude keeps an agent's own notes, for the folder it was started in. */
function memoryFolder(name: string): string | undefined {
  const pin = readPin(agentDir(name), 'claude');
  if (!pin) return undefined;
  let cwd = agentDir(name);
  try { cwd = readFileSync(join(agentDir(name), '.cwd'), 'utf8').trim() || cwd; } catch { /* its own folder */ }
  const folder = join(pin.home ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
  return existsSync(folder) ? folder : undefined;
}
const startupFiles = (name: string) => [
  ...['briefing.md', 'CLAUDE.md', 'AGENTS.md'].map(file => ({ file, size: sizeOf(join(agentDir(name), file)) })),
  { file: 'memory/MEMORY.md', size: sizeOf(join(memoryFolder(name) ?? '/nonexistent', 'MEMORY.md')) },
].filter(item => item.size);
function contextLine(session: Session): string {
  const last = session.context.at(-1);
  if (!last) return 'context size: not reported by this harness';
  return `context ${k(last.used)} of ${k(last.size)} tokens (${Math.round(100 * last.used / last.size)}%), peak ${k(Math.max(...session.context.map(point => point.used)))}, `
    + `${compactions(session.context).length} compactions, ${grew(session)}, from ${session.contextSource}`;
}
const GROWTH_WINDOW = 3 * HOUR;
function grew(session: Session): string {
  const value = growth(session.context, GROWTH_WINDOW)!;
  return `grew by ${k(Math.max(0, value.tokens))} in the last ${Math.max(1, Math.round(value.ms / MIN))} minutes of use without a break`;
}
/** Only numbers, so they are right and it costs nothing. */
function context(ant: AntDefinition, deps: CollectDeps): Collected {
  const name = ant.subject!, session = readSession(agentDir(name), deps.now - DAY), last = session.context.at(-1);
  const findings: unknown[] = [], times = compactions(session.context);
  const heavy = new Map<string, { bytes: number; count: number }>();
  // What the calls were may be private, their kind is not.
  for (const tool of session.turns.flatMap(turn => turn.tools)) {
    const kind = tool.name.startsWith('mcp') ? tool.name.replace(/^.*(?:__|\.)/, '') : 'commands and files', entry = heavy.get(kind) ?? { bytes: 0, count: 0 };
    entry.bytes += tool.bytes; entry.count++;
    heavy.set(kind, entry);
  }
  const largest = [...heavy].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 3).filter(([, item]) => item.bytes > 50_000)
    .map(([kind, item]) => `${kind}: ${kb(item.bytes)} in ${item.count} calls`).join('; ');
  const evidence = `${contextLine(session)}${session.from ? `; read from ${session.from}` : ', last 24 hours'}`;
  const sources = largest ? ` Largest tool output in that time: ${largest}.` : '';
  if (last && (last.used >= 0.7 * last.size || last.used >= 400_000)) findings.push({
    key: 'context-large', severity: last.used >= 0.9 * last.size ? 'high' : 'medium', title: `The session context of ${name} is large: ${k(last.used)} of ${k(last.size)} tokens`,
    detail: `Each call to the model reads all of it again.${sources}`, evidence, why: 'It uses up the subscription and makes old details crowd out new ones.',
    suggestion: 'Write down what must be kept, then compact or start a fresh session at a quiet moment. Move large reads into a helper agent or a file.',
  });
  const more = growth(session.context, GROWTH_WINDOW);
  if (last && more && !findings.length && (more.tokens >= 0.3 * last.size || more.tokens >= 200_000)) findings.push({
    key: 'context-growth', severity: 'medium', title: `The session context of ${name} grew by ${k(more.tokens)} tokens in ${Math.max(1, Math.round(more.ms / MIN))} minutes`,
    detail: `It is now ${k(last.used)} of ${k(last.size)} tokens.${sources}`, evidence, why: 'At this pace it is soon full, and every call reads all of it.',
    suggestion: 'Look at what brought so much in. Read parts of files, limit command output, or give long reading to a helper agent.',
  });
  if (times.length >= 4) findings.push({
    key: 'context-compactions', severity: 'medium', title: `The session of ${name} was compacted about ${times.length} times in a day`,
    detail: `At ${times.map(point => `${point.at.slice(11, 16)}Z`).join(', ')}.${sources}`, evidence, why: 'Each time details get lost, and the same files are read again.',
    suggestion: 'Keep large outputs out of the session: read parts of files, limit command output, give long reading to a helper agent.',
  });
  const files = startupFiles(name), total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > 80 * 1024) findings.push({
    key: 'context-startup-files', severity: 'medium', title: `Files that ${name} loads at every start take ${kb(total)}`,
    detail: files.map(file => `${file.file}: ${kb(file.size)}`).join(', '), evidence: agentDir(name), why: 'They are in the context of every session.',
    suggestion: 'Shorten what is no longer needed, and move details into files that are read only when they are.',
  });
  return { text: '', findings };
}

// ── Notes an agent keeps ───────────────────────────────────────────────────

function memoryFiles(ant: AntDefinition, deps: CollectDeps): Collected {
  const name = ant.subject!, folder = memoryFolder(name);
  const list = (dir: string, skip: RegExp) => {
    try { return readdirSync(dir).filter(file => file.endsWith('.md') && !skip.test(file)).map(file => { const stat = statSync(join(dir, file)); return { file, path: join(dir, file), at: stat.mtimeMs, size: stat.size }; }); }
    catch { return []; }
  };
  const files = [...folder ? list(folder, /^$/) : [], ...list(agentDir(name), /^(?:briefing|WORKLOG.*)\.md$/i)].sort((a, b) => b.at - a.at);
  if (!files.length) return QUIET;
  const refs = new Set<string>(), parts: string[] = [];
  let left = 45_000;
  for (const file of files) {
    if (left < 500) { parts.push(`(${files.length - parts.length} older files left out)`); break; }
    const text = lines(tailOf(file.path, 12_000).text, 600).join('\n').slice(0, left);
    left -= text.length;
    parts.push(`### ${file.file}, ${kb(file.size)}, changed ${new Date(file.at).toISOString().slice(0, 10)}${file.size > 12_000 ? ' (only its end is shown)' : ''}\n${text}`);
  }
  return {
    digest: hash(files.map(file => [file.path, file.at, file.size])), timeless: true, refs,
    text: [section(`Notes ${name} keeps, newest first`, parts), section('End of its work log', workLog(agentDir(name), deps.now - 7 * DAY, 12_000, refs).lines)].join('\n\n'),
  };
}

// ── The Owner's side of the conversation ───────────────────────────────────

const chatLine = (row: ChatRow, max = 900) => `[m${row.seq}] ${new Date(row.at).toISOString().slice(0, 16)}Z ${row.owner ? 'OWNER' : 'AGENT'}: ${ends(row.text, max)}`;

function corrections(ant: AntDefinition, deps: CollectDeps): Collected {
  // Somebody else's conversation with the Owner goes to nobody else, whatever the recipient.
  const rows = ant.recipient === ant.subject ? chatRows(ant.subject, deps.now - 7 * DAY) : [];
  const owner = rows.filter(row => row.owner);
  if (owner.length < 3) return QUIET;
  const refs = new Set<string>(), shown: string[] = [];
  let size = 0;
  for (const row of [...rows].reverse()) {
    const line = chatLine(row, row.owner ? 900 : 260);
    if ((size += line.length) > 36_000) break;
    refs.add(`m${row.seq}`); shown.push(line);
  }
  return { digest: hash(owner.at(-1)!.seq), timeless: true, refs, text: section('Conversation with the Owner, last 7 days', shown.reverse()) };
}

const questionKey = (id: string) => `waiting:${id}`;
/** When each thing was last raised for this agent, and whether it is too early to do so again. */
function earlier(recipient: string, deps: CollectDeps) {
  const state = readState(), waits = new Set(state.pending.filter(item => item.finding.recipient === recipient).map(item => item.finding.key));
  const known = new Map(state.known.filter(item => item.recipient === recipient).map(item => [item.key, item]));
  return {
    at: (key: string) => known.get(slug(key))?.at,
    quiet: (key: string) => { const item = known.get(slug(key)); return waits.has(slug(key)) || (!!item && muted(item, deps.config, deps.now)); },
  };
}
const waitingFor = (deps: CollectDeps) => deps.config.ownerQuestions;
/** An open question or request, in words that give away nothing of a permission request's command. */
function openStatus(status: StatusRecord, deps: CollectDeps, own: boolean): unknown {
  const permission = status.kind === 'permission', secret = status.kind === 'secret', who = own ? 'You' : status.author.role;
  return {
    key: questionKey(hash(status.status_id)), check: `status:${status.status_id}`, waits: true, severity: 'high',
    title: permission ? `${own ? 'Your' : `${who}'s`} permission request has waited ${age(deps.now, status.created_at)} for the Owner`
      : `The Owner has not answered for ${age(deps.now, status.created_at)}: ${clean(status.title, 120)}`,
    detail: permission ? `${who} asked for permission at ${status.created_at} and cannot go on with that step until the Owner decides.`
      : `${who} asked at ${status.created_at}. The card is still open and has no answer.`,
    evidence: permission ? 'the open permission card' : `status ${status.status_id}`, why: 'The Owner probably missed it, and work that depends on it stands still.',
    suggestion: permission ? 'The open request stays the one place to decide it: do not answer it, and do not copy its choices. If it is still needed, publish one alert status that points to it, and close your earlier alert about it.'
      : secret ? `The open secret request ${status.status_id} stays the only way to hand it over: never ask for the value in a question or a message. If it is still needed, publish one alert status that points to it, and close your earlier alert about it. If not, have it closed.`
      : own ? `If you still need the answer, publish the question again as a question status with supersedes: ${status.status_id}, easy to answer at once and with your recommendation. That replaces the old card, so only one stays open. If not, close it.`
      : `Check with ${who} whether it still needs this. If so, have it publish the question again as a question status with supersedes: ${status.status_id}, so only one stays open. If it cannot, ask the Owner with a question status of your own and have the old one closed. If it is not needed, have it closed.`,
  };
}
// A question that was already asked again keeps the slower rhythm, though each time it is a new status.
const overdue = (status: StatusRecord, deps: CollectDeps) => { const { afterMs, everyMs } = waitingFor(deps);
  return statusAwaitsOwner(status) && deps.now - Date.parse(status.created_at) >= (status.supersedes ? Math.max(afterMs, everyMs) : afterMs); };
const statuses = () => { try { return listAllStatuses(); } catch { return []; } };

function questions(ant: AntDefinition, deps: CollectDeps): Collected {
  const name = ant.subject!, self = ant.recipient === name, { binding } = resolveAgentChat(name), before = earlier(ant.recipient, deps);
  const cards = statuses().filter(status => !status.task_id && overdue(status, deps) && (self || !status.personal) && ownStatus(status, name, binding));
  const findings = cards.map(status => openStatus(status, deps, self));
  // A question in plain chat has no state of its own. Whether a later message answers it is for the model to say.
  // One that stayed open for a week after its first note has been raised often enough.
  const rows = self ? chatRows(name, deps.now - waitingFor(deps).afterMs - 7 * DAY) : [], scope = binding?.scope;
  const asked = rows.filter(row => !row.owner && !row.card && /[?？]/.test(row.text) && deps.now - row.at >= waitingFor(deps).afterMs && !before.quiet(questionKey(`m${row.seq}`)));
  if (!asked.length) return { text: '', findings };
  const candidates = new Set(asked.map(row => `m${row.seq}`)), lastOwner = rows.filter(row => row.owner).at(-1)?.seq ?? 0;
  const from = rows.findIndex(row => row.seq === asked[0]!.seq), shown: string[] = [];
  let size = 0;
  for (const row of rows.slice(Math.max(0, from - 2)).reverse()) {
    const line = `${candidates.has(`m${row.seq}`) ? 'QUESTION? ' : ''}${chatLine(row)}`;
    if ((size += line.length) > 30_000) break;
    shown.push(line);
  }
  const visible = new Set(shown.flatMap(line => /^QUESTION\? \[(m\d+)\]/.exec(line)?.[1] ?? []));
  if (!visible.size) return { text: '', findings };
  return {
    // A question whose time has come again is news, even if nobody wrote anything since.
    findings, digest: hash([[...visible].map(ref => [ref, before.at(questionKey(ref))]), lastOwner]), timeless: true, refs: visible, refRequired: true,
    // Its identity, timing and last check come from the message it is about, never from the model.
    complete: finding => ({ ...finding, key: questionKey(String(finding.ref)), check: `chat:${name}:${scope}:${lastOwner}`, waits: true }),
    text: [section('Conversation with the Owner', shown.reverse()), section('Reminders the agent already has', reminders(name, deps.now))].join('\n\n'),
  };
}

// ── Missions ───────────────────────────────────────────────────────────────

const quiet = (now: number, at: string) => [3 * HOUR, DAY, 3 * DAY, 7 * DAY].filter(limit => now - Date.parse(at) > limit).length;
export function openMissions(now: number): string[] {
  return missions().filter(mission => mission.state === 'backlog' || isOpen(mission)).map(mission => `- ${mission.label} [${mission.state}${mission.blocked ? ', blocked' : ''}] ${clean(mission.title, 160)}`
    + ` (created ${age(now, mission.createdAt)} ago, last change ${age(now, mission.lastChange)} ago)`);
}

function mission(ant: AntDefinition, deps: CollectDeps): Collected {
  const task = getTask(ant.subject!), known = missions().find(item => item.id === ant.subject);
  if (!known) return QUIET;
  const members = missionMembers(known.id), since = windowStart(deps), refs = new Set<string>();
  const open = statuses().filter(status => status.task_id === known.id && statusAwaitsOwner(status));
  const states: unknown[] = [], share = Math.floor(40_000 / Math.max(1, members.length));
  const parts = members.map(member => {
    const session = readSession(member.dir, since), turns = working(session, deps.now).filter(turn => !turn.personal), last = session.lastAt;
    states.push([member.name, progress(turns.filter(readable)), last && quiet(deps.now, last)]);
    return [
      `### ${member.name}`,
      `- ${turns.at(-1) && !turns.at(-1)!.endedAt ? 'working now' : 'idle'}, last activity ${last ? `${age(deps.now, last)} ago` : 'unknown'}${member.desired === 'stopped' ? ', stopped' : ''}; ${contextLine(session)}`,
      ...repeats(turns), ...renderTurns(turns, share, 't', refs),
      'Work log:', ...workLog(member.dir, since, 3_000, refs).lines,
    ].join('\n');
  });
  const review = task.review;
  return {
    refs, digest: hash([known.state, known.blocked, known.review?.revision, open.map(status => status.status_id), states, quiet(deps.now, known.lastChange)]),
    text: [
      section(`Mission ${known.label}: ${clean(known.title, 200)}`, [
        `- state ${known.state}, created ${age(deps.now, known.createdAt)} ago, last change of the record ${age(deps.now, known.lastChange)} ago`,
        ...(known.blocked ? [`- marked blocked ${age(deps.now, known.blocked.at)} ago: ${clean(known.blocked.reason, 400)}`] : []),
        ...open.map(status => `- ${status.author.role} waits for the Owner since ${status.created_at} (${status.kind})`),
      ]),
      section('What was asked', lines(task.brief ?? '', 800).slice(0, 40)),
      section('Progress entries', (task.progress ?? []).slice(-6).map(entry => `- ${entry.at.slice(0, 16)}Z ${clean(entry.text, 400)}`)),
      section('Review package', review ? [`(revision ${known.review!.revision}, ${age(deps.now, review.updated_at)} ago)`, ...lines(review.markdown, 500).slice(0, 40)] : []),
      section(`Members, since ${new Date(since).toISOString().slice(0, 16)}Z`, parts),
      // The agent that gets this may already have planned to look after it.
      section(`Reminders ${ant.recipient} already has`, reminders(ant.recipient, deps.now)),
    ].join('\n\n'),
  };
}

/** Asked about exactly the package that is there now. */
const wasAsked = (item: Mission): boolean => { try { return reviewAsked(item.id, item.review?.revision ?? 0); } catch { return true; } };

/** Everything that stands still because a person has to do something, other than the agents' own questions. */
function waiting(deps: CollectDeps): Collected {
  const { afterMs } = waitingFor(deps), permanent = new Set(agents()), covered = deps.enabled.has('questions');
  const late = (at: string, limit: number) => deps.now - Date.parse(at) >= limit;
  const label = new Map(missions().map(item => [item.id, item]));
  const cards = statuses().filter(status => !status.personal && overdue(status, deps)
    && !(covered && permanent.has(status.author.role) && !status.task_id) && (!status.task_id || (label.get(status.task_id) && isOpen(label.get(status.task_id)!))));
  const about = (item: Mission) => `${item.label} "${clean(item.title, 120)}"`;
  return {
    text: '', findings: [
      ...cards.map(status => openStatus(status, deps, false)),
      ...missions().filter(isOpen).flatMap(item => [
        ...(item.blocked && late(item.blocked.at, afterMs) && !statuses().some(status => status.about?.task_id === item.id && status.about.what === 'block' && statusAwaitsOwner(status)) ? [{
          key: `blocked:${item.id}`, check: `blocked:${item.id}:${item.blocked.at}`, waits: true, severity: 'high', title: `Mission ${about(item)} has been blocked for ${age(deps.now, item.blocked.at)}`,
          detail: `Reason on record: ${clean(item.blocked.reason, 400)}`, evidence: `mission record, blocked at ${item.blocked.at}`, why: 'Nobody continues it until the blocker is gone.',
          suggestion: `Find out whether the blocker still holds. If only the Owner can remove it and no question status asks them, block it again with --waits-for owner and the question as the reason: Fleet then publishes it.`,
        }] : []),
        // The open question is the reminder. After an answer the team has the next step, until there is a new package.
        ...(item.state === 'review' && late(item.review?.at ?? item.lastChange, afterMs) && !wasAsked(item) ? [{
          key: `review:${item.id}`, check: `review:${item.id}`, waits: true, severity: 'medium', title: `Mission ${about(item)} has been in Review for ${age(deps.now, item.review?.at ?? item.lastChange)} and the Owner was not asked to accept it`,
          detail: 'No question status asks for this decision. A To review package alone asks nothing, and the Owner may never open it.', evidence: `mission record, review package of ${item.review?.at ?? item.lastChange}`, why: 'Finished work is not used until it is accepted.',
          suggestion: `Run \`ours-fleet task review ${item.id}\` again, or task.review with fleet_owner: Fleet then publishes the question in your name.`,
        }] : []),
      ]),
    ],
  };
}

// ── Fleet itself ───────────────────────────────────────────────────────────

/** All agents, and the members of open missions. */
const everybody = () => [...agents().map(name => ({ name, dir: join(agentsRoot(), name) })), ...missions().filter(isOpen).flatMap(item => missionMembers(item.id))];
async function fleet(deps: CollectDeps): Promise<Collected> {
  const marks: Record<string, number> = {}, logs = new Problems(), services = new Problems(), notes: string[] = [];
  const all = everybody();
  const json = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; } };
  for (const { name, dir } of all) {
    const lines = newLines(join(dir, 'supervisor.log'), name, deps, marks);
    if (lines) logs.add(name, lines); else notes.push(`- ${name}: its supervisor log cannot be read`);
    const ledger = json(join(dir, '.restart-ledger.json')), recovery = json(join(dir, '.daemon-recovery.json'));
    if (ledger && (ledger.circuit !== 'closed' || ledger.consecutiveImmediateFailures > 0))
      notes.push(`- ${name}: restarts are held back (circuit ${clean(String(ledger.circuit), 40)}, ${Number(ledger.consecutiveImmediateFailures) || 0} failed starts in a row): ${clean(String(ledger.lastReason ?? ''), 200)}`);
    if (recovery?.state && recovery.state !== 'recovered') notes.push(`- ${name}: connection to the ours service is ${clean(String(recovery.state), 40)} since ${clean(String(recovery.updatedAt), 40)}`);
  }
  for (const status of statuses()) if (status.answer?.delivery.state === 'not_delivered')
    notes.push(`- the Owner's answer to a question of ${status.author.role} was not delivered (status ${status.status_id})`);
  notes.push(...await serviceJournal(deps, marks, services), ...serviceFiles(deps, marks, services));
  if (!logs.size && !services.size && !notes.length) return { ...QUIET, marks, over: true };
  return {
    marks, digest: hash([logs.digest, services.digest, notes]),
    text: [
      section('State of agents', notes), section('New problem lines of the Fleet services and the Codex server', services.lines()),
      section('New problem lines in the agents\' supervisor logs', logs.lines()),
    ].join('\n\n'),
  };
}

// ── ours ───────────────────────────────────────────────────────────────────

async function ours(deps: CollectDeps): Promise<Collected> {
  const marks: Record<string, number> = {}, services = new Problems(), clients = new Problems();
  const { notes, versions } = await containers(deps, marks, services);
  notes.push(...clientLogs(everybody(), deps, marks, clients));
  if (!notes.length && !services.size && !clients.size) return { ...QUIET, marks, over: true };
  return {
    marks, digest: hash([notes, services.digest, clients.digest]),
    text: [
      section(`State of the ours services${versions.length ? `, installed version ${versions.map(item => clean(item, 40)).join(' and ')}` : ''}`, notes, Object.keys(marks).some(mark => mark.startsWith('engine:')) ? '(all run)' : '(no containers of the ours services can be seen here)'),
      section('New problem lines in their logs', services.lines()),
      section('New errors of the ours tools in agents', clients.lines()),
    ].join('\n\n'),
  };
}

// ── The last look before a note is handed over ─────────────────────────────

/** False once the thing a note is about was answered, unblocked or accepted, or the Owner has written since. */
export function stillOpen(check: string, recipient?: string): boolean {
  const [kind, ...rest] = check.split(':'), id = rest.join(':');
  if (kind === 'status') { const status = findStatus(id);
    // A card of a private conversation is only for the agent that still has that conversation.
    return !!status && statusAwaitsOwner(status) && (!status.task_id || missions().some(item => item.id === status.task_id && isOpen(item))) && (!status.personal || (recipient !== undefined && ownStatus(status, recipient)));
  }
  if (kind === 'chat') return chatScope(rest[0]!) === rest[1] && ownerWroteSince(rest[0]!, Number(rest[2])) === false;
  const item = missions().find(entry => entry.id === rest[0]);
  if (kind === 'blocked') return !!item?.blocked && isOpen(item) && item.blocked.at === rest.slice(1).join(':');
  return kind === 'review' ? item?.state === 'review' && !wasAsked(item) : true;
}

export const INSIDE: Record<string, (ant: AntDefinition, deps: CollectDeps) => Collected | Promise<Collected>> = {
  agent, context, 'memory-files': memoryFiles, corrections, questions, mission, waiting: (_ant, deps) => waiting(deps), fleet: (_ant, deps) => fleet(deps), ours: (_ant, deps) => ours(deps),
};
