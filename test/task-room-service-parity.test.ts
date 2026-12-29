import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { associateRoomNotifications } from '../src/notifications/mission-ownership.js';
import {
  activateTask, beginTaskTerminalIntent, completeTask, createTask, getTask, updateTaskMembers, updateTaskRoom,
} from '../src/rooms-tasks/task-state.js';
import {
  activateRoom, advanceSaga, closeRoom, createRoomRecord, getRoomRecord, setSagaError,
  setOwnerSeat, updateMemberSeats, updateMemberStartup, roomsDir,
} from '../src/rooms-tasks/room-state.js';
import { acceptTaskTerminalIntent } from '../src/rooms-tasks/terminal.js';
import { snapshotTemplate } from '../src/rooms-tasks/templates.js';
import { readLaunchSnapshot } from '../src/rooms-tasks/launch-snapshot.js';
import type { FleetConfig } from '../src/config.js';
import { CoworkProtocolError, type CoworkAdapter } from '../src/rooms-tasks/cowork-adapter.js';
import type { TemplateDefinition } from '../src/rooms-tasks/types.js';
import { writeV2Fixture } from './v2-fixture.js';
import {
  beginFleetAuditCollection, consumeFleetAuditCollection, renderFleetLifecycleEvent,
  setFleetAuditLifecycleCheckpoint,
} from '../src/fleet-command-audit.js';
import { deriveTaskRoomName } from '../src/rooms-tasks/task-room-name.js';

const definition: TemplateDefinition = {
  name: 'empty-team', version: 1, description: 'No members', members: [],
  contract: 'Execute the task.',
};

function config(): FleetConfig {
  return {
    roles: [], vars: {}, defaults: {}, files: [], startStaggerMs: 0, diagnostics: [],
    watchdogs: [], loops: [], roomTemplates: { 'empty-team': definition },
    agentTemplates: { Dev: { role: { inline: {} }, brain: { inline: { harness: 'codex' } },
      permissions: { approval: 'allow', filesystem: 'unrestricted', unattended: 'wait' } } },
    resolveAgentDefinition: (id: string, value: any) => ({ name: id,
      harness: value.brain.inline.harness, permissions: value.permissions,
      monitor: { mode: 'fleet' }, session: 'acp' }),
    rooms: { owner: { role: 'Owner' }, defaults: { attach_owner: false } },
  } as FleetConfig;
}

function cowork() {
  const createRoom = vi.fn(async () => ({
    room_id: 'room-shared', identity_name: 'Room', identity_cid: 'room-cid',
  }));
  return {
    createRoom,
    adapter: {
      createRoom,
      acceptInvite: vi.fn(), issueInvite: vi.fn(), revokeInvite: vi.fn(),
      setRoleBriefing: vi.fn(), setRoleCommands: vi.fn(), getHistory: vi.fn(), getRoom: vi.fn(async (id: string) => {
        const room = getRoomRecord(id);
        return room && { ...room, identity_cid: room.room_identity_cid,
          seats: [...room.member_seats.map(seat => ({ ...seat, display_name: seat.role_name,
            role: seat.cowork_role })), ...(room.owner_seat_cid ? [{
              identity_cid: room.owner_seat_cid, seat_state: 'active', role: 'Owner',
            }] : [])],
        };
      }), listRooms: vi.fn(),
      closeRoom: vi.fn(), deleteRoom: vi.fn(), getSeats: vi.fn(), recoverRoom: vi.fn(),
      available: vi.fn(),
    } as unknown as CoworkAdapter,
  };
}

let root: string;
let previousHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-task-service-'));
  previousHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = root;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME;
  else process.env.OURS_FLEET_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

// Reproduce pre-upgrade single-room records, including retries of create
// and late template assignment. These tests inject the original provisioner
// and assert room_id, durable seat snapshots and publication recovery.
vi.mock('../src/rooms-tasks/template-layout.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/rooms-tasks/template-layout.js')>()),
  templateLayout: () => undefined,
}));

function service(fake: CoworkAdapter): TaskRoomApplicationService {
  return new TaskRoomApplicationService(undefined, {
    loadConfiguration: config, cowork: () => fake, binPath: () => '/fleet',
    provisionMembers: vi.fn(),
  });
}

describe('pre-upgrade task create/start surface parity', () => {
  it.each(['persist_intent', 'create_room'] as const)('recovers orphan room publication at %s without duplicate creation', async phase => {
    const cfg = config();
    const snapshot = snapshotTemplate(definition, cfg.agentTemplates);
    const task = createTask({ title: 'Orphan publication', start: true,
      template: { name: snapshot.name, version: snapshot.version, content_hash: snapshot.content_hash } });
    createRoomRecord({ room_id: 'orphan', room_name: 'Orphan', room_identity_cid: 'room-cid',
      task_id: task.task_id, template_snapshot: snapshot });
    if (phase === 'create_room') advanceSaga('orphan', phase, 1);
    const h = cowork();
    const provision = vi.fn(async ({ roomId, taskId }: { roomId: string; taskId?: string }) => {
      if (taskId) activateTask(taskId);
      return activateRoom(roomId);
    });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision });
    await app.continueTaskProvisioning({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id });
    expect(getTask(task.task_id).room_id).toBe('orphan');
    expect(getRoomRecord('orphan')?.saga.phase).toBe('create_members');
    await app.continueTaskProvisioning({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id });
    expect(getTask(task.task_id).state).toBe('active');
    expect(h.createRoom).not.toHaveBeenCalled();
    expect(provision).toHaveBeenCalledOnce();
  });

  it('reuses a published room while the original creator is still attaching its owner', async () => {
    const cfg = config();
    cfg.rooms!.defaults!.attach_owner = true;
    cfg.ownerInvite = 'test-invite';
    const snapshot = snapshotTemplate(definition, cfg.agentTemplates);
    const task = createTask({ title: 'Concurrent publication', start: true,
      template: { name: snapshot.name, version: snapshot.version, content_hash: snapshot.content_hash } });
    const h = cowork();
    let attaching!: () => void, release!: () => void;
    const started = new Promise<void>(r => { attaching = r; });
    const gate = new Promise<void>(r => { release = r; });
    vi.mocked(h.adapter.acceptInvite).mockImplementation(async () => {
      attaching(); await gate; return { seat_cid: 'owner-cid' } as never;
    });
    const provision = vi.fn(async ({ roomId, taskId }: { roomId: string; taskId?: string }) => {
      if (taskId) activateTask(taskId);
      return activateRoom(roomId);
    });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision });
    // The second publisher holds the stale task captured before local linkage.
    const first = app.continueTaskProvisioning({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id });
    try {
      await started;
      // Enter the publication boundary with that stale task, as an independent
      // process waiting on the snapshot lock would after the creator releases it.
      await app['provisionRoom'](cfg, task, snapshot, room => {
        updateTaskRoom(task.task_id, room.room_id, room.room_identity_cid!);
      });
      expect(h.createRoom).toHaveBeenCalledOnce();
      expect(h.adapter.acceptInvite).toHaveBeenCalledOnce();
      expect(getRoomRecord('room-shared')?.saga.phase).toBe('attach_owner');
    } finally { release(); }
    await first;
    expect(getTask(task.task_id).state).toBe('active');
    expect(provision).toHaveBeenCalledOnce();
  });

  it.each([true, false])('seals planned role counts before any Owner attachment (owner=%s)', async (attachOwner) => {
    const team: TemplateDefinition = { name: 'planned', version: 1, description: 'Plan', contract: 'Wait.',
      members: [{ slot: 'dev', role: 'Developer', count: 2, agent_template: 'Dev' },
        { slot: 'extra', role: 'Developer', count: 1, agent_template: 'Dev' }] };
    const cfg = { ...config(), ownerInvite: 'OWNER-INVITE', roomTemplates: { planned: team },
      rooms: { owner: { role: 'Owner' }, defaults: { attach_owner: attachOwner } } } as FleetConfig;
    const h = cowork();
    vi.mocked(h.adapter.acceptInvite).mockResolvedValue({seat_cid:'owner-cid',seat_state:'active'});
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet',
      provisionMembers: vi.fn(async ({roomId}) => getRoomRecord(roomId)!) });
    await app.createTask({actor:{kind:'local_control',surface:'cli'},title:'Whole team',template:'planned',origin:{type:'cli'}});
    expect(h.createRoom).toHaveBeenCalledWith(expect.objectContaining({activation_requirements:
      [...(attachOwner ? [{role:'Owner',count:1}] : []),{role:'Developer',count:3}]}));
    if (attachOwner) expect(h.createRoom.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(h.adapter.acceptInvite).mock.invocationCallOrder[0]);
    else expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
  });

  it.each([['single', 1], ['pair', 2], ['team', 3]] as const)(
    'emits one canonical Task-ready lifecycle event for a %s launch',
    async (name, count) => {
      const members: TemplateDefinition = { name, version: 1, description: name,
        contract: 'Execute.', members: [{ slot: 'member', role: 'Developer', count, agent_template: 'Dev' }] };
      const cfg = { ...config(), roomTemplates: { [name]: members } } as FleetConfig;
      const h = cowork();
      const provision = vi.fn(async ({ roomId, taskId }: { roomId: string; taskId: string }) => {
        const seats = Array.from({ length: count }, (_, index) => ({
          role_name: `member-${index + 1}`, slot: 'member', cowork_role: 'Developer',
          identity_cid: `cid-${index + 1}`, seat_state: 'active' as const,
          launch: { state: 'launched' as const, attempt: 1, updated_at: new Date().toISOString() },
        }));
        updateMemberSeats(roomId, seats);
        updateTaskMembers(taskId, seats.map(seat => ({ name: seat.role_name,
          identity_cid: seat.identity_cid, slot: seat.slot, cowork_role: seat.cowork_role })));
        activateTask(taskId);
        return activateRoom(roomId);
      });
      const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
        cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
      beginFleetAuditCollection();
      const task = await app.createTask({ actor: { kind: 'local_control', surface: 'cli' },
        title: `${name} launch`, template: name, origin: { type: 'cli' } });
      const events = consumeFleetAuditCollection().presentations ?? [];
      expect(task.state).toBe('active');
      expect(events).toEqual([
        expect.objectContaining({ kind: 'task', operation: 'work', id: task.task_id,
          title: `${name} launch`, roomId: 'room-shared', roomName: expect.any(String),
          eventId: expect.stringMatching(/^task-ready:/), agents: expect.any(Array) }),
      ]);
      expect((events[0] as { agents: unknown[] }).agents).toHaveLength(count);
    },
  );

  it('does not emit a provisioning transition before members are ready', async () => {
    const members: TemplateDefinition = { name: 'timing', version: 1, description: 'Timing',
      contract: 'Execute.', members: [{ slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' }] };
    const cfg = { ...config(), roomTemplates: { timing: members } } as FleetConfig;
    const h = cowork();
    const checkpoint = vi.fn();
    setFleetAuditLifecycleCheckpoint(checkpoint);
    const provision = vi.fn(async ({ roomId, taskId }: { roomId: string; taskId: string }) => {
      expect(checkpoint).not.toHaveBeenCalled();
      updateMemberSeats(roomId, [{ role_name: 'dev-1', slot: 'dev', cowork_role: 'Developer',
        identity_cid: 'cid-dev', seat_state: 'active', launch: {
          state: 'launched', attempt: 1, updated_at: new Date().toISOString() } }]);
      updateTaskMembers(taskId, [{ name: 'dev-1', identity_cid: 'cid-dev', slot: 'dev', cowork_role: 'Developer' }]);
      activateTask(taskId);
      return activateRoom(roomId);
    });
    try {
      const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
        cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
      beginFleetAuditCollection();
      await app.createTask({ actor: { kind: 'local_control', surface: 'cli' }, title: 'Timing',
        template: 'timing', origin: { type: 'cli' } });
      expect(checkpoint).not.toHaveBeenCalled();
      expect(consumeFleetAuditCollection().presentations).toEqual([
        expect.objectContaining({ kind: 'task', operation: 'work', title: 'Timing' }),
      ]);
    } finally { setFleetAuditLifecycleCheckpoint(undefined); }
  });

  it('does not claim Room activation or Task work while member seats are still pending', async () => {
    const members: TemplateDefinition = { name: 'members', version: 1, description: 'Members',
      contract: 'Execute.', members: [{ slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' }] };
    const cfg = { ...config(), roomTemplates: { members } } as FleetConfig;
    const h = cowork();
    const provision = vi.fn(async ({ roomId }: { roomId: string }) => getRoomRecord(roomId)!);
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
    beginFleetAuditCollection();
    const task = await app.createTask({ actor: { kind: 'local_control', surface: 'cli' },
      title: 'Waiting seats', template: 'members', origin: { type: 'cli' } });
    const events = consumeFleetAuditCollection().presentations ?? [];
    expect(task.state).toBe('provisioning');
    expect(events).toEqual([expect.objectContaining({
      kind: 'lifecycle_failure', resource: 'Task', category: 'provision_pending',
      id: task.task_id, label: 'Waiting seats',
    })]);
  });

  it('keeps a transient member failure resumable with a truthful pending notice', async () => {
    const members: TemplateDefinition = { name: 'members', version: 1, description: 'Members',
      contract: 'Execute.', members: [{ slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' }] };
    const cfg = { ...config(), roomTemplates: { members } } as FleetConfig;
    const snapshot = snapshotTemplate(members, cfg.agentTemplates);
    const task = createTask({ title: 'Failing start', origin: { type: 'cli' }, start: false,
      template: { name: snapshot.name, version: snapshot.version, content_hash: snapshot.content_hash } });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => cowork().adapter, binPath: () => '/fleet',
      provisionMembers: vi.fn(async () => { throw new Error('member launch failed'); }) as any });
    beginFleetAuditCollection();
    await expect(app.startTask({ actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id }))
      .resolves.toMatchObject({ state: 'provisioning', room_id: 'room-shared' });
    expect(consumeFleetAuditCollection().presentations).toEqual([
      expect.objectContaining({ kind: 'lifecycle_failure', resource: 'Task',
        category: 'provision_pending', id: task.task_id, label: 'Failing start' }),
    ]);
  });

  it('repairs created before ready after a crash between durable Room linkage and notification', async () => {
    const h = cowork();
    const app = service(h.adapter);
    const template = snapshotTemplate(definition, config().agentTemplates);
    const task = createTask({ title: 'Crash window', origin: { type: 'cli' }, start: true,
      template: { name: template.name, version: template.version, content_hash: template.content_hash } });
    const room = createRoomRecord({ room_id: 'room-after-crash', room_name: 'Crash window',
      room_identity_cid: 'room-cid', task_id: task.task_id, template_snapshot: template,
      room_policy: { anonymous: false } });
    updateTaskRoom(task.task_id, room.room_id, 'room-cid');
    activateRoom(room.room_id);
    activateTask(task.task_id);

    beginFleetAuditCollection();
    await expect(app.awaitTaskProvisioning({ actor: { kind: 'authenticated_owner',
      surface: 'messenger', cid: 'owner' }, taskId: task.task_id, waitMs: 0 }))
      .resolves.toMatchObject({ kind: 'ready' });
    expect(consumeFleetAuditCollection().presentations).toEqual([
      expect.objectContaining({ kind: 'task', operation: 'work', id: task.task_id,
        title: 'Crash window', roomId: room.room_id, roomName: 'Crash window',
        eventId: expect.stringMatching(/^task-ready:/) }),
    ]);
  });

  it('omits verbose seat launch presentations from the concise ready notice', async () => {
    const members: TemplateDefinition = { name: 'members', version: 1, description: 'Members',
      contract: 'Execute.', members: [{ slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' }] };
    const cfg = { ...config(), roomTemplates: { members } } as FleetConfig;
    const h = cowork();
    const presentation = {
      version: 1 as const, template: 'Dev',
      role: { kind: 'inline' as const, fingerprint: 'abcdefabcdef' },
      brain: { kind: 'inline' as const, fingerprint: '0f1e2d3c4b5a' },
      harness: 'codex', session: 'acp' as const, model: 'gpt-test', effort: 'medium',
      mission: 'Developer',
      approval: 'allow' as const, filesystem: 'unrestricted' as const, unattended: 'wait' as const,
      permissionMode: { fleetMode: 'allow' as const, nativeMode: 'full-access' },
      monitor: { mode: 'fleet' as const, interrupt: true },
    };
    const provision = vi.fn(async ({ roomId, taskId }: { roomId: string; taskId: string }) => {
      updateMemberSeats(roomId, [{ role_name: 'member-dev', slot: 'dev', cowork_role: 'Developer',
        identity_cid: 'cid-member-dev', seat_state: 'active' }]);
      updateMemberStartup(roomId, 'member-dev', { launch: {
        state: 'launched', attempt: 1, presentation, updated_at: new Date().toISOString() } });
      updateTaskMembers(taskId, [{ name: 'member-dev', identity_cid: 'cid-member-dev',
        slot: 'dev', cowork_role: 'Developer' }]);
      activateTask(taskId);
      return activateRoom(roomId);
    });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
    beginFleetAuditCollection();
    const task = await app.createTask({ actor: { kind: 'local_control', surface: 'cli' },
      title: 'Configured', template: 'members', origin: { type: 'cli' } });
    const events = consumeFleetAuditCollection().presentations ?? [];
    expect(task.state).toBe('active');
    const ready = events.find(event => event.kind === 'task' && event.operation === 'work')!;
    expect(ready).toMatchObject({ roomId: 'room-shared', roomName: expect.any(String),
      agents: [{ name: 'member-dev', role: 'Developer', configuration: presentation }] });
    expect(renderFleetLifecycleEvent(ready)).toContain('- **Team:** 1 Agent');
    expect(renderFleetLifecycleEvent(ready)).not.toContain('Mission');
  });

  it('runs the extracted complete provision flow for create', async () => {
    const h = cowork();
    const result = await service(h.adapter).createTask({
      actor: { kind: 'local_control', surface: 'cli' },
      title: 'Ship', template: 'empty-team', origin: { type: 'cli' },
    });
    expect(result.layout).toBeUndefined();
    expect(result).toMatchObject({ state: 'active', room_id: 'room-shared', room_identity_cid: 'room-cid' });
    expect(getRoomRecord('room-shared')).toMatchObject({ task_id: result.task_id, state: 'active' });
    expect(h.createRoom).toHaveBeenCalledOnce();
  });

  it('uses the template anonymous flag when no explicit override is supplied', async () => {
    const cfg = { ...config(), roomTemplates: {
      'empty-team': { ...definition, room: { anonymous: true } },
    } } as FleetConfig;
    const h = cowork();
    const app = new TaskRoomApplicationService(undefined, {
      loadConfiguration: () => cfg, cowork: () => h.adapter, binPath: () => '/fleet',
      provisionMembers: vi.fn(),
    });
    const result = await app.createTask({
      actor: { kind: 'local_control', surface: 'cli' }, title: 'Anonymous from template',
      template: 'empty-team', origin: { type: 'cli' },
    });

    expect(h.createRoom).toHaveBeenCalledWith(expect.objectContaining({ anonymous: true }));
    expect(result.execution_plan?.room_policy).toEqual({ anonymous: true });
  });

  it('lets an explicit CLI-style override disable template anonymity', async () => {
    const anonymousDefinition: TemplateDefinition = {
      ...definition, room: { anonymous: true },
    };
    const cfg = { ...config(), roomTemplates: { 'empty-team': anonymousDefinition } } as FleetConfig;
    const h = cowork();
    const app = new TaskRoomApplicationService(undefined, {
      loadConfiguration: () => cfg, cowork: () => h.adapter, binPath: () => '/fleet',
      provisionMembers: vi.fn(),
    });
    const result = await app.createTask({
      actor: { kind: 'local_control', surface: 'cli' }, title: 'Public override',
      template: 'empty-team', anonymous: false, origin: { type: 'cli' },
    });

    expect(h.createRoom).toHaveBeenCalledWith(expect.objectContaining({ anonymous: false }));
    expect(result.execution_plan?.room_policy).toEqual({ anonymous: false });
    expect(getRoomRecord(result.room_id!)?.room_policy).toEqual({ anonymous: false });
  });

  it('pins a sealed execution plan for template-only backlog creation and starts after config removal', async () => {
    const h = cowork();
    let current = config();
    const app = new TaskRoomApplicationService(undefined, {
      loadConfiguration: () => current, cowork: () => h.adapter, binPath: () => '/fleet',
      provisionMembers: vi.fn(),
    });
    const backlog = await app.createTask({ actor: { kind: 'local_control', surface: 'cli' },
      title: 'Pinned backlog', template: 'empty-team', backlog: true, anonymous: true,
      origin: { type: 'cli' } });
    expect(backlog).toMatchObject({ state: 'backlog', execution_plan: {
      schema_version: 1, plan_hash: expect.any(String), room_policy: { anonymous: true }, snapshot: {
        name: 'empty-team', launch_snapshot_hash: expect.any(String),
      },
    } });
    current = { ...current, roomTemplates: {} };
    const started = await app.startTask({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: backlog.task_id, template: 'empty-team@1' });
    expect(started).toMatchObject({ state: 'active', room_id: 'room-shared',
      execution_plan: { plan_hash: backlog.execution_plan!.plan_hash, room_policy: { anonymous: true } } });
    expect(h.createRoom).toHaveBeenCalledOnce();
    expect(h.createRoom).toHaveBeenCalledWith(expect.objectContaining({ anonymous: true }));
  });

  it('compares the complete active plan when either template or members is supplied', async () => {
    const memberDefinition: TemplateDefinition = { name: 'member-team', version: 1,
      description: 'Member team', members: [
        { slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' },
      ] };
    let cfg = { ...config(), roomTemplates: { 'member-team': memberDefinition, 'empty-team': definition }, agentTemplates: {
      Dev: { role: { inline: {} }, brain: { inline: { harness: 'codex' } },
        permissions: { approval: 'ask' } },
    }, resolveAgentDefinition: (id: string, value: any) => ({ name: id,
      harness: value.brain.inline.harness, harness_options: value.brain.inline.harness_options,
      permissions: { approval: 'allow', filesystem: 'unrestricted', unattended: 'wait' },
      monitor: { mode: 'fleet' }, session: 'acp' }) } as unknown as FleetConfig;
    const h = cowork();
    const provision = vi.fn(async ({ roomId, taskId }: { roomId: string; taskId?: string }) => {
      updateMemberSeats(roomId, [{ role_name: 'dev', identity_cid: 'dev-cid', invite_id: 'invite',
        slot: 'dev', cowork_role: 'Developer', seat_state: 'active',
        launch: { state: 'launched', attempt: 1, launch_id: 'launch', updated_at: new Date().toISOString() } }]);
      const room = activateRoom(roomId); if (taskId) activateTask(taskId); return room;
    });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any,
      liveReadiness: {
        supervisor: () => ({ version: 1, role: 'dev', launchId: 'launch', phase: 'active', createdAt: '' }),
        liveness: async () => 'running',
        readiness: () => ({ room: 'room-shared', invite: 'invite', cid: 'dev-cid', generation: 1 }),
        control: async () => ({ version: 1, id: 'probe', ok: true, result: { alive: true, readiness: 'idle' } }),
      } });
    const members = { dev: { approval: 'allow' as const, loops: { progress: {
      interval: '1m', initial_delay: '0s', prompt: 'SEALED_IDEMPOTENT_LOOP',
    } } } };
    const active = await app.createTask({ actor: { kind: 'local_control', surface: 'cli' },
      title: 'Active plan', template: 'member-team', members, origin: { type: 'cli' } });
    expect(active.state).toBe('active');
    await expect(app.observeTaskReadiness(active.task_id)).resolves.toEqual({ state: 'ready' });
    const sealedHash = active.execution_plan!.snapshot.launch_snapshot_hash!;
    expect(JSON.stringify(readLaunchSnapshot(sealedHash))).toContain('SEALED_IDEMPOTENT_LOOP');
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id, template: 'member-team', members }))
      .resolves.toMatchObject({ status: 'already_active' });
    cfg = { ...cfg, roomTemplates: {}, agentTemplates: {} } as FleetConfig;
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id, members }))
      .resolves.toMatchObject({ status: 'already_active' });
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id, template: 'member-team@1' }))
      .resolves.toMatchObject({ status: 'already_active' });
    cfg = { ...config(), roomTemplates: { 'member-team': memberDefinition, 'empty-team': definition },
      agentTemplates: { Dev: { role: { inline: {} }, brain: { inline: { harness: 'codex' } },
        permissions: { approval: 'ask' } } }, resolveAgentDefinition: cfg.resolveAgentDefinition } as FleetConfig;
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id, members: { dev: { approval: 'ask' } } }))
      .rejects.toMatchObject({ code: 'template_mismatch' });
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id, members: { dev: { approval: 'allow', loops: { progress: {
        interval: '2m', prompt: 'DIFFERENT_LOOP',
      } } } } }))
      .rejects.toMatchObject({ code: 'template_mismatch' });
    const remoteHealthy = await h.adapter.getRoom(active.room_id!);
    vi.mocked(h.adapter.getRoom).mockResolvedValue({ ...remoteHealthy!, seats: [] });
    const durableBefore = JSON.stringify([getTask(active.task_id), getRoomRecord(active.room_id!)]);
    for (const request of [{}, { template: 'member-team' }, { members }]) {
      await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
        taskId: active.task_id, ...request })).rejects.toMatchObject({ code: 'task_not_ready',
        fields: { readiness: 'degraded', reason: 'member_seat_mismatch' } });
    }
    await expect(app.awaitTaskProvisioning({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id })).rejects.toMatchObject({ code: 'task_not_ready' });
    await expect(app.observeTaskReadiness(active.task_id)).resolves.toMatchObject({ state: 'degraded', reason: 'member_seat_mismatch' });
    expect(JSON.stringify([getTask(active.task_id), getRoomRecord(active.room_id!)])).toBe(durableBefore);
    expect(provision).toHaveBeenCalledOnce();
    expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
    expect(h.adapter.issueInvite).not.toHaveBeenCalled();
    expect(h.adapter.recoverRoom).not.toHaveBeenCalled();
    vi.mocked(h.adapter.getRoom).mockResolvedValue(remoteHealthy);
    expect(JSON.stringify(readLaunchSnapshot(sealedHash))).toContain('SEALED_IDEMPOTENT_LOOP');
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: active.task_id, template: 'empty-team' }))
      .rejects.toMatchObject({ code: 'template_mismatch' });
    expect(h.createRoom).toHaveBeenCalledOnce();
  });

  it('rejects full-resolution member policy errors before task transition, snapshots, or Cowork', async () => {
    const configPath = join(root, 'fleet.yaml');
    writeV2Fixture(configPath, { roles: {}, rooms: { owner: { role: 'Owner' },
      defaults: { attach_owner: false } }, room_templates: { members: { version: 1,
      description: 'members', members: [{ slot: 'dev', role: 'Developer', count: 1,
        agent_template: 'Dev' }] } } });
    const templatePath = join(root, 'fleet', 'agent_templates', 'Dev.yaml');
    writeFileSync(templatePath, [
      'role: { inline: { mission: work } }',
      'brain: { inline: { harness: codex, session: acp, model: gpt-5.6-sol } }',
      'permissions: { approval: allow, filesystem: unrestricted, unattended: wait }', '',
    ].join('\n'), { mode: 0o600 }); chmodSync(templatePath, 0o600);
    const h = cowork();
    const app = new TaskRoomApplicationService(configPath, { cowork: () => h.adapter,
      binPath: () => '/fleet', provisionMembers: vi.fn() });
    const invalid = [
      { brain: { inline: { harness: 'codex', session: 'invalid' } } },
      { monitor: { mode: 'invalid' } },
      { brain: { inline: { harness: 'codex', session: 'acp', model: 'gpt-5.6-sol',
        harness_options: { approval: 'never' } } }, permissions: {
        approval: 'ask', filesystem: 'workspace', unattended: 'wait' } },
      { permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' } },
    ];
    for (const overrides of invalid) {
      const task = createTask({ title: 'Invalid member', origin: { type: 'cli' }, start: false });
      await expect(app.startTask({ actor: { kind: 'local_control', surface: 'cli' },
        taskId: task.task_id, template: 'members', members: { dev: { overrides: overrides as any } } }))
        .rejects.toThrow();
      expect(getTask(task.task_id).state).toBe('backlog');
      expect(getTask(task.task_id).execution_plan).toBeUndefined();
      expect(existsSync(join(root, 'launch-snapshots'))).toBe(false);
    }
    expect(h.createRoom).not.toHaveBeenCalled();
  });

  it('keeps the canonical persisted name unchanged through provisioning replay', async () => {
    const title = 'Fix inconsistent local/UTC chat timestamps in messenger-server';
    const h = cowork();
    const app = service(h.adapter);
    const task = await app.createTask({
      actor: { kind: 'local_control', surface: 'cli' }, title,
      template: 'empty-team', origin: { type: 'cli' },
    });
    const expected = deriveTaskRoomName(title, task.task_id, task.key);
    expect(task.title).toBe(title);
    expect(getRoomRecord('room-shared')?.room_name).toBe(expected);
    h.createRoom.mockClear();
    expect(await app.continueTaskProvisioning({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
    })).toMatchObject({ kind: 'no_op', room: { room_name: expected } });
    expect(h.createRoom).not.toHaveBeenCalled();
    expect(getRoomRecord('room-shared')?.room_name).toBe(expected);
  });

  it('stops background provisioning when a terminal intent has been accepted', async () => {
    const h = cowork();
    const app = service(h.adapter);
    const task = createTask({ title: 'Cancelled provisioning', origin: { type: 'cli' } });
    updateTaskRoom(task.task_id, 'missing-room', 'room-cid');
    beginTaskTerminalIntent(task.task_id, { kind: 'cancelled', roomId: 'missing-room' });
    expect(await app.continueTaskProvisioning({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id })).toMatchObject({ kind: 'no_op' });
    expect(app.taskProvisioningOutcome(task.task_id).next_action).toContain('cancel');
    expect(h.createRoom).not.toHaveBeenCalled();
  });

  it('reports a member launch failure as requiring explicit intervention, not an automatic invite retry', () => {
    const app = service(cowork().adapter);
    const task = createTask({ title: 'Failed member', origin: { type: 'cli' } });
    createRoomRecord({ room_id: 'room-member-fail', room_name: 'Room', task_id: task.task_id });
    updateTaskRoom(task.task_id, 'room-member-fail', 'room-cid');
    setSagaError('room-member-fail', 'launch failure', 'Inspect then retry', 'member_failed');
    expect(app.taskProvisioningOutcome(task.task_id).next_action).toContain('task start');
  });

  it('continues a pre-room title validation failure through the canonical provision boundary', async () => {
    const title = 'Fix inconsistent local/UTC chat timestamps in messenger-server';
    const h = cowork();
    h.createRoom.mockRejectedValueOnce(new Error('generated room identity name is invalid'));
    const app = service(h.adapter);
    await expect(app.createTask({
      actor: { kind: 'local_control', surface: 'cli' }, title,
      template: 'empty-team', origin: { type: 'cli' },
    })).rejects.toThrow('generated room identity name is invalid');
    const task = app.listTasks()[0]!;
    expect(task.room_id).toBeUndefined();
    expect(task.execution_plan?.snapshot.launch_snapshot_hash).toEqual(expect.any(String));
    const continuation = await app.continueTaskProvisioning({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
    });
    const expected = deriveTaskRoomName(title, task.task_id, task.key);
    expect(continuation).toMatchObject({
      kind: 'provisioning_resumed', task: { title, room_id: 'room-shared' },
      room: { room_name: expected }, issues: [{ code: 'provisioning_resumed' }],
    });
    expect(h.createRoom).toHaveBeenCalledTimes(2);
    expect(h.createRoom).toHaveBeenLastCalledWith(expect.objectContaining({ room_name: expected }));
    expect(getTask(task.task_id).title).toBe(title);
    expect(getRoomRecord('room-shared')?.room_name).toBe(expected);
  });

  it('owns normalized list/detail reads including linked orchestration', async () => {
    const h = cowork();
    const app = service(h.adapter);
    const active = await app.createTask({
      actor: { kind: 'local_control', surface: 'cli' }, title: 'Linked',
      template: 'empty-team', origin: { type: 'cli' },
    });
    createTask({ title: 'Backlog', origin: { type: 'cli' }, start: false });
    expect(app.listTasks({ state: 'active' }).map(task => task.task_id)).toEqual([active.task_id]);
    expect(app.getTask(active.task_id)).toEqual({
      task: active, orchestration: getRoomRecord('room-shared'),
    });
  });

  it('owns block, unblock, review, and delete state mutations', async () => {
    const app = service(cowork().adapter);
    const task = createTask({ title: 'Lifecycle', origin: { type: 'cli' }, start: true });
    activateTask(task.task_id);
    expect(app.blockTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id, reason: 'deps',
    }).blocked?.reason).toBe('deps');
    expect(app.unblockTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id,
    }).blocked).toBeUndefined();
    expect(app.reviewTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id,
    }).state).toBe('review');
    completeTask(task.task_id);
    const accepted = await app.requestTaskDeletion({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id,
    });
    expect(accepted.status).toBe('accepted');
    const settled = await app.settleTaskDeletion({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
    });
    expect(settled.deleted).toBe(true);
    expect(await app.requestTaskDeletion({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id,
    })).toEqual({ status: 'already_absent' });
  });

  it('archives linked rooms on both completion and cancellation', async () => {
    const app = service(cowork().adapter);
    const done = createTask({
      title: 'Done policy', origin: { type: 'cli' }, start: true, room_id: 'room-done',
    });
    activateTask(done.task_id);
    app.reviewTask({ actor: { kind: 'local_control', surface: 'cli' }, taskId: done.task_id });
    const completion = await app.completeTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: done.task_id,
    });
    expect(completion).toMatchObject({ settlementRequired: true, task: {
      state: 'review', terminal_intent: { kind: 'done', room_id: 'room-done' },
    } });

    const cancelled = createTask({
      title: 'Cancel policy', origin: { type: 'cli' }, start: false, room_id: 'room-cancel',
    });
    const cancellation = await app.cancelTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: cancelled.task_id,
    });
    expect(cancellation).toMatchObject({
      settlementRequired: true,
      task: { state: 'backlog', terminal_intent: { kind: 'cancelled', room_id: 'room-cancel' } },
    });
  });

  it('refuses internal settlement before constructing Cowork when rooms config is absent', async () => {
    const task = createTask({
      title: 'Pending cancel', origin: { type: 'cli' }, start: false, room_id: 'room-pending',
    });
    await acceptTaskTerminalIntent({
      taskId: task.task_id, kind: 'cancelled', roomId: task.room_id,
    });
    const coworkFactory = vi.fn();
    const app = new TaskRoomApplicationService(undefined, {
      loadConfiguration: () => ({
        roles: [], vars: {}, defaults: {}, files: [], startStaggerMs: 0, diagnostics: [],
        watchdogs: [], loops: [], roomTemplates: {},
      } as FleetConfig),
      cowork: coworkFactory,
    });
    await expect(app.settleTask({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
    })).rejects.toThrow('rooms: configuration is required before creating or querying rooms');
    expect(coworkFactory).not.toHaveBeenCalled();
  });

  it.each([
    ['waiting_owner_authorization', false],
    ['waiting_owner_invite', true],
    ['owner_cid_mismatch', false],
  ] as const)('keeps detached provisioning for %s through the internal Owner-seat path', async (detail, existing) => {
    const expected = agentId('owner') + '@' + 'a'.repeat(64);
    const cfg = { ...config(), ownerInvite: 'repaired-invite', ownerInviteFingerprint: 'fingerprint',
      rooms: { owner: { role: 'Owner', expected_cid: expected }, defaults: { attach_owner: false } } } as FleetConfig;
    const template = snapshotTemplate(definition, cfg.agentTemplates);
    const task = createTask({ title: detail, origin: { type: 'cli' }, start: true,
      room_id: `room-${detail}`, template: { name: template.name, version: template.version,
        content_hash: template.content_hash } });
    const room = createRoomRecord({ room_id: task.room_id!, room_name: task.title, task_id: task.task_id,
      template_snapshot: template, room_policy: { anonymous: false } });
    advanceSaga(room.room_id, 'attach_owner', 2);
    setSagaError(room.room_id, 'owner unavailable', 'repair owner configuration', detail);
    const h = cowork();
    h.adapter.recoverRoom = vi.fn(async () => ({
      room_id: room.room_id, state: 'active', anonymous: false, seats: [],
    })) as any;
    h.adapter.getSeats = vi.fn(async () => existing
      ? [{ identity_cid: expected.toLowerCase(), role: 'Owner', seat_state: 'active' }] : []) as any;
    h.adapter.acceptInvite = vi.fn(async () => ({ seat_cid: expected })) as any;
    const provision = vi.fn(async () => {
      activateRoom(room.room_id);
      activateTask(task.task_id);
      return getRoomRecord(room.room_id)!;
    });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });

    const result = await app.continueTaskProvisioning({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
    });

    expect(result).toMatchObject({ kind: 'provisioning_resumed' });
    expect(getRoomRecord(room.room_id)).toMatchObject({ owner_seat_cid: existing ? expected.toLowerCase() : expected });
    expect(h.adapter.acceptInvite).toHaveBeenCalledTimes(existing ? 0 : 1);
    expect(h.adapter.setRoleCommands).toHaveBeenCalledWith(room.room_id, {
      role: 'Owner', commands: ['*'],
    });
    expect(provision).toHaveBeenCalledOnce();
  });

  it.each([
    ['an explicit authorization blocker', true],
    ['a phase-only attach_owner crash', false],
  ] as const)('uses public task start to resume %s', async (_case, withDetail) => {
    const expected = agentId('owner') + '@' + 'e'.repeat(64);
    const cfg = { ...config(), ownerInvite: 'repaired-invite', ownerInviteFingerprint: 'fingerprint',
      rooms: { owner: { role: 'Owner', expected_cid: expected }, defaults: { attach_owner: true } } } as FleetConfig;
    const template = snapshotTemplate(definition, cfg.agentTemplates);
    const task = createTask({ title: _case, origin: { type: 'cli' }, start: true,
      room_id: `room-public-${String(withDetail)}`, template: { name: template.name,
        version: template.version, content_hash: template.content_hash } });
    updateTaskRoom(task.task_id, task.room_id!, 'room-cid');
    const room = createRoomRecord({ room_id: task.room_id!, room_name: task.title, room_identity_cid: 'room-cid',
      task_id: task.task_id, template_snapshot: template, room_policy: { anonymous: false } });
    advanceSaga(room.room_id, 'attach_owner', 2);
    if (withDetail)
      setSagaError(room.room_id, 'policy unavailable', 'restore Cowork', 'waiting_owner_authorization');
    const h = cowork();
    h.adapter.recoverRoom = vi.fn(async () => ({
      room_id: room.room_id, state: 'provisioning', anonymous: false, seats: [],
    })) as any;
    h.adapter.getSeats = vi.fn(async () => []) as any;
    h.adapter.acceptInvite = vi.fn(async () => ({ seat_cid: expected })) as any;
    const provision = vi.fn(async () => {
      activateRoom(room.room_id);
      activateTask(task.task_id);
      return getRoomRecord(room.room_id)!;
    });
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });

    const started = await app.startTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id,
    });

    expect(started.state).toBe('active');
    expect(getRoomRecord(room.room_id)).toMatchObject({ state: 'active', owner_seat_cid: expected });
    expect(h.adapter.setRoleCommands).toHaveBeenCalledWith(room.room_id, {
      role: 'Owner', commands: ['*'],
    });
    expect(h.adapter.acceptInvite).toHaveBeenCalledOnce();
    expect(provision).toHaveBeenCalledOnce();
  });

  it('persists Owner role commands before accepting the Owner invite', async () => {
    const expected = agentId('owner') + '@' + 'b'.repeat(64);
    const events: string[] = [];
    const h = cowork();
    h.adapter.setRoleCommands = vi.fn(async () => { events.push('policy'); });
    h.adapter.acceptInvite = vi.fn(async () => {
      events.push('accept');
      return { seat_cid: expected, seat_state: 'pending' as const };
    });
    h.adapter.getSeats = vi.fn(async () => [{
      identity_cid: expected, display_name: 'owner', invite_id: 'owner-invite',
      role: 'Principal', seat_state: 'active' as const,
    }]);
    const cfg = { ...config(), ownerInvite: 'invite', ownerInviteFingerprint: 'fingerprint',
      rooms: { owner: { role: 'Principal', expected_cid: expected }, defaults: { attach_owner: true } } } as FleetConfig;
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: vi.fn() });

    await app.createRoom({ actor: { kind: 'local_control', surface: 'cli' }, name: 'Authorized' });

    expect(events).toEqual(['policy', 'accept']);
    expect(h.adapter.setRoleCommands).toHaveBeenCalledWith('room-shared', {
      role: 'Principal', commands: ['*'],
    });
  });

  it.each(['pending', 'active'] as const)(
    'replays wildcard policy for a durable %s Owner without changing other grants', async (seatState) => {
      const expected = agentId('owner') + '@' + 'd'.repeat(64);
      const cfg = { ...config(), rooms: { owner: { role: 'ChangedConfig', expected_cid: expected },
        defaults: { attach_owner: false } } } as FleetConfig;
      const template = snapshotTemplate(definition, cfg.agentTemplates);
      const task = createTask({ title: 'Recover wildcard', origin: { type: 'cli' }, start: true,
        room_id: 'room-replay', template: { name: template.name, version: template.version,
          content_hash: template.content_hash } });
      createRoomRecord({ room_id: task.room_id!, room_name: task.title, task_id: task.task_id,
        template_snapshot: template, room_policy: { anonymous: false } });
      advanceSaga(task.room_id!, 'attach_owner', 2);
      setOwnerSeat(task.room_id!, expected, 'fingerprint');
      const grants = new Map<string, string[]>([
        ['Principal', ['*']], ['Reviewer', ['list-members']], ['Developer', []],
      ]);
      const h = cowork();
      h.adapter.recoverRoom = vi.fn(async () => ({
        room_id: task.room_id!, state: 'provisioning', anonymous: false,
        seats: [{ identity_cid: expected.toLowerCase(), role: 'Principal', seat_state: seatState }],
      })) as any;
      h.adapter.setRoleCommands = vi.fn(async (_id, policy) => {
        grants.set(policy.role, [...policy.commands]);
      });
      const provision = vi.fn(async () => advanceSaga(task.room_id!, 'wait_seats', 5, 'waiting_seats'));
      const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
        cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
      const resume = () => app.continueTaskProvisioning({
        actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
      });

      await resume();
      // A repeated Owner-authorization recovery reapplies the same exact role selector.
      setSagaError(task.room_id!, 'retry', 'retry', 'waiting_owner_authorization');
      await resume();
      // A later member-only continuation leaves the stored policy intact.
      await resume();

      expect(h.adapter.setRoleCommands).toHaveBeenCalledTimes(2);
      expect(h.adapter.setRoleCommands).toHaveBeenNthCalledWith(1, task.room_id, {
        role: 'Principal', commands: ['*'],
      });
      expect(h.adapter.setRoleCommands).toHaveBeenNthCalledWith(2, task.room_id, {
        role: 'Principal', commands: ['*'],
      });
      expect([...grants]).toEqual([
        ['Principal', ['*']], ['Reviewer', ['list-members']], ['Developer', []],
      ]);
      expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
      expect(h.createRoom).not.toHaveBeenCalled();
    },
  );

  it('does not install Owner grants when Owner attachment is disabled', async () => {
    const h = cowork();
    await service(h.adapter).createRoom({
      actor: { kind: 'local_control', surface: 'cli' }, name: 'No Owner',
    });
    expect(h.adapter.setRoleCommands).not.toHaveBeenCalled();
    expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
  });

  it('fails before Owner invite acceptance when role-command policy persistence fails', async () => {
    const expected = agentId('owner') + '@' + 'c'.repeat(64);
    const h = cowork();
    h.adapter.setRoleCommands = vi.fn(async () => { throw new Error('policy disk unavailable'); });
    const cfg = { ...config(), ownerInvite: 'invite',
      rooms: { owner: { role: 'Owner', expected_cid: expected }, defaults: { attach_owner: true } } } as FleetConfig;
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: vi.fn() });

    await expect(app.createRoom({
      actor: { kind: 'local_control', surface: 'cli' }, name: 'Fail closed',
    })).rejects.toThrow('policy disk unavailable');
    expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
    expect(getRoomRecord('room-shared')).toMatchObject({
      provisioning_detail: 'waiting_owner_authorization',
      saga: { error: 'policy disk unavailable' },
    });
  });

  it('keeps unsupported wildcard authorization resumable with upgrade guidance', async () => {
    const expected = agentId('owner') + '@' + 'c'.repeat(64);
    const h = cowork();
    h.adapter.setRoleCommands = vi.fn(async () => {
      throw new CoworkProtocolError('room.command.role.set', 'Invalid command selector', 'invalid_request');
    });
    const cfg = { ...config(), ownerInvite: 'invite',
      rooms: { owner: { role: 'Owner', expected_cid: expected }, defaults: { attach_owner: true } } } as FleetConfig;
    const provision = vi.fn();
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision });

    await expect(app.createRoom({
      actor: { kind: 'local_control', surface: 'cli' }, name: 'Old Cowork',
    })).rejects.toThrow('Invalid command selector');
    expect(getRoomRecord('room-shared')).toMatchObject({
      state: 'provisioning', provisioning_detail: 'waiting_owner_authorization',
      saga: { phase: 'attach_owner', recovery_hint: expect.stringContaining('ours-cowork 1.3.0 or newer') },
    });
    expect(h.adapter.setRoleCommands).toHaveBeenCalledTimes(1);
    expect(h.adapter.setRoleCommands).toHaveBeenCalledWith('room-shared', {
      role: 'Owner', commands: ['*'],
    });
    expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
  });

  it.each([false, true])('retains upgrade guidance on recovery and resumes after repair (pinned=%s)', async pinned => {
    const expected = agentId('owner') + '@' + 'f'.repeat(64);
    const cfg = { ...config(), ownerInvite: 'invite', rooms: {
      owner: { role: 'Owner', expected_cid: expected }, defaults: { attach_owner: true },
    } } as FleetConfig;
    const template = snapshotTemplate(definition, cfg.agentTemplates);
    const task = createTask({ title: 'Retry old Cowork', origin: { type: 'cli' }, start: true,
      room_id: 'room-upgrade', template: { name: template.name, version: template.version,
        content_hash: template.content_hash } });
    createRoomRecord({ room_id: task.room_id!, room_name: task.title, task_id: task.task_id,
      template_snapshot: template, room_policy: { anonymous: false } });
    advanceSaga(task.room_id!, 'attach_owner', 2);
    if (pinned) setOwnerSeat(task.room_id!, expected, 'fingerprint');
    const h = cowork();
    h.adapter.recoverRoom = vi.fn(async () => ({
      room_id: task.room_id!, state: 'provisioning', anonymous: false,
      seats: pinned ? [{ identity_cid: expected, role: 'Owner', seat_state: 'pending' }] : [],
    })) as any;
    h.adapter.getSeats = vi.fn(async () => []);
    h.adapter.acceptInvite = vi.fn(async () => ({ seat_cid: expected, seat_state: 'pending' }));
    h.adapter.setRoleCommands = vi.fn().mockRejectedValueOnce(
      new CoworkProtocolError('room.command.role.set', 'Invalid command selector', 'invalid_request'),
    ).mockResolvedValue(undefined);
    const provision = vi.fn(async () => advanceSaga(task.room_id!, 'wait_seats', 5, 'waiting_seats'));
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
    const resume = () => app.continueTaskProvisioning({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: task.task_id,
    });

    await expect(resume()).resolves.toMatchObject({ kind: 'provisioning_resume_failed' });
    expect(getRoomRecord(task.room_id!)).toMatchObject({
      provisioning_detail: 'waiting_owner_authorization',
      saga: { phase: 'attach_owner', recovery_hint: expect.stringContaining('ours-cowork 1.3.0 or newer') },
    });
    expect(h.adapter.acceptInvite).not.toHaveBeenCalled();
    expect(provision).not.toHaveBeenCalled();
    await expect(resume()).resolves.toMatchObject({ kind: 'provisioning_resumed' });
    expect(h.adapter.setRoleCommands).toHaveBeenCalledTimes(2);
    expect(h.adapter.setRoleCommands).toHaveBeenNthCalledWith(2, task.room_id, { role: 'Owner', commands: ['*'] });
    expect(h.adapter.acceptInvite).toHaveBeenCalledTimes(pinned ? 0 : 1);
    expect(h.createRoom).not.toHaveBeenCalled();
  });

  it('preserves exact continuation errors for missing and mismatched durable templates', async () => {
    const template = snapshotTemplate(definition);
    for (const mismatch of [false, true]) {
      const roomId = mismatch ? 'room-mismatch' : 'room-missing';
      const task = createTask({ title: roomId, origin: { type: 'cli' }, start: true, room_id: roomId,
        template: { name: template.name, version: template.version,
          content_hash: mismatch ? 'wrong' : template.content_hash } });
      createRoomRecord({ room_id: roomId, room_name: roomId, task_id: task.task_id,
        ...(mismatch ? { template_snapshot: template } : {}) });
      advanceSaga(roomId, 'create_room', 1); advanceSaga(roomId, 'attach_owner', 2);
      advanceSaga(roomId, 'create_members', 3);
      const app = service(cowork().adapter);
      await expect(app.continueTaskProvisioning({ actor: { kind: 'internal_worker', surface: 'cli' },
        taskId: task.task_id })).rejects.toThrow(mismatch
        ? `task ${task.task_id} template reference does not match room ${roomId}'s durable snapshot`
        : `room ${roomId} has no durable template snapshot`);
    }
  });

  it('returns the exact caught missing-rooms resume failure without Cowork or provision effects', async () => {
    const template = snapshotTemplate(definition);
    const task = createTask({ title: 'No rooms config', origin: { type: 'cli' }, start: true,
      room_id: 'room-no-config', template: { name: template.name, version: template.version,
        content_hash: template.content_hash } });
    createRoomRecord({ room_id: 'room-no-config', room_name: task.title, task_id: task.task_id,
      template_snapshot: template });
    advanceSaga('room-no-config', 'create_room', 1); advanceSaga('room-no-config', 'attach_owner', 2);
    advanceSaga('room-no-config', 'create_members', 3);
    const coworkFactory = vi.fn(); const provision = vi.fn();
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => ({
      roles: [], vars: {}, defaults: {}, files: [], startStaggerMs: 0, diagnostics: [],
      watchdogs: [], loops: [], roomTemplates: {},
    } as FleetConfig), cowork: coworkFactory, provisionMembers: provision });
    const continuation = await app.continueTaskProvisioning({ actor: { kind: 'internal_worker', surface: 'cli' },
      taskId: task.task_id });
    expect(continuation).toMatchObject({ kind: 'provisioning_resume_failed',
      issues: [{ code: 'resume_failed',
        error: 'rooms: configuration is required before creating or querying rooms' }] });
    expect(coworkFactory).not.toHaveBeenCalled(); expect(provision).not.toHaveBeenCalled();
  });

  it('owns CLI work provisioning and finish linked-room policy', async () => {
    const h = cowork(); const app = service(h.adapter);
    const backlog = createTask({ title: 'Work use case', origin: { type: 'cli' }, start: false });
    const worked = await app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: backlog.task_id, template: 'empty-team' });
    expect(worked.task.layout).toBeUndefined();
    expect(worked).toMatchObject({ status: 'ready', task: { state: 'active', room_id: 'room-shared' } });
    app.reviewTask({ actor: { kind: 'local_control', surface: 'cli' }, taskId: backlog.task_id });
    const finish = await app.finishTask({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: backlog.task_id, outcome: { summary: 'done' } });
    expect(finish).toMatchObject({ settlementRequired: true,
      task: { state: 'review', terminal_intent: { kind: 'done', room_id: 'room-shared' } } });
  });

  it('rejects an explicit unknown work template even when a durable room snapshot exists', async () => {
    const template = snapshotTemplate(definition);
    const task = createTask({ title: 'Pinned work', origin: { type: 'cli' }, start: true,
      room_id: 'room-pinned-work', template: { name: template.name, version: template.version,
        content_hash: template.content_hash } });
    createRoomRecord({ room_id: 'room-pinned-work', room_name: task.title, task_id: task.task_id,
      template_snapshot: template });
    const app = service(cowork().adapter);
    await expect(app.ensureTaskWork({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: task.task_id, template: 'does-not-exist' }))
      .rejects.toMatchObject({ code: 'template_not_found', fields: { template: 'does-not-exist' } });
  });

  it('finish preserves active-to-review before linked acceptance', async () => {
    const app = service(cowork().adapter);
    const task = createTask({ title: 'Finish active', origin: { type: 'cli' }, start: true });
    activateTask(task.task_id);
    const result = await app.finishTask({ actor: { kind: 'local_control', surface: 'cli' },
      taskId: task.task_id });
    expect(result).toMatchObject({ settlementRequired: false, task: { state: 'done' } });
  });

  it.each(['done', 'cancelled'] as const)('archives an older %s room on explicit retry, without rewriting the mission', async kind => {
    const { adapter } = cowork();
    const app = service(adapter);
    const actor = { kind: 'local_control', surface: 'cli' } as const;
    const worker = { kind: 'internal_worker', surface: 'cli' } as const;
    const task = createTask({ title: 'Old result', start: true, room_id: 'older-room' });
    const taskId = task.task_id;
    createRoomRecord({ room_id: 'older-room', task_id: taskId, room_name: task.title });
    activateRoom('older-room');
    activateTask(taskId);
    app.reviewTask({ actor, taskId });
    const outcome = kind === 'done' ? { summary: 'Original report' } : undefined;
    const original = await acceptTaskTerminalIntent({ taskId, kind, outcome });
    const repeat = () => kind === 'done' ? app.completeTask({ actor, taskId }) : app.cancelTask({ actor, taskId });
    expect(app.withLayoutRooms(original)).toMatchObject({ room_state: 'active' });
    expect(adapter.closeRoom).not.toHaveBeenCalled();
    const accepted = await repeat();
    expect(accepted.settlementRequired).toBe(true);
    vi.mocked(adapter.closeRoom).mockRejectedValueOnce(new Error('offline'));
    await expect(app.settleTask({ actor: worker, taskId })).rejects.toThrow('offline');
    expect(getTask(taskId)).toMatchObject({ state: kind, ended_at: original.ended_at });
    expect((await repeat()).settlementRequired).toBe(true);
    const settled = await app.settleTask({ actor: worker, taskId });
    expect(app.withLayoutRooms(settled)).toMatchObject({ room_state: 'closed', state: kind, ended_at: original.ended_at });
    expect(settled.outcome).toEqual(outcome);
    expect((await repeat()).settlementRequired).toBe(false);
    expect(adapter.closeRoom).toHaveBeenCalledTimes(2);
    expect(adapter.deleteRoom).not.toHaveBeenCalled();
  });

  it('keeps the archived mission and its seats readable until an explicit deletion', async () => {
    const { adapter } = cowork();
    const app = service(adapter);
    const actor = { kind: 'local_control', surface: 'cli' } as const;
    const worker = { kind: 'internal_worker', surface: 'cli' } as const;
    const task = createTask({ title: 'Archive', start: true, room_id: 'history' });
    createRoomRecord({ room_id: 'history', task_id: task.task_id, room_name: task.title });
    activateRoom('history');
    activateTask(task.task_id);
    await app.finishTask({ actor, taskId: task.task_id, outcome: { summary: 'Report' } });
    const settled = await app.settleTask({ actor: worker, taskId: task.task_id });
    expect(settled).toMatchObject({ state: 'done', room_id: 'history', outcome: { summary: 'Report' } });
    vi.mocked(adapter.getSeats).mockResolvedValue([]);
    expect((await app.getRoomDetail('history')).room.state).toBe('closed');
    expect((await app.getRoomMembers('history')).members).toEqual([]);
    expect(adapter.deleteRoom).not.toHaveBeenCalled();
    await app.requestTaskDeletion({ actor, taskId: task.task_id });
    await app.settleTaskDeletion({ actor: worker, taskId: task.task_id });
    expect(adapter.deleteRoom).toHaveBeenCalledWith('history');
    expect(getRoomRecord('history')).toBeUndefined();
  });

  it('loads configured templates and lists live rooms without modifying archives', async () => {
    const closed = createRoomRecord({ room_id: 'room-legacy', room_name: 'Legacy' });
    closeRoom(closed.room_id);
    const legacyPath = join(roomsDir(), `${closed.room_id}.json`);
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
    delete legacy.workspace; // fixture written by a pre-workspace Fleet
    writeFileSync(legacyPath, JSON.stringify(legacy));
    const deleteRoom = vi.fn(async () => undefined);
    const listRooms = vi.fn(async () => [{ room_id: 'room-live', identity_name: 'Live',
      identity_cid: 'cid-live', room_name: 'Live', state: 'active' as const, seats: [], role_briefings: {} }]);
    const adapter = { ...cowork().adapter, deleteRoom, listRooms } as CoworkAdapter;
    const app = service(adapter);
    expect(app.listTemplates().some(template => template.name === 'empty-team')).toBe(true);
    const rooms = await app.listRooms();
    expect(rooms).toMatchObject([{ room_id: 'room-live', orchestration: null }]);
    expect(deleteRoom).not.toHaveBeenCalled();
    expect(getRoomRecord('room-legacy')?.state).toBe('closed');
  });

  it('keeps a legacy archive even if Cowork no longer lists it', async () => {
    const closed = createRoomRecord({ room_id: 'room-stale', room_name: 'Stale' });
    closeRoom(closed.room_id);
    const legacyPath = join(roomsDir(), `${closed.room_id}.json`);
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
    delete legacy.workspace; // fixture written by a pre-workspace Fleet
    writeFileSync(legacyPath, JSON.stringify(legacy));
    const deleteRoom = vi.fn(async () => {
      throw new CoworkProtocolError('room.delete', 'room directory does not exist', 'not_found');
    });
    const listRooms = vi.fn(async () => [{ room_id: 'room-live', identity_name: 'Live',
      identity_cid: 'cid-live', room_name: 'Live', state: 'active' as const, seats: [], role_briefings: {} }]);
    const adapter = { ...cowork().adapter, deleteRoom, listRooms } as CoworkAdapter;

    await expect(service(adapter).listRooms()).resolves.toMatchObject([
      { room_id: 'room-live', orchestration: null },
    ]);
    expect(deleteRoom).not.toHaveBeenCalled();
    expect(getRoomRecord('room-stale')?.state).toBe('closed');
  });

  it('creates standalone rooms with config-before-file ordering and file-over-brief', async () => {
    const missing = join(root, 'missing-brief.md');
    const invalid = new TaskRoomApplicationService(undefined, {
      loadConfiguration: () => { throw new Error('invalid config first'); },
    });
    await expect(invalid.createRoom({ actor: { kind: 'local_control', surface: 'cli' },
      name: 'Room', briefFile: missing })).rejects.toThrow('invalid config first');

    const briefFile = join(root, 'brief.md');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(briefFile, 'brief from file');
    const h = cowork();
    const result = await service(h.adapter).createRoom({
      actor: { kind: 'local_control', surface: 'cli' }, name: 'Standalone',
      brief: 'inline', briefFile, goal: 'Goal', template: 'empty-team',
    });
    expect(h.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      room_name: 'Standalone', goal: 'Goal', briefing: 'brief from file',
    }));
    expect(result).toMatchObject({ room_id: 'room-shared', state: 'active' });
    expect(result.task_id).toBeUndefined();
  });

  it('uses effective Cowork goal but preserves raw standalone goal and brief for members', async () => {
    const memberTemplate: TemplateDefinition = { name: 'members', version: 1,
      description: 'Members', contract: 'Contract', members: [
        { slot: 'dev', role: 'Developer', count: 1, agent_template: 'Dev' },
      ] };
    const cfg = { ...config(), roomTemplates: { members: memberTemplate } };
    const h = cowork();
    const provision = vi.fn(async ({ roomId }: { roomId: string }) => getRoomRecord(roomId)!);
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg,
      cowork: () => h.adapter, binPath: () => '/fleet', provisionMembers: provision as any });
    await app.createRoom({ actor: { kind: 'local_control', surface: 'cli' }, name: 'Room name',
      template: 'members', goal: '  raw goal  ', brief: ' raw brief ' });
    expect(h.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      goal: 'raw goal', briefing: 'raw brief',
    }));
    expect(provision).toHaveBeenCalledWith(expect.objectContaining({
      goal: '  raw goal  ', brief: ' raw brief ', taskId: undefined,
    }));
  });

  it('accepts room deletion without remote effects', async () => {
    const room = createRoomRecord({ room_id: 'room-delete-plan', room_name: 'Delete plan' });
    activateRoom(room.room_id);
    const h = cowork();
    const app = service(h.adapter);
    const accepted = await app.requestRoomDeletion({
      actor: { kind: 'local_control', surface: 'cli' }, roomId: room.room_id,
    });
    expect(accepted).toMatchObject({ settlementRequired: true, room: { state: 'closing' } });
    expect(h.adapter.closeRoom).not.toHaveBeenCalled();
    expect(h.adapter.deleteRoom).not.toHaveBeenCalled();
  });

  it('constructs Cowork before tracked-room lookup and keeps repeated deletion acceptance first-wins', async () => {
    const construct = vi.fn(() => cowork().adapter);
    const app = new TaskRoomApplicationService(undefined, { loadConfiguration: config,
      cowork: construct, binPath: () => '/fleet', provisionMembers: vi.fn() });
    await expect(app.requestRoomDeletion({ actor: { kind: 'local_control', surface: 'cli' },
      roomId: 'missing-room' })).resolves.toMatchObject({ settlementRequired: true });
    expect(construct).toHaveBeenCalledOnce();

    const room = createRoomRecord({ room_id: 'room-repeat-delete', room_name: 'Repeat delete' });
    activateRoom(room.room_id);
    const first = await app.requestRoomDeletion({ actor: { kind: 'local_control', surface: 'cli' },
      roomId: room.room_id });
    const second = await app.requestRoomDeletion({ actor: { kind: 'local_control', surface: 'cli' },
      roomId: room.room_id });
    expect(second.room).toEqual(first.room);
    expect(second.room.state).toBe('closing');
  });

  it('lets the Owner start an Assistant backlog task with a room template, but never delegates that to a worker',async()=>{
    const h=cowork(), app=service(h.adapter);
    const task=createTask({title:'Manual',origin:{type:'web'},start:false,assistant_intent:true,idempotency_key:'assistant-'+'1'.repeat(64)});
    const request={taskId:task.task_id,template:'empty-team'};
    const actor={kind:'local_control',surface:'web'} as const;
    await expect(app.startTask({...request,actor:{kind:'internal_worker',surface:'cli'}})).rejects.toThrow();
    await expect(app.startTask({...request,actor,template:'wrong'})).rejects.toThrow();
    expect(getTask(task.task_id).assistant_intent).toBe(true);
    const result=await app.startTask({...request,actor});
    expect(result.state).toBe('active');
    expect(result.assistant_intent).toBeUndefined();
    expect(result.idempotency_key).toBe(task.idempotency_key);
    expect(h.createRoom).toHaveBeenCalledTimes(1);
  });

  it('runs the extracted complete provision flow for start', async () => {
    const template = snapshotTemplate(definition, config().agentTemplates);
    const task = createTask({
      title: 'Backlog', origin: { type: 'cli' }, start: false,
      template: { name: template.name, version: template.version, content_hash: template.content_hash },
    });
    const h = cowork();
    const result = await service(h.adapter).startTask({
      actor: { kind: 'local_control', surface: 'cli' }, taskId: task.task_id,
    });
    expect(result).toMatchObject({ state: 'active', room_id: 'room-shared', room_identity_cid: 'room-cid' });
    expect(getTask(task.task_id)).toEqual(result);
    expect(getRoomRecord('room-shared')?.task_id).toBe(task.task_id);
  });

  it('preserves explicit no-room create semantics', async () => {
    const h = cowork();
    const result = await service(h.adapter).createTask({
      actor: { kind: 'local_control', surface: 'cli' }, title: 'Solo', noRoom: true,
      origin: { type: 'cli' },
    });
    expect(result).toMatchObject({ state: 'provisioning', no_room: true });
    expect(result.room_id).toBeUndefined();
    expect(h.createRoom).not.toHaveBeenCalled();
  });
});

it('task health rejects persisted records changed while probing and sanitizes unavailable config', async () => {
  const task = createTask({ title: 'Observe', start: true, room_id: 'observe-room' });
  const template = snapshotTemplate(definition, config().agentTemplates);
  createRoomRecord({ room_id: 'observe-room', room_name: 'Observe', task_id: task.task_id,
    room_identity_cid: 'room-cid', template_snapshot: template });
  updateTaskRoom(task.task_id, 'observe-room', 'room-cid');
  activateRoom('observe-room'); activateTask(task.task_id);
  const h = cowork(); const read = h.adapter.getRoom;
  h.adapter.getRoom = async id => { const value = await read(id); reviewTaskForProbe(); return value; };
  function reviewTaskForProbe() { beginTaskTerminalIntent(task.task_id, { kind: 'cancelled', roomId: 'observe-room' }); }
  await expect(service(h.adapter).observeTaskReadiness(task.task_id)).resolves.toMatchObject({ reason: 'records_changed' });
  const unavailable = new TaskRoomApplicationService(undefined, { loadConfiguration: () => { throw Error('private detail'); } });
  await expect(unavailable.observeTaskReadiness(task.task_id)).resolves.toEqual({ state: 'unknown', reason: 'readiness_unavailable' });
});

it.each([403, 503, 'unreachable'] as const)('continues Owner admission and provisioning after notification registration %s; success still precedes the invite', async status => {
  const ownerAddress = agentId('owner') + '@' + 'b'.repeat(64);
  const cfg = { ...config(), ownerInvite: 'OWNER-INVITE', rooms: { owner: { role: 'Owner', expected_cid: ownerAddress }, defaults: { attach_owner: true } } } as FleetConfig;
  const h = cowork();
  const roomCid = agentId('cowork:room') + '@' + 'a'.repeat(64);
  const admittedRoomAddress = agentId('cowork:admitted') + '@' + 'a'.repeat(64);
  h.createRoom.mockResolvedValue({ room_id: 'room-shared', identity_name: 'Room', identity_cid: roomCid });
  vi.mocked(h.adapter.acceptInvite).mockResolvedValue({ seat_cid: ownerAddress, seat_state: 'active' });
  const request = vi.fn(async () => { if (status === 'unreachable') throw Error('unreachable'); return new Response('{}', { status }); });
  const refused = vi.fn((taskId: string, cid: string) => associateRoomNotifications(taskId, cid, {
    config: { origin: 'http://127.0.0.1:1', token: 'x'.repeat(40) }, request: request as typeof fetch,
  }));
  const refusedProvision = vi.fn(async ({ roomId }: { roomId: string }) => getRoomRecord(roomId)!);
  const refusing = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg, cowork: () => h.adapter, binPath: () => '/fleet',
    provisionMembers: refusedProvision, associateRoomNotifications: refused });
  const continued = await refusing.createTask({ actor: { kind: 'local_control', surface: 'cli' }, title: 'Refused',
    template: 'empty-team', origin: { type: 'cli' } });
  expect(continued).toMatchObject({ room_id: 'room-shared' });
  expect(refused).toHaveBeenCalledOnce();
  expect(refused).toHaveBeenCalledWith(continued.task_id, roomCid);
  expect(request).toHaveBeenCalledOnce();
  expect(getTask(continued.task_id).notification_manifest?.room_cids).toEqual([roomCid]);
  const room = getRoomRecord(continued.room_id!)!;
  expect(room.saga.error).toBeUndefined();
  expect(room.provisioning_detail).not.toBe('waiting_cowork');
  expect(room.owner_seat_cid).toBe(ownerAddress);
  expect(refusedProvision).toHaveBeenCalledOnce();
  expect(h.adapter.acceptInvite).toHaveBeenCalledOnce();
  // A separate admitted task must receive a different room identity from the fake.
  h.createRoom.mockResolvedValue({ room_id: 'room-admitted', identity_name: 'Room', identity_cid: admittedRoomAddress });
  const accepted = vi.fn(async () => {});
  const admitting = new TaskRoomApplicationService(undefined, { loadConfiguration: () => cfg, cowork: () => h.adapter, binPath: () => '/fleet',
    provisionMembers: vi.fn(async ({ roomId }) => getRoomRecord(roomId)!), associateRoomNotifications: accepted });
  const admitted = await admitting.createTask({ actor: { kind: 'local_control', surface: 'cli' }, title: 'Admitted',
    template: 'empty-team', origin: { type: 'cli' } });
  expect(accepted).toHaveBeenCalledWith(admitted.task_id, admittedRoomAddress);
  expect(h.adapter.acceptInvite).toHaveBeenCalledTimes(2);
  expect(getRoomRecord(admitted.room_id!)?.owner_seat_cid).toBe(ownerAddress);
  expect(accepted.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(h.adapter.acceptInvite).mock.invocationCallOrder[1]);
});
