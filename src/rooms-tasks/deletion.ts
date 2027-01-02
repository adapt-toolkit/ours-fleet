import { deleteTaskStatuses } from '../statuses/status-store.js';
import { eraseMemberArtifacts } from './erasure.js';
import { assertMemberNotPermanent } from './member-ownership.js';
import { retireTaskMemberService } from './task-service-retirement.js';
import { assertTaskRegistrationsAbsent } from '../supervisor/catalog.js';
import { proveArchivedAbsence, verifyArchivedAbsence, verifyArchivedMemberStillAbsent } from './archived-absence.js';
import { existsSync } from 'node:fs';

import { withFileLock } from '../atomic-file.js';
import { agentDir } from '../paths.js';
import { deleteWorkspace, assertWorkspaceDeletable } from './workspace.js';
import { collectWorkspaceArchives } from './workspace-artifacts.js';
import { secureStoppedTempArchive, stopTempSupervisor } from '../temp-lifecycle.js';
import {
  closeManagedRoom, identityCidPresent, inspectMember, assertMemberIdentityAbsent, removeExactMemberIdentity,
  waitForLivenessAbsent, type RoomCloseDeps,
} from './close.js';
import { CoworkProtocolError, type CoworkAdapter } from './cowork-adapter.js';
import { deleteRoomRecord, getRoomRecord, listRoomRecords } from './room-state.js';
import { acquireLaunchSnapshotLock, releaseLaunchSnapshotForDeletingTask } from './launch-snapshot.js';
import { TASK_OPERATION_LOCK_STALE_MS, taskOperationLockPath } from './terminal.js';
import {
  advanceTaskDeletionMember, settleAbsentTaskDeletionMember, beginTaskDeletionIntent, completeTaskDeletionReceipt,
  ensureTaskDeletionReceipt, getDeletingTask, importTaskDeletionRetirementEvidence,
  setTaskDeletionError, TaskStateError, beginTaskWorkspaceCleanup, beginTaskArchiveCleanup,
  unlinkDeletedTask, upsertTaskDeletionMembersFromSeats,
  type TaskDeletionAcceptance,
} from './task-state.js';
import type {
  RoomMemberSeat, TaskDeletionActor, TaskDeletionMemberCursor, TaskRecord,
} from './types.js';

import { deleteTaskFileStore } from './task-progress.js';
export { DELETION_MEMBER_ABSENT_VERIFIED } from './task-state.js';
import { DELETION_MEMBER_ABSENT_VERIFIED } from './task-state.js';

type DeletionCowork = Pick<CoworkAdapter, 'closeRoom' | 'deleteRoom'> & Partial<Pick<CoworkAdapter, 'getRoom'>>;

export interface TaskDeletionSettleDeps {
  roomClose?: RoomCloseDeps;
  /** Test seam for the temp-state existence proof. */
  hasTempState?(name: string): boolean;
  /** Test seam for the CID-wide daemon identity scan. */
  identityCidPresent?(cid: string): Promise<boolean>;
}

export interface TaskDeletionSettleResult {
  task_id: string;
  deleted: boolean;
  /** Lifecycle state observed before unlink, for completion audit. */
  previous_state?: TaskRecord['state'];
  /** Title observed before unlink, for completion audit. */
  title?: string;
}

/**
 * Accept a permanent task deletion under the common task-operation lock so it
 * serializes against terminal settlement, recovery, and the room-publication
 * window. Acceptance is durable before any side effect and never requires
 * Cowork availability; settlement runs separately and converges through
 * retries.
 */
export function acceptTaskDeletion(
  taskId: string, actor: TaskDeletionActor,
): Promise<TaskDeletionAcceptance> {
  return withFileLock(
    taskOperationLockPath(taskId),
    () => beginTaskDeletionIntent(taskId, actor),
    {},
    TASK_OPERATION_LOCK_STALE_MS,
  );
}

/** Persist a settlement failure under the same task-operation lock. */
export function recordTaskDeletionError(
  taskId: string, error: string, recoveryHint: string,
): Promise<TaskRecord> {
  return withFileLock(
    taskOperationLockPath(taskId),
    () => setTaskDeletionError(taskId, error, recoveryHint),
    {},
    TASK_OPERATION_LOCK_STALE_MS,
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Already-missing remote rooms are a settled outcome, not a failure. */
function tolerantCowork(cowork: DeletionCowork): DeletionCowork {
  const tolerate = async (work: () => Promise<void>): Promise<void> => {
    try { await work(); } catch (error) {
      if (error instanceof CoworkProtocolError && error.code === 'not_found') return;
      throw error;
    }
  };
  return {
    ...(cowork.getRoom ? { getRoom: cowork.getRoom.bind(cowork) } : {}),
    closeRoom: roomId => tolerate(() => cowork.closeRoom(roomId)),
    deleteRoom: roomId => tolerate(() => cowork.deleteRoom(roomId)),
  };
}

function cursorSeat(cursor: TaskDeletionMemberCursor): RoomMemberSeat {
  return {
    role_name: cursor.name, identity_cid: cursor.identity_cid,
    slot: cursor.name, cowork_role: 'member', seat_state: 'active',
    ...(cursor.launch_id ? { retirement: { phase: 'identity_absent' as const, launch_id: cursor.launch_id, archive_path: cursor.archive_path, updated_at: cursor.updated_at } } : {}),
  };
}

/**
 * Retire one member from its durable deletion cursor when no room record
 * carries the seat: the same evidence chain as close.ts, resumed at the
 * recorded phase. A member with no temp state is verified absent through the
 * CID-wide identity scan; a same-name stranger identity is never touched, and
 * the recorded CID surviving under any name blocks settlement.
 */
async function retireCursorMember(
  taskId: string, cursor: TaskDeletionMemberCursor, deps: TaskDeletionSettleDeps,
): Promise<void> {
  assertMemberNotPermanent(cursor.name);
  await (deps.roomClose?.retireTaskService ?? retireTaskMemberService)(cursor.name, { taskId,
    creationActionId: cursor.action_id,
    taskSupervised: cursor.task_supervised,
    ...((cursor.launch_id && !['never-launched', 'absent-verified'].includes(cursor.launch_id)) ? { launchId: cursor.launch_id } : {}),
  });
  let phase = cursor.phase;
  let launchId = cursor.launch_id;
  if (phase === 'identity_absent') {
    if (!deps.roomClose?.inspectMember) {
      if ((deps.hasTempState ?? (name => existsSync(agentDir(name, true))))(cursor.name))
        throw new Error('Retired deletion member has replacement live state');
      if (await (deps.identityCidPresent ?? identityCidPresent)(cursor.identity_cid))
        throw new Error('Retired deletion member identity reappeared');
    }
    return;
  }
  const seat = cursorSeat(cursor);
  const roomClose = deps.roomClose ?? {};

  if (phase === 'pending') {
    const hasState = (deps.hasTempState ?? (name => existsSync(agentDir(name, true))))(cursor.name);
    if (!hasState) {
      const present = await (deps.identityCidPresent ?? identityCidPresent)(cursor.identity_cid);
      if (present) {
        // Remove only an exact name+CID match; a stranger under the same name
        // stays untouched and removeExactMemberIdentity refuses the mismatch.
        // The recorded CID surviving under a different name throws below on
        // its post-removal verification and blocks settlement.
        await (roomClose.removeIdentity ?? removeExactMemberIdentity)(seat);
        if (await (deps.identityCidPresent ?? identityCidPresent)(cursor.identity_cid))
          throw new TaskStateError(
            `deletion member '${cursor.name}' identity CID survives under another name; refusing to claim retirement`,
          );
      }
      advanceTaskDeletionMember(taskId, cursor.name, 'identity_absent', DELETION_MEMBER_ABSENT_VERIFIED);
      return;
    }
    const ownership = await (roomClose.inspectMember ?? inspectMember)(seat);
    advanceTaskDeletionMember(taskId, cursor.name, 'stop_requested', ownership.launchId);
    phase = 'stop_requested'; launchId = ownership.launchId;
  }

  if (!roomClose.inspectMember && !existsSync(agentDir(cursor.name, true))) {
    await (roomClose.removeIdentity ?? removeExactMemberIdentity)(seat);
    if (existsSync(agentDir(cursor.name, true))) throw new Error('Deletion member acquired replacement state');
    settleAbsentTaskDeletionMember(taskId, cursor.name);
    return;
  }

  if (phase === 'stop_requested') {
    if (!roomClose.inspectMember && (await inspectMember(seat)).launchId !== launchId)
      throw new Error('Deletion member launch changed before stop');
    await (roomClose.requestStop
      ?? (async (role: string) => { await stopTempSupervisor(role); }))(cursor.name);
    await (roomClose.waitForLivenessAbsent ?? waitForLivenessAbsent)(cursor.name, launchId!);
    advanceTaskDeletionMember(taskId, cursor.name, 'liveness_absent');
    phase = 'liveness_absent';
  }

  if (phase === 'liveness_absent') {
    const archivePath = await (roomClose.secureArchive ?? secureStoppedTempArchive)(
      cursor.name, launchId!,
    );
    advanceTaskDeletionMember(taskId, cursor.name, 'archive_secured', undefined, archivePath);
    phase = 'archive_secured';
  }

  if (phase === 'archive_secured') {
    await (roomClose.removeIdentity ?? removeExactMemberIdentity)(seat);
    advanceTaskDeletionMember(taskId, cursor.name, 'identity_absent');
  }
}

interface CleanupOutcome {
  kind: 'cleaned';
  snapshotHash?: string;
  previousState: TaskRecord['state'];
  title: string;
}

/**
 * Converge an accepted deletion to physical absence in two lock-ordered
 * stages. Cleanup stage (task-operation lock): per surviving room record,
 * register late seats → close saga (retires members) → durable evidence
 * checkpoint → tolerant remote delete → local record delete; then
 * cursor-based retirement for members with no room record and tolerant remote
 * close+delete of a recorded room whose local record is gone. Finalization
 * stage (launch-snapshot lock → task-operation lock, matching the global
 * provisioning order): re-verify quiescence, delete the owned launch snapshot
 * while excluding only this deleting task from the reference scan, and unlink
 * the task record LAST — every crash seam leaves the hidden intent
 * recoverable. Failures are recorded on the intent; the task stays hidden and
 * recoverable, never falsely settled.
 */
export async function settleTaskDeletion(input: {
  taskId: string;
  /** Lazy: resolved only when room work exists, so no-room tasks settle without Cowork config. */
  cowork: () => DeletionCowork;
  deps?: TaskDeletionSettleDeps;
}): Promise<TaskDeletionSettleResult> {
  const { taskId } = input;
  const deps = input.deps ?? {};
  const recoveryHint = `Re-run 'ours-fleet task delete ${taskId}'.`;

  const cleanup = await withFileLock(taskOperationLockPath(taskId), async () => {
    let task: TaskRecord;
    try { task = getDeletingTask(taskId); }
    catch (error) {
      if (error instanceof TaskStateError && /task not found/.test(error.message))
        return { kind: 'already_absent' } as const;
      throw error;
    }
    if (task.deletion?.status !== 'pending')
      throw new TaskStateError(`task ${taskId} has no pending deletion`);
    try {
      // Audit evidence precedes every side effect; a receipt write failure
      // aborts settlement (fail closed).
      ensureTaskDeletionReceipt(taskId);
      const records = listRoomRecords().filter(room => room.task_id === taskId);
      const recordIds = new Set(records.map(room => room.room_id));
      const recordedRoomId = task.deletion.room_id ?? task.room_id;
      const needsCowork = records.length > 0 || recordedRoomId !== undefined;
      const cowork = needsCowork ? tolerantCowork(input.cowork()) : undefined;

      for (const record of records) {
        upsertTaskDeletionMembersFromSeats(taskId, record.member_seats);
        await closeManagedRoom({ roomId: record.room_id, cowork: cowork!, deps: deps.roomClose });
        const closed = getRoomRecord(record.room_id);
        const seats = closed?.member_seats ?? record.member_seats;
        const proofs = [];
        for (const seat of seats) {
          if (!seat.identity_cid && !seat.retirement?.absence_verified && !['never-launched', 'absent-verified'].includes(seat.retirement?.launch_id ?? ''))
            {
              const prior = task.deletion.archived_absences?.find(proof => proof.name === seat.role_name);
              if (task.deletion.workspace_cleanup_started_at && prior && !existsSync(prior.archive_path)) {
                await verifyArchivedMemberStillAbsent(prior); proofs.push(prior);
              } else proofs.push(await proveArchivedAbsence(seat));
            }
        }
        // No await between the last live-state fence and durable checkpoint.
        for (const proof of proofs) {
          const latest = getRoomRecord(record.room_id)?.member_seats.find(seat => seat.role_name === proof.name);
          if (existsSync(agentDir(proof.name, true)) || latest?.identity_cid
              || latest?.launch?.launch_id !== proof.launch_id || latest.launch.action_id !== proof.action_id)
            throw new Error('Archived absence seat changed before checkpoint');
        }
        importTaskDeletionRetirementEvidence(taskId, seats, proofs);
        await cowork!.deleteRoom(record.room_id);
        for (const proof of proofs)
          await (task.deletion.workspace_cleanup_started_at && !existsSync(proof.archive_path) ? verifyArchivedMemberStillAbsent : verifyArchivedAbsence)(proof);
        beginTaskArchiveCleanup(taskId);
        await eraseMemberArtifacts('room', record.room_id, seats, [record.room_id]);
        for (const proof of proofs)
          if (existsSync(agentDir(proof.name, true))) throw new Error('Archived member replacement before room unlink');
        deleteRoomRecord(record.room_id);
      }

      const deletion = getDeletingTask(taskId).deletion!;
      for (const proof of deletion.archived_absences ?? [])
        await (deletion.workspace_cleanup_started_at && !existsSync(proof.archive_path) ? verifyArchivedMemberStillAbsent : verifyArchivedAbsence)(proof);

      // Members whose room record is gone (crash after record deletion, or
      // legacy state): resume from the durable cursors.
      for (const cursor of getDeletingTask(taskId).deletion!.members) {
        await retireCursorMember(taskId, cursor, deps);
      }
      // A recorded room without a local record may still be live remotely.
      if (recordedRoomId && !recordIds.has(recordedRoomId) && !getRoomRecord(recordedRoomId)) {
        await cowork!.closeRoom(recordedRoomId);
        await cowork!.deleteRoom(recordedRoomId);
      }

      return {
        kind: 'cleaned',
        snapshotHash: task.execution_plan?.snapshot.launch_snapshot_hash,
        previousState: task.state,
        title: task.title,
      } satisfies CleanupOutcome;
    } catch (error) {
      setTaskDeletionError(taskId, errorText(error), recoveryHint);
      throw error;
    }
  }, {}, TASK_OPERATION_LOCK_STALE_MS);
  if (cleanup.kind === 'already_absent') {
    // Heal a crash between unlink and receipt completion.
    completeTaskDeletionReceipt(taskId);
    return { task_id: taskId, deleted: false };
  }

  const finalize = (): Promise<void> => withFileLock(taskOperationLockPath(taskId), async () => {
    try {
      const task = getDeletingTask(taskId);
      if (task.deletion?.status !== 'pending')
        throw new TaskStateError(`task ${taskId} has no pending deletion`);
      if (listRoomRecords().some(room => room.task_id === taskId))
        throw new TaskStateError(`task ${taskId} room records reappeared during deletion finalization`);
      if (task.deletion.members.some(member => member.phase !== 'identity_absent'))
        throw new TaskStateError(`task ${taskId} has unretired members at deletion finalization`);
      for (const proof of task.deletion.archived_absences ?? [])
        await (task.deletion.workspace_cleanup_started_at && !existsSync(proof.archive_path) ? verifyArchivedMemberStillAbsent : verifyArchivedAbsence)(proof);
      for (const proof of task.deletion.archived_absences ?? [])
        if (existsSync(agentDir(proof.name, true))) throw new Error('Archived member replacement before task unlink');
      for (const name of task.deletion.absent_members ?? []) {
        if (existsSync(agentDir(name, true))) throw new Error('Absent member acquired replacement state');
        await assertMemberIdentityAbsent({ role_name: name, slot: name, cowork_role: 'member', seat_state: 'removed' });
      }
      if (cleanup.snapshotHash)
        releaseLaunchSnapshotForDeletingTask(cleanup.snapshotHash, taskId);
      assertTaskRegistrationsAbsent(taskId);
      await eraseMemberArtifacts('task', taskId, task.deletion.members.map(cursorSeat),
        task.deletion.room_id ? [task.deletion.room_id] : []);
      if (task.workspace) {
        assertWorkspaceDeletable(task.workspace, 'task', taskId);
        beginTaskArchiveCleanup(taskId);
        // Finish an interrupted working-files removal first: archive collection
        // refuses to republish a folder over its pending tombstone.
        if (task.workspace_removal) deleteWorkspace(task.workspace, 'task', taskId);
        collectWorkspaceArchives(task.workspace);
        deleteWorkspace(task.workspace, 'task', taskId);
      }
      // Stored Progress files (and those of an earlier To review package) go with the task; the pending deletion already refuses new attachments.
      deleteTaskFileStore(taskId);
      // Statuses associated with the mission go with it; the authors' other statuses stay.
      deleteTaskStatuses(taskId);
      unlinkDeletedTask(taskId);
    } catch (error) {
      setTaskDeletionError(taskId, errorText(error), recoveryHint);
      throw error;
    }
    // After unlink the task can no longer carry errors; receipt completion is
    // idempotent and the already-absent retry path heals a crash here.
    completeTaskDeletionReceipt(taskId);
  }, {}, TASK_OPERATION_LOCK_STALE_MS);

  if (cleanup.snapshotHash) {
    // Global lock order: launch-snapshot lock → task-operation lock.
    const releaseSnapshotLock = acquireLaunchSnapshotLock();
    try { await finalize(); } finally { releaseSnapshotLock(); }
  } else {
    await finalize();
  }
  return {
    task_id: taskId, deleted: true,
    previous_state: cleanup.previousState, title: cleanup.title,
  };
}
