import { ownAgentName } from './agent-display-name.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import { stateRoot } from '../paths.js';
import { canonicalAddress, samePrincipal } from '../ours-address.js';
import type { CoworkAdapter } from '../rooms-tasks/cowork-adapter.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { memberReceiptPath, reserveMemberRequest } from '../rooms-tasks/member-requests.js';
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
  // Optional on links from before task/room fencing. Never bind a durable
  // link to a worker PID or a process generation: normal restarts keep it.
  roomCid?: string;
  taskCreated?: string;
  state: AssociationState;
  requestId: string;
  updatedAt: string;
  /** The identity already held an active seat before this attach: a failed attach never removes it. */
  seatPreexisting?: boolean;
  /** A native session's own id, so its inactive history row can show the mission too. */
  native?: { harness: 'claude' | 'codex'; nativeId: string };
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
  /** Volatile evidence used only while one command is in flight. */
  generation?: string;
  conversation?: string;
  native?: { harness: 'claude' | 'codex'; nativeId: string };
}
type SessionRow = {
  role: RoleRecord;
  status: { identityCid?: string; session?: { generation?: string; sessionId?: string } };
};
export function sessionTarget({role, status}: SessionRow): SessionLookup {
  const native = role.nativeParticipation;
  return {
    roleId: role.id, name: role.config?.name ?? role.id,
    generation: native?.generation ?? status.session?.generation,
    conversation: status.session?.sessionId,
    cid: status.identityCid ?? native?.cid,
    ...(role.missionOwned && role.taskId ? { missionOwner: role.taskId } : {}),
    ...(native?.nativeId ? { native: { harness: native.harness, nativeId: native.nativeId } } : {}),
  };
}

/** One lookup for every caller (App routes, CLI, Assistant): the roles listing, native sessions included. */
export function sessionLookupFrom(rows: () => Promise<SessionRow[]>) {
  return async (roleId: string): Promise<SessionLookup | undefined> => {
    const row = (await rows()).find(item => item.role.id === roleId);
    return row && sessionTarget(row);
  };
}

// A restarted worker keeps its link. A different identity or native thread
// reusing the display name must not inherit it.
function sameSession(link: SessionAssociation, session: SessionLookup) {
  return link.roleId === session.roleId && !session.missionOwner
    && (!session.cid || canonicalAddress(session.cid) === link.cid)
    && link.native?.harness === session.native?.harness
    && link.native?.nativeId === session.native?.nativeId;
}
export interface SessionMissionDeps {
  guard?: () => void;
  recordedRoomCid?: (roomId: string) => string | undefined;
  cowork: () => CoworkAdapter;
  lookup: (roleId: string) => Promise<SessionLookup | undefined>;
  task: (taskId: string) => TaskRecord;
  /** The room a session joins: the task's room, or its layout's mission room. */
  room: (task: TaskRecord) => { roomId: string; identityCid?: string } | undefined;
  now?: () => Date;
}

const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;
export const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;
const ACTIVE_STATES = new Set(['active', 'review']);
/** Seats for attached sessions use one room role, so they never collide with a template member's role. */
export const SESSION_ROOM_ROLE = 'session';

const root = () => join(stateRoot(), 'session-associations');
const keyOf = (roleId: string) => createHash('sha256').update(`role:${roleId}`).digest('hex');
const associationPath = (roleId: string) => join(root(), 'links', `${keyOf(roleId)}.json`);
const receiptPath = (requestId: string) => memberReceiptPath('association', '', requestId);
const historyPath = (roleId: string) => join(root(), 'history', `${keyOf(roleId)}.json`);
const nativeKey = (harness: string, nativeId: string) => createHash('sha256').update(`native:${harness}:${nativeId}`).digest('hex');
const nativeHistoryPath = (harness: string, nativeId: string) => join(root(), 'history', `${nativeKey(harness, nativeId)}.json`);
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;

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

export type AssociationReceiptView = Omit<AssociationReceipt, 'hash'>;
export function associationReceipt(requestId: string): AssociationReceiptView | undefined {
  const receipt = REQUEST_ID.test(requestId) ? readJson<AssociationReceipt>(receiptPath(requestId)) : undefined;
  if (!receipt) return;
  const { hash: _hash, ...view } = receipt;
  return view;
}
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
/** The last mission a native session was in, by its own session id: inactive native history rows carry no role. */
export function lastMissionForNative(harness: 'claude' | 'codex', nativeId: string): string | undefined {
  if (!NATIVE_ID.test(nativeId)) return undefined;
  return readJson<{ taskId?: string }>(nativeHistoryPath(harness, nativeId))?.taskId;
}
/** `skipUnreadable` leaves out a damaged link instead of failing: for views, which one bad file must not hide. */
export function listAssociations(options: { skipUnreadable?: boolean } = {}): SessionAssociation[] {
  let files: string[] = [];
  try { files = readdirSync(join(root(), 'links')).filter(file => file.endsWith('.json')); }
  catch { return []; }
  return files.flatMap(file => {
    let value: SessionAssociation | undefined;
    try { value = readJson<SessionAssociation>(join(root(), 'links', file)); }
    catch (error) { if (options.skipUnreadable) return []; throw error; }
    return value?.version === 1 ? [value] : [];
  });
}

/**
 * The listing view: `taskId` only for a confirmed seat in a mission that is still Active or In review. A mission that
 * ended returns the session to Sessions (its link stays as history).
 */
export function missionView(roleId: string, taskState: (taskId: string) => string | undefined, session?: SessionLookup):
  { taskId?: string; missionAssociation?: MissionAssociationView; lastMissionId?: string } {
  const link = readAssociation(roleId);
  if (link && session && !sameSession(link, session)) return {};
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

/** The room's answer is unknown: the receipt stays `running` and reconcile settles it from the room. */
export class AssociationUnsettledError extends FleetError {
  constructor(text: string) { super('backend_failure', text); }
}

/** Seat removal is required for detach and for rolling back a failed attach. */
async function removeSeat(cowork: CoworkAdapter, roomId: string, cid: string) {
  if (!cowork.removeParticipant) throw new FleetError('capability_unavailable', 'This Cowork connection cannot remove a room seat.');
  return cowork.removeParticipant(roomId, cid);
}

export class SessionMissionService {
  constructor(private readonly deps: SessionMissionDeps) {}

  private now() { return (this.deps.now ?? (() => new Date()))().toISOString(); }

  receipt(requestId: string): AssociationReceiptView {
    if (!REQUEST_ID.test(requestId)) throw new FleetError('invalid_request', 'invalid request ID');
    const receipt = associationReceipt(requestId);
    this.deps.guard?.();
    if (!receipt) throw new FleetError('resource_not_found', 'No such attach or detach request');
    return receipt;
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
        this.deps.guard?.();
        if (prior.hash !== hash) throw new FleetError('idempotency_conflict', 'This request ID was used for a different operation');
        const { hash: _h, ...view } = prior;
        return view;
      }
      let receipt: AssociationReceipt = { requestId, operation, roleId, taskId, state: 'running', hash, updatedAt: this.now() };
      await reserveMemberRequest('association', taskId, requestId, () => write(path, receipt));
      const record = (update: Partial<AssociationReceipt>) => {
        receipt = { ...receipt, ...update, updatedAt: this.now() };
        write(path, receipt);
      };
      try {
        this.deps.guard?.();
        await work(record);
        if (receipt.state === 'running') record({ state: 'succeeded' });
      } catch (error) {
        const code = error instanceof FleetError ? error.code : 'backend_failure';
        // An outcome the room has not confirmed either way stays running until reconcile reads the room again.
        if (error instanceof AssociationUnsettledError) record({ error: { code, message: message(error) } });
        else record({ state: 'failed', error: { code, message: message(error) } });
      }
      const { hash: _h, ...view } = receipt;
      return view;
    });
  }

  private recordHistory(link: SessionAssociation) {
    const entry = { taskId: link.taskId, at: this.now() };
    write(historyPath(link.roleId), entry);
    if (link.native && NATIVE_ID.test(link.native.nativeId)) write(nativeHistoryPath(link.native.harness, link.native.nativeId), entry);
  }

  // Leaving, compensating and reconciling always concern the seat we
  // recorded. A layout can select a different room or disappear altogether.
  private checkRecordedRoom(link: SessionAssociation) {
    if (!link.roomCid) return; // older links have no room identity to compare
    const assertKnown = (cid?: string) => {
      if (cid && canonicalAddress(cid) !== link.roomCid)
        throw new FleetError('conflict', 'The recorded room was replaced.');
    };
    assertKnown(this.deps.recordedRoomCid?.(link.roomId));
    let selected;
    try { selected = this.deps.room(this.deps.task(link.taskId)); }
    catch { return; } // the mission is no longer available
    if (selected?.roomId === link.roomId) assertKnown(selected.identityCid);
  }

  private checkMission(link: SessionAssociation) {
    const task = this.deps.task(link.taskId);
    const room = this.deps.room(task);
    if (task.task_id !== link.taskId || (link.taskCreated && task.created_at !== link.taskCreated)
        || !ACTIVE_STATES.has(task.state) || task.deletion || task.terminal_intent
        || room?.roomId !== link.roomId || (link.roomCid && (!room.identityCid || canonicalAddress(room.identityCid) !== link.roomCid)))
      throw new FleetError('conflict', 'The mission or room changed. Check the current mission before continuing.');
  }

  private async checkTarget(link: SessionAssociation, expected: SessionLookup | undefined, joining = true) {
    const current = await this.deps.lookup(link.roleId);
    this.deps.guard?.();
    if (joining) {
      this.checkMission(link);
      if (!current?.cid || !sameSession(link, current))
        throw new FleetError('conflict', 'The session identity changed. Check the current session before continuing.');
    } else {
      this.checkRecordedRoom(link);
    }
    // A replacement session may explicitly release an obsolete link. Its
    // own identity is never the removal target. Compare the two observations
    // of this request, not the current process with the one that joined.
    if (current?.roleId !== expected?.roleId || current?.missionOwner !== expected?.missionOwner
        || current?.cid !== expected?.cid || current?.native?.harness !== expected?.native?.harness
        || current?.native?.nativeId !== expected?.native?.nativeId
        || current?.generation !== expected?.generation || current?.conversation !== expected?.conversation)
      throw new FleetError('conflict', 'The session changed during this request.');
  }

  private seated(seats: Awaited<ReturnType<CoworkAdapter['getSeats']>>, cid: string) {
    return seats.some(seat => canonicalAddress(seat.identity_cid) === cid && seat.seat_state === 'active');
  }

  /**
   * Settle an in-progress link from the room's own answer. The caller holds the link lock (no operation is running on
   * it). Returns the link afterwards (`attached`, or unchanged when the room's answer is unknown) or undefined when
   * the link was resolved away. Never deletes a record whose seat may still exist.
   */
  private async settleLink(current: SessionAssociation): Promise<SessionAssociation | undefined> {
    if (current.state === 'attached') return current;
    try { this.checkRecordedRoom(current); } catch { return current; }
    const cowork = this.deps.cowork();
    if (current.state === 'unwinding') {
      try { await removeSeat(cowork, current.roomId, current.cid); }
      catch { return current; } // still unsettled: keep the record so the orphan seat is retried
      rmSync(associationPath(current.roleId), { force: true });
      return undefined;
    }
    let seated: boolean;
    try { seated = this.seated(await cowork.getSeats(current.roomId), current.cid); }
    catch { return current; } // the room's answer is unknown: keep the in-progress state rather than guess
    if (seated) {
      const attached: SessionAssociation = { ...current, state: 'attached', updatedAt: this.now() };
      delete attached.error;
      write(associationPath(current.roleId), attached);
      if (current.state === 'joining') this.recordHistory(attached);
      return attached;
    }
    rmSync(associationPath(current.roleId), { force: true });
    return undefined;
  }

  /** Same primitive for every session origin; the session keeps its identity, history and process. */
  async attach(input: { requestId: string; roleId: string; taskId: string }) {
    return this.once(input.requestId, 'attach', input.roleId, input.taskId, async record => {
      const task = this.deps.task(input.taskId);
      if (!ACTIVE_STATES.has(task.state))
        throw new FleetError('conflict', `${task.key ?? task.title} is no longer active. Choose another mission.`);
      const taskCreated = task.created_at;
      const room = structuredClone(this.deps.room(task));
      if (!room) throw new FleetError('prerequisite_unavailable', `${task.key ?? task.title} has no room to join yet.`);
      const session = structuredClone(await this.deps.lookup(input.roleId));
      this.deps.guard?.();
      if (!session) throw new FleetError('role_not_found', 'This session is no longer available.');
      if (session.missionOwner)
        throw new FleetError('conflict', `${session.name} was created by its mission and already belongs to it.`);
      if (!session.cid) throw new FleetError('prerequisite_unavailable', `${session.name} has no Ours identity yet, so it can't join a room.`);
      // Same-Principal admission is the live, restart-free path; another account's identity would need an invite it
      // accepts itself, which this session cannot do on its behalf.
      if (room.identityCid && !samePrincipal(session.cid, room.identityCid))
        throw new FleetError('capability_unavailable', `${session.name}'s identity belongs to another account and can't join this room directly.`);
      const cid = canonicalAddress(session.cid);
      // The link lock is held for the whole room exchange: attach, detach and reconcile never interleave on a session.
      await withFileLock(associationPath(input.roleId) + '.lock', async () => {
        let current = readAssociation(input.roleId);
        if (current && current.state !== 'attached') {
          current = await this.settleLink(current);
          if (current && current.state !== 'attached')
            throw new FleetError('conflict', `${session.name}'s last change is still settling with the room. Try again shortly.`);
        }
        if (current) {
          const previousId = current.taskId;
          const linked = previousId === input.taskId ? task
            : (() => { try { return this.deps.task(previousId); } catch { return undefined; } })();
          if (linked && (previousId === input.taskId || ACTIVE_STATES.has(linked.state))) {
            // A replacement deliberately has no mission badge or Detach action.
            // Explain which old link to remove without presenting it as its own.
            if (!sameSession(current, session))
              throw new FleetError('conflict',
                `A previous session named ${session.name} still has a mission link. Ask ${ownAgentName()} to detach ${input.roleId} from ${linked.key ?? previousId}.`,
                { details: { taskId: previousId } });
            if (previousId !== input.taskId)
              throw new FleetError('conflict', `${session.name} is already in ${linked.key ?? linked.title}.`, { details: { taskId: linked.task_id } });
            await this.checkTarget(current, session);
            return;
          }
        }
        const link: SessionAssociation = {
          version: 1, roleId: input.roleId, cid, taskId: input.taskId, roomId: room.roomId,
          taskCreated, ...(room.identityCid ? { roomCid: canonicalAddress(room.identityCid) } : {}),
          state: 'joining', requestId: input.requestId, updatedAt: this.now(),
          ...(session.native ? { native: session.native } : {}),
        };
        this.deps.guard?.();
        this.checkMission(link);
        const cowork = this.deps.cowork();
        write(associationPath(input.roleId), link);
        let preexisting: boolean;
        try {
          preexisting = this.seated(await cowork.getSeats(room.roomId), cid);
          await this.checkTarget(link, session);
        }
        catch (error) { rmSync(associationPath(input.roleId), { force: true }); throw error; } // nothing changed yet
        if (preexisting) {
          // Already seated: nothing to admit, and a failure never removes a seat this attach did not create.
          const attached: SessionAssociation = { ...link, state: 'attached', seatPreexisting: true, updatedAt: this.now() };
          write(associationPath(input.roleId), attached);
          this.recordHistory(attached);
          return;
        }
        try {
          // An admission that throws may still have reached the room, so from here a failure always compensates.
          await cowork.admitLocal(room.roomId, { identity: cid, role: SESSION_ROOM_ROLE });
          if (!this.seated(await cowork.getSeats(room.roomId), cid))
            throw new FleetError('backend_failure', 'The room did not confirm the new seat.');
        } catch (error) {
          // Roll back so the session stays in Sessions. When the removal itself fails, the link is kept as
          // `unwinding` (never listed as attached) so the possible orphan seat is retried; the record is never
          // deleted before the room has answered.
          try {
            this.checkRecordedRoom(link);
            await removeSeat(cowork, room.roomId, cid);
            record({ compensation: 'removed' });
            rmSync(associationPath(input.roleId), { force: true });
          } catch (cleanup) {
            record({ compensation: 'failed' });
            write(associationPath(input.roleId), { ...link, state: 'unwinding', updatedAt: this.now(),
              error: { code: 'backend_failure', message: `The seat could not be removed yet: ${message(cleanup)}` } });
          }
          throw error;
        }
        const attached: SessionAssociation = { ...link, state: 'attached', updatedAt: this.now() };
        write(associationPath(input.roleId), attached);
        this.recordHistory(attached);
      });
    });
  }

  /** Leaves the room from now on; the room keeps what the session already posted. */
  async detach(input: { requestId: string; roleId: string; taskId: string }) {
    return this.once(input.requestId, 'detach', input.roleId, input.taskId, async record => {
      const session = structuredClone(await this.deps.lookup(input.roleId));
      this.deps.guard?.();
      await withFileLock(associationPath(input.roleId) + '.lock', async () => {
        let current = readAssociation(input.roleId);
        if (current && current.taskId === input.taskId && (current.state === 'joining' || current.state === 'unwinding')) {
          current = await this.settleLink(current);
          if (current && current.state !== 'attached')
            throw new FleetError('conflict', 'This session is still joining or leaving the room. Try again shortly.');
        }
        if (!current || current.taskId !== input.taskId) {
          if (session?.missionOwner === input.taskId)
            throw new FleetError('conflict', `${session.name} was created by its mission and can't be detached from it.`);
          throw new FleetError('conflict', 'This session is not attached to that mission.');
        }
        await this.checkTarget(current, session, false);
        const leaving: SessionAssociation = { ...current, state: 'leaving', requestId: input.requestId, updatedAt: this.now() };
        delete leaving.error;
        write(associationPath(input.roleId), leaving);
        const cowork = this.deps.cowork();
        let removalError: unknown;
        try { await removeSeat(cowork, current.roomId, current.cid); }
        catch (error) { removalError = error; } // it may or may not have reached the room: the room decides below
        let seated: boolean;
        try { seated = this.seated(await cowork.getSeats(current.roomId), current.cid); }
        catch (error) {
          // The room's answer is unknown: keep `leaving` for reconcile, never claim attached or detached.
          write(associationPath(input.roleId), { ...leaving, updatedAt: this.now(),
            error: { code: 'backend_failure', message: `The room's answer is unknown: ${message(error)}` } });
          throw new AssociationUnsettledError('The room did not answer; Fleet will check this session again.');
        }
        if (seated) {
          write(associationPath(input.roleId), { ...current, state: 'attached', updatedAt: this.now() });
          throw removalError ?? new FleetError('backend_failure', 'The room still lists this session.');
        }
        rmSync(associationPath(input.roleId), { force: true });
        if (removalError) record({ error: { code: 'backend_failure', message: `Removal answered with an error, but the room no longer lists this session: ${message(removalError)}` } });
      });
    });
  }

  /**
   * Settle what an interrupted process left: every in-progress link (from the room's own answer) and every receipt
   * still marked running. Each is taken under its request's own lock first, so a request still in flight in a live
   * process is waited for, never settled underneath it. A session is never shown in a mission without a confirmed seat.
   */
  async reconcile(): Promise<void> {
    for (const link of listAssociations().filter(item => item.state !== 'attached')) {
      await withFileLock(receiptPath(link.requestId) + '.lock', () =>
        withFileLock(associationPath(link.roleId) + '.lock', async () => {
          const current = readAssociation(link.roleId);
          if (!current || current.state === 'attached' || current.requestId !== link.requestId) return;
          const after = await this.settleLink(current);
          if (after && after.state !== 'attached') return; // still unsettled; the next pass retries
          this.settleReceipt(current.requestId, after?.state === 'attached' ? 'attached' : 'gone');
        }));
    }
    let receipts: string[] = [];
    try { receipts = readdirSync(join(root(), 'receipts')).filter(file => file.endsWith('.json')); }
    catch { return; }
    for (const file of receipts) {
      const requestId = file.slice(0, -'.json'.length);
      if (!REQUEST_ID.test(requestId)) continue;
      const peek = readJson<AssociationReceipt>(receiptPath(requestId));
      if (peek?.state !== 'running') continue;
      await withFileLock(receiptPath(requestId) + '.lock', () =>
        withFileLock(associationPath(peek.roleId) + '.lock', async () => {
          const link = readAssociation(peek.roleId);
          if (link?.requestId === requestId && link.state !== 'attached') return; // a link pass settles it
          this.settleReceipt(requestId, link?.requestId === requestId && link.taskId === peek.taskId ? 'attached' : 'gone');
        }));
    }
  }

  /** A running receipt from an interrupted request, settled by what the session's link shows now. */
  private settleReceipt(requestId: string, outcome: 'attached' | 'gone') {
    const receipt = readJson<AssociationReceipt>(receiptPath(requestId));
    if (receipt?.state !== 'running') return;
    const succeeded = receipt.operation === 'attach' ? outcome === 'attached' : outcome === 'gone';
    write(receiptPath(requestId), {
      ...receipt, updatedAt: this.now(), state: succeeded ? 'succeeded' : 'failed',
      ...(succeeded ? {} : { error: { code: 'backend_failure', message: 'Fleet restarted during this request; the room was checked again.' } }),
    });
  }
}

/** Exposed for tests: whether a link file exists at all, whatever its state. */
export const hasAssociationFile = (roleId: string) => existsSync(associationPath(roleId));

/** Cheap check for the periodic pass: any link that is not settled `attached`, or any receipt still running. */
export function hasUnsettledAssociations(): boolean {
  if (listAssociations().some(link => link.state !== 'attached')) return true;
  let receipts: string[] = [];
  try { receipts = readdirSync(join(root(), 'receipts')).filter(file => file.endsWith('.json')); }
  catch { return false; }
  return receipts.some(file => {
    try { return readJson<AssociationReceipt>(join(root(), 'receipts', file))?.state === 'running'; }
    catch { return false; }
  });
}

export interface ReconcileTimers {
  setTimeout: (fn: () => void, ms: number) => { unref?: () => unknown };
  setInterval: (fn: () => void, ms: number) => { unref?: () => unknown };
}

/**
 * When interrupted or unanswered attach/detach requests are settled from the room: at start, once more after 65 s, then
 * every 60 s while anything is unsettled; `soon()` asks for one more pass ~65 s after a request answered `settling`.
 * The pass never throws; timers never keep the process alive.
 */
export function scheduleAssociationReconcile(settle: () => Promise<void>, options: {
  timers?: ReconcileTimers; unsettled?: () => boolean; immediate?: (fn: () => void) => void;
} = {}): { soon: () => void } {
  const timers: ReconcileTimers = options.timers ?? { setTimeout, setInterval };
  const unsettled = options.unsettled ?? hasUnsettledAssociations;
  const run = () => { try { void settle().catch(() => {}); } catch { /* rooms not configured: nothing to settle */ } };
  const runIfNeeded = () => { try { if (unsettled()) run(); } catch { /* unreadable state: next pass */ } };
  (options.immediate ?? setImmediate)(run);
  timers.setTimeout(run, 65_000).unref?.();
  timers.setInterval(runIfNeeded, 60_000).unref?.();
  return { soon: () => { timers.setTimeout(run, 65_000).unref?.(); } };
}
