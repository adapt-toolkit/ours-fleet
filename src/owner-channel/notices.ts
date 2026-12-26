import { startsNewConversation } from '../harness/registry.js';
import type { Settings } from '../session/model-settings.js';
import type { SessionSnapshot, TurnOutcome } from '../session/types.js';
import type { OwnerTaskPhase } from './tasks.js';

export type OwnerUpdatePhase = 'working' | 'approval' | 'blocked';

/**
 * The one conspicuous, stable prefix every relayed ACP live comment carries, so
 * an owner can tell at a glance exactly which messages `/comments` controls.
 * It is fleet-authored and applied after the commentary safety checks, so it can
 * never be spoofed away by model content.
 */
export const OWNER_COMMENT_LABEL = '🟡 Live update:';

/** Effective live-comment relay state of one running owner channel. */
export interface OwnerCommentsState {
  /** Live effective value for this running session. */
  enabled: boolean;
  /** The fleet.yaml `owner_channel.comments` value, restored on every restart. */
  baseline: boolean;
  /** False when this session's backend never emits ACP commentary at all. */
  supported: boolean;
}

export const ownerNotices = {
  receivedStarted: () =>
    'ℹ️ Message received. The agent has started working on this request now. '
    + 'The response will arrive in this channel when ready.',

  receivedQueued: (queuedBehind: number) =>
    `ℹ️ Message received. The agent is finishing ${queuedBehind} earlier request(s) first; `
    + 'this request will start as soon as they complete. '
    + 'The response will arrive in this channel when ready.',

  receivedInterrupting: () =>
    "ℹ️ Message received. The agent's previous task was interrupted to prioritize "
    + 'this request, and it is now working on a response. '
    + 'The response will arrive in this channel when ready.',

  /**
   * The honest answer when the agent is mid-task and pre-empting it would have
   * corrupted the conversation. Says "not started yet" rather than borrowing
   * `receivedInterrupting`'s claim that something was cancelled for this
   * request.
   */
  receivedDeferred: () =>
    'ℹ️ Message received and held. The agent is in the middle of a task that '
    + 'cannot be interrupted safely; this request starts as soon as that work '
    + 'reaches a stopping point. The response will arrive in this channel when ready.',

  status: (role: string, snapshot: SessionSnapshot) =>
    `📊 ${role} status: ${snapshot.readiness}; session is ${snapshot.alive ? 'online' : 'offline'}.`,

  interrupted: (role: string) => `🛑 Interrupt sent to ${role}'s active turn.`,
  /** The turn IS cancelled — say how, without implying the owner must retry. */
  interruptForced: (role: string) =>
    `🛑 Interrupt enforced: ${role}'s turn ignored the cancellation, so the session `
    + 'was stopped. Check its status after the automatic restart.',
  interruptFailed: (role: string) => `⚠️ Could not interrupt ${role}'s active turn.`,

  commandStarted: (command: string) =>
    `⏳ Running ${command} — the result will follow in this channel.`,

  commandOutcome: (command: string, outcome: TurnOutcome, output?: string) => {
    switch (outcome) {
      case 'completed': return `✅ ${command} completed.${output ? `\n${output}` : ''}`;
      case 'cancelled': return `🛑 ${command} was cancelled before completion.`;
      case 'refused': return `⚠️ ${command} was declined by the agent harness.`;
      case 'failed': return `⚠️ ${command} failed before completion.`;
      case 'inconclusive': return `⚠️ ${command} ended without a confirmed completion.`;
    }
  },

  modelOutcome: (command: string, error: Settings['error']): string => {
    switch (error) {
      case undefined: return ownerNotices.commandOutcome(command, 'completed');
      case 'busy': return '⚠️ This session is busy. Wait for the current turn to finish.';
      case 'stale': return '⚠️ The session changed. Check its current settings.';
      case 'unsupported': return '⚠️ That model is not available in this session. Use an exact model ID.';
      case 'unconfirmed': return ownerNotices.commandOutcome(command, 'inconclusive');
      case 'rejected': return ownerNotices.commandOutcome(command, 'refused');
      default: return '⚠️ Model settings are unavailable for this session.';
    }
  },

  commandFailed: (command: string) => `⚠️ ${command} could not be executed.`,

  commandUnsupported: (command: string, harness: string) =>
    `⚠️ ${command} is not supported on this '${harness}' session. Nothing was forwarded.`,

  restarting: (role: string, command: string, mode: 'keep' | 'fresh', harness: string) =>
    `ℹ️ ${command} accepted — restarting ${role} (${mode === 'fresh' || startsNewConversation(harness)
      ? 'new conversation requested' : 'resume requested'}). `
    + 'The channel goes quiet during the restart and resumes when the agent is back.',

  startupHandoffFailed: (role: string, identity: string) =>
    `⚠️ ${role} owner channel could not take over '${identity}' from its previous supervisor. `
    + `Recovery: send /restart to retry the supervised handoff; if this repeats, inspect the web `
    + `console or run ours-fleet logs ${role}.`,
  attachmentRejected: (reason: string) => `⚠️ Attachment rejected: ${reason}.`,
  attachmentFailed: () => '⚠️ Could not securely retrieve or admit this attachment request.',
  deliveryFailed: (role: string) => `⚠️ Could not deliver this request to ${role}.`,

  /** The labeled form of one relayed ACP live comment. */
  comment: (message: string) => `${OWNER_COMMENT_LABEL} ${message}`,

  comments: (state: OwnerCommentsState) =>
    `🟡 Live updates are ${state.enabled ? 'ON' : 'OFF'} for this session `
    + `(fleet.yaml baseline: ${state.baseline ? 'on' : 'off'}`
    + `${state.enabled === state.baseline ? '' : ', changed by /comments'}). `
    + (state.supported
      ? `They are the "${OWNER_COMMENT_LABEL}" messages sent while a request runs; `
      : 'This session never emits them, so the setting has no effect here; ')
    + 'the final answer is always delivered. A restart returns to the baseline.',

  authoredUpdate: (phase: OwnerUpdatePhase, message: string) => {
    switch (phase) {
      case 'working': return `🔄 Update: ${message}`;
      case 'approval': return `🔐 Approval needed: ${message}`;
      case 'blocked': return `🚧 Blocked: ${message}`;
    }
  },

  taskReport: (phase: OwnerTaskPhase, message: string) => {
    switch (phase) {
      case 'progress': return `🔄 Follow-up: ${message}`;
      case 'done': return `✅ Follow-up complete: ${message}`;
      case 'blocked': return `🚧 Follow-up blocked: ${message}`;
    }
  },

  relayQueued: () =>
    'ℹ️ No owner has contacted this channel yet, so this message cannot be routed. '
    + 'It stays queued and will be relayed after the first owner message arrives.',

  relayRefused: (reason: string) =>
    `⚠️ This message was not relayed to an owner: ${reason}.`,

  completedWithoutText: () => '✅ Request completed, but the agent returned no text.',

  terminal: (outcome: TurnOutcome) => {
    switch (outcome) {
      case 'completed': return '✅ Request completed.';
      case 'cancelled': return '🛑 Request was cancelled before completion.';
      case 'refused': return '⚠️ The agent declined this request.';
      case 'failed': return '⚠️ Request failed before completion.';
      case 'inconclusive': return '⚠️ Request ended without a confirmed completion.';
    }
  },

  chunk: (part: number, total: number) => `ℹ️ Response part ${part} of ${total}:\n`,
};
