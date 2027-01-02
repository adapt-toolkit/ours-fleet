import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { aboutChecks, collect, slug, type Collected } from './collect.js';
import { antsRoot, scriptOnly, severityRank, SEVERITIES, type AntDefinition, type AntsConfig, type Severity } from './config.js';
import { incarnation } from './instances.js';
import { launchClaude, roundEnvironment, type Launch, type LaunchResult } from './launch.js';
import { roundPrompt, roundSystem, roundTools } from './prompts.js';
import {
  claimRound, cleanText, journal, muted, newId, readState, updateState,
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
  /** Only code looked, and this is what it found. */
  | { state: 'script'; accepted: Finding[] }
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

  // Before anything is read: if the agent is made again meanwhile, what was read is not for the new one.
  const meant = { incarnation: incarnation(recipient) };
  const before = readState(), own = before.ants[ant.name];
  const profile = activeClaudeProfile();
  const view = readUsage(profile, started);
  const gate = usageGate(view, config.limits.pauseAt, started);
  // What stands in the way of asking a model. Code may look all the same: it uses no subscription.
  const held: [SkipReason, string?] | undefined =
    before.rounds.filter(round => started - Date.parse(round) < DAY).length >= config.limits.roundsPerDay ? ['rounds_per_day']
      : gate.state === 'over' ? ['usage', gate.detail]
        : gate.state === 'unknown' && before.blindUntil && Date.parse(before.blindUntil) > started ? ['usage_unknown'] : undefined;
  if (held && !scriptOnly(ant.kind) && ant.kind !== 'questions') return skip(...held);

  const round = newId('r');
  const recent = recentSample(view, started);
  const report = (status: LaunchResult['status'] | 'unchanged' | 'script', result: Partial<LaunchResult>, findings = 0) => journal(deps.now(), {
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
      ?? collect(ant, {
        now: started, env: roundEnvironment(profile), config, ...(deps.signal ? { signal: deps.signal } : {}),
        ...(own?.lastModelAt ? { lastModelAt: own.lastModelAt } : {}), ...(own?.marks ? { marks: own.marks } : {}),
      }));
  } catch (error) {
    if (deps.signal?.aborted) return { state: 'stopped' };
    const result: LaunchResult = { status: 'error', findings: [], error: `could not collect input: ${(error as Error).message}` };
    finish(ant, deps.now(), at, result, undefined);
    report('error', result);
    return { state: 'done', result, accepted: [] };
  }
  if (deps.signal?.aborted) return { state: 'stopped' };
  if (input.missing) return skip('not_configured', input.missing);
  const scripted = input.findings?.length ? accept(input.findings, ant, config, deps.now(), { script: true, ...meant }) : { accepted: [], held: [] };
  const fromScript = scripted.accepted.length + scripted.held.length;
  const write = (found: ReturnType<typeof accept>) => journal(deps.now(),
    ...[...found.accepted, ...found.held.map(item => item.finding)].map(finding => ({ type: 'finding' as const, round, finding })),
    ...found.held.map(item => ({ type: 'held' as const, finding: item.finding.id, reason: item.reason, ...(item.duplicateOf ? { duplicateOf: item.duplicateOf } : {}) })));
  const same = !manual && !!input.digest && own?.digest === input.digest && !!own.lastModelAt
    && (input.timeless || started - Date.parse(own.lastModelAt) < UNCHANGED_MAX_MS);
  if (scriptOnly(ant.kind) || input.quiet || (!input.text && input.findings) || same) {
    updateState(started, state => {
      Object.assign(state.ants[ant.name] ??= { failures: 0 }, {
        lastAt: at, failures: 0, retryAt: undefined, lastSkip: undefined, lastError: undefined, ...(input.marks ? { marks: input.marks } : {}),
        // The same problem after this is a new one.
        ...(input.over ? { digest: undefined } : {}),
      });
    });
    report(fromScript ? 'script' : 'unchanged', {}, fromScript);
    write(scripted);
    return fromScript ? { state: 'script', accepted: scripted.accepted } : { state: 'unchanged' };
  }
  write(scripted);
  if (held) return skip(...held);
  // Counted before the launch: a crash in the middle must not buy a free round.
  // One that can reach the web sees only what it raised itself: other notes may quote private conversations.
  const web = roundTools(ant).some(tool => tool.startsWith('Web'));
  const known = updateState(started, state => {
    state.rounds.push(at);
    return state.known.filter(item => item.recipient === recipient && ofThis(item, meant.incarnation) && muted(item, config, started) && (!web || item.ant === ant.name));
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

  finish(ant, deps.now(), at, result, input);
  const found = result.status === 'ok' ? accept(result.findings, ant, config, deps.now(), { ...input, ...meant }) : { accepted: [], held: [] };
  report(result.status, result, found.accepted.length + found.held.length + fromScript);
  write(found);
  return { state: 'done', result, accepted: [...scripted.accepted, ...found.accepted] };
}

function finish(ant: AntDefinition, now: number, startedAt: string, result: LaunchResult, input: Collected | undefined): void {
  updateState(now, state => {
    const own = state.ants[ant.name] ??= { failures: 0 };
    own.lastAt = startedAt;
    delete own.lastSkip;
    delete own.retryAt;
    if (result.status === 'ok') {
      own.failures = 0; own.lastModelAt = startedAt; own.digest = input?.digest;
      if (input?.marks) own.marks = input.marks;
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

const words = (value: string) => new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
/** Two titles that share most of their words are the same news in other words. */
export function similar(a: string, b: string): boolean {
  const left = words(a), right = words(b);
  if (left.size < 3 || right.size < 3) return false;
  const shared = [...left].filter(word => right.has(word)).length;
  return shared / (left.size + right.size - shared) >= 0.7;
}
/** What an earlier agent of the same name was told is not news the present one has. */
const ofThis = (item: { incarnation?: string }, current: string | undefined) => !item.incarnation || !current || item.incarnation === current;
/** An earlier finding, of any ant for this recipient, that makes this one old news. */
function previous(finding: Finding, known: readonly KnownFinding[], config: AntsConfig, now: number): KnownFinding | undefined {
  return [...known].reverse().find(item => item.recipient === finding.recipient && ofThis(item, finding.incarnation) && muted(item, config, now)
    // The same check says the same words about two agents or missions: those are two matters.
    && (item.ant === finding.ant || item.ant.split(':')[0] !== finding.ant.split(':')[0])
    && (item.key === finding.key
      // An open question has its own rhythm. Something else that was said about it before must not silence it.
      || (!finding.waits && ((!!finding.ref && item.ref === finding.ref) || similar(item.title, finding.title)))));
}

export interface AcceptInput extends Pick<Collected, 'refs' | 'refRequired' | 'complete' | 'incomplete'> {
  /** Found by code: its fields are to be trusted, and finding it again is not worth a line in the journal. */
  script?: true;
  /** The recipient as it was when the input was read. */
  incarnation?: string | undefined;
}
export function accept(raw: readonly unknown[], ant: AntDefinition, config: AntsConfig, now: number, input: AcceptInput = {}): {
  accepted: Finding[]; held: Array<{ finding: Finding; reason: HeldReason; duplicateOf?: string }>;
} {
  const at = new Date(now).toISOString(), current = 'incarnation' in input ? input.incarnation : incarnation(ant.recipient);
  const subject = ant.subject !== undefined && ant.subject !== ant.recipient ? ant.subject : undefined;
  const findings = raw.flatMap((value): Finding[] => {
    let item = value && typeof value === 'object' ? { ...value } as Record<string, unknown> : null;
    if (!item) return [];
    if (!input.script) {
      // Only code decides how often something comes back and how it is checked.
      delete item.check; delete item.waits;
      const ref = cleanText(item.ref, 40).replace(/^\[|\]$/g, '');
      if (input.refs?.has(ref)) item.ref = ref; else delete item.ref;
      if (input.refRequired && !item.ref) return [];
      if (input.complete) item = input.complete(item) as Record<string, unknown>;
    }
    const title = cleanText(item.title, 200).replace(/\s+/g, ' '), key = slug(cleanText(item.key, 200) || title);
    if (!title || !key) return [];
    const why = cleanText(item.why, 600), suggestion = cleanText(item.suggestion, 600);
    return [{
      id: newId('n'), ant: ant.name, recipient: ant.recipient, key, title, at,
      severity: (SEVERITIES as readonly unknown[]).includes(item.severity) ? item.severity as Severity : 'low',
      detail: cleanText(item.detail, 1_500), evidence: cleanText(item.evidence, 600) || 'none given',
      ...(why ? { why } : {}), ...(suggestion ? { suggestion } : {}), ...(typeof item.ref === 'string' ? { ref: item.ref } : {}),
      ...(typeof item.check === 'string' ? { check: item.check } : {}), ...(item.waits === true ? { waits: true as const } : {}),
      ...(subject ? { subject } : {}), ...(current ? { incarnation: current } : {}),
    }];
  // What code found is not a model's list of guesses: none of it may be lost to the limit of a round.
  }).slice(0, input.script ? 50 : config.limits.findingsPerRound);
  return updateState(now, state => {
    const accepted: Finding[] = [], held: Array<{ finding: Finding; reason: HeldReason; duplicateOf?: string }> = [];
    const keep = Math.max(config.repeatAfterMs, config.ownerQuestions.everyMs, 14 * DAY);
    state.known = state.known.filter(item => now - Date.parse(item.at) < keep);
    for (const finding of findings) {
      // Not remembered either: both are about how the check went, not about the subject.
      if (input.incomplete) { held.push({ finding, reason: 'incomplete' }); continue; }
      if (!input.script && ant.kind !== 'mission' && aboutChecks(`${finding.title} ${finding.detail}`)) { held.push({ finding, reason: 'about_checks' }); continue; }
      // One open question is one note, however long it waits to be handed over.
      if (finding.waits && state.pending.some(item => item.finding.recipient === finding.recipient && item.finding.key === finding.key)) continue;
      const earlier = previous(finding, state.known, config, now);
      if (earlier && severityRank(finding.severity) <= severityRank(earlier.severity)) {
        if (!input.script) held.push({ finding, reason: 'duplicate', duplicateOf: earlier.id });
        continue;
      }
      if (state.known.length >= MAX_KNOWN) state.known = state.known.filter(item => muted(item, config, now));
      if (state.known.length >= MAX_KNOWN) { held.push({ finding, reason: 'memory_full' }); continue; }
      state.known.push({
        id: finding.id, ant: finding.ant, recipient: finding.recipient, key: finding.key, title: finding.title, severity: finding.severity, at,
        ...(finding.ref ? { ref: finding.ref } : {}), ...(finding.waits ? { waits: true as const } : {}), ...(current ? { incarnation: current } : {}),
      });
      if (severityRank(finding.severity) < severityRank(config.minSeverity)) held.push({ finding, reason: 'below_severity' });
      else { accepted.push(finding); state.pending.push({ finding, attempts: 0 }); }
    }
    return { accepted, held };
  });
}
