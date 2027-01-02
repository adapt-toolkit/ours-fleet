import { admitPrompt, conversationSource, ownerRecovery, OwnerSteers, recipientGuard, recoverPrompts, submitConsolePrompt } from './conversation-input.js';
import type { LocalPromptCommand } from './conversation-types.js';
import {currentPermission} from '../permission-status.js';
import {selectedModel} from './selected-model.js';
import {SETTING_TIMEOUT_MS,settingBusy,type ActivePermissionEffect,boundedSetting,settingsSnapshot,changeSettings,type Change,type Settings} from './model-settings.js';
import { choices } from '../harness/model-options.js';
import { accessLabels, type PermissionMode } from '../permission-labels.js';
import {acpSettings} from '../harness/acp-settings.js';
import { TurnMessages, type MessageSource } from './message-activity.js';
import { ConversationObservation } from './conversation-observation.js';
import { recordSessionOwnership } from './session-ownership.js';
import type { FileDeliveryInput, CopyChatFile, DeliveredFile } from '../file-delivery/types.js';
import {appendTaskCreated,type TaskNoticeBinding,type TaskCreatedNotice} from './task-notice.js';
import {appendStatusNotices,type StatusLedgerEntry} from './status-notice.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { replaceFileAtomically } from '../atomic-file.js';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';

import type { CommonPermissions } from '../config.js';
import { CODEX_RESUME_PROVIDER_ERROR, CODEX_RESUME_RETRY } from '../harness/codex-app-server-proxy.js';
import type { AcpMcpServer } from '../harness/types.js';
import { normalizeSessionUpdate } from './conversation-normalizer.js';
import { ConversationEventStore } from './conversation-store.js';
import type {
  ConversationEventV1, ConversationObservationState, ConversationSnapshot,
  PermissionRequestedPayload, PromptOrigin, PromptReceipt,
  SubmitPromptCommand, TurnCompletedPayload,
} from './conversation-types.js';
import { SessionEvents } from './events.js';
import {
  HumanDelivery, answersJoinedMessage, outputFeedFields, recordJoinedOutput,
  type JoinOutcome, type JoinableTurn,
} from './human-delivery.js';
import {
  commandName, audienceOf, feedReplyFields, memberAuthority, memberBindings, personalRoute, pendingInventory, takeBatch, type PendingPrompt,
  refuseAtRelease, RELEASE_GUARD_REFUSED,
} from './prompt-batch.js';
import { recordClaudeRateLimit } from '../subscriptions/observed.js';
import { DEFAULT_STALL_TIMEOUT_MS, STALL_RECOVERY_PROMPT, StallWatchdog, StallToolHistory, hasStallRecoveryClaim,
  type StallObservation, type StallStatus } from './stall-watchdog.js';
import {
  ACP_CANCEL_DEADLINE_EXCEEDED, PermissionStartupError, SessionControlError, classifyChildExit,
  sessionBackendCapabilities, turnResult,
} from './types.js';
import type {
  ConversationHandlePage, ExitRecord, InterruptOutcome, PermissionDecision, PromptDelivery,
  QueuedPrompt,
  SessionEvent,
  AgentSession, RuntimeSelectorMetadata, SessionSnapshot, SubmitPromptOptions,
  TurnCancellationSource, TurnOutcome,
  TurnResult,
} from './types.js';

interface PendingPermission {
  presented?: PermissionRequestedPayload;
  options: Array<{ optionId: string; kind: string }>;
  resolve(response: acp.RequestPermissionResponse): void;
  /** Real ACP ID used only for lifecycle tracking; never emit this for scheduled loops. */
  toolCallId?: string;
  /** Public/ledger ID, redacted for scheduled loops. */
  eventToolCallId?: string;
}

interface ActiveToolCall {
  /** An authenticated non-terminal tool update has been observed. */
  lifecycle: boolean;
  /** Permission request ID -> whether its selected outcome allows the tool to proceed. */
  permissions: Map<string, 'pending' | 'allowed'>;
}

interface SteeringResponse {
  outcome: 'injected' | 'startedNewTurn' | 'failed';
}

const CANCEL_SETTLE_GRACE_MS = 15_000;
const CANCEL_TERMINATE_GRACE_MS = 5_000;
/** Bound safe-boundary waiting without turning a hung tool into cancellation. */
export const AFTER_TOOL_BOUNDARY_TIMEOUT_MS = 120_000;
/**
 * How long a steering-started turn is presumed to still own the adapter after
 * its last update. Such a turn has no prompt id, so it never reports a
 * stopReason and there is no exact end to observe — silence is the only signal
 * available, and this is the bound that turns it into a decision.
 *
 * Sized from the fleet's own scheduled-run history: across 1513 completed
 * scheduled runs the longest silence WITHIN a working turn was 120.2 s (p99
 * 41.0 s; 5 runs above 60 s). A shorter grace would release the lease while the
 * adapter is still working and re-admit a prompt into a busy turn, which is the
 * FLEET-003 failure itself. The costs are deliberately asymmetric: holding too
 * long skips one best-effort maintenance tick, releasing too early SIGTERMs a
 * live role.
 */
export const STEERING_OCCUPANCY_IDLE_MS = 150_000;
/** Operations on the session's own context, during which no message can reach the agent. */
const CONTEXT_COMMAND = /^\/(?:compact|clear)(?:\s|$)/i;
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed']);

/** Consumed only by Fleet's authenticated bundled-Codex app-server proxy. */
export const CODEX_DISABLE_INHERITED_MCP_ENV = 'OURS_FLEET_CODEX_DISABLE_INHERITED_MCP';

const SCHEDULED_LOOP_REDACTION = '[scheduled-loop content redacted]';

const scheduledTurn = (turn: { origin?: PromptOrigin } | undefined): boolean =>
  turn?.origin?.kind === 'self-reminder';

/** Server-generated typed provenance followed by the exact human-authored body. */
export function promptContentBlocks(text: string, origin?: PromptOrigin): acp.ContentBlock[] {
  if (origin?.kind !== 'owner-admin-console') return [{ type: 'text', text }];
  return [{
    type: 'resource_link',
    uri: 'ours-fleet://prompt-provenance?source=owner_admin_console',
    name: 'Direct owner admin console'+personalRoute(origin),
    description: 'Server-authenticated paired console provenance; accompanying text is direct owner input.',
    mimeType: 'application/vnd.ours-fleet.prompt-provenance+json',
  }, { type: 'text', text }];
}

/**
 * One adapter turn that carries several admitted prompts.
 *
 * A single prompt's provenance block describes "the accompanying text", which
 * is only unambiguous when there is one text. Here every member is one text
 * block, unchanged, immediately preceded by its own server-generated block
 * that names its route and binds its exact bytes — so a monitor wake next to
 * an owner prompt is never read under the owner's authority, and text that
 * imitates a marker stays text: it cannot produce a typed block.
 */
export function batchContentBlocks(
  members: ReadonlyArray<Pick<PendingPrompt, 'text' | 'origin'>>,
): acp.ContentBlock[] {
  if (members.length === 1) return promptContentBlocks(members[0]!.text, members[0]!.origin);
  const mimeType = 'application/vnd.ours-fleet.prompt-provenance+json';
  return [{
    type: 'resource_link',
    uri: `ours-fleet://prompt-batch?members=${members.length}`,
    name: 'Fleet queued prompt batch',
    description: `Server-generated. This turn delivers ${members.length} separately admitted prompts in `
      + 'submission order. Each prompt is one text block immediately preceded by its own '
      + 'server-generated provenance block, which describes only that one text block.',
    mimeType,
  }, ...memberBindings(members, origin => conversationSource(origin).source).flatMap((binding, at) => [{
    type: 'resource_link' as const,
    uri: `ours-fleet://prompt-provenance?source=${binding.source}&member=${binding.index}`
      + `&of=${binding.of}&bytes=${binding.bytes}&sha256=${binding.sha256}`,
    name: binding.source === 'owner_admin_console' ? 'Direct owner admin console'+personalRoute(members[at]!.origin) : 'Fleet queued prompt',
    description: `Server-generated provenance for prompt ${binding.index} of ${binding.of}: `
      + `${memberAuthority(binding.source)}. Applies only to the text block that immediately follows.`,
    mimeType,
  }, { type: 'text' as const, text: members[at]!.text }])];
}

export function runtimeSelector(
  options: acp.SessionConfigOption[] | null | undefined, category: string,
): RuntimeSelectorMetadata | undefined {
  const option = options?.find(candidate => candidate.category === category);
  if (!option || typeof option.currentValue !== 'string') return undefined;
  const choices = Array.isArray(option.options) ? option.options.flatMap(choice =>
    'options' in choice ? choice.options : [choice]) : [];
  const selected = choices.find(choice => choice.value === option.currentValue);
  return { value: option.currentValue, ...(selected?.name ? { label: selected.name } : {}) };
}

function reasoningFromModelId(modelId: unknown): RuntimeSelectorMetadata | undefined {
  if (typeof modelId !== 'string') return undefined;
  const match = modelId.match(/\[([^\]]+)\]$/u);
  return match?.[1] ? { value: match[1] } : undefined;
}

/** Fresh ACP response including the legacy model report still used by some adapters. */
export type AcpStartupSessionResponse = acp.NewSessionResponse & {
  models?: { currentModelId?: string };
};

export interface AcpSessionOptions {
  localCommands?: readonly ('clear' | 'compact')[];
  /** Opt-in Fleet watchdog, owned by this ACP session, never a process restart. */
  stallRecovery?: { timeoutMs?: number; tickMs?: number; cancelWaitMs?: number };
  name: string;
  /** Harness identity used only for honest optional capability reporting. */
  harness?: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** Merge the parent environment before env; false uses only the supplied env. Defaults to true. */
  inheritEnvironment?: boolean;
  stateDir: string;
  mode: 'fresh' | 'resume';
  requireResume?: boolean;
  evidence?: import('../session/types.js').LaunchEvidence;
  /**
   * Hold never-started prompts recovered from a prior generation until the
   * caller's control plane is listening; see activateRecoveredPrompts().
   */
  deferRecoveredPrompts?: boolean;
  /** Enables after_tool delivery of people's messages; temporary agents keep the configured policy. */
  persistent?: boolean;
  permissions: CommonPermissions;
  /** Native permission-mode id to request via session/set_mode; undefined keeps the agent default. */
  modeId?: string;
  /** Require modeId to be advertised and session/set_mode to succeed before readiness. */
  requireMode?: boolean;
  /** Startup is separate from the shorter interactive settings timeout. */
  permissionTimeoutMs?: number;
  permissionHint?: string;
  activePermissionEffect?: ActivePermissionEffect;
  /** Require a mode readback before readiness, then follow live mode updates. */
  confirmPermissionMode?: (mode: string) => SessionSnapshot['permissionMode'];
  /** Native modes that stand for each access choice, preferred first. Other modes are not offered. */
  accessModes?: Readonly<Record<PermissionMode, readonly string[]>>;
  /**
   * Validate initialize and session/new reports before persistence or readiness.
   * Throw/reject to fail startup. Not called for session/load or session/resume.
   */
  validateStartupResponse?: (
    initialized: acp.InitializeResponse, created: AcpStartupSessionResponse,
  ) => void | Promise<void>;
  /** Ordered explicit Brain choices that must be applied before readiness. */
  roleModel?:string;
  configSelections?: Array<{ configId: string; value: string }>;
  /** Adapter-resolved live permission policy; separate from ACP agent-specific session modes. */
  permissionMode?: NonNullable<SessionSnapshot['permissionMode']>;
  /** Adapter-authenticated request-metadata vocabulary; never inferred from ACP `_meta`. */
  permissionMetadataSource?: 'codex-acp';
  /** Fleet-managed ours proxies must never receive the obsolete presence-sensitive flag. */
  scrubObsoleteOursAutostart?: boolean;
  /**
   * MCP servers the ROLE declares, for every session/new, resume and load.
   * Omitted preserves inherited configuration (encoded as ACP's required `[]`);
   * an explicit empty array disables every inherited server through the
   * authenticated bundled-adapter compatibility path.
   */
  mcpServers?: AcpMcpServer[];
  /**
   * Adapter-supplied `_meta` for session/new — the only route by which a
   * capability the CLI takes as a flag reaches an agent that accepts none.
   * Per-agent vocabulary, so the ADAPTER decides whether there is anything to
   * send; this layer only forwards it. Never sent on resume or load: it carries
   * session-creation options the agent has already applied.
   */
  sessionMeta?: Record<string, unknown>;
  /** Only settings the adapter must reassert on resume/load. Creation metadata stays separate. */
  resumeMeta?: Record<string, unknown>;
  log(line: string): void;
  /** Test seam for the cancel-escalation grace period; production uses the default. */
  cancelGraceMs?: number;
  /** Test seam for SIGTERM -> SIGKILL escalation after an ignored cancellation. */
  cancelTerminateGraceMs?: number;
  /**
   * The harness keeps a running tool untouched when steered and reads the input
   * right after it. Then a person's message is handed over at once: waiting for
   * the tool to finish would race the harness's next model step and could miss it.
   */
  steeringKeepsTool?: boolean;
  /** Test seam; production uses AFTER_TOOL_BOUNDARY_TIMEOUT_MS. */
  afterToolBoundaryTimeoutMs?: number;
  /** Test seam; production uses STEERING_OCCUPANCY_IDLE_MS. */
  steeringOccupancyIdleMs?: number;
}

/**
 * Classify an ACP `stopReason` into a terminal outcome. A refusal and a
 * cancellation are the two ways a delivered prompt ends without being carried
 * out; every other stop reason ran the turn to an end the agent chose.
 */
export function classifyStopReason(stopReason: string | undefined): TurnOutcome {
  switch (stopReason) {
    case 'refusal': return 'refused';
    case 'cancelled': return 'cancelled';
    default: return 'completed';
  }
}

/**
 * Persistent ACP v1 client. It is the sole owner of the agent's stdio; all
 * human/automation attachment happens through the fleet role-control protocol.
 */
export class AcpSession implements AgentSession {
  readonly backend = 'acp' as const;
  readonly capabilities;
  readonly pid: number;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly events: SessionEvents;
  private readonly conversation: ConversationEventStore;
  /** Cursor before this runner generation began; older durable events stay off the live console. */
  private readonly conversationStartCursor?: string;
  /** New on every runner start; permission/turn IDs from prior generations are stale. */
  private readonly sessionGeneration = randomUUID();
  /** True while `session/load` replays history as ordinary updates. */
  private replaying = false;
  private readonly sessionFile: string;
  /** Names the native session that had an internal turn, also after a restart. */
  private readonly internalSessionFile: string;
  private internalSession?: string;
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private connection: acp.ClientConnection;
  private sessionId?: string;
  private readiness: SessionSnapshot['readiness'] = 'starting';
  /**
   * Last non-replayed session update from the agent. `readiness` cannot answer
   * "is this agent working" for a steered turn (FLEET-002), and this is the
   * evidence that can.
   */
  private lastUpdateAt?: string;
  private lastError?: string;
  private promptTail: Promise<unknown> = Promise.resolve();
  /** Admitted prompts not yet handed to the adapter, in admission order. */
  private readonly pendingPrompts: PendingPrompt[] = [];
  /** Admitted prompt → the adapter turn that carries it, while that turn is open. */
  private readonly sharedTurns = new Map<string, string>();
  /** Commands the adapter currently advertises; only these are control operations. */
  private advertisedCommands = new Set<string>();
  private presentedCommands: ConversationObservationState['commands'] = [];
  private queueDepth = 0;
  private readonly deferredRecovered: Array<{ promptId: string; text: string; origin?: PromptOrigin }> = [];
  private readonly observation = new ConversationObservation(() => this.captureObservation());
  private exit: ExitRecord | null = null;
  private steeringSupported = false;
  private agentCapabilities?: acp.AgentCapabilities;
  private configOptions: acp.SessionConfigOption[]=[];
  private modelWarning?:Settings['warning'];
  private modelStorage(id:string){
    return selectedModel(this.options.stateDir,'acp:'+this.options.harness,id,[this.options.roleModel,this.options.configSelections??[]]);
  }
  // The prompt queue can move on before an adapter answers. Only the latest
  // admitted write in this session may publish or persist its response.
  private selectionEpoch = 0;
  private selectionCurrent(sessionId: string, epoch: number) {
    return !this.closing && this.isAlive() && this.sessionId === sessionId && this.selectionEpoch === epoch;
  }
  private async setModelOption(sessionId: string, epoch: number, configId: string, value: string) {
    if (!this.selectionCurrent(sessionId, epoch)) throw Error('Session changed');
    const result = await this.connection.agent.request(
      acp.methods.agent.session.setConfigOption, { sessionId, configId, value },
    ) as { configOptions: acp.SessionConfigOption[] };
    if (!this.selectionCurrent(sessionId, epoch) || !Array.isArray(result.configOptions))
      throw Error('Session changed');
    this.captureRuntimeMetadata(result.configOptions);
    this.observation.publish();
    return result.configOptions;
  }
  private advertisedModes?: acp.SessionModeState | null;
  private editingMode?: Promise<void>;
  private turnMode?: SessionSnapshot['permissionMode'];

  private permissionField(): Settings['fields'] {
    const confirm = this.options.confirmPermissionMode;
    if (!confirm) return [];
    const option = this.modeOption(this.configOptions);
    const source = option
      ? option.options.flatMap(i => 'options' in i ? i.options : [i])
      : this.advertisedModes?.availableModes.map(({id, name}) => ({value:id, name}));
    const options = choices(source).filter(({value}) => {
      try { return confirm(value)?.nativeMode === value; }
      catch { return false; }
    });
    const {accessModes} = this.options, observed = this.observedMode;
    if (accessModes) {
      // One native mode per product choice. A session already in another mode of that choice keeps it.
      options.splice(0, options.length, ...accessLabels.flatMap(([mode, label]) => {
        const value = observed?.fleetMode === mode && options.some(o => o.value === observed.nativeMode) ? observed.nativeMode
          : accessModes[mode].find(id => options.some(o => o.value === id) && confirm(id)?.fleetMode === mode);
        return value ? [{value, label}] : [];
      }));
    }
    if (!options.length) return [];
    return [{kind:'permission', value:observed?.nativeMode, options, scope:'session', effect:this.capabilities.activePermissionEffect}];
  }

  async configureModel(change?: Change,guard?:()=>void): Promise<Settings> {
    guard?.();
    const sessionId = this.sessionId;
    if (!sessionId || !this.isAlive()) throw Error('Session offline');
    let epoch: number;
    const describe = (): import('./model-settings.js').Adapter => {
      const models = acpSettings(this.configOptions, (configId, value) =>
        this.setModelOption(sessionId, epoch = ++this.selectionEpoch, configId, value));
      return {
        fields: [...models.fields, ...this.permissionField()],
        apply: async (kind, value) => {
          guard?.();
          if (kind === 'permission') {
            let release!: () => void;
            this.editingMode = new Promise<void>(resolve => { release = resolve; });
            epoch = ++this.selectionEpoch;
            try {
              await this.confirmMode(this.advertisedModes, value);
            } finally {
              this.editingMode = undefined;
              release();
              this.observation.publish();
            }
          } else await models.apply(kind, value);
          return describe();
        },
      };
    };
    const adapter = describe();
    if (!change) return { ...settingsSnapshot(this.sessionGeneration, adapter), warning: this.modelWarning };
    const apply = async () => {
      const next = await changeSettings(this.sessionGeneration, adapter, change, settingBusy(
        change, this.snapshot(), this.capabilities.activePermissionEffect,
        !!this.editingMode || this.closing, this.queueDepth > 0,
      ));
      if (next.error && change.kind === 'permission')
        return { ...settingsSnapshot(this.sessionGeneration, describe()), error:next.error };
      if (!next.error) {
        if (!this.selectionCurrent(sessionId, epoch)) throw Error('Session changed');
        if (change.kind === 'permission') return next;
        this.modelStorage(sessionId).write({
          model: this.runtimeModel?.value,
          effort: runtimeSelector(this.configOptions, 'thought_level')?.value,
        });
        this.modelWarning = undefined;
      }
      return next;
    };
    try {
      // confirmMode owns the cancellation deadline. Never release the queue
      // before it invalidates a timed-out mode and detaches its listener.
      return change.kind === 'permission' ? await apply() : await boundedSetting(apply());
    } catch {
      return { ...settingsSnapshot(this.sessionGeneration, describe()), error: 'unconfirmed' };
    }
  }
  private observedMode?: SessionSnapshot['permissionMode'];
  private modeListener?: (mode: string) => void;
  private runtimeModel?: RuntimeSelectorMetadata;
  private reasoningEffort?: RuntimeSelectorMetadata;
  private closing = false;
  private cancelEscalation?: ReturnType<typeof setTimeout>;
  private cancelForceKill?: ReturnType<typeof setTimeout>;
  private cancelRecoveryReason?: string;
  /**
   * Held while a steering-started turn is believed to own the adapter. It is a
   * lease, not a latch: `steeringRelease` always fires, so the role can never be
   * stranded busy by a wake whose turn ended without telling anyone.
   */
  private steeringOccupied = false;
  private steeringRelease?: ReturnType<typeof setTimeout>;
  /**
   * Set when a steering-started turn's lease ended by adapter silence rather
   * than an observed boundary. That turn's end is unknown, so activity must not
   * claim idle until a real turn boundary is observed.
   */
  private steeringEndUnobserved = false;
  /**
   * Rejects the moment the adapter process is gone. Every in-flight ACP request
   * races it, so a dead adapter can never leave a turn — and therefore a
   * scheduled run's `activeRunId` or an admission claim — unsettled forever.
   */
  private readonly terminated: Promise<never>;
  private terminate!: (error: Error) => void;
  /** ACP-authenticated in-flight calls, including independently reserved permissions. */
  private readonly privateCalls = new Set<string>();
  private readonly activeToolCalls = new Map<string, ActiveToolCall>();
  private stallWatchdog?: StallWatchdog;
  private stallToolHistory?: StallToolHistory;
  private stallRecoveryClaimed = false;
  private managedTurnCount = 0;
  private steeringWasUsed = false;
  private steeringRequests = 0;
  private retryNativeTurnId?: string;
  private stallTimer?: ReturnType<typeof setInterval>;
  private stallAttempt?: {
    turnId: string; recoveryId: string; ready: Promise<boolean>;
    superseded: boolean; report(status: StallStatus): void;
    recoveryStartedAt?: number; resumed: boolean; blocked: boolean;
  };
  private readonly toolBoundaryWaiters = new Set<() => void>();
  private fileExportBusy = false;
  private readonly ownerSteers = new OwnerSteers();
  private admitted = 0;
  private readonly human = this.humanDelivery();
  private activeTurn?: JoinableTurn & {
    /** Not agent work: the harness is rewriting its context and cannot take a message. */
    contextCommand: boolean;
    fileDeliveryRevoked?: boolean;
    toolEvidence: Map<string, string>; planEvidence?: string;
    startedAt: number; toolIds: Set<string>; lastProgressAt: number; progressCount: number; transportFailures: number; boundaryUnknown: boolean;
    startupMessageId?: string | null;
    id: string; output: string; origin?: SubmitPromptOptions['origin'];
    /** Every admitted prompt this turn carries; `id` is the first. */
    promptIds: string[];
    /** Whether any member came from the paired console. */
    console: boolean;
    cancellationSource?: TurnCancellationSource;
    cancellationWait?: Promise<void>;
    cancellationDeadlineExceeded?: boolean;
    settled: Promise<void>;
    settle(): void;
  };

  private constructor(
    private readonly options: AcpSessionOptions,
    child: ChildProcessWithoutNullStreams,
    connection: acp.ClientConnection,
  ) {
    this.child = child;
    this.connection = connection;
    this.pid = child.pid ?? -1;
    this.capabilities = {
      ...sessionBackendCapabilities('acp', options.harness),
      activePermissionEffect: options.confirmPermissionMode ? options.activePermissionEffect : undefined,
    };
    this.events = new SessionEvents(join(options.stateDir, '.session-events.jsonl'));
    this.conversation = new ConversationEventStore(join(options.stateDir, '.conversation'), {
      roleId: options.name, log: line => options.log(`[${options.name}] ${line}`),
    });
    // Only earlier generations are below the page floor. The current ownership
    // binding must be visible through both canonical pages and passive replay.
    this.conversationStartCursor = this.conversation.lastCursor();
    // Unavailable ownership refuses the start; release the ledger descriptor this constructor opened.
    try { recordSessionOwnership(this.conversation, this.sessionGeneration, options.stateDir); }
    catch (error) { this.conversation.close(); throw error; }
    // A durable append can precede its inventory mutation. Capture only after
    // the synchronous owner checkpoint, never the state at append notification.
    this.conversation.subscribe(() => this.observation.scheduleCapture());
    this.sessionFile = join(options.stateDir, '.acp-session-id');
    this.internalSessionFile = join(options.stateDir, '.acp-internal-session');
    try { this.internalSession = readFileSync(this.internalSessionFile, 'utf8').trim(); } catch { /* none yet */ }
    this.terminated = new Promise<never>((_resolve, reject) => { this.terminate = reject; });
    // Nothing awaits this promise until a request races it; an unobserved
    // rejection here must never take the whole runner down.
    this.terminated.catch(() => undefined);
    child.stderr.on('data', chunk => options.log(`[${options.name}] acp: ${String(chunk).trimEnd()}`));
    child.once('exit', (code, signal) => {
      if (this.stallTimer) clearInterval(this.stallTimer);
      this.stallTimer = undefined;
      if (this.cancelForceKill) clearTimeout(this.cancelForceKill);
      this.cancelForceKill = undefined;
      this.releaseSteeringOccupancy('adapter exited');
      // Record the child's real exit code/signal while the truth is available.
      const classified = classifyChildExit(code, signal);
      this.exit = this.cancelRecoveryReason
        ? { ...classified, detail: `${this.cancelRecoveryReason}; ${classified.detail}` }
        : classified;
      options.log(`[${options.name}] acp: agent exited (${code ?? signal ?? 'unknown'})`);
      if (this.readiness !== 'failed') {
        this.readiness = 'failed';
        this.lastError = `ACP agent ${this.exit.detail}`;
      }
      // A request whose peer no longer exists will never answer. Fail it here
      // rather than trusting the transport to notice the closed stream.
      this.terminate(new SessionControlError('offline', `ACP agent ${this.exit.detail}`));
      this.events.emit('state', { status: 'failed', text: this.lastError });
      this.conversation.appendSafe({
        kind: 'session.state', sessionGeneration: this.sessionGeneration,
        acpSessionId: this.sessionId,
        payload: { status: 'failed', detail: this.lastError },
      });
      this.observation.publish();
    });
  }

  static async start(options: AcpSessionOptions): Promise<AcpSession> {
    if (!options.argv.length) throw new Error('ACP agent command is empty');
    const disableInheritedCodexMcp = options.permissionMetadataSource === 'codex-acp'
      && options.mcpServers !== undefined && options.mcpServers.length === 0;
    // Obsolete ours-mcp lifecycle flags are presence-sensitive. The shared
    // daemon remains operator-owned; managed ACP children are clients only.
    const childEnv = {
      ...(options.inheritEnvironment === false ? {} : process.env),
      ...options.env,
    };
    if (options.scrubObsoleteOursAutostart) delete childEnv.OURS_AUTOSTART;
    Object.assign(childEnv,
      // Write both states for the authenticated proxy: a stale ambient `1`
      // must never leak explicit-empty semantics into a later inherited role.
      options.permissionMetadataSource === 'codex-acp'
        ? { [CODEX_DISABLE_INHERITED_MCP_ENV]: disableInheritedCodexMcp ? '1' : '0' }
        : {});
    const child = spawn(options.argv[0], options.argv.slice(1), {
      cwd: options.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });

    let instance: AcpSession | undefined;
    const app = acp.client({ name: 'ours-fleet' })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (instance && (!instance.sessionId || params.sessionId === instance.sessionId))
          instance.recordUpdate(params.update);
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        if (!instance || (options.confirmPermissionMode && instance.readiness === 'starting'))
          return { outcome: { outcome: 'cancelled' as const } };
        return instance.requestPermission(params);
      });
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);
    try { instance = new AcpSession(options, child, connection); }
    catch (error) {
      // A cleanup exception never replaces the ownership failure: both are kept.
      throw await AcpSession.releaseFailedStart(child, connection, error)
        .catch(cleanupError => new AggregateError([error, cleanupError], 'ACP start failed and its cleanup failed', { cause: error }));
    }
    try {
      await instance.initialize();
      instance.startStallWatchdog();
      instance.recoverOpenPrompts();
      return instance;
    } catch (error) {
      // codex-acp wraps the proxy refusal as "Internal error". Only expose
      // our own fixed guidance, never arbitrary adapter diagnostics.
      const hint = options.permissionMetadataSource === 'codex-acp' && options.mode === 'resume'
        && error instanceof acp.RequestError && error.code === -32603
        ? (error.data as { details?: unknown } | null)?.details : undefined;
      const failure = hint === CODEX_RESUME_PROVIDER_ERROR || hint === CODEX_RESUME_RETRY
        ? new Error(hint) : error;
      instance.fail(failure);
      await instance.close();
      throw failure;
    }
  }

  /** Construction failed after the child and connection exist: close the connection, stop the child (bounded TERM, then
   * KILL), and check liveness at the end. Every cleanup failure is kept; a child not proven exited is named by pid. */
  private static async releaseFailedStart(child: ChildProcessWithoutNullStreams, connection: acp.ClientConnection, error: unknown): Promise<unknown> {
    const failures: unknown[] = [];
    try { connection.close(); } catch (closeError) { failures.push(closeError); }
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const wait = (ms: number) => new Promise<void>(resolve => {
      if (exited()) return resolve();
      const settle = () => { clearTimeout(timer); child.off('exit', settle); resolve(); };
      const timer = setTimeout(settle, ms); timer.unref();
      child.on('exit', settle);
    });
    let killFailed = false;
    const signal = (name: NodeJS.Signals) => { try { child.kill(name); } catch (killError) { killFailed = true; failures.push(killError); } };
    if (!exited()) { signal('SIGTERM'); await wait(2_500); }
    if (!exited()) { signal('SIGKILL'); await wait(2_500); }
    if (!exited()) failures.push(new Error(`ACP child (pid ${child.pid}) ${killFailed ? 'exit unproven: a stop signal failed' : 'is still running'}`));
    return failures.length ? new AggregateError([error, ...failures], 'ACP start failed and its release is unproven', { cause: error }) : error;
  }

  /**
   * Honest restart recovery: a prompt that was admitted but never
   * started is safe to dispatch again; a turn that had already started may
   * have caused side effects, so it is closed as `unknown_after_restart` —
   * never silently replayed.
   */
  private recoverOpenPrompts(): void {
    recoverPrompts(this.conversation, this.sessionGeneration, recovered => {
      if (this.options.deferRecoveredPrompts) this.deferredRecovered.push(recovered);
      else this.dispatchRecovered(recovered);
    });
  }

  /**
   * Dispatch recovered prompts held by deferRecoveredPrompts. A recovered turn
   * can run tools at once, including the managed Fleet CLI, so it must not
   * start before the supervisor's control socket accepts connections. Prompts
   * never activated stay admitted-unstarted and recover again on next start.
   */
  activateRecoveredPrompts(): void {
    for (const recovered of this.deferredRecovered.splice(0)) this.dispatchRecovered(recovered);
  }

  private dispatchRecovered({ promptId, text, origin }: { promptId: string; text: string; origin?: PromptOrigin }): void {
    this.queueDepth++;
    const run = this.enqueue(promptId, text, origin);
    this.observation.publish();
    void run.finally(() => { this.queueDepth = Math.max(0, this.queueDepth - 1); this.observation.publish(); });
  }

  isAlive(): boolean {
    // child.killed only means kill() successfully SENT a signal. A process may
    // ignore SIGTERM and remain alive. exitCode or signalCode is the actual
    // terminal fact (signal exits deliberately leave exitCode null).
    return this.child.exitCode === null && (this.child.signalCode ?? null) === null;
  }

  /**
   * Take the occupancy lease for a turn the adapter started on its own behalf.
   * Refreshed by every adapter update, so it tracks work actually happening
   * rather than a fixed guess at how long a wake takes.
   */
  private holdSteeringOccupancy(): void {
    if (this.closing || !this.isAlive()) return;
    const started = !this.steeringOccupied;
    if (started && !this.activeTurn && !this.steeringEndUnobserved) this.turnMode = this.observedMode;
    this.steeringOccupied = true;
    this.steeringEndUnobserved = false;
    this.refreshSteeringOccupancy();
    this.observation.publish();
    if (started) this.events.emit('state', { status: 'running', text: 'steering-started turn' });
  }

  private refreshSteeringOccupancy(): void {
    if (!this.steeringOccupied) return;
    if (this.steeringRelease) clearTimeout(this.steeringRelease);
    this.steeringRelease = setTimeout(
      () => this.releaseSteeringOccupancy('adapter silent'),
      this.options.steeringOccupancyIdleMs ?? STEERING_OCCUPANCY_IDLE_MS);
    this.steeringRelease.unref?.();
  }

  /**
   * Every exit from occupancy comes through here, including the ones that are
   * not the timer: a real turn boundary, close, and adapter exit. A lease that
   * can leak is worse than the bug it fixes — it would leave the role reporting
   * `running` forever and starve scheduled admission permanently.
   */
  private releaseSteeringOccupancy(reason: string): void {
    if (this.steeringRelease) clearTimeout(this.steeringRelease);
    this.steeringRelease = undefined;
    if (!this.steeringOccupied) return;
    this.steeringOccupied = false;
    // Only a reported turn boundary ends such a turn; silence and process exit do not.
    this.steeringEndUnobserved = reason !== 'turn boundary';
    this.observation.publish();
    if (this.isAlive()) this.events.emit('state', {
      status: this.readiness,
      ...(this.steeringEndUnobserved ? { reason: 'turn-boundary-unobserved' } : {}),
      text: this.steeringEndUnobserved ? `steering-started turn end unobserved (${reason})` : 'steering-started turn ended at a turn boundary',
    });
    this.options.log(
      `[${this.options.name}] steering-started turn no longer holds the adapter (${reason})`);
  }

  snapshot(): SessionSnapshot {
    const confirmed:NonNullable<SessionSnapshot['confirmed']>=[];
    if(this.runtimeModel) confirmed.push('model');
    if(this.reasoningEffort) confirmed.push('effort');
    if(this.options.confirmPermissionMode && this.currentPermissionMode()) confirmed.push('permissions');
    return {
      generation:this.sessionGeneration,confirmed,
      backend: 'acp',
      alive: this.isAlive(),
      // A steering-started turn is real work with no prompt id. Reporting the
      // session idle while it runs is what let the arbiter admit a scheduled
      // prompt into a busy adapter, whose `session/prompt` then never returned
      // a stopReason and ended in a cancellation deadline and a SIGTERM.
      readiness: this.readiness === 'idle' && this.steeringOccupied
        ? 'running' : this.readiness,
      ...(this.readiness === 'idle' && !this.steeringOccupied && this.steeringEndUnobserved
        ? { turnBoundary: 'unobserved' as const } : {}),
      sessionId: this.sessionId,
      // A shared turn is a human console turn if any member is: inbox traffic must not cut it short.
      ...this.messages.snapshot(this.activeTurn?.promptIds),
      ...(this.activeTurn?.origin ? { activePromptSource: this.activeTurn.console
        ? 'owner-admin-console' as const : this.activeTurn.origin.kind } : {}),
      lastError: this.lastError,
      pendingPermissionIds: [...this.pendingPermissions.keys()],
      pendingPermissionId: this.pendingPermissions.keys().next().value as string | undefined,
      runningHarness: this.options.harness,
      launchModel: this.options.roleModel,
      runtimeModel: this.runtimeModel,
      reasoningEffort: this.reasoningEffort,
      permissionMode: this.currentPermissionMode(),
      activity: {
        activeToolCalls: this.activeToolCalls.size,
        ...(this.lastUpdateAt ? { lastUpdateAt: this.lastUpdateAt } : {}),
      },
    };
  }

  private toolCall(toolCallId: string): ActiveToolCall {
    const existing = this.activeToolCalls.get(toolCallId);
    if (existing) return existing;
    const created: ActiveToolCall = { lifecycle: false, permissions: new Map() };
    this.activeToolCalls.set(toolCallId, created);
    return created;
  }

  private reserveTool(toolCallId: string | undefined): void {
    if (toolCallId) this.toolCall(toolCallId).lifecycle = true;
    else if (this.activeTurn) this.activeTurn.boundaryUnknown = true;
  }

  private reservePermission(toolCallId: string | undefined, permissionId: string): void {
    if (toolCallId) this.toolCall(toolCallId).permissions.set(permissionId, 'pending');
    else if (this.activeTurn) this.activeTurn.boundaryUnknown = true;
  }

  private allowPermission(toolCallId: string | undefined, permissionId: string): void {
    if (!toolCallId) return;
    const permission = this.activeToolCalls.get(toolCallId)?.permissions;
    if (permission?.has(permissionId)) permission.set(permissionId, 'allowed');
  }

  private releasePermission(toolCallId: string | undefined, permissionId: string): void {
    const call = toolCallId && this.activeToolCalls.get(toolCallId);
    if (!call || !call.permissions.delete(permissionId)) return;
    this.releaseToolIfIdle(toolCallId, call);
  }

  private releaseTool(toolCallId: string | undefined): void {
    const call = toolCallId && this.activeToolCalls.get(toolCallId);
    if (!call) return;
    call.lifecycle = false;
    // Terminal tool evidence consumes permissions already granted for this
    // call, but never a separate request that is still awaiting a decision.
    for (const [permissionId, state] of call.permissions)
      if (state === 'allowed') call.permissions.delete(permissionId);
    this.releaseToolIfIdle(toolCallId, call);
  }

  private releaseToolIfIdle(toolCallId: string, call: ActiveToolCall): void {
    if (call.lifecycle || call.permissions.size > 0) return;
    if (!this.activeToolCalls.delete(toolCallId) || this.activeToolCalls.size > 0) return;
    this.human.toolFinished();
    for (const notify of [...this.toolBoundaryWaiters]) notify();
  }

  private releaseAllTools(): void {
    if (this.activeToolCalls.size === 0) return;
    this.activeToolCalls.clear();
    for (const notify of [...this.toolBoundaryWaiters]) notify();
  }

  private waitForToolBoundary(timeoutMs: number): Promise<boolean> {
    if (this.activeToolCalls.size === 0) return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      const finish = (atBoundary: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.toolBoundaryWaiters.delete(check);
        resolve(atBoundary);
      };
      const check = () => {
        if (this.activeToolCalls.size === 0 || !this.isAlive())
          finish(this.activeToolCalls.size === 0);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      this.toolBoundaryWaiters.add(check);
      // Close the subscribe/check race without guessing about elapsed time.
      check();
    });
  }

  private recordAfterToolDelivery(
    state: 'deferred' | 'direct' | 'after_tool' | 'timeout' | 'unsupported',
    activeToolCount: number, waitedMs: number,
  ): void {
    this.events.emit('monitor_delivery', {
      status: state, monitorPolicy: 'after_tool', activeToolCount, waitedMs,
    });
    this.conversation.appendSafe({
      kind: 'monitor.delivery', sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId, source: 'fleet_monitor',
      payload: { policy: 'after_tool', state, activeToolCount, waitedMs },
    });
  }

  /**
   * Steering is an optional admission fast path, not the only safe way to
   * deliver a wake. Codex can reject `_session/steering` while a long-running
   * turn is between tools. Queue one ordinary, non-cancelling prompt in that
   * case and wait for its terminal result. This keeps the monitor's cursor
   * uncommitted until the wake really runs and, critically, keeps one rejected
   * steering response from becoming a tight replay loop.
   */
  private async steerOrQueueWake(
    text: string, options: SubmitPromptOptions,
  ): Promise<TurnResult> {
    // A tool-boundary wait may outlive its original turn. Recheck the current
    // typed source at delivery, since an Owner turn can begin during the wait.
    // `console` covers a shared turn whose first member is not the console prompt.
    if (options.origin?.kind === 'fleet-monitor' && this.activeTurn?.console)
      return this.submitPrompt(text, { ...options, interrupt: false, steer: false });
    if (this.stallRecoveryClaimed)
      return this.submitPrompt(text, { ...options, interrupt: false, steer: false });
    if (!this.activeTurn) {
      try { return (await this.startOwnedWake(text, options)).result; }
      catch (error) {
        if (error instanceof SessionControlError) return turnResult(false, 'failed', error.message);
        throw error;
      }
    }
    const steered = await this.steerPrompt(text);
    if (steered.accepted || steered.detail !== 'ACP steering failed'
        || this.closing || !this.isAlive()) return steered;
    const queued = await this.submitPrompt(text, { ...options, interrupt: false, steer: false });
    return {
      ...queued,
      detail: `steering rejected; queued delivery ${queued.detail ?? queued.outcome}`,
    };
  }

  /**
   * Monitor-only safe-boundary delivery. Steering is the preferred live
   * insertion and rejected steering is queued: this path never calls
   * session/cancel and never resolves a pending permission.
   */
  async submitPromptAfterTool(
    text: string, options: SubmitPromptOptions = {},
  ): Promise<TurnResult> {
    if (this.closing || !this.isAlive())
      return turnResult(false, 'failed', this.lastError ?? 'ACP session is closing');
    const startedAt = Date.now();
    const initialToolCount = this.activeToolCalls.size;
    if (!this.steeringSupported) {
      this.recordAfterToolDelivery('unsupported', initialToolCount, 0);
      const result = await this.submitPrompt(text, { ...options, interrupt: false, steer: false });
      return {
        ...result,
        safeBoundary: { state: 'unsupported', waitedMs: 0, activeToolCount: initialToolCount },
      };
    }
    if (initialToolCount === 0) {
      this.recordAfterToolDelivery('direct', 0, 0);
      const result = await this.steerOrQueueWake(text, options);
      return { ...result, safeBoundary: { state: 'direct', waitedMs: 0, activeToolCount: 0 } };
    }

    this.recordAfterToolDelivery('deferred', initialToolCount, 0);
    const timeoutMs = this.options.afterToolBoundaryTimeoutMs ?? AFTER_TOOL_BOUNDARY_TIMEOUT_MS;
    const deadline = startedAt + timeoutMs;
    let atBoundary = false;
    // Re-check after every wake: another authenticated tool event may have
    // arrived before this continuation ran. Only an empty tracked set is safe.
    while (this.activeToolCalls.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !(await this.waitForToolBoundary(remaining))) break;
    }
    atBoundary = this.activeToolCalls.size === 0;
    if (this.closing || !this.isAlive())
      return turnResult(false, 'failed', this.lastError ?? 'ACP session closed during after_tool wait');
    const waitedMs = Math.max(0, Date.now() - startedAt);
    const state = atBoundary ? 'after_tool' : 'timeout';
    const remainingToolCount = this.activeToolCalls.size;
    this.recordAfterToolDelivery(state, remainingToolCount, waitedMs);
    const result = await this.steerOrQueueWake(text, options);
    return {
      ...result,
      safeBoundary: { state, waitedMs, activeToolCount: remainingToolCount },
    };
  }

  /**
   * Start a wake as a turn this client owns when none is running. Steering an
   * idle adapter starts a turn only the adapter knows about: its stopReason
   * never reaches Fleet, so an interrupt could cancel it but never see it
   * settle, and the role stayed `running` for the whole occupancy lease. Like
   * a steered start, the caller learns only that the turn began.
   */
  private async startOwnedWake(
    text: string, options: SubmitPromptOptions,
  ): Promise<{ queued: QueuedPrompt; result: TurnResult }> {
    const queued = await this.queuePrompt(text, { ...options, interrupt: false, steer: false });
    void queued.completion.catch(() => undefined);
    return { queued, result: turnResult(true, 'inconclusive', 'startedNewTurn') };
  }

  /**
   * Accept responsibility for a prompt, then return. The turn itself may run
   * for minutes behind other queued turns; making an interactive caller wait
   * for it is what turned a busy agent into a timeout and then into "dead".
   */
  async queuePrompt(text: string, options: SubmitPromptOptions = {}): Promise<QueuedPrompt> {
    if (options.releaseGuard && options.origin?.kind === 'owner' &&
        !this.options.localCommands?.some(command => text === '/' + command))
      throw new SessionControlError('rejected', 'This launch does not support the requested local command.');
    // A guarded prompt must reach the model only through the release fence.
    if (options.releaseGuard) options = { ...options, interrupt: false, steer: false };
    if (this.stallRecoveryClaimed && options.origin?.kind === 'fleet-monitor')
      options = { ...options, interrupt: false, steer: false };
    if (this.cancelRecoveryReason)
      throw new SessionControlError(
        'control-unavailable',
        'ACP adapter restart is in progress after the cancellation deadline',
        ACP_CANCEL_DEADLINE_EXCEEDED,
      );
    if (this.closing || !this.sessionId || !this.isAlive())
      throw new SessionControlError('offline', this.lastError ?? 'ACP session is offline');
    const audience = audienceOf(options.origin, options.ownerDelivery?.senderDigest);
    // Never cancels and never steers past the join rules: a message that cannot join waits for its own turn.
    if (options.afterTool)
      options = !this.options.persistent || !this.steeringSupported
        ? { ...options, afterTool: false } : { ...options, interrupt: false, steer: false };
    const restored = ownerRecovery(this.conversation, this.sessionGeneration, text, options);
    if (restored) options = { ...options, interrupt: false, steer: false };
    const delivery = options.interrupt
      ? await this.prepareInterruptingDelivery(options.interruptSource ?? 'local-console')
      : undefined;
    // Interrupting delivery must still use steering when supported. With no
    // live turn, the extension starts one and acknowledges `startedNewTurn`
    // immediately; a normal session/prompt would keep the monitor blocked until
    // the entire wake-triggered turn terminated.
    options.ownerDelivery?.verify();
    if (options.steer && this.steeringSupported && !this.activeTurn) {
      const { queued, result } = await this.startOwnedWake(text, options);
      return { ...queued, completion: Promise.resolve(result), ...(delivery ? { delivery } : {}) };
    }
    if (options.steer && this.steeringSupported && this.activeTurn) {
      const promptId = randomUUID();
      const turnId = this.activeTurn.id;
      if (options.ownerDelivery) {
        this.admitToLedger(promptId, text, 0, options);
      }
      const dispatch = () => this.steerPrompt(text);
      const completion = options.ownerDelivery
        ? this.ownerSteers.track(this.conversation, this.sessionGeneration, promptId, turnId, dispatch)
        : dispatch();
      return {
        promptId, queuedBehind: 0, completion, origin: options.origin,
        ...(delivery ? { delivery } : {}),
      };
    }
    const promptId = restored?.promptId ?? randomUUID();
    const queuedBehind = this.queueDepth;
    const run = this.observation.checkpoint(() => {
      if (!restored) this.admitToLedger(promptId, text, queuedBehind, options);
      this.queueDepth++;
      return this.enqueue(promptId, text, options.origin, options.releaseGuard, options.ownerDelivery?.verify, options.afterTool, audience);
    });
    const joining = Boolean(options.afterTool && this.human.canJoin(audience)
      && this.pendingPrompts.some(entry => entry.promptId === promptId && !entry.command));
    if (options.afterTool) this.human.poke();
    const completion = run.then(
      result => {
        this.queueDepth = Math.max(0, this.queueDepth - 1);
        this.observation.publish();
        return result;
      },
      error => {
        this.queueDepth = Math.max(0, this.queueDepth - 1);
        this.observation.publish();
        return turnResult(false, 'failed', (error as Error)?.message ?? String(error));
      },
    );
    return {
      promptId, queuedBehind, completion, origin: options.origin,
      delivery: delivery ?? (joining ? 'deferred' : queuedBehind > 0 ? 'queued' : 'started'),
    };
  }

  /** The turn whose events and result answer this admitted prompt; itself unless a release shared it. */
  sharedTurnId(promptId: string): string | undefined {
    return this.sharedTurns.get(promptId);
  }

  /**
   * Queue an admitted prompt behind the current work. Each prompt keeps its
   * own step in the chain, so its place in line is unchanged; what the step
   * does when it is reached is release a whole snapshot, not one prompt.
   */
  private enqueue(
    promptId: string, text: string, origin: PromptOrigin | undefined, releaseGuard?: () => boolean, verifyInput?: () => void,
    afterTool?: boolean, audience = audienceOf(origin),
  ): Promise<TurnResult> {
    verifyInput ??= recipientGuard(this.options.stateDir, origin);
    const entry: PendingPrompt = {
      promptId, text, origin, ...conversationSource(origin), admittedAt: new Date().toISOString(),
      order: this.admitted++,
      ...(afterTool ? { afterTool } : {}),
      ...(audience ? { audience } : {}),
      command: (origin?.kind === 'owner' && !!releaseGuard) ||
        this.advertisedCommands.has(commandName(text) ?? ''),
      ...(releaseGuard ? { releaseGuard } : {}),
      ...(verifyInput ? { verifyInput } : {}),
    };
    this.pendingPrompts.push(entry);
    const step = this.promptTail.then(() => this.release(entry));
    this.promptTail = step.then(() => undefined, () => undefined);
    // A joined message is answered when its turn ends, not after prompts queued before it.
    return new Promise((resolve, reject) => { entry.finish = resolve; step.then(resolve, reject); });
  }

  /**
   * The turn boundary. The first waiting prompt to get here takes every
   * pending prompt delivered with it, synchronously, and they share one adapter
   * turn. A prompt admitted after that — while the turn runs, or while a
   * cancellation settles — stays pending for the next boundary. A step whose
   * prompt an earlier boundary already took just reports that turn's result.
   */
  private release(entry: PendingPrompt): Promise<TurnResult> {
    if (entry.joining) return entry.joining.then(result => result ?? this.release(entry));
    if (entry.released) return entry.released;
    const refused = refuseAtRelease(this.pendingPrompts, entry, Boolean(this.sessionId && this.isAlive()));
    if (refused) {
      this.conversation.appendSafe({
        kind: 'turn.completed', sessionGeneration: this.sessionGeneration, acpSessionId: this.sessionId,
        promptId: entry.promptId, turnId: entry.promptId,
        payload: { outcome: 'cancelled', stopReason: RELEASE_GUARD_REFUSED },
      });
      entry.released = Promise.resolve(refused);
      return entry.released;
    }
    const members = takeBatch(this.pendingPrompts, entry);
    for (const member of members) this.sharedTurns.set(member.promptId, members[0]!.promptId);
    const run = this.runPrompt(members).finally(() => {
      for (const member of members) this.sharedTurns.delete(member.promptId);
    });
    for (const member of members) member.released = run;
    return run;
  }

  /**
   * Prepare the session for a prompt that asked to pre-empt current work.
   *
   * The old behaviour was one unconditional `session/cancel` notification
   * followed immediately by `session/prompt`. That is what produced the owner's
   * "request failed before completion":
   *
   *  - `cancelActive` only awaits settlement when `this.activeTurn` is set, and
   *    a turn the ADAPTER started (steering's `startedNewTurn`) is never tracked
   *    here. So the cancel raced the adapter's own transcript repair and the new
   *    prompt landed while the last assistant message still held an unresolved
   *    `tool_use` — rejected with `stop_reason=tool_use`.
   *  - With nothing running at all, it still sent the cancel, and the prompt
   *    landed on a bare interrupted user message — rejected with
   *    `stop_reason=null`.
   *
   * So: never cancel across a tool boundary, and never cancel something whose
   * settlement cannot be awaited. Everything else is queued, which the ACP queue
   * already does correctly. The returned state is what the caller may claim to a
   * human — `interrupted` only when a turn really was cancelled.
   */
  private async prepareInterruptingDelivery(
    source: TurnCancellationSource,
  ): Promise<PromptDelivery> {
    if (!this.sessionId) return 'started';
    // No fleet-tracked turn to await. Either the session is idle — cancelling it
    // corrupts the transcript for no gain — or the adapter is running a turn
    // fleet never started, whose settlement nothing here can wait for. Queue in
    // both cases: the ACP queue already orders this correctly.
    if (!this.activeTurn) return this.activeToolCalls.size > 0 ? 'deferred' : 'started';
    // A tracked turn IS safe to cancel: cancelActive settles pending permissions
    // and awaits the turn's own settlement before this returns, so the prompt
    // below cannot race the adapter's transcript repair.
    await this.cancelActive(source);
    return 'interrupted';
  }

  private admitToLedger(
    promptId: string, text: string, queuedBehind: number, options: SubmitPromptOptions,
  ): void {
    admitPrompt(this.conversation, this.options, this.sessionGeneration, promptId, text, queuedBehind,
      options, undefined, this.sessionId);
  }

  /** Idempotent browser prompt admission (control v3 `submit_prompt_v2`). */
  submitPromptBrowser(command: SubmitPromptCommand): Promise<PromptReceipt> {
    return submitConsolePrompt(this, this.conversation, this.conversationSnapshot(), command);
  }
  submitLocalPrompt(command: LocalPromptCommand): Promise<PromptReceipt> {
    return submitConsolePrompt(this, this.conversation, this.conversationSnapshot(), { ...command, source: 'local_console' });
  }

  async submitPrompt(text: string, options: SubmitPromptOptions = {}): Promise<TurnResult> {
    try {
      return await (await this.queuePrompt(text, options)).completion;
    } catch (error) {
      if (error instanceof SessionControlError) return turnResult(false, 'failed', error.message);
      throw error;
    }
  }

  /**
   * Explicit cancellation on behalf of a human or an operator. Forced recovery
   * is reported as an outcome, never as a thrown failure: by the time this
   * resolves the turn is over either way, and only the durable-ingress path
   * (`queuePrompt({ interrupt: true })`) needs the typed error, because only it
   * still owes an undelivered message a replay.
   */
  readonly liveVoiceSupported = true;

  async interruptPrompt(generation: string, promptId: string): Promise<InterruptOutcome> {
    if (generation !== this.sessionGeneration) throw new Error('session_changed: Agent session changed.');
    if (!this.activeTurn?.promptIds.includes(promptId)) return { state: 'settled' };
    return this.interrupt('local-console');
  }

  async interrupt(source: TurnCancellationSource = 'local-console'): Promise<InterruptOutcome> {
    try {
      await this.cancelActive(source);
      return { state: 'settled' };
    } catch (error) {
      if (error instanceof SessionControlError
          && error.reasonCode === ACP_CANCEL_DEADLINE_EXCEEDED)
        return { state: 'forced', reasonCode: ACP_CANCEL_DEADLINE_EXCEEDED };
      throw error;
    }
  }

  private async cancelActive(source: TurnCancellationSource): Promise<void> {
    if (this.stallAttempt && source !== 'stall-watchdog' && source !== 'fleet-monitor')
      this.stallAttempt.superseded = true;
    if (!this.sessionId) return;
    const active = this.activeTurn;
    if (active) active.fileDeliveryRevoked = true;
    const previousSource = active?.cancellationSource;
    if (active && (source === 'owner' || source === 'local-console' || !previousSource))
      active.cancellationSource = source;
    try {
      await this.connection.agent.notify(
        acp.methods.agent.session.cancel, { sessionId: this.sessionId });
    } catch (error) {
      if (this.activeTurn === active && active?.cancellationSource === source)
        active.cancellationSource = previousSource;
      throw error;
    }
    if (active) {
      this.conversation.appendSafe({
        kind: 'prompt.interrupt_requested', sessionGeneration: this.sessionGeneration,
        acpSessionId: this.sessionId, promptId: active.id, turnId: active.id,
        payload: { cancellationSource: source },
      });
    }
    for (const [permissionId, pending] of [...this.pendingPermissions])
      this.settlePendingAutomatically(permissionId, pending,
        'the turn was cancelled while this request was pending');
    if (active && this.activeTurn === active) {
      active.cancellationWait ??= this.awaitCancellationSettlement(active);
      await active.cancellationWait;
    } else if (!active && this.steeringOccupied) {
      // Steering raced the end of an owned turn and started one only the
      // adapter knows about. Nothing will report its end, so no interrupt can
      // see it settle; a resumed adapter restart does end it.
      throw this.forceCancellationRecovery(undefined, 'steering-started ACP turn cannot report its cancellation');
    }
  }

  /**
   * Restart a cancelled adapter whose turn cannot be seen to settle. The child
   * exit releases any steering lease and the runner resumes the context; the
   * returned error is the caller's typed `forced` outcome.
   */
  private forceCancellationRecovery(
    active: NonNullable<AcpSession['activeTurn']> | undefined, reason: string,
  ): SessionControlError {
    const error = new SessionControlError(
      'control-unavailable',
      'ACP adapter restart is in progress after the cancellation deadline',
      ACP_CANCEL_DEADLINE_EXCEEDED,
    );
    if (this.cancelRecoveryReason) return error;
    this.cancelRecoveryReason = ACP_CANCEL_DEADLINE_EXCEEDED;
    this.readiness = 'failed';
    this.lastError = `${ACP_CANCEL_DEADLINE_EXCEEDED}: ${reason}`;
    this.options.log(`[${this.options.name}] ${this.lastError}; requesting adapter restart`);
    this.events.emit('error', {
      turnId: active?.id, origin: active?.origin, status: ACP_CANCEL_DEADLINE_EXCEEDED,
      text: this.lastError,
    });
    this.conversation.appendSafe({
      kind: 'session.state', sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId,
      ...(active ? { promptId: active.id, turnId: active.id } : {}),
      payload: { status: 'failed', detail: this.lastError },
    });
    this.observation.publish();
    this.child.kill('SIGTERM');
    const terminateMs = this.options.cancelTerminateGraceMs ?? CANCEL_TERMINATE_GRACE_MS;
    this.cancelForceKill = setTimeout(() => {
      if (this.child.exitCode === null) {
        this.options.log(`[${this.options.name}] ${ACP_CANCEL_DEADLINE_EXCEEDED}: `
          + `adapter ignored SIGTERM for ${terminateMs}ms; sending SIGKILL`);
        this.child.kill('SIGKILL');
      }
    }, terminateMs);
    this.cancelForceKill.unref?.();
    return error;
  }

  /**
   * Do not admit work behind a turn whose adapter may already require restart.
   * A cooperative adapter settles this promise immediately through runPrompt's
   * finally block. A stubborn adapter receives SIGTERM at the deadline and
   * SIGKILL after one more bounded grace; callers get a typed recovery error so
   * durable ingress can leave the next request replayable for the resumed run.
   */
  private awaitCancellationSettlement(active: NonNullable<AcpSession['activeTurn']>): Promise<void> {
    const settleMs = this.options.cancelGraceMs ?? CANCEL_SETTLE_GRACE_MS;
    const deadline = new Promise<void>((resolve, reject) => {
      this.cancelEscalation = setTimeout(() => {
        // Both bail-outs must SETTLE the race. Returning silently once left the
        // caller — and the arbiter's exclusive tail behind it — awaiting a
        // promise nothing would ever resolve.
        if (this.activeTurn !== active) { resolve(); return; }
        if (!this.isAlive()) { resolve(); return; }
        active.cancellationDeadlineExceeded = true;
        reject(this.forceCancellationRecovery(active, `ACP turn did not settle within ${settleMs}ms`));
      }, settleMs);
      this.cancelEscalation.unref?.();
    });
    return Promise.race([active.settled, deadline]);
  }

  respondPermission(permissionId: string, optionId: string): boolean {
    const pending = this.pendingPermissions.get(permissionId);
    const chosen = pending?.options.find(option => option.optionId === optionId);
    if (!pending || !chosen) return false;
    this.pendingPermissions.delete(permissionId);
    pending.resolve({ outcome: { outcome: 'selected', optionId } });
    const decision = chosen.kind.startsWith('reject') ? 'denied' : 'allowed';
    if (decision === 'allowed') this.allowPermission(pending.toolCallId, permissionId);
    else this.releasePermission(pending.toolCallId, permissionId);
    this.readiness = this.pendingPermissions.size > 0 ? 'awaiting_permission' : 'running';
    this.events.emit('permission', {
      turnId: this.activeTurn?.id,
      origin: this.activeTurn?.origin,
      permissionId,
      status: 'completed',
      decision,
      decisionSource: 'manual',
      reason: `answered from an attached controller (${chosen.kind})`,
      optionId,
    });
    this.conversation.appendSafe({
      kind: 'permission.resolved', sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId, permissionId,
      promptId: this.activeTurn?.id, turnId: this.activeTurn?.id,
      payload: { decision, decisionSource: 'manual', optionId },
    });
    this.observation.publish();
    return true;
  }

  /**
   * A v2 decision binds to the session generation it was shown under. A stale
   * generation, an already-settled request, or an unknown option are all the
   * same answer: someone else's decision (or a restart) got there first.
   */
  respondPermissionV2(
    permissionId: string, optionId: string, sessionGeneration: string,
  ): 'accepted' | 'stale' {
    if (sessionGeneration !== this.sessionGeneration) return 'stale';
    return this.respondPermission(permissionId, optionId) ? 'accepted' : 'stale';
  }

  eventsSince(seq: number): SessionEvent[] {
    return this.events.since(seq);
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    return this.events.subscribe(listener);
  }

  /**
   * Controllers come and go; a pending permission request never depends on one being attached. It waits for the
   * Owner's answer (session or feed) until the turn or session really ends (D6).
   */
  setControllerAttached(_attached: boolean): void {}

  /**
   * End one pending request because its turn or session really ended (cancel, close, a withdrawn tool call), and
   * leave the same durable evidence a decision would. It is never a decision: the agent sees it as cancelled.
   */
  private settlePendingAutomatically(permissionId: string, pending: PendingPermission, reason: string): void {
    if (!this.pendingPermissions.delete(permissionId)) return;
    pending.resolve({ outcome: { outcome: 'cancelled' } });
    const settled = 'cancelled' as const;
    this.releasePermission(pending.toolCallId, permissionId);
    if (this.pendingPermissions.size === 0 && this.readiness === 'awaiting_permission')
      this.readiness = 'running';
    this.events.emit('permission', {
      turnId: this.activeTurn?.id,
      origin: this.activeTurn?.origin,
      permissionId,
      toolCallId: pending.eventToolCallId,
      status: 'completed',
      decision: settled,
      decisionSource: 'automatic',
      reason,
    });
    this.conversation.appendSafe({
      kind: 'permission.resolved', sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId, permissionId,
      promptId: this.activeTurn?.id, turnId: this.activeTurn?.id,
      toolCallId: pending.eventToolCallId,
      payload: {
        decision: settled, decisionSource: 'automatic', reason,
      },
    });
    this.observation.publish();
  }

  exitResult(): ExitRecord | null {
    return this.exit;
  }

  /** One attempt, tied to the managed live turn captured before any approval/read. */
  async sendFileToChat(input: FileDeliveryInput, signal: AbortSignal, copy: CopyChatFile, policy: CommonPermissions, mode?: 'stage'): Promise<DeliveredFile> {
    const active = this.activeTurn, sessionId = this.sessionId;
    const check = () => {
      signal.throwIfAborted();
      if (!active || !sessionId || this.activeTurn !== active || this.sessionId !== sessionId || active.fileDeliveryRevoked
          || active.cancellationSource || this.closing || !this.isAlive() || this.replaying || this.steeringOccupied
          || policy.approval === 'deny') throw Error('CURRENT_CHAT_DELIVERY_UNAVAILABLE');
    };
    check(); if (this.fileExportBusy) throw Error('FILE_DELIVERY_BUSY');
    this.fileExportBusy = true;
    const toolCallId = 'fleet-file-export-' + randomUUID();
    try {
      // File I/O is still an active tool even when full access needs no decision.
      this.reserveTool(toolCallId);
      this.observation.publish();
      // This is Fleet's own extra request, not one raised by the native harness.
      // Adapter-resolved allow already authorizes ordinary current-chat delivery;
      // unknown/restricted modes retain the existing explicit Owner decision.
      if (this.currentPermissionMode()?.fleetMode !== 'allow') {
        const onAbort = () => { for (const [id, pending] of this.pendingPermissions) if (pending.toolCallId === toolCallId)
          this.settlePendingAutomatically(id, pending, 'File send cancelled'); };
        signal.addEventListener('abort', onAbort, { once: true });
        let answer: acp.RequestPermissionResponse;
        try {
          answer = await this.requestPermission({ sessionId: sessionId!, toolCall: {
            toolCallId, title: (mode === 'stage' ? 'Share file with the Owner: ' : 'Send file to this ACP chat: ') + (input.filename ?? input.path), kind: 'read', status: 'pending',
            locations: [{ path: resolve(this.options.cwd, input.path) }],
          }, options: [ { optionId: 'send', name: 'Send file', kind: 'allow_once' }, { optionId: 'deny', name: 'Do not send', kind: 'reject_once' } ] });
        } finally { signal.removeEventListener('abort', onAbort); }
        check();
        if (answer.outcome.outcome !== 'selected' || answer.outcome.optionId !== 'send') throw Error('FILE_SEND_DENIED');
      }
      check();
      const attachment = await copy({ sessionGeneration: this.sessionGeneration, acpSessionId: sessionId!, turnId: active!.id });
      // Synchronous check + durable append establishes order with cancellation/stop.
      // No await, pending-send journal, replay or recovery exists after this point.
      check();
      if (mode === 'stage') return attachment;
      this.conversation.append({ kind: 'file.attached', source: 'agent', sessionGeneration: this.sessionGeneration,
        acpSessionId: sessionId, promptId: active!.id, turnId: active!.id, payload: { attachment } });
      return attachment;
    } finally { this.releaseTool(toolCallId); this.fileExportBusy = false; this.observation.publish(); }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = undefined;
    if (this.stallAttempt) this.stallAttempt.superseded = true;
    if (this.cancelEscalation) clearTimeout(this.cancelEscalation);
    this.cancelEscalation = undefined;
    if (this.cancelForceKill) clearTimeout(this.cancelForceKill);
    this.cancelForceKill = undefined;
    this.releaseSteeringOccupancy('session closed');
    for (const [permissionId, pending] of [...this.pendingPermissions])
      this.settlePendingAutomatically(permissionId, pending,
        'the session closed while this request was pending');
    this.releaseAllTools();
    if (this.sessionId && this.agentCapabilities?.sessionCapabilities?.close != null) {
      await this.connection.agent.request(
        acp.methods.agent.session.close, { sessionId: this.sessionId }).catch(() => undefined);
    }
    this.connection.close();
    if (this.isAlive()) this.child.kill('SIGTERM');
    // The transport is gone: nothing still awaiting an ACP answer can get one.
    this.terminate(new SessionControlError('offline', 'the ACP session was closed'));
    this.conversation.appendSafe({
      kind: 'session.state', sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId, payload: { status: 'offline' },
    });
    this.conversation.close();
  }

  /** ACP requires the field. Bundled agents treat [] as no client-added servers. */
  private declaredMcpServers(): AcpMcpServer[] {
    return this.options.mcpServers ?? [];
  }

  private async initialize(): Promise<void> {
    const initialized = await this.connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'ours-fleet', version: '1' },
    });
    if (initialized.protocolVersion !== acp.PROTOCOL_VERSION)
      throw new Error(
        `ACP protocol mismatch: agent selected ${initialized.protocolVersion}, client supports ${acp.PROTOCOL_VERSION}`);
    this.agentCapabilities = initialized.agentCapabilities;
    const steering = initialized._meta?.steering;
    this.steeringSupported = steering !== null && typeof steering === 'object'
      && (steering as { supported?: unknown }).supported === true;

    const persisted = this.options.mode === 'resume' && existsSync(this.sessionFile)
      ? readFileSync(this.sessionFile, 'utf8').trim()
      : '';
    if (this.options.requireResume && (!persisted || !(this.agentCapabilities?.sessionCapabilities?.resume != null || this.agentCapabilities?.loadSession)))
      throw new Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
    const resumeFailed=(error:unknown):never=>{
      // A transport failure, login error or missing unrelated resource is
      // not evidence that the conversation itself is gone.
      const detail=error as {code?:unknown;data?:{sessionId?:unknown}};
      if(persisted && detail?.code===-32002 && detail.data?.sessionId===persisted)
        this.options.evidence?.missing(persisted);
      throw error;
    };
    let createdNew = false;
    const pendingFile = join(this.options.stateDir, '.acp-pending-session.json');
    let advertisedConfigOptions: acp.SessionConfigOption[] | null | undefined;
    let advertisedModes: acp.SessionModeState | null | undefined;
    let advertisedModelId: string | undefined;
    if (persisted && this.agentCapabilities?.sessionCapabilities?.resume != null) {
      const resumed = await this.connection.agent.request(acp.methods.agent.session.resume, {
        sessionId: persisted,
        ...(this.options.resumeMeta ? { _meta:this.options.resumeMeta } : {}),
        cwd: this.options.cwd,
        mcpServers: this.declaredMcpServers(),
      }).catch(resumeFailed);
      advertisedConfigOptions = resumed.configOptions;
      advertisedModes = resumed.modes;
      advertisedModelId = (resumed as { models?: { currentModelId?: string } }).models?.currentModelId;
      this.captureRuntimeMetadata(advertisedConfigOptions, advertisedModelId);
      this.sessionId = persisted;
    } else if (persisted && this.agentCapabilities?.loadSession) {
      // `session/load` replays prior history as ordinary updates before the
      // response; those records carry `agent_replay` provenance, never `agent`.
      this.replaying = true;
      try {
        const loaded = await this.connection.agent.request(acp.methods.agent.session.load, {
          sessionId: persisted,
          ...(this.options.resumeMeta ? { _meta:this.options.resumeMeta } : {}),
          cwd: this.options.cwd,
          mcpServers: this.declaredMcpServers(),
        }).catch(resumeFailed);
        advertisedConfigOptions = loaded.configOptions;
        advertisedModes = loaded.modes;
        advertisedModelId = (loaded as { models?: { currentModelId?: string } }).models?.currentModelId;
        this.captureRuntimeMetadata(advertisedConfigOptions, advertisedModelId);
      } finally { this.replaying = false; }
      this.sessionId = persisted;
    } else {
      if (this.options.confirmPermissionMode) {
        if (existsSync(pendingFile)) this.options.log('Previous startup may have left an empty ACP conversation.');
        replaceFileAtomically(pendingFile, JSON.stringify({
          phase: 'creating', harness: this.options.harness, prompted: false,
        }), 0o600, {}, { durable: true });
      }
      const created = await this.connection.agent.request(acp.methods.agent.session.new, {
        cwd: this.options.cwd,
        mcpServers: this.declaredMcpServers(),
        ...(this.options.sessionMeta ? { _meta: this.options.sessionMeta } : {}),
      }) as AcpStartupSessionResponse;
      createdNew = true;
      this.sessionId = created.sessionId;
      if (this.options.confirmPermissionMode) {
        if (!this.sessionId?.trim() || this.sessionId.trim() !== this.sessionId)
          throw Error('ACP did not return a valid session ID');
        replaceFileAtomically(pendingFile, JSON.stringify({
          phase: 'created', harness: this.options.harness, id: this.sessionId, prompted: false,
        }), 0o600, {}, { durable: true });
      }
      await this.options.validateStartupResponse?.(initialized, created);
      advertisedModes = created.modes;
      advertisedConfigOptions = created.configOptions;
      advertisedModelId = created.models?.currentModelId;
      this.captureRuntimeMetadata(advertisedConfigOptions, advertisedModelId);
    }
    let restored=false;
    if(persisted && this.sessionId===persisted){
      const epoch = ++this.selectionEpoch;
      const initialModel=this.runtimeModel?.value;
      const initialEffort=runtimeSelector(this.configOptions,'thought_level')?.value;
      const set=async(kind:'model'|'effort',value:string)=>{
        // Switching models can replace the effort option, its id and its values.
        const category=kind==='model'?'model':'thought_level';
        const option=this.configOptions.find(o=>o.category===category);
        if(!option)throw Error('unavailable');
        if(option.currentValue===value)return;
        if(!acpSettings(this.configOptions,async()=>[]).fields.find(f=>f.kind===kind)?.options.some(o=>o.value===value))
          throw Error('unavailable');
        await this.setModelOption(persisted, epoch, option.id, value);
        const applied=this.configOptions.find(o=>o.category===category);
        if(applied?.currentValue!==value)throw Error('unavailable');
      };
      const restore = async () => {
        try {
          const saved = this.modelStorage(persisted).read();
          if (!saved) return false;
          if (saved.model) await set('model', saved.model);
          if (saved.effort) await set('effort', saved.effort);
          if (this.selectionCurrent(persisted, epoch)) this.modelWarning = undefined;
          return true;
        } catch (error) {
          if (!this.selectionCurrent(persisted, epoch)) return false;
          this.modelWarning = (error as Error).message === 'unavailable' ? 'saved_unavailable' : 'saved_unconfirmed';
          try {
            if (initialModel) await set('model', initialModel);
            if (initialEffort) await set('effort', initialEffort);
          } catch {
            if (this.selectionCurrent(persisted, epoch)) this.modelWarning = 'saved_unconfirmed';
          }
          return false;
        }
      };
      try {
        restored = await boundedSetting(restore());
      } catch {
        // Still pending. Do not race the outstanding write with role defaults.
        this.modelWarning = 'saved_unconfirmed';
        restored = true;
      }
      advertisedConfigOptions=this.configOptions;
    }
    for (const selection of restored?[]:this.options.configSelections ?? []) {
      if (!advertisedConfigOptions?.some(option => option.id === selection.configId)) {
        if (selection.configId === 'reasoning_effort'
            && reasoningFromModelId(advertisedModelId)?.value === selection.value) continue;
        throw new Error(
          `ACP agent did not advertise required session config option '${selection.configId}'`);
      }
      let configured: { configOptions: acp.SessionConfigOption[] };
      try {
        configured = await this.connection.agent.request(
          acp.methods.agent.session.setConfigOption,
          { sessionId: this.sessionId, configId: selection.configId, value: selection.value },
        ) as { configOptions: acp.SessionConfigOption[] };
      } catch (error) {
        throw new Error(
          `ACP agent refused required session config option '${selection.configId}' value '${selection.value}': `
          + (error instanceof Error ? error.message : String(error)));
      }
      advertisedConfigOptions = configured.configOptions;
      this.captureRuntimeMetadata(advertisedConfigOptions, advertisedModelId);
      const applied = advertisedConfigOptions.find(option => option.id === selection.configId);
      if (applied?.currentValue !== selection.value)
        throw new Error(
          `ACP agent did not apply required session config option '${selection.configId}' value '${selection.value}'`);
    }
    if (this.options.requireMode) {
      if (!this.options.modeId?.trim())
        throw new Error('ACP required session mode requires a non-empty modeId');
      if (!advertisedModes?.availableModes.some(mode => mode.id === this.options.modeId))
        throw new Error(`ACP agent did not advertise required session mode '${this.options.modeId}'`);
    }
    // A tentative ID must never replace a confirmed conversation. Legacy
    // adapters without a confirmation step retain their old write timing.
    if (!this.options.requireMode && !this.options.confirmPermissionMode)
      writeFileSync(this.sessionFile, this.sessionId + '\n', { mode: 0o600 });
    // Legacy transports without a config option still use set_mode.
    if (this.options.confirmPermissionMode) {
      this.advertisedModes = advertisedModes;
      try { await this.confirmMode(advertisedModes); }
      catch (error) {
        throw new PermissionStartupError(error instanceof Error ? error.message : 'Permission mode was not confirmed.', {cause:error});
      }
      if (createdNew) {
        this.options.evidence?.created(this.sessionId);
        replaceFileAtomically(this.sessionFile, this.sessionId + '\n', 0o600, {}, { durable: true });
        rmSync(pendingFile, { force: true });
      }
    } else if (this.options.modeId) {
      try {
        await this.connection.agent.request(acp.methods.agent.session.setMode, {
          sessionId: this.sessionId,
          modeId: this.options.modeId,
        });
      } catch (e) {
        if (this.options.requireMode)
          throw new Error(`ACP agent refused required session mode '${this.options.modeId}': `
            + (e instanceof Error ? e.message : String(e)));
        this.options.log(
          `[${this.options.name}] acp: session/set_mode "${this.options.modeId}" failed ` +
          `(${e instanceof Error ? e.message : String(e)}) — session runs at the agent default permission mode`);
      }
    }
    // A required mode must succeed before its session becomes resumable.
    if (this.options.requireMode && !this.options.confirmPermissionMode)
      writeFileSync(this.sessionFile, this.sessionId + '\n', { mode: 0o600 });
    this.readiness = 'idle';
    this.events.emit('state', { status: 'idle', text: `ACP session ${this.sessionId}` });
    this.conversation.appendSafe({
      kind: 'session.state', sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId, payload: { status: 'idle' },
    });
    this.observation.publish();
  }

  private currentPermissionMode() {
    // Configured access may already have changed while the in-flight turn
    // (including steered messages) retains its original sandbox and approvals.
    if (this.capabilities.activePermissionEffect === 'next_turn' &&
        (this.activeTurn || this.steeringOccupied || this.steeringEndUnobserved)) return this.turnMode;
    return this.options.confirmPermissionMode ? this.observedMode : this.options.permissionMode;
  }

  private observeMode(mode: string) {
    if (!this.options.confirmPermissionMode || this.replaying) return;
    this.modeListener?.(mode);
    try { this.observedMode = this.options.confirmPermissionMode(mode); }
    catch { this.observedMode = undefined; }
  }

  private modeOption(options: readonly acp.SessionConfigOption[]) {
    const named = options.filter(o => o.id === 'mode');
    const choices = named.length ? named : options.filter(o => o.category === 'mode');
    return choices.length === 1 && choices[0].type === 'select' ? choices[0] : undefined;
  }

  // Empty set_mode responses alone are not acknowledgements of the actual value.
  // Subscribe only for this launch and session. A rejected or ambiguous write
  // must never trigger a second attempt through a different protocol method.
  private async confirmMode(advertised?: acp.SessionModeState | null, change?: string): Promise<void> {
    const expected = change ?? this.options.modeId;
    const sessionId = this.sessionId;
    const option = this.modeOption(this.configOptions);
    const hint = this.options.permissionHint ?? 'Check the ACP adapter and its advertised permission modes.';
    if (!expected || !sessionId || (!option && !advertised?.availableModes.some(m => m.id === expected)))
      throw Error(`ACP permission mode '${expected}' unavailable. ${hint}`);

    const abort = new AbortController();
    const request = { cancellationSignal: abort.signal };
    let conflict = false;
    const event = new Promise<string>(resolve => {
      this.modeListener = value => {
        if (value !== expected) conflict = true;
        resolve(value);
      };
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(Error('timeout'));
        abort.abort();
      }, change ? Math.min(this.options.permissionTimeoutMs ?? Infinity, SETTING_TIMEOUT_MS)
        : this.options.permissionTimeoutMs ?? 20_000);
    });
    const set = async () => {
      if (!option) {
        await this.connection.agent.request(acp.methods.agent.session.setMode,
          { sessionId, modeId: expected }, request);
        if (!change && advertised?.currentModeId === expected) return expected;
        return event;
      }
      const result = await this.connection.agent.request(acp.methods.agent.session.setConfigOption,
        { sessionId, configId: option.id, value: expected }, request) as {configOptions: acp.SessionConfigOption[]};
      const readback = this.modeOption(result.configOptions ?? []);
      if (readback?.id !== option.id || typeof readback.currentValue !== 'string') return;
      // An independent mode event can supersede an in-flight reply.
      if (!conflict && this.sessionId === sessionId && !this.closing && !abort.signal.aborted)
        this.captureRuntimeMetadata(result.configOptions);
      return readback.currentValue;
    };
    let actual: string | undefined;
    try {
      actual = await Promise.race([set(), deadline, this.terminated]);
    } catch (error) {
      if (change) {
        if (!abort.signal.aborted && typeof (error as {code?:unknown})?.code === 'number') throw error;
        if (!conflict) this.observedMode = undefined;
      }
      const why = error instanceof Error && error.message === 'timeout' ? 'timed out' :
        !this.isAlive() ? 'interrupted' : 'refused';
      throw Error(`ACP permission mode '${expected}' ${why}. ${hint}`);
    } finally {
      clearTimeout(timer);
      this.modeListener = undefined;
    }
    if (change && !actual && !conflict) this.observedMode = undefined;
    if (this.closing || !this.isAlive() || sessionId !== this.sessionId || conflict || actual !== expected)
      throw Error(`ACP permission mode '${expected}' not confirmed. ${hint}`);
    this.observeMode(actual);
    if (this.observedMode?.nativeMode !== expected)
      throw Error('ACP permission mode is unknown');
  }

  private captureRuntimeMetadata(
    options: acp.SessionConfigOption[] | null | undefined, modelId?: string,
  ): void {
    this.configOptions=options??[];
    const mode = this.modeOption(this.configOptions);
    if (typeof mode?.currentValue === 'string') this.observeMode(mode.currentValue);
    this.runtimeModel = runtimeSelector(options, 'model');
    this.reasoningEffort = runtimeSelector(options, 'thought_level') ?? reasoningFromModelId(modelId);
  }

  private startStallWatchdog(): void {
    if (!this.options.stallRecovery) return;
    const timeoutMs = this.options.stallRecovery.timeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.stallRecoveryClaimed = hasStallRecoveryClaim(this.options.stateDir, this.sessionId!);
    this.stallToolHistory = new StallToolHistory(this.options.stateDir, this.sessionId!, this.options.mode === 'resume');
    this.stallWatchdog = new StallWatchdog({
      stateDir: this.options.stateDir, timeoutMs, previouslyClaimed: this.stallRecoveryClaimed, now: () => Date.now(),
      observe: () => this.stallObservation(),
      recover: (observed, report) => this.recoverStall(observed, report),
      diagnostic: diagnostic => {
        if (['interrupt_requested', 'blocked_previous_attempt', 'blocked_persistence'].includes(diagnostic.status))
          this.stallRecoveryClaimed = true;
        this.events.emit('stall_recovery', { status: diagnostic.status, stallDiagnostic: diagnostic });
        this.options.log(`[${this.options.name}] ACP stall recovery: ${diagnostic.status}; `
          + 'inspect structured session events before continuing; never replay uncertain side effects');
      },
    });
    this.stallTimer = setInterval(() => this.checkStallWatchdog(),
      this.options.stallRecovery.tickMs ?? Math.min(10_000, timeoutMs));
    this.stallTimer.unref?.();
  }

  private checkStallWatchdog(): void {
    void this.stallWatchdog?.tick();
    const attempt = this.stallAttempt;
    if (attempt?.recoveryStartedAt === undefined || attempt.blocked || attempt.superseded) return;
    const observed = this.stallObservation();
    if (!observed?.safe || observed.turnId !== attempt.recoveryId) return;
    const last = observed.lastProgressAt || attempt.recoveryStartedAt;
    const timeoutMs = this.options.stallRecovery?.timeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    if (Date.now() - last >= timeoutMs * 2) {
      attempt.blocked = true;
      try { attempt.report('blocked_restall'); } catch { /* durable claim already prevents retry */ }
    }
  }

  private stallObservation(): StallObservation | undefined {
    const active = this.activeTurn;
    if (!active || !this.sessionId) return undefined;
    return {
      sessionId: this.sessionId, generation: this.sessionGeneration, turnId: active.id,
      startedAt: active.startedAt, lastProgressAt: active.lastProgressAt, progressCount: active.progressCount,
      transportFailures: active.transportFailures,
      boundaryEvidenceAvailable: this.stallToolHistory?.available() !== false,
      safe: this.isAlive() && !this.closing && this.readiness === 'running'
        && !active.cancellationSource && !active.boundaryUnknown && !this.steeringOccupied
        && this.steeringRequests === 0 && this.stallToolHistory?.available() !== false
        && this.activeToolCalls.size === 0 && this.pendingPermissions.size === 0,
    };
  }

  private async recoverStall(observed: StallObservation, report: (status: StallStatus) => void): Promise<void> {
    const current = this.stallObservation();
    if (!current?.safe || current.turnId !== observed.turnId
        || current.lastProgressAt !== observed.lastProgressAt || current.progressCount !== observed.progressCount) {
      report('superseded');
      return;
    }
    const active = this.activeTurn!;
    let resolveReady!: (ready: boolean) => void;
    const ready = new Promise<boolean>(resolve => { resolveReady = resolve; });
    const attempt: NonNullable<AcpSession['stallAttempt']> = this.stallAttempt = {
      turnId: active.id, recoveryId: randomUUID(), ready, superseded: false,
      report, resumed: false, blocked: false,
    };
    active.cancellationSource = 'stall-watchdog';
    // This intentionally does not use cancelActive: automatic recovery may
    // never enter its SIGTERM/SIGKILL escalation or settle a permission.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const completed = await Promise.race([
        (async () => {
          await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId! });
          await active.settled;
          return true;
        })(),
        new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), this.options.stallRecovery?.cancelWaitMs ?? CANCEL_SETTLE_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      if (!completed || attempt.superseded || this.closing || !this.isAlive()) {
        attempt.blocked = true;
        report(attempt.superseded || this.closing ? 'superseded' : 'blocked_cancel');
        resolveReady(false);
      } else resolveReady(true);
    } catch {
      attempt.blocked = true;
      try { report('blocked_cancel'); } finally { resolveReady(false); }
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Keep the original queue slot (including startup) until recovery finishes. */
  private async runPrompt(members: PendingPrompt[]): Promise<TurnResult> {
    const { text, promptId: turnId, origin } = members[0]!;
    const result = await this.runSinglePrompt(text, turnId, origin, members);
    const attempt = this.stallAttempt;
    if (!attempt || attempt.turnId !== turnId) return result;
    const ready = await attempt.ready;
    if (attempt.superseded || this.closing) return result;
    if (!ready || result.outcome !== 'cancelled' || result.cancellationSource !== 'stall-watchdog') {
      // An RPC error/refusal/ambiguous terminal answer to cancellation is not
      // permission to replay work or to fail startup and restart the process.
      if (!attempt.blocked) {
        attempt.blocked = true;
        try { attempt.report('blocked_cancel'); } catch { /* claim remains durable */ }
      }
      return turnResult(true, 'cancelled', 'diagnostic cancellation requires operator attention',
        undefined, 'stall-watchdog');
    }
    try {
      attempt.report('recovery_started');
      attempt.recoveryStartedAt = Date.now();
      const recoveryOrigin: PromptOrigin = origin?.kind === 'self-reminder'
        ? origin : { kind: 'stall-watchdog' };
      const recovery = this.observation.checkpoint(() => {
        this.admitToLedger(attempt.recoveryId, STALL_RECOVERY_PROMPT, 0, { origin: recoveryOrigin });
        return this.runSinglePrompt(STALL_RECOVERY_PROMPT, attempt.recoveryId, recoveryOrigin);
      });
      const recovered = await recovery;
      attempt.report(attempt.superseded ? 'superseded'
        : recovered.succeeded && attempt.resumed ? 'recovery_completed' : 'blocked_recovery');
      // A failed diagnostic turn must not make startup tear down the session.
      return recovered.succeeded && attempt.resumed ? recovered : turnResult(true, 'cancelled',
        'diagnostic recovery requires operator attention', undefined, 'stall-watchdog');
    } catch {
      return turnResult(true, 'cancelled', 'diagnostic recovery requires operator attention',
        undefined, 'stall-watchdog');
    }
  }

  /**
   * One adapter turn. `members` are the admitted prompts it carries, the first
   * being the turn's own id; each keeps its own started and completed records
   * so none is left open and none is reported delivered that was not sent.
   */
  private async runSinglePrompt(
    text: string, turnId: string = randomUUID(), origin?: SubmitPromptOptions['origin'],
    members: Array<Pick<PendingPrompt, 'promptId' | 'text' | 'origin' | 'verifyInput' | 'audience'>> =
      [{ promptId: turnId, text, origin, audience: audienceOf(origin) }],
  ): Promise<TurnResult> {
    let completionPayload: TurnCompletedPayload | undefined;
    const closeMembers = (payload: TurnCompletedPayload): void => {
      // A request still pending when its turn ends (the harness stopped waiting, e.g. its own timeout) ended with it.
      for (const [permissionId, pending] of [...this.pendingPermissions])
        this.settlePendingAutomatically(permissionId, pending, 'the turn ended while this request was pending');
      for (const member of members) this.conversation.appendSafe({
        kind: 'turn.completed', sessionGeneration: this.sessionGeneration,
        acpSessionId: this.sessionId, promptId: member.promptId, turnId, payload,
        ...feedReplyFields(member.origin),
      });
    };
    // An already admitted queued turn can reach dispatch during a mode edit.
    // Wait for its bounded readback before capturing the new turn's policy.
    while (this.editingMode) await this.editingMode;
    // Not handed to the adapter and not closed: the members stay admitted, and
    // the next session generation dispatches them again.
    if (!this.sessionId || !this.isAlive())
      return turnResult(false, 'failed', this.lastError ?? 'ACP session is offline');
    this.turnMode = this.observedMode;
    this.readiness = 'running';
    this.steeringEndUnobserved = false;
    this.managedTurnCount++;
    this.retryNativeTurnId = undefined;
    if (origin?.kind === 'self-reminder' && origin.internal) this.markInternalSession();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    this.activeTurn = { toolEvidence: new Map(), startedAt: Date.now(), toolIds: new Set(), lastProgressAt: 0, progressCount: 0, transportFailures: 0, boundaryUnknown: false, contextCommand: CONTEXT_COMMAND.test(text), audiences: members.flatMap(member => member.audience ?? []), id: turnId, output: '', origin, settled, settle, promptIds: TurnMessages.promptIds(members), console: members.some(member => member.origin?.kind === 'owner-admin-console') };
    this.observation.publish();
    this.events.emit('state', { turnId, status: 'running', origin });
    try {
      // A dispatch without durable starts can be mistaken for an unstarted
      // queue after a crash. Persist every member before touching the adapter.
      for (const member of members) member.verifyInput?.();
      members.forEach((member, index) => this.conversation.append({
        kind: 'prompt.started', sessionGeneration: this.sessionGeneration,
        acpSessionId: this.sessionId, promptId: member.promptId, turnId,
        source: conversationSource(member.origin).source,
        payload: members.length > 1 ? { batch: { turnId, index, size: members.length } } : {},
      }));
      this.options.evidence?.beforePrompt(this.sessionId);
      const answered = this.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: this.sessionId,
        prompt: batchContentBlocks(members),
      });
      this.human.poke();
      const response = await Promise.race([answered, this.terminated]);
      this.readiness = 'idle';
      const cancellationSource = this.activeTurn?.id === turnId
        ? this.activeTurn.cancellationSource : undefined;
      this.events.emit('turn_stop', {
        turnId, stopReason: response.stopReason, origin, cancellationSource,
      });
      this.events.emit('state', { status: 'idle' });
      completionPayload = {
        outcome: classifyStopReason(response.stopReason),
        stopReason: response.stopReason,
        ...(cancellationSource ? { cancellationSource } : {}),
      };
      // The prompt was accepted either way — the agent answered. Whether the
      // turn SUCCEEDED is a separate question, and only `stopReason` answers it.
      return turnResult(
        true, classifyStopReason(response.stopReason), response.stopReason,
        this.activeTurn?.id === turnId ? this.activeTurn.output : undefined,
        this.activeTurn?.id === turnId ? this.activeTurn.cancellationSource : undefined);
    } catch (error) {
      const escalated = this.activeTurn?.id === turnId
        && this.activeTurn.cancellationDeadlineExceeded;
      const detail = escalated
        ? this.lastError ?? ACP_CANCEL_DEADLINE_EXCEEDED
        : (error as Error)?.message ?? String(error);
      this.lastError = origin?.kind === 'self-reminder' ? 'scheduled-loop turn failed' : detail;
      this.readiness = this.isAlive() ? 'idle' : 'failed';
      this.events.emit('error', {
        turnId, origin: this.activeTurn?.cancellationSource === 'stall-watchdog'
          ? { kind: 'stall-watchdog' } : origin,
        text: origin?.kind === 'self-reminder' ? 'scheduled-loop turn failed' : this.lastError,
      });
      if (this.isAlive()) this.events.emit('state', { status: 'idle' });
      completionPayload = { outcome: 'failed', stopReason: this.lastError };
      return turnResult(
        false, 'failed', this.lastError,
        this.activeTurn?.id === turnId ? this.activeTurn.output : undefined);
    } finally {
      this.releaseAllTools();
      // A turn this client owned has ended, so the adapter has reported a
      // boundary: whatever a steering call started before it is over too. This
      // is the release path that does not depend on the silence timer.
      this.releaseSteeringOccupancy('turn boundary');
      const ended = this.activeTurn?.id === turnId ? this.activeTurn : undefined;
      if (this.activeTurn?.id === turnId) {
        this.activeTurn.settle();
        if (this.cancelEscalation) clearTimeout(this.cancelEscalation);
        this.cancelEscalation = undefined;
        this.activeTurn = undefined;
      }
      if (completionPayload) {
        closeMembers(completionPayload);
        this.ownerSteers.complete(turnId, completionPayload);
        if (ended) this.human.finish(ended, completionPayload);
      }
      this.observation.publish();
    }
  }

  private async steerPrompt(text: string): Promise<TurnResult> {
    if (this.activeTurn) TurnMessages.invalidateChannel(this.activeTurn.promptIds);
    this.steeringWasUsed = true;
    if (this.activeTurn) this.activeTurn.fileDeliveryRevoked = true;
    if (!this.sessionId || !this.isAlive())
      return turnResult(false, 'failed', this.lastError ?? 'ACP session is offline');
    this.steeringRequests++;
    try {
      this.options.evidence?.beforePrompt(this.sessionId);
      const response = await Promise.race([
        this.connection.agent.request<SteeringResponse, {
          sessionId: string;
          prompt: Array<{ type: 'text'; text: string }>;
        }>('_session/steering', {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text }],
        }),
        this.terminated,
      ]);
      if (response.outcome === 'failed')
        return turnResult(false, 'failed', 'ACP steering failed');
      // `injected` joined a turn this client already owns and will settle.
      // `startedNewTurn` created one nobody owns: the adapter is working and
      // will never answer for it, so admission has to learn about it here or
      // not at all.
      if (response.outcome === 'startedNewTurn') this.holdSteeringOccupancy();
      return turnResult(true, 'inconclusive', response.outcome);
    } catch (error) {
      const detail = (error as Error)?.message ?? String(error);
      this.lastError = detail;
      this.events.emit('error', { text: detail });
      return turnResult(false, 'failed', detail);
    } finally { this.steeringRequests--; }
  }

  private joinableTurn() {
    const turn = this.activeTurn;
    return turn && this.steeringSupported && !turn.contextCommand && !this.closing && !this.cancelRecoveryReason
      && this.sessionId && this.isAlive() ? turn : undefined;
  }

  private humanDelivery(): HumanDelivery<NonNullable<AcpSession['activeTurn']>> {
    const session = this;
    return new HumanDelivery({
      pending: this.pendingPrompts, sharedTurns: this.sharedTurns,
      get store() { return session.conversation; },
      ids: () => ({ sessionGeneration: this.sessionGeneration, acpSessionId: this.sessionId }),
      turnId: turn => turn.id,
      joinable: () => this.joinableTurn(),
      // Before its first update the adapter may not have opened the turn yet.
      atBoundary: turn => turn.progressCount > 0
        && (this.options.steeringKeepsTool === true || this.activeToolCalls.size === 0),
      get boundaryTimeoutMs() { return session.options.afterToolBoundaryTimeoutMs ?? AFTER_TOOL_BOUNDARY_TIMEOUT_MS; },
      join: (_turn, members) => this.joinTurn(members),
      changed: () => this.observation.publish(),
      log: line => this.options.log(`[${this.options.name}] ${line}`),
    });
  }

  /**
   * Hand people's messages to the running turn with their typed provenance.
   * `promptRequired` keeps an idle race from starting a turn Fleet cannot see end.
   */
  private async joinTurn(members: PendingPrompt[]): Promise<JoinOutcome> {
    // Throws before anything is sent, so the message is certainly not in the turn.
    try { this.options.evidence?.beforePrompt(this.sessionId!); }
    catch (error) { return { state: 'refused', reason: (error as Error)?.message ?? String(error) }; }
    this.steeringWasUsed = true;
    this.steeringRequests++;
    try {
      const { outcome } = await Promise.race([
        this.connection.agent.request<{ outcome: SteeringResponse['outcome'] | 'promptRequired' }, unknown>(
          '_session/steering', {
            sessionId: this.sessionId, prompt: batchContentBlocks(members),
            _meta: { steering: { idleBehavior: 'promptRequired' } },
          }),
        this.terminated,
      ]);
      if (outcome === 'injected') return { state: 'joined' };
      if (outcome === 'startedNewTurn') {
        this.holdSteeringOccupancy();
        return { state: 'uncertain', reason: outcome };
      }
      return { state: 'refused', reason: outcome };
    } catch (error) {
      return { state: error instanceof acp.RequestError ? 'refused' : 'uncertain',
        reason: (error as Error)?.message ?? String(error) };
    } finally { this.steeringRequests--; }
  }

  private requestPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const toolCallId = params.toolCall.toolCallId;
    const permissionId = randomUUID();
    // Permission is part of the tool lifecycle. Reserve before the Owner's decision so a monitor wake cannot slip
    // between request and answer.
    this.reservePermission(toolCallId, permissionId);
    // D6: Fleet never settles a raised request — the harness's own or Fleet's own (send a file to this chat) — not by
    // `approval` (which only selects the native mode, deciding whether a harness raises a request at all), not by a
    // protected-MCP rule, not by expiry.
    // Every raised request waits for the Owner, with or without an attached console, for as long as the turn and
    // session last (D6): no expiry and no automatic decision.
    const presented: PermissionRequestedPayload = {
      toolCallId: scheduledTurn(this.activeTurn) ? 'scheduled-loop-tool' : toolCallId,
      title: params.toolCall.title ?? 'Permission requested',
      options: params.options.map(option => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
    };
    return new Promise(resolve => {
      const pending: PendingPermission = {
        options: params.options, resolve, presented,
        toolCallId,
        eventToolCallId: scheduledTurn(this.activeTurn) ? 'scheduled-loop-tool' : toolCallId,
      };
      this.pendingPermissions.set(permissionId, pending);
      this.readiness = 'awaiting_permission';
      this.events.emit('permission', {
        turnId: this.activeTurn?.id, origin: this.activeTurn?.origin,
        permissionId, ...presented, status: 'pending',
      });
      this.conversation.appendSafe({
        kind: 'permission.requested', sessionGeneration: this.sessionGeneration,
        acpSessionId: this.sessionId, permissionId,
        promptId: this.activeTurn?.id, turnId: this.activeTurn?.id,
        toolCallId: presented.toolCallId, payload: presented,
      });
      this.observation.publish();
    });
  }

  /** Pinned codex-acp 1.1.7 structured metadata, never stderr or assistant text. */
  private recordStallMetadata(update: acp.SessionUpdate): void {
    if (this.options.permissionMetadataSource !== 'codex-acp'
        || update.sessionUpdate !== 'session_info_update' || !this.activeTurn) return;
    const meta = update._meta?.codex;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return;
    const codex = meta as Record<string, unknown>;
    const status = codex.threadStatus;
    if (Object.prototype.hasOwnProperty.call(codex, 'threadStatus')) {
      const value = status && typeof status === 'object' && !Array.isArray(status)
        ? status as Record<string, unknown> : {};
      // Unknown or modal thread status is a permanent conservative fence for
      // this turn. A later delayed idle/active status must not clear it.
      if (value.type !== 'active' || !Array.isArray(value.activeFlags)
          || value.activeFlags.length > 0) this.activeTurn.boundaryUnknown = true;
    }
    const error = codex.error;
    if (!error || typeof error !== 'object' || Array.isArray(error)) return;
    const value = error as Record<string, unknown>;
    const info = value.codexErrorInfo;
    if (value.willRetry !== true || typeof value.turnId !== 'string' || !value.turnId
        || !info || typeof info !== 'object' || Array.isArray(info)) return;
    if (!['responseStreamConnectionFailed', 'responseStreamDisconnected']
      .some(key => Object.prototype.hasOwnProperty.call(info, key))) return;
    // ACP 1.1.7 does not expose a native-turn-to-prompt mapping. Only the first
    // fresh managed turn with no steering can be correlated without guessing;
    // later/resumed turns retain the conservative generic no-progress path.
    if (this.options.mode !== 'fresh' || this.managedTurnCount !== 1 || this.steeringWasUsed) return;
    if (this.retryNativeTurnId && this.retryNativeTurnId !== value.turnId) {
      this.activeTurn.boundaryUnknown = true;
      return;
    }
    this.retryNativeTurnId = value.turnId;
    this.activeTurn.transportFailures++;
  }

  private recordUpdate(update: acp.SessionUpdate): void {
    // Replayed history is not current activity: `session/load` would otherwise
    // make a cold session look like it had just been working. The same reason
    // keeps it from extending the steering lease, which is evidence the adapter
    // is working right now — for a steering-started turn, the only evidence.
    if (!this.replaying) {
      this.lastUpdateAt = new Date().toISOString();
      this.refreshSteeringOccupancy();
    }
    if (!this.replaying && this.activeTurn) {
      this.recordStallMetadata(update);
      const active = this.activeTurn;
      const kind = update.sessionUpdate;
      if (this.options.stallRecovery && (kind === 'tool_call' || kind === 'tool_call_update')) {
        if (!update.toolCallId || active.toolIds.size >= 4096) active.boundaryUnknown = true;
        else active.toolIds.add(update.toolCallId);
        if (this.stallToolHistory?.observe(update.toolCallId, active.id) === false)
          active.boundaryUnknown = true;
      }
      let meaningful = ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk')
          && (update.content.type !== 'text' || update.content.text.length > 0))
        || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan';
      if (this.options.stallRecovery && (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan')) {
        const fingerprint = createHash('sha256').update(JSON.stringify(update)).digest('hex');
        if (kind === 'plan') {
          meaningful = fingerprint !== active.planEvidence;
          active.planEvidence = fingerprint;
        } else if (active.toolEvidence.size < 4096 || active.toolEvidence.has(update.toolCallId)) {
          meaningful = fingerprint !== active.toolEvidence.get(update.toolCallId);
          active.toolEvidence.set(update.toolCallId, fingerprint);
        }
      }
      if (this.options.stallRecovery && ![
        'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan',
        'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update', 'usage_update',
      ].includes(kind)) active.boundaryUnknown = true;
      if (meaningful) {
        active.lastProgressAt = Date.now();
        if (active.progressCount++ === 0) this.human.signal();
        active.transportFailures = 0;
        const attempt = this.stallAttempt;
        if (attempt?.recoveryId === active.id && !attempt.resumed) {
          attempt.resumed = true;
          try { attempt.report('progress_resumed'); } catch { attempt.blocked = true; }
        }
      }
    }
    const scheduled = this.activeTurn?.origin?.kind === 'self-reminder';
    const messagePhase = update.sessionUpdate === 'agent_message_chunk'
      ? this.codexMessagePhase(update) : undefined;
    // Install live capability state before the durable append can synchronously
    // notify a subscriber that reenters observation at the new ledger barrier.
    if (update.sessionUpdate === 'current_mode_update')
      this.observeMode(update.currentModeId);
    if (update.sessionUpdate === 'config_option_update')
      this.captureRuntimeMetadata(update.configOptions);
    if (update.sessionUpdate === 'available_commands_update')
      this.advertisedCommands = new Set((update.availableCommands ?? []).map(command => command.name));
    this.recordConversationUpdate(update, scheduled);
    if (update.sessionUpdate === 'usage_update') {
      // Claude subscription rate-limit snapshot (claude-agent-acp forwards the SDK rate_limit_event).
      const rateLimit = (update._meta as Record<string, unknown> | null | undefined)?.['_claude/rateLimit'];
      if (rateLimit) recordClaudeRateLimit(this.options.stateDir, rateLimit);
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const phase = messagePhase;
        const turn = this.activeTurn;
        if (turn && phase !== 'commentary') {
          // ACP can send an unlabelled preamble followed by a single framed
          // startup message. Never join separate messages into an envelope.
          if (update.content.type === 'text' && phase !== 'ambiguous') recordJoinedOutput(turn, update.content.text);
          if (turn.origin?.kind === 'startup' && !answersJoinedMessage(turn)) {
            const id = typeof update.messageId === 'string' && update.messageId || undefined;
            if (phase === 'ambiguous' || update.content.type !== 'text' ||
                (turn.startupMessageId !== undefined && turn.startupMessageId !== id)) {
              turn.startupMessageId = null;
              turn.output = '';
            } else if (id && turn.startupMessageId === undefined) {
              turn.startupMessageId = id;
              turn.output = '';
            }
          }
          // The startup envelope is what the agent wrote before a person's message joined.
          if (!(turn.origin?.kind === 'startup' && answersJoinedMessage(turn)) && turn.startupMessageId !== null && update.content.type === 'text' && phase !== 'ambiguous')
            turn.output += update.content.text;
        }
        this.events.emit('agent_text', {
          turnId: this.activeTurn?.id,
          origin: this.activeTurn?.origin,
          text: scheduled ? '[scheduled-loop output redacted]'
            : update.content.type === 'text' ? update.content.text : `[${update.content.type}]`,
          ...(phase === 'commentary' || phase === 'final_answer'
            ? { messagePhase: phase } : {}),
          ...(typeof update.messageId === 'string' ? { messageId: update.messageId } : {}),
          ...(this.replaying ? { replayed: true } : {}),
        });
        break;
      }
      case 'agent_thought_chunk':
        this.events.emit('thought', {
          turnId: this.activeTurn?.id,
          origin: this.activeTurn?.origin,
          text: scheduled ? '[scheduled-loop thought redacted]'
            : update.content.type === 'text' ? update.content.text : `[${update.content.type}]`,
        });
        break;
      case 'tool_call':
        this.events.emit('tool_call', {
          turnId: this.activeTurn?.id,
          origin: this.activeTurn?.origin,
          toolCallId: scheduled ? 'scheduled-loop-tool' : update.toolCallId,
          title: scheduled ? 'scheduled-loop tool' : update.title,
          status: update.status,
        });
        if (TERMINAL_TOOL_STATUSES.has(update.status ?? '')) this.releaseTool(update.toolCallId);
        else this.reserveTool(update.toolCallId);
        break;
      case 'tool_call_update':
        this.events.emit('tool_update', {
          turnId: this.activeTurn?.id,
          origin: this.activeTurn?.origin,
          toolCallId: scheduled ? 'scheduled-loop-tool' : update.toolCallId,
          title: scheduled ? 'scheduled-loop tool' : update.title ?? undefined,
          status: update.status ?? undefined,
        });
        if (TERMINAL_TOOL_STATUSES.has(update.status ?? '')) this.releaseTool(update.toolCallId);
        else if (update.status !== undefined) this.reserveTool(update.toolCallId);
        else if (this.options.stallRecovery && this.activeTurn
            && !this.activeToolCalls.has(update.toolCallId)) this.activeTurn.boundaryUnknown = true;
        break;
      default:
        break;
    }
    this.observation.publish();
  }

  /**
   * Codex ACP's phase extension is the only currently supported visibility
   * signal. Never infer commentary from text, message order, or unknown meta.
   */
  private codexMessagePhase(
    update: acp.SessionUpdate,
  ): 'commentary' | 'final_answer' | 'ambiguous' | undefined {
    const meta = (update as unknown as { _meta?: unknown })._meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
    const codex = (meta as Record<string, unknown>).codex;
    if (!codex || typeof codex !== 'object' || Array.isArray(codex)) return undefined;
    const phase = (codex as Record<string, unknown>).phase;
    if (phase === undefined) return undefined;
    return phase === 'commentary' || phase === 'final_answer' ? phase : 'ambiguous';
  }

  private markInternalSession(): void {
    if (!this.sessionId || this.internalSession === this.sessionId) return;
    this.internalSession = this.sessionId;
    try { replaceFileAtomically(this.internalSessionFile, `${this.sessionId}\n`, 0o600); }
    catch (error) { this.options.log(`[${this.options.name}] cannot record an internal turn: ${(error as Error).message}`); }
  }

  /**
   * Normalize every ACP update losslessly into the durable ledger. The ledger is the conversation the
   * owner reads, so the agent's commentary between its tools is kept as written, like its final answer.
   */
  private recordConversationUpdate(update: acp.SessionUpdate, scheduled: boolean): void {
    // Claude names a session after what it was asked. The name may arrive long after that turn, and again on a
    // resume, so once Fleet has handed over internal notes no later name of this session is recorded.
    if (update.sessionUpdate === 'session_info_update' && this.internalSession
        && (!this.sessionId || this.internalSession === this.sessionId))
      update = { ...update, title: undefined };
    const normalized = normalizeSessionUpdate(update,
      scheduled ? {
        privateCalls: this.privateCalls,
        redactText: SCHEDULED_LOOP_REDACTION,
        redactToolCallId: 'scheduled-loop-tool',
      } : { privateCalls: this.privateCalls });
    if (normalized.kind === 'capabilities.updated' && 'commands' in normalized.payload)
      this.presentedCommands = normalized.payload.commands ?? [];
    this.conversation.appendSafe({
      kind: normalized.kind,
      sessionGeneration: this.sessionGeneration,
      acpSessionId: this.sessionId,
      ...(this.activeTurn ? { promptId: this.activeTurn.id, turnId: this.activeTurn.id } : {}),
      ...(normalized.messageId ? { messageId: normalized.messageId } : {}),
      ...(normalized.toolCallId ? { toolCallId: normalized.toolCallId } : {}),
      source: this.replaying ? 'agent_replay' : 'agent',
      ...outputFeedFields(this.replaying ? undefined : this.activeTurn),
      payload: normalized.payload,
      ...(normalized.adapterMeta ? { adapterMeta: normalized.adapterMeta } : {}),
    });
  }

  // ── conversation ledger access (AgentSession) ─────────────────────────────

  taskNoticeBinding():TaskNoticeBinding|undefined {
    return this.activeTurn&&this.sessionId?{sessionGeneration:this.sessionGeneration,acpSessionId:this.sessionId,promptId:this.activeTurn.id}:undefined;
  }
  recordTaskCreated(binding:TaskNoticeBinding,notice:TaskCreatedNotice):void {appendTaskCreated(this.conversation,binding,notice);}
  recordStatusNotices(entries:StatusLedgerEntry[]):number {return appendStatusNotices(this.conversation,{sessionGeneration:this.sessionGeneration,acpSessionId:this.sessionId},entries);}

  conversationPage(request: { after?: string; limit?: number } = {}): ConversationHandlePage {
    const floor = Number(this.conversationStartCursor ?? 0);
    const requested = Number(request.after ?? 0);
    let after = String(Math.max(
      Number.isSafeInteger(floor) ? floor : 0,
      Number.isSafeInteger(requested) ? requested : 0,
    ));
    const limit = Math.min(Math.max(request.limit ?? 200, 1), 1_000);
    let page = this.conversation.page({ after, limit });
    let visible = page.events.filter(event => this.isCurrentConversationEvent(event));
    // A resumed adapter may replay a page made entirely of prior session/load
    // history. Advance over it without exposing it or making the browser stop
    // before later current-session records.
    while (!visible.length && page.hasMore && page.nextCursor && page.nextCursor !== after) {
      after = page.nextCursor;
      page = this.conversation.page({ after, limit });
      visible = page.events.filter(event => this.isCurrentConversationEvent(event));
    }
    return {
      ...page,
      events: visible,
      snapshot: this.conversationSnapshot(),
    };
  }

  subscribeConversationFailure(listener: (generation: string) => void) {
    return this.conversation.subscribeFailure(listener);
  }

  conversationReplayAvailable(expectedGeneration: string): boolean {
    return expectedGeneration === this.sessionGeneration && this.conversation.generationDurable(expectedGeneration);
  }

  replayConversation(request: import('./conversation-replay.js').ConversationReplayRequest) {
    if (request.expectedGeneration !== this.sessionGeneration) throw new Error('session generation changed');
    return this.conversation.replay(request);
  }

  observeConversation(listener: (state: ConversationObservationState) => void) {
    return this.observation.observe(listener);
  }

  personalLedger(){return this.conversation.personalLedger()}
  personalProgress(key:string){return this.conversation.personalProgress(key)}
  private readonly messages = new TurnMessages(() => this.events.emit('message_activity'));
  observeMessages(turn: readonly string[], source: MessageSource) {
    if (turn === this.activeTurn?.promptIds && this.isAlive()) this.messages.accept(turn,source);
  }
  personalPromptIds(){return this.activeTurn?.promptIds??[]}
  appResultChannel() {
    return this.isAlive() ? this.messages.appResultChannel(this.activeTurn) : undefined;
  }
  private captureObservation(): Omit<ConversationObservationState, 'stateRevision'> {
    const snapshot = this.snapshot();
    return {
      ...this.conversationSnapshot(),
      ...pendingInventory(this.pendingPrompts),
      ledgerBarrier: Number(this.conversation.lastCursor() ?? 0),
      alive: snapshot.alive,
      readiness: snapshot.alive ? snapshot.readiness : 'offline',
      activePromptIds: [...(this.activeTurn?.promptIds ?? [])],
      pendingPermissions: [...this.pendingPermissions].flatMap(([permissionId, pending]) =>
        pending.presented ? [{ permissionId, ...pending.presented }] : []),
      commands: this.presentedCommands,
      runtimeModel: snapshot.runtimeModel,
      reasoningEffort: snapshot.reasoningEffort,
      permissionMode: snapshot.permissionMode,
      currentAccess:currentPermission(snapshot),
    };
  }

  conversationSnapshot(): ConversationSnapshot {
    return {
      sessionGeneration: this.sessionGeneration,
      readiness: this.isAlive() ? this.readiness : 'offline',
      queueDepth: this.queueDepth,
      pendingPermissionIds: [...this.pendingPermissions.keys()],
      ...pendingInventory(this.pendingPrompts),
      ...(this.conversation.degraded ? { historyDegraded: true } : {}),
    };
  }

  subscribeConversation(listener: Parameters<ConversationEventStore['subscribe']>[0]): () => void {
    return this.conversation.subscribe(event => {
      if (this.isCurrentConversationEvent(event)) listener(event);
    });
  }

  private isCurrentConversationEvent(event: ConversationEventV1): boolean {
    return event.sessionGeneration === this.sessionGeneration && event.source !== 'agent_replay';
  }

  private fail(error: unknown): void {
    this.lastError = (error as Error)?.message ?? String(error);
    this.readiness = 'failed';
    this.events.emit('error', { text: this.lastError });
  }
}
