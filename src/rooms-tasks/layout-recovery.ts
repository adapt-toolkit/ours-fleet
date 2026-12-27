import { createHash } from 'node:crypto';
import { canonicalAddress, samePrincipal } from '../ours-address.js';
import type { CoworkAdapter, CoworkSeatInfo } from './cowork-adapter.js';
import type { RoomLayoutState, LayoutSupervisor, LayoutRoom, LayoutDefinition } from './layout.js';

/** Room/participant keys cannot contain ':', so scoped instance keys cannot collide. */
export function instanceKey(definition: LayoutDefinition, participant: string, room: string): string {
  return definition.participants[participant]?.instance_scope === 'room' ? `${room}:${participant}` : participant;
}
export function stableRoomName(file: string, key: string) {
  return (
    key.slice(0, 24) +
    '-' +
    createHash('sha256')
      .update(file + '\0' + key)
      .digest('hex')
      .slice(0, 24)
  );
}

function hold(reason: string): never {
  throw Error('reconciliation required: ' + reason);
}
function seat(seats: CoworkSeatInfo[], cid: string, role: string) {
  const rows = seats.filter((s) => canonicalAddress(s.identity_cid) === canonicalAddress(cid));
  if (!rows.length) return false;
  if (
    rows.length !== 1 ||
    rows[0].role !== role ||
    !['active', 'pending'].includes(rows[0].seat_state)
  )
    return hold('inspect the changed or removed seat in the original room');
  return true;
}
export function ownerAlreadyAdmitted(
  seats: CoworkSeatInfo[],
  owner: { cid: string; role: string },
) {
  return seat(seats, owner.cid, owner.role);
}
function knownSeats(s: RoomLayoutState, room: string, spec: LayoutRoom, seats: CoworkSeatInfo[]) {
  for (const row of seats) {
    const cid = canonicalAddress(row.identity_cid);
    if (s.owner && canonicalAddress(s.owner.cid) === cid && row.role === s.owner.role) continue;
    if (
      !spec.members.some((key) => {
        const i = s.participants[instanceKey(s.definition, key, room)]?.instance;
        return i && canonicalAddress(i.cid) === cid && (spec.roles?.[key] ?? key) === row.role;
      })
    )
      hold('inspect the unexpected member in the original room');
  }
}
/** Only the trusted task worker calls this, under both the task and layout locks.
 * Return only when the exact effect is recorded or safe to retry. */
export async function reconcileTeamStep(
  s: RoomLayoutState,
  key: string,
  file: string,
  supervisor: LayoutSupervisor,
  adapter: () => CoworkAdapter,
) {
  const id = s.uncertain!,
    room = s.rooms[key],
    spec = s.definition.rooms[key];
  if (!spec || !room || room.state !== 'provisioning')
    return hold('check the original task and room');
  const [kind, target, member, ...extra] = id.split(':');
  if (extra.length) return hold('invalid saved step');
  if (kind === 'spawn') {
    const slot = id.slice('spawn:'.length);
    if (!spec.members.some((name) => instanceKey(s.definition, name, key) === slot))
      return hold('check the original participant');
    const p = s.participants[slot];
    if (!p?.owned || p.instance || p.retired || !supervisor.recoverSpawn)
      return hold('inspect the original agent registration');
    const instance = await supervisor.recoverSpawn(slot);
    if (instance) {
      if (
        instance.remote ||
        !instance.temporary ||
        instance.supervisor !== s.controller ||
        !instance.agent
      )
        return hold('inspect the original agent registration');
      await supervisor.verify(instance);
      p.instance = instance;
    }
    return;
  }
  if (target !== key) return hold('check the original room');
  if (kind === 'create' && id === 'create:' + key && !room.native && !s.order.includes(key)) {
    const name = stableRoomName(file, key);
    const matches = (await adapter().listRooms()).filter((r) => r.room_name === name);
    if (!matches.length) return;
    if (matches.length !== 1) return hold('inspect duplicate room names');
    const match = matches[0];
    const found = await adapter().getRoom(match.room_id);
    if (
      !found ||
      !found.room_id ||
      !found.identity_cid ||
      !found.identity_name ||
      found.room_name !== name ||
      found.room_id !== match.room_id ||
      found.identity_cid !== match.identity_cid ||
      found.identity_name !== match.identity_name ||
      !['active', 'provisioning'].includes(found.state) ||
      found.anonymous !== (spec.anonymous ?? false) ||
      found.goal !== spec.goal ||
      found.briefing !== JSON.stringify({ goal: spec.goal, contract: spec.contract })
    )
      return hold('verify the room identity and original task brief');
    knownSeats(s, key, spec, found.seats);
    room.native = {
      room_id: found.room_id,
      identity_name: found.identity_name,
      identity_cid: found.identity_cid,
    };
    s.order.push(key);
    return;
  }
  if (!room.native) return hold('check original room creation');
  const current = await adapter().getRoom(room.native.room_id);
  if (
    !current ||
    current.identity_cid !== room.native.identity_cid ||
    !['active', 'provisioning'].includes(current.state)
  )
    return hold('check original room availability');
  if (kind === 'owner' && s.owner && id === 'owner:' + key) {
    const seats = await adapter().getSeats(room.native.room_id);
    if (ownerAlreadyAdmitted(seats, s.owner)) room.owner_admitted = true;
    else if (!samePrincipal(s.owner.cid, room.native.identity_cid))
      return hold('verify the original Owner invitation');
    return;
  }
  if (!member || !spec.members.includes(member) || room.ready.includes(member))
    return hold('check the original member');
  const i = s.participants[instanceKey(s.definition, member, key)]?.instance;
  if (!i) return hold('check the original participant');
  await supervisor.verify(i);
  const seats = await adapter().getSeats(room.native.room_id);
  const present = seat(seats, i.cid, spec.roles?.[member] ?? member);
  if (kind === 'admit' && (present || samePrincipal(i.cid, room.native.identity_cid))) return;
  if (
    kind === 'assignment' &&
    present &&
    s.durableAssignment === id &&
    supervisor.durableAssignments
  )
    return;
  if (kind === 'assignment')
    return hold(
      'ask ' +
        member +
        ' in the original room whether the assignment arrived. Do not start a replacement task.',
    );
  return hold('verify the original invitation and membership');
}
