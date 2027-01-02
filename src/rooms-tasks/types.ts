/**
 * Rooms & Tasks domain types for ours-fleet.
 *
 * Task and Room are Fleet orchestration records. Cowork owns room content,
 * membership, and archive. Messenger Server owns owner presentation.
 * Fleet stores only IDs, CIDs, orchestration state, and saga cursors.
 */

import type { AgentLaunchConfiguration } from '../lifecycle-summary.js';

// ── Task ────────────────────────────────────────────────────────────────

export type TaskState =
  | 'backlog'
  | 'provisioning'
  | 'active'
  | 'review'
  | 'done'
  | 'cancelled'
  | 'failed';

export const TASK_TERMINAL_STATES: readonly TaskState[] = ['done', 'cancelled', 'failed'];
export const TASK_CANCELLABLE_STATES: readonly TaskState[] = ['backlog', 'provisioning', 'active', 'review'];

export interface TaskBlocked {
  reason: string;
  at: string;
}

export interface TaskTemplateRef {
  name: string;
  version: number;
  content_hash: string;
}

export interface TaskMemberRole {
  name: string;
  identity_cid: string;
  slot: string;
  cowork_role: string;
}

export interface TaskOrigin {
  type: 'cli' | 'owner_channel' | 'web' | 'mcp';
  agent?: string;
  identity_cid?: string;
  owner_cid?: string;
}

export interface TaskOutcome {
  summary: string;
  artifacts?: string[];
}

export interface TaskTerminalIntent {
  /** Explicit follow-up on a completed mission whose room remained open. */
  archive_only?: true;
  kind: 'done' | 'cancelled';
  status: 'pending' | 'settled';
  room_id?: string;
  outcome?: TaskOutcome;
  accepted_at: string;
  settled_at?: string;
  error?: string;
  error_at?: string;
  recovery_hint?: string;
  first_failure?: string;
  first_recovery_hint?: string;
}

/** Origin evidence for an accepted deletion; retained until the record is unlinked. */
export type TaskDeletionActor =
  | { kind: 'agent'; surface: 'mcp'; role: string; cid: string; generation: number }
  | { kind: 'local_control'; surface: 'cli' | 'web' | 'mcp' }
  | { kind: 'authenticated_owner'; surface: 'messenger'; cid: string };

export type TaskDeletionMemberPhase =
  | 'pending'
  | 'stop_requested'
  | 'liveness_absent'
  | 'archive_secured'
  | 'identity_absent';

/**
 * Durable retirement cursor for a managed member when no room orchestration
 * record exists to carry the equivalent seat cursor.
 */
export interface TaskDeletionMemberCursor {
  name: string;
  identity_cid: string;
  action_id?: string;
  task_supervised?: boolean;
  phase: TaskDeletionMemberPhase;
  launch_id?: string;
  archive_path?: string;
  updated_at: string;
}

/**
 * First-wins durable deletion intent. There is no settled status: settlement
 * ends by unlinking the task record, so physical absence is the completion
 * evidence. While pending, the task is hidden from normal operation and every
 * lifecycle mutation or room publication is rejected.
 */
export interface ArchivedMemberAbsence {
  name: string;
  launch_id: string;
  action_id: string;
  archive_path: string;
  checked_at: string;
}

export interface TaskDeletionIntent {
  status: 'pending';
  accepted_at: string;
  actor: TaskDeletionActor;
  room_id?: string;
  /** Snapshot of managed members at acceptance; the missing-room retirement evidence. */
  members: TaskDeletionMemberCursor[];
  archived_absences?: ArchivedMemberAbsence[];
  absent_members?: string[];
  /** Archive proofs were verified before owned workspace cleanup may consume them. */
  workspace_cleanup_started_at?: string;
  error?: string;
  error_at?: string;
  recovery_hint?: string;
  first_failure?: string;
  first_recovery_hint?: string;
}

/**
 * Explicit removal of a Done task's owned working folder. The task record,
 * Progress, To review files and agent archives stay; only the folder goes.
 * `started_at` without `completed_at` means removal began and has not been
 * confirmed: it may still be running or have been interrupted.
 */
export interface TaskWorkspaceRemoval {
  started_at: string;
  actor: TaskDeletionActor;
  completed_at?: string;
  /** The recorded folder was already absent when removal first ran. */
  already_missing?: true;
  error?: string;
  error_at?: string;
}

export interface TaskLayoutLink {
  name: string;
  /** Deterministic `task-<task_id>` Room Layout run ID. */
  run_id: string;
  /** sha256 of the canonical source layout definition the run must snapshot. */
  definition_hash: string;
}

export interface TaskNotificationEvent {
  eventId: string; title: string; body: string; target: { kind: 'task' | 'task-deleted'; taskId: string }; taskId: string;
  /** Born read in the notification service: pushed, never an unread item. Absent on events queued before it. */
  delivery?: 'push-only';
}

/** Persisted reads of Progress entries and To review revisions; absent until the first post-upgrade change. */
export interface TaskContributionReads { progress_read: string[]; review_revision: number; }

/** Who wrote a progress entry or review change, as established by the Fleet surface. */
export type TaskContributionAuthor =
  | { kind: 'agent'; role: string; identity_cid?: string; surface: 'mcp' | 'cli' }
  | { kind: 'local_control'; surface: 'cli' | 'web' };

/** One append-only milestone; text is stored exactly as authored. */
export interface TaskProgressEntry {
  telegram_only?: true;
  id: string;
  at: string;
  author: TaskContributionAuthor;
  text: string;
  /** Caller retry key, scoped to the author. */
  request_key?: string;
}

/** Metadata of a retained review file; bytes live in Fleet's private task review store. */
export interface TaskReviewArtifact {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  added_at: string;
  added_by: TaskContributionAuthor;
  request_key?: string;
}

/** Self-contained material the Owner reviews: Markdown plus retained files. */
export interface TaskReview {
  telegram_only?: true;
  /** Increases with every change to the Markdown or the files; absent on packages written before it. */
  revision?: number;
  /** The revision at which the current request began; attaching further files does not change it. Internal. */
  request?: number;
  /** When and at which revision the package first held something: the one time it is news for the Owner. Internal. */
  surfaced?: { at: string; revision: number };
  markdown: string;
  updated_at: string;
  updated_by: TaskContributionAuthor;
  artifacts: TaskReviewArtifact[];
}

export interface TaskRecord {
  /** Optional milestone log; absent on tasks that never recorded one. */
  progress?: TaskProgressEntry[];
  /** Optional To review package; absent until an agent prepares it. */
  review?: TaskReview;
  /** Pending lifecycle events, committed atomically with their task change. */
  notification_events?: TaskNotificationEvent[];
  contribution_reads?: TaskContributionReads;
  /** Rooms whose notifications belong to this task; only grows. */
  notification_manifest?: import('./notification-manifest.js').TaskNotificationManifest;
  workspace?: import('./workspace.js').OwnedWorkspace;
  /** Set once the Owner asked to remove the working folder; the record is never recreated from it. */
  workspace_removal?: TaskWorkspaceRemoval;
  task_id: string;
  /**
   * Immutable human mission key (`MSN-1`), issued once from a durable
   * per-prefix high-water mark. Absent only before the one-time migration.
   */
  key?: string;
  /** Set when the key was backfilled for a task that existed before mission keys. */
  key_from_migration?: true;
  /** Durable per-mission agent name allocations; absent until first allocation or migration. */
  member_naming?: MemberNaming;
  /** Stable organizational list identifier. Missing legacy values mean `default`. */
  list_id: string;
  /** Derived presentation field; repositories must never persist it. */
  list_name: string;
  title: string;
  brief?: string;
  brief_file?: string;
  state: TaskState;
  blocked?: TaskBlocked;
  template?: TaskTemplateRef;
  execution_plan?: {
    schema_version: 1;
    snapshot: TemplateSnapshot;
    room_policy?: RoomLaunchPolicy;
    overrides: Record<string, unknown>;
    overrides_hash: string;
    plan_hash: string;
  };
  no_room?: boolean;
  /** Multi-room task: rooms and participants come from a Room Layout run. */
  layout?: TaskLayoutLink;
  assistant_intent?: true;
  assistant_telegram_route?: string;
  assistant_team?: import('../application/team-plan.js').TeamPlan;
  /** Set when the room plan (layout or one-room template) was changed after creation, before start. */
  room_plan_changed_at?: string;
  /** Fingerprint of the room plan requested at creation; idempotent retries compare against it after later plan edits. */
  creation_plan?: string;
  room_id?: string;
  room_identity_cid?: string;
  member_roles: TaskMemberRole[];
  origin: TaskOrigin;
  idempotency_key: string;
  created_at: string;
  started_at?: string;
  ended_at?: string;
  outcome?: TaskOutcome;
  terminal_intent?: TaskTerminalIntent;
  deletion?: TaskDeletionIntent;
}

/**
 * Role-scoped agent names: `<KEY>-<Stem>` for the first member of a stem,
 * `<KEY>-<Stem>-<n>` (n >= 2) after it. Counters only grow; an allocation is
 * reused by provisioning, recovery and restart, never by a replacement.
 */
export interface MemberNameAllocation {
  name: string;
  /** Counter bucket: the case-folded truncated stem. Absent on frozen legacy names. */
  bucket?: string;
  ordinal?: number;
  label_source?: 'role_override' | 'template_ref' | 'room_role' | 'participant_key' | 'slot' | 'fallback';
  /** A historical name kept exactly as launched before mission keys existed. */
  frozen?: true;
}

export interface MemberNaming {
  version: 2;
  counters: Record<string, number>;
  allocations: Record<string, MemberNameAllocation>;
}

export interface TaskListRecord {
  list_id: string;
  name: string;
  /** Prefix for new mission keys; absent only before the one-time key migration. */
  prefix?: string;
  built_in: boolean;
  created_at: string;
}

// ── Room orchestration (Fleet side) ─────────────────────────────────────

export type RoomOrchestrationState = 'provisioning' | 'active' | 'closing' | 'closed';

export type SagaPhase =
  | 'persist_intent'
  | 'create_room'
  | 'attach_owner'
  | 'create_members'
  | 'join_role_groups'
  | 'wait_seats'
  | 'launch_work'
  | 'activate'
  | 'completed'
  | 'failed';

export interface SagaCursor {
  phase: SagaPhase;
  step_index: number;
  error?: string;
  recovery_hint?: string;
}

export type ProvisioningDetail =
  | 'waiting_cowork'
  | 'waiting_owner_authorization'
  | 'waiting_owner_invite'
  | 'owner_cid_mismatch'
  | 'member_failed'
  | 'waiting_seats'
  | 'uncertain';

export interface RoomRoleBriefingDefinition {
  role: string;
  text: string;
  sha256: string;
  version?: number;
  state: 'pending' | 'configured' | 'failed';
  attempts: number;
  updated_at: string;
  last_error?: string;
}

export interface RoomMemberLaunchState {
  task_supervised?: boolean;
  state: 'pending' | 'intent' | 'launched' | 'stopped' | 'failed';
  attempt: number;
  action_id?: string;
  /** Expected authenticated proxy caller while adopting a post-spawn crash. */
  caller_role?: string;
  mission_sha256?: string;
  /** Redacted, deterministic effective Agent launch definition retained for retry inspection. */
  agent_definition?: Record<string, unknown>;
  agent_fingerprint?: string;
  agent_template?: string;
  agent_template_hash?: string;
  /**
   * Operator-facing launch configuration captured from the exact resolved
   * launch state; the single source for later Task/Room lifecycle reports.
   */
  presentation?: AgentLaunchConfiguration;
  launch_id?: string;
  updated_at: string;
  error?: string;
}

export type RoomHistoryEvidence =
  | {
      kind: 'message'; seq: number; record_id: string; at: string; message_id: string;
      category: 'role_briefing' | 'chat';
      author: { identity: string; display_name: string; role: string };
      text: string; recipient_identities: string[];
      briefing_role?: string; briefing_version?: number;
    }
  | {
      kind: 'relay_intent'; seq: number; record_id: string; at: string;
      message_id: string; recipient_identity: string;
    }
  | {
      kind: 'relay_result'; seq: number; record_id: string; at: string;
      intent_record_id: string; message_id: string; recipient_identity: string;
      status: 'queued' | 'send_failed' | 'skipped_removed'; wire_id?: string;
    };

export type MemberRetirementPhase =
  | 'stop_requested'
  | 'liveness_absent'
  | 'archive_secured'
  | 'identity_absent';

export interface MemberRetirement {
  absence_verified?: boolean;
  phase: MemberRetirementPhase;
  launch_id: string;
  updated_at: string;
  archive_path?: string;
}

export type RoomClosePhase = 'retire_members' | 'close_cowork' | 'completed';

export interface RoomCloseCursor {
  phase: RoomClosePhase;
  accepted_at: string;
  error?: string;
  error_at?: string;
  recovery_hint?: string;
  first_failure?: string;
  first_recovery_hint?: string;
}

export interface RoomMemberSeat {
  role_name: string;
  identity_cid?: string;
  invite_id?: string;
  slot: string;
  cowork_role: string;
  seat_state: 'pending' | 'active' | 'removed';
  launch?: RoomMemberLaunchState;
  retirement?: MemberRetirement;
}

export interface RoomOrchestrationRecord {
  workspace?: import('./workspace.js').OwnedWorkspace;
  room_id: string;
  room_identity_cid?: string;
  room_name: string;
  goal?: string;
  task_id?: string;
  template_snapshot?: TemplateSnapshot;
  additional_member_templates?: TemplateSnapshot[];
  /** Resolved once at launch; legacy absence means non-anonymous. */
  room_policy?: RoomLaunchPolicy;
  saga: SagaCursor;
  provisioning_detail?: ProvisioningDetail;
  owner_seat_cid?: string;
  owner_invite_fingerprint?: string;
  role_briefings?: Record<string, RoomRoleBriefingDefinition>;
  history_cursor?: number;
  member_seats: RoomMemberSeat[];
  state: RoomOrchestrationState;
  created_at: string;
  activated_at?: string;
  closed_at?: string;
  close?: RoomCloseCursor;
}

// ── Templates ───────────────────────────────────────────────────────────

export interface TemplateMemberSlot {
  slot: string;
  role: string;
  count: number;
  /** Stable reference to an inert Agent Template, never a persistent Agent. */
  agent_template: string;
}

export interface TemplateRoomConfig {
  quiet_membership?: boolean;
  anonymous?: boolean;
}

export interface RoomLaunchPolicy {
  anonymous: boolean;
}

export const LEGACY_ROOM_LAUNCH_POLICY: Readonly<RoomLaunchPolicy> = Object.freeze({
  anonymous: false,
});

/** Validate durable policy before it can influence room creation or recovery. */
export function storedRoomLaunchPolicy(value: RoomLaunchPolicy | undefined): RoomLaunchPolicy {
  if (value === undefined) return { ...LEGACY_ROOM_LAUNCH_POLICY };
  if (typeof value.anonymous !== 'boolean')
    throw new Error('invalid durable Room launch policy; anonymous must be a boolean');
  return { ...value };
}

export interface TemplateDefinition {
  name: string;
  version: number;
  description: string;
  /** Authoring provenance only; excluded from snapshots and semantic hashes. */
  sourceFile?: string;
  room?: TemplateRoomConfig;
  contract?: string;
  members: TemplateMemberSlot[];
}

export interface TemplateSnapshotMember extends TemplateMemberSlot {
  /** Source of the effective temporary-loop policy, independent of its sealed value. */
  loop_source?: 'agent-template' | 'cli' | 'omitted';
  /** Secret-safe public projection; launch material lives in the sealed snapshot. */
  agent_projection?: Record<string, unknown>;
  agent_template_hash?: string;
  /** Private sealed-snapshot lookup key; harmless provenance, not an identity. */
  launch_definition_id?: string;
  role_preset?: { id: string; hash: string };
  brain_preset?: { id: string; hash: string };
  /** Named Role of the member's Agent Template, sealed at plan time for agent naming. */
  role_label?: string;
}

export interface TemplateSnapshot extends Omit<TemplateDefinition, 'members'> {
  members: TemplateSnapshotMember[];
  content_hash: string;
  launch_snapshot_hash?: string;
}

// ── Config sections ─────────────────────────────────────────────────────

export interface RoomsOwnerConfig {
  provider: string;
  public_invite?: string;
  public_invite_file?: string;
  expected_cid: string;
  role: string;
}

export interface RoomsCoworkConfig {
  config?: string;
}

export interface RoomsDefaults {
  template?: string;
  attach_owner?: boolean;
  close_when_task_done?: boolean;
}

export interface RoomsConfig {
  cowork?: RoomsCoworkConfig;
  owner: RoomsOwnerConfig;
  defaults?: RoomsDefaults;
}

export interface TasksConfig {
  team_limit?: number;
  default_room_template?: string;
  create_mode?: 'start' | 'backlog';
  close_room_on_done?: boolean;
  retain_completed_for?: string;
  /** Default list prefix (default MSN); may change only before the first mission key. */
  default_prefix?: string;
}

export type RoomTemplatesConfig = Record<string, TemplateDefinition>;

// ── Validation keys ─────────────────────────────────────────────────────

export const ROOMS_KEYS = ['cowork', 'owner', 'defaults'] as const;
export const ROOMS_OWNER_KEYS = ['provider', 'public_invite', 'public_invite_file', 'expected_cid', 'role'] as const;
export const ROOMS_COWORK_KEYS = ['config'] as const;
export const ROOMS_DEFAULTS_KEYS = ['template', 'attach_owner', 'close_when_task_done'] as const;
export const TASKS_KEYS = ['team_limit', 'default_room_template', 'create_mode', 'close_room_on_done', 'retain_completed_for', 'default_prefix'] as const;
export const TEMPLATE_KEYS = ['version', 'description', 'room', 'contract', 'members', 'override_builtin'] as const;
export const TEMPLATE_ROOM_KEYS = ['quiet_membership', 'anonymous'] as const;
/** `agent` is accepted only so validation can emit its actionable migration error. */
export const TEMPLATE_MEMBER_KEYS = ['slot', 'role', 'count', 'agent_template', 'agent'] as const;
