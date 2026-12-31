import type { CommonPermissions, SessionBackendId } from '../config.js';
import type { ExitRecord, SessionEvent, SessionSnapshot } from '../session/types.js';

export type RoleLifetime = 'permanent' | 'temporary' | 'orphan';
export type DetectedBackend = SessionBackendId | 'none' | 'ambiguous';

export interface ResolvedRoleView {
  name: string;
  harness: string;
  session: SessionBackendId;
  identity: string;
  mission?: string;
  coordinator?: string;
  model?: string;
  cwd?: string;
  /** Absent when native terminal permissions are not controlled or observed by Fleet. */
  permissions?: CommonPermissions;
  savedAccess?:import('../permission-status.js').PermissionStatus['saved'];
  approvalSource?: import('../config.js').ApprovalSource;
  nativeRuntime?: { approval?: string; permissionMode?: string; sandbox?: string };
  oversee?: Array<{ agent: string; interval: string }>;
}

export interface RoleRecord {
  /** Independent native runtime; mail is addressed by CID, never a managed supervisor. */
  /** nativeId: the exact native session (Claude session UUID, Codex thread id) this participant is. */
  nativeParticipation?: { harness: 'claude' | 'codex'; cid: string; nativeId?: string; generation?: string };
  id: string;
  lifetime: RoleLifetime;
  configured: boolean;
  /** Read-only display ownership; never authorizes lifecycle operations. */
  taskId?: string;
  /** The mission created this member itself (its taskId is fixed at launch); it is never attached or detached. */
  missionOwned?: true;
  /** An attach/detach in progress or settled for a session that joined a mission later (see session-missions.ts). */
  missionAssociation?: { taskId: string; state: 'joining' | 'attached' | 'leaving' | 'unwinding' };
  /** The mission this session was last in, for its history row. */
  lastMissionId?: string;
  /** A session started in Ours: kept when its worker ends and started again with the same identity and context. */
  durableSession?: true;
  /** `false` when this session's harness cannot continue a conversation (Hermes): Start begins a new one. */
  contextResume?: false;
  /** Native sessions: `hosted` when Fleet runs it (a resume from Ours), `external` when its terminal or app does. */
  nativeRuntime?: 'hosted' | 'external';
  /** Native sessions: where it runs, as its own client reports it; absent when unknown. */
  nativeClient?: 'terminal' | 'claude-app' | 'codex-app';
  config?: ResolvedRoleView;
  stateRef?: { lifetime: 'permanent' | 'temporary' };
  stateHealth: 'present' | 'missing' | 'corrupt';
  configuredBackend?: SessionBackendId;
  detectedBackend: DetectedBackend;
  compatibility: { compatible: boolean; detail?: string };
  problems: Problem[];
  lineage?: { parentRole: string; source: 'creation-provenance' };
}

export interface Problem {
  code: string;
  severity: 'info' | 'warning' | 'error';
  detail: string;
  source?: string;
}

export interface RoleStatus {
  roleId: string;
  observedAt: string;
  /**
   * The managed agent's identity CID, from its session bridge descriptor: the author of its
   * statuses and the address of its feed. Absent until the agent's bridge has bound an identity.
   */
  identityCid?: string;
  overall: 'ready' | 'busy' | 'attention' | 'offline' | 'unknown';
  supervisor: {
    backend: 'systemd' | 'launchd' | 'none';
    liveness: 'running' | 'stopped' | 'unknown';
    nativeState?: string;
    detail: string;
  };
  session: {
    /** Supervisor-bound owner mailbox, distinct from the managed agent identity. */
    ownerChannelCid?: string;
    backend: SessionBackendId | 'unknown';
    reachability: 'online' | 'offline' | 'unavailable' | 'unknown';
    readiness: 'starting' | 'idle' | 'running' | 'awaiting_permission' | 'failed' | 'unknown';
    evidence: 'authoritative' | 'inferred';
    sessionId?: string;
    lastError?: string;
    errorCode?: import('./errors.js').FleetErrorCode;
    alive?: boolean;
    launchModel?: string;
    activePromptSource?: SessionSnapshot['activePromptSource'];
    pendingPermissionId?: string;
    protocolVersion?: number;
    features?: string[];
    generation?:string;
    confirmed?:SessionSnapshot['confirmed'];
    runningHarness?:string;
    runtimeModel?: SessionSnapshot['runtimeModel'];
    reasoningEffort?: SessionSnapshot['reasoningEffort'];
    permissionMode?: SessionSnapshot['permissionMode'];
    /**
     * Activity evidence, kept separate from `readiness` on purpose: `readiness`
     * answers "is a fleet-tracked turn in flight" (the prompt-admission gate),
     * NOT "is this agent working". `state` is the only field a human-facing
     * surface may use to call a role idle or stalled.
     */
    activity: {
      state: 'active' | 'quiet' | 'unobservable';
      activeToolCalls?: number;
      lastUpdateAt?: string;
    };
  };
  restart: {
    startupFailure?: 'permissions' | 'adapter';
    updatedAt?: string;
    circuit: 'closed' | 'open';
    consecutiveImmediateFailures: number;
    nextDelayMs: number;
    lastReason?: string;
    openedAt?: string;
  };
  monitor: {
    mode: 'fleet' | 'native' | 'unknown';
    health: 'armed' | 'degraded' | 'failed' | 'unknown';
    updatedAt?: string;
    detail?: string;
    stale: boolean;
  };
  lastExit?: ExitRecord;
  isolation: { degraded: boolean; detail?: string };
  problems: Problem[];
}

export interface RoleCapabilities {
  protocolVersion: number;
  inventory: true;
  status: true;
  output: { recent: boolean; stream: boolean; structured: boolean; replayCursor: boolean };
  input: { text: boolean; interrupt: boolean; steering: boolean };
  permissions: { observe: boolean; respond: boolean };
  lifecycle: {
    start: boolean; stop: boolean; restartResume: boolean; restartFresh: boolean; remove: boolean;
  };
  logs: { tail: boolean; follow: boolean; cursor: boolean };
}

export interface OutputPage {
  events: SessionEvent[];
  text?: string;
  firstSeq?: number;
  lastSeq?: number;
  truncated: boolean;
  nextCursor?: string;
}

export interface SendReceipt {
  accepted: boolean;
  promptId: string;
  queuedBehind: number;
  terminalOutcomeKnown: boolean;
  detail: string;
}

export interface SessionDescriptor {
  backend: SessionBackendId;
  protocolVersion: number;
  features: string[];
  snapshot?: SessionSnapshot;
}

export interface LogRecord {
  at?: string;
  text: string;
  cursor?: string;
  redactionApplied: boolean;
  compacted?: {
    kind: 'monitor_stream_hiccup';
    reason: string;
    count: number;
    firstAt?: string;
    lastAt?: string;
  };
}

export interface LogPage { records: LogRecord[]; nextCursor?: string; truncated: boolean }
