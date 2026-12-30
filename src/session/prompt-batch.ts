import { createHash } from 'node:crypto';

import type { ConversationSource, PendingPromptSummary } from './conversation-types.js';
import type { PromptOrigin, TurnResult } from './types.js';

/**
 * A prompt the session has admitted and not yet handed to the adapter.
 *
 * Every admitted prompt keeps its own id, ledger records and completion. What
 * changes at a turn boundary is how many of them one adapter turn carries.
 */
export interface PendingPrompt {
  promptId: string;
  text: string;
  origin?: PromptOrigin;
  source: ConversationSource;
  /** Whether the ledger already holds this body; an external body is never copied out of the queue. */
  persistBody: boolean;
  admittedAt: string;
  /** Whether the session recognised the text, at admission, as one of its own control operations. */
  command?: boolean;
  /** Set when a release takes this prompt; every member of that turn shares it. */
  released?: Promise<TurnResult>;
  /** Last-moment validity check for an isolated prompt; see `refuseAtRelease`. */
  releaseGuard?: () => boolean;
  verifyInput?: () => void;
  /** Admission order, so a message given back by a running turn regains its exact place. */
  order: number;
  /** A person's message: it joins a running turn at the next tool boundary (see HumanDelivery). */
  afterTool?: boolean;
  /** Whose conversation the answer belongs to; see `audienceOf`. */
  audience?: string;
  /** Set while a running turn holds this prompt; resolves without a result if it was given back. */
  joining?: Promise<TurnResult | undefined>;
  /** Reports the result of a joined turn without waiting for this prompt's own queue step. */
  finish?: (result: TurnResult) => void;
}

/**
 * The inventory names every waiting prompt — a client must be able to show the
 * whole queue, not a count of what it could not see. What keeps a snapshot
 * small is the body: each entry carries a short preview, not the prompt.
 */
const INVENTORY_TEXT_CHARS = 200;

/**
 * How a waiting prompt takes part in a release.
 *
 *  - `message`: something a person or a peer route submitted for the agent to
 *    read — the paired console, the owner channel, the local console, a
 *    monitor wake. Every waiting message is delivered at one boundary, in
 *    admission order, whatever its route.
 *  - `command`: a control operation the session itself supports — the native
 *    `/compact`, a command the ACP adapter advertised. It must reach the
 *    adapter as the entire prompt, so it is its own turn and a boundary
 *    between the messages before and after it. The session decides this at
 *    admission; text that merely starts with a slash is an ordinary message.
 *  - `internal`: startup, self-reminder and stall-watchdog prompts. They own
 *    their turn's lifecycle (and, for a loop, the redaction of its whole
 *    transcript), run alone, and never split the messages around them.
 */
export type PromptClass = 'message' | 'command' | 'internal';

const INTERNAL = new Set<string>(['startup', 'stall-watchdog', 'self-reminder']);

export function promptClass(prompt: Pick<PendingPrompt, 'origin' | 'command'>): PromptClass {
  if (INTERNAL.has(prompt.origin?.kind ?? 'local-console')) return 'internal';
  return prompt.command ? 'command' : 'message';
}

/** The command name a prompt invokes, when its whole text has the shape of one. */
export function commandName(text: string): string | undefined {
  return /^\/([a-z][a-z0-9_-]*)(?:\s|$)/i.exec(text.trim())?.[1];
}

export function feedReplyFields(origin?: PromptOrigin) {
  return origin?.kind === 'owner-admin-console' && origin.feedReply ? { feedReply: origin.feedReply } : {};
}

/**
 * Where a prompt's answer goes. One turn has one output, which no harness
 * divides by question, so a turn only takes in messages that may share it.
 * Undefined: a wake or startup turn, whose output is owed to nobody.
 */
export function audienceOf(origin: PromptOrigin | undefined, sender?: string): string | undefined {
  switch (origin?.kind) {
    // The whole output is sent to this one external recipient.
    case 'owner': return `messenger:${sender ?? origin.requestId}`;
    // Answered through a tool; the output itself stays private.
    case 'owner-admin-console': return origin.personalApp ? 'personal' : 'app';
    // The output is withheld from the conversation.
    case 'self-reminder': return 'reminder';
    case 'startup': case 'stall-watchdog': case 'fleet-monitor': return undefined;
    default: return 'app';
  }
}

export function canShare(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.startsWith('messenger:') || b.startsWith('messenger:')) return false;
  return !((a === 'reminder' && b === 'app') || (a === 'app' && b === 'reminder'));
}

/**
 * Detach the turn's messages in admission order. A Feed reply owns its
 * turn so its outputs cannot overlap with a direct chat admission.
 * A prompt admitted after this synchronous release belongs to the next turn.
 */
export function takeBatch(pending: PendingPrompt[], head: PendingPrompt): PendingPrompt[] {
  const members: PendingPrompt[] = [];
  // A person's message that could not join a turn for the sake of its output
  // must not end up sharing one here; the wakes around it are not held back.
  const isolated = (prompt: PendingPrompt) => members.some(member => (prompt.afterTool || member.afterTool)
    && prompt.audience && member.audience && !canShare(prompt.audience, member.audience));
  if (promptClass(head) !== 'message' || feedReplyFields(head.origin).feedReply) members.push(head);
  else {
    for (const prompt of pending) {
      const kind = promptClass(prompt);
      if (kind === 'command' || (kind === 'message' && prompt.releaseGuard) ||
          feedReplyFields(prompt.origin).feedReply) break;
      // Leave a revoked owner request for its own refusal, without losing
      // any unrelated inputs that would have shared its turn.
      if (prompt !== head && prompt.verifyInput) {
        try { prompt.verifyInput(); } catch { break; }
      }
      if (kind === 'message' && !isolated(prompt)) members.push(prompt);
    }
    if (!members.includes(head)) members.unshift(head);
  }
  for (const member of members) {
    const at = pending.indexOf(member);
    if (at >= 0) pending.splice(at, 1);
  }
  return members;
}

/**
 * The release-time fence for a guarded prompt. A prompt can wait in
 * the queue long after it was admitted; whatever it was about may have been
 * cancelled, revised or expired meanwhile, or the role may be stopping. The
 * guard answers at the one moment that matters — the prompt is about to reach
 * the model — and a refusal removes it unsent.
 *
 * The guard runs only when the session is live: an offline session fails the
 * turn without handing it to the adapter, so consuming the guard there would
 * record a dispatch that never happened. Returns the refused result, or
 * undefined when the release should proceed.
 */
export function refuseAtRelease(
  pending: PendingPrompt[], entry: PendingPrompt, online: boolean,
): TurnResult | undefined {
  if (!online) return undefined;
  if (entry.verifyInput) {
    try { entry.verifyInput(); } catch {
      const index = pending.indexOf(entry);
      if (index >= 0) pending.splice(index, 1);
      return { accepted: false, outcome: 'cancelled', succeeded: false, detail: RELEASE_GUARD_REFUSED };
    }
  }
  if (!entry.releaseGuard) return undefined;
  // Guarded turns must have their own release. Never run a guard on
  // behalf of an ordinary batched message.
  let allowed = false;
  const kind = promptClass(entry);
  if (kind === 'internal' || (kind === 'command' && entry.origin?.kind === 'owner'))
    try { allowed = entry.releaseGuard() === true; } catch { allowed = false; }
  if (allowed) return undefined;
  const at = pending.indexOf(entry);
  if (at >= 0) pending.splice(at, 1);
  return { accepted: false, outcome: 'cancelled', succeeded: false, detail: RELEASE_GUARD_REFUSED };
}

export const RELEASE_GUARD_REFUSED = 'release-guard-refused';

/** Exact, server-computed identity of one member's body inside a shared turn. */
export interface MemberBinding {
  index: number;
  of: number;
  source: ConversationSource;
  bytes: number;
  sha256: string;
}

export function memberBindings(members: ReadonlyArray<Pick<PendingPrompt, 'text' | 'origin'>>,
  sourceOf: (origin: PromptOrigin | undefined) => ConversationSource): MemberBinding[] {
  return members.map((member, at) => ({
    index: at + 1,
    of: members.length,
    source: sourceOf(member.origin),
    bytes: Buffer.byteLength(member.text),
    sha256: createHash('sha256').update(member.text).digest('hex'),
  }));
}

/** What the server asserts about a member's route; never derived from the member's text. */
export function memberAuthority(source: ConversationSource): string {
  switch (source) {
    case 'owner_admin_console':
      return 'direct owner input from the server-authenticated paired console';
    case 'owner_channel':
      return 'admitted through the authenticated Fleet owner channel';
    case 'fleet_monitor':
      return 'a Fleet monitor notification, not owner input';
    default:
      return 'local console input, not authenticated owner-console or owner-channel input';
  }
}

/** What a client may show for prompts still waiting: all of them, in order, and never an unpersisted body. */
export function pendingInventory(pending: readonly PendingPrompt[]): {
  pendingPrompts: PendingPromptSummary[]; pendingPromptCount: number;
} {
  return {
    pendingPromptCount: pending.length,
    pendingPrompts: pending.map(prompt => {
      const display = prompt.origin?.kind === 'owner' ? prompt.origin.displayText
        : prompt.persistBody ? prompt.text : undefined;
      return {
        promptId: prompt.promptId,
        source: prompt.source,
        admittedAt: prompt.admittedAt,
        bytes: Buffer.byteLength(prompt.text),
        ...(display === undefined ? {} : {
          text: display.slice(0, INVENTORY_TEXT_CHARS),
          ...(display.length > INVENTORY_TEXT_CHARS ? { textTruncated: true } : {}),
        }),
      };
    }),
  };
}

// Routing metadata only. Never prepend text to Owner bytes or grant authority
// by inspecting the contents of a prompt.
export function personalRoute(origin:PromptOrigin|undefined){
 return origin?.kind==='owner-admin-console'&&/^assistant:ap1_[0-9a-f]{32}$/.test(origin.commandId)
  ? ' · Personal chat. For text use fleet_agent_reply_text when available. Otherwise, or with attachments, use fleet_assistant_publish. Final output is private.'
  : '';
}
