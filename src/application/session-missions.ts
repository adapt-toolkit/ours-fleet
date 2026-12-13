import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import { stateRoot } from '../paths.js';
import { canonicalAddress, samePrincipal } from '../ours-address.js';
import type { CoworkAdapter } from '../rooms-tasks/cowork-adapter.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { FleetError } from './errors.js';
import type { RoleRecord } from './types.js';

/**
 * A session's mission is a link of its own, independent of where the session started (terminal or Ours) and of how
 * long it lives. Attaching seats the session's existing identity in the mission room; nothing is recreated or
 * restarted, and the session never becomes a mission-provisioned member (`taskOwner` / `member_roles` stay untouched,
 * so mission close and retirement never retire or delete an attached session).
 *
 * A session is reported as in a mission only once its seat is confirmed (`attached`). `joining` and `leaving` are
 * in-progress states; a failed room operation leaves the session where it was.
 */
/** `unwinding`: a failed attach whose own seat could not be taken back yet; never listed as in the mission. */
export type AssociationState = 'joining' | 'attached' | 'leaving' | 'unwinding';
export interface SessionAssociation {
  version: 1;
  roleId: string;
  cid: string;
  taskId: string;
  roomId: string;
  state: AssociationState;
  requestId: string;
  updatedAt: string;
  /** The identity already held an active seat before this attach: a failed attach never removes it. */
  seatPreexisting?: boolean;
  error?: { code: string; message: string };
}
export interface AssociationReceipt {
  requestId: string;
  operation: 'attach' | 'detach';
  roleId: string;
  taskId: string;
  state: 'running' | 'succeeded' | 'failed';
  error?: { code: string; message: string };
  /** Present when a compensating seat removal ran after a failed attach. */
  compensation?: 'removed' | 'failed';
  hash: string;
  updatedAt: string;
}
/** What the App lists: in a mission only when attached; the in-progress state separately. */
export interface MissionAssociationView { taskId: string; state: AssociationState }

/** Resolved by the server from the live roles listing: managed roles and native sessions alike. */
export interface SessionLookup {
  roleId: string;
  name: string;
  cid?: string;
  /** Set for members a mission created itself (taskOwner/layout); those are never attached or detached. */
  missionOwner?: string;
}
/** One lookup for every caller (App routes, CLI, Assistant): the roles listing, native sessions included. */
export function sessionLookupFrom(rows: () => Promise<Array<{ role: RoleRecord; status: { identityCid?: string } }>>) {
  return async (roleId: string): Promise<SessionLookup | undefined> => {
    const row = (await rows()).find(item => item.role.id === roleId);
    if (!row) return undefined;
    return {
      roleId, name: row.role.config?.name ?? roleId,
      cid: row.status.identityCid ?? row.role.nativeParticipation?.cid,
      ...(row.role.missionOwned && row.role.taskId ? { missionOwner: row.role.taskId } : {}),
    };
  };
}
export interface SessionMissionDeps {
  cowork: () => CoworkAdapter;
  lookup: (roleId: string) => Promise<SessionLookup | undefined>;
  task: (taskId: string) => TaskRecord;
  /** The room a session joins: the task's room, or its layout's mission room. */
  room: (task: TaskRecord) => { roomId: string; identityCid?: string } | undefined;
  now?: () => Date;
}

const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;
const ACTIVE_STATES = new Set(['active', 'review']);
/** Seats for attached sessions use one room role, so they never collide with a template member's role. */
export const SESSION_ROOM_ROLE = 'session';

const root = () => join(stateRoot(), 'session-associations');
const keyOf = (roleId: string) => createHash('sha256').update(`role:${roleId}`).digest('hex');
const associationPath = (roleId: string) => join(root(), 'links', `${keyOf(roleId)}.json`);
const receiptPath = (requestId: string) => join(root(), 'receipts', `${requestId}.json`);
const historyPath = (roleId: string) => join(root(), 'history', `${keyOf(roleId)}.json`);

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
const write = (path: string, value: unknown) => {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  replaceFileAtomically(path, JSON.stringify(value, null, 2) + '\n', 0o600);
};
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function readAssociation(roleId: string): SessionAssociation | undefined {
  if (!ROLE_ID.test(roleId)) return undefined;
  const value = readJson<SessionAssociation>(associationPath(roleId));
  return value?.version === 1 && value.roleId === roleId ? value : undefined;
}
/** The last mission a session was attached to, kept for its history row after it leaves or ends. */
export function lastMission(roleId: string): string | undefined {
  if (!ROLE_ID.test(roleId)) return undefined;
  return readJson<{ taskId?: string }>(historyPath(roleId))?.taskId;
}
export function listAssociations(): SessionAssociation[] {
  let files: string[] = [];
  try { files = readdirSync(join(root(), 'links')).filter(file => file.endsWith('.json')); }
  catch { return []; }
  return files.flatMap(file => {
    const value = readJson<SessionAssociation>(join(root(), 'links', file));
    return value?.version === 1 ? [value] : [];
  });
}

/**
 * The listing view: `taskId` only for a confirmed seat in a mission that is still Active or In review. A mission that
 * ended returns the session to Sessions (its link stays as history).
 */
export function missionView(roleId: string, taskState: (taskId: string) => string | undefined):
  { taskId?: string; missionAssociation?: MissionAssociationView; lastMissionId?: string } {
  const link = readAssociation(roleId);
  const last = lastMission(roleId);
  if (!link) return last ? { lastMissionId: last } : {};
  const state = taskState(link.taskId);
  if (!state || !ACTIVE_STATES.has(state) || link.state === 'unwinding') return { lastMissionId: last ?? link.taskId };
  return {
    ...(link.state === 'attached' || link.state === 'leaving' ? { taskId: link.taskId } : {}),
    missionAssociation: { taskId: link.taskId, state: link.state },
    lastMissionId: link.taskId,
  };
}

/** Seat removal is required for detach and for rolling back a failed attach. */
async function removeSeat(cowork: CoworkAdapter, roomId: string, cid: string) {
  if (!cowork.removeParticipant) throw new FleetError('capability_unavailable', 'This Cowork connection cannot remove a room seat.');
  return cowork.removeParticipant(roomId, cid);
}

export class SessionMissionService {
  constructor(private readonly deps: SessionMissionDeps) {}

  private now() { return (this.deps.now ?? (() => new Date()))().toISOString(); }

  receipt(requestId: string): Omit<AssociationReceipt, 'hash'> {
    if (!REQUEST_ID.test(requestId)) throw new FleetError('invalid_request', 'invalid request ID');
    const receipt = readJson<AssociationReceipt>(receiptPath(requestId));
    if (!receipt) throw new FleetError('resource_not_found', 'No such attach or detach request');
    const { hash: _hash, ...view } = receipt;
    return view;
  }

  private async once(requestId: string, operation: AssociationReceipt['operation'], roleId: string, taskId: string,
    work: (record: (update: Partial<AssociationReceipt>) => void) => Promise<void>) {
    if (!REQUEST_ID.test(requestId)) throw new FleetError('invalid_request', 'a requestId of 8-80 letters, digits, - or _ is required');
    if (!ROLE_ID.test(roleId)) throw new FleetError('invalid_request', 'invalid session ID');
    const hash = createHash('sha256').update(JSON.stringify([operation, roleId, taskId])).digest('hex');
    const path = receiptPath(requestId);
    mkdirSync(join(root(), 'receipts'), { recursive: true, mode: 0o700 });
    return withFileLock(path + '.lock', async () => {
      const prior = readJson<AssociationReceipt>(path);
      if (prior) {
        if (prior.hash !== hash) throw new FleetError('idempotency_conflict', 'This request ID was used for a different operation');
        const { hash: _h, ...view } = prior;
        return view;
      }
      let receipt: AssociationReceipt = { requestId, operation, roleId, taskId, state: 'running', hash, updatedAt: this.now() };
      write(path, receipt);
      const record = (update: Partial<AssociationReceipt>) => {
        receipt = { ...receipt, ...update, updatedAt: this.now() };
        write(path, receipt);
      };
      try {
        await work(record);
        if (receipt.state === 'running') record({ state: 'succeeded' });
      } catch (error) {
        const code = error instanceof FleetError ? error.code : 'backend_failure';
        record({ state: 'failed', error: { code, message: message(error) } });
      }
      const { hash: _h, ...view } = receipt;
      return view;
    });
  }

  /** Same primitive for every session origin; the session keeps its identity, history and process. */
  async attach(input: { requestId: string; roleId: string; taskId: string }) {
    return this.once(input.requestId, 'attach', input.roleId, input.taskId, async record => {
      const task = this.deps.task(input.taskId);
      if (!ACTIVE_STATES.has(task.state))
        throw new FleetError('conflict', `${task.key ?? task.title} is no longer active. Choose another mission.`);
      const room = this.deps.room(task);
      if (!room) throw new FleetError('prerequisite_unavailable', `${task.key ?? task.title} has no room to join yet.`);
      const session = await this.deps.lookup(input.roleId);
      if (!session) throw new FleetError('role_not_found', 'This session is no longer available.');
      if (session.missionOwner)
        throw new FleetError('conflict', `${session.name} was created by its mission and already belongs to it.`);
      if (!session.cid) throw new FleetError('prerequisite_unavailable', `${session.name} has no Ours identity yet, so it can't join a room.`);
      // Same-Principal admission is the live, restart-free path; another account's identity would need an invite it
      // accepts itself, which this session cannot do on its behalf.
      if (room.identityCid && !samePrincipal(session.cid, room.identityCid))
        throw new FleetError('capability_unavailable', `${session.name}'s identity belongs to another account and can't join this room directly.`);
      const cid = canonicalAddress(session.cid);
      await withFileLock(associationPath(input.roleId) + '.lock', async () => {
        const current = readAssociation(input.roleId);
        if (current && current.taskId !== input.taskId) {
          const other = (() => { try { return this.deps.task(current.taskId); } catch { return undefined; } })();
          if (other && ACTIVE_STATES.has(other.state))
            throw new FleetError('conflict', `${session.name} is already in ${other.key ?? other.title}.`, { details: { taskId: other.task_id } });
        }
        if (current?.taskId === input.taskId && current.state === 'attached') return;
        if (current && current.state !== 'attached' && current.requestId !== input.requestId
          && readJson<AssociationReceipt>(receiptPath(current.requestId))?.state === 'running')
          throw new FleetError('conflict', `${session.name} is already ${current.state === 'leaving' ? 'leaving' : 'joining'} a mission room.`);
        if (current?.state === 'unwinding')
          throw new FleetError('conflict', `${session.name}'s last attach is still being undone. Try again shortly.`);
        write(associationPath(input.roleId), {
          version: 1, roleId: input.roleId, cid, taskId: input.taskId, roomId: room.roomId,
          state: 'joining', requestId: input.requestId, updatedAt: this.now(),
        } satisfies SessionAssociation);
      });
      if (readAssociation(input.roleId)?.state === 'attached') return;
      const cowork = this.deps.cowork();
      const active = (seats: Awaited<ReturnType<CoworkAdapter['getSeats']>>) =>
        seats.some(seat => canonicalAddress(seat.identity_cid) === cid && seat.seat_state === 'active');
      let preexisting: boolean;
      try { preexisting = active(await cowork.getSeats(room.roomId)); }
      catch (error) { rmSync(associationPath(input.roleId), { force: true }); throw error; }
      if (preexisting) write(associationPath(input.roleId), { ...readAssociation(input.roleId)!, seatPreexisting: true });
      let admitted = false;
      try {
        if (!preexisting) {
          await cowork.admitLocal(room.roomId, { identity: cid, role: SESSION_ROOM_ROLE });
          admitted = true;
        }
        if (!active(await cowork.getSeats(room.roomId)))
          throw new FleetError('backend_failure', 'The room did not confirm the new seat.');
      } catch (error) {
        // Roll back so the session stays in Sessions. Only a seat this attach created is taken back out; when that
        // removal fails, the link is kept as `unwinding` (never listed as attached) so the orphan seat is retried.
        if (admitted) {
          try {
            await removeSeat(cowork, room.roomId, cid);
            record({ compensation: 'removed' });
            rmSync(associationPath(input.roleId), { force: true });
          } catch (cleanup) {
            record({ compensation: 'failed' });
            write(associationPath(input.roleId), { ...readAssociation(input.roleId)!, state: 'unwinding', updatedAt: this.now(),
              error: { code: 'backend_failure', message: `The seat could not be removed yet: ${message(cleanup)}` } });
          }
        } else rmSync(associationPath(input.roleId), { force: true });
        throw error;
      }
      write(associationPath(input.roleId), { ...readAssociation(input.roleId)!, state: 'attached', updatedAt: this.now() });
      write(historyPath(input.roleId), { taskId: input.taskId, at: this.now() });
    });
  }

  /** Leaves the room from now on; the room keeps what the session already posted. */
  async detach(input: { requestId: string; roleId: string; taskId: string }) {
    return this.once(input.requestId, 'detach', input.roleId, input.taskId, async () => {
      const current = readAssociation(input.roleId);
      if (!current || current.taskId !== input.taskId) {
        const session = await this.deps.lookup(input.roleId);
        if (session?.missionOwner === input.taskId)
          throw new FleetError('conflict', `${session.name} was created by its mission and can't be detached from it.`);
        throw new FleetError('conflict', 'This session is not attached to that mission.');
      }
      write(associationPath(input.roleId), { ...current, state: 'leaving', requestId: input.requestId, updatedAt: this.now() });
      const cowork = this.deps.cowork();
      try {
        await removeSeat(cowork, current.roomId, current.cid);
        const seats = await cowork.getSeats(current.roomId);
        if (seats.some(seat => canonicalAddress(seat.identity_cid) === current.cid && seat.seat_state === 'active'))
          throw new FleetError('backend_failure', 'The room still lists this session.');
      } catch (error) {
        write(associationPath(input.roleId), { ...current, state: 'attached', updatedAt: this.now() });
        throw error;
      }
      rmSync(associationPath(input.roleId), { force: true });
    });
  }

  /**
   * After a restart, an operation that was interrupted is settled from the room's own answer: a confirmed seat is
   * attached, anything else is not. A session is never shown in a mission without a confirmed seat.
   */
  async reconcile(): Promise<void> {
    for (const link of listAssociations().filter(item => item.state !== 'attached')) {
      await withFileLock(associationPath(link.roleId) + '.lock', async () => {
        const current = readAssociation(link.roleId);
        if (!current || current.state === 'attached') return;
        const receipt = readJson<AssociationReceipt>(receiptPath(current.requestId));
        if (receipt?.state === 'running' && Date.parse(receipt.updatedAt) > Date.now() - 60_000) return;
        if (current.state === 'unwinding') {
          try { await removeSeat(this.deps.cowork(), current.roomId, current.cid); }
          catch { return; } // still unsettled: keep the record so the orphan seat stays visible to the next pass
          rmSync(associationPath(current.roleId), { force: true });
          return;
        }
        let seated: boolean | undefined;
        try {
          seated = (await this.deps.cowork().getSeats(current.roomId))
            .some(seat => canonicalAddress(seat.identity_cid) === current.cid && seat.seat_state === 'active');
        } catch { return; } // the room's answer is unknown: keep the in-progress state rather than guess
        if (current.state === 'joining' && seated) {
          write(associationPath(current.roleId), { ...current, state: 'attached', updatedAt: this.now() });
          write(historyPath(current.roleId), { taskId: current.taskId, at: this.now() });
        } else if (current.state === 'leaving' && seated) {
          write(associationPath(current.roleId), { ...current, state: 'attached', updatedAt: this.now() });
        } else {
          rmSync(associationPath(current.roleId), { force: true });
        }
        if (receipt?.state === 'running')
          write(receiptPath(current.requestId), {
            ...receipt, updatedAt: this.now(),
            state: (current.state === 'joining') === Boolean(seated) ? 'succeeded' : 'failed',
            ...((current.state === 'joining') === Boolean(seated) ? {} : { error: { code: 'backend_failure', message: 'Fleet restarted during this request; the room was checked again.' } }),
          });
      });
    }
  }
}

/** Exposed for tests: whether a link file exists at all, whatever its state. */
export const hasAssociationFile = (roleId: string) => existsSync(associationPath(roleId));
