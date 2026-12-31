import { ConfigError } from '../config.js';
import { samePrincipal } from '../ours-address.js';
import type { CoworkAdapter } from './cowork-adapter.js';

export interface RoomOwnerAdmission {
  roomId: string;
  roomCid: string;
  owner: { cid: string; role: string; invite?: string };
  admitted?: boolean;
  register?: (cid: string) => Promise<void>;
  authorizationFailed?: (error: unknown) => void;
}

/** Authorize the role before joining. Callers own the durable seat and retry state. */
export async function admitRoomOwner(cowork: CoworkAdapter, input: RoomOwnerAdmission) {
  const { roomId, roomCid, owner } = input;
  try {
    await cowork.setRoleCommands(roomId, { role: owner.role, commands: ['*'] });
  } catch (error) {
    input.authorizationFailed?.(error);
    throw error;
  }
  if (input.admitted) return owner.cid;
  try {
    await input.register?.(roomCid);
  } catch {
    console.warn('Mission room notification registration failed; continuing room admission with ordinary notifications');
  }
  if (samePrincipal(roomCid, owner.cid))
    return (await cowork.admitLocal(roomId, { identity: owner.cid, role: owner.role })).seat_cid;
  if (!owner.invite)
    throw new ConfigError('rooms.owner: a cross-Principal Owner requires public_invite or public_invite_file');
  return (await cowork.acceptInvite(roomId, owner.invite, { role: owner.role, expected_cid: owner.cid })).seat_cid;
}
