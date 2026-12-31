import { queueSessionPrompt } from '../application/session-mutations.js';
import { ConversationEventStore } from './conversation-store.js';
import { privateTranscriptBlocked } from '../assistant-chat/binding.js';
import { agentDir } from '../paths.js';
import { canonicalAddress } from '../ours-address.js';
import { sessionIdentityCid } from './conversation-identity.js';
import { feedReplyFields } from './prompt-batch.js';
import type { ConversationSource, NormalizedText, ConversationSnapshot, LocalPromptCommand, PromptReceipt, SubmitPromptCommand, TurnCompletedPayload } from './conversation-types.js';
import { SessionControlError, type AgentSession, type PromptOrigin, type SubmitPromptOptions, type TurnResult } from './types.js';

/**
 * Actors that send Fleet-generated text through the paired-console route. They
 * act for a person but no person wrote the text, so it keeps ordinary queueing.
 */
export const ASSISTANT_REQUEST_ACTOR = 'assistant-on-owner-request';
export const ONBOARDING_TOUR_ACTOR = 'onboarding-tour';
const GENERATED_ACTORS = new Set<string>([ASSISTANT_REQUEST_ACTOR, ONBOARDING_TOUR_ACTOR]);

/** The admission event is the receipt. Reading it before any generation/idle
 * check lets a retry recover its original receipt even after replacement. */
export async function submitConsolePrompt(
  session: AgentSession, store: ConversationEventStore, snapshot: ConversationSnapshot,
  command: SubmitPromptCommand | LocalPromptCommand,
): Promise<PromptReceipt> {
  const local = command.source === 'local_console';
  if (local && (!command.commandId?.trim() || !command.expectedSessionGeneration?.trim()))
    throw new SessionControlError('rejected', 'Local command id and generation required.');
  const digest = ConversationEventStore.bodyDigest(command.text);
  const lookup = () => store.receiptFor(command.commandId, digest, local ? undefined : command.feedReply,
    local ? 'local_console' : 'owner_admin_console');
  const existing = lookup();
  if (existing) return existing;
  if (!store.canAdmit(command.commandId, snapshot.sessionGeneration))
    throw new SessionControlError('backend', 'Incomplete command history. Cannot rule out a previous admission.');
  if (command.expectedSessionGeneration !== undefined && command.expectedSessionGeneration !== snapshot.sessionGeneration)
    throw new SessionControlError('rejected', 'session_changed: Agent session changed.');
  if (!local && command.requireIdle && (snapshot.queueDepth > 0 || snapshot.readiness !== 'idle'))
    throw new SessionControlError('rejected', 'voice_busy: Agent is already working. Wait for the current turn.');
  // Neither text nor a command ID can supply an authenticated origin.
  await queueSessionPrompt(session, command.text, local ? {
    afterTool: true,
    origin: { kind: 'local-console', commandId: command.commandId },
  } : {
    afterTool: !GENERATED_ACTORS.has(command.actorBrowserSession),
    origin: {
      kind: 'owner-admin-console', commandId: command.commandId,
      ...(command.actorBrowserSession === 'personal-chat' && command.expectedIdentityCid ? {personalApp:true as const} : {}),
      ...(command.expectedIdentityCid ? { recipientDigest: ConversationEventStore.bodyDigest(canonicalAddress(command.expectedIdentityCid)) } : {}),
      ...(command.feedReply ? { feedReply: command.feedReply } : {}),
    },
    actor: { browserSession: command.actorBrowserSession },
  });
  const receipt = lookup();
  if (!receipt) throw new SessionControlError('backend', 'No durable admission receipt.');
  return receipt;
}

function admissionFields({ origin, actor, ownerDelivery }: SubmitPromptOptions): {
  commandId?: string; recipientDigest?: string; actor?: { browserSession?: string; externalSenderDigest?: string };
} {
  switch (origin?.kind) {
    case 'local-console': return { commandId: origin.commandId };
    case 'owner-admin-console': return { commandId: origin.commandId, recipientDigest: origin.recipientDigest, actor };
    case 'owner': if (ownerDelivery) return {
      commandId: 'owner:' + origin.requestId, actor: { externalSenderDigest: ownerDelivery.senderDigest },
    };
  }
  return {};
}

export function conversationSource(origin?: PromptOrigin): { source: ConversationSource; persistBody: boolean } {
  switch (origin?.kind) {
    case 'owner-admin-console': return { source: 'owner_admin_console', persistBody: true };
    case 'startup': return { source: 'startup', persistBody: true };
    case 'owner': return { source: 'owner_channel', persistBody: false };
    case 'stall-watchdog':
    case 'fleet-monitor': return { source: 'fleet_monitor', persistBody: false };
    case 'self-reminder': return { source: 'scheduled_loop', persistBody: false };
    default: return { source: 'local_console', persistBody: true };
  }
}

/** All tracked requests require a durable admission. External bodies only
 * supply the digest. The owner caption is for presentation, never dispatch. */
export function admitPrompt(
  store: ConversationEventStore, role: { stateDir: string; name: string }, sessionGeneration: string,
  promptId: string, text: string, queuedBehind: number, options: SubmitPromptOptions,
  block: (value: string) => NormalizedText = value => ({ type: 'text', text: value, bytes: Buffer.byteLength(value) }),
  acpSessionId?: string,
) {
  const { source, persistBody } = conversationSource(options.origin);
  const draft = {
    kind: 'prompt.admitted' as const, sessionGeneration, acpSessionId, promptId, turnId: promptId, source,
    ...(role.stateDir === agentDir(role.name) && privateTranscriptBlocked(role.name) ? { personalChat: true as const } : {}),
    ...feedReplyFields(options.origin), ...admissionFields(options),
    payload: {
      queuedBehind,
      ...(options.origin?.kind === 'owner' && options.origin.displayText !== undefined
        ? { displayText: block(options.origin.displayText) } : {}),
      ...(persistBody ? { text: block(text) }
        : { external: { digest: ConversationEventStore.bodyDigest(text), bytes: Buffer.byteLength(text) } }),
    },
  };
  if (!draft.commandId && source !== 'owner_admin_console') {
    store.appendSafe(draft);
    return;
  }
  try { store.append(draft); }
  catch (error) {
    throw new SessionControlError('backend', `conversation store cannot record the prompt: ${(error as Error).message}`);
  }
}

export function recipientGuard(directory: string, origin?: PromptOrigin) {
  if (origin?.kind !== 'owner-admin-console' || !origin.recipientDigest) return;
  return () => {
    const cid = sessionIdentityCid(directory);
    if (!cid || ConversationEventStore.bodyDigest(cid) !== origin.recipientDigest)
      throw new SessionControlError('rejected', 'identity_mismatch: recipient changed while queued.');
  };
}

/** Steering answers admission before work ends. The adapter can even report
 * the turn boundary before the steering RPC answers. Associate both facts
 * with the same managed turn, without joining its authority or Feed route. */
export class OwnerSteers {
  private readonly turns = new Map<string, Set<(payload: TurnCompletedPayload) => void>>();

  track(store: ConversationEventStore, sessionGeneration: string, promptId: string, turnId: string,
    dispatch: () => Promise<TurnResult>) {
    const ids = { sessionGeneration, promptId, turnId, source: 'owner_channel' as const };
    store.append({ kind: 'prompt.started', ...ids, payload: {} });
    let accepted = false;
    let terminal: TurnCompletedPayload | undefined;
    const finish = (payload: TurnCompletedPayload) => {
      store.appendSafe({ kind: 'turn.completed', ...ids, payload });
    };
    const close = (payload: TurnCompletedPayload) => {
      if (accepted) finish(payload);
      else terminal = payload;
    };
    const pending = this.turns.get(turnId) ?? new Set<typeof close>();
    this.turns.set(turnId, pending);
    pending.add(close);
    return dispatch().then(result => {
      if (!result.accepted || result.detail === 'startedNewTurn') {
        pending.delete(close);
        // ACP can lose the race and start untracked work with no observable
        // boundary. Never call that a success of the original turn.
        finish(result.accepted ? { outcome: 'inconclusive', stopReason: 'startedNewTurn' }
          : { outcome: 'failed', stopReason: 'steering_rejected' });
      } else {
        accepted = true;
        if (terminal) finish(terminal);
      }
      return result;
    });
  }

  complete(turnId: string, payload: TurnCompletedPayload) {
    const pending = this.turns.get(turnId);
    this.turns.delete(turnId);
    if (pending) for (const close of pending) close(payload);
  }
}

export class OwnerPromptReplay extends Error {
  constructor(readonly receipt: PromptReceipt) {
    super('This owner request was already admitted. No new prompt was sent.');
  }
}

/** Called inside the arbiter, before even an interrupt. A recovered authenticated
 * wire may rehydrate the SAME unstarted admission, never one handed to the agent. */
export function ownerRecovery(store: ConversationEventStore, generation: string, text: string, options: SubmitPromptOptions) {
  if (!options.ownerDelivery) return;
  options.ownerDelivery.verify();
  const { commandId, actor } = admissionFields(options);
  if (!commandId || !actor?.externalSenderDigest)
    throw new SessionControlError('backend', 'Cannot verify owner request history.');
  const receipt = store.receiptFor(commandId, ConversationEventStore.bodyDigest(text), undefined,
    'owner_channel', actor.externalSenderDigest);
  if (!receipt) {
    if (!store.canAdmit(commandId, generation))
      throw new SessionControlError('backend', 'Cannot verify owner request history.');
    return;
  }
  if (!store.claimOwnerRecovery(receipt, generation)) throw new OwnerPromptReplay(receipt);
  return receipt;
}

export function recoverPrompts(store: ConversationEventStore, generation: string,
  restore: (item: { promptId: string; text: string; origin: PromptOrigin }) => void) {
  for (const open of store.openPrompts()) {
    if (open.sessionGeneration === generation) continue;
    const unknown = !store.canRestore(open);
    if (!unknown && open.source === 'owner_channel' && open.commandId?.startsWith('owner:')) {
      // Only a freshly authenticated inbox recovery can supply this body.
      continue;
    }
    if (unknown || open.text === undefined) {
      store.appendSafe({
        kind: 'turn.completed', sessionGeneration: generation,
        promptId: open.promptId, turnId: open.promptId, feedReply: open.feedReply,
        payload: unknown ? { outcome: 'unknown_after_restart' }
          : { outcome: 'failed', stopReason: 'prompt-body-not-retained' },
      });
      continue;
    }
    const origin: PromptOrigin = open.source === 'owner_admin_console' && open.commandId
      ? { kind: 'owner-admin-console', commandId: open.commandId, feedReply: open.feedReply,
          recipientDigest: open.recipientDigest, personalApp: open.personalApp }
      : open.source === 'startup' ? { kind: 'startup' }
      : { kind: 'local-console', commandId: open.commandId };
    restore({ promptId: open.promptId, text: open.text, origin });
  }
}
