import type { FileReferenceRequest, FileReferenceBytes } from '../file-delivery/reference.js';
import { MAX_FILE_BYTES } from '../file-delivery/reader.js';
import type { ConversationRoleObservation, ConversationRoleState, ObserveConversationRole } from './conversation-role-observer.js';
import { isDurableSession, readTempSupervisor, tempSupervisorLiveness } from '../temp-lifecycle.js';
import { isSessionBackend, sessionTransport } from '../session/backends.js';
import {verifiedHistoryBinding,stoppedHistory,forwardHistory,conversationTailPage,resumedConversationPage,type ConversationTailPage} from './conversation-history.js';
import type { AgentHistoryQuery } from '../agent-ours/correspondence.js';
import { controlRequest, followConversation } from '../session/control.js';
import type {
  ConversationEventV1, ConversationSnapshot, ConversationObservationState, FeedReplyOrigin, LocalPromptCommand, PromptReceipt,
} from '../session/conversation-types.js';
import type { SessionEvent, SessionSnapshot } from '../session/types.js';
import type { PassiveConversationFollowRequest, ConversationReplayPage, ConversationReplayReady } from '../session/conversation-replay.js';
import { FleetError, normalizeError } from './errors.js';
import type {
  OutputPage, SendReceipt, SessionDescriptor,
} from './types.js';

export interface ConversationPageView {
  events: ConversationEventV1[];
  firstAvailableCursor?: string;
  nextCursor?: string;
  hasMore: boolean;
  snapshot: ConversationSnapshot;
}

export interface ConversationFollowHandle {
  close(): void;
}

export interface LegacyConversationFollowRequest {
  after?: string;
  onPage(page: ConversationPageView): void;
  onEvent(event: ConversationEventV1): void;
  onClose(reason?: string): void;
}
export interface PassiveConversationFollow extends PassiveConversationFollowRequest {
  /** Reports role updates from the owned or borrowed observer; never attaches a controller. */
  onRole?(state: ConversationRoleState): void;
  /** Application-only borrowed owner; never sent over the private wire. */
  roleObservation?: ConversationRoleObservation;
  onReplay(page: ConversationReplayPage): void;
  onReady(ready: ConversationReplayReady): void;
  onEvent(event: ConversationEventV1): void;
  onState(state: ConversationObservationState): void;
  onClose(reason?: string): void;
}

/**
 * An interrupt that reached the session. `state` says whether the turn stopped
 * cooperatively or through bounded forced recovery — both are accepted, so no
 * consumer may render `forced` as a failed interrupt.
 */
export interface InterruptReceipt {
  accepted: true;
  /** `requested`: handed to a native session's own channel; the turn ends there (observed in its conversation). */
  state: 'settled' | 'forced' | 'requested';
  reasonCode?: string;
}

export interface RoleSessionControl {
  configureModel?(change?:import('../session/model-settings.js').Change,deps?:import('./harness-capabilities.js').HarnessCapabilityDeps,guard?:()=>void):Promise<import('../session/model-settings.js').Settings>;
  readFileReference?(request: FileReferenceRequest, signal?: AbortSignal): Promise<FileReferenceBytes>;
  /** Standalone owner for role-only observation; dispose with that connection. */
  observeRole?: ObserveConversationRole;
  agentContacts?():Promise<unknown>;
  channelContacts?(signal?: AbortSignal):Promise<unknown>;
  agentHistory?(request:AgentHistoryQuery,signal?:AbortSignal):Promise<unknown>;
  describe(roleObservation?: ConversationRoleObservation): Promise<SessionDescriptor>;
  snapshot(): Promise<SessionSnapshot>;
  recentOutput(request?: { since?: number; limit?: number }): Promise<OutputPage>;
  sendText(text: string): Promise<SendReceipt>;
  interrupt?(): Promise<InterruptReceipt>;
  respondPermission?(request: { permissionId: string; optionId: string }): Promise<{ accepted: true }>;
  // ── conversation v3 (managed sessions that persist a ledger) ───────────────
  conversationPage?(request: { after?: string; limit?: number }): Promise<ConversationPageView>;
  /** The newest visible events (or those before `before`), read backwards from the ledger. */
  conversationTail?(request: { before?: string; limit?: number; signal?: AbortSignal }): Promise<ConversationTailPage>;
  /** A Fleet configuration notice, admitted with a technical (`fleet_monitor`) origin, never as human input. */
  fleetNotice?(notice: 'owner_channel', text: string): Promise<{ state: 'queued'; promptId: string }>;
  sendLocalText?(text: string): Promise<SendReceipt>;
  submitLocalPrompt?(request: LocalPromptCommand): Promise<PromptReceipt>;
  submitPromptV2?(request: {
    commandId: string; text: string; actorBrowserSession: string; expectedSessionGeneration?: string; requireIdle?: boolean;
    /** Admit only into a session bound to this identity; refused by supervisors without `identity_bound_prompts`. */
    expectedIdentityCid?: string;
    feedReply?: FeedReplyOrigin;
    source: 'owner_admin_console';
  }, guard?: () => void): Promise<PromptReceipt>;
  interruptPromptV2?(request: { commandId: string; expectedSessionGeneration: string; promptId: string }, guard?:()=>void): Promise<InterruptReceipt>;
  interruptV2?(commandId: string, guard?: () => void): Promise<InterruptReceipt & { commandId: string }>;
  respondPermissionV2?(request: {
    commandId: string; permissionId: string; optionId: string; sessionGeneration: string; feedback?: string;
  }): Promise<{ accepted: true; commandId: string }>;
  /**
   * Native Claude sessions only: the Owner's one fixed action that reloads the session's Ours plugin into the installed
   * release once the session is idle. Not a command endpoint.
   */
  applyIntegrationUpdate?(request: { commandId: string; sessionGeneration: string }, guard?: () => void): Promise<NonNullable<ConversationObservationState['integrationUpdate']>>;
  /**
   * Native sessions only: run one slash command the session lists as runnable from the App, through the session's own
   * command path (never as a prompt). Idempotent per commandId; the outcome follows in `nativeCommandRuns`.
   */
  /**
   * Native sessions only: change the session's own model or effort for this session (Codex `thread/settings/update`),
   * settled only by the session's reported settings (`nativeSettingsChange`).
   */
  nativeSettingsStatus?(commandId: string): Promise<Pick<ConversationObservationState,'nativeSettings'|'nativeSettingsChange'> & {sessionGeneration:string;known:boolean}>;
  changeNativeSettings?(request: { commandId: string; sessionGeneration: string; model?: string; effort?: string; approvals?: string; sandbox?: string; profile?: string }, guard?:()=>void): Promise<NonNullable<ConversationObservationState['nativeSettingsChange']>>;
  runNativeCommand?(request: { commandId: string; sessionGeneration: string; command: string; args?: string }, guard?:()=>void, deps?:import('./harness-capabilities.js').HarnessCapabilityDeps): Promise<NonNullable<ConversationObservationState['nativeCommandRuns']>[number]>;
  /**
   * Open a live follow on the role's ledger. `onPage` receives the initial
   * replay page; `onEvent` every subsequent durable event; `onClose` fires
   * exactly once when the underlying control stream ends.
   */
  followConversation?(request: LegacyConversationFollowRequest | PassiveConversationFollow): Promise<ConversationFollowHandle>;
}

const visibleEvents = (events: SessionEvent[]) => events.filter(event => event.kind !== 'thought');

export class RoleSessionControlAdapter implements RoleSessionControl {
  private controlHealthy = true;
  constructor(
    private readonly stateDir: string,
    private readonly request: typeof controlRequest = controlRequest,
    private readonly openFollow: typeof followConversation = followConversation,
    readonly observeRole?: ObserveConversationRole,
  ) {}

  async readFileReference(request: FileReferenceRequest, signal?: AbortSignal): Promise<FileReferenceBytes> {
    signal?.throwIfAborted();
    if (!(await this.describe()).features.includes('file_references_v1'))
      throw new FleetError('capability_unavailable', 'File preview is unavailable on this host.');
    signal?.throwIfAborted();
    const response = await this.request(this.stateDir, {command: 'file_read', fileReference: request}, 30_000, signal);
    if (!response.ok) {
      const message = response.error ?? 'File could not be read.';
      if (message.includes('STALE_FILE_REFERENCE')) throw new FleetError('stale_state', 'The agent session changed. Open the file from its current conversation.');
      if (/FILE_BRIDGE_UNAVAILABLE|FILE_SESSION_UNAVAILABLE|CHAT_FILE_REQUIRES_LINUX/.test(message)) throw new FleetError('capability_unavailable', 'File preview is unavailable on this host.');
      if (/FILE_READ_BUSY/.test(message)) throw new FleetError('conflict', 'Another file is being read. Try again.');
      if (/CHAT_FILE_NOT_FOUND/.test(message)) throw new FleetError('resource_not_found', 'This file is no longer available.');
      if (/PRIVATE_STATE_CANNOT_BE_SENT|CHAT_FILE_NOT_READABLE/.test(message)) throw new FleetError('forbidden', 'This file is unavailable.');
      if (/FILE_EXCEEDS_READ_LIMIT|FILE_EXCEEDS_20_MIB/.test(message)) throw new FleetError('invalid_request', 'This file is too large to preview. Download it instead.');
      throw new FleetError('backend_failure', 'File could not be read.');
    }
    const result = response.result as FileReferenceBytes;
    if (!result || typeof result.name !== 'string' || typeof result.mime !== 'string'
        || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > MAX_FILE_BYTES
        || typeof result.data !== 'string' || result.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4)
      throw new FleetError('backend_failure', 'Invalid file response.');
    return result;
  }

  async channelContacts(signal?:AbortSignal):Promise<unknown> {
    const { features } = await this.describe(undefined,signal);
    if (!features.includes('agent_correspondence') || !features.includes('channel_contacts'))
      throw new FleetError('prerequisite_unavailable', 'Channel directory requires a current supervisor.');
    return this.call('channel_contacts',{},signal);
  }
  async agentContacts():Promise<unknown> {await this.requireCorrespondence();return this.call('agent_contacts');}
  async agentHistory(request:AgentHistoryQuery,signal?:AbortSignal):Promise<unknown> {await this.requireCorrespondence(signal);return this.call('agent_history',{agentHistory:request},signal);}
  private async requireCorrespondence(signal?:AbortSignal){if(!(await this.describe(undefined,signal)).features.includes('agent_correspondence'))throw new FleetError('capability_unavailable','This session needs an updated supervisor to show contacts and history.');}

  async describe(roleObservation?: ConversationRoleObservation, signal?:AbortSignal): Promise<SessionDescriptor> {
    // A describe probe owns and always disposes its temporary watcher. Follow uses
    // a separate connection-owned observer and publishes updates via onRole.
    const role = roleObservation ?? this.observeRole?.(() => {});
    try {
      const response = await this.call('snapshot',{},signal);
      const result = response as SessionSnapshot & { protocolVersion?: number; features?: string[] };
      const features = (result.features ?? []).filter(feature => feature !== 'conversation_live_complete');
      if (this.controlHealthy && role?.snapshot().health === 'healthy' && role.snapshot().availability === 'available'
          && features.includes('conversation_observation') && features.includes('control_heartbeat')) features.push('conversation_live_complete');
      return { backend: result.backend, protocolVersion: result.protocolVersion ?? 1, features, snapshot: result };
    } finally { if (!roleObservation) role?.dispose(); }
  }

  async configureModel(change?:import('../session/model-settings.js').Change,_deps?:import('./harness-capabilities.js').HarnessCapabilityDeps,guard?:()=>void){
    if(!(await this.describe()).features.includes('model_settings_v1'))
      throw new FleetError('capability_unavailable','This session does not provide model settings.');
    guard?.();
    return await this.call('model_settings',{change}) as import('../session/model-settings.js').Settings;
  }

  async snapshot(): Promise<SessionSnapshot> {
    return await this.call('snapshot') as SessionSnapshot;
  }

  async recentOutput(request: { since?: number; limit?: number } = {}): Promise<OutputPage> {
    const limit = Math.min(Math.max(request.limit ?? 100, 1), 500);
    const descriptor = await this.describe();
    const result = descriptor.protocolVersion >= 2
      ? await this.call('events_since', { since: request.since ?? 0 })
      : await this.call('follow', { since: request.since ?? 0, controller: false });
    const page = result as {
      events?: SessionEvent[]; firstSeq?: number; lastSeq?: number; truncated?: boolean;
    };
    const events = visibleEvents(page.events ?? []).slice(-limit);
    return {
      events, firstSeq: page.firstSeq ?? events[0]?.seq,
      lastSeq: page.lastSeq ?? events.at(-1)?.seq,
      truncated: Boolean(page.truncated) || (page.events?.length ?? 0) > limit,
      nextCursor: events.at(-1) ? String(events.at(-1)!.seq) : undefined,
    };
  }

  async sendText(text: string): Promise<SendReceipt> {
    if (!text.trim()) throw new FleetError('invalid_request', 'text is required');
    if (Buffer.byteLength(text) > 32 * 1024)
      throw new FleetError('invalid_request', 'text exceeds 32 KiB');
    const result = await this.call('submit_prompt', { text }) as {
      promptId: string; queuedBehind: number;
    };
    return {
      accepted: true, promptId: result.promptId, queuedBehind: result.queuedBehind,
      terminalOutcomeKnown: false,
      detail: result.queuedBehind
        ? `accepted; ${result.queuedBehind} turn(s) queued ahead`
        : 'accepted; turn may still be running',
    };
  }

  async interrupt(): Promise<InterruptReceipt> {
    const result = await this.call('interrupt') as { state?: unknown; reasonCode?: unknown } | undefined;
    // A pre-0.17.1 role control server answers `interrupt` with no result body.
    return {
      accepted: true,
      state: result?.state === 'forced' ? 'forced' : 'settled',
      ...(typeof result?.reasonCode === 'string' ? { reasonCode: result.reasonCode } : {}),
    };
  }

  // The generation and barrier are independent of the requested cursor. Request no
  // events so a snapshot never parses the first segment or walks old replay rows.
  private async historySnapshot(): Promise<ConversationPageView> {
    return await this.call('conversation_page', { after: String(Number.MAX_SAFE_INTEGER), limit: 1 }) as ConversationPageView;
  }

  private async stoppedPage<T>(error:unknown,read:()=>Promise<T>):Promise<T> {
    if (!(error instanceof FleetError) || !['offline','control_unavailable'].includes(error.code)
        || !isDurableSession(this.stateDir)) throw error;
    const worker=readTempSupervisor(this.stateDir);
    if (!worker || worker.taskOwner || await tempSupervisorLiveness(this.stateDir)!=='stopped') throw error;
    const page=await read();
    if (readTempSupervisor(this.stateDir)?.launchId!==worker.launchId ||
        await tempSupervisorLiveness(this.stateDir)!=='stopped') throw error;
    return page;
  }

  async conversationPage(request: { after?: string; limit?: number } = {}): Promise<ConversationPageView> {
    let live:ConversationPageView;
    try {
      live = await this.call('conversation_page', {
        after: request.after, limit: request.limit,
      }) as ConversationPageView;
    } catch (error) {
      return this.stoppedPage(error, async()=>{
        const {snapshot,sessionId,files}=await stoppedHistory(this.stateDir);
        return forwardHistory(this.stateDir,request,{events:[],hasMore:false,snapshot},files,sessionId);
      });
    }
    const snapshot = await this.snapshot();
    if (!isSessionBackend(snapshot.backend) || !snapshot.sessionId ||
        !sessionTransport(snapshot.backend).resumeHistory) return live;
    const history = await resumedConversationPage(
      this.stateDir, request, live, snapshot.sessionId, snapshot.backend,
    ).catch(() => live);
    const check = await this.historySnapshot();
    if (check.snapshot.sessionGeneration === live.snapshot.sessionGeneration &&
        (history === live || await verifiedHistoryBinding(this.stateDir, snapshot.backend, snapshot.sessionId)))
      return history;
    // The original page is stale. A failed retry must not return it as a success.
    return await this.call('conversation_page', request) as ConversationPageView;
  }

  async conversationTail(request: { before?: string; limit?: number; signal?: AbortSignal } = {}): Promise<ConversationTailPage> {
    // A replacement while reading disk invalidates both the tail and its snapshot.
    for (let attempt = 0; attempt < 3; attempt++) {
      request.signal?.throwIfAborted();
      let live:ConversationPageView;
      try { live = await this.historySnapshot(); }
      catch (error) {
        return this.stoppedPage(error,async()=>{
          const {snapshot,sessionId}=await stoppedHistory(this.stateDir,request.signal);
          return conversationTailPage(this.stateDir,request,snapshot,sessionId,request.signal);
        });
      }
      request.signal?.throwIfAborted();
      const snapshot = await this.snapshot();
      const resumed=await verifiedHistoryBinding(this.stateDir,snapshot.backend,snapshot.sessionId);
      let page: ConversationTailPage;
      try { page = await conversationTailPage(this.stateDir, request, live.snapshot, resumed, request.signal); }
      catch (error) { request.signal?.throwIfAborted(); throw new FleetError('invalid_request', (error as Error).message); }
      request.signal?.throwIfAborted();
      const check = await this.historySnapshot();
      request.signal?.throwIfAborted();
      if(check.snapshot.sessionGeneration!==live.snapshot.sessionGeneration)continue;
      if(resumed && !(await verifiedHistoryBinding(this.stateDir,snapshot.backend,resumed)))continue;
      request.signal?.throwIfAborted();
      return page;
    }
    throw new FleetError('stale_state', 'Session generation changed during conversation baseline; explicit recovery required.');
  }

  /**
   * Deliver a Fleet configuration notice to the running agent as a supervisor notice (`fleet_monitor`, no retained
   * body): never recorded as owner or human input. Refused by supervisors without `fleet_notice_v1`.
   */
  async fleetNotice(notice: 'owner_channel', text: string): Promise<{ state: 'queued'; promptId: string }> {
    if (!(await this.describe()).features.includes('fleet_notice_v1'))
      throw new FleetError('capability_unavailable', 'This agent\'s supervisor cannot take Fleet notices; it learns at its next start.');
    return await this.call('fleet_notice', { notice, text }) as { state: 'queued'; promptId: string };
  }

  /** Narrow this control to the negotiated console protocol. A failed
   * mutation is never evidence that a different protocol should be tried. */
  localControl(generation?: string): Partial<RoleSessionControl> {
    if (!generation) return {
      sendLocalText: text => this.sendText(text),
      interrupt: () => this.interrupt(),
      respondPermission: request => this.respondPermission(request),
    };
    const call = async (command: 'submit_local_prompt' | 'respond_local_permission' | 'interrupt_local',
      commandId: string, fields: Record<string, unknown>) => {
      try {
        const receipt = await this.call(command, { commandId, ...fields }) as
          Partial<Omit<PromptReceipt, 'state'>> & { accepted?: boolean; state?: string };
        if (receipt?.commandId !== commandId || !receipt.sessionGeneration ||
            (command === 'submit_local_prompt'
              ? !receipt.promptId || !receipt.eventCursor || !Number.isSafeInteger(receipt.queuedBehind)
                || !receipt.acceptedAt || !['starting', 'queued'].includes(receipt.state ?? '')
              : receipt.accepted !== true || receipt.sessionGeneration !== generation ||
                (command === 'interrupt_local' && !['forced', 'settled'].includes(receipt.state ?? ''))))
          throw new FleetError('backend_failure', 'Missing or invalid console receipt.');
        return receipt;
      } catch (error) {
        const failure = normalizeError(error);
        if (/^(session_changed|stale_state):/.test(failure.message))
          throw new FleetError('stale_state', failure.message);
        if (failure.message.includes('idempotency_conflict'))
          throw new FleetError('idempotency_conflict', failure.message);
        throw failure;
      }
    };
    return {
      submitLocalPrompt: async ({ commandId, text, expectedSessionGeneration }) =>
        await call('submit_local_prompt', commandId, { text, expectedSessionGeneration }) as PromptReceipt,
      respondPermissionV2: async ({ commandId, permissionId, optionId, sessionGeneration }) =>
        await call('respond_local_permission', commandId, { permissionId, optionId, sessionGeneration }) as
          { accepted: true; commandId: string },
      interruptV2: async commandId =>
        await call('interrupt_local', commandId, { sessionGeneration: generation }) as
          InterruptReceipt & { commandId: string },
    };
  }

  async submitPromptV2(request: {
    commandId: string; text: string; actorBrowserSession: string; expectedSessionGeneration?: string; requireIdle?: boolean;
    expectedIdentityCid?: string;
    feedReply?: FeedReplyOrigin;
    source: 'owner_admin_console';
  }, guard?: () => void): Promise<PromptReceipt> {
    if (!request.text.trim()) throw new FleetError('invalid_request', 'text is required');
    if (Buffer.byteLength(request.text) > 32 * 1024)
      throw new FleetError('invalid_request', 'text exceeds 32 KiB');
    // A prompt bound to a session generation (voice or attachments) is checked atomically by supervisors that
    // support it. Older supervisors do not know that command and never answer, so check the generation here
    // and submit an ordinary prompt; its command id keeps retries idempotent either way.
    const features = request.requireIdle ? (await this.describe()).features : undefined;
    if (request.requireIdle && (!request.expectedSessionGeneration || !features?.includes('idle_bound_prompts')))
      throw new FleetError('capability_unavailable', 'Live voice requires an updated supervisor.');
    if (request.expectedIdentityCid !== undefined && !(await this.describe()).features.includes('identity_bound_prompts'))
      throw new FleetError('capability_unavailable', 'This agent\'s supervisor cannot verify its identity at admission; update it.');
    if (request.feedReply && !(await this.describe()).features.includes('feed_reply_origin_v1'))
      throw new FleetError('capability_unavailable', 'Feed replies require an updated supervisor.');
    let command: 'submit_voice_prompt' | 'submit_prompt_v2' = 'submit_prompt_v2';
    if (request.expectedSessionGeneration) {
      if ((await this.describe()).features.includes('generation_bound_prompts')) command = 'submit_voice_prompt';
      else {
        const live = await this.call('conversation_page', { limit: 1 }) as ConversationPageView;
        if (live.snapshot?.sessionGeneration !== request.expectedSessionGeneration)
          throw new FleetError('stale_state', 'Agent session changed. Record a new voice message.');
      }
    }
    guard?.();
    try {
      return await this.call(command, {
        commandId: request.commandId, text: request.text, actor: request.actorBrowserSession,
        source: request.source, expectedSessionGeneration: request.expectedSessionGeneration, requireIdle: request.requireIdle,
        ...(request.expectedIdentityCid === undefined ? {} : { expectedIdentityCid: request.expectedIdentityCid }),
        ...(request.feedReply ? { feedReply: request.feedReply } : {}),
      }) as PromptReceipt;
    } catch (error) {
      const fleetError = normalizeError(error);
      if (fleetError.message.includes('session_changed:'))
        throw new FleetError('stale_state', 'Agent session changed. Record a new voice message.');
      if (fleetError.message.includes('voice_busy:')) throw new FleetError('conflict', 'Agent is already working. Wait for the current turn.');
      if (fleetError.message.includes('identity_mismatch:')) throw new FleetError('forbidden', 'identity_mismatch: the agent session is bound to a different identity');
      if (fleetError.message.includes('idempotency_conflict'))
        throw new FleetError('idempotency_conflict',
          'this command id was already used for a different prompt');
      throw fleetError;
    }
  }

  async interruptPromptV2(request: { commandId: string; expectedSessionGeneration: string; promptId: string }, guard?:()=>void): Promise<InterruptReceipt> {
    if (!(await this.describe()).features.includes('targeted_voice_interrupt'))
      throw new FleetError('capability_unavailable', 'Live voice requires an updated supervisor.');
    guard?.();
    try { return await this.call('interrupt_voice_v2', request) as InterruptReceipt; }
    catch (error) {
      const failure = normalizeError(error);
      if (failure.message.includes('session_changed:')) throw new FleetError('stale_state', 'Agent session changed.');
      throw failure;
    }
  }

  async interruptV2(commandId: string): Promise<InterruptReceipt & { commandId: string }> {
    const receipt = await this.call('interrupt_v2', { commandId }) as
      Record<string, unknown> & { commandId: string };
    return {
      ...receipt,
      accepted: true,
      state: receipt.state === 'forced' ? 'forced' : 'settled',
      ...(typeof receipt.reasonCode === 'string' ? { reasonCode: receipt.reasonCode } : {}),
    };
  }

  async respondPermissionV2(request: {
    commandId: string; permissionId: string; optionId: string; sessionGeneration: string; feedback?: string;
  }): Promise<{ accepted: true; commandId: string }> {
    try {
      return await this.call('respond_permission_v2', request) as {
        accepted: true; commandId: string;
      };
    } catch (error) {
      const fleetError = normalizeError(error);
      if (fleetError.message.includes('stale_state'))
        throw new FleetError('stale_state',
          'permission is settled, expired, invalid, or belongs to another session generation');
      throw fleetError;
    }
  }

  async followConversation(request: LegacyConversationFollowRequest | PassiveConversationFollow): Promise<ConversationFollowHandle> {
    const passive = 'controller' in request ? request : undefined;
    let sawPage = false;
    let closed = false;
    let role: ConversationRoleObservation | undefined;
    let unsubscribeRole: (() => void) | undefined;
    let lifetime: string | undefined;
    let roleRevision = -1;
    let silence: ReturnType<typeof setTimeout> | undefined;
    let lastControlHeartbeat = Date.now();
    const armSilence = () => {
      if (silence) clearTimeout(silence);
      silence = setTimeout(() => {
        // Liveness only: no role/session snapshots, regardless of web traffic.
        if (Date.now() - lastControlHeartbeat >= 45_000) {
          this.controlHealthy = false; finish('control-silent');
        } else armSilence();
      }, Math.max(1, 45_000 - (Date.now() - lastControlHeartbeat)));
      silence.unref?.();
    };
    let follow: Awaited<ReturnType<typeof followConversation>> | undefined;
    const finish = (reason?: string) => {
      if (closed) return;
      closed = true;
      passive?.signal?.removeEventListener('abort', aborted);
      if (silence) clearTimeout(silence);
      unsubscribeRole?.();
      if (!passive?.roleObservation) role?.dispose();
      follow?.close();
      request.onClose(reason);
    };
    const aborted = () => finish('conversation follow aborted');
    passive?.signal?.addEventListener('abort', aborted, {once:true});
    if (passive?.signal?.aborted) aborted();
    if (closed) return {close:()=>{}};
    try {
      if (passive) {
        const changed = (state: ConversationRoleState) => {
          if (closed || state.roleRevision <= roleRevision) return;
          roleRevision = state.roleRevision;
          passive.onRole?.(state);
          if (state.health !== 'healthy') { this.controlHealthy = false; finish(state.failure ?? 'role-observation-unavailable'); }
          else if (lifetime !== undefined && (state.roleLifetime !== lifetime || state.availability !== 'available' || state.stateDir !== this.stateDir)) finish('role-replaced');
          lifetime = state.roleLifetime;
        };
        role = passive.roleObservation ?? this.observeRole?.(() => {});
        if (role) {
          const registration = role.subscribe(changed);
          unsubscribeRole = registration.unsubscribe;
          const initial = registration.snapshot;
          changed(initial);
          if (initial.availability !== 'available' || initial.stateDir !== this.stateDir) finish('role-unavailable');
          if (closed) return { close: () => {} };
        }
        armSilence();
      }
      follow = await this.openFollow(this.stateDir, passive ? { controller: false, expectedGeneration: passive.expectedGeneration, after: passive.after, signal: passive.signal } : (request as LegacyConversationFollowRequest).after, message => {
        if (closed) return;
        if (passive) {
          // A delayed callback must not revive an already elapsed source deadline.
          if (Date.now() - lastControlHeartbeat >= 45_000) { this.controlHealthy = false; finish('control-silent'); return; }
          if (message.controlHeartbeat === true || message.conversationReplay || message.conversationReady || message.conversationEvent || message.conversationState) {
            lastControlHeartbeat = Date.now(); this.controlHealthy = true; armSilence();
          }
          if (message.controlHeartbeat === true) return;
        }
        if (message.ok === false) { finish(String(message.error ?? 'conversation follow refused')); return; }
        if (message.conversationEvent) { request.onEvent(message.conversationEvent as ConversationEventV1); return; }
        if (passive) {
          if (message.conversationReplay) passive.onReplay(message.conversationReplay as ConversationReplayPage);
          else if (message.conversationReady) passive.onReady(message.conversationReady as ConversationReplayReady);
          else if (message.conversationState) passive.onState(message.conversationState as ConversationObservationState);
        } else if (!sawPage) {
          sawPage = true;
          (request as LegacyConversationFollowRequest).onPage(message.result as ConversationPageView);
        }
      });
      // Abort may win while the connector is still creating its handle.
      if (closed || passive?.signal?.aborted) { follow.close(); finish('conversation follow aborted'); }
      else {
        follow.socket.once('close', () => finish());
        follow.socket.once('error', error => finish((error as Error).message));
        if (follow.socket.destroyed) finish();
      }
      return { close: () => finish() };
    } catch (error) { finish((error as Error).message); throw error; }
  }

  async respondPermission(request: {
    permissionId: string; optionId: string;
  }): Promise<{ accepted: true }> {
    await this.call('respond_permission', request);
    return { accepted: true };
  }

  private async call(
    command: Parameters<typeof controlRequest>[1]['command'],
    fields: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    try {
      const response = await this.request(
        this.stateDir, { command, ...fields } as Parameters<typeof controlRequest>[1], 5_000,...(signal?[signal]:[]));
      if (!response.ok)
        throw new FleetError(
          response.kind === 'offline' ? 'offline'
            : response.kind === 'control-unavailable' ? 'control_unavailable'
            : response.kind === 'timeout' ? 'timeout'
            : response.kind === 'rejected' ? 'rejected' : 'backend_failure',
          response.error ?? `${command} failed`,
          { provesOffline: response.kind === 'offline' },
        );
      return response.result;
    } catch (error) { throw normalizeError(error); }
  }
}

/** @deprecated Compatibility name; control is provider-neutral. */
export { RoleSessionControlAdapter as AcpRoleSessionAdapter };
