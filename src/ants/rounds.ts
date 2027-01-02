import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { collect, type Collected } from './collect.js';
import { antsRoot, severityRank, SEVERITIES, type AntDefinition, type AntsConfig, type Severity } from './config.js';
import { launchClaude, roundEnvironment, type Launch, type LaunchResult } from './launch.js';
import { roundPrompt, roundSystem, roundTools } from './prompts.js';
import {
  claimRound, cleanText, journal, newId, readState, updateState,
  type AntsState, type Finding, type HeldReason, type KnownFinding, type SkipReason,
} from './state.js';
import { activeClaudeProfile, completeSample, readUsage, recentSample, usageGate } from './usage.js';

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** With unchanged input the model still looks once a day: time alone can turn silence into a finding. */
const UNCHANGED_MAX_MS = DAY;
/** An account that reports no usage gets one round per this long. */
const BLIND_MS = 6 * HOUR;
/** After a round that was skipped, paused or cut short, for reasons that are not the ant's own. */
const RETRY_MS = 30 * 60_000;
/** Findings remembered for `repeat_after`. Once it is full, a new one is only journaled: forgetting an old one would repeat it. */
export const MAX_KNOWN = 5_000;

export interface RoundDeps {
  now(): number;
  log(line: string): void;
  launch?: Launch;
  collect?(ant: AntDefinition, now: number): Promise<Collected>;
  signal?: AbortSignal;
}

/** When this ant may look again. Failures double the wait, up to a day or its own longer interval. */
export function dueAt(ant: AntDefinition, state: AntsState): number {
  const own = state.ants[ant.name];
  if (own?.retryAt) return own.retryAt;
  if (!own?.lastAt) return 0;
  const wait = ant.intervalMs * 2 ** Math.min(own.failures, 8);
  return Date.parse(own.lastAt) + (own.failures ? Math.min(wait, Math.max(DAY, ant.intervalMs)) : wait);
}

export type RoundOutcome =
  | { state: 'busy' }
  /** Ended before the model was asked. */
  | { state: 'stopped' }
  | { state: 'skipped'; reason: SkipReason; detail?: string }
  | { state: 'unchanged' }
  | { state: 'done'; result: LaunchResult; accepted: Finding[] };

/** One look by one ant. Holds the host-wide round lock for its whole duration. */
export async function runRound(
  ant: AntDefinition, config: AntsConfig, deps: RoundDeps, options: { manual?: boolean } = {},
): Promise<RoundOutcome> {
  const release = claimRound(ant.name, deps.now());
  if (!release) return { state: 'busy' };
  try { return await lockedRound(ant, config, deps, options.manual === true); }
  finally { release(); }
}

async function lockedRound(ant: AntDefinition, config: AntsConfig, deps: RoundDeps, manual: boolean): Promise<RoundOutcome> {
  const started = deps.now();
  const at = new Date(started).toISOString();
  const recipient = ant.recipient;
  const skip = (reason: SkipReason, detail?: string): RoundOutcome => {
    const news = updateState(started, state => {
      const own = state.ants[ant.name] ??= { failures: 0 };
      own.retryAt = started + Math.min(RETRY_MS, ant.intervalMs);
      const changed = own.lastSkip !== reason;
      own.lastSkip = reason;
      return changed;
    });
    // A lasting cause is one line, not one per interval.
    if (news) journal(started, { type: 'skip', ant: ant.name, recipient, reason, ...(detail ? { detail } : {}) });
    return { state: 'skipped', reason, ...(detail ? { detail } : {}) };
  };

  const before = readState();
  if (before.rounds.filter(round => started - Date.parse(round) < DAY).length >= config.limits.roundsPerDay) return skip('rounds_per_day');
  const profile = activeClaudeProfile();
  const view = readUsage(profile, started);
  const gate = usageGate(view, config.limits.pauseAt, started);
  if (gate.state === 'over') return skip('usage', gate.detail);
  if (gate.state === 'unknown' && before.blindUntil && Date.parse(before.blindUntil) > started) return skip('usage_unknown');

  const round = newId('r');
  const recent = recentSample(view, started);
  const report = (status: LaunchResult['status'] | 'unchanged', result: Partial<LaunchResult>, findings = 0) => journal(deps.now(), {
    type: 'round', round, ant: ant.name, recipient, status, model: ant.model, effort: ant.effort,
    durationMs: deps.now() - started, findings,
    ...(result.tokens ? { tokens: result.tokens } : {}), ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
    ...(result.turns !== undefined ? { turns: result.turns } : {}),
    ...(result.usage ? { usageBefore: { ...result.usageStart, ...recent }, usageAfter: result.usage } : {}),
    ...(result.error ? { error: cleanText(result.error, 300) } : {}), ...(manual ? { manual: true as const } : {}),
  });

  let input: Collected;
  try {
    input = await (deps.collect?.(ant, started)
      ?? collect(ant, { now: started, env: roundEnvironment(profile), ...(deps.signal ? { signal: deps.signal } : {}) }));
  } catch (error) {
    if (deps.signal?.aborted) return { state: 'stopped' };
    const result: LaunchResult = { status: 'error', findings: [], error: `could not collect input: ${(error as Error).message}` };
    finish(ant, deps.now(), at, result, undefined);
    report('error', result);
    return { state: 'done', result, accepted: [] };
  }
  if (deps.signal?.aborted) return { state: 'stopped' };
  if (input.missing) return skip('not_configured', input.missing);
  const own = before.ants[ant.name];
  if (!manual && input.digest && own?.digest === input.digest && own.lastModelAt
    && started - Date.parse(own.lastModelAt) < UNCHANGED_MAX_MS) {
    updateState(started, state => { Object.assign(state.ants[ant.name]!, { lastAt: at, failures: 0, retryAt: undefined, lastSkip: undefined, lastError: undefined }); });
    report('unchanged', {});
    return { state: 'unchanged' };
  }
  // Counted before the launch: a crash in the middle must not buy a free round.
  // One that can reach the web sees only what it raised itself: other notes may quote private conversations.
  const web = roundTools(ant).some(tool => tool.startsWith('Web'));
  const known = updateState(started, state => {
    state.rounds.push(at);
    return state.known.filter(item => item.recipient === recipient && (!web || item.ant === ant.name));
  });
  // If Fleet itself dies now, this line is what remains of the round.
  journal(started, { type: 'start', round, ant: ant.name, recipient, model: ant.model, effort: ant.effort });
  const cwd = join(antsRoot(), 'rounds', round);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  let result: LaunchResult;
  try {
    result = await (deps.launch ?? launchClaude)({
      model: ant.model, effort: ant.effort, tools: roundTools(ant), cwd, profile,
      system: roundSystem(ant, config.limits), prompt: roundPrompt(ant, input.text, known, started),
      timeoutMs: config.limits.roundTimeoutMs, pauseAt: config.limits.pauseAt, now: deps.now,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  } catch (error) { result = { status: 'error', findings: [], error: (error as Error).message }; }
  finally { rmSync(cwd, { recursive: true, force: true }); }

  finish(ant, deps.now(), at, result, input.digest);
  const { accepted, held } = result.status === 'ok'
    ? accept(result.findings, ant, config, deps.now()) : { accepted: [], held: [] };
  report(result.status, result, accepted.length + held.length);
  journal(deps.now(),
    ...[...accepted, ...held.map(item => item.finding)].map(finding => ({ type: 'finding' as const, round, finding })),
    ...held.map(item => ({ type: 'held' as const, finding: item.finding.id, reason: item.reason, ...(item.duplicateOf ? { duplicateOf: item.duplicateOf } : {}) })));
  return { state: 'done', result, accepted };
}

function finish(ant: AntDefinition, now: number, startedAt: string, result: LaunchResult, digest: string | undefined): void {
  updateState(now, state => {
    const own = state.ants[ant.name] ??= { failures: 0 };
    own.lastAt = startedAt;
    delete own.lastSkip;
    delete own.retryAt;
    if (result.status === 'ok') {
      own.failures = 0; own.lastModelAt = startedAt; own.digest = digest;
      delete own.lastError;
    } else if (result.status === 'stopped' || result.status === 'paused') own.retryAt = now + Math.min(RETRY_MS, ant.intervalMs);
    else {
      own.failures++;
      own.lastError = cleanText(result.error ?? result.status, 300);
    }
    if (completeSample(result.usage)) delete state.blindUntil;
    else if (result.status !== 'stopped' && !result.unpaid) state.blindUntil = new Date(now + BLIND_MS).toISOString();
  });
}

// ── What a round said, decided by code ─────────────────────────────────────

const slug = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 120);
const words = (value: string) => new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
/** Two titles that share most of their words are the same news in other words. */
export function similar(a: string, b: string): boolean {
  const left = words(a), right = words(b);
  if (left.size < 3 || right.size < 3) return false;
  const shared = [...left].filter(word => right.has(word)).length;
  return shared / (left.size + right.size - shared) >= 0.7;
}
function previous(finding: Finding, known: readonly KnownFinding[], repeatAfterMs: number, now: number): KnownFinding | undefined {
  return [...known].reverse().find(item => item.recipient === finding.recipient && now - Date.parse(item.at) < repeatAfterMs
    && (item.key === finding.key || similar(item.title, finding.title)));
}

export function accept(raw: readonly unknown[], ant: AntDefinition, config: AntsConfig, now: number): {
  accepted: Finding[]; held: Array<{ finding: Finding; reason: HeldReason; duplicateOf?: string }>;
} {
  const at = new Date(now).toISOString();
  const findings = raw.flatMap((value): Finding[] => {
    const item = value as Record<string, unknown> | null;
    const title = cleanText(item?.title, 200).replace(/\s+/g, ' '), key = slug(cleanText(item?.key, 200) || title);
    if (!item || !title || !key) return [];
    const why = cleanText(item.why, 600), suggestion = cleanText(item.suggestion, 600);
    return [{
      id: newId('n'), ant: ant.name, recipient: ant.recipient, key, title, at,
      severity: (SEVERITIES as readonly unknown[]).includes(item.severity) ? item.severity as Severity : 'low',
      detail: cleanText(item.detail, 1_500), evidence: cleanText(item.evidence, 600) || 'none given',
      ...(why ? { why } : {}), ...(suggestion ? { suggestion } : {}),
    }];
  }).slice(0, config.limits.findingsPerRound);
  return updateState(now, state => {
    const accepted: Finding[] = [], held: Array<{ finding: Finding; reason: HeldReason; duplicateOf?: string }> = [];
    const keep = Math.max(config.repeatAfterMs, 14 * DAY);
    state.known = state.known.filter(item => now - Date.parse(item.at) < keep);
    for (const finding of findings) {
      const earlier = previous(finding, state.known, config.repeatAfterMs, now);
      if (earlier && severityRank(finding.severity) <= severityRank(earlier.severity)) {
        held.push({ finding, reason: 'duplicate', duplicateOf: earlier.id });
        continue;
      }
      if (state.known.length >= MAX_KNOWN) state.known = state.known.filter(item => now - Date.parse(item.at) < config.repeatAfterMs);
      if (state.known.length >= MAX_KNOWN) { held.push({ finding, reason: 'memory_full' }); continue; }
      state.known.push({
        id: finding.id, ant: finding.ant, recipient: finding.recipient, key: finding.key, title: finding.title, severity: finding.severity, at,
      });
      if (severityRank(finding.severity) < severityRank(config.minSeverity)) held.push({ finding, reason: 'below_severity' });
      else { accepted.push(finding); state.pending.push({ finding, attempts: 0 }); }
    }
    return { accepted, held };
  });
}
