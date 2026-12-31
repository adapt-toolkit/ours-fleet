import { canonicalAddress } from '../ours-address.js';
/**
 * Answering a Fleet agent's question and delivering the answer to that agent.
 *
 * 1. Commit: the answer and `delivery=pending` are stored atomically (status-store `recordAnswer`).
 * 2. Deliver: a fixed-template prompt is admitted into the author's current session through the existing
 *    idempotent browser admission. Its command ID derives from status ID + submission ID, so the session's own
 *    admission receipt deduplicates any repeated delivery. Admission is attempted only into a session whose bound
 *    identity CID equals the author CID.
 * 3. Outcome: `delivered` with the admission's prompt ID, or `not_delivered(reason)`. There is no timer, background
 *    retry or delivery at session start: only the Owner's explicit Try again repeats the delivery step, and that
 *    repeat first hits the existing receipt, so an already admitted answer is never admitted twice.
 */
import { matchesCard } from '../assistant-chat/notification-binding.js';
import type { FeedReplyOrigin } from '../session/conversation-types.js';
import { FleetError } from '../application/errors.js';
import {
  answerPrompt, findStatus, recordAnswer, setAnswerDelivery, StatusError,
  type AnswerInput, type StatusRecord,
} from './status-store.js';

export interface AnswerDeliveryPort {
  /** The identity CID currently bound to the role's managed session, or undefined when the agent no longer exists. */
  identityCid(role: string): Promise<string | undefined>;
  /**
   * Admit a prompt with the existing idempotent browser-admission path, fenced by the receiving supervisor: it admits
   * only while its own bound identity is `identityCid`. Returns the admission receipt.
   */
  submit(role: string, prompt: { commandId: string; text: string; actor: string; identityCid: string; feedReply?: FeedReplyOrigin }, verify?: () => void): Promise<{ promptId: string; commandId?: string; sessionGeneration?: string }>;
}

export { answerPrompt } from './status-store.js';

function reasonOf(error: unknown): string {
  if (error instanceof FleetError) {
    if (error.code === 'role_not_found') return 'agent removed';
    if (error.message.includes('identity_mismatch')) return 'agent identity changed';
    return `${error.code}: ${error.message}`.slice(0, 300);
  }
  return error instanceof Error ? error.message.slice(0, 300) : 'delivery failed';
}

export class StatusAnswerService {
  /** One delivery attempt per status at a time: a concurrent answer/Try again joins the attempt in flight. */
  private readonly inFlight = new Map<string, Promise<StatusRecord>>();
  constructor(private readonly port: AnswerDeliveryPort, private readonly now: () => Date = () => new Date()) {}

  /** Accept the Owner's answer (first wins), then attempt delivery once. Replaying the same submission delivers nothing new. */
  async answer(statusId: string, input: AnswerInput, actor: string, guard?: () => void): Promise<StatusRecord> {
    const card = findStatus(statusId);
    if (card?.personal && !matchesCard(card))
      throw new StatusError('forbidden', 'Personal conversation unavailable.');
    guard?.();
    const recorded = recordAnswer(statusId, input, this.now(), actor);
    if (recorded.replayed) return recorded.status;
    return this.deliver(recorded.status, actor, guard);
  }

  /** The Owner's Try again: only for an answer whose delivery is not confirmed. */
  async retry(statusId: string, actor: string, guard?: () => void): Promise<StatusRecord> {
    const status = findStatus(statusId);
    if (!status) throw new StatusError('not_found', `status ${statusId} not found`);
    if (status.personal && !matchesCard(status))
      throw new StatusError('forbidden', 'Personal conversation unavailable.');
    if (!status.answer) throw new StatusError('conflict', 'this question has no answer to deliver');
    if (status.answer.delivery.state === 'delivered') return status;
    return this.deliver(status, actor, guard);
  }

  private deliver(status: StatusRecord, actor: string, guard?: () => void): Promise<StatusRecord> {
    const running = this.inFlight.get(status.status_id);
    if (running) return running;
    const attempt = this.attempt(status, actor, guard).finally(() => this.inFlight.delete(status.status_id));
    this.inFlight.set(status.status_id, attempt);
    return attempt;
  }

  private async attempt(status: StatusRecord, actor: string, guard?: () => void): Promise<StatusRecord> {
    const answer = status.answer!;
    const commandId = answer.delivery.command_id;
    const at = () => this.now().toISOString();
    let cid: string | undefined;
    try { cid = await this.port.identityCid(status.author.role); }
    catch (error) { return setAnswerDelivery(status.status_id, answer.submission_id, { state: 'not_delivered', command_id: commandId, at: at(), reason: reasonOf(error) }); }
    // Routing uses the durable identity: a role ID reused by a different identity never receives the answer.
    if (!cid) return setAnswerDelivery(status.status_id, answer.submission_id, { state: 'not_delivered', command_id: commandId, at: at(), reason: 'agent removed' });
    if (canonicalAddress(cid) !== status.author.identity_cid)
      return setAnswerDelivery(status.status_id, answer.submission_id, { state: 'not_delivered', command_id: commandId, at: at(), reason: 'agent identity changed' });
    try {
      const verify = () => {
        guard?.();
        if (status.personal && !matchesCard(status))
          throw new FleetError('forbidden', 'Personal conversation unavailable.');
      };
      verify();
      const receipt = await this.port.submit(status.author.role, {
        commandId, text: answerPrompt(status, answer), actor: answer.delivery_actor ?? actor, identityCid: status.author.identity_cid,
        ...(answer.feed_reply ? { feedReply: { statusId: status.status_id } } : {}) }, verify);
      if (!receipt?.promptId?.trim() || (receipt.commandId !== undefined && receipt.commandId !== commandId))
        throw new FleetError('backend_failure', 'Answer admission was not confirmed.');
      return setAnswerDelivery(status.status_id, answer.submission_id, {
        state: 'delivered', command_id: commandId, at: at(), prompt_id: receipt.promptId,
        ...(receipt.sessionGeneration ? { session_generation: receipt.sessionGeneration } : {}),
      });
    } catch (error) {
      return setAnswerDelivery(status.status_id, answer.submission_id, { state: 'not_delivered', command_id: commandId, at: at(), reason: reasonOf(error) });
    }
  }
}
