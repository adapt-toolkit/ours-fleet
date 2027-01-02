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
export const BUILTIN_ANTS = ['memory', 'health', 'scout'] as const;
export type BuiltinAnt = typeof BUILTIN_ANTS[number];
export const isBuiltinAnt = (name: string): name is BuiltinAnt => (BUILTIN_ANTS as readonly string[]).includes(name);

export const DEFAULT_MODEL = 'claude-haiku-5-5';
const DEFAULT_INTERVALS: Record<BuiltinAnt, string> = { memory: '1h', health: '30m', scout: '6h' };
const MIN_INTERVAL_MS = 5 * 60_000;

export interface AntDefinition {
  name: string;
  enabled: boolean;
  intervalMs: number;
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
  /** Percent of a subscription window at which rounds pause. */
  pauseAt: { fiveHour: number; weekly: number };
}

export interface AntsConfig {
  enabled: boolean;
  limits: AntLimits;
  minSeverity: Severity;
  repeatAfterMs: number;
  ants: AntDefinition[];
}

export class AntsConfigError extends Error {}

const TOP = ['enabled', 'model', 'effort', 'recipient', 'min_severity', 'repeat_after', 'limits', 'ants'];
const LIMITS = ['rounds_per_day', 'findings_per_round', 'findings_per_day', 'round_timeout', 'pause_at'];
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
  const limits = map(doc.limits, 'limits', LIMITS);
  const pause = map(limits.pause_at, 'limits.pause_at', ['five_hour', 'weekly']);
  const minSeverity = text(doc.min_severity, 'min_severity', 20) ?? 'medium';
  if (!(SEVERITIES as readonly string[]).includes(minSeverity))
    throw new AntsConfigError(`min_severity must be one of ${SEVERITIES.join(', ')}`);
  const DAY = 86_400_000;
  const entries = doc.ants === undefined || doc.ants === null
    ? Object.fromEntries(BUILTIN_ANTS.map(name => [name, {}])) : doc.ants;
  if (typeof entries !== 'object' || Array.isArray(entries)) throw new AntsConfigError('ants must be a map');
  const ants = Object.entries(entries as Raw).map(([name, value]): AntDefinition => {
    const where = `ants.${name}`;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) throw new AntsConfigError(`${where}: use lower-case letters, digits and dashes`);
    const raw = map(value, where, ANT);
    const task = text(raw.task, `${where}.task`, 8000);
    if (!isBuiltinAnt(name) && !task) throw new AntsConfigError(`${where}: a custom entry needs 'task'`);
    const repositories = raw.repositories ?? [];
    if (!Array.isArray(repositories) || repositories.length > 20
      || repositories.some(item => typeof item !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(item)))
      throw new AntsConfigError(`${where}.repositories must be a list of owner/name`);
    return {
      name,
      enabled: flag(raw.enabled, `${where}.enabled`, true),
      intervalMs: duration(raw.interval, `${where}.interval`, isBuiltinAnt(name) ? DEFAULT_INTERVALS[name] : '6h', MIN_INTERVAL_MS, 30 * DAY),
      recipient: agent(raw.recipient, `${where}.recipient`, defaults.recipient),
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
    limits: {
      roundsPerDay: whole(limits.rounds_per_day, 'limits.rounds_per_day', 80, 1, 1000),
      findingsPerRound: whole(limits.findings_per_round, 'limits.findings_per_round', 3, 1, 20),
      findingsPerDay: whole(limits.findings_per_day, 'limits.findings_per_day', 10, 1, 200),
      roundTimeoutMs: duration(limits.round_timeout, 'limits.round_timeout', '10m', 30_000, 3_600_000),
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
recipient: Assistant        # the agent that receives findings

min_severity: medium        # findings below this are only journaled
repeat_after: 7d            # the same finding is not sent again sooner, unless it got worse

limits:
  rounds_per_day: 80        # all ants together, rolling 24 hours
  findings_per_round: 3
  findings_per_day: 10      # sent to agents, rolling 24 hours; critical ones may use the same number again
  round_timeout: 10m
  pause_at:                 # percent of the Claude subscription window
    five_hour: 70
    weekly: 85

ants:
  memory:                   # forgotten promises, open questions, dropped discussions
    interval: 1h
  health:                   # tasks, services, disk, CI, logs
    interval: 30m
    repositories: []        # e.g. [adapt-toolkit/ours-fleet]
  scout:                    # outside research; stays off until interests are set
    interval: 6h
    interests: ""
  # my-own:
  #   interval: 12h
  #   task: What to look at and what counts as a finding.
`;
