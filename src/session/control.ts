import { isSessionBackend } from './backends.js';
import { sessionIdentityCid } from './conversation-identity.js';
import { canonicalAddress } from '../ours-address.js';
import { MAX_FILE_REFERENCE_RESPONSE_BYTES, type FileReferenceHandler, type FileReferenceRequest } from '../file-delivery/reference.js';
import type { LayoutControlRequest } from '../rooms-tasks/layout-control.js';
import type { SupervisorCorrespondence, AgentHistoryQuery } from '../agent-ours/correspondence.js';
import { socketPath as privateSocketPath } from '../socket-path.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

import type { FeedReplyOrigin } from './conversation-types.js';
import { SessionControlError } from './types.js';
import { MAX_CONVERSATION_RECORD_BYTES, startConversationReplay, type PassiveConversationFollowRequest } from './conversation-replay.js';
import type { AgentSession, ControlFailureKind, SessionEvent, SessionSnapshot } from './types.js';
import type {
  OwnerChannelHandle, OwnerChannelManagementRequest,
} from '../owner-channel/channel.js';
import type { TemplateControl } from '../reminders/template-control.js';
import type { SpawnOpts } from '../spawn.js';
import type { ManagedFleetSpawnResult } from '../fleet-proxy.js';
import {
  validateFleetAuditBegin, validateFleetAuditFinish, validateFleetAuditPresentations,
  type FleetAuditAttempt, type FleetAuditPresentation, type FleetCommandOutcomeClass,
} from '../fleet-command-audit.js';
import {
  interruptSession, queueSessionPrompt, respondSessionPermission, respondSessionPermissionV2,
} from '../application/session-mutations.js';

const MAX_LINE_BYTES = 64 * 1024;
/** Fleet notices a running agent may receive over `fleet_notice`. */
const FLEET_NOTICE_KINDS = new Set(['owner_channel']);

export interface ControlRequest {
  version: 1 | 2 | 3;
  id: string;
  token: string;
  change?: import('./model-settings.js').Change;
  command: 'submit_local_prompt' | 'interrupt_local' | 'respond_local_permission'
    | 'model_settings' | 'status' | 'snapshot' | 'submit_prompt' | 'respond_permission' | 'interrupt' | 'follow' | 'events_since' | 'owner_channel_manage'
    | 'loop_status' | 'loop_run_now' | 'loop_disable' | 'loop_enable' | 'reload_config'
    | 'conversation_page' | 'conversation_follow' | 'submit_prompt_v2' | 'submit_voice_prompt' | 'interrupt_v2' | 'interrupt_voice_v2'
    | 'layout_control' | 'channel_contacts' | 'agent_contacts' | 'agent_history' | 'respond_permission_v2' | 'fleet_spawn' | 'fleet_audit_begin' | 'fleet_audit_present' | 'fleet_audit_finish' | 'file_read'
    | 'fleet_notice';
  fileReference?: FileReferenceRequest;
  layout?: LayoutControlRequest;
  agentHistory?: AgentHistoryQuery;
  text?: string;
  expectedSessionGeneration?: string;
  /** Admit only when this supervisor's bound identity CID is this one (`identity_bound_prompts`). */
  expectedIdentityCid?: string;
  feedReply?: FeedReplyOrigin;
  requireIdle?: boolean;
  promptId?: string;
  permissionId?: string;
  optionId?: string;
  since?: number;
  /** Existing clients omit this and remain interactive controllers. */
  controller?: boolean;
  ownerChannel?: OwnerChannelManagementRequest;
  loop?: string;
  // ── conversation v3 fields ──────────────────────────────────────────────────
  /** Conversation cursor: replay strictly after this durable seq. */
  after?: string | number;
  expectedGeneration?: string;
  limit?: number;
  /** Idempotency key for v3 mutations. */
  commandId?: string;
  /** Browser-session digest recorded as the acting principal. */
  actor?: string;
  /** Server-stamped provenance. User-controlled text cannot set this field. */
  source?: 'owner_admin_console';
  /** A Fleet notice kind for `fleet_notice` (allowlisted; never an owner prompt). */
  notice?: string;
  /** Runner generation shown with a permission card. */
  sessionGeneration?: string;
  /** Typed managed-spawn request accepted only over the authenticated role control plane. */
  spawn?: SpawnOpts;
  audit?: {
    requestId?: string;
    argv?: string[];
    correlationId?: string;
    class?: FleetCommandOutcomeClass;
    exitCode?: number;
    effect?: 'not_started' | 'completed' | 'unknown';
    resourceIds?: Record<string, string>;
    presentations?: FleetAuditPresentation[];
  };
}

/** Commands that require protocol version 3. */
const V3_COMMANDS = new Set<ControlRequest['command']>([
  'conversation_page', 'conversation_follow', 'submit_prompt_v2', 'submit_voice_prompt', 'interrupt_v2', 'interrupt_voice_v2',
  'respond_permission_v2', 'submit_local_prompt', 'interrupt_local', 'respond_local_permission',
]);

export interface ControlResponse {
  version: 1;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** Why it failed, so the caller does not have to guess from the text. */
  kind?: ControlFailureKind;
}

export interface RetainedEventPage {
  events: SessionEvent[];
  snapshot: SessionSnapshot;
  firstSeq: number;
  lastSeq: number;
  truncated: boolean;
}

/** The one retained-range projection shared by polling and live-follow admission. */
export function retainedEventPage(session: AgentSession, since: number): RetainedEventPage {
  const events = session.eventsSince(since);
  const all = session.eventsSince(0);
  return {
    events,
    snapshot: session.snapshot(),
    firstSeq: all[0]?.seq ?? 0,
    lastSeq: all.at(-1)?.seq ?? 0,
    truncated: Boolean(all[0] && since > 0 && since < all[0].seq - 1),
  };
}

/**
 * One line saying what a control failure does — and does not — prove about the
 * agent. Only `offline` is evidence that it is gone; every other kind used to
 * be rendered as "is not running", which is how a busy agent got restarted.
 */
export function livenessNote(kind: ControlFailureKind, name: string): string {
  switch (kind) {
    case 'offline':
      return `'${name}' is confirmed offline.`;
    case 'control-unavailable':
      return `this says nothing about whether '${name}' is alive — its control plane did not answer; ` +
        `check: ours-fleet status ${name}`;
    case 'timeout':
      return `'${name}' did not answer in time; a busy agent looks exactly like this. ` +
        `Check: ours-fleet status ${name}`;
    case 'rejected':
      return `'${name}' is running and refused the request.`;
    case 'backend':
      return `this is a transport failure, not evidence that '${name}' is gone; ` +
        `check: ours-fleet status ${name}`;
  }
}

/**
 * The result taxonomy an overseer judges a role by.
 *
 * One console command is not a liveness verdict. `peek` and `send` can fail for
 * five distinct reasons and succeed for one, and only ONE of the six says the
 * agent is gone — collapsing them into "not running" is how busy agents got
 * restarted. This is the single definition of that vocabulary: the generated
 * briefing renders it, and the shipped oversee-agents skills quote it. The
 * per-result wording comes from `livenessNote` rather than being restated, so
 * the words an overseer reads in its instructions are the words the CLI prints.
 */
export interface OversightResult {
  /** What the command reported: the one success, or the failure kind. */
  result: 'queued' | ControlFailureKind;
  /** What it proves about the agent. */
  meaning: string;
  /** What the overseer does next. */
  action: string;
  /**
   * Whether this result ALONE justifies restarting the role. True for exactly
   * one result. Every other one requires corroboration before touching a role
   * that may simply be working.
   */
  restartJustified: boolean;
}

/** The taxonomy, in the order generated guidance presents it. */
export function oversightTaxonomy(name = '<Name>'): OversightResult[] {
  return [
    {
      result: 'queued',
      meaning: `the session accepted the prompt for '${name}'; a turn already running is not a failure.`,
      action: 'Nothing. Do not resend, and do not read the absence of a reply as a stall — '
        + `check progress with: ours-fleet peek ${name}`,
      restartJustified: false,
    },
    {
      result: 'timeout',
      meaning: livenessNote('timeout', name),
      action: 'Treat delivery as UNCERTAIN — the request may already have been acted on, so do not '
        + 'resend it blindly.',
      restartJustified: false,
    },
    {
      result: 'rejected',
      meaning: livenessNote('rejected', name),
      action: 'Fix the request, not the agent. A refusal is proof of life.',
      restartJustified: false,
    },
    {
      result: 'control-unavailable',
      meaning: livenessNote('control-unavailable', name),
      action: 'Read the role logs as well. The control plane and the agent are separate things, '
        + 'and one being unreachable is not evidence about the other.',
      restartJustified: false,
    },
    {
      result: 'backend',
      meaning: livenessNote('backend', name),
      action: 'Investigate the transport, not the agent.',
      restartJustified: false,
    },
    {
      result: 'offline',
      meaning: livenessNote('offline', name),
      action: `This is the ONLY result that justifies a restart on its own: ours-fleet restart ${name} `
        + 'for a permanent role. Read the logs first.',
      restartJustified: true,
    },
  ];
}

/**
 * The taxonomy as guidance lines, for a briefing or any generated document.
 * The shipped oversee-agents skills carry these same lines, and a test holds
 * them to it — so an overseer reading its briefing and an overseer reading the
 * skill cannot be given different rules.
 */
export function oversightTaxonomyLines(name = '<Name>'): string[] {
  return oversightTaxonomy(name).map(r => `- **${r.result}** — ${r.meaning} → ${r.action}`);
}

export const controlSocketPath = (stateDir: string) => privateSocketPath(join(stateDir, '.control.sock'));
export const controlTokenPath = (stateDir: string) => join(stateDir, '.control-token');

function sameToken(actual: string, supplied: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Private, versioned JSONL control plane for CLI and future console frontends. */
export class RoleControlServer {
  private readonly server: Server;
  private readonly socketPath: string;
  private readonly token: string;
  private readonly sockets = new Set<Socket>();
  // Local decisions are scoped to this process generation. A replacement
  // rejects stale requests. Never evict a live interrupt and let its retry
  // cancel another turn.
  private readonly localDecisions = new Map<string, { signature: string; receipt: Promise<unknown> }>();
  /** Interrupt idempotency: same command id returns the first receipt. */
  private readonly interruptCommands = new Map<string, unknown>();
  /** A Stop retried while its first attempt is settling joins that attempt instead of cancelling the next turn. */
  private readonly interruptsInFlight = new Map<string, Promise<unknown>>();
  private fileReferenceReader?: FileReferenceHandler;
  private fileReadBusy = false;
  setFileReferenceReader(handler: FileReferenceHandler): void { this.fileReferenceReader = handler; }
  private correspondence?: SupervisorCorrespondence;
  setCorrespondence(value: SupervisorCorrespondence):void { this.correspondence=value; }
  private ownerChannel?: OwnerChannelHandle;
  private loopManager?: TemplateControl;
  private reloadConfig?: () => Promise<unknown>;
  private layoutControl?: (request: LayoutControlRequest) => Promise<unknown>;
  setLayoutControl(handler: (request: LayoutControlRequest) => Promise<unknown>): void { this.layoutControl = handler; }
  private fleetSpawner?: (options: SpawnOpts) => Promise<ManagedFleetSpawnResult>;
  private fleetAuditor?: {
    begin(requestId: string, argv: string[]): Promise<FleetAuditAttempt>;
    finish(input: {
      correlationId: string; class: FleetCommandOutcomeClass; exitCode?: number;
      effect: 'not_started' | 'completed' | 'unknown'; resourceIds?: Record<string, string>;
      presentations?: FleetAuditPresentation[];
    }): Promise<FleetAuditAttempt>;
    present(presentations: FleetAuditPresentation[]): Promise<void>;
  };

  constructor(
    private readonly stateDir: string,
    private readonly session: AgentSession,
    private readonly log: (line: string) => void,
  ) {
    this.socketPath = controlSocketPath(stateDir);
    const tokenPath = controlTokenPath(stateDir);
    this.token = existsSync(tokenPath)
      ? readFileSync(tokenPath, 'utf8').trim()
      : randomBytes(32).toString('hex');
    writeFileSync(tokenPath, this.token + '\n', { mode: 0o600 });
    rmSync(this.socketPath, { force: true });
    this.server = createServer(socket => this.accept(socket));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        this.server.off('error', reject);
        try { chmodSync(this.socketPath, 0o600); } catch { /* platform dependent */ }
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    rmSync(this.socketPath, { force: true });
  }

  /** Attach only the already-started supervisor-owned channel client. */
  setOwnerChannel(ownerChannel: OwnerChannelHandle | undefined): void {
    this.ownerChannel = ownerChannel;
  }

  setLoopManager(loopManager: TemplateControl | undefined): void {
    this.loopManager = loopManager;
  }

  setConfigReloader(reloadConfig: (() => Promise<unknown>) | undefined): void {
    this.reloadConfig = reloadConfig;
  }

  setFleetSpawner(
    fleetSpawner: ((options: SpawnOpts) => Promise<ManagedFleetSpawnResult>) | undefined,
  ): void {
    this.fleetSpawner = fleetSpawner;
  }

  setFleetAuditor(auditor: RoleControlServer['fleetAuditor']): void { this.fleetAuditor = auditor; }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let unsubscribe: (() => void) | undefined;
    let controllerAttached = false;
    socket.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        socket.destroy(new Error('control request too large'));
        return;
      }
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        void this.handle(line, socket).then(follow => {
          if (follow) {
            if (socket.destroyed) { follow.stop(); if (follow.controller) this.session.setControllerAttached(false); return; }
            if (unsubscribe) {
              unsubscribe();
              if (controllerAttached) this.session.setControllerAttached(false);
            }
            unsubscribe = follow.stop;
            controllerAttached = follow.controller;
          }
        });
      }
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
      if (unsubscribe) {
        unsubscribe();
        if (controllerAttached) this.session.setControllerAttached(false);
      }
    });
    socket.on('error', error => this.log(`control socket: ${error.message}`));
  }

  private async handle(
    line: string, socket: Socket,
  ): Promise<{ stop: () => void; controller: boolean } | undefined> {
    let request: ControlRequest;
    try { request = JSON.parse(line) as ControlRequest; }
    catch {
      this.write(socket, { version: 1, id: '?', ok: false, error: 'invalid JSON' });
      return;
    }
    if (![1, 2, 3].includes(request.version) || typeof request.id !== 'string'
        || !sameToken(this.token, request.token ?? '')) {
      this.write(socket, { version: 1, id: request.id ?? '?', ok: false, error: 'unauthorized' });
      return;
    }
    try {
      switch (request.command) {
        case 'model_settings': {
          if (!this.session.configureModel) throw new SessionControlError('rejected','SETTINGS_UNSUPPORTED');
          const result = await this.session.configureModel(request.change);
          this.write(socket, {version:1,id:request.id,ok:true,result});
          return;
        }
        case 'file_read': {
          const input = request.fileReference;
          if (!input || !isSessionBackend(input.sourceBackend) || typeof input.path !== 'string' || typeof input.sourceSessionId !== 'string' || !input.sourceSessionId
              || typeof input.expectedSessionGeneration !== 'string' || !input.expectedSessionGeneration)
            throw new SessionControlError('rejected', 'INVALID_FILE_REFERENCE_REQUEST');
          const checkCurrent = () => {
            const snapshot = this.session.snapshot();
            if (!snapshot.alive || ['offline','failed','starting'].includes(snapshot.readiness))
              throw new SessionControlError('offline', 'FILE_SESSION_UNAVAILABLE');
            if (snapshot.backend !== input.sourceBackend || snapshot.sessionId !== input.sourceSessionId
                || this.session.conversationPage?.({limit: 1}).snapshot.sessionGeneration !== input.expectedSessionGeneration)
              throw new SessionControlError('rejected', 'STALE_FILE_REFERENCE');
          };
          checkCurrent();
          if (!this.fileReferenceReader) throw new SessionControlError('rejected', 'FILE_BRIDGE_UNAVAILABLE');
          if (this.fileReadBusy) throw new SessionControlError('rejected', 'FILE_READ_BUSY');
          this.fileReadBusy = true;
          const owner = new AbortController();
          const abort = () => owner.abort();
          socket.once('close', abort);
          if (socket.destroyed) abort();
          try {
            const result = await this.fileReferenceReader(input, owner.signal, checkCurrent);
            checkCurrent(); owner.signal.throwIfAborted();
            this.write(socket, {version: 1, id: request.id, ok: true, result});
          } finally { socket.off('close', abort); this.fileReadBusy = false; }
          return;
        }
        case 'status':
        case 'snapshot':
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: {
              ...this.session.snapshot(),
              ownerChannelCid: this.ownerChannel?.ownerChannelCid?.(),
              protocolVersion: this.session.conversationPage ? 3 : 2,
              features: [
                'events_since', 'observer_follow', 'retained_range',
                ...(this.session.configureModel ? ['model_settings_v1'] : []),
                ...(this.fileReferenceReader ? ['file_references_v1'] : []),
                ...(this.correspondence ? ['agent_correspondence'] : []),
              ...(this.correspondence?.channelContacts ? ['channel_contacts'] : []),
                ...(this.session.conversationPage ? ['conversation_v3'] : []),
                ...this.observationFeatures(),
                ...(this.session.submitLocalPrompt && this.session.respondPermissionV2 && this.session.conversationPage
                  && this.session.subscribeConversation ? ['local_console_v1'] : []),
                ...(this.session.submitPromptBrowser ? ['generation_bound_prompts', 'identity_bound_prompts', 'feed_reply_origin_v1'] : []),
                'fleet_notice_v1',
                ...(this.session.liveVoiceSupported ? ['idle_bound_prompts', 'targeted_voice_interrupt'] : []),
                ...(this.session.capabilities?.steering ? ['steering'] : []),
                ...(this.session.capabilities?.permissions ? ['permissions'] : []),
                ...(this.session.capabilities?.messagePhases ? ['message_phases'] : []),
              ],
            },
          });
          return;
        case 'submit_prompt': {
          if (!request.text?.trim())
            throw new SessionControlError('rejected', 'text is required');
          // Answer on QUEUE ACCEPTANCE, not on turn completion. A turn can run
          // for minutes; blocking here made every `send` into a busy agent time
          // out, and the timeout was then reported as a dead agent.
          const queued = await queueSessionPrompt(this.session, request.text, {
            origin: { kind: 'local-console' }, afterTool: true,
          });
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: {
              state: 'queued', promptId: queued.promptId, queuedBehind: queued.queuedBehind,
            },
          });
          return;
        }
        // A Fleet-generated configuration notice for the running agent (for example, the Owner's primary channel
        // changed in Ours App). It is queued as a supervisor notice (`fleet-monitor`): recorded as `fleet_monitor`
        // with no retained body, never as owner or human input. Only allowlisted kinds are accepted, with bounded text.
        case 'fleet_notice': {
          if (request.version !== 2 || !request.notice || !FLEET_NOTICE_KINDS.has(request.notice))
            throw new SessionControlError('rejected', 'unknown Fleet notice');
          if (!request.text?.trim() || Buffer.byteLength(request.text) > 4096)
            throw new SessionControlError('rejected', 'notice text is required and must be at most 4 KiB');
          const queued = await queueSessionPrompt(this.session, `[fleet-notice:${request.notice}] ${request.text}`, {
            // A configuration notice never cancels or steers the agent's current turn; it waits its turn.
            origin: { kind: 'fleet-monitor' }, interrupt: false, steer: false,
          });
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: { state: 'queued', promptId: queued.promptId, queuedBehind: queued.queuedBehind },
          });
          return;
        }
        case 'respond_permission': {
          if (!request.permissionId || !request.optionId)
            throw new SessionControlError('rejected', 'permissionId and optionId are required');
          const accepted = respondSessionPermission(
            this.session, request.permissionId, request.optionId);
          this.write(socket, {
            version: 1, id: request.id, ok: accepted,
            result: { accepted },
            error: accepted ? undefined : 'stale or invalid permission response',
            kind: accepted ? undefined : 'rejected',
          });
          return;
        }
        case 'interrupt': {
          // Forced recovery cancelled the turn just as surely as a cooperative
          // stop did. Report HOW, never as a failed operation.
          const outcome = await interruptSession(this.session, 'local-console');
          this.write(socket, { version: 1, id: request.id, ok: true, result: outcome });
          return;
        }
        case 'loop_status': {
          if (!this.loopManager)
            throw new SessionControlError('rejected', 'scheduled loops are unavailable for this role');
          this.write(socket, { version: 1, id: request.id, ok: true, result: this.loopManager.status() });
          return;
        }
        case 'loop_run_now':
        case 'loop_disable':
        case 'loop_enable': {
          if (request.version !== 2 || !request.loop)
            throw new SessionControlError('rejected', 'version 2 and loop name are required');
          if (!this.loopManager)
            throw new SessionControlError('rejected', 'scheduled loops are unavailable for this role');
          const result = request.command === 'loop_run_now'
            ? await this.loopManager.runNow(request.loop)
            : request.command === 'loop_disable'
              ? this.loopManager.disable(request.loop)
              : this.loopManager.enable(request.loop);
          this.write(socket, { version: 1, id: request.id, ok: true, result });
          return;
        }
        case 'reload_config': {
          if (request.version !== 2 || !this.reloadConfig)
            throw new SessionControlError('rejected', 'config reload is unavailable for this role');
          this.write(socket, {
            version: 1, id: request.id, ok: true, result: await this.reloadConfig(),
          });
          return;
        }
        case 'layout_control': {
          if (request.version !== 2 || !request.layout || !this.layoutControl)
            throw new SessionControlError('rejected', 'layout control unavailable');
          const result = await this.layoutControl(request.layout);
          this.write(socket, { version: 1, id: request.id, ok: true, result });
          return;
        }
        case 'fleet_spawn': {
          if (request.version !== 2 || !request.spawn || typeof request.spawn.name !== 'string')
            throw new SessionControlError('rejected', 'version 2 and typed spawn options are required');
          if (!this.fleetSpawner)
            throw new SessionControlError('rejected', 'managed fleet spawning is unavailable for this role');
          const result = await this.fleetSpawner(request.spawn);
          this.write(socket, { version: 1, id: request.id, ok: true, result });
          return;
        }
        case 'fleet_audit_begin': {
          if (!this.fleetAuditor) throw new SessionControlError('rejected', 'fleet auditing is unavailable');
          try { validateFleetAuditBegin(request.audit); }
          catch { throw new SessionControlError('rejected', 'valid fleet audit begin fields are required'); }
          const result = await this.fleetAuditor.begin(request.audit.requestId, request.audit.argv);
          this.write(socket, { version: 1, id: request.id, ok: true, result });
          return;
        }
        case 'fleet_audit_finish': {
          if (!this.fleetAuditor) throw new SessionControlError('rejected', 'fleet auditing is unavailable');
          try { validateFleetAuditFinish(request.audit); }
          catch { throw new SessionControlError('rejected', 'valid fleet audit finish fields are required'); }
          const audit = request.audit;
          const result = await this.fleetAuditor.finish({
            correlationId: audit.correlationId, class: audit.class, effect: audit.effect,
            ...(audit.exitCode === undefined ? {} : { exitCode: audit.exitCode }),
            ...(audit.resourceIds ? { resourceIds: audit.resourceIds } : {}),
            ...(audit.presentations ? { presentations: audit.presentations } : {}),
          });
          this.write(socket, { version: 1, id: request.id, ok: true, result });
          return;
        }
        case 'fleet_audit_present': {
          if (!this.fleetAuditor) throw new SessionControlError('rejected', 'fleet auditing is unavailable');
          try { validateFleetAuditPresentations(request.audit?.presentations); }
          catch { throw new SessionControlError('rejected', 'valid Fleet lifecycle presentations are required'); }
          await this.fleetAuditor.present(request.audit.presentations);
          this.write(socket, { version: 1, id: request.id, ok: true, result: { delivered: true } });
          return;
        }
        case 'channel_contacts': {
          if (!this.correspondence?.channelContacts)
            throw new SessionControlError('rejected', 'Channel directory unavailable.');
          let result: unknown;
          try { result = await this.correspondence.channelContacts(); }
          catch { throw new SessionControlError('rejected', 'Channel directory read failed.'); }
          this.write(socket, {version:1,id:request.id,ok:true,result});
          return;
        }
        case 'agent_contacts':
        case 'agent_history': {
          if(!this.correspondence) throw new SessionControlError('rejected','Supervisor correspondence API is unavailable; this session needs an updated supervisor.');
          const query=request.agentHistory;
          if(request.command==='agent_history' && (!query || !/^[a-f0-9]{64}$/i.test(query.peer_cid) || (query.limit!==undefined && (!Number.isInteger(query.limit)||query.limit<1||query.limit>200)) || (query.before_seq!==undefined && (!Number.isSafeInteger(query.before_seq)||query.before_seq<1))))
            throw new SessionControlError('rejected','Valid peer_cid, limit (1–200) and before_seq are required.');
          let result:unknown;
          try { result=request.command==='agent_contacts' ? await this.correspondence.contacts() : await this.correspondence.history(query!); }
          catch { throw new SessionControlError('rejected','Supervisor correspondence read failed; identity or transport is unavailable.'); }
          this.write(socket,{version:1,id:request.id,ok:true,result});return;
        }
        case 'owner_channel_manage': {
          if (!request.ownerChannel || typeof request.ownerChannel.action !== 'string')
            throw new SessionControlError('rejected', 'owner-channel management action is required');
          if (!this.ownerChannel)
            throw new SessionControlError('rejected', 'owner channel is disabled or unavailable for this role');
          const result = await this.ownerChannel.manage(request.ownerChannel);
          this.write(socket, { version: 1, id: request.id, ok: true, result });
          return;
        }
        case 'events_since': {
          const since = Number.isFinite(request.since) ? Number(request.since) : 0;
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: retainedEventPage(this.session, since),
          });
          return;
        }
        case 'follow': {
          const since = Number.isFinite(request.since) ? Number(request.since) : 0;
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: retainedEventPage(this.session, since),
          });
          const controller = request.controller !== false;
          if (controller) this.session.setControllerAttached(true);
          return { controller, stop: this.session.subscribe(event => {
            if (!socket.destroyed) socket.write(JSON.stringify({ version: 1, event }) + '\n');
          }) };
        }
        case 'conversation_page': {
          this.requireConversation(request);
          const page = this.session.conversationPage!({
            after: request.after === undefined ? undefined : String(request.after), limit: request.limit,
          });
          if (this.session.observeConversation) {
            try {
              const observation = this.session.observeConversation(() => {});
              try {
                if (observation.snapshot.observationFailure) {
                  page.snapshot = { ...page.snapshot, historyDegraded: true, observationFailure: 'capture_failed' };
                } else page.snapshot = observation.snapshot;
              } finally { observation.unsubscribe(); }
            } catch {
              // Canonical REST recovery remains usable without a live observation.
              // Never substitute a frozen capture/barrier for the current store page.
              page.snapshot = { ...page.snapshot, historyDegraded: true, observationFailure: 'capture_failed' };
            }
          }
          this.write(socket, { version: 1, id: request.id, ok: true, result: page });
          return;
        }
        case 'conversation_follow': {
          this.requireConversation(request);
          if (request.controller === false && request.expectedGeneration !== undefined) {
            let stopped = false;
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            let writing: Promise<void> = Promise.resolve();
            let lastQualifyingOutputAt = Date.now();
            const send = (message: Record<string, unknown>): Promise<void> => {
              const result = writing.then(async () => {
                if (message.controlHeartbeat === true && Date.now() - lastQualifyingOutputAt < 15_000) return;
                await writeMessage(message);
                lastQualifyingOutputAt = Date.now();
              });
              writing = result.catch(() => {});
              return result;
            };
            const writeMessage = async (message: Record<string, unknown>) => {
              // Stream one replay record progressively; don't queue a valid 16 MiB record
              // into the 8 MiB pending-output budget. Framing is owned by the transport.
              const bytes = Buffer.from(JSON.stringify({ version: 1, ...message }) + '\n');
              for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
                if (stopped || socket.destroyed) throw new Error('conversation socket closed');
                if (!socket.write(bytes.subarray(offset, offset + 64 * 1024))) {
                  await new Promise<void>((resolve, reject) => {
                    const cleanup = () => { socket.off('drain', drained); socket.off('close', ended); socket.off('error', failed); };
                    const drained = () => { cleanup(); resolve(); };
                    const ended = () => { cleanup(); reject(new Error('conversation socket closed')); };
                    const failed = (error: Error) => { cleanup(); reject(error); };
                    socket.once('drain', drained); socket.once('close', ended); socket.once('error', failed);
                  });
                }
              }
            };
            const follow = startConversationReplay(this.session, {
              expectedGeneration: request.expectedGeneration, after: request.after === undefined ? 0 : Number(request.after), controller: false,
            }, {
              replay: page => send({ conversationReplay: page }),
              ready: ready => send({ conversationReady: ready }),
              event: event => send({ conversationEvent: event }),
              state: state => send({ conversationState: state }),
              close: reason => {
                stopped = true; if (heartbeat) clearInterval(heartbeat);
                if (reason && !socket.destroyed) socket.end(JSON.stringify({ version: 1, id: request.id, ok: false, error: reason }) + '\n');
              },
            });
            const stop = () => { stopped = true; if (heartbeat) clearInterval(heartbeat); follow.close(); };
            let heartbeatPending = false;
            if (!stopped) {
              heartbeat = setInterval(() => {
                if (heartbeatPending || stopped) return;
                heartbeatPending = true;
                void send({ controlHeartbeat: true }).catch(() => { stop(); socket.destroy(); })
                  .finally(() => { heartbeatPending = false; });
              }, 15_000);
              heartbeat.unref();
            }
            socket.once('close', stop);
            return { controller: false, stop: () => { socket.off('close', stop); stop(); } };
          }
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: this.session.conversationPage!({
              after: request.after === undefined ? undefined : String(request.after), limit: request.limit,
            }),
          });
          // A live conversation view is an attached controller (it can answer
          // permission requests; requests wait for the Owner either way).
          const controller = request.controller !== false;
          if (controller) this.session.setControllerAttached(true);
          return { controller, stop: this.session.subscribeConversation!(event => {
            if (!socket.destroyed)
              socket.write(JSON.stringify({ version: 1, conversationEvent: event }) + '\n');
          }) };
        }
        case 'submit_local_prompt': {
          this.requireConversation(request);
          if (!this.session.submitLocalPrompt || !request.commandId?.trim() || request.commandId.length > 200 ||
              !request.text?.trim() || Buffer.byteLength(request.text) > 32 * 1024 || !request.expectedSessionGeneration?.trim() ||
              request.source !== undefined || request.actor !== undefined || request.feedReply !== undefined ||
              request.expectedIdentityCid !== undefined || request.requireIdle !== undefined)
            throw new SessionControlError('rejected', 'Invalid local console submission.');
          try {
            const receipt = await this.session.submitLocalPrompt({
              commandId: request.commandId, text: request.text, source: 'local_console',
              expectedSessionGeneration: request.expectedSessionGeneration,
            });
            this.write(socket, { version: 1, id: request.id, ok: true, result: receipt });
          } catch (error) {
            if ((error as Error).name === 'IdempotencyConflictError')
              throw new SessionControlError('rejected', 'idempotency_conflict: this command id was used for a different prompt');
            throw error;
          }
          return;
        }
        case 'interrupt_local':
        case 'respond_local_permission': {
          this.requireConversation(request);
          const { commandId, sessionGeneration, permissionId, optionId } = request;
          if (!commandId?.trim() || commandId.length > 200 || !sessionGeneration?.trim() ||
              sessionGeneration !== this.session.snapshot().generation)
            throw new SessionControlError('rejected', 'stale_state: console generation changed.');
          const signature = JSON.stringify([request.command, sessionGeneration, permissionId, optionId]);
          let attempt = this.localDecisions.get(commandId);
          if (attempt && attempt.signature !== signature)
            throw new SessionControlError('rejected', 'idempotency_conflict: console decision changed.');
          if (!attempt) {
            const base = { accepted: true, commandId, sessionGeneration };
            if (request.command === 'interrupt_local') {
              const receipt = interruptSession(this.session, 'local-console').then(outcome => ({ ...base, ...outcome }));
              attempt = { signature, receipt };
            } else {
              if (!permissionId?.trim() || !optionId?.trim() ||
                  respondSessionPermissionV2(this.session, permissionId, optionId, sessionGeneration) !== 'accepted')
                throw new SessionControlError('rejected', 'stale_state: permission unavailable.');
              attempt = { signature, receipt: Promise.resolve(base) };
            }
            this.localDecisions.set(commandId, attempt);
          }
          this.write(socket, { version: 1, id: request.id, ok: true, result: await attempt.receipt });
          return;
        }
        case 'submit_voice_prompt':
        case 'submit_prompt_v2': {
          if (request.command === 'submit_voice_prompt' && !request.expectedSessionGeneration?.trim())
            throw new SessionControlError('rejected', 'expectedSessionGeneration is required');
          this.requireConversation(request);
          if (!request.commandId?.trim() || !request.text?.trim() || !request.actor?.trim()
              || request.source !== 'owner_admin_console')
            throw new SessionControlError('rejected',
              'commandId, text, actor and authenticated source are required');
          if (request.feedReply !== undefined && (!request.feedReply
              || typeof request.feedReply.statusId !== 'string' || !request.feedReply.statusId
              || request.feedReply.statusId.length > 512 || !request.expectedIdentityCid))
            throw new SessionControlError('rejected', 'Feed reply origin and identity are required');
          if (!this.session.submitPromptBrowser)
            throw new SessionControlError('rejected', 'browser prompt admission is unavailable for this role');
          // Identity fence, checked by the receiving supervisor right before admission: its own bridge descriptor
          // names the identity this session is bound to now.
          const verify = () => {
            if (request.expectedIdentityCid !== undefined && sessionIdentityCid(this.stateDir) !== canonicalAddress(request.expectedIdentityCid))
              throw new SessionControlError('rejected', 'identity_mismatch: this session is bound to a different identity');
          };
          verify();
          try {
            const receipt = await this.session.submitPromptBrowser({
              commandId: request.commandId, text: request.text,
              expectedIdentityCid: request.expectedIdentityCid,
              source: 'owner_admin_console', actorBrowserSession: request.actor, feedReply: request.feedReply,
              expectedSessionGeneration: request.expectedSessionGeneration, requireIdle: request.requireIdle === true,
            }, verify);
            this.write(socket, { version: 1, id: request.id, ok: true, result: receipt });
          } catch (error) {
            if ((error as Error).name === 'IdempotencyConflictError')
              throw new SessionControlError('rejected',
                'idempotency_conflict: this command id was used for a different prompt');
            throw error;
          }
          return;
        }
        case 'interrupt_voice_v2': {
          this.requireConversation(request);
          if (!request.commandId?.trim() || !request.expectedSessionGeneration?.trim() || !request.promptId?.trim())
            throw new SessionControlError('rejected', 'commandId, expectedSessionGeneration and promptId are required');
          if (!this.session.interruptPrompt) throw new SessionControlError('rejected', 'targeted voice interrupt unavailable');
          const key = 'voice:' + request.commandId;
          const signature = JSON.stringify([request.expectedSessionGeneration, request.promptId]);
          const existing = this.interruptCommands.get(key) as { signature: string; receipt: unknown } | undefined;
          if (existing) {
            if (existing.signature !== signature) throw new SessionControlError('rejected', 'idempotency_conflict: interrupt target changed');
            this.write(socket, { version: 1, id: request.id, ok: true, result: existing.receipt }); return;
          }
          const outcome = await this.session.interruptPrompt(request.expectedSessionGeneration, request.promptId);
          const receipt = { accepted: true, commandId: request.commandId, ...outcome };
          this.interruptCommands.set(key, { signature, receipt });
          if (this.interruptCommands.size > 200) this.interruptCommands.delete(this.interruptCommands.keys().next().value!);
          this.write(socket, { version: 1, id: request.id, ok: true, result: receipt });
          return;
        }
        case 'interrupt_v2': {
          this.requireConversation(request);
          if (!request.commandId?.trim())
            throw new SessionControlError('rejected', 'commandId is required');
          const existing = this.interruptCommands.get(request.commandId);
          if (existing) {
            this.write(socket, { version: 1, id: request.id, ok: true, result: existing });
            return;
          }
          const commandId = request.commandId;
          let attempt = this.interruptsInFlight.get(commandId);
          if (!attempt) {
            attempt = interruptSession(this.session, 'local-console').then(outcome => {
              const receipt = { accepted: true, commandId, at: new Date().toISOString(), ...outcome };
              this.interruptCommands.set(commandId, receipt);
              if (this.interruptCommands.size > 200) {
                const oldest = this.interruptCommands.keys().next().value as string;
                this.interruptCommands.delete(oldest);
              }
              return receipt;
            }).finally(() => this.interruptsInFlight.delete(commandId));
            this.interruptsInFlight.set(commandId, attempt);
          }
          this.write(socket, { version: 1, id: request.id, ok: true, result: await attempt });
          return;
        }
        case 'respond_permission_v2': {
          this.requireConversation(request);
          if (!request.commandId?.trim() || !request.permissionId?.trim()
              || !request.optionId?.trim() || !request.sessionGeneration?.trim())
            throw new SessionControlError('rejected',
              'commandId, permissionId, optionId and sessionGeneration are required');
          const result = respondSessionPermissionV2(
            this.session,
            request.permissionId, request.optionId, request.sessionGeneration);
          if (result === 'unavailable')
            throw new SessionControlError('rejected',
              'generation-bound permission responses are unavailable for this role');
          if (result === 'stale')
            throw new SessionControlError('rejected',
              'stale_state: permission is settled, expired, invalid, or belongs to another session generation');
          this.write(socket, {
            version: 1, id: request.id, ok: true,
            result: { accepted: true, commandId: request.commandId },
          });
          return;
        }
      }
    } catch (error) {
      // Carry the session's own classification to the caller. Losing it here is
      // what forced the CLI to invent one.
      this.write(socket, {
        version: 1,
        id: request.id,
        ok: false,
        error: (error as Error)?.message ?? String(error),
        kind: error instanceof SessionControlError ? error.kind : 'backend',
      });
    }
  }

  /** Version and capability gate shared by every conversation v3 command. */
  private requireConversation(request: ControlRequest): void {
    if (request.version !== 3)
      throw new SessionControlError('rejected', 'protocol version 3 is required for conversation commands');
    if (!this.session.conversationPage || !this.session.subscribeConversation)
      throw new SessionControlError('rejected', 'this role has no conversation ledger');
  }

  private observationFeatures(): string[] {
    if (!this.session.observeConversation || !this.session.replayConversation || !this.session.subscribeConversation || !this.session.subscribeConversationFailure) return [];
    try {
      const observation = this.session.observeConversation(() => {});
      try { return observation.snapshot.observationFailure || !this.session.conversationReplayAvailable?.(observation.snapshot.sessionGeneration)
        ? [] : ['conversation_observation', 'control_heartbeat']; }
      finally { observation.unsubscribe(); }
    } catch { return []; }
  }

  private write(socket: Socket, response: ControlResponse): void {
    if (!socket.destroyed) socket.write(JSON.stringify(response) + '\n');
  }
}

/**
 * Send one control request. Every failure mode is classified: a missing token
 * or socket is `control-unavailable`, a silent server is `timeout`, and a
 * response that is not parseable JSON is `backend`. The caller never has to
 * infer liveness from an exception message.
 */
export async function controlRequest(
  stateDir: string,
  request: Omit<ControlRequest, 'version' | 'id' | 'token'>,
  timeoutMs = 120_000,
  signal?: AbortSignal,
): Promise<ControlResponse> {
  signal?.throwIfAborted();
  let token: string;
  try { token = readFileSync(controlTokenPath(stateDir), 'utf8').trim(); }
  catch (error) {
    throw new SessionControlError('control-unavailable',
      `cannot read the role control token: ${(error as Error)?.message ?? String(error)}`);
  }
  const id = randomUUID();
  const socket = createConnection(controlSocketPath(stateDir));
  socket.setEncoding('utf8');
  return new Promise<ControlResponse>((resolve, reject) => {
    let settled = false, expiry: ReturnType<typeof setImmediate> | undefined;
    const settle = () => { settled = true; clearTimeout(timer); if (expiry) clearImmediate(expiry); signal?.removeEventListener('abort', abort); };
    const abort = () => { if (!settled) { settle(); socket.destroy(); reject(signal?.reason ?? new Error('File request aborted')); } };
    // Timers run before pending I/O. When this process was busy past the deadline, a reply
    // already waiting on the socket is still unread: give it the next poll phase before
    // declaring the supervisor silent. That is one event-loop turn, not added time; a reply
    // arriving within that turn is accepted, and a silent supervisor fails in the same turn.
    const timer = setTimeout(() => { expiry = setImmediate(() => {
      if (settled) return;
      settle();
      socket.destroy();
      reject(new SessionControlError('timeout',
        `the role control plane did not answer '${request.command}' within ${timeoutMs}ms`));
    }); }, timeoutMs);
    let buffer = '';
    let responseBytes = 0;
    const requestedLimit = request.fileReference?.maxBytes;
    const fileResponseLimit = Number.isSafeInteger(requestedLimit) && requestedLimit! > 0
      ? Math.min(MAX_FILE_REFERENCE_RESPONSE_BYTES, Math.ceil(requestedLimit! / 3) * 4 + 16 * 1024)
      : MAX_FILE_REFERENCE_RESPONSE_BYTES;
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    if (request.command === 'file_read') socket.once('close', () => {
      if (!settled) { settle(); reject(new SessionControlError('control-unavailable', 'File control disconnected')); }
    });
    socket.once('error', error => {
      if (settled) return;
      settle();
      const code = (error as NodeJS.ErrnoException).code;
      const permissionHint = code === 'EPERM' || code === 'EACCES'
        ? `; the operating system denied access before '${request.command}' reached the supervisor. `
          + 'Check socket permissions and the command execution sandbox. '
          + 'An existing socket does not prove this process can connect; do not bypass Fleet audit. '
          + 'For managed workspace sessions, see docs/validation/managed-cli-permissions.md.'
        : '';
      reject(new SessionControlError(
        code === 'ENOENT' || code === 'ECONNREFUSED' ? 'control-unavailable' : 'backend',
        `role control socket: ${error.message}${permissionHint}`));
    });
    socket.on('data', chunk => {
      responseBytes += Buffer.byteLength(chunk);
      if (request.command === 'file_read' && responseBytes > fileResponseLimit) {
        if (!settled) { settle(); socket.destroy(); reject(new SessionControlError('backend', 'File control response exceeds limit')); }
        return;
      }
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0 || settled) return;
      settle();
      try { resolve(JSON.parse(buffer.slice(0, newline)) as ControlResponse); }
      catch (error) {
        reject(new SessionControlError('backend',
          `malformed control response: ${(error as Error)?.message ?? String(error)}`));
      }
      socket.end();
    });
    socket.once('connect', () => socket.write(JSON.stringify({
      version: V3_COMMANDS.has(request.command) ? 3 : 2, id, token, ...request,
    }) + '\n'));
  });
}

export async function followControl(
  stateDir: string,
  onMessage: (message: Record<string, unknown>) => void,
): Promise<{ socket: Socket; request: typeof controlRequest }> {
  const token = readFileSync(controlTokenPath(stateDir), 'utf8').trim();
  const socket = createConnection(controlSocketPath(stateDir));
  socket.setEncoding('utf8');
  // Read capabilities and send every line over this exact connection. In
  // particular a legacy console must never reconnect to a replacement role.
  const pending = new Map<string, (response?: ControlResponse) => void>();
  let buffer = '';
  socket.on('data', chunk => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: Record<string, unknown>;
      try { message = JSON.parse(line); }
      catch { socket.destroy(); return; }
      const complete = pending.get(String(message?.id));
      if (complete) complete(message as unknown as ControlResponse);
      else if (message) onMessage(message);
    }
  });
  socket.once('close', () => { for (const complete of pending.values()) complete(); });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const request: typeof controlRequest = async (_dir, fields, timeoutMs = 120_000) => {
    if (socket.destroyed || !socket.writable) throw new SessionControlError('control-unavailable', 'Console disconnected.');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new SessionControlError('timeout', 'Console did not acknowledge the command.'));
      }, timeoutMs);
      pending.set(id, response => {
        pending.delete(id);
        clearTimeout(timer);
        if (response) resolve(response);
        else reject(new SessionControlError('control-unavailable', 'Console disconnected before acknowledgement.'));
      });
      socket.write(JSON.stringify({
        version: V3_COMMANDS.has(fields.command) ? 3 : 2, id, token, ...fields,
      }) + '\n');
    });
  };
  socket.write(JSON.stringify({version: 1, id: randomUUID(), token, command: 'follow', since: 0}) + '\n');
  return { socket, request };
}

/**
 * Open a live conversation follow on the role's private control socket. The
 * first message is the initial page + snapshot; every subsequent message is
 * `{ version, conversationEvent }`. Closing the socket detaches the
 * controller-presence this connection contributed.
 */
export async function followConversation(
  stateDir: string,
  after: string | undefined | PassiveConversationFollowRequest,
  onMessage: (message: Record<string, unknown>) => void,
): Promise<{ socket: Socket; close(): void }> {
  const options = typeof after === 'object' ? after : undefined;
  options?.signal?.throwIfAborted();
  const token = readFileSync(controlTokenPath(stateDir), 'utf8').trim();
  const socket = createConnection(controlSocketPath(stateDir));
  socket.setEncoding('utf8');
  // Admit one maximum-size logical record plus its actual private wrapper.
  // coveredThrough is a safe integer. JSON brackets/envelope are outside the record budget.
  const privateEnvelopeBytes = Math.max(
    Buffer.byteLength(JSON.stringify({version:1,conversationReplay:{events:[],coveredThrough:Number.MAX_SAFE_INTEGER}})),
    Buffer.byteLength(JSON.stringify({version:1,conversationReady:{snapshot:null,coveredThrough:Number.MAX_SAFE_INTEGER}})) - 4,
    Buffer.byteLength(JSON.stringify({version:1,conversationState:null})) - 4,
    Buffer.byteLength(JSON.stringify({version:1,conversationEvent:null})) - 4,
  );
  const limit = MAX_CONVERSATION_RECORD_BYTES + privateEnvelopeBytes;
  let parts: string[] = [], bytes = 0;
  socket.on('data', chunk => {
    for (const [index, part] of String(chunk).split('\n').entries()) {
      if (index) {
        const line=parts.join(''); parts=[]; bytes=0;
        if (line.trim()) {
          try { onMessage(JSON.parse(line) as Record<string, unknown>); }
          catch { if (options) { socket.destroy(new Error('invalid conversation private frame')); return; } }
        }
      }
      bytes+=Buffer.byteLength(part);
      if (options && bytes>limit) { socket.destroy(new Error('conversation private frame exceeds assembly limit')); return; }
      parts.push(part);
    }
  });
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { socket.destroy(); reject(new Error('conversation follow aborted')); };
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('close', () => options?.signal?.removeEventListener('abort', onAbort));
    socket.once('connect', resolve);
    socket.once('error', reject);
    if (options?.signal?.aborted) onAbort();
  });
  socket.write(JSON.stringify({
    version: 3, id: randomUUID(), token, command: 'conversation_follow',
    ...(options ? {expectedGeneration:options.expectedGeneration,after:options.after ?? 0,controller:false} : {after}),
  }) + '\n');
  return { socket, close: () => socket.destroy() };
}
