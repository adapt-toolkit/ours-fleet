import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
/**
 * Typed client for the ours-cowork v1 gateway management protocol.
 *
 * Cowork owns room state. Fleet only invokes the versioned JSON RPC exposed
 * through the shared HTTP gateway and projects the response into orchestration data.
 */

import type { Socket } from 'node:net';
import { readClientProfile } from '../client-profile.js';
import { coworkHttpCall } from './cowork-http.js';
import type { RoomHistoryEvidence } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;

export interface CoworkRoomCreateResult {
  room_id: string;
  identity_name: string;
  identity_cid: string;
}

export interface CoworkInviteAcceptResult {
  seat_cid: string;
  seat_state: 'pending' | 'active';
}

export interface CoworkInviteResult {
  invite: string;
  invite_id: string;
  min_accepts: number;
}

export interface CoworkSeatInfo {
  identity_cid: string;
  display_name: string;
  invite_id: string;
  role: string;
  seat_state: 'pending' | 'active' | 'removed';
}

export interface CoworkRoomInfo {
  room_id: string;
  identity_name: string;
  identity_cid: string;
  room_name: string;
  state: 'provisioning' | 'active' | 'closing' | 'closed';
  anonymous: boolean;
  seats: CoworkSeatInfo[];
  goal?: string;
  briefing?: string;
  role_briefings: Record<string, CoworkRoleBriefingInfo>;
}

export interface CoworkRoleBriefingInfo {
  role: string;
  text: string;
  version: number;
  updated_at: string;
}

export interface CoworkHistoryPage {
  records: RoomHistoryEvidence[];
  raw_count: number;
  next_after: number;
}

export interface CoworkAdapter {
  available(): Promise<boolean>;
  createRoom(opts: {
    room_name: string;
    goal: string;
    briefing: string;
    quiet_membership?: boolean;
    anonymous?: boolean;
    activation_requirements?: Array<{ role: string; count: number }>;
  }): Promise<CoworkRoomCreateResult>;
  acceptInvite(roomId: string, invite: string, opts: {
    role: string;
    expected_cid: string;
  }): Promise<CoworkInviteAcceptResult>;
  admitLocal(roomId: string, opts: { identity: string; role: string }): Promise<CoworkInviteAcceptResult>;
  issueInvite(roomId: string, opts: {
    mode?: 'one_time' | 'public';
    role: string;
    min_accepts: number;
  }): Promise<CoworkInviteResult>;
  revokeInvite(roomId: string, inviteId: string): Promise<void>;
  setRoleBriefing(roomId: string, opts: {
    role: string;
    text: string;
  }): Promise<CoworkRoleBriefingInfo>;
  setRoleCommands(roomId: string, opts: {
    role: string;
    commands: Array<'*' | 'list-members' | 'remove-member'>;
  }): Promise<void>;
  getHistory(roomId: string, opts?: {
    after?: number;
    limit?: number;
  }): Promise<CoworkHistoryPage>;
  getRoom(roomId: string): Promise<CoworkRoomInfo | undefined>;
  listRooms(): Promise<CoworkRoomInfo[]>;
  closeRoom(roomId: string): Promise<void>;
  deleteRoom(roomId: string): Promise<void>;
  getSeats(roomId: string): Promise<CoworkSeatInfo[]>;
  /**
   * Remove this identity's active or pending seat (`room.participant.remove`). Resolves with whether a seat was removed;
   * an identity with no seat is already out of the room.
   */
  removeParticipant?(roomId: string, identity: string): Promise<{ removed: boolean }>;
  recoverRoom(roomId: string): Promise<CoworkRoomInfo>;
}

export class CoworkUnavailableError extends Error {
  /**
   * True only when the failure is a dependency that may still be starting
   * (connection refused/reset, timeout, a gateway 502/503/504 without an RPC
   * body). Selection, capability, credential and permission failures are
   * never retryable, whatever transport reported them.
   */
  readonly retryable: boolean;
  constructor(
    message = 'Cowork gateway management is not reachable',
    options?: ErrorOptions & { retryable?: boolean },
  ) {
    super(message, options);
    this.name = 'CoworkUnavailableError';
    this.retryable = options?.retryable === true;
  }
}

export class CoworkProtocolError extends Error {
  constructor(
    public readonly operation: string,
    message: string,
    public readonly code = 'protocol_error',
    options?: ErrorOptions,
  ) {
    super(`cowork ${operation}: ${message}`, options);
    this.name = 'CoworkProtocolError';
  }
}

export interface CoworkAdapterOptions {
  configPath?: string;
  socketPath?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  home?: string;
  connect?: (path: string) => Socket;
}

type JsonRecord = Record<string, unknown>;

function object(value: unknown, operation: string, label: string): JsonRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new CoworkProtocolError(operation, `${label} must be an object`);
  return value as JsonRecord;
}

function string(value: unknown, operation: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new CoworkProtocolError(operation, `${label} must be a non-empty string`);
  return value;
}

function text(value: unknown, operation: string, label: string): string {
  if (typeof value !== 'string') throw new CoworkProtocolError(operation, `${label} must be a string`);
  return value;
}

function roomState(value: unknown, operation: string): CoworkRoomInfo['state'] {
  if (value !== 'provisioning' && value !== 'active' && value !== 'closing' && value !== 'closed')
    throw new CoworkProtocolError(operation, 'room state is invalid');
  return value;
}

function boolean(value: unknown, operation: string, label: string): boolean {
  if (typeof value !== 'boolean') throw new CoworkProtocolError(operation, `${label} must be a boolean`);
  return value;
}

function address(value: unknown, operation: string, field: string): string {
  const identity = string(value, operation, field);
  if (!OURS_ADDRESS.test(identity)) throw new CoworkProtocolError(operation, `${field} is not an identity address`);
  return canonicalAddress(identity);
}

function seatState(value: unknown, operation: string): CoworkSeatInfo['seat_state'] {
  if (value !== 'pending' && value !== 'active' && value !== 'removed')
    throw new CoworkProtocolError(operation, 'seat state is invalid');
  return value;
}

function projectSeat(value: unknown, operation: string): CoworkSeatInfo {
  const seat = object(value, operation, 'seat');
  return {
    identity_cid: address(seat.identity, operation, 'seat.identity'),
    display_name: string(seat.display_name, operation, 'seat.display_name'),
    invite_id: string(seat.invite_id, operation, 'seat.invite_id'),
    role: string(seat.role, operation, 'seat.role'),
    seat_state: seatState(seat.state, operation),
  };
}

function projectRoom(value: unknown, operation: string): CoworkRoomInfo {
  const room = object(value, operation, 'room');
  if (!Array.isArray(room.seats)) throw new CoworkProtocolError(operation, 'room.seats must be an array');
  const mission = room.mission === undefined ? undefined : object(room.mission, operation, 'room.mission');
  const roleBriefings = room.role_briefings === undefined ? {} : object(
    room.role_briefings, operation, 'room.role_briefings');
  const projectedBriefings: Record<string, CoworkRoleBriefingInfo> = {};
  for (const [role, value] of Object.entries(roleBriefings)) {
    const briefing = object(value, operation, `room.role_briefings.${role}`);
    projectedBriefings[role] = {
      role,
      text: text(briefing.text, operation, `room.role_briefings.${role}.text`),
      version: positiveInteger(
        briefing.version, operation, `room.role_briefings.${role}.version`),
      updated_at: string(
        briefing.updated_at, operation, `room.role_briefings.${role}.updated_at`),
    };
  }
  return {
    room_id: string(room.room_id, operation, 'room.room_id'),
    identity_name: string(room.identity_name, operation, 'room.identity_name'),
    // Cowork reserves an empty CID only for its durable packet_pending
    // recovery sentinel; list/show must preserve that recoverable state.
    identity_cid: room.identity_cid ? address(`${room.identity_agent_id}@${room.identity_cid}`, operation, 'room address') : '',
    room_name: string(room.room_name, operation, 'room.room_name'),
    state: roomState(room.state, operation),
    anonymous: room.anonymous === undefined ? false : boolean(room.anonymous, operation, 'room.anonymous'),
    seats: room.seats.map((seat) => projectSeat(seat, operation)),
    role_briefings: projectedBriefings,
    ...(typeof mission?.goal === 'string' ? { goal: mission.goal } : {}),
    ...(typeof mission?.briefing === 'string' ? { briefing: mission.briefing } : {}),
  };
}

function positiveInteger(value: unknown, operation: string, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new CoworkProtocolError(operation, `${label} must be a positive safe integer`);
  return value as number;
}

function stringArray(value: unknown, operation: string, label: string): string[] {
  if (!Array.isArray(value)) throw new CoworkProtocolError(operation, `${label} must be an array`);
  return value.map((entry, index) => string(entry, operation, `${label}[${index}]`));
}

function projectHistoryRecord(value: unknown): RoomHistoryEvidence | undefined {
  const operation = 'room.history';
  const record = object(value, operation, 'record');
  const kind = string(record.kind, operation, 'record.kind');
  const common = {
    seq: positiveInteger(record.seq, operation, 'record.seq'),
    record_id: string(record.record_id, operation, 'record.record_id'),
    at: string(record.at, operation, 'record.at'),
  };
  if (kind === 'message') {
    if (record.category !== 'role_briefing' && record.category !== 'chat') return undefined;
    const author = object(record.author, operation, 'record.author');
    return {
      kind, ...common,
      message_id: string(record.message_id, operation, 'record.message_id'),
      category: record.category,
      author: {
        identity: string(author.identity, operation, 'record.author.identity'),
        display_name: string(author.display_name, operation, 'record.author.display_name'),
        role: string(author.role, operation, 'record.author.role'),
      },
      text: text(record.text, operation, 'record.text'),
      recipient_identities: stringArray(
        record.recipient_identities, operation, 'record.recipient_identities'),
      ...(record.briefing_role === undefined ? {} : {
        briefing_role: string(record.briefing_role, operation, 'record.briefing_role'),
      }),
      ...(record.briefing_version === undefined ? {} : {
        briefing_version: positiveInteger(
          record.briefing_version, operation, 'record.briefing_version'),
      }),
    };
  }
  if (kind === 'relay_intent') {
    if (record.message_id === undefined) return undefined;
    return {
      kind, ...common,
      message_id: string(record.message_id, operation, 'record.message_id'),
      recipient_identity: string(
        record.recipient_identity, operation, 'record.recipient_identity'),
    };
  }
  if (kind === 'relay_result') {
    if (record.message_id === undefined) return undefined;
    if (record.status !== 'queued' && record.status !== 'send_failed'
        && record.status !== 'skipped_removed') {
      throw new CoworkProtocolError(operation, 'record.status is invalid');
    }
    return {
      kind, ...common,
      intent_record_id: string(record.intent_record_id, operation, 'record.intent_record_id'),
      message_id: string(record.message_id, operation, 'record.message_id'),
      recipient_identity: string(
        record.recipient_identity, operation, 'record.recipient_identity'),
      status: record.status,
      ...(record.wire_id === undefined ? {} : {
        wire_id: string(record.wire_id, operation, 'record.wire_id'),
      }),
    };
  }
  return undefined;
}

export function createCoworkAdapter(options: CoworkAdapterOptions = {}): CoworkAdapter {
  const env = options.env ?? process.env;
  if (options.socketPath !== undefined || options.configPath !== undefined)
    throw new CoworkProtocolError('config', 'Local Cowork selectors are unsupported; configure the shared gateway client profile', 'invalid_config');
  const profile = readClientProfile({ ...env, HOME: options.home ?? env.HOME });
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const call = (method: string, params: JsonRecord): Promise<unknown> =>
    coworkHttpCall(profile, method, params, timeoutMs);
  return {
    async available() {
      try { await call('room.list', {}); return true; } catch { return false; }
    },
    async createRoom(opts) {
      const result = projectRoom(await call('room.create', {
        name: opts.room_name,
        goal: opts.goal,
        briefing: opts.briefing,
        ...(opts.quiet_membership === undefined ? {} : { quiet_membership: opts.quiet_membership }),
        ...(opts.anonymous === undefined ? {} : { anonymous: opts.anonymous }),
        ...(opts.activation_requirements === undefined ? {} : { activation_requirements: opts.activation_requirements }),
      }), 'room.create');
      if (!result.identity_cid)
        throw new CoworkProtocolError('room.create', 'created room did not establish an identity CID');
      return { room_id: result.room_id, identity_name: result.identity_name, identity_cid: result.identity_cid };
    },
    async acceptInvite(roomId, invite, opts) {
      const receipt = object(await call('room.accept', {
        room_id: roomId,
        role: opts.role,
        invite,
        expected_cid: opts.expected_cid,
      }), 'room.accept', 'receipt');
      const state = seatState(receipt.state, 'room.accept');
      if (state === 'removed') throw new CoworkProtocolError('room.accept', 'accepted seat cannot be removed');
      return {
        seat_cid: address(receipt.identity, 'room.accept', 'receipt.identity'),
        seat_state: state,
      };
    },
    async admitLocal(roomId, opts) {
      const operation = 'room.admit-local';
      const receipt = object(await call(operation, { room_id: roomId, ...opts }), operation, 'receipt');
      const identity = address(receipt.identity, operation, 'receipt.identity');
      if (receipt.room_id !== roomId || receipt.state !== 'active' || receipt.role !== opts.role
          || identity !== canonicalAddress(opts.identity))
        throw new CoworkProtocolError(operation, 'receipt does not match the requested admission');
      return { seat_cid: identity, seat_state: 'active' };
    },
    async issueInvite(roomId, opts) {
      const receipt = object(await call('room.invite', {
        room_id: roomId,
        mode: opts.mode ?? 'public',
        role: opts.role,
        min_accepts: opts.min_accepts,
      }), 'room.invite', 'receipt');
      const invite = object(receipt.invite, 'room.invite', 'receipt.invite');
      return {
        invite: string(receipt.blob, 'room.invite', 'receipt.blob'),
        invite_id: string(invite.invite_id, 'room.invite', 'receipt.invite.invite_id'),
        min_accepts: typeof invite.min_accepts === 'number'
          ? invite.min_accepts : opts.min_accepts,
      };
    },
    async revokeInvite(roomId, inviteId) {
      await call('room.revoke', { room_id: roomId, invite_id: inviteId });
    },
    async setRoleBriefing(roomId, opts) {
      const result = object(await call('room.briefing.role.set', {
        room_id: roomId, role: opts.role, text: opts.text,
      }), 'room.briefing.role.set', 'room');
      const briefings = object(
        result.role_briefings, 'room.briefing.role.set', 'room.role_briefings');
      const briefing = object(
        briefings[opts.role], 'room.briefing.role.set', `room.role_briefings.${opts.role}`);
      return {
        role: opts.role,
        text: text(briefing.text, 'room.briefing.role.set', 'briefing.text'),
        version: positiveInteger(
          briefing.version, 'room.briefing.role.set', 'briefing.version'),
        updated_at: string(
          briefing.updated_at, 'room.briefing.role.set', 'briefing.updated_at'),
      };
    },
    async getHistory(roomId, opts = {}) {
      const result = await call('room.history', {
        room_id: roomId,
        ...(opts.after === undefined ? {} : { after: opts.after }),
        ...(opts.limit === undefined ? {} : { limit: opts.limit }),
        view: 'operator',
      });
      if (!Array.isArray(result))
        throw new CoworkProtocolError('room.history', 'result must be an array');
      const raw = result.map(record => object(record, 'room.history', 'record'));
      const records = raw.flatMap(record => {
        const projected = projectHistoryRecord(record);
        return projected ? [projected] : [];
      });
      const next_after = raw.length === 0 ? (opts.after ?? 0) : Math.max(...raw.map(record =>
        positiveInteger(record.seq, 'room.history', 'record.seq')));
      return { records, raw_count: raw.length, next_after };
    },
    async getRoom(roomId) {
      try { return projectRoom(await call('room.show', { room_id: roomId }), 'room.show'); }
      catch (error) {
        if (error instanceof CoworkProtocolError && error.code === 'not_found') return undefined;
        throw error;
      }
    },
    async listRooms() {
      const result = await call('room.list', {});
      if (!Array.isArray(result)) throw new CoworkProtocolError('room.list', 'result must be an array');
      return result.map((room) => projectRoom(room, 'room.list'));
    },
    async closeRoom(roomId) { await call('room.close', { room_id: roomId }); },
    async deleteRoom(roomId) {
      await call('room.delete', { room_id: roomId, confirm: true });
    },
    async getSeats(roomId) {
      const result = await call('room.participants', { room_id: roomId });
      if (!Array.isArray(result)) throw new CoworkProtocolError('room.participants', 'result must be an array');
      return result.map((seat) => projectSeat(seat, 'room.participants'));
    },
    async removeParticipant(roomId, identity) {
      const operation = 'room.participant.remove';
      const room = object(await call('room.show', { room_id: roomId }), 'room.show', 'room');
      if (!Array.isArray(room.seats)) throw new CoworkProtocolError('room.show', 'room.seats must be an array');
      const wanted = canonicalAddress(identity);
      const seat = (room.seats as unknown[]).map(value => object(value, 'room.show', 'seat')).find(value =>
        typeof value.identity === 'string' && canonicalAddress(value.identity) === wanted
        && ['active', 'pending'].includes(String(value.state ?? value.seat_state)));
      if (!seat) return { removed: false };
      const participant = string(seat.participant_id, 'room.show', 'seat.participant_id');
      const receipt = object(await call(operation, { room_id: roomId, participant }), operation, 'receipt');
      if (receipt.participant_id !== participant)
        throw new CoworkProtocolError(operation, 'receipt does not match the requested removal');
      return { removed: true };
    },
    async setRoleCommands(roomId, opts) {
      const result = await call('room.command.role.set', {
        room_id: roomId, role: opts.role, commands: opts.commands,
      });
      if (!Array.isArray(result))
        throw new CoworkProtocolError('room.command.role.set', 'result must be an array');
    },
    async recoverRoom(roomId) {
      // Cowork performs packet/state reconciliation during daemon recovery.
      // Its `room.recover` RPC is specifically invite-receipt recovery, so a
      // Fleet reconciliation pass must read `room.show`, not mutate invites.
      return projectRoom(await call('room.show', { room_id: roomId }), 'room.show');
    },
  };
}
