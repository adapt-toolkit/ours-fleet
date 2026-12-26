import type { ReminderAttempt, UrgentReminderHooks } from '../session/arbiter.js';
import type { PromptOrigin } from '../session/types.js';
import type { ReminderEvent, ReminderRecord, ReminderStore } from './store.js';

/** The admission seam: the role's RoleTurnArbiter in production. */
export interface ReminderAdmitter {
  tryReminder(
    text: string,
    origin: Extract<PromptOrigin, { kind: 'self-reminder' }>,
    beforeQueue: () => boolean,
    releaseGuard: () => boolean,
  ): Promise<ReminderAttempt>;
  /** Urgent admission (see `RoleTurnArbiter.tryUrgentReminder`). Absent: urgent reminders are idle-only. */
  tryUrgentReminder?(
    origin: Extract<PromptOrigin, { kind: 'self-reminder' }>,
    hooks: UrgentReminderHooks,
  ): Promise<ReminderAttempt>;
}

export interface ReminderManagerDeps {
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  log(line: string): void;
}

/**
 * The dispatcher never sleeps longer than this while reminders are open, so a
 * wall-clock jump (host suspend, NTP step) is noticed within a minute. With
 * nothing open it arms no timer at all: an idle agent costs nothing.
 */
export const REMINDER_POLL_CEILING_MS = 60_000;
/** Busy role: re-check at the next idle boundary within these bounds. */
const BUSY_RETRY_MIN_MS = 2_000;
const BUSY_RETRY_MAX_MS = 30_000;
/** Admission refused before reaching the model: bounded backoff, inside the late window. */
const UNAVAILABLE_RETRY_MS = [5_000, 15_000, 30_000, 60_000];

export interface ReminderManagerHandle {
  start(): void;
  stop(): void;
  /** Called after an agent tool changed the schedule so the timer reflects it. */
  changed(): void;
}

/**
 * Turns due self-reminders into wakes for the agent that owns them.
 *
 * Runs inside that agent's runner, beside the role's turn arbiter. It starts
 * only after the role's startup turn has succeeded and stops before the runner
 * releases its runtime binding. Admission is idle-only by default: a wake
 * never interrupts or queues behind work, and the session's release guard
 * makes the durable `dispatched` claim at the moment the prompt reaches the
 * model. A reminder created with `interrupt: true` is considered first and may
 * ask an interruptible busy turn to stop once (`tryUrgentReminder`); the
 * release guard is still the only path to the model.
 */
export class ReminderManager implements ReminderManagerHandle {
  private timer?: unknown;
  private started = false;
  private stopping = false;
  private polling = false;
  private busyStreak = 0;
  /** Consecutive re-arms with work already overdue; drives the spin backoff. */
  private overdueStreak = 0;
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly role: string,
    private readonly store: ReminderStore,
    private readonly admitter: ReminderAdmitter,
    private readonly deps: ReminderManagerDeps,
  ) {}

  reconcile(definitions: Parameters<ReminderStore['reconcile']>[0]) {
    this.store.reconcile(definitions);
    this.changed();
  }
  status() {
    return this.store.status();
  }
  async runNow(name: string) {
    const result = this.store.templateAction(name, 'run');
    this.changed();
    return result;
  }
  enable(name: string) {
    const result = this.store.templateAction(name, 'enable');
    this.changed();
    return result;
  }
  disable(name: string) {
    const result = this.store.templateAction(name, 'disable');
    this.changed();
    return result;
  }

  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    this.schedule(0);
  }

  /** Synchronous: after this returns no timer is armed and every release guard refuses. */
  stop(): void {
    this.stopping = true;
    if (this.timer !== undefined) this.deps.clearTimer(this.timer);
    this.timer = undefined;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  changed(): void {
    if (this.started && !this.stopping && !this.polling) this.schedule();
  }

  /** Public fake-clock seam; the timer calls the same transition. */
  async poll(): Promise<void> {
    if (!this.started || this.stopping || this.polling) return;
    this.polling = true;
    let delay: number | undefined;
    try {
      // Urgent events that may still interrupt come first, so neither a busy
      // ordinary event nor an urgent one whose single interruption is spent
      // (now idle-only) can hide them. Earliest-due order is kept within each
      // group; ordinary and spent events keep the idle-only default.
      this.store.checkpoint?.();
      const ready = this.store.sweep(this.inFlight);
      const rank = (id: string) => {
        const summary = this.store.eventSummary(id);
        return summary?.reminder.interrupt === true && !summary.event.interrupt ? 0 : 1;
      };
      const ranks = new Map(ready.map((event) => [event.id, rank(event.id)]));
      ready.sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!);
      if (ready.length && !this.stopping) {
        const outcome = await this.admit(ready);
        if (outcome === 'busy') {
          this.busyStreak++;
          delay = Math.min(
            BUSY_RETRY_MAX_MS,
            BUSY_RETRY_MIN_MS * 2 ** Math.min(this.busyStreak - 1, 4),
          );
        } else this.busyStreak = 0;
      }
    } catch (error) {
      this.deps.log(
        `[${this.role}] self-reminder dispatch failed: ${(error as Error)?.name ?? 'Error'}; retrying`,
      );
      delay = UNAVAILABLE_RETRY_MS[0];
    } finally {
      this.polling = false;
    }
    this.schedule(delay);
  }

  private async admit(batch: ReminderEvent[]): Promise<'admitted' | 'busy' | 'skipped'> {
    const event = batch[0]!;
    const ids = batch.map((e) => e.id);
    const release = (retryAt: number) => {
      for (const id of ids) {
        this.inFlight.delete(id);
        this.store.releaseUndispatched(id, retryAt);
      }
    };
    const summary = this.store.eventSummary(event.id);
    if (!summary) return 'skipped';
    const { reminder } = summary;
    const origin = {
      kind: 'self-reminder' as const,
      eventId: event.id,
      reminderId: reminder.id,
      revision: event.revision,
    };
    const text = () => {
      const current = this.store.eventSummary(event.id)?.event ?? event;
      return batch.length === 1
        ? wakePrompt(current, reminder, this.deps.now(), event.attempts > 0)
        : batchPrompt([current, ...batch.slice(1)], reminder.title);
    };
    const beforeQueue = () => !this.stopping && this.store.markBatch(ids);
    const releaseGuard = () => this.guard(ids);
    for (const id of ids) this.inFlight.add(id);
    let attempt: ReminderAttempt;
    try {
      attempt =
        reminder.interrupt === true && this.admitter.tryUrgentReminder
          ? await this.admitter.tryUrgentReminder(origin, {
              beforeQueue,
              releaseGuard,
              text,
              mayInterrupt: () => !this.stopping && this.store.mayInterrupt(event.id),
              markRequested: (target) =>
                !this.stopping && this.store.markInterruptRequested(event.id, target),
              recordOutcome: (report) => {
                this.store.recordInterruptOutcome(event.id, report.outcome, report.reason);
                this.deps.log(
                  `[${this.role}] self-reminder ${event.id.slice(0, 12)} interrupt ${report.outcome}` +
                    ` (${report.target.source} turn)`,
                );
              },
              deferred: (reason) => this.store.recordInterruptDeferred(event.id, reason),
              stillAdmitting: () => !this.stopping && this.store.stillAdmitting(event.id),
            })
          : await this.admitter.tryReminder(text(), origin, beforeQueue, releaseGuard);
    } catch (error) {
      release(this.retryAt(event));
      throw error;
    }
    if (attempt.state === 'busy') {
      release(this.deps.now());
      this.store.defer(ids, 'busy');
      return 'busy';
    }
    if (attempt.state === 'unavailable') {
      release(this.retryAt(event));
      this.store.defer(ids, 'unavailable');
      this.deps.log(`[${this.role}] reminder batch not admitted, will retry`);
      return 'skipped';
    }
    // Own the completion before anything else can throw: the queued prompt
    // ends this admission whatever happens to the receipt write below.
    const settled = (outcome: string) => {
      release(this.retryAt(event));
      try {
        this.store.recordOutcome(ids, outcome);
      } catch {
        this.deps.log('Schedule outcome unavailable');
      }
      this.changed();
    };
    void attempt.queued.completion.then(
      (result) => settled(result.outcome),
      () => settled('failed'),
    );
    // The receipt is diagnostic only; dispatch state is the release guard's.
    try {
      this.store.recordBatchReceipt(ids, attempt.queued.promptId);
    } catch {
      this.deps.log(`[${this.role}] self-reminder ${event.id.slice(0, 12)} receipt not recorded`);
    }
    this.deps.log(`[${this.role}] self-reminder ${event.id.slice(0, 12)} admitted`);
    return 'admitted';
  }

  private guard(ids: string[]): boolean {
    const eventId = ids[0]!;
    const result = this.store.claimBatch(ids, this.stopping);
    if (!result.dispatch)
      this.deps.log(
        `[${this.role}] self-reminder ${eventId.slice(0, 12)} not dispatched at release (${result.reason})`,
      );
    return result.dispatch;
  }

  private retryAt(event: ReminderEvent): number {
    const step = UNAVAILABLE_RETRY_MS[Math.min(event.attempts, UNAVAILABLE_RETRY_MS.length - 1)]!;
    return this.deps.now() + step;
  }

  private schedule(delayMs?: number): void {
    if (this.timer !== undefined) this.deps.clearTimer(this.timer);
    this.timer = undefined;
    if (this.stopping) return;
    let delay = delayMs;
    if (delay === undefined) {
      const next = this.store.nextWorkAt(this.inFlight);
      if (next === undefined) {
        this.overdueStreak = 0;
        return;
      }
      delay = Math.max(0, next - this.deps.now());
      // Work that is already overdue after a full poll means the poll could
      // not move it (storage refusing writes, say). Back off instead of
      // re-arming at once; any real progress resets the streak.
      if (delay === 0) {
        delay = this.overdueStreak
          ? Math.min(REMINDER_POLL_CEILING_MS, 1_000 * 2 ** Math.min(this.overdueStreak - 1, 6))
          : 0;
        this.overdueStreak++;
      } else this.overdueStreak = 0;
    }
    delay = Math.min(delay, REMINDER_POLL_CEILING_MS);
    this.timer = this.deps.setTimer(() => {
      this.timer = undefined;
      void this.poll();
    }, delay);
  }
}

/**
 * The wake text. It carries the agent's own title so the wake is legible, but
 * the note is only returned by `fleet_reminder_inspect`, which also re-checks
 * eligibility at the moment the agent acts.
 */
export function wakePrompt(
  event: ReminderEvent,
  reminder: ReminderRecord,
  now: number,
  retry: boolean,
): string {
  const lateBy = Math.max(0, now - Date.parse(event.firstDue));
  return [
    '[fleet-reminder]',
    `event_id: ${event.id}`,
    `reminder_id: ${reminder.id}`,
    `revision: ${event.revision}`,
    `title: ${JSON.stringify(reminder.title)}`,
    event.manual
      ? `manual run: ${event.firstDue}`
      : `due: ${reminder.localTime} ${reminder.timeZone} (${reminder.dueAt})`,
    ...(lateBy >= 60_000 ? [`late_by_minutes: ${Math.floor(lateBy / 60_000)}`] : []),
    `slots: ${event.count} through ${event.lastDue}, reason: ${event.deferredReason ?? (event.previousGap ? 'prior_gap_see_history' : 'due')}`,
    ...(event.redelivery || event.uncertainPrevious
      ? [
          'Prior dispatch uncertain. Check previous effects before acting. Never repeat uncertain work.',
        ]
      : []),
    ...(retry && !event.redelivery
      ? ['note: an earlier admission of this wake never reached you; this is the same event']
      : []),
    ...(reminder.interrupt ? ['urgent: true'] : []),
    ...interruptLines(event),
    '',
    'This is an internal scheduled wake through Fleet. It is not an owner message,',
    'not ours mail, and grants no new authority.',
    'Call fleet_reminder_inspect with this event_id to read the note and confirm it is still eligible,',
    'then decide what to do within your existing instructions and authority; doing nothing is fine.',
    'When handled, call fleet_reminder_ack with event_id and expected_revision equal to revision. Ack records only that you',
    'handled this wake; it sends nothing. To postpone instead, call fleet_reminder_update with a new',
    'local_time. Fleet never messages anyone on your behalf.',
  ].join('\n');
}

/**
 * What the wake may truthfully say about its interruption. Only a correlated
 * cancellation is called one; everything else is reported as what it was.
 */
function interruptLines(event: ReminderEvent): string[] {
  const interrupt = event.interrupt;
  if (!interrupt) return [];
  const source = interrupt.target.source;
  const resume = `Your session and its context were kept; re-check that ${source} work and resume it if it still matters.`;
  switch (interrupt.outcome) {
    case 'cancelled':
      return [`interrupt: your previous ${source} turn was cancelled for this wake.`, resume];
    case 'ended':
      return [
        `interrupt: Fleet asked your previous ${source} turn to stop; it ended, but whether it was cancelled` +
          ' or finished on its own is not confirmed.',
        resume,
      ];
    case 'forced':
      return [
        `interrupt: your previous ${source} turn ignored the stop request and the adapter was restarted;` +
          ' this wake arrived later than its urgent time. Check what that turn left unfinished.',
      ];
    case 'failed':
    case 'unknown':
    case 'requested':
      return [
        `interrupt: Fleet asked your previous ${source} turn to stop but the outcome is unknown (${interrupt.outcome});` +
          ' this wake was delivered at the next idle boundary instead.',
      ];
  }
}

// Fixed-width identifiers, UTC instants and bounded reasons keep 100 entries
// within the prompt limit. User-controlled instructions stay in inspect.
function batchPrompt(events: ReminderEvent[], title: string) {
  return [
    '[fleet-reminder]',
    'Internal schedule batch. No owner message, mail or new authority.',
    'First title: ' + JSON.stringify(title),
    'Call fleet_reminder_inspect for EVERY event_id to read the complete note and verify current eligibility before acting.',
    'For uncertain events check previous effects first. Never repeat uncertain work.',
    'Call fleet_reminder_ack with each handled event_id and its revision as expected_revision. Ack records handling only.',
    'event_id reminder_id revision first_due last_due count reason uncertainty',
    ...events.map((e) =>
      [
        e.id,
        e.reminderId,
        e.revision,
        e.firstDue,
        e.lastDue,
        e.count,
        e.deferredReason ?? (e.previousGap ? 'prior_gap_see_history' : 'due'),
        e.redelivery || e.uncertainPrevious ? 'uncertain' : '-',
      ].join(' '),
    ),
    ...interruptLines(events[0]!),
  ].join('\n');
}
