import type { ConversationEventStore } from './conversation-store.js';
import type { FeedReplyOrigin, TurnCompletedPayload } from './conversation-types.js';
import { TurnMessages } from './message-activity.js';
import { canShare, feedReplyFields, promptClass, type PendingPrompt } from './prompt-batch.js';
import { turnResult, type PromptOrigin, type TurnCancellationSource, type TurnResult } from './types.js';

/** A person's message that entered a turn already running. */
export interface JoinedPrompt {
  entry: PendingPrompt;
  /** Text the agent wrote after the message was handed over; never what the turn said before it. */
  output: string;
  /** The harness confirmed the message is in the turn. */
  accepted: boolean;
  settle(result: TurnResult | undefined): void;
}

export interface JoinableTurn {
  promptIds: string[];
  origin?: PromptOrigin;
  cancellationSource?: TurnCancellationSource;
  joined?: JoinedPrompt[];
  /** Whose conversations the turn's output belongs to; see `audienceOf`. */
  audiences: string[];
  /** Whether any member came from the paired console; inbox traffic must not cut such a turn short. */
  console: boolean;
  /** Set once the turn is over; a hand-over still unanswered then settles from it. */
  ended?: TurnCompletedPayload;
  refusals?: number;
}

/**
 * `refused`: the harness answered that the message is NOT in the turn, so it may be delivered again.
 * `uncertain`: no answer. It may be in the turn, so it is never sent a second time.
 */
export type JoinOutcome = { state: 'joined' | 'refused' | 'uncertain'; reason?: string };

export interface HumanDeliveryPort<T extends JoinableTurn> {
  pending: PendingPrompt[];
  sharedTurns: Map<string, string>;
  store: ConversationEventStore;
  ids(): { sessionGeneration: string; acpSessionId?: string };
  turnId(turn: T): string;
  /** The running turn a message can join now; undefined when there is none. */
  joinable(): T | undefined;
  /** Handing over now cannot disturb a tool call or an open permission. */
  atBoundary(turn: T): boolean;
  boundaryTimeoutMs: number;
  /** Test seam; production uses ANSWER_TIMEOUT_MS. */
  answerTimeoutMs?: number;
  join(turn: T, members: PendingPrompt[]): Promise<JoinOutcome>;
  changed(): void;
  log(line: string): void;
}

/** One refusal must not become a retry loop: each retry waits for another finished tool call. */
const MAX_REFUSALS = 3;
/** Steering answers in milliseconds. Without an answer the message is settled as uncertain, so it cannot hold the queue. */
const ANSWER_TIMEOUT_MS = 30_000;
/** An answer can cross the end of its turn on the wire. */
const ANSWER_AFTER_TURN_MS = 1_000;

/**
 * `after_tool` delivery for people. A person's message is admitted to the
 * ordinary queue first, which delivers it if it cannot join. While a turn is
 * running it is handed to that turn, so the agent reads it right after its
 * current tool call. This uses the harness's own steering and cancels nothing.
 * Wakes, reminders and commands never pass through here.
 */
export class HumanDelivery<T extends JoinableTurn> {
  private running = false;
  private toolsFinished = 0;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly port: HumanDeliveryPort<T>) {}

  /** Something a waiting message depends on may have changed. */
  signal(): void { for (const wake of [...this.waiters]) wake(); }
  toolFinished(): void { this.toolsFinished++; this.signal(); }

  /** Idempotent: call when a message is admitted and when a turn starts. */
  poke(): void {
    if (this.running) return;
    this.running = true;
    void this.run()
      .catch(error => this.port.log(`human message stays queued: ${(error as Error)?.message ?? String(error)}`));
  }

  private async run(): Promise<void> {
    try {
      for (;;) {
        const turn = this.current();
        if (!turn || !this.waiting(turn).length) return;
        const startedAt = Date.now();
        // Look again after every wake: a tool may have opened before this continuation ran.
        while (this.current() === turn && !this.port.atBoundary(turn)) {
          const remaining = startedAt + this.port.boundaryTimeoutMs - Date.now();
          if (remaining <= 0) break;
          await this.until(() => this.current() !== turn || this.port.atBoundary(turn), remaining);
        }
        if (this.current() !== turn) continue;
        const members = this.waiting(turn);
        if (!members.length) return;
        const boundary = this.port.atBoundary(turn) ? 'safe boundary' : 'timeout';
        const finished = this.toolsFinished;
        const outcome = await this.handOver(turn, members);
        this.port.log(`human message ${outcome.state} (${boundary}, ${Date.now() - startedAt}ms`
          + `${outcome.reason ? `, ${outcome.reason}` : ''})`
          + (outcome.state === 'refused' ? '; still queued' : ''));
        if (outcome.state === 'refused') {
          turn.refusals = (turn.refusals ?? 0) + 1;
          await this.until(() => this.current() !== turn || this.toolsFinished > finished);
        }
      }
    } finally { this.running = false; }
  }

  private current(): T | undefined {
    const turn = this.port.joinable();
    return turn && !turn.ended && !turn.cancellationSource && (turn.refusals ?? 0) < MAX_REFUSALS ? turn : undefined;
  }

  private audiences(turn: T): string[] {
    return [...turn.audiences, ...(turn.joined ?? []).flatMap(({ entry }) => entry.audience ?? [])];
  }

  /** Whether the running turn can take this message in, now or at its next boundary. */
  canJoin(audience: string | undefined): boolean {
    const turn = this.current();
    return Boolean(turn && this.audiences(turn).every(other => !audience || canShare(audience, other)));
  }

  /**
   * People's waiting messages, in order, that may share this turn's output. The
   * rest wait for a turn of their own. A waiting command is a boundary none overtake.
   */
  private waiting(turn: T): PendingPrompt[] {
    const members: PendingPrompt[] = [];
    const audiences = this.audiences(turn);
    for (const prompt of this.port.pending) {
      if (promptClass(prompt) === 'command') break;
      if (!prompt.afterTool || prompt.releaseGuard) continue;
      // Revoked while waiting: left for the queue, which refuses it with its own record.
      try { prompt.verifyInput?.(); } catch { continue; }
      const { audience } = prompt;
      if (audience && !audiences.every(other => canShare(audience, other))) continue;
      if (audience) audiences.push(audience);
      members.push(prompt);
    }
    return members;
  }

  private until(ready: () => boolean, timeoutMs?: number): Promise<void> {
    if (ready()) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { this.waiters.delete(check); if (timer) clearTimeout(timer); resolve(); };
      const check = () => { if (ready()) done(); };
      const timer = timeoutMs === undefined ? undefined : setTimeout(done, timeoutMs);
      timer?.unref?.();
      this.waiters.add(check);
    });
  }

  private async handOver(turn: T, members: PendingPrompt[]): Promise<JoinOutcome> {
    const { port } = this;
    const turnId = port.turnId(turn);
    // A start record must reach disk before the harness sees the message.
    // A failure here leaves the queue as it was, except for the claimed starts.
    const started: PendingPrompt[] = [];
    try {
      for (const entry of members) {
        port.store.append({
          kind: 'prompt.started', ...port.ids(), promptId: entry.promptId, turnId, source: entry.source, payload: {},
          ...feedReplyFields(entry.origin),
        });
        started.push(entry);
      }
    } catch (error) {
      for (const entry of started) port.store.withdrawStart(entry.promptId);
      throw error;
    }
    const joined = members.map(entry => {
      port.pending.splice(port.pending.indexOf(entry), 1);
      let settle!: JoinedPrompt['settle'];
      // The entry's own step in the queue follows this, so it can never be sent again meanwhile.
      entry.joining = new Promise(resolve => { settle = resolve; });
      port.sharedTurns.set(entry.promptId, turnId);
      return { entry, output: '', accepted: false, settle };
    });
    // Replies are correlated through this exact array, so it is extended in place.
    turn.promptIds.push(...members.map(entry => entry.promptId));
    if (!members.every(({ origin }) => origin?.kind === 'owner-admin-console' && origin.personalApp))
      TurnMessages.invalidateChannel(turn.promptIds);
    (turn.joined ??= []).push(...joined);
    port.changed();

    let outcome: JoinOutcome;
    try { outcome = await Promise.race([port.join(turn, members), this.unanswered(turn)]); }
    catch (error) { outcome = { state: 'uncertain', reason: (error as Error)?.message ?? String(error) }; }
    if (outcome.state === 'refused') this.giveBack(turn, joined);
    else for (const item of joined) {
      if (outcome.state === 'uncertain') {
        // It may still be in the turn, so its audience keeps counting.
        if (item.entry.audience) turn.audiences.push(item.entry.audience);
        this.close(turn, item, { outcome: 'inconclusive', stopReason: 'delivery_unconfirmed' });
        continue;
      }
      item.accepted = true;
      if (item.entry.origin?.kind === 'owner-admin-console') turn.console = true;
      if (turn.ended) this.close(turn, item, turn.ended);
    }
    port.changed();
    return outcome;
  }

  private async unanswered(turn: T): Promise<JoinOutcome> {
    const timeout = this.port.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    await this.until(() => turn.ended !== undefined, timeout);
    if (turn.ended) await this.until(() => false, Math.min(ANSWER_AFTER_TURN_MS, timeout));
    return { state: 'uncertain', reason: 'no answer' };
  }

  /** Back to the same place in the queue: it is delivered like any waiting message. */
  private giveBack(turn: T, joined: JoinedPrompt[]): void {
    const { pending, sharedTurns, store } = this.port;
    for (const item of joined) {
      const { entry } = item;
      turn.joined!.splice(turn.joined!.indexOf(item), 1);
      turn.promptIds.splice(turn.promptIds.indexOf(entry.promptId), 1);
      sharedTurns.delete(entry.promptId);
      store.withdrawStart(entry.promptId);
      const at = pending.findIndex(other => other.order > entry.order);
      pending.splice(at < 0 ? pending.length : at, 0, entry);
      entry.joining = undefined;
    }
    for (const item of joined) item.settle(undefined);
  }

  /** The turn is over: every message it took in ends with it. */
  finish(turn: T, payload: TurnCompletedPayload): void {
    turn.ended = payload;
    for (const item of [...turn.joined ?? []]) if (item.accepted) this.close(turn, item, payload);
    this.signal();
  }

  private close(turn: T, item: JoinedPrompt, payload: TurnCompletedPayload): void {
    const { entry } = item;
    const at = turn.joined!.indexOf(item);
    if (at < 0) return;
    turn.joined!.splice(at, 1);
    this.port.store.appendSafe({
      kind: 'turn.completed', ...this.port.ids(), promptId: entry.promptId, turnId: this.port.turnId(turn),
      payload, ...feedReplyFields(entry.origin),
    });
    this.port.sharedTurns.delete(entry.promptId);
    const outcome = payload.outcome === 'unknown_after_restart' ? 'inconclusive' : payload.outcome;
    const result = turnResult(true, outcome, payload.stopReason, item.output, payload.cancellationSource);
    entry.finish?.(result);
    item.settle(result);
  }
}

/** Collect the agent's text for each message known to be in the turn. */
export function recordJoinedOutput(turn: JoinableTurn | undefined, text: string): void {
  for (const item of turn?.joined ?? []) if (item.accepted) item.output += text;
}

/** The harness confirmed that this turn took in a person's message. */
export const answersJoinedMessage = (turn: JoinableTurn | undefined): boolean =>
  Boolean(turn?.joined?.some(item => item.accepted));

/**
 * Output is a quiet Feed reply only while nothing else is being answered: an
 * answer to a direct message must not disappear into a Feed card.
 */
export function outputFeedFields(turn: JoinableTurn | undefined): { feedReply?: FeedReplyOrigin; chatActivityUnverified?: true } {
  // Output of an internal turn is neither the chat's latest message nor activity in it.
  if (turn?.origin?.kind === 'self-reminder' && turn.origin.internal) return { chatActivityUnverified: true };
  const own = feedReplyFields(turn?.origin);
  return own.feedReply && turn!.joined?.some(({ entry, accepted }) => accepted &&
    feedReplyFields(entry.origin).feedReply?.statusId !== own.feedReply!.statusId) ? {} : own;
}
