import { MemberNotStarted } from './member-review.js';
import { requireManualLaunch } from '../application/team-authority.js';
import { canonicalAddress, principalCidOf } from '../ours-address.js';
import { readDefaultPrincipalCid, readRoomReadiness } from '../agent-ours/service.js';
import { ensureWorkspace, validateWorkspace } from './workspace.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { CoworkAdapter, CoworkSeatInfo } from './cowork-adapter.js';
import {
  advanceSaga, setSagaError, updateMemberSeats, updateMemberStartup, discardUnstartedAppend,
  activateRoom, getRoomRecord,
} from './room-state.js';
import {
  activateTask, updateTaskMembers, blockTask, unblockTask, getTask,
} from './task-state.js';
import type {
  RoomOrchestrationRecord, RoomMemberSeat, TaskMemberRole,
  TemplateSnapshot, TemplateMemberSlot,
} from './types.js';
import { storedRoomLaunchPolicy } from './types.js';
import { spawnTemp, resumeTaskSupervisor } from '../spawn.js';
import { adoptLegacyTaskMember } from './legacy-task-member.js';
import type { SpawnOpts } from '../spawn.js';
import { type FleetConfig, type RoomMemberStartup } from '../config.js';
import type { AgentDefinition, ResolvedRole } from '../config.js';
import { effectivePermissionMode } from '../permissions.js';
import {
  selectionOrigin, summarizeResolvedLaunch, type AgentLaunchConfiguration,
} from '../lifecycle-summary.js';
import { canonicalJson } from '../canonical-json.js';
import { readLaunchSnapshot, redactLaunchDefinition } from './launch-snapshot.js';
import {
  FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV,
  type ManagedFleetSpawnResult,
} from '../fleet-proxy.js';
import { controlRequest } from '../session/control.js';
import { SessionControlError } from '../session/types.js';
import { closeManagedRoom, roomCloseLockPath, CLOSE_LOCK_STALE_MS } from './close.js';
import { withFileLock } from '../atomic-file.js';
import { TASK_OPERATION_LOCK_STALE_MS, taskOperationLockPath } from './terminal.js';
import { TaskStateError, allocateTaskMemberNames, taskDeletionState } from './task-state.js';
import { MemberNameError, type LabelCandidate } from './member-naming.js';
import { assertMemberNotPermanent } from './member-ownership.js';
import { buildRoomMemberTask, sha256Text } from './member-startup.js';
import { agentDir } from '../paths.js';
import { readProvenance } from '../creation.js';
import {
  readTempSupervisor, secureStoppedTempArchive, tempArchiveForCreationAction,
  tempSupervisorLiveness,
} from '../temp-lifecycle.js';

export function getBinPath(): string {
  try { return realpathSync(process.argv[1]); } catch { return process.argv[1]; }
}

export interface ProvisionMembersInput {
  configPath?: string;
  cfg: FleetConfig;
  cowork: CoworkAdapter;
  roomId: string;
  taskId?: string;
  template: TemplateSnapshot;
  binPath: string;
  brief?: string;
  goal?: string;
  startupWait?: Partial<StartupWaitPolicy>;
  /** Append only the supplied new slots to an already active room. */
  append?: boolean;
  /** Durable name allocation key for an appended member (`add:<requestId>`). */
  allocationKey?: string;
  retainOnly?: boolean;
  primaryLaunch?: ReturnType<import('./primary-room-review.js').PrimaryRoomReview['bind']>;
  reviewedLaunch?: import('./reviewed-addition.js').ReviewedLaunch;
}

export interface StartupWaitPolicy {
  timeoutMs: number;
  initialDelayMs: number;
  maxDelayMs: number;
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface ExpandedMember {
  name: string;
  slot: string;
  coworkRole: string;
  agentTemplate: string;
  launchDefinitionId: string;
  agentTemplateHash?: string;
  loopSource: 'agent-template' | 'cli' | 'omitted';
  ordinal: number;
  candidates: LabelCandidate[];
}

interface MemberSettings {
  definition: AgentDefinition;
  persona?: string;
  template: string;
  templateHash: string;
  loopSource: 'agent-template' | 'cli' | 'omitted';
}

function launchDefinition(definition: AgentDefinition): {
  projection: Record<string, unknown>; fingerprint: string;
} {
  return {
    projection: redactLaunchDefinition(definition) as Record<string, unknown>,
    fingerprint: createHash('sha256').update(canonicalJson(definition)).digest('hex'),
  };
}

/**
 * Room commands run inside a managed role when invoked by an agent. Route that
 * launch through the role's authenticated supervisor so omitted settings use
 * the exact same inheritance contract as `ours-fleet spawn`. A standalone CLI
 * has no caller context and deliberately retains the normal Fleet fallback.
 */
interface RoomMemberSpawnResult {
  statePath: string;
  creationActionId: string;
  callerRole?: string;
  /** Launch configuration reported by the managed spawn boundary, when available. */
  configuration?: AgentLaunchConfiguration;
}

async function spawnRoomMember(
  options: SpawnOpts, binPath: string, reviewedLaunch?: ProvisionMembersInput['reviewedLaunch'],
): Promise<RoomMemberSpawnResult> {
  if (reviewedLaunch) return {
    statePath: await reviewedLaunch(options),
    creationActionId: options.creationActionId!,
  };
  const stateDir = process.env[FLEET_PROXY_STATE_DIR_ENV];
  if (!stateDir) return {
    statePath: await spawnTemp(options, binPath),
    creationActionId: options.creationActionId!,
  };

  const response = await controlRequest(
    stateDir, { command: 'fleet_spawn', spawn: options }, 10 * 60_000,
  );
  if (!response.ok) {
    throw new SessionControlError(
      response.kind ?? 'backend', response.error ?? 'managed room member spawn failed',
    );
  }
  const result = response.result as ManagedFleetSpawnResult;
  const expectedCaller = process.env[FLEET_PROXY_CALLER_ENV];
  if (expectedCaller && result.caller !== expectedCaller) {
    throw new Error(
      `fleet proxy caller mismatch: expected '${expectedCaller}', got '${result.caller}'`,
    );
  }
  return {
    statePath: result.statePath,
    creationActionId: result.creationActionId,
    callerRole: result.caller,
    ...(result.configuration ? { configuration: result.configuration } : {}),
  };
}

/**
 * Launch-boundary capture: the exact ResolvedRole the spawn persisted,
 * whitelisted into the operator-facing presentation. Capture is required for
 * every launched room member — launchMatches has already proved role.yaml
 * readable, and effectivePermissionMode is total over registered harnesses —
 * so a failure here is a capture defect and must surface, not degrade to the
 * legacy rendering.
 */
function presentationFromStatePath(
  statePath: string, settings: MemberSettings, coworkRole: string,
): AgentLaunchConfiguration {
  const resolved = parse(readFileSync(join(statePath, 'role.yaml'), 'utf8')) as ResolvedRole;
  return summarizeResolvedLaunch(resolved, {
    role: selectionOrigin(settings.definition.role),
    brain: selectionOrigin(settings.definition.brain),
    template: settings.template,
    permissionMode: effectivePermissionMode(resolved),
    missionFallback: coworkRole,
  });
}

function shortId(id: string): string { return id.slice(0, 8); }

function expandMembers(
  template: TemplateSnapshot,
  prefix: string,
): ExpandedMember[] {
  const result: ExpandedMember[] = [];
  for (const slot of template.members) {
    for (let i = 1; i <= slot.count; i++) {
      result.push({
        name: `${prefix}-${slot.slot}-${i}`,
        slot: slot.slot,
        coworkRole: slot.role,
        agentTemplate: slot.agent_template,
        launchDefinitionId: slot.launch_definition_id ?? slot.agent_template,
        agentTemplateHash: slot.agent_template_hash,
        loopSource: slot.loop_source ?? 'omitted',
        ordinal: i,
        candidates: [
          { label: slot.role_preset?.id, source: 'role_override' },
          { label: slot.role_label, source: 'template_ref' },
          { label: slot.role, source: 'room_role' },
          { label: slot.slot, source: 'slot' },
        ],
      });
    }
  }
  return result;
}

/** A new name must not collide with any local agent state or a permanent identity. */
export function assertMemberNameAvailable(name: string): void {
  const taken = () => new MemberNameError('agent_name_taken',
    `agent name ${name} is already used on this host or ours daemon, possibly by another Fleet; give this Fleet's lists distinct prefixes`);
  if (existsSync(agentDir(name)) || existsSync(agentDir(name, true))) throw taken();
  try { assertMemberNotPermanent(name); } catch { throw taken(); }
}

/**
 * Members of a keyed task take their durable role-scoped names; unkeyed tasks
 * and non-task rooms keep the legacy `prefix-slot-i` derivation.
 */
function nameMembers(input: Pick<ProvisionMembersInput, 'taskId' | 'append' | 'allocationKey'>, members: ExpandedMember[]): ExpandedMember[] {
  if (!input.taskId) return members;
  const names = allocateTaskMemberNames(input.taskId, members.map(member => ({
    allocationKey: input.append && input.allocationKey ? input.allocationKey : `initial:${member.slot}:${member.ordinal}`,
    candidates: member.candidates,
  })), assertMemberNameAvailable);
  return names ? members.map((member, index) => ({ ...member, name: names[index] })) : members;
}

function settingsFor(
  member: ExpandedMember, cfg: FleetConfig,
  sealed?: Record<string, import('../config.js').AgentTemplateDefinition>,
): MemberSettings {
  const definition = sealed
    ? sealed[member.launchDefinitionId]
    : cfg.agentTemplates?.[member.agentTemplate];
  if (!definition) throw new Error(sealed
    ? `Sealed Agent definition '${member.launchDefinitionId}' not found`
    : `Agent Template '${member.agentTemplate}' not found`);
  const role = definition.role;
  return {
    definition: structuredClone(definition) as AgentDefinition,
    ...('inline' in role && typeof role.inline.persona === 'string'
      ? { persona: role.inline.persona } : {}),
    template: member.agentTemplate,
    templateHash: member.agentTemplateHash
      ?? createHash('sha256').update(canonicalJson(definition)).digest('hex'),
    loopSource: member.loopSource,
  };
}

function roomTask(
  input: ProvisionMembersInput,
  member: ExpandedMember,
  settings: MemberSettings,
  members: ExpandedMember[],
  roomIdentityCid: string,
  ownerSeatCid: string | null,
  anonymous: boolean,
): string {
  return buildRoomMemberTask({
    workspace: getRoomRecord(input.roomId)?.workspace?.path,
    taskId: input.taskId,
    roomId: input.roomId,
    roomIdentityCid,
    ownerSeatCid,
    anonymous,
    goal: input.goal,
    brief: input.brief,
    contract: input.template.contract,
    member: {
      role_name: member.name,
      cowork_role: member.coworkRole,
      persona: settings.persona,
    },
    roster: [...(input.append ? (getRoomRecord(input.roomId)?.member_seats ?? []).filter(seat => !members.some(m => m.name === seat.role_name)).map(seat => ({name:seat.role_name,coworkRole:seat.cowork_role})) : []), ...members].map(candidate => ({
      role_name: candidate.name,
      cowork_role: candidate.coworkRole,
    })),
  });
}

function launchMatches(
  dir: string,
  member: Pick<ExpandedMember, 'name' | 'coworkRole'>,
  actionId: string,
  taskSha: string,
  roomId: string,
  roomIdentityCid: string,
  expectedInviteId?: string,
  anonymous = false,
): boolean {
  const provenance = readProvenance(dir);
  if (provenance?.creationActionId !== actionId || provenance.role !== member.name) return false;
  try {
    const role = parse(readFileSync(`${dir}/role.yaml`, 'utf8')) as {
      identity?: unknown;
      cwd?: unknown;
      mission?: unknown;
      roomMemberStartup?: Partial<RoomMemberStartup>;
    };
    const startup = role.roomMemberStartup;
    const workspace = getRoomRecord(roomId)?.workspace;
    if (workspace && (role.cwd !== workspace.path
      || JSON.stringify(startup?.workspace) !== JSON.stringify(workspace))) return false;
    return role.identity === member.name
      && startup?.room_id === roomId
      && startup.room_identity_cid === roomIdentityCid
      && startup.identity_name === member.name
      && startup.role === member.coworkRole
      && (startup.anonymous ?? false) === anonymous
      && sha256Text(startup.task ?? '') === taskSha
      && (expectedInviteId === undefined || startup.invite_id === expectedInviteId)
      && startup.invite === '';
  } catch { return false; }
}

async function retainRunningLaunch(input: {
  provision: ProvisionMembersInput;
  member: ExpandedMember;
  settings: MemberSettings;
  task: string;
  roomIdentityCid: string;
}): Promise<boolean> {
  const { provision, member, settings, task, roomIdentityCid } = input;
  let seat = getRoomRecord(provision.roomId)!.member_seats
    .find(candidate => candidate.role_name === member.name)!;
  const dir = agentDir(member.name, true);
  const taskSha = sha256Text(task);
  const anonymous = storedRoomLaunchPolicy(
    getRoomRecord(provision.roomId)?.room_policy).anonymous;

  if ((seat.launch?.state === 'intent' || seat.launch?.state === 'launched'
      || seat.launch?.state === 'failed') && existsSync(dir)) {
    if (!seat.launch.action_id || !launchMatches(
      dir, member, seat.launch.action_id, taskSha, provision.roomId,
      roomIdentityCid, seat.invite_id, anonymous,
    )) {
      const provenance = readProvenance(dir);
      const adoptable = (seat.launch.state === 'intent' || seat.launch.state === 'failed')
        && Boolean(seat.launch.caller_role)
        && provenance?.surface === 'agent'
        && provenance.callerRole === seat.launch.caller_role
        && typeof provenance.creationActionId === 'string'
        && launchMatches(
          dir, member, provenance.creationActionId, taskSha, provision.roomId,
          roomIdentityCid, seat.invite_id, anonymous,
        );
      if (!adoptable)
        throw new Error(`existing launch for ${member.name} does not match its durable intent`);
      updateMemberStartup(provision.roomId, member.name, { launch: {
        ...seat.launch, state: 'intent', action_id: provenance!.creationActionId!,
        updated_at: new Date().toISOString(),
      } });
      seat = getRoomRecord(provision.roomId)!.member_seats
        .find(candidate => candidate.role_name === member.name)!;
    }
    const supervisor = readTempSupervisor(dir);
    if (!supervisor || supervisor.role !== member.name)
      throw new Error(`existing launch for ${member.name} has mismatched supervisor metadata`);
    const live = await tempSupervisorLiveness(dir);
    if (live === 'unknown') throw new Error(`existing launch for ${member.name} has unknown liveness`);
    const retainedLaunch = seat.launch!;
    if (live === 'running') {
      // A crash between spawn and the seat update (or a pre-upgrade launch)
      // can retain a running member without a captured presentation; backfill
      // it from the same persisted resolved role the match was proved against.
      const presentation = retainedLaunch.presentation
        ?? presentationFromStatePath(dir, settings, member.coworkRole);
      updateMemberStartup(provision.roomId, member.name, { launch: {
        ...retainedLaunch, state: 'launched', launch_id: supervisor.launchId,
        presentation, updated_at: new Date().toISOString(),
      } });
      return true;
    }
    if (supervisor.taskOwner) {
      await resumeTaskSupervisor(member.name, provision.binPath);
      updateMemberStartup(provision.roomId, member.name, { launch: {
        ...retainedLaunch, state: 'launched', launch_id: supervisor.launchId,
        presentation: retainedLaunch.presentation ?? presentationFromStatePath(dir, settings, member.coworkRole),
        updated_at: new Date().toISOString(),
      } });
      return true;
    }
    if (provision.taskId) {
      const adopted = await adoptLegacyTaskMember({ taskId: provision.taskId, roomId: provision.roomId,
        roomIdentityCid, creationActionId: retainedLaunch.action_id! }, member.name);
      if (adopted !== 'running-legacy') await resumeTaskSupervisor(member.name, provision.binPath);
      return true;
    }
    await secureStoppedTempArchive(member.name, supervisor.launchId);
    updateMemberStartup(provision.roomId, member.name, { launch: {
      ...retainedLaunch, state: 'stopped', launch_id: supervisor.launchId,
      updated_at: new Date().toISOString(),
    } });
    return false;
  }

  if (seat.launch?.state === 'launched' && !existsSync(dir)) {
    if (provision.taskId) throw Error(`retained task member ${member.name} is missing; explicit reconciliation required`);
    if (!seat.launch.launch_id || !seat.launch.action_id)
      throw new Error(`missing durable launch identity for disappeared ${member.name}`);
    const archive = await secureStoppedTempArchive(member.name, seat.launch.launch_id);
    if (!launchMatches(
      archive, member, seat.launch.action_id, taskSha, provision.roomId,
      roomIdentityCid, seat.invite_id, anonymous,
    )) {
      throw new Error(`archive for disappeared ${member.name} does not match its durable intent`);
    }
    updateMemberStartup(provision.roomId, member.name, { launch: {
      ...seat.launch, state: 'stopped', updated_at: new Date().toISOString(),
    } });
    return false;
  }

  if (seat.launch?.state === 'intent' && !existsSync(dir)) {
    if (!seat.launch.action_id)
      throw new Error(`missing action ID for disappeared launch intent ${member.name}`);
    const archive = tempArchiveForCreationAction(member.name, seat.launch.action_id);
    if (!archive || !launchMatches(
      archive.path, member, seat.launch.action_id, taskSha, provision.roomId,
      roomIdentityCid, seat.invite_id, anonymous,
    )) {
      throw new Error(
        `launch intent for ${member.name} has no exact live or terminated archive evidence`,
      );
    }
    updateMemberStartup(provision.roomId, member.name, { launch: {
      ...seat.launch, state: 'stopped', launch_id: archive.launchId,
      updated_at: new Date().toISOString(),
    } });
  }
  return false;
}

// A late continuation cannot publish into, revoke or fail a replacement seat.
class AppendChanged extends Error {
  constructor() { super('Member reservation changed. Reconcile before recovery.'); }
}
function checkAppend(expected?: RoomOrchestrationRecord) {
  if (expected && JSON.stringify(getRoomRecord(expected.room_id)) !== JSON.stringify(expected))
    throw new AppendChanged();
}

class RefusedAppend extends Error {
  constructor(readonly refusal: MemberNotStarted, readonly reserved: RoomOrchestrationRecord) {
    super(refusal.message);
  }
}

async function launchMember(input: {
  provision: ProvisionMembersInput;
  member: ExpandedMember;
  settings: MemberSettings;
  startup: RoomMemberStartup;
}): Promise<void> {
  // provisionMembers holds the task and room lifecycle locks through every launch.
  assertProvisioningOpen(input.provision);
  const { provision, member, settings, startup } = input;
  const seat = getRoomRecord(provision.roomId)!.member_seats
    .find(candidate => candidate.role_name === member.name)!;
  const actionId = randomUUID();
  let effectiveActionId: string = actionId;
  const attempt = (seat.launch?.attempt ?? 0) + 1;
  const taskSupervised = Boolean(provision.taskId) && process.env.OURS_FLEET_SUPERVISOR !== 'none';
  const taskSha = sha256Text(startup.task);
  const effectiveAgentDefinition = structuredClone(settings.definition);
  const { projection: agentDefinition, fingerprint: agentFingerprint } =
    launchDefinition(effectiveAgentDefinition);
  const proxyCaller = process.env[FLEET_PROXY_STATE_DIR_ENV]
    ? process.env[FLEET_PROXY_CALLER_ENV] : undefined;
  const reserved = updateMemberStartup(provision.roomId, member.name, { launch: {
    state: 'intent', attempt, action_id: actionId, mission_sha256: taskSha,
    ...(taskSupervised ? { task_supervised: true } : {}),
    agent_definition: agentDefinition, agent_fingerprint: agentFingerprint,
    agent_template: settings.template, agent_template_hash: settings.templateHash,
    ...(proxyCaller ? { caller_role: proxyCaller } : {}),
    updated_at: new Date().toISOString(),
  } });
  try {
    const launched = await spawnRoomMember({
      name: member.name,
      configPath: provision.configPath,
      temp: true,
      identity: member.name,
      agentDefinition: settings.definition,
      ...(settings.loopSource === 'cli' && settings.definition.loops === undefined
        ? { noLoops: true } : {}),
      loopSource: settings.loopSource,
      surface: 'agent',
      creationActionId: actionId,
      roomMemberStartup: startup,
    }, provision.binPath, provision.reviewedLaunch);
    if (provision.reviewedLaunch) checkAppend(reserved);
    const launchedDir = launched.statePath;
    effectiveActionId = launched.creationActionId;
    if (launched.creationActionId !== actionId) {
      updateMemberStartup(provision.roomId, member.name, { launch: {
        state: 'intent', attempt, action_id: launched.creationActionId,
        ...(taskSupervised ? { task_supervised: true } : {}),
        mission_sha256: taskSha, agent_definition: agentDefinition,
        agent_fingerprint: agentFingerprint,
        agent_template: settings.template, agent_template_hash: settings.templateHash,
        updated_at: new Date().toISOString(),
        ...(launched.callerRole ? { caller_role: launched.callerRole } : {}),
      } });
    }
    const supervisor = readTempSupervisor(launchedDir);
    if (!supervisor || supervisor.role !== member.name || !launchMatches(
      launchedDir, member, launched.creationActionId, taskSha, provision.roomId,
      startup.room_identity_cid, startup.invite_id, startup.anonymous ?? false,
    )) {
      throw new Error(`new launch for ${member.name} did not persist matching provenance`);
    }
    const presentation: AgentLaunchConfiguration = launched.configuration
      ? { ...launched.configuration, template: settings.template,
        ...(launched.configuration.mission ? {} : { mission: member.coworkRole }) }
      : presentationFromStatePath(launchedDir, settings, member.coworkRole);
    updateMemberStartup(provision.roomId, member.name, { launch: {
      state: 'launched', attempt, action_id: launched.creationActionId, mission_sha256: taskSha,
      ...(taskSupervised ? { task_supervised: true } : {}),
      agent_definition: agentDefinition, agent_fingerprint: agentFingerprint,
      agent_template: settings.template, agent_template_hash: settings.templateHash,
      presentation,
      ...(launched.callerRole ? { caller_role: launched.callerRole } : {}),
      launch_id: supervisor.launchId, updated_at: new Date().toISOString(),
    } });
  } catch (error) {
    if (provision.reviewedLaunch) checkAppend(reserved);
    if (provision.reviewedLaunch && provision.append && error instanceof MemberNotStarted)
      throw new RefusedAppend(error, reserved);
    updateMemberStartup(provision.roomId, member.name, { launch: {
      state: 'failed', attempt, action_id: effectiveActionId, mission_sha256: taskSha,
      ...(taskSupervised ? { task_supervised: true } : {}),
      agent_definition: agentDefinition, agent_fingerprint: agentFingerprint,
      agent_template: settings.template, agent_template_hash: settings.templateHash,
      ...(proxyCaller ? { caller_role: proxyCaller } : {}),
      updated_at: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    } });
    throw error;
  }
}

function exactCoworkSeat(
  observed: CoworkSeatInfo[], member: ExpandedMember, address: string, expectedInviteId?: string,
): CoworkSeatInfo | undefined {
  const named = observed.filter(seat =>
    seat.identity_cid === address && seat.seat_state !== 'removed');
  if (named.length > 1)
    throw new Error(`Cowork has multiple live seats named ${member.name}`);
  const seat = named[0];
  if (!seat) return undefined;
  if (seat.role !== member.coworkRole)
    throw new Error(`Cowork seat ${member.name} has role ${seat.role}; expected ${member.coworkRole}`);
  if (expectedInviteId && !expectedInviteId.startsWith('local:') && seat.invite_id !== expectedInviteId) {
    throw new Error(
      `Cowork seat ${member.name} used invite ${seat.invite_id}; expected ${expectedInviteId}`,
    );
  }
  return seat;
}

function reconcileMemberSeats(
  roomId: string, members: ExpandedMember[], observed: CoworkSeatInfo[], ownerSeatCid?: string,
): { complete: boolean; seats: RoomMemberSeat[] } {
  const current = getRoomRecord(roomId)!;
  let complete = !ownerSeatCid || observed.some(seat =>
    canonicalAddress(seat.identity_cid) === canonicalAddress(ownerSeatCid)
      && seat.seat_state === 'active');
  const seats = current.member_seats.map(seat => {
    const member = members.find(candidate => candidate.name === seat.role_name)!;
    if (!member) return seat;
    const readiness = readRoomReadiness(current.room_identity_cid!, member.name);
    if (!readiness || readiness.room !== roomId || readiness.invite !== seat.invite_id) { complete = false; return seat; }
    const found = exactCoworkSeat(observed, member, readiness.cid, seat.invite_id);
    if (found && found.identity_cid !== readiness.cid) throw new Error('Cowork seat CID does not match supervisor provisioned identity');
    if (!found || found.seat_state !== 'active') {
      complete = false;
      return seat;
    }
    return {
      ...seat,
      identity_cid: found.identity_cid,
      seat_state: 'active' as const,
    };
  });
  updateMemberSeats(roomId, seats);
  return { complete, seats };
}

function assertCoworkRoomPolicy(
  room: Awaited<ReturnType<CoworkAdapter['recoverRoom']>>,
  expectedAnonymous: boolean,
): void {
  if ((room.anonymous ?? false) !== expectedAnonymous)
    throw new Error(`Cowork anonymity (${String(room.anonymous ?? false)}) does not match Fleet's durable Room policy (${String(expectedAnonymous)})`);
}

function assertProvisioningOpen(input: ProvisionMembersInput): void {
  if (input.taskId && getTask(input.taskId).terminal_intent)
    throw new Error(`task ${input.taskId} has an accepted terminal intent; refusing to provision members`);
  const room = getRoomRecord(input.roomId);
  if (room?.state === 'closing' || room?.state === 'closed')
    throw new Error(`room ${input.roomId} is ${room.state}; refusing to provision members`);
}

export async function provisionMembers(input: ProvisionMembersInput): Promise<RoomOrchestrationRecord> {
  requireManualLaunch();
  if (input.taskId && getTask(input.taskId).assistant_intent) throw Error('Assistant task requires its sealed layout');
  // Same lock order as terminal/deletion settlement. Serialize concurrent retries
  // and standalone retirement as well as member publication. Seat waits are bounded.
  const run = () => withFileLock(roomCloseLockPath(input.roomId), () => {
    assertProvisioningOpen(input);
    if (input.append) {
      const task = input.taskId ? getTask(input.taskId) : undefined;
      const room = getRoomRecord(input.roomId);
      if (!task || !['active', 'review'].includes(task.state) || room?.state !== 'active'
          || room.task_id !== task.task_id || room.room_identity_cid !== task.room_identity_cid)
        throw new Error('Adding an agent requires the exact active task room');
      const names = nameMembers(input, expandMembers(input.template, shortId(task.task_id))).map(m => m.name);
      if (room.member_seats.some(seat => names.includes(seat.role_name)))
        throw new Error('Member slot is already recorded; inspect its existing launch');
      if (room.member_seats.some(seat => seat.seat_state !== 'active'))
        throw new Error('Existing member admission must finish before adding an agent');
    }
    if (!getRoomRecord(input.roomId))
      throw new Error(`room ${input.roomId} is missing; refusing provisioning`);
    return provisionMembersUnlocked(input);
  }, {}, CLOSE_LOCK_STALE_MS);
  return input.taskId
    ? withFileLock(taskOperationLockPath(input.taskId), run, {}, TASK_OPERATION_LOCK_STALE_MS)
    : run();
}

async function provisionMembersUnlocked(input: ProvisionMembersInput): Promise<RoomOrchestrationRecord> {
  const { cfg, cowork, roomId, taskId, template } = input;
  // The common task-operation lock protects this epoch through all member launches.
  if (taskId && taskDeletionState(taskId) !== 'none')
    throw new Error(`task ${taskId} is pending deletion; refusing to provision members`);
  const prefix = taskId ? shortId(taskId) : `room-${shortId(roomId)}`;
  const members = nameMembers(input, expandMembers(template, prefix));
  // Resolve every Agent before persisting launch intent or touching Cowork membership.
  const sealed = template.launch_snapshot_hash
    ? readLaunchSnapshot(template.launch_snapshot_hash) : undefined;
  const settings = new Map(members.map(member => [member.name, settingsFor(member, cfg, sealed)]));
  const existing = getRoomRecord(roomId);
  if (!existing?.room_identity_cid)
    throw new Error(`room ${roomId} has no pinned room identity CID`);
  input.primaryLaunch?.checkRoom(existing);
  if (existing.workspace) {
    validateWorkspace(existing.workspace, taskId ? 'task' : 'room', taskId ?? roomId);
    ensureWorkspace(existing.workspace);
    for (const setting of settings.values()) setting.definition.cwd = existing.workspace.path;
  }
  const roomIdentityCid = existing.room_identity_cid;
  const ownerSeatCid = existing.owner_seat_cid ?? null;
  const roomPolicy = storedRoomLaunchPolicy(existing.room_policy);

  const persistedNames = new Set(existing.member_seats.map(seat => seat.role_name));
  const resuming = members.length > 0
    && members.every(member => persistedNames.has(member.name));
  let pendingAppend: RoomOrchestrationRecord | undefined;
  if (!resuming) {
    if (!input.append) advanceSaga(roomId, 'create_members', 3);
    const pending = updateMemberSeats(roomId, [...(input.append ? existing.member_seats : []), ...members.map(member => {
      const memberSettings = settings.get(member.name)!;
      const evidence = launchDefinition(memberSettings.definition);
      return ({
      role_name: member.name,
      slot: member.slot,
      cowork_role: member.coworkRole,
      seat_state: 'pending' as const,
      launch: { state: 'pending' as const, attempt: 0,
        agent_definition: evidence.projection, agent_fingerprint: evidence.fingerprint,
        agent_template: memberSettings.template,
        agent_template_hash: memberSettings.templateHash,
        updated_at: new Date().toISOString() },
    }); })], input.append ? template : undefined);
    if (input.reviewedLaunch && input.append) pendingAppend = pending;
  } else {
    for (const member of members) {
      const seat = existing.member_seats.find(candidate => candidate.role_name === member.name)!;
      const evidence = launchDefinition(settings.get(member.name)!.definition);
      if (!seat.launch?.agent_fingerprint || seat.launch.agent_fingerprint !== evidence.fingerprint)
        throw new Error(`Agent definition drift for ${member.name}; durable launch intent does not match current configuration`);
    }
  }

  const tasks = new Map(members.map(member => [member.name, roomTask(
    input, member, settings.get(member.name)!, members, roomIdentityCid, ownerSeatCid,
    roomPolicy.anonymous,
  )]));
  const policy: StartupWaitPolicy = {
    timeoutMs: input.startupWait?.timeoutMs ?? 60_000,
    initialDelayMs: input.startupWait?.initialDelayMs ?? 250,
    maxDelayMs: input.startupWait?.maxDelayMs ?? 2_000,
    now: input.startupWait?.now ?? Date.now,
    sleep: input.startupWait?.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
  };

  if (!input.append) {
    const joining = advanceSaga(roomId, 'join_role_groups', 4);
    if (input.primaryLaunch) pendingAppend = joining;
  }
  try {
    const initialRoom = await cowork.recoverRoom(roomId);
    checkAppend(pendingAppend);
    if (input.primaryLaunch && (initialRoom.room_id !== roomId || initialRoom.identity_cid !== roomIdentityCid))
      throw new AppendChanged();
    assertCoworkRoomPolicy(initialRoom, roomPolicy.anonymous);
    reconcileMemberSeats(roomId, members, initialRoom.seats, existing.owner_seat_cid);
    for (const member of members) {
      const task = tasks.get(member.name)!;
      const currentSeat = getRoomRecord(roomId)!.member_seats
        .find(seat => seat.role_name === member.name)!;
      if (currentSeat.seat_state === 'active') {
        if (!await retainRunningLaunch({
          provision: input, member, settings: settings.get(member.name)!, task, roomIdentityCid,
        })) {
          throw new Error(`active Cowork seat ${member.name} has no matching live Fleet launch`);
        }
        continue;
      }
      if (await retainRunningLaunch({
        provision: input, member, settings: settings.get(member.name)!, task, roomIdentityCid,
      })) continue;

      if (input.retainOnly) throw Error('A retained member is missing. Review the current selection before replacement.');
      if (input.primaryLaunch) {
        pendingAppend = getRoomRecord(roomId);
        input.primaryLaunch.checkRoom(pendingAppend);
      }
      const reviewedLaunch = input.primaryLaunch
        ? input.primaryLaunch.launch(member.slot, member.name, (currentSeat.launch?.attempt ?? 0) + 1,
          input.binPath, input.configPath)
        : input.reviewedLaunch;
      const setting = settings.get(member.name)!;
      const env = { ...process.env, ...(cfg.defaults.env as Record<string, string> | undefined), ...setting.definition.env };
      const local = await readDefaultPrincipalCid(env) === principalCidOf(roomIdentityCid);
      assertProvisioningOpen(input);

      checkAppend(pendingAppend);
      const previousInviteId = currentSeat.invite_id;
      if (previousInviteId && !previousInviteId.startsWith('local:')) {
        const observed = await cowork.getRoom(roomId);
        if (!observed || observed.identity_cid !== roomIdentityCid)
          throw new Error('cannot verify room before failed-attempt invite cleanup');
        if (observed.seats.some(seat => seat.invite_id === previousInviteId && seat.seat_state !== 'removed'))
          throw new Error('failed-attempt invite has an admitted seat; reconcile before replacing the member');
        checkAppend(pendingAppend);
        await cowork.revokeInvite(roomId, previousInviteId);
      }

      checkAppend(pendingAppend);
      const issued = local ? undefined : await cowork.issueInvite(roomId, {
        mode: 'one_time', role: member.coworkRole, min_accepts: 1,
      });
      try {
        checkAppend(pendingAppend);
      } catch (error) {
        // Only our freshly issued, still undisclosed invite may be returned.
        // Never revoke an invite held by a replacement or another room generation.
        if (issued) {
          const observed = await cowork.getRoom(roomId);
          const current = getRoomRecord(roomId);
          if (current?.room_identity_cid === roomIdentityCid && observed?.identity_cid === roomIdentityCid &&
              !current.member_seats.some(s => s.invite_id === issued.invite_id) &&
              !observed.seats.some(s => s.invite_id === issued.invite_id)) {
            await cowork.revokeInvite(roomId, issued.invite_id);
          }
        }
        throw error;
      }
      const admissionId = issued?.invite_id ?? (previousInviteId?.startsWith('local:') ? previousInviteId : `local:${randomUUID()}`);
      try {
        assertProvisioningOpen(input);
        if (admissionId !== previousInviteId) {
          const seats = getRoomRecord(roomId)!.member_seats.map(seat =>
            seat.role_name === member.name ? { ...seat, invite_id: admissionId } : seat);
          updateMemberSeats(roomId, seats);
        }
        await launchMember({
          provision: { ...input, reviewedLaunch },
          member,
          settings: setting,
          startup: {
            ...(taskId ? { task_id: taskId } : {}),
            workspace: existing.workspace,
            room_id: roomId,
            room_identity_cid: roomIdentityCid,
            identity_name: member.name,
            invite_id: admissionId,
            invite: issued?.invite ?? '',
            role: member.coworkRole,
            task,
            owner_seat_cid: ownerSeatCid,
            anonymous: roomPolicy.anonymous,
          },
        });
      } catch (error) {
        if (error instanceof AppendChanged) throw error;
        if (error instanceof RefusedAppend) {
          checkAppend(error.reserved);
          error.refusal.assertReservation();
        }
        if (issued) try {
          await cowork.revokeInvite(roomId, issued.invite_id);
          if (error instanceof RefusedAppend) {
            const observed = await cowork.getRoom(roomId);
            if (observed?.identity_cid !== roomIdentityCid ||
                observed.seats.some(s => s.invite_id === issued.invite_id && s.seat_state !== 'removed'))
              throw Error('Member admission after invite cleanup cannot be excluded.');
          }
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError],
            'member launch failed and invite cleanup is unresolved; retry must revoke the retained requirement first');
        }
        if (error instanceof RefusedAppend && members.length === 1 && !resuming) {
          checkAppend(error.reserved);
          error.refusal.assertReservation();
          discardUnstartedAppend(existing, error.reserved, template);
          throw error.refusal;
        }
        throw error;
      }
    }
  } catch (error) {
    if ((error instanceof MemberNotStarted && input.append) || error instanceof AppendChanged) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    setSagaError(roomId, reason,
      input.reviewedLaunch ? 'Inspect the existing member and its invitation before recovery.'
        : 'Member admission or launch failed. Inspect role logs, then retry with `task start`.', 'member_failed');
    if (taskId) {
      // A deletion-pending (or already-terminal) task rejects the block
      // overlay; the original launch failure must still propagate.
      try { if (!getTask(taskId).blocked) blockTask(taskId, reason); } catch (blockError) {
        if (!(blockError instanceof TaskStateError)) throw blockError;
      }
    }
    throw error;
  }

  if (!input.append) advanceSaga(roomId, 'wait_seats', 5);
  const deadline = policy.now() + policy.timeoutMs;
  let delay = policy.initialDelayMs;
  for (;;) {
    const remote = await cowork.recoverRoom(roomId);
    assertCoworkRoomPolicy(remote, roomPolicy.anonymous);
    const reconciled = reconcileMemberSeats(roomId, members, remote.seats, ownerSeatCid ?? undefined);
    if (reconciled.complete && remote.state === 'active') break;
    if (policy.now() >= deadline) {
      if (!input.append) advanceSaga(roomId, 'wait_seats', 5, 'waiting_seats');
      return getRoomRecord(roomId)!;
    }
    if (!input.append) advanceSaga(roomId, 'wait_seats', 5, 'waiting_seats');
    await policy.sleep(delay);
    delay = Math.min(policy.maxDelayMs, Math.max(delay + 1, delay * 2));
  }

  // Admission alone is insufficient: every expected member must still have
  // the exact live launch that owns its authenticated Cowork seat.
  for (const member of members) {
    if (!await retainRunningLaunch({
      provision: input, member, settings: settings.get(member.name)!,
      task: tasks.get(member.name)!, roomIdentityCid,
    })) throw new Error(`active Cowork seat ${member.name} has no matching live Fleet launch`);
  }

  if (taskId) {
    const taskMembers: TaskMemberRole[] = getRoomRecord(roomId)!.member_seats.map(seat => {
      if (!seat.identity_cid)
        throw new Error(`active room member ${seat.role_name} has no authenticated identity CID`);
      return {
        name: seat.role_name,
        identity_cid: seat.identity_cid,
        slot: seat.slot,
        cowork_role: seat.cowork_role,
      };
    });
    updateTaskMembers(taskId, taskMembers);
    if (!input.append && getTask(taskId).blocked) unblockTask(taskId);
  }

  if (input.append) return getRoomRecord(roomId)!;
  advanceSaga(roomId, 'activate', 6);
  const record = activateRoom(roomId);
  if (taskId) activateTask(taskId);
  return record;
}

/** Reconcile proven, admitted launches without any spawn, archive, invite or recovery path. */
export async function reconcileExistingTaskMembers(input: {
  taskId: string;
  checkOnly?: boolean;
  cowork: Pick<CoworkAdapter, 'getRoom'>;
  expectedLaunches: ReadonlyArray<{ role_name: string; launch_id: string; identity_cid: string }>;
}): Promise<RoomOrchestrationRecord> {
  return withFileLock(taskOperationLockPath(input.taskId), async () => {
    const task = getTask(input.taskId);
    if (!['provisioning', 'active'].includes(task.state) || task.terminal_intent || taskDeletionState(input.taskId) !== 'none'
      || !task.room_id) throw new Error('task is not open for existing-member reconciliation');
    const roomId = task.room_id;
    return withFileLock(roomCloseLockPath(roomId), async () => {
      const current = getRoomRecord(roomId);
      if (!current || !['provisioning', 'active'].includes(current.state) || current.close
        || current.task_id !== input.taskId || !current.room_identity_cid
        || task.room_identity_cid !== current.room_identity_cid)
        throw new Error('room is not open for existing-member reconciliation');
      const names = new Set(input.expectedLaunches.map(seat => seat.role_name));
      if (!names.size || names.size !== input.expectedLaunches.length
        || current.member_seats.length !== names.size
        || current.member_seats.some(seat => !names.has(seat.role_name)))
        throw new Error('expected launch roster does not match the persisted room');
      const remote = await input.cowork.getRoom(roomId);
      if (!remote || remote.room_id !== roomId || remote.identity_cid !== current.room_identity_cid
        || remote.state !== 'active') throw new Error('Cowork room is not the exact active room');
      assertCoworkRoomPolicy(remote, storedRoomLaunchPolicy(current.room_policy).anonymous);
      if (current.owner_seat_cid && !remote.seats.some(seat =>
        canonicalAddress(seat.identity_cid) === canonicalAddress(current.owner_seat_cid!) && seat.seat_state === 'active'))
        throw new Error('expected Owner seat is not active');
      const seats: RoomMemberSeat[] = [];
      for (const seat of current.member_seats) {
        const expected = input.expectedLaunches.find(item => item.role_name === seat.role_name)!;
        const launch = seat.launch;
        if (seat.seat_state === 'removed' || !seat.invite_id || launch?.state !== 'launched'
          || launch.launch_id !== expected.launch_id || !launch.action_id || !launch.mission_sha256
          || (seat.identity_cid && seat.identity_cid !== expected.identity_cid))
          throw new Error('persisted member launch does not match reconciliation evidence');
        const dir = agentDir(seat.role_name, true);
        if (!launchMatches(dir, { name: seat.role_name, coworkRole: seat.cowork_role },
          launch.action_id, launch.mission_sha256, roomId, current.room_identity_cid,
          seat.invite_id, storedRoomLaunchPolicy(current.room_policy).anonymous))
          throw new Error('member startup provenance mismatch');
        const supervisor = readTempSupervisor(dir);
        if (!supervisor || supervisor.role !== seat.role_name || supervisor.launchId !== expected.launch_id
          || await tempSupervisorLiveness(dir) !== 'running')
          throw new Error('expected member supervisor is not running');
        const ready = readRoomReadiness(current.room_identity_cid, seat.role_name);
        const matches = remote.seats.filter(item => item.identity_cid === expected.identity_cid
          && item.seat_state !== 'removed');
        const found = matches[0];
        if (!ready || ready.room !== roomId || ready.invite !== seat.invite_id
          || ready.cid !== expected.identity_cid || matches.length !== 1 || !found
          || found.identity_cid !== expected.identity_cid || found.role !== seat.cowork_role
          || found.seat_state !== 'active' || (!seat.invite_id.startsWith('local:') && found.invite_id !== seat.invite_id))
          throw new Error('member readiness or authenticated Cowork seat mismatch');
        seats.push({ ...seat, identity_cid: expected.identity_cid, seat_state: 'active' });
      }
      if (input.checkOnly) return current;
      // No mutation until the complete roster has passed; these writes are replayable
      // under the same task/room lifecycle locks if interrupted between files.
      updateMemberSeats(roomId, seats);
      updateTaskMembers(input.taskId, seats.map(seat => ({ name: seat.role_name,
        identity_cid: seat.identity_cid!, slot: seat.slot, cowork_role: seat.cowork_role })));
      if (getTask(input.taskId).blocked) unblockTask(input.taskId);
      if (current.state !== 'active') advanceSaga(roomId, 'activate', 6);
      const activated = current.state === 'active' ? getRoomRecord(roomId)! : activateRoom(roomId);
      if (task.state !== 'active') activateTask(input.taskId);
      return activated;
    }, {}, TASK_OPERATION_LOCK_STALE_MS);
  }, {}, TASK_OPERATION_LOCK_STALE_MS);
}

export async function cleanupMembers(input: {
  roomId: string;
  taskId?: string;
  closeCoworkRoom?: boolean;
  cowork?: CoworkAdapter;
}): Promise<void> {
  const room = getRoomRecord(input.roomId);
  if (!room) return;
  if (!input.closeCoworkRoom || !input.cowork) {
    throw new Error('member cleanup requires the shared deterministic room-close saga and Cowork adapter');
  }
  await closeManagedRoom({ roomId: input.roomId, cowork: input.cowork });
}
