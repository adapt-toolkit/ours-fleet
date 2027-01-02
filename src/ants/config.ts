import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse } from 'yaml';
import { ROLE_NAME_RE } from '../config.js';
import { parseDuration } from '../duration.js';
import { stateRoot } from '../paths.js';

/**
 * Experimental "ants": small background rounds that look for things worth
 * raising and hand them to one agent as internal input. Everything is set in
 * one host file. Without that file, or without `enabled: true` in it, nothing
 * here runs. See docs/ants.md.
 */
export const antsRoot = () => join(stateRoot(), 'ants');
export const antsConfigPath = () => join(antsRoot(), 'config.yaml');

export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type Severity = typeof SEVERITIES[number];
export const severityRank = (value: Severity) => SEVERITIES.indexOf(value);

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** One of its kind, one for each permanent agent, or one for each open mission. */
export type AntScope = 'host' | 'agent' | 'mission';
/** `script`: the whole check is code; no model is asked and no subscription is used. */
const BUILTINS = {
  agent: { scope: 'agent', interval: '1h' },
  context: { scope: 'agent', interval: '3h', script: true },
  'memory-files': { scope: 'agent', interval: '12h' },
  corrections: { scope: 'agent', interval: '6h' },
  questions: { scope: 'agent', interval: '30m' },
  mission: { scope: 'mission', interval: '1h' },
  waiting: { scope: 'host', interval: '15m', script: true },
  fleet: { scope: 'host', interval: '30m' },
  ours: { scope: 'host', interval: '30m' },
  memory: { scope: 'host', interval: '3h' },
  health: { scope: 'host', interval: '30m' },
  scout: { scope: 'host', interval: '6h' },
} as const satisfies Record<string, { scope: AntScope; interval: string; script?: true }>;
export type BuiltinAnt = keyof typeof BUILTINS;
export const BUILTIN_ANTS = Object.keys(BUILTINS) as BuiltinAnt[];
/** Those of Fleet 3.2. */
const FIRST_ANTS: BuiltinAnt[] = ['memory', 'health', 'scout'];
export const isBuiltinAnt = (kind: string): kind is BuiltinAnt => Object.hasOwn(BUILTINS, kind);
export const antScope = (kind: string): AntScope => isBuiltinAnt(kind) ? BUILTINS[kind].scope : 'host';
export const scriptOnly = (kind: string): boolean => isBuiltinAnt(kind) && 'script' in BUILTINS[kind];
/** `recipient` of an ant that reports to the very agent it looks at. */
export const ITSELF = '';

export const DEFAULT_MODEL = 'claude-haiku-5-5';
const MIN_INTERVAL_MS = 5 * 60_000;

export interface AntDefinition {
  /** The built-in check it is, or `custom`. */
  kind: string;
  /** Its entry in the file, or `entry:subject` for the instance that looks at one agent or mission. */
  name: string;
  /** The agent name or task id this instance looks at. */
  subject?: string;
  enabled: boolean;
  intervalMs: number;
  /** ITSELF in a definition that has not been expanded into instances. */
  recipient: string;
  model: string;
  effort: string;
  /** What a custom ant looks for; extra guidance for a built-in one. */
  task?: string;
  /** scout: what the Owner cares about. */
  interests?: string;
  /** health: GitHub repositories (owner/name) whose CI is checked. */
  repositories: string[];
}

export interface AntLimits {
  roundsPerDay: number;
  findingsPerRound: number;
  findingsPerDay: number;
  roundTimeoutMs: number;
  /** An agent gets ordinary notes at most this often; what was found meanwhile comes together. */
  handoverIntervalMs: number;
  /** Percent of a subscription window at which rounds pause. */
  pauseAt: { fiveHour: number; weekly: number };
}

export interface AntsConfig {
  enabled: boolean;
  limits: AntLimits;
  minSeverity: Severity;
  repeatAfterMs: number;
  /** Something that waits for the Owner: how long until the first note, and between the later ones. */
  ownerQuestions: { afterMs: number; everyMs: number };
  ants: AntDefinition[];
}

export class AntsConfigError extends Error {}

const TOP = ['enabled', 'model', 'effort', 'recipient', 'min_severity', 'repeat_after', 'owner_questions', 'limits', 'built_in', 'ants'];
const LIMITS = ['rounds_per_day', 'findings_per_round', 'findings_per_day', 'round_timeout', 'handover_interval', 'pause_at'];
const ANT = ['enabled', 'interval', 'recipient', 'model', 'effort', 'task', 'interests', 'repositories'];

type Raw = Record<string, unknown>;
function map(value: unknown, where: string, allowed: readonly string[]): Raw {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new AntsConfigError(`${where} must be a map`);
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) throw new AntsConfigError(`${where}: unknown key(s) ${unknown.join(', ')}; allowed: ${allowed.join(', ')}`);
  return value as Raw;
}
function flag(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new AntsConfigError(`${where} must be true or false`);
  return value;
}
function text(value: unknown, where: string, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) throw new AntsConfigError(`${where} must be text of at most ${max} characters`);
  return value.trim() || undefined;
}
function whole(value: unknown, where: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
    throw new AntsConfigError(`${where} must be a whole number from ${min} to ${max}`);
  return value as number;
}
function duration(value: unknown, where: string, fallback: string, minMs: number, maxMs: number): number {
  const ms = (() => {
    try { return parseDuration(String(value ?? fallback), { name: where, minMs }); }
    catch (error) { throw new AntsConfigError((error as Error).message); }
  })();
  if (ms > maxMs) throw new AntsConfigError(`${where}: '${String(value)}' is too long`);
  return ms;
}
function model(value: unknown, where: string, fallback: string): string {
  const name = text(value, where, 120) ?? fallback;
  // It becomes one command argument, so it can never look like an option.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/.test(name)) throw new AntsConfigError(`${where}: invalid model '${name}'`);
  return name;
}
function effort(value: unknown, where: string, fallback: string): string {
  const name = text(value, where, 20) ?? fallback;
  if (!(EFFORTS as readonly string[]).includes(name)) throw new AntsConfigError(`${where} must be one of ${EFFORTS.join(', ')}`);
  return name;
}
function agent(value: unknown, where: string, fallback: string): string {
  const name = text(value, where, 160) ?? fallback;
  if (!ROLE_NAME_RE.test(name)) throw new AntsConfigError(`${where}: invalid agent name '${name}'`);
  return name;
}

export function parseAntsConfig(source: string): AntsConfig {
  let parsed: unknown;
  try { parsed = parse(source); }
  catch (error) { throw new AntsConfigError(`not valid YAML: ${(error as Error).message.split('\n')[0]}`); }
  const doc = map(parsed, 'config', TOP);
  const defaults = {
    model: model(doc.model, 'model', DEFAULT_MODEL),
    effort: effort(doc.effort, 'effort', 'low'),
    recipient: agent(doc.recipient, 'recipient', 'Assistant'),
  };
  const builtIn = text(doc.built_in, 'built_in', 20) ?? 'listed';
  if (!['all', 'listed'].includes(builtIn)) throw new AntsConfigError('built_in must be all or listed');
  // A file written for Fleet 3.2 goes on meaning what it meant there: same ants, same limits.
  const all = builtIn === 'all';
  const limits = map(doc.limits, 'limits', LIMITS);
  const pause = map(limits.pause_at, 'limits.pause_at', ['five_hour', 'weekly']);
  const minSeverity = text(doc.min_severity, 'min_severity', 20) ?? 'medium';
  if (!(SEVERITIES as readonly string[]).includes(minSeverity))
    throw new AntsConfigError(`min_severity must be one of ${SEVERITIES.join(', ')}`);
  const DAY = 86_400_000;
  const questions = map(doc.owner_questions, 'owner_questions', ['after', 'every']);
  const listed = doc.ants ?? undefined;
  if (listed !== undefined && (typeof listed !== 'object' || Array.isArray(listed))) throw new AntsConfigError('ants must be a map');
  const entries = { ...(all || listed === undefined ? Object.fromEntries((all ? BUILTIN_ANTS : FIRST_ANTS).map(name => [name, {}])) : {}), ...(listed as Raw | undefined) };
  const ants = Object.entries(entries).map(([name, value]): AntDefinition => {
    const where = `ants.${name}`;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) throw new AntsConfigError(`${where}: use lower-case letters, digits and dashes`);
    const raw = map(value, where, ANT);
    const task = text(raw.task, `${where}.task`, 8000);
    // In 3.2 the newer names were free for ants of one's own, which always had a task.
    const builtin = isBuiltinAnt(name) && (all || !task || FIRST_ANTS.includes(name)), kind = builtin ? name : 'custom';
    if (!builtin && !task) throw new AntsConfigError(`${where}: a custom entry needs 'task'`);
    if (scriptOnly(kind) && task) throw new AntsConfigError(`${where}: 'task' has no effect, no model is asked; give your own ant another name`);
    const repositories = raw.repositories ?? [];
    if (!Array.isArray(repositories) || repositories.length > 20
      || repositories.some(item => typeof item !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(item)))
      throw new AntsConfigError(`${where}.repositories must be a list of owner/name`);
    return {
      kind, name,
      enabled: flag(raw.enabled, `${where}.enabled`, true),
      intervalMs: duration(raw.interval, `${where}.interval`, !builtin ? '6h' : name === 'memory' && !all ? '1h' : BUILTINS[name].interval, MIN_INTERVAL_MS, 30 * DAY),
      recipient: antScope(kind) === 'agent' && !text(raw.recipient, `${where}.recipient`, 160)
        ? ITSELF : agent(raw.recipient, `${where}.recipient`, defaults.recipient),
      model: model(raw.model, `${where}.model`, defaults.model),
      effort: effort(raw.effort, `${where}.effort`, defaults.effort),
      ...(task ? { task } : {}),
      ...(text(raw.interests, `${where}.interests`, 8000) ? { interests: text(raw.interests, `${where}.interests`, 8000)! } : {}),
      repositories: repositories as string[],
    };
  });
  return {
    enabled: flag(doc.enabled, 'enabled', false),
    minSeverity: minSeverity as Severity,
    repeatAfterMs: duration(doc.repeat_after, 'repeat_after', '7d', 3_600_000, 365 * DAY),
    ownerQuestions: {
      afterMs: duration(questions.after, 'owner_questions.after', '3h', 300_000, 30 * DAY),
      everyMs: duration(questions.every, 'owner_questions.every', '1d', 3_600_000, 30 * DAY),
    },
    limits: {
      roundsPerDay: whole(limits.rounds_per_day, 'limits.rounds_per_day', all ? 150 : 80, 1, 1000),
      findingsPerRound: whole(limits.findings_per_round, 'limits.findings_per_round', 3, 1, 20),
      findingsPerDay: whole(limits.findings_per_day, 'limits.findings_per_day', all ? 20 : 10, 1, 200),
      roundTimeoutMs: duration(limits.round_timeout, 'limits.round_timeout', '10m', 30_000, 3_600_000),
      handoverIntervalMs: duration(limits.handover_interval, 'limits.handover_interval', all ? '1h' : '1m', 60_000, DAY),
      pauseAt: {
        fiveHour: whole(pause.five_hour, 'limits.pause_at.five_hour', 70, 1, 100),
        weekly: whole(pause.weekly, 'limits.pause_at.weekly', 85, 1, 100),
      },
    },
    ants,
  };
}

export type AntsConfigState =
  | { state: 'absent' }
  | { state: 'invalid'; error: string }
  | { state: 'ok'; config: AntsConfig };

export function readAntsConfig(path = antsConfigPath()): AntsConfigState {
  if (!isAbsolute(path) || !existsSync(path)) return { state: 'absent' };
  try { return { state: 'ok', config: parseAntsConfig(readFileSync(path, 'utf8')) }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    return { state: 'invalid', error: (error as Error).message };
  }
}

/** Re-parses only when the file changed: the scheduler asks on every tick. */
export class AntsConfigReader {
  private stamp?: string;
  private last: AntsConfigState = { state: 'absent' };
  read(): AntsConfigState {
    let stamp: string;
    try {
      const stat = statSync(antsConfigPath());
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch { this.stamp = undefined; return this.last = { state: 'absent' }; }
    if (stamp !== this.stamp) { this.last = readAntsConfig(); this.stamp = stamp; }
    return this.last;
  }
}

export const CONFIG_TEMPLATE = `# Experimental background checks ("ants"). Host-only file; changes apply within a minute, no restart.
# Turn everything off: enabled: false. Guide: docs/ants.md in the Fleet package.
enabled: false

model: ${DEFAULT_MODEL}
effort: low                 # low, medium, high, xhigh, max
recipient: Assistant        # gets what concerns missions and the host; an agent's own checks report to that agent

min_severity: medium        # findings below this are only journaled
repeat_after: 7d            # the same finding is not sent again sooner, unless it got worse
owner_questions:            # anything that waits for your answer or decision
  after: 3h                 # the agent is reminded to ask again after this long
  every: 1d                 # and then this often, until you answer

limits:
  rounds_per_day: 150       # rounds that ask the model, all ants together, rolling 24 hours
  findings_per_round: 3
  findings_per_day: 20      # sent to agents, rolling 24 hours; critical ones may use the same number again
  handover_interval: 1h     # an agent gets ordinary notes at most this often, several together
  round_timeout: 10m
  pause_at:                 # percent of the Claude subscription window
    five_hour: 70
    weekly: 85

built_in: all               # every built-in ant; entries below only adjust or switch off. listed = only the entries below
ants:
  # One for each agent, reporting to that agent
  agent: {interval: 1h}           # its recent work: promises, errors, loops, stuck work
  context: {interval: 3h}         # context size and growth, compactions, startup files (script only)
  memory-files: {interval: 12h}   # stale or contradictory notes
  corrections: {interval: 6h}     # what you had to repeat or correct
  questions: {interval: 30m}      # questions to you without an answer
  # One for each open mission
  mission: {interval: 1h}         # blockers, stalls, loops, failed checks reported as passed
  # One for the host
  waiting: {interval: 15m}        # mission members and reviews that wait for you (script only)
  fleet: {interval: 30m}          # errors of Fleet itself
  memory: {interval: 3h}          # forgotten promises and dropped topics
  health:                         # services, disk, CI
    interval: 30m
    repositories: []              # e.g. [adapt-toolkit/ours-fleet]
  scout:                          # outside research; stays off until interests are set
    interval: 6h
    interests: ""
  # my-own:
  #   interval: 12h
  #   task: What to look at and what counts as a finding.
`;
