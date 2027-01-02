import { randomUUID } from 'node:crypto';
import type { ReminderAdmitter } from '../reminders/manager.js';
import type { TurnResult } from '../session/types.js';
import { agentDir } from '../paths.js';
import { AntsConfigReader, type AntsConfig, type AntsConfigState, type Severity } from './config.js';
import { stillOpen } from './inside.js';
import { activeInstance, antInstances, incarnation } from './instances.js';
import { turnCost } from './ledger.js';
import { deliveryText, parseOutcomes } from './prompts.js';
import { dueAt, runRound, type RoundDeps } from './rounds.js';
import { cleanText, journal, readState, updateState, type AntsState, type PendingFinding } from './state.js';

const TICK_MS = 30_000;
/** A note that could not be handed over within this long has gone stale. */
const EXPIRES_MS = 24 * 3_600_000;
const BATCH = 8;
const RETRY_MS = 10 * 60_000;
/** Turns that reached the recipient's model. The second happens only if the first did not complete. */
const MAX_TURNS = 2;

export interface AntsManagerDeps extends Omit<RoundDeps, 'signal'> {
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

/**
 * Runs inside the recipient agent's own runner: the ants that report to this
 * agent, and the hand-over of what they found. It reads the host file on every
 * tick, so it costs one file check per tick until somebody enables it, and
 * stops handing over as soon as it is disabled.
 */
export class AntsManager {
  private timer?: unknown;
  private stopped = false;
  private started = false;
  private round?: { ant: string; promise: Promise<void>; abort: AbortController };
  private delivering = false;
  private recovered = false;
  private lastProblem = '';
  private readonly reader = new AntsConfigReader();

  constructor(
    private readonly role: string,
    private readonly admitter: ReminderAdmitter,
    private readonly deps: AntsManagerDeps,
  ) {}

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.schedule();
  }

  /** After this returns no timer is armed, a running round is being ended and nothing more is handed over. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) this.deps.clearTimer(this.timer);
    this.timer = undefined;
    this.round?.abort.abort();
  }
  /** Resolves when a round that `stop` ended has let go of its process and lock, or soon after: an exit never waits for a slow script. */
  async settled(): Promise<void> {
    if (!this.round) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.round.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); })]);
    clearTimeout(timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = this.deps.setTimer(() => { void this.tick().finally(() => this.schedule()); }, TICK_MS);
  }

  private problem(text: string): void {
    if (text && text !== this.lastProblem) this.deps.log(`[${this.role}] background checks: ${text}`);
    this.lastProblem = text;
  }

  private active(): AntsConfig | undefined {
    const current: AntsConfigState = this.reader.read();
    if (current.state === 'invalid') this.problem(`configuration is invalid, nothing runs: ${current.error}`);
    return current.state === 'ok' && current.config.enabled ? current.config : undefined;
  }

  /** Public fake-clock seam; the timer calls the same transition. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      const config = this.active();
      if (this.round && !(config && this.assigned(config, this.round.ant))) this.round.abort.abort();
      if (!config) return;
      await this.deliver(config);
      this.look(config);
      if (this.lastProblem) this.problem('');
    } catch (error) { this.problem((error as Error).message); }
  }

  // ── Looking ──────────────────────────────────────────────────────────────

  private look(config: AntsConfig): void {
    if (this.round || this.stopped) return;
    const mine = antInstances(config, this.role).filter(ant => ant.enabled);
    if (!mine.length) return;
    const state = readState(), now = this.deps.now();
    const due = mine.map(ant => ({ ant, at: dueAt(ant, state) })).filter(item => item.at <= now).sort((a, b) => a.at - b.at)[0];
    if (!due) return;
    const abort = new AbortController();
    const promise = runRound(due.ant, config, { ...this.deps, signal: abort.signal })
      .then(() => undefined, error => this.problem(`round failed: ${(error as Error).message}`))
      .finally(() => { this.round = undefined; });
    this.round = { ant: due.ant.name, promise, abort };
  }
  /** Test seam: the round started by the last tick. */
  async idle(): Promise<void> { await this.round?.promise; }

  // ── Handing over ─────────────────────────────────────────────────────────

  private async deliver(config: AntsConfig): Promise<void> {
    if (this.delivering) return;
    const now = this.deps.now();
    const batch = updateStateIfPending(this.role, now, state => {
      const mine = state.pending.filter(item => item.finding.recipient === this.role);
      // A previous runner died while the turn ran. Whether the agent acted is unknown.
      if (!this.recovered) for (const item of mine) if (item.dispatchedAt) delete item.dispatchedAt;
      this.recovered = true;
      const drop = (item: PendingFinding, reason: 'expired' | 'undelivered' | 'withdrawn' | 'settled') => {
        state.pending = state.pending.filter(other => other !== item);
        // Nobody was told. If it is still open after all, or opens again, the next look may raise it at once.
        if (item.attempts === 0 && item.finding.waits) state.known = state.known.filter(other => other.id !== item.finding.id);
        note(state, item.finding.id, reason);
        journal(now, { type: 'held', finding: item.finding.id, reason });
      };
      for (const item of mine) {
        // Switched off or given to another agent since: it goes nowhere, least of all to the new recipient.
        if (!this.assigned(config, item.finding.ant) || !this.meant(item)) drop(item, 'withdrawn');
        else if (!open(item)) drop(item, 'settled');
        else if (item.attempts >= MAX_TURNS) drop(item, 'undelivered');
        else if (now - Date.parse(item.finding.at) >= EXPIRES_MS) drop(item, 'expired');
      }
      return structuredClone(this.selectable(state, config, now).slice(0, BATCH));
    });
    if (!batch?.length || this.stopped) return;
    const ids = batch.map(item => item.finding.id);
    const event = randomUUID();
    this.delivering = true;
    let queued: Promise<TurnResult> | undefined, prompt = '';
    try {
      const attempt = await this.admitter.tryReminder(
        deliveryText(batch), { kind: 'self-reminder', eventId: event, reminderId: event, revision: 1, internal: true },
        () => !this.stopped && this.active() !== undefined,
        () => this.dispatch(ids),
      );
      if (attempt.state === 'admitted') {
        queued = attempt.queued.completion;
        prompt = attempt.queued.promptId;
        updateState(now, state => { (state.turns ??= []).push({ at: new Date(now).toISOString(), prompt }); });
      }
    } catch (error) { if (!queued) throw error; this.problem((error as Error).message); }
    finally { if (!queued) this.delivering = false; }
    void queued?.then(result => this.settle(ids, result), () => this.settle(ids, undefined))
      .then(() => this.cost(ids, prompt, now))
      .catch(error => this.problem((error as Error).message))
      .finally(() => { this.delivering = false; });
  }

  private assigned(config: AntsConfig, name: string): boolean {
    return activeInstance(config, name, this.role) !== undefined;
  }

  /** Found for this very agent, not for an earlier one of the same name. */
  private meant(item: PendingFinding): boolean {
    const current = item.finding.incarnation && incarnation(this.role);
    return !current || current === item.finding.incarnation;
  }

  /** What may be handed over now, under the configuration and the daily number as they are now. */
  private selectable(state: AntsState, config: AntsConfig, now: number): PendingFinding[] {
    const ready = state.pending.filter(item => item.finding.recipient === this.role && this.assigned(config, item.finding.ant)
      && item.attempts < MAX_TURNS && !(item.notBefore && item.notBefore > now));
    // Critical notes go first and may use the same number of places again, so ordinary ones cannot crowd them out.
    const last = Math.max(0, ...state.sent.filter(item => item.recipient === this.role).map(item => Date.parse(item.at)));
    // Each hand-over is a whole turn of the agent, so ordinary notes wait for each other. A critical one takes them along.
    const wait = now - last < config.limits.handoverIntervalMs && !ready.some(item => item.finding.severity === 'critical');
    const free = { critical: config.limits.findingsPerDay, ordinary: config.limits.findingsPerDay };
    const kind = (severity: Severity) => severity === 'critical' ? 'critical' as const : 'ordinary' as const;
    for (const item of state.sent) free[kind(item.severity)]--;
    return [...ready].sort((a, b) => Number(b.finding.severity === 'critical') - Number(a.finding.severity === 'critical'))
      // A second attempt already has its place.
      .filter(item => item.attempts > 0 || !wait && free[kind(item.finding.severity)]-- > 0);
  }

  /** The durable mark and the last check, made at the moment the turn reaches the model. */
  private dispatch(ids: string[]): boolean {
    const config = this.stopped ? undefined : this.active();
    if (!config) return false;
    try {
      const now = this.deps.now(), at = new Date(now).toISOString();
      return updateState(now, state => {
        // Another agent may have used the last place meanwhile, or the note may have been withdrawn.
        const items = this.selectable(state, config, now).filter(item => ids.includes(item.finding.id));
        if (items.length !== ids.length || !items.every(item => this.meant(item) && open(item))) return false;
        for (const item of items) {
          item.attempts++; item.dispatchedAt = at;
          // The time until the next reminder counts from now, not from when it was found.
          const known = item.finding.waits && state.known.find(other => other.id === item.finding.id);
          if (known) known.at = at;
          if (item.attempts === 1) state.sent.push({ at, severity: item.finding.severity, recipient: this.role });
        }
        journal(now, { type: 'delivery', findings: ids, recipient: this.role, attempt: Math.max(...items.map(item => item.attempts)) });
        return true;
      });
    } catch (error) { this.problem((error as Error).message); return false; }
  }

  /** What the hand-over cost the agent, as far as its harness tells. */
  private cost(ids: string[], prompt: string, startedAt: number): void {
    const cost = turnCost(agentDir(this.role), prompt, startedAt);
    if (cost) journal(this.deps.now(), { type: 'turn', findings: ids, recipient: this.role, ...cost });
  }

  private settle(ids: string[], result: TurnResult | undefined): void {
    const now = this.deps.now();
    const outcomes = parseOutcomes(result?.output, ids);
    updateState(now, state => {
      for (const item of state.pending.filter(pending => ids.includes(pending.finding.id) && pending.dispatchedAt)) {
        const outcome = outcomes.get(item.finding.id);
        // A turn that completed has seen the note, whatever it answered: raising it again could make the agent act twice.
        if (!outcome && !result?.succeeded && item.attempts < MAX_TURNS) {
          delete item.dispatchedAt;
          item.notBefore = now + RETRY_MS;
          continue;
        }
        state.pending = state.pending.filter(other => other !== item);
        note(state, item.finding.id, outcome?.result ?? 'unanswered');
        journal(now, {
          type: 'outcome', finding: item.finding.id, recipient: this.role, result: outcome?.result ?? 'unanswered',
          ...(outcome?.reason ? { reason: outcome.reason } : {}), ...(outcome ? { critical: outcome.critical } : {}),
          ...(outcome?.comment ? { note: cleanText(outcome.comment, 300) } : {}),
        });
      }
    });
  }
}

/** Unclear counts as no longer open: the next look raises it again if it is. */
function open(item: PendingFinding): boolean {
  if (!item.finding.check) return true;
  try { return stillOpen(item.finding.check, item.finding.recipient); } catch { return false; }
}
function note(state: AntsState, id: string, result: string): void {
  const known = state.known.find(item => item.id === id);
  if (known) known.result = result;
}
/** Most ticks have nothing to hand over; those write nothing. */
function updateStateIfPending<T>(role: string, now: number, work: (state: AntsState) => T): T | undefined {
  return readState().pending.some(item => item.finding.recipient === role) ? updateState(now, work) : undefined;
}
