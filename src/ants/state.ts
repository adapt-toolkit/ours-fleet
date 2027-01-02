import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { incarnationEnded, processIncarnation, type ProcessIncarnation } from '../process-incarnation.js';
import { redactLogLine } from '../application/log-service.js';
import { antsRoot, type AntsConfig, type Severity } from './config.js';

export interface UsageSample { fiveHour?: number; weekly?: number }
export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite: number }

export interface Finding {
  id: string;
  ant: string;
  recipient: string;
  key: string;
  severity: Severity;
  title: string;
  detail: string;
  evidence: string;
  why?: string;
  suggestion?: string;
  at: string;
  /** The line of the input it is about. Two findings about the same line are the same news, whoever found them. */
  ref?: string;
  /** Asked again right before the hand-over: is this still so? See `stillOpen`. */
  check?: string;
  /** It waits for the Owner, so it comes back every `owner_questions.every` instead of `repeat_after`. */
  waits?: true;
  /** The agent or mission it is about, if that is not the recipient itself. */
  subject?: string;
  /** The recipient it was found for. A new agent of the same name does not get it. */
  incarnation?: string;
}

export const RESULTS = ['acted', 'told_owner', 'acted_and_told', 'planned', 'dismissed'] as const;
export type OutcomeResult = typeof RESULTS[number];
export const DISMISS_REASONS = ['known', 'wrong', 'not_useful'] as const;
export type DismissReason = typeof DISMISS_REASONS[number];

/** `script`: code found something and no model was asked. */
export type RoundStatus = 'ok' | 'script' | 'unchanged' | 'error' | 'timeout' | 'paused' | 'stopped';
export type SkipReason = 'usage' | 'usage_unknown' | 'rounds_per_day' | 'not_configured';
/** Why a finding was journaled but not handed to an agent. */
export type HeldReason = 'below_severity' | 'duplicate' | 'expired' | 'undelivered' | 'withdrawn' | 'memory_full' | 'settled' | 'about_checks' | 'incomplete';

/** One line of the journal. Append-only: later lines refer to earlier ones by id. */
export type JournalEntry = { at: string } & (
  | { type: 'start'; round: string; ant: string; recipient: string; model: string; effort: string }
  | { type: 'round'; round: string; ant: string; recipient: string; status: RoundStatus; model: string; effort: string;
      durationMs: number; tokens?: Tokens; costUsd?: number; turns?: number; usageBefore?: UsageSample; usageAfter?: UsageSample;
      findings: number; error?: string; manual?: true }
  | { type: 'skip'; ant: string; recipient: string; reason: SkipReason; detail?: string }
  | { type: 'finding'; round: string; finding: Finding }
  | { type: 'held'; finding: string; reason: HeldReason; duplicateOf?: string }
  | { type: 'delivery'; findings: string[]; recipient: string; attempt: number }
  /** What the turn with these findings read: the context, once for each call to the model. */
  | { type: 'turn'; findings: string[]; recipient: string; calls: number; read: number }
  | { type: 'outcome'; finding: string; recipient: string; result: OutcomeResult | 'unanswered';
      reason?: DismissReason; critical?: boolean; note?: string }
);

export interface PendingFinding {
  finding: Finding;
  /** Turns that reached the recipient's model with it. */
  attempts: number;
  /** Set right before a turn reaches the model; cleared with its result. */
  dispatchedAt?: string;
  notBefore?: number;
}
/** What was already raised, so that it is not raised again. */
export interface KnownFinding {
  id: string; ant: string; recipient: string; key: string; title: string; severity: Severity; at: string; result?: string;
  ref?: string; waits?: true; incarnation?: string;
}
/** Too early to raise it again. What the recipient dismissed stays quiet for the longer time. */
export function muted(item: KnownFinding, config: Pick<AntsConfig, 'repeatAfterMs' | 'ownerQuestions'>, now: number): boolean {
  const every = config.ownerQuestions.everyMs;
  return now - Date.parse(item.at) < (!item.waits ? config.repeatAfterMs : item.result === 'dismissed' ? Math.max(every, config.repeatAfterMs) : every);
}
export interface AntsState {
  version: 1;
  /** Start times of model rounds in the last 24 hours, for the daily cap. */
  rounds: string[];
  /** Hand-over times in the last 24 hours, one per finding. */
  sent: Array<{ at: string; severity: Severity; recipient?: string }>;
  /** Turns in which notes were handed over, so that no ant takes them for the agent's own work. */
  turns?: Array<{ at: string; prompt: string }>;
  /** `sinceModel`: when the model last really looked, as opposed to "nothing changed". */
  ants: Record<string, { lastAt?: string; lastModelAt?: string; retryAt?: number; failures: number; digest?: string; marks?: Record<string, number>; lastError?: string; lastSkip?: string }>;
  /** After a round that reported no usage: rounds without usage data wait until then. */
  blindUntil?: string;
  known: KnownFinding[];
  pending: PendingFinding[];
}

const statePath = () => join(antsRoot(), 'state.json');
const stateLock = () => join(antsRoot(), '.state-lock');
const roundLock = () => join(antsRoot(), 'round.json');
const empty = (): AntsState => ({ version: 1, rounds: [], sent: [], ants: {}, known: [], pending: [] });

export class AntsStateError extends Error {}

/** A damaged file is an error, never an empty state: that would forget the daily limits and repeat findings. */
export function readState(): AntsState {
  let text: string;
  try { text = readFileSync(statePath(), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw error; }
  let value: Partial<AntsState> | undefined;
  try { value = JSON.parse(text) as Partial<AntsState>; } catch { /* reported below */ }
  if (value?.version !== 1 || ![value.rounds, value.sent, value.known, value.pending].every(Array.isArray)
    || !value.ants || typeof value.ants !== 'object')
    throw new AntsStateError(`${statePath()} is damaged; move it away to start fresh`);
  return value as AntsState;
}

const DAY = 86_400_000;
export function updateState<T>(now: number, work: (state: AntsState) => T): T {
  mkdirSync(antsRoot(), { recursive: true, mode: 0o700 });
  return withSynchronousFileLock(stateLock(), () => {
    const state = readState(), before = JSON.stringify(state);
    const recent = (at: string) => now - Date.parse(at) < DAY;
    state.rounds = state.rounds.filter(recent);
    state.sent = state.sent.filter(item => recent(item.at));
    if (state.turns) state.turns = state.turns.filter(item => now - Date.parse(item.at) < 3 * DAY);
    // Instances come and go with agents and missions.
    for (const [name, own] of Object.entries(state.ants))
      if (name.includes(':') && now - Date.parse(own.lastAt ?? '') > 14 * DAY) delete state.ants[name];
    const result = work(state);
    // A note can wait for an hour with a look every 30 seconds: only a change is worth a write.
    const after = JSON.stringify(state);
    if (after !== before) replaceFileAtomically(statePath(), `${after}\n`, 0o600);
    return result;
  });
}

// ── Journal ────────────────────────────────────────────────────────────────

const JOURNAL_FILE = /^journal-\d{4}-\d{2}\.jsonl$/;
export function journal(now: number, ...entries: Array<JournalEntry extends infer E ? E extends JournalEntry ? Omit<E, 'at'> : never : never>): void {
  if (!entries.length) return;
  mkdirSync(antsRoot(), { recursive: true, mode: 0o700 });
  const at = new Date(now).toISOString();
  appendFileSync(join(antsRoot(), `journal-${at.slice(0, 7)}.jsonl`),
    entries.map(entry => `${JSON.stringify({ at, ...entry })}\n`).join(''), { mode: 0o600 });
}
export function readJournal(from = 0, to = Number.POSITIVE_INFINITY): { entries: JournalEntry[]; damaged: number } {
  let files: string[] = [];
  try { files = readdirSync(antsRoot()).filter(name => JOURNAL_FILE.test(name)).sort(); } catch { /* nothing recorded yet */ }
  const entries: JournalEntry[] = [];
  let damaged = 0;
  for (const file of files) for (const line of readFileSync(join(antsRoot(), file), 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as JournalEntry;
      const at = Date.parse(entry.at);
      if (!Number.isFinite(at) || typeof entry.type !== 'string') throw new Error('invalid');
      if (at >= from && at < to) entries.push(entry);
    } catch { damaged++; }
  }
  return { entries, damaged };
}

// ── One round at a time on this host ───────────────────────────────────────

interface RoundOwner extends ProcessIncarnation { pid: number; token: string; ant: string; at: string }
function readRound(): RoundOwner | undefined {
  try {
    const owner = JSON.parse(readFileSync(roundLock(), 'utf8')) as RoundOwner;
    return Number.isSafeInteger(owner.pid) && owner.pid > 0 ? owner : undefined;
  } catch { return undefined; }
}
function running(owner: RoundOwner): boolean {
  try { process.kill(owner.pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; }
  return !incarnationEnded(owner.pid, owner);
}
/** Undefined while another live process holds it. A dead holder's claim is taken over. */
export function claimRound(ant: string, now: number): (() => void) | undefined {
  mkdirSync(antsRoot(), { recursive: true, mode: 0o700 });
  return withSynchronousFileLock(stateLock(), () => {
    const current = readRound();
    if (current && running(current)) return undefined;
    const token = randomBytes(8).toString('hex');
    replaceFileAtomically(roundLock(), JSON.stringify({
      pid: process.pid, token, ant, at: new Date(now).toISOString(), ...processIncarnation(process.pid),
    }), 0o600);
    return () => withSynchronousFileLock(stateLock(), () => {
      if (readRound()?.token === token) rmSync(roundLock(), { force: true });
    });
  });
}
export const activeRound = () => { const owner = readRound(); return owner && running(owner) ? owner : undefined; };

// ── Text from a model ──────────────────────────────────────────────────────

/** Bounded, one paragraph style, with anything that looks like a credential removed. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = redactLogLine(value.replace(/\r/g, '')).text.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
export const newId = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex')}`;
