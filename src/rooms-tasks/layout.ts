import { admitRoomOwner } from './owner-admission.js';
import {instanceKey, reconcileTeamStep, stableRoomName} from './layout-recovery.js';
import { canonicalAddress, samePrincipal } from '../ours-address.js';
import { MemberNotStarted, type MemberReview } from './member-review.js';
import { PreLaunchRefusal } from '../application/team-authority.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
/** Durable local room-layout controller.
 * Uses native Cowork operations and a supervising Fleet's exact-instance port.
 * Unknown mutation outcomes stop for reconciliation; they are never replayed.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { canonicalJson } from '../canonical-json.js';
import { replaceFileAtomically, withFileLock } from '../atomic-file.js';
import type { CoworkAdapter, CoworkRoomCreateResult } from './cowork-adapter.js';
import { CoworkProtocolError } from './cowork-adapter.js';

export interface LayoutAddition {
  key: string;
  room: string;
  role: string;
  requestId: string;
  hash: string;
  definition: import('../config.js').AgentTemplateDefinition;
  review: MemberReview;
}

export interface LayoutOwner { cid: string; role: string; invite?: string }
const ownerReference = (owner: LayoutOwner) => ({ cid: owner.cid, role: owner.role, fingerprint: createHash('sha256').update(owner.invite ?? '').digest('hex') });
export interface LayoutInstance {
  supervisor: string; launch: string; cid: string; session: string; agent?: string; temporary?: boolean;
  remote?: { url: string; grant_id: string; credential_file: string; daemon_instance_id: string };
}
export interface LayoutParticipant { agent_template?: string; instance_scope?: 'layout' | 'room' }
export interface LayoutRoom {
  goal: string; members: string[]; contract?: string; quiet_membership?: boolean; anonymous?: boolean; roles?: Record<string, string>;
}
export interface LayoutDefinition {
  participants: Record<string, LayoutParticipant>; rooms: Record<string, LayoutRoom>;
}

export interface LayoutAssignment {
  id: string; room_id: string; room_cid: string; goal: string;
  participant: string; room_role?: string; contract?: string;
}
export type LayoutSeatReview = (
  key: string, template: string, definition: import('../config.js').AgentTemplateDefinition,
  labels: import('./member-naming.js').LabelCandidate[],
) => MemberReview;
export interface LayoutSupervisor {
  readonly taskSupervised?: boolean;
  readonly durableAssignments?: boolean;
  recoverSpawn?(key:string):Promise<LayoutInstance|undefined>;
  id: string;
  /** Must verify current launch, CID, live session and standalone ownership. */
  verify(instance: LayoutInstance): Promise<void>;
  spawn(key: string, template: string, definition?: import('../config.js').AgentTemplateDefinition,
    labels?: import('./member-naming.js').LabelCandidate[], recheck?: () => void,
    refuseBeforeLaunch?: (cause: Error) => never, review?: MemberReview): Promise<LayoutInstance>;
  join(instance: LayoutInstance, invite: string, roomCid: string, membership?: { roomId: string; role: string }): Promise<void>;
  assign(instance: LayoutInstance, assignment: LayoutAssignment): Promise<void>;
  /** Retire the exact instance, or confirm it is already stopped; never stop a replacement. */
  retire(instance: LayoutInstance): Promise<void>;
}
/** `removed` is durable intent: the participant no longer counts as a member, even
 * while its seat or process still has to be cleaned up. `retired` confirms the end. */
type ParticipantState = { instance?: LayoutInstance; owned: boolean; retired?: boolean; removed?: { at: string }; left_rooms?: boolean; participant?: string; room?: string; task_supervised?: boolean };
type RoomState = {
  spec: LayoutRoom; native?: CoworkRoomCreateResult; ready: string[];
  state: 'provisioning' | 'active' | 'closed'; owner_ready?: boolean; owner_admitted?: boolean;
  deleted?: boolean;
};
export interface RoomLayoutState {
  version: 1; owner?: ReturnType<typeof ownerReference>; agent_templates?: Record<string, import('../config.js').AgentTemplateDefinition>; definition: LayoutDefinition; controller: string;
  /** Named Role of each source Agent Template, sealed at run creation; later config edits never rename members. */
  role_labels?: Record<string, string>;
  participants: Record<string, ParticipantState>; rooms: Record<string, RoomState>;
  /** Runtime additions leave the pinned source definition unchanged. */
  additional_members?: Record<string, { room: string; role: string; template: string; request_id: string; hash: string }>;
  order: string[]; closed: boolean; closing?: boolean; uncertain?: string; durableAssignment?:string;
}
const own = (o: object, key: string) => Object.hasOwn(o, key);
function need(ok: unknown, message: string): asserts ok { if (!ok) throw Error(message); }
/**
 * Naming labels for a participant, after its template's named Role (added by
 * the supervisor): a runtime-added member's room role, else its room role when
 * every room it joins agrees (or its own room when room-scoped), else its key.
 */
function participantLabels(s: RoomLayoutState, participant: string, template: string, room?: string): import('./member-naming.js').LabelCandidate[] {
  const added = s.additional_members?.[participant];
  // Runs created before sealing have no role_labels: fall back to room roles, never to current config.
  const sealed = s.role_labels && own(s.role_labels, template) ? s.role_labels[template] : undefined;
  const roles = Object.entries(s.definition.rooms)
    .filter(([key, spec]) => spec.members.includes(participant) && (!room || room === key))
    .map(([, spec]) => spec.roles?.[participant] ?? participant);
  const agreed = added?.role ?? (new Set(roles).size === 1 ? roles[0] : undefined);
  return [{ label: sealed, source: 'template_ref' }, { label: agreed, source: 'room_role' }, { label: participant, source: 'participant_key' }];
}

export function validateLayout(def: LayoutDefinition): void {
  need(Object.keys(def.rooms).length, 'rooms required');
  const empty = Object.keys(def.participants).length === 0;
  if (empty) need(Object.keys(def.rooms).length === 1, 'an empty layout requires exactly one room');
  for (const [key, participant] of Object.entries(def.participants)) {
    need(participant.instance_scope === undefined || ['layout', 'room'].includes(participant.instance_scope), `invalid instance_scope for ${key}`);
    if (participant.instance_scope === 'room')
      need(typeof participant.agent_template === 'string' && participant.agent_template.trim(), `room-scoped participant ${key} requires agent_template`);
  }
  for (const [key, room] of Object.entries(def.rooms)) {
    need(key.length && room.goal.trim() && (empty || room.members.length), 'room goal and members required');
    need(new Set(room.members).size === room.members.length, 'duplicate participant in room');
    for (const member of room.members) need(own(def.participants, member), `unknown participant ${member}`);
  }
  for (const key of [...Object.keys(def.rooms), ...Object.keys(def.participants)])
    need(/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key) && !['constructor', 'prototype', '__proto__'].includes(key), 'invalid layout key');
}

/** The room's current membership: its pinned source, runtime additions, minus removals. */
export function currentRoomSpec(s: RoomLayoutState, key: string): LayoutRoom {
  const spec = s.definition.rooms[key];
  const additions = Object.entries(s.additional_members ?? {}).filter(([, member]) => member.room === key);
  const present = (member: string) => !s.participants[instanceKey(s.definition, member, key)]?.removed;
  const roles = Object.entries({ ...spec.roles, ...Object.fromEntries(additions.map(([name, member]) => [name, member.role])) });
  return { ...spec, members: [...spec.members, ...additions.map(([name]) => name)].filter(present),
    roles: Object.fromEntries(roles.filter(([member]) => present(member))) };
}

class LayoutMembershipError extends Error {}
function requireMembership(ok: unknown, message: string): asserts ok {
  if (!ok) throw new LayoutMembershipError(message);
}
export class RoomLayout {
  private coworkAdapter?: CoworkAdapter;
  private readonly coworkFactory: () => CoworkAdapter;
  constructor(private file: string, cowork: CoworkAdapter | (() => CoworkAdapter), private supervisor: LayoutSupervisor, private owner?: LayoutOwner,
    /** Best-effort notification registration before the Owner joins each room. */
    private beforeOwner?: (roomCid: string) => Promise<void>,
    private beforeEffect?: (state: RoomLayoutState, effect: string) => Promise<void | (() => void)>) {
    this.coworkFactory = typeof cowork === 'function' ? cowork : () => cowork;
  }
  private get cowork(): CoworkAdapter { return this.coworkAdapter ??= this.coworkFactory(); }
  snapshot(): RoomLayoutState { return JSON.parse(readFileSync(this.file, 'utf8')); }
  private save(s: RoomLayoutState): void { replaceFileAtomically(this.file, JSON.stringify(s, null, 2)); publishFleetResourceCommit(this.file); }
  private async verify(i: LayoutInstance): Promise<void> {
    need(i.supervisor === this.supervisor.id || i.remote, 'remote binding unsupported');
    need(i.launch && i.cid && i.session, 'incomplete instance reference');
    await this.supervisor.verify(i);
  }
  async create(definition: LayoutDefinition, controller: string, bindings: Record<string, LayoutInstance> = {}, agentTemplates?: RoomLayoutState['agent_templates'],
    roleLabels?: RoomLayoutState['role_labels']): Promise<void> {
    validateLayout(definition); need(controller, 'controller required');
    this.checkOwnerRoles(definition);
    await withFileLock(this.file + '.lock', async () => {
      need(!existsSync(this.file), 'layout instance already exists');
      for (const key of Object.keys(bindings)) {
        need(own(definition.participants, key), 'unknown binding');
        need(definition.participants[key].instance_scope !== 'room', `binding unsupported for room-scoped participant ${key}`);
      }
      // Validate every supplied binding before any external mutation.
      for (const [key, p] of Object.entries(definition.participants)) {
        need(bindings[key] || p.agent_template, `binding required for ${key}`);
        if (bindings[key]) await this.verify(bindings[key]);
      }
      for (const room of Object.values(definition.rooms)) {
        const cids = room.members.flatMap(key => bindings[key] ? [bindings[key].cid] : []);
        need(new Set(cids).size === cids.length, 'same instance cannot occupy two seats in one room');
      }
      const participants: RoomLayoutState['participants'] = {};
      for (const [key, participant] of Object.entries(definition.participants)) {
        if (participant.instance_scope === 'room') {
          for (const [room, spec] of Object.entries(definition.rooms)) if (spec.members.includes(key))
            participants[instanceKey(definition, key, room)] = { owned: true, participant: key, room };
        } else participants[key] = { owned: !bindings[key], ...(bindings[key] ? { instance: bindings[key] } : {}) };
      }
      this.save({ version: 1, definition, controller, ...(this.owner ? { owner: ownerReference(this.owner) } : {}),
        agent_templates: agentTemplates, ...(roleLabels && Object.keys(roleLabels).length ? { role_labels: roleLabels } : {}),
        participants, rooms: {}, order: [], closed: false });
    });
  }
  private checkOwnerRoles(definition: LayoutDefinition): void {
    if (!Object.keys(definition.participants).length)
      need(this.owner, 'an empty layout requires an attached room owner');
    if (!this.owner) return;
    for (const room of Object.values(definition.rooms))
      need(room.members.every(member => (room.roles?.[member] ?? member) !== this.owner!.role), 'participant cannot use the owner role');
  }
  private async operation<T>(actor: string, work: (s: RoomLayoutState) => Promise<T>, cleanup = false, recover?:string): Promise<T> {
    return withFileLock(this.file + '.lock', async () => {
      const s = this.snapshot(); need(actor === s.controller, 'controller authorization required');
      if (!cleanup) {
        need(!s.closed && !s.closing, 'layout instance closing or closed');
        if (s.uncertain && recover && this.beforeEffect) {
          await this.beforeEffect(s,'reconcile:'+s.uncertain);
          await reconcileTeamStep(s,recover,this.file,this.supervisor,()=>this.cowork);
          await this.beforeEffect(s,'reconciled:'+s.uncertain);
          delete s.uncertain;
          delete s.durableAssignment;
          this.save(s);
        }
        need(!s.uncertain, `reconciliation required: ${s.uncertain}`);
      }
      return work(s);
    });
  }
  private async mutation<T>(s: RoomLayoutState, id: string, work: (recheck?: () => void, refuseBeforeLaunch?: (cause: Error) => never) => Promise<T>, commit: (result: T) => void, review?: MemberReview): Promise<void> {
    // A denied preflight has no external outcome to reconcile. Keep it retryable.
    const prior = review && JSON.stringify(this.snapshot());
    const recheck = await this.beforeEffect?.(s, id);
    if (review) need(JSON.stringify(this.snapshot()) === prior, 'Member reservation changed.');
    if(id.startsWith('assignment:') && this.supervisor.durableAssignments)s.durableAssignment=id;
    s.uncertain = id; this.save(s);
    let result: T;
    let refusal: PreLaunchRefusal | undefined;
    const refuseBeforeLaunch = (cause: unknown): never => {
      refusal = new PreLaunchRefusal(cause);
      throw refusal;
    };
    const unchanged = () => JSON.stringify(this.snapshot()) === JSON.stringify(s);
    const check = (recheck || review) && (() => {
      try {
        recheck?.();
        if (review) {
          need(unchanged(), 'Member reservation changed.');
          review.guard();
        }
      }
      catch (cause) { refuseBeforeLaunch(cause); }
    });
    try {
      result = await work(check || undefined, refuseBeforeLaunch);
    } catch (error) {
      // A transport failure or incomplete rollback still needs reconciliation.
      if (id.startsWith('spawn:') && refusal && error === refusal && unchanged()) {
        review?.assertReservation();
        delete s.uncertain;
        this.save(s);
        if (review) throw new MemberNotStarted(refusal.cause, review.assertReservation);
        throw refusal.cause;
      }
      throw error;
    }
    if (review) {
      review.assertReservation();
      need(unchanged(), 'Member reservation changed.');
    }
    commit(result); delete s.uncertain; delete s.durableAssignment; this.save(s);
  }
  private async activateRoom(s: RoomLayoutState, key: string, manual?: LayoutAddition, initialReview?: LayoutSeatReview): Promise<void> {
    const spec = currentRoomSpec(s, key);
    if (s.owner) need(this.owner && canonicalJson(s.owner) === canonicalJson(ownerReference(this.owner)), 'room owner configuration changed');
    this.checkOwnerRoles(s.definition);
    need(s.rooms[key]?.state !== 'closed', 'room closed');
    for (const member of spec.members) {
      const p = s.participants[instanceKey(s.definition, member, key)];
      const i = p?.instance; if (i) await this.verify(i);
      need(!p?.retired, 'participant retired');
    }
    if (s.rooms[key]?.state === 'active') { await this.assertRoomActive(s, key); return; }
    if (manual) need(JSON.stringify(this.snapshot()) === JSON.stringify(s), 'Member reservation changed.');
    const room = s.rooms[key] ??= { spec, state: 'provisioning', ready: [] };
    room.spec = spec;
    this.save(s);
    for (const member of spec.members) {
      const resolvedKey = instanceKey(s.definition, member, key), p = s.participants[resolvedKey];
      if (!p.instance) {
        const template = s.definition.participants[member]?.agent_template ?? s.additional_members?.[member]?.template;
        need(template, `no factory for ${member}`);
        if (this.supervisor.taskSupervised) p.task_supervised = true;
        const labels = participantLabels(s, member, template, p.room);
        // Pass exactly the template from the locked run, including ordinary
        // participants. The engine may have been opened before this revision.
        const definition = s.agent_templates?.[template];
        const added = s.additional_members?.[member];
        if (added) {
          need(manual && manual.key === member && added.request_id === manual.requestId &&
            added.hash === manual.hash && added.room === key &&
            canonicalJson(manual.definition) === canonicalJson(definition),
            'An unstarted addition requires its original live approval.');
        }
        if (initialReview) need(definition, 'Missing sealed member definition.');
        const review = added ? manual?.review : initialReview?.(resolvedKey, template, definition!, labels);
        await this.mutation(s, `spawn:${resolvedKey}`, (recheck, refuse) =>
          this.supervisor.spawn(resolvedKey, template, definition, labels, recheck, refuse, review),
          i => { p.instance = i; }, review);
        await this.verify(p.instance!);
      }
    }
    const roleFor = (member: string) => spec.roles?.[member] ?? member;
    if (!room.native) await this.mutation(s, `create:${key}`, () => this.cowork.createRoom({
      room_name: stableRoomName(this.file,key),
      goal: spec.goal, briefing: JSON.stringify({ goal: spec.goal, contract: spec.contract }),
      quiet_membership: spec.quiet_membership ?? true, anonymous: spec.anonymous ?? false,
      activation_requirements: !spec.members.length && s.owner ? [{ role: s.owner.role, count: 1 }]
        : [...new Set(spec.members.map(roleFor))].map(role => ({ role, count: spec.members.filter(m => roleFor(m) === role).length })),
    }), native => { room.native = native; s.order.push(key); });
    if (s.owner && !room.owner_ready) await this.mutation(s, `owner:${key}`, async () => {
      await admitRoomOwner(this.cowork, {
        roomId: room.native!.room_id, roomCid: room.native!.identity_cid,
        owner: { ...s.owner!, invite: this.owner?.invite },
        admitted: room.owner_admitted, register: this.beforeOwner,
      });
    }, () => { room.owner_ready = true; });
    for (const member of spec.members) {
      if (room.ready.includes(member)) continue;
      const i = s.participants[instanceKey(s.definition, member, key)].instance!;
      await this.verify(i);
      const seats = await this.cowork.getSeats(room.native!.room_id);
      if (!seats.some(seat => seat.identity_cid === i.cid && seat.role === roleFor(member) && seat.seat_state !== 'removed')) {
        await this.mutation(s, `admit:${key}:${member}`, async () => {
          if (samePrincipal(i.cid, room.native!.identity_cid)) {
            await this.cowork.admitLocal(room.native!.room_id, { identity: i.cid, role: roleFor(member) });
            return;
          }
          const invite = i.remote ? '' : (await this.cowork.issueInvite(room.native!.room_id, { mode: 'one_time', role: roleFor(member), min_accepts: 1 })).invite;
          await this.supervisor.join(i, invite, room.native!.identity_cid, { roomId: room.native!.room_id, role: roleFor(member) });
        }, () => {});
      }
    }
    await this.assertRoomActive(s, key);
    // Admission of all required seats precedes any participant work.
    for (const member of spec.members) {
      if (room.ready.includes(member)) continue;
      const i = s.participants[instanceKey(s.definition, member, key)].instance!;
      await this.verify(i);
      await this.mutation(s, `assignment:${key}:${member}`, () => this.supervisor.assign(i, {
        id: `${key}:${member}`, room_id: room.native!.room_id, room_cid: room.native!.identity_cid,
        participant: member, room_role: roleFor(member), goal: spec.goal, contract: spec.contract,
      }), () => { room.ready.push(member); });
    }
    room.state = 'active'; this.save(s);
  }
  activate(actor: string, key: string, recoverTeam=false, initialReview?: LayoutSeatReview): Promise<void> {
    return this.operation(actor, async s => {
      need(own(s.definition.rooms, key), 'unknown room');
      await this.activateRoom(s, key, undefined, initialReview);
    },false,recoverTeam?key:undefined);
  }
  async recoverAddition(
    actor: string,
    key: string,
    settle: (slot: string, entry: { request_id: string; hash: string }) => void,
    template = false,
  ): Promise<void> {
    await this.operation(actor, async (s) => {
      // operation rejects uncertain, closing or closed runs. In this protocol
      // spawn intent precedes the launcher and remains until the instance is
      // recorded in the same write. No manual seat is re-launched on recovery.
      const room = s.rooms[key];
      const missing = Object.keys(s.additional_members ?? {}).filter(
        (slot) => !s.participants[slot]?.instance,
      );
      if (!missing.length) return;
      const [slot] = missing;
      const entry = s.additional_members![slot];
      need(
        missing.length === 1 &&
          (template || !Object.keys(s.definition.participants).length) &&
          !s.durableAssignment &&
          (s.owner ? this.owner && canonicalJson(s.owner) === canonicalJson(ownerReference(this.owner))
            : template && !this.owner) &&
          room?.state === 'provisioning' &&
          (!s.owner || room.owner_ready) &&
          !room.deleted &&
          room.native &&
          entry.room === key &&
          entry.role === slot &&
          entry.template === 'added-' + slot &&
          s.agent_templates?.[entry.template] &&
          !room.ready.includes(slot) &&
          canonicalJson(s.participants[slot]) === canonicalJson({ owned: true }),
        'Cannot prove which member was interrupted.',
      );
      const original = JSON.stringify(s);
      delete s.additional_members![slot];
      delete s.agent_templates![entry.template];
      delete s.participants[slot];
      room.spec.members = room.spec.members.filter((member) => member !== slot);
      if (room.spec.roles) delete room.spec.roles[slot];
      need(
        Object.values(s.participants).filter((p) => !p.removed).length === room.ready.length &&
          room.ready.every(
            (member) => s.participants[member]?.instance && room.spec.members.includes(member),
          ) &&
          room.spec.members.length === room.ready.length,
        'Previous room membership changed.',
      );
      await this.assertRoomActive(s, key, slot);
      need(JSON.stringify(this.snapshot()) === original, 'Member reservation changed.');
      settle(slot, entry);
      room.state = 'active';
      this.save(s);
    });
  }

  /** Append an explicitly requested agent to an active owner-only room, with durable retry identity. */
  addMember(actor: string, input: LayoutAddition, fromTemplate = false): Promise<void> {
    return this.operation(actor, async s => {
      need(fromTemplate || !Object.keys(s.definition.participants).length, 'manual layout additions require an empty source layout');
      need(!own(s.definition.participants, input.key), 'this member slot already exists');
      need(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(input.key) && !['constructor', 'prototype', '__proto__'].includes(input.key), 'invalid member key');
      need((s.owner || fromTemplate) && input.role !== s.owner?.role, 'participant cannot use the owner role');
      const before = structuredClone(s);
      const existing = s.additional_members?.[input.key];
      if (existing) need(existing.request_id === input.requestId && existing.hash === input.hash, 'this member slot already exists');
      else {
        need(s.rooms[input.room]?.state === 'active', 'adding an agent requires an active layout room');
        await this.assertRoomActive(s, input.room);
        need(JSON.stringify(this.snapshot()) === JSON.stringify(before), 'Member reservation changed.');
        try { input.review.guard(); }
        catch (error) {
          input.review.assertReservation();
          throw new MemberNotStarted(error, input.review.assertReservation);
        }
        const template = `added-${input.key}`;
        (s.additional_members ??= {})[input.key] = { room: input.room, role: input.role, template, request_id: input.requestId, hash: input.hash };
        (s.agent_templates ??= {})[template] = structuredClone(input.definition);
        s.participants[input.key] = { owned: true };
        s.rooms[input.room].state = 'provisioning';
        this.save(s);
      }
      try {
        await this.activateRoom(s, input.room, input);
      } catch (error) {
        if (error instanceof MemberNotStarted) {
          need(!existing && !s.uncertain && !s.participants[input.key]?.instance &&
            JSON.stringify(this.snapshot()) === JSON.stringify(s), 'Member reservation changed.');
          error.assertReservation();
          this.save(before);
        }
        throw error;
      }
    });
  }
  /**
   * Take a participant out of every open room, then retire the process this run created. A
   * borrowed instance only leaves the rooms. The intent is saved first and each step accepts
   * work that is already done, so repeating an interrupted removal finishes it.
   */
  removeMember(actor: string, key: string): Promise<void> {
    return this.operation(actor, async s => {
      const p = own(s.participants, key) ? s.participants[key] : undefined;
      need(p, 'unknown participant');
      if (p.removed && (p.retired || !p.owned) && p.left_rooms) return;
      need(p.instance, 'participant has not started');
      const member = p.participant ?? key;
      const rooms = Object.values(s.rooms).filter(room => room.native && room.state !== 'closed');
      need(rooms.every(room => room.state === 'active'), 'room setup is not finished');
      const cid = canonicalAddress(p.instance.cid);
      if (!p.removed) {
        p.removed = { at: new Date().toISOString() };
        for (const [name, room] of Object.entries(s.rooms)) {
          room.ready = room.ready.filter(item => item !== member || instanceKey(s.definition, item, name) !== key);
          room.spec = currentRoomSpec(s, name);
        }
        this.save(s);
      }
      if (!p.left_rooms) {
        for (const room of rooms) await this.vacateSeat(room, cid);
        p.left_rooms = true; this.save(s);
      }
      if (p.owned) {
        await this.supervisor.retire(p.instance);
        p.retired = true; this.save(s);
      }
    });
  }
  /** The room's own roster decides: a lost reply after a completed removal is a success. */
  private async vacateSeat(room: RoomState, cid: string): Promise<void> {
    const { room_id, identity_cid } = room.native!;
    const native = await this.cowork.getRoom(room_id);
    need(native?.identity_cid === identity_cid, 'native room missing or changed');
    need(this.cowork.removeParticipant, 'this Cowork connection cannot remove a room seat');
    let failure: unknown;
    try { await this.cowork.removeParticipant(room_id, cid); }
    catch (error) { failure = error; }
    const seats = await this.cowork.getSeats(room_id);
    if (seats.some(seat => canonicalAddress(seat.identity_cid) === cid && seat.seat_state !== 'removed'))
      throw failure ?? Error('the room still lists this participant');
  }
  /** Observation only. Never activate a declared room or reconcile an unknown effect here. */
  async readiness(): Promise<import('./live-readiness.js').TaskReadinessIssue | undefined> {
    const s = this.snapshot();
    if (s.uncertain || s.closing || Object.values(s.participants).some(p => p.removed && !(p.left_rooms && (p.retired || !p.owned))))
      return { state: 'unknown', reason: 'layout_transition' };
    const active = Object.entries(s.rooms).filter(([, room]) => room.state === 'active');
    if (!active.length || s.closed) return { state: 'degraded', reason: 'layout_no_active_room' };
    const checked = new Set<string>();
    for (const [key, room] of active) {
      if (!room.native) return { state: 'degraded', reason: 'layout_room_missing' };
      try { await this.assertRoomActive(s, key); }
      catch (error) {
        if (error instanceof LayoutMembershipError)
          return { state: 'degraded', reason: 'layout_membership_changed' };
        return { state: 'unknown', reason: 'layout_observation_unavailable' };
      }
      for (const member of room.spec.members) {
        const seat = instanceKey(s.definition, member, key);
        const participant = s.participants[seat];
        if (!participant?.instance || participant.retired || !room.ready.includes(member))
          return { state: 'degraded', reason: 'layout_member_not_ready', member };
        if (checked.has(seat)) continue;
        checked.add(seat);
        try { await this.verify(participant.instance); }
        catch { return { state: 'unknown', reason: 'layout_member_unavailable', member }; }
      }
    }
    if (JSON.stringify(this.snapshot()) !== JSON.stringify(s))
      return { state: 'unknown', reason: 'records_changed' };
  }

  private async assertRoomActive(s: RoomLayoutState, key: string, absentRole?: string): Promise<void> {
    const room = s.rooms[key], native = await this.cowork.getRoom(room.native!.room_id);
    requireMembership(native?.identity_cid === room.native!.identity_cid && native.state === 'active', 'native room missing, changed or inactive');
    if (absentRole) requireMembership(!native.seats.some(seat => seat.role === absentRole && seat.seat_state !== 'removed'),
      'Member already has a room seat.');
    if (s.owner) requireMembership(native.seats.some(seat => canonicalAddress(seat.identity_cid) === canonicalAddress(s.owner!.cid)
      && seat.role === s.owner!.role && seat.seat_state === 'active'), 'owner membership not active');
    requireMembership(room.spec.members.every(member => native.seats.some(seat => seat.identity_cid === s.participants[instanceKey(s.definition, member, key)]?.instance?.cid
      && seat.role === (room.spec.roles?.[member] ?? member) && seat.seat_state === 'active')), 'membership not active');
  }
  private async archiveRoom(s: RoomLayoutState, key: string): Promise<void> {
    const room = s.rooms[key]; need(room?.native, 'room not created');
    if (room.state === 'closed') return;
    const native = await this.cowork.getRoom(room.native.room_id);
    if (native) {
      need(native.identity_cid === room.native.identity_cid, 'native room identity changed');
      if (native.state !== 'closed') await this.cowork.closeRoom(room.native.room_id);
    }
    room.state = 'closed'; this.save(s);
  }
  closeRoom(actor: string, key: string): Promise<void> {
    return this.operation(actor, s => this.archiveRoom(s, key), true);
  }
  close(actor: string): Promise<void> {
    return this.operation(actor, async s => {
      if (s.closed) return;
      s.closing = true; this.save(s);
      const errors: string[] = [];
      for (const key of [...s.order].reverse()) {
        try { await this.archiveRoom(s, key); }
        catch (error) { errors.push(`room ${key}: ${String(error)}`); }
      }
      for (const [key, p] of Object.entries(s.participants)) if (p.owned && p.instance && !p.retired) {
        try {
          need(p.instance.supervisor === this.supervisor.id, 'remote binding unsupported');
          await this.supervisor.retire(p.instance);
          p.retired = true; this.save(s);
        } catch (error) { errors.push(`participant ${key}: ${String(error)}`); }
      }
      // Clean known resources without erasing evidence of an unknown creation outcome.
      if (s.uncertain) errors.push(`known resources cleaned where possible; inspection still required: ${s.uncertain}`);
      if (errors.length) throw Error(`layout cleanup incomplete: ${errors.join('; ')}`);
      s.closed = true; delete s.closing; this.save(s);
    }, true);
  }

  /** Explicit deletion retains a per-room checkpoint until the run is erased.
   * Finish/cancel continue to use close(), preserving archived rooms.
   */
  async delete(actor: string): Promise<void> {
    await this.close(actor);
    await this.operation(actor, async state => {
      for (const room of Object.values(state.rooms)) {
        if (!room.native || room.deleted) continue;
        let remote;
        try { remote = await this.cowork.getRoom(room.native.room_id); }
        catch (error) { if (!(error instanceof CoworkProtocolError && error.code === 'not_found')) throw error; }
        if (remote) {
          need(remote.identity_cid === room.native.identity_cid, 'native room identity changed during deletion');
          try { await this.cowork.deleteRoom(room.native.room_id); }
          catch (error) { if (!(error instanceof CoworkProtocolError && error.code === 'not_found')) throw error; }
        }
        room.deleted = true; this.save(state);
      }
    }, true);
  }
}
