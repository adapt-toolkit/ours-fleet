import * as reviews from '../src/rooms-tasks/primary-room-review.js';
import { ensureFleetParent } from '../src/supervisor/fleet.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { join } from 'node:path';
import { Command } from 'commander';
import { deriveTaskRoomName } from '../src/rooms-tasks/task-room-name.js';
import { loadConfig } from '../src/config.js';
import { snapshotTemplate } from '../src/rooms-tasks/templates.js';

// ── Mock setup (vi.hoisted runs before vi.mock factories) ────────────────

const mocks = vi.hoisted(() => ({
  liveReadiness: vi.fn(),
  coworkOptions: vi.fn(),
  createRoom: vi.fn(),
  acceptInvite: vi.fn(),
  setRoleCommands: vi.fn(),
  closeRoom: vi.fn().mockResolvedValue(undefined),
  deleteRoom: vi.fn().mockResolvedValue(undefined),
  provisionMembers: vi.fn(),
  closeManagedRoom: vi.fn(),
  deleteManagedRoom: vi.fn().mockResolvedValue({ room_id: 'room', deleted: true }),
  launchFleetWorker: vi.fn(),
  presentFleetWorkerLifecycle: vi.fn(),
  recoverRoom: vi.fn(),
  getRoom: vi.fn(),
  getSeats: vi.fn(),
  listRooms: vi.fn(),
  markdownRender: vi.fn(),
}));

// This suite follows pre-upgrade task start/work through detached retries,
// finish and room cleanup. Both creation and a later template choice must
// save a classic plan so the CLI exercises the mocked provisionMembers.
vi.mock('../src/rooms-tasks/template-layout.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/rooms-tasks/template-layout.js')>()),
  templateLayout: () => undefined,
}));

// CLI lifecycle fixtures intentionally stub member provisioning. Live probes are
// exercised by task-live-readiness and task-room-service-parity; this suite checks
// their success/failure presentation through the real application/CLI boundary.
vi.mock('../src/rooms-tasks/live-readiness.js', () => ({ taskLiveReadiness: mocks.liveReadiness }));

vi.mock('../src/rooms-tasks/cowork-adapter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/rooms-tasks/cowork-adapter.js')>();
  return {
    ...actual,
    createCoworkAdapter: (options: unknown) => { mocks.coworkOptions(options); return ({
      createRoom: mocks.createRoom,
      acceptInvite: mocks.acceptInvite,
      setRoleCommands: mocks.setRoleCommands,
      closeRoom: mocks.closeRoom,
      deleteRoom: mocks.deleteRoom,
      recoverRoom: mocks.recoverRoom,
      getRoom: mocks.getRoom,
      listRooms: mocks.listRooms,
      getSeats: mocks.getSeats,
    }); },
  };
});

vi.mock('../src/rooms-tasks/provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/rooms-tasks/provision.js')>();
  return {
    ...actual,
    provisionMembers: mocks.provisionMembers,
    getBinPath: () => '/usr/bin/true',
  };
});

vi.mock('../src/rooms-tasks/close.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/rooms-tasks/close.js')>();
  return {
    ...actual,
    closeManagedRoom: mocks.closeManagedRoom,
    deleteManagedRoom: mocks.deleteManagedRoom,
  };
});

vi.mock('../src/rooms-tasks/external-worker.js', () => ({
  launchFleetWorker: mocks.launchFleetWorker,
  presentFleetWorkerLifecycle: mocks.presentFleetWorkerLifecycle,
}));

vi.mock('../src/rooms-tasks/markdown.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/rooms-tasks/markdown.js')>();
  return {
    ...actual,
    renderMarkdownResult: (...args: Parameters<typeof actual.renderMarkdownResult>) => {
      mocks.markdownRender('result');
      return actual.renderMarkdownResult(...args);
    },
    renderMarkdownList: (...args: Parameters<typeof actual.renderMarkdownList>) => {
      mocks.markdownRender('list');
      return actual.renderMarkdownList(...args);
    },
    renderMarkdownFailure: (...args: Parameters<typeof actual.renderMarkdownFailure>) => {
      mocks.markdownRender('failure');
      return actual.renderMarkdownFailure(...args);
    },
  };
});

// ── Imports (resolved after mock interception) ──────────────────────────

import { registerRoomCommands, registerTaskCommands } from '../src/rooms-tasks/cli.js';
import {
  createTask, getTask, startTask, activateTask, reviewTask, completeTask, cancelTask, updateTaskRoom,
  updateTaskMembers, failTask, beginTaskDeletionIntent, setTaskDeletionError,
} from '../src/rooms-tasks/task-state.js';
import {
  createRoomRecord, activateRoom, getRoomRecord, advanceSaga, updateMemberSeats,
  updateRoomRoleBriefing, setSagaError,
} from '../src/rooms-tasks/room-state.js';
import { CoworkUnavailableError } from '../src/rooms-tasks/cowork-adapter.js';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { acceptTaskTerminalIntent } from '../src/rooms-tasks/terminal.js';
import { writeV2Fixture } from './v2-fixture.js';
import { beginFleetAuditCollection, consumeFleetAuditCollection } from '../src/fleet-command-audit.js';

const ROOM_ID = '01hzyk8m0000000000000000aa';

let dir: string;
let origHome: string | undefined;
let cfgPath: string;
let out: string[];
let exitSpy: ReturnType<typeof vi.spyOn>;

class ExitError extends Error {}

const STANDARD_TEMPLATES_YAML = [
  'room_templates:',
  '  single:',
  '    version: 1',
  '    description: solo fixture',
  '    members: [{ slot: developer, role: Developer, count: 1, agent_template: Developer }]',
  '  pair:',
  '    version: 1',
  '    description: pair fixture',
  '    members:',
  '      - { slot: developer, role: Developer, count: 1, agent_template: Developer }',
  '      - { slot: critic, role: Critic, count: 1, agent_template: Critic }',
  '  team:',
  '    version: 1',
  '    description: team fixture',
  '    members:',
  '      - { slot: local_coordinator, role: LocalCoordinator, count: 1, agent_template: LocalCoordinator }',
  '      - { slot: developer, role: Developer, count: 1, agent_template: Developer }',
  '      - { slot: critic, role: Critic, count: 1, agent_template: Critic }',
  '',
].join('\n');

function makeProgram(): Command {
  const program = new Command();
  program.exitOverride();
  const cOpt = (cmd: Command) => cmd.option('-c, --configuration <file>', 'config file');
  registerTaskCommands(program, cOpt);
  registerRoomCommands(program, cOpt);
  return program;
}

async function run(...args: string[]): Promise<void> {
  await makeProgram().parseAsync(['task', ...args, '-c', cfgPath], { from: 'user' });
}

async function runLocalTask(...args: string[]): Promise<void> {
  await makeProgram().parseAsync(['task', ...args], { from: 'user' });
}

async function runRoom(...args: string[]): Promise<void> {
  await makeProgram().parseAsync(['room', ...args, '-c', cfgPath], { from: 'user' });
}

function expectExactJson(value: unknown): void {
  expect(`${out.join('\n')}\n`).toBe(`${JSON.stringify(value, null, 2)}\n`);
  expect(mocks.markdownRender).not.toHaveBeenCalled();
}

function writeCustomTemplate(include = true, anonymous = false): void {
  writeV2Fixture(cfgPath,
    'roles: {}\n'
    + 'rooms:\n'
    + '  owner:\n    expected_cid: owner@' + 'a'.repeat(64) + '\n'
    + '  defaults:\n    attach_owner: false\n'
    + (include ? [
      'room_templates:',
      '  durable:',
      '    version: 7',
      '    description: durable template',
      ...(anonymous ? ['    room:', '      anonymous: true'] : []),
      '    members:',
      '      - { slot: dev, role: Developer, count: 1, agent_template: Dev }',
      '',
    ].join('\n') : STANDARD_TEMPLATES_YAML));
}

function backlogTask() {
  return createTask({ title: 'Fix the parser', origin: { type: 'cli' }, no_room: true, start: false });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ours-fleet-cli-wf-'));
  origHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = dir;
  cfgPath = join(dir, 'fleet.yaml');
  writeV2Fixture(cfgPath,
    'roles: {}\n'
    + 'rooms:\n'
    + '  owner:\n    expected_cid: owner@' + 'a'.repeat(64) + '\n'
    + '  defaults:\n    attach_owner: false\n'
    + STANDARD_TEMPLATES_YAML);
  out = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
  vi.spyOn(process.stderr, 'write').mockImplementation((line: unknown) => { out.push(String(line)); return true; });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new ExitError(); }) as never);

  // The lifecycle fixtures model a user who accepts the displayed selection.
  // Exercise the real preview and consume its real code before mocked Cowork.
  const review = reviews.reviewPrimaryRoom;
  vi.spyOn(reviews, 'reviewPrimaryRoom').mockImplementation(async input => {
    try { return await review(input); }
    catch (error) {
      if (!(error instanceof reviews.RoomChoiceRequired) || input.review?.confirmation) throw error;
      return review({...input,review:{...input.review,confirmation:error.confirmation}});
    }
  });
  mocks.liveReadiness.mockReset().mockResolvedValue(undefined);
  mocks.createRoom.mockReset().mockResolvedValue({ room_id: ROOM_ID, identity_cid: 'c'.repeat(64) });
  mocks.acceptInvite.mockReset().mockResolvedValue({ seat_cid: 'a'.repeat(64) });
  mocks.setRoleCommands.mockReset().mockResolvedValue(undefined);
  mocks.recoverRoom.mockReset().mockResolvedValue({
    room_id: ROOM_ID, identity_name: 'room-id', identity_cid: 'c'.repeat(64),
    room_name: 'Fix the parser', state: 'active', seats: [], role_briefings: {},
  });
  mocks.getRoom.mockReset().mockResolvedValue({
    room_id: ROOM_ID, identity_name: 'room-id', identity_cid: 'c'.repeat(64),
    room_name: 'Fix the parser', state: 'active', seats: [], role_briefings: {},
  });
  mocks.getSeats.mockReset().mockResolvedValue([]);
  mocks.listRooms.mockReset().mockResolvedValue([]);
  mocks.closeRoom.mockReset().mockResolvedValue(undefined);
  mocks.deleteRoom.mockReset().mockResolvedValue(undefined);
  mocks.closeManagedRoom.mockReset();
  mocks.deleteManagedRoom.mockReset().mockImplementation(async ({ roomId }: { roomId: string }) => {
    const { deleteRoomRecord } = await import('../src/rooms-tasks/room-state.js');
    deleteRoomRecord(roomId);
    return { room_id: roomId, deleted: true };
  });
  mocks.launchFleetWorker.mockReset().mockImplementation(async (args: string[]) => {
    if (args[0] === 'room' && args[1] === '_delete') {
      const roomId = args[2];
      setTimeout(() => {
        void mocks.deleteManagedRoom({
          roomId,
          cowork: { closeRoom: mocks.closeRoom, deleteRoom: mocks.deleteRoom },
        }).catch(() => undefined);
      }, 0);
      return;
    }
    if (args[0] === 'task' && args[1] === '_settle_delete') {
      const taskId = args[2];
      setTimeout(() => {
        void import('../src/rooms-tasks/deletion.js').then(({ settleTaskDeletion }) =>
          settleTaskDeletion({
            taskId,
            cowork: () => ({ closeRoom: mocks.closeRoom, deleteRoom: mocks.deleteRoom }),
          }).catch(() => undefined));
      }, 0);
      return;
    }
    if (args[0] !== 'task' || args[1] !== '_settle') return;
    const taskId = args[2];
    setTimeout(() => {
      void import('../src/rooms-tasks/terminal.js').then(({ settleTaskTerminalIntent }) =>
        settleTaskTerminalIntent({
          taskId,
          cowork: { closeRoom: mocks.closeRoom, deleteRoom: mocks.deleteRoom },
        }).catch(() => undefined));
    }, 0);
  });
  mocks.presentFleetWorkerLifecycle.mockReset().mockResolvedValue(undefined);
  mocks.closeManagedRoom.mockResolvedValue(undefined);
  mocks.markdownRender.mockReset();
  // The real provisionMembers ends by activating the room and the task; the
  // fake preserves exactly that contract so the CLI's state flow is exercised.
  mocks.provisionMembers.mockReset().mockImplementation(async ({ roomId, taskId, template }:
    { roomId: string; taskId?: string; template?: { name?: string } }) => {
    if (template?.name === 'durable') {
      const member = { name: 'dev-1', identity_cid: 'd'.repeat(64), slot: 'dev', cowork_role: 'Developer' };
      updateMemberSeats(roomId, [{ role_name: member.name, identity_cid: member.identity_cid,
        slot: member.slot, cowork_role: member.cowork_role, seat_state: 'active', launch: {
          state: 'launched', attempt: 1, action_id: 'action-1', updated_at: '2026-08-30T00:00:00.000Z',
          agent_definition: { brain: { kind: 'ref', id: 'codex' }, role: { kind: 'ref', id: 'Developer' },
            permissions: { approval: 'allow', filesystem: 'full', unattended: 'allow' } },
        } }]);
      if (taskId) updateTaskMembers(taskId, [member]);
    }
    const record = activateRoom(roomId);
    if (taskId) activateTask(taskId);
    return record;
  });
});

describe('room delete', () => {
  async function activeRoom() {
    const { createRoomRecord } = await import('../src/rooms-tasks/room-state.js');
    const room = createRoomRecord({ room_id: ROOM_ID, room_name: 'Disposable room' });
    activateRoom(room.room_id);
    return room;
  }

  it.each([false,true])('dispatches deletion of a Cowork-only room without claiming success (launch failure %s)', async failure=>{
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
    mocks.launchFleetWorker.mockImplementationOnce(async()=>{if(failure) throw Error('failed to start')});
    const result=runRoom('delete',ROOM_ID,ROOM_ID);
    if(failure)await expect(result).rejects.toThrow(ExitError);
    else {
      await result;
      expect(out.join(' ')).toContain('accepted');
      expect(out.join(' ')).toContain('ours-fleet room list');
      expect(out.join(' ')).not.toContain('Run ours-fleet room delete');
    }
    expect(mocks.launchFleetWorker).toHaveBeenCalledOnce();
    expect(out.join(' ')).not.toContain('Room deleted');
  });

  it('requires the room ID twice', async () => {
    await activeRoom();
    await expect(runRoom('delete', ROOM_ID)).rejects.toThrow("missing required argument 'confirm-id'");
    expect(getRoomRecord(ROOM_ID)).toBeDefined();
    expect(mocks.deleteManagedRoom).not.toHaveBeenCalled();
  });

  it('deletes the room and reports binary deletion', async () => {
    await activeRoom();
    await runRoom('delete', ROOM_ID, ROOM_ID);
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
    expect(mocks.deleteManagedRoom).toHaveBeenCalledWith(expect.objectContaining({ roomId: ROOM_ID }));
    expect(out.join('\n')).toContain('## 🗑️ Room deleted');
    expect(out.join('\n')).toContain(`**ID:** \`${ROOM_ID}\``);
    expect(out.join('\n')).not.toContain('closed');
  });

  it('keeps room close as a deprecated deletion alias', async () => {
    await activeRoom();
    await runRoom('close', ROOM_ID, ROOM_ID, '--json');
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
    expect(JSON.parse(out.join('\n'))).toMatchObject({ room_id: ROOM_ID, deleted: true });
  });

  it('room list preserves legacy closed state without touching an active room', async () => {
    const active = await activeRoom();
    const legacyId = '01hzyk8m0000000000000000bb';
    const { createRoomRecord, closeRoom } = await import('../src/rooms-tasks/room-state.js');
    createRoomRecord({ room_id: legacyId, room_name: 'Legacy closed room' });
    closeRoom(legacyId);
    const legacyPath = join(dir, '.ours-fleet', 'rooms', `${legacyId}.json`);
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
    delete legacy.workspace;
    writeFileSync(legacyPath, JSON.stringify(legacy));
    mocks.listRooms.mockResolvedValue([
      {
        room_id: active.room_id, identity_name: 'active-room', identity_cid: 'c'.repeat(64),
        room_name: active.room_name, state: 'active', seats: [], role_briefings: {},
      },
      {
        room_id: legacyId, identity_name: 'legacy-room', identity_cid: 'd'.repeat(64),
        room_name: 'Legacy closed room', state: 'closed', seats: [], role_briefings: {},
      },
    ]);

    await runRoom('list');

    expect(mocks.deleteRoom).not.toHaveBeenCalled();
    expect(getRoomRecord(legacyId)?.state).toBe('closed');
    expect(getRoomRecord(active.room_id)?.state).toBe('active');
    expect(out.join('\n')).toContain(active.room_id);
    expect(out.join('\n')).not.toContain(legacyId);
  });
});

describe('public task/room failure presentation', () => {
  function expectMarkdownFailure(text: string): void {
    expect(text).toMatch(/^## ⚠️ /u);
    expect(text).toContain('### Next step');
    expect(text).not.toMatch(/^error:/mu);
    expect(text).not.toContain('/secret/path');
  }

  it('formats task cancel and delete confirmation mismatches as actionable Markdown', async () => {
    for (const command of ['cancel', 'delete']) {
      out = [];
      await expect(run(command, 'task-a', 'task-b')).rejects.toThrow(ExitError);
      expectMarkdownFailure(out.join('\n'));
      expect(out.join('\n')).toContain('Repeat the same task ID twice.');
    }
  });

  it('formats room delete and deprecated close confirmation mismatches as actionable Markdown', async () => {
    for (const command of ['delete', 'close']) {
      out = [];
      await expect(runRoom(command, 'room-a', 'room-b')).rejects.toThrow(ExitError);
      expectMarkdownFailure(out.join('\n'));
      expect(out.join('\n')).toContain('Repeat the same room ID twice.');
    }
  });

  it('formats room show, open, and members not-found failures as actionable Markdown', async () => {
    mocks.getRoom.mockResolvedValue(null);
    for (const command of ['show', 'open', 'members']) {
      out = [];
      await expect(runRoom(command, 'missing-room')).rejects.toThrow(ExitError);
      expectMarkdownFailure(out.join('\n'));
      expect(out.join('\n')).toContain('Run ours-fleet room list');
    }
  });

  it('appends the shared escaped launch summary to task show and room show/members listings', async () => {
    const presentation = {
      version: 1 as const, template: 'Agent',
      role: { kind: 'named' as const, ref: 'reviewer' },
      brain: { kind: 'inline' as const, fingerprint: '0f1e2d3c4b5a' },
      harness: 'codex', session: 'acp' as const, model: 'gpt-test', effort: 'high',
      mission: '**hostile** [mission](https://x)',
      approval: 'ask' as const, filesystem: 'workspace' as const, unattended: 'wait' as const,
      permissionMode: { fleetMode: 'ask' as const, nativeMode: 'read-only' },
      monitor: { mode: 'fleet' as const, interrupt: false },
    };
    createRoomRecord({ room_id: ROOM_ID, room_name: 'Configured room', room_identity_cid: 'c'.repeat(64) });
    updateMemberSeats(ROOM_ID, [{ role_name: 'member-dev', slot: 'dev', cowork_role: 'Developer',
      identity_cid: 'cid-dev', seat_state: 'active' }]);
    const { updateMemberStartup } = await import('../src/rooms-tasks/room-state.js');
    updateMemberStartup(ROOM_ID, 'member-dev', { launch: {
      state: 'launched', attempt: 1, presentation, updated_at: new Date().toISOString() } });
    const task = createTask({ title: 'Configured task', origin: { type: 'cli' },
      start: true, room_id: ROOM_ID });
    updateTaskMembers(task.task_id, [{ name: 'member-dev', identity_cid: 'cid-dev',
      slot: 'dev', cowork_role: 'Developer' }]);
    const seat = {
      identity_cid: 'cid-dev', display_name: 'member-dev', invite_id: 'inv-1',
      role: 'Developer', seat_state: 'active' as const,
    };
    mocks.getRoom.mockResolvedValue({ room_id: ROOM_ID, identity_name: 'room-id',
      identity_cid: 'c'.repeat(64), room_name: 'Configured room', state: 'active',
      seats: [seat], role_briefings: {} });
    mocks.getSeats.mockResolvedValue([seat]);

    const expectSummary = (rendered: string): void => {
      expect(rendered).toContain('template `Agent`');
      expect(rendered).toContain('Role preset `reviewer`');
      expect(rendered).toContain('inline Brain (def `0f1e2d3c4b5a`)');
      expect(rendered).toContain('harness `codex`');
      expect(rendered).toContain('model `gpt-test`');
      expect(rendered).toContain('approval=ask, filesystem=workspace, unattended=wait');
      expect(rendered).toContain('mode ask/read-only');
      expect(rendered).not.toContain('**hostile**');
      expect(rendered).not.toContain('[mission](https://x)');
      expect(rendered).not.toContain('inline:sha256');
    };
    out = [];
    await runLocalTask('show', task.task_id);
    expectSummary(out.join('\n'));
    out = [];
    await runRoom('show', ROOM_ID);
    expectSummary(out.join('\n'));
    out = [];
    await runRoom('members', ROOM_ID);
    expectSummary(out.join('\n'));
  });
});

describe('canonical proxied Task/Room audit metadata', () => {
  it('parses anonymous overrides as a tri-state and rejects a conflicting pair', async () => {
    writeCustomTemplate(true, false);
    await run('create', '--title', 'Template default', '--backlog', '--template', 'durable', '--json');
    expect(JSON.parse(out.join('\n')).task.execution_plan.room_policy).toEqual({ anonymous: false });

    out = [];
    await run('create', '--title', 'Explicit anonymous', '--backlog', '--template', 'durable',
      '--anonymous', '--json');
    expect(JSON.parse(out.join('\n')).task.execution_plan.room_policy).toEqual({ anonymous: true });

    writeCustomTemplate(true, true);
    out = [];
    await run('create', '--title', 'Template anonymous', '--backlog', '--template', 'durable', '--json');
    expect(JSON.parse(out.join('\n')).task.execution_plan.room_policy).toEqual({ anonymous: true });

    out = [];
    await run('create', '--title', 'Explicit public', '--backlog', '--template', 'durable',
      '--no-anonymous', '--json');
    expect(JSON.parse(out.join('\n')).task.execution_plan.room_policy).toEqual({ anonymous: false });

    out = [];
    await expect(run('create', '--title', 'Conflict', '--backlog', '--template', 'durable',
      '--anonymous', '--no-anonymous', '--json')).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('--anonymous and --no-anonymous are mutually exclusive');

    out = [];
    await expect(run('create', '--title', 'No room', '--no-room', '--anonymous', '--json'))
      .rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('--anonymous/--no-anonymous cannot be combined with --no-room');
  });

  it.each([false, true])('surfaces the actionable missing Fleet initialization at task start (json=%s)', async json => {
    writeCustomTemplate();
    await run('create', '--title', 'Before initialization', '--backlog', '--template', 'durable', '--json');
    const id = JSON.parse(out.join('\n')).task.task_id; out = [];
    const native = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) => {
      try { await ensureFleetParent(native, 'linux'); }
      catch (error) {
        setSagaError(roomId, (error as Error).message, 'Run ours-fleet init, then retry task start.', 'member_failed');
        throw error;
      }
    });
    await run('start', id, ...(json ? ['--json'] : []));
    expect(native).not.toHaveBeenCalled();
    const text = out.join('\n');
    expect(text.replaceAll('\\_', '_')).toContain('FLEET_SERVICE_NOT_INSTALLED'); expect(text).toContain('run ours-fleet init');
    if (json) expect(JSON.parse(text).provisioning).toMatchObject({
      blocker: 'FLEET_SERVICE_NOT_INSTALLED: run ours-fleet init', next_action: expect.stringContaining('ours-fleet init'),
    });
  });

  it.each([false, true])('captures real task create/start transitions (json=%s)', async json => {
    writeCustomTemplate();
    beginFleetAuditCollection();
    await run('create', '--title', 'Audited task', '--backlog', '--template', 'durable',
      ...(json ? ['--json'] : []));
    const created = consumeFleetAuditCollection();
    expect(created.presentations?.[0]).toMatchObject({ kind: 'task', operation: 'create',
      title: 'Audited task', previousState: 'none', newState: 'backlog', agents: [] });
    const id = (created.presentations?.[0] as { id: string }).id;

    out = [];
    beginFleetAuditCollection();
    await run('start', id, ...(json ? ['--json'] : []));
    expect(consumeFleetAuditCollection()).toMatchObject({
      resourceIds: { task: id, room: ROOM_ID },
      presentations: [
        { kind: 'task', operation: 'work', id, title: 'Audited task',
          previousState: 'provisioning', newState: 'active', roomId: ROOM_ID,
          roomName: expect.any(String) },
      ],
    });
  });

  it.each([false, true])('captures cancellation and truthful task deletion (json=%s)', async json => {
    const cancellable = backlogTask();
    beginFleetAuditCollection();
    await runLocalTask('cancel', cancellable.task_id, cancellable.task_id, ...(json ? ['--json'] : []));
    expect(consumeFleetAuditCollection().presentations?.[0]).toMatchObject({ kind: 'task',
      operation: 'cancel', id: cancellable.task_id, previousState: 'backlog', newState: 'cancelled' });

    const done = backlogTask();
    startTask(done.task_id); activateTask(done.task_id); reviewTask(done.task_id); completeTask(done.task_id);
    beginFleetAuditCollection();
    await runLocalTask('delete', done.task_id, done.task_id, ...(json ? ['--json'] : []));
    // The command records the truthful acceptance transition; the external
    // worker records the deleted completion in its own audited process.
    expect(consumeFleetAuditCollection().presentations?.[0]).toMatchObject({ kind: 'task',
      operation: 'delete', id: done.task_id, previousState: 'done', newState: 'deleting' });
    expect(() => getTask(done.task_id)).toThrow(/not found/);
  });

  it.each([false, true])('captures room create/delete metadata (json=%s)', async json => {
    writeCustomTemplate();
    beginFleetAuditCollection();
    await runRoom('create', '--name', 'Audited room', '--template', 'durable', ...(json ? ['--json'] : []));
    expect(consumeFleetAuditCollection()).toMatchObject({
      resourceIds: { room: ROOM_ID },
      presentations: [
        { kind: 'room', operation: 'activate', id: ROOM_ID,
          previousState: 'provisioning', newState: 'active', template: 'durable@7',
          participants: [] },
      ],
    });

    out = [];
    beginFleetAuditCollection();
    await runRoom('delete', ROOM_ID, ROOM_ID, ...(json ? ['--json'] : []));
    expect(consumeFleetAuditCollection().presentations).toMatchObject([
      { kind: 'room', operation: 'delete', id: ROOM_ID, previousState: 'closing', newState: 'deleted',
        template: 'durable@7', participants: [{ name: expect.any(String), role: expect.any(String) }] },
    ]);
  });

  it('rejects the removed room recover subcommand before any Cowork effect', async () => {
    await expect(runRoom('recover', ROOM_ID)).rejects.toMatchObject({
      code: 'commander.unknownCommand',
    });
    expect(out.join('\n')).toContain("unknown command 'recover'");
    expect(mocks.recoverRoom).not.toHaveBeenCalled();
    const room = makeProgram().commands.find(command => command.name() === 'room');
    expect(room?.helpInformation()).not.toContain('recover');
  });

  it('rejects the removed task recover subcommand before any provisioning effect', async () => {
    await expect(run('recover', 'legacy-task')).rejects.toMatchObject({
      code: 'commander.unknownCommand',
    });
    expect(out.join('\n')).toContain("unknown command 'recover'");
    expect(mocks.provisionMembers).not.toHaveBeenCalled();
    const task = makeProgram().commands.find(command => command.name() === 'task');
    expect(task?.commands.some(command => command.name() === 'recover')).toBe(false);
    expect(task?.commands.some(command => command.name() === 'recover-members')).toBe(true);
  });

  it('rejects the removed task await subcommand before any provisioning effect', async () => {
    await expect(run('await', 'legacy-task')).rejects.toMatchObject({
      code: 'commander.unknownCommand',
    });
    expect(out.join('\n')).toContain("unknown command 'await'");
    expect(mocks.provisionMembers).not.toHaveBeenCalled();
    const task = makeProgram().commands.find(command => command.name() === 'task');
    expect(task?.helpInformation()).not.toContain('await');
  });

  it('classifies proxied JSON validation separately from unexpected runtime failure', async () => {
    beginFleetAuditCollection();
    await expect(runLocalTask('show', 'definitely-missing', '--json')).rejects.toThrow(ExitError);
    expect(consumeFleetAuditCollection().failure).toEqual({ class: 'validation', effect: 'not_started' });

    mocks.getRoom.mockRejectedValueOnce(new Error('backend exploded'));
    beginFleetAuditCollection();
    await expect(runRoom('show', ROOM_ID, '--json')).rejects.toThrow(ExitError);
    expect(consumeFleetAuditCollection().failure).toEqual({ class: 'runtime', effect: 'unknown' });
  });
});

describe('task provisioning command outcomes', () => {
  it('returns an explicit JSON in-progress outcome and starts one continuation', async () => {
    writeCustomTemplate();
    const task = createTask({ title: 'Slow launch', origin: { type: 'cli' }, start: false });
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) =>
      getRoomRecord(roomId)!);
    await run('start', task.task_id, '--template', 'durable', '--json');
    const payload = JSON.parse(out.join('\n'));
    expect(payload.provisioning).toMatchObject({
      kind: 'in_progress', task: { task_id: task.task_id },
      room: { room_id: ROOM_ID },
      members: { expected: 1, active: 0, launched: 0 },
    });
    expect(payload.provisioning).not.toHaveProperty('handle');
    expect(mocks.launchFleetWorker).toHaveBeenCalledWith(
      ['task', '_provision', task.task_id], `task-provision-${task.task_id}`, cfgPath);
  });

  it('keeps the detached continuation alive until a seat converges after its first attempt', async () => {
    writeCustomTemplate();
    const task = createTask({ title: 'Late seat', origin: { type: 'cli' }, start: false });
    const pending = async ({ roomId }: { roomId: string }) => getRoomRecord(roomId)!;
    mocks.provisionMembers.mockImplementationOnce(pending).mockImplementationOnce(pending);
    await run('start', task.task_id, '--template', 'durable', '--json');
    expect(JSON.parse(out.join('\n')).provisioning.kind).toBe('in_progress');

    out = [];
    await run('_provision', task.task_id);
    expect(getTask(task.task_id).state).toBe('active');
    expect(getRoomRecord(ROOM_ID)?.state).toBe('active');
    expect(mocks.provisionMembers).toHaveBeenCalledTimes(3);
  });

  it('presents one stable ready event when detached provisioning converges without await or recover', async () => {
    writeCustomTemplate();
    const task = createTask({ title: 'Detached ready', origin: { type: 'cli' }, start: false });
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) =>
      getRoomRecord(roomId)!);
    await run('start', task.task_id, '--template', 'durable', '--json');
    expect(JSON.parse(out.join('\n')).provisioning.kind).toBe('in_progress');

    mocks.presentFleetWorkerLifecycle.mockClear();
    out = [];
    await run('_provision', task.task_id);
    const first = mocks.presentFleetWorkerLifecycle.mock.calls[0]?.[0] as Array<Record<string, unknown>>;
    expect(first.filter(event => event.kind === 'task' && event.operation === 'work')).toEqual([
      expect.objectContaining({ id: task.task_id, title: 'Detached ready', roomId: ROOM_ID,
        roomName: expect.any(String), eventId: expect.stringMatching(/^task-ready:/) }),
    ]);

    // A worker replay observes the same durable activation and presents the
    // same digest; the Owner ledger therefore suppresses a second notice.
    await run('_provision', task.task_id);
    const replay = mocks.presentFleetWorkerLifecycle.mock.calls[1]?.[0] as Array<Record<string, unknown>>;
    expect(replay.find(event => event.operation === 'work')?.eventId)
      .toBe(first.find(event => event.operation === 'work')?.eventId);
    expect(mocks.launchFleetWorker).toHaveBeenCalledTimes(1);
  });

  it('uses task start to retry a fixed Owner-action blocker', async () => {
    writeV2Fixture(cfgPath,
      'roles: {}\n'
      + 'rooms:\n'
      + '  owner:\n    expected_cid: owner@' + 'a'.repeat(64) + '\n'
      + '    public_invite: repaired-invite\n'
      + '  defaults:\n    attach_owner: true\n'
      + [
        'room_templates:',
        '  durable:',
        '    version: 7',
        '    description: durable template',
        '    members:',
        '      - { slot: dev, role: Developer, count: 1, agent_template: Dev }',
        '',
      ].join('\n'));
    const cfg = loadConfig(cfgPath);
    const snapshot = snapshotTemplate(cfg.roomTemplates!.durable!, cfg.agentTemplates);
    const task = createTask({ title: 'Owner invite repaired', origin: { type: 'cli' }, start: true,
      template: { name: snapshot.name, version: snapshot.version, content_hash: snapshot.content_hash } });
    const room = createRoomRecord({ room_id: ROOM_ID, room_name: 'Owner invite repaired',
      room_identity_cid: 'c'.repeat(64), task_id: task.task_id, template_snapshot: snapshot,
      room_policy: { anonymous: false } });
    updateTaskRoom(task.task_id, room.room_id, 'c'.repeat(64));
    advanceSaga(room.room_id, 'attach_owner', 2);
    setSagaError(room.room_id, 'old invite expired', 'rotate invite', 'waiting_owner_invite');

    await run('start', task.task_id, '--json');
    expect(mocks.acceptInvite).toHaveBeenCalledOnce();
    expect(getTask(task.task_id).state).toBe('active');
    expect(getRoomRecord(room.room_id)?.state).toBe('active');
  });

  it('returns compact human and JSON ready outcomes', async () => {
    writeCustomTemplate();
    const task = createTask({ title: 'Ready launch', origin: { type: 'cli' }, start: false });
    await run('start', task.task_id, '--template', 'durable');
    expect(out.join('\n')).toContain('Room provisioning complete');
    expect(out.join('\n')).toContain('1/1 active; 1/1 launched');
  });

  it('returns a structured terminal blocker with a canonical next action', async () => {
    const task = backlogTask();
    startTask(task.task_id);
    failTask(task.task_id, 'permanent configuration blocker');
    const outcome = new TaskRoomApplicationService(cfgPath).taskProvisioningOutcome(task.task_id);
    expect(outcome).toMatchObject({ kind: 'failed', blocker: 'permanent configuration blocker' });
    expect(outcome.next_action).toContain(`task start ${task.task_id}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (origHome !== undefined) process.env.OURS_FLEET_HOME = origHome;
  else delete process.env.OURS_FLEET_HOME;
  rmSync(dir, { recursive: true, force: true });
});

// ── task work ────────────────────────────────────────────────────────────

describe('manual room selection at the CLI', () => {
  it.each(['start','work','create','room'])('waits for the displayed choices on %s', async mode => {
    vi.mocked(reviews.reviewPrimaryRoom).mockRestore();
    const task = backlogTask();
    const command = (...extra:string[]) => mode==='room'
      ? runRoom('create','--name','Selection','--template','single',...extra)
      : mode==='create' ? run('create','--title','Selection','--template','single',...extra)
      : run(mode,task.task_id,'--template','single',...extra);
    await expect(command()).rejects.toThrow(ExitError);
    const code=out.join('\n').match(/--confirm-members=([a-f0-9]{24})/)?.[1];
    expect(code).toBeTruthy();
    expect(mocks.createRoom).not.toHaveBeenCalled();
    expect(mocks.provisionMembers).not.toHaveBeenCalled();
    await command('--confirm-members='+code);
    expect(mocks.createRoom).toHaveBeenCalledOnce();
    expect(mocks.provisionMembers).toHaveBeenCalledOnce();
    const admission = mocks.provisionMembers.mock.calls[0][0].primaryLaunch;
    expect(admission).toEqual({ checkRoom: expect.any(Function), launch: expect.any(Function) });
  });
});

describe('task title to Cowork room naming', () => {
  const unicodeTitle = 'Fix inconsistent local/UTC chat timestamps in messenger-server';

  function expectCanonicalRoomName(taskId: string): void {
    const roomName = deriveTaskRoomName(unicodeTitle, taskId, getTask(taskId).key);
    expect(mocks.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      room_name: roomName,
    }));
    expect(getRoomRecord(ROOM_ID)?.room_name).toBe(roomName);
  }

  it('derives an immediate task room canonically without changing its title', async () => {
    await run('create', '--title', unicodeTitle, '--json');
    const task = JSON.parse(out.join('\n')).task;
    expect(task.title).toBe(unicodeTitle);
    expectCanonicalRoomName(task.task_id);
  });

  it('uses the same canonical derivation when task start creates the room', async () => {
    await run('create', '--title', unicodeTitle, '--backlog', '--json');
    const taskId = JSON.parse(out.join('\n')).task.task_id as string;
    out = [];
    mocks.createRoom.mockClear();
    await run('start', taskId, '--json');
    expect(JSON.parse(out.join('\n')).task.title).toBe(unicodeTitle);
    expectCanonicalRoomName(taskId);
  });

  it('uses the same canonical derivation when task work creates the room', async () => {
    const task = createTask({
      title: unicodeTitle, origin: { type: 'cli' }, no_room: true, start: false,
    });
    await run('work', task.task_id, '--json');
    expect(JSON.parse(out.join('\n')).task.title).toBe(unicodeTitle);
    expectCanonicalRoomName(task.task_id);
  });

  it('replays the same idempotency key without deriving or creating another room', async () => {
    await run('create', '--title', unicodeTitle, '--idempotency-key', 'same-request', '--json');
    const first = JSON.parse(out.join('\n')).task;
    const roomName = getRoomRecord(ROOM_ID)?.room_name;
    expect(roomName).toBe(deriveTaskRoomName(unicodeTitle, first.task_id, getTask(first.task_id).key));
    out = [];
    mocks.createRoom.mockClear();
    await run('create', '--title', unicodeTitle, '--idempotency-key', 'same-request', '--json');
    const replay = JSON.parse(out.join('\n')).task;
    expect(replay).toEqual(first);
    expect(replay.title).toBe(unicodeTitle);
    expect(deriveTaskRoomName(replay.title, replay.task_id, getTask(replay.task_id).key)).toBe(roomName);
    expect(getRoomRecord(ROOM_ID)?.room_name).toBe(roomName);
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it('canonically bounds the second reported overlong title', async () => {
    const overlong = 'Fix inconsistent local and UTC chat timestamps in messenger-server';
    await run('create', '--title', overlong, '--json');
    const task = JSON.parse(out.join('\n')).task;
    const roomName = deriveTaskRoomName(overlong, task.task_id, getTask(task.task_id).key);
    expect(task.title).toBe(overlong);
    expect(Array.from(roomName)).toHaveLength(52);
    expect(mocks.createRoom).toHaveBeenCalledWith(expect.objectContaining({ room_name: roomName }));
    expect(getRoomRecord(ROOM_ID)?.room_name).toBe(roomName);
  });
});

describe('decomposed task title to Cowork room naming', () => {
  const decomposedTitle = 'Cafe\u0301 release — A\u030Angstro\u0308m';

  function expectCanonicalDecomposedRoomName(taskId: string): void {
    expect(decomposedTitle).not.toBe(decomposedTitle.normalize('NFC'));
    const roomName = deriveTaskRoomName(decomposedTitle, taskId, getTask(taskId).key);
    expect(mocks.createRoom).toHaveBeenCalledWith(expect.objectContaining({
      room_name: roomName,
    }));
    expect(getRoomRecord(ROOM_ID)?.room_name).toBe(roomName);
    expect(roomName).toBe(roomName.normalize('NFC'));
  }

  it('normalizes the derived room while preserving the immediate task title', async () => {
    await run('create', '--title', decomposedTitle, '--json');
    const task = JSON.parse(out.join('\n')).task;
    expect(task.title).toBe(decomposedTitle);
    expectCanonicalDecomposedRoomName(task.task_id);
  });

  it('normalizes the derived room on task start without changing its title', async () => {
    await run('create', '--title', decomposedTitle, '--backlog', '--json');
    const taskId = JSON.parse(out.join('\n')).task.task_id as string;
    out = [];
    mocks.createRoom.mockClear();
    await run('start', taskId, '--json');
    expect(JSON.parse(out.join('\n')).task.title).toBe(decomposedTitle);
    expectCanonicalDecomposedRoomName(taskId);
  });

  it('normalizes the derived room on task work without changing its title', async () => {
    const task = createTask({
      title: decomposedTitle, origin: { type: 'cli' }, no_room: true, start: false,
    });
    await run('work', task.task_id, '--json');
    expect(JSON.parse(out.join('\n')).task.title).toBe(decomposedTitle);
    expectCanonicalDecomposedRoomName(task.task_id);
  });
});

describe('task work', () => {
  it('takes a backlog task to active with a provisioned room', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    const after = getTask(t.task_id);
    expect(after.state).toBe('active');
    expect(after.layout).toBeUndefined();
    expect(after.room_id).toBe(ROOM_ID);
    expect(getRoomRecord(ROOM_ID)!.task_id).toBe(t.task_id);
    expect(out.join('\n')).toContain(`**Room:** \`${ROOM_ID}\``);
  });

  it('defaults to the single template when none is configured or stored', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    expect(out.join('\n')).toContain('**Template:** `single@1`');
    expect(mocks.provisionMembers).toHaveBeenCalledWith(
      expect.objectContaining({ template: expect.objectContaining({ name: 'single' }) }));
  });

  it('honours an explicit --template over the default', async () => {
    const t = backlogTask();
    await run('work', t.task_id, '--template', 'team');
    expect(out.join('\n')).toContain('**Template:** `team@1`');
    expect(mocks.provisionMembers).toHaveBeenCalledWith(
      expect.objectContaining({ template: expect.objectContaining({ name: 'team' }) }));
  });

  it('is idempotent on an already-active task: reports and provisions nothing', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    mocks.createRoom.mockClear();
    await run('work', t.task_id);
    expect(out.join('\n')).toContain('## 📋 Task already active');
    expect(mocks.createRoom).not.toHaveBeenCalled();
    expect(getTask(t.task_id).room_id).toBe(ROOM_ID);
  });

  it('reports already_active in --json without re-provisioning', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    out = [];
    mocks.markdownRender.mockClear();
    await run('work', t.task_id, '--json');
    const payload = JSON.parse(out.join('\n'));
    expect(payload.status).toBe('already_active');
    expect(payload.task.task_id).toBe(t.task_id);
    expectExactJson({ schema_version: 1, task: getTask(t.task_id), status: 'already_active' });
  });

  it('task and room show expose per-seat launch and authenticated seat evidence', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    updateRoomRoleBriefing(ROOM_ID, 'Developer', {
      role: 'Developer', text: 'charter', sha256: 'f'.repeat(64), version: 2,
      state: 'configured', attempts: 1, updated_at: '2026-08-24T00:00:00.000Z',
    });
    updateMemberSeats(ROOM_ID, [{
      role_name: 'dev-1', identity_cid: 'd'.repeat(64), slot: 'dev',
      cowork_role: 'Developer', seat_state: 'active',
      launch: {
        state: 'launched', attempt: 1, action_id: 'action-1', launch_id: 'launch-1',
        mission_sha256: 'e'.repeat(64), updated_at: '2026-08-24T00:00:00.000Z',
      },
      briefing: {
        role: 'Developer', state: 'relay_queued', message_id: 'briefing-2',
        relay_result_record_id: 'relay-2', rejected_ack_count: 1,
        last_rejected_ack_seq: 9, last_rejected_ack_reason: 'owner_seat_cid mismatch',
      },
    }]);
    out = [];
    mocks.markdownRender.mockClear();
    await runLocalTask('show', t.task_id, '--json');
    const taskPayload = JSON.parse(out.join('\n'));
    expect(taskPayload.orchestration.member_seats[0].briefing.state).toBe('relay_queued');
    expectExactJson({
      schema_version: 1, task: getTask(t.task_id), orchestration: getRoomRecord(ROOM_ID), readiness: { state: 'ready' },
    });

    out = [];
    await runRoom('show', ROOM_ID);
    const text = out.join('\n');
    expect(text).toContain('seat active, launch launched');
    expect(text).not.toContain('briefing relay\\_queued');
    expect(text).not.toContain('acknowledgement');
    expect(text).not.toContain('sha256:');
    expect(text).toContain('`Developer` — version `2` — configured');
  });

  it('redacts stored saga errors and recovery hints from local human output', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    const secret = 'cannot connect using /secret/path token=canary-token';
    setSagaError(ROOM_ID, secret, secret, 'member_failed');
    out = [];
    await runRoom('show', ROOM_ID);
    const text = out.join('\n');
    expect(text).toContain('inspect role logs');
    expect(text).not.toContain('/secret/path');
    expect(text).not.toContain('canary-token');
  });

  it('refuses a terminal-state task', async () => {
    const t = backlogTask();
    cancelTask(t.task_id);
    await expect(run('work', t.task_id)).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('## ⚠️ Action not allowed');
    expect(out.join('\n')).toContain('already in a terminal state');
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it('errors on an unknown template', async () => {
    const t = backlogTask();
    await expect(run('work', t.task_id, '--template', 'nope')).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('## ⚠️ Not found');
    expect(out.join('\n')).toContain('ours-fleet template list');
  });

  it('blocks the task and errors when cowork is unavailable', async () => {
    mocks.createRoom.mockRejectedValue(new CoworkUnavailableError('socket missing'));
    const t = backlogTask();
    await expect(run('work', t.task_id)).rejects.toThrow(ExitError);
    const after = getTask(t.task_id);
    expect(after.state).toBe('provisioning');
    expect(after.blocked?.reason).toContain('unavailable');
  });

  it('reports HTTP management unavailability without claiming a socket failure', async () => {
    mocks.createRoom.mockRejectedValue(new CoworkUnavailableError('Cowork HTTP management failed; check the selected server and credential'));
    const t = backlogTask();
    await expect(run('work', t.task_id)).rejects.toThrow(ExitError);
    expect(getTask(t.task_id).blocked?.reason).toBe('Cowork management is unavailable');
  });

  it('retries provisioning for a blocked provisioning task', async () => {
    mocks.createRoom.mockRejectedValueOnce(new CoworkUnavailableError('socket missing'));
    const t = backlogTask();
    await expect(run('work', t.task_id)).rejects.toThrow(ExitError);
    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('active');
  });

  it('persists the selected template snapshot on the task before provisioning', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    const after = getTask(t.task_id);
    expect(after.template?.name).toBe('single');
    expect(after.template?.version).toBe(1);
    expect(after.template?.content_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('re-pins the task to an explicit --template override', async () => {
    const t = backlogTask();
    await run('work', t.task_id, '--template', 'team');
    const after = getTask(t.task_id);
    expect(after.template?.name).toBe('team');
    expect(after.template?.content_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a stored template whose snapshot has drifted, like task start', async () => {
    const t = createTask({
      title: 'Fix the parser',
      origin: { type: 'cli' },
      start: false,
      template: { name: 'team', version: 1, content_hash: 'f'.repeat(64) },
    });
    await expect(run('work', t.task_id)).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('template snapshot no longer matches the recorded template');
    expect(getTask(t.task_id).state).toBe('backlog');
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it('preserves the versioned CLI task-start drift error contract', async () => {
    const t = createTask({
      title: 'Drifted start', origin: { type: 'cli' }, start: false,
      template: { name: 'team', version: 7, content_hash: 'f'.repeat(64) },
    });
    await expect(run('start', t.task_id, '--json')).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('team@7');
    expect(getTask(t.task_id).state).toBe('backlog');
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it('resumes a room stuck in waiting_seats: second work reaches active', async () => {
    // First provisioning run ends with seats pending, exactly as the real
    // provisionMembers does when getSeats reports inactive members.
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) => {
      advanceSaga(roomId, 'wait_seats', 5, 'waiting_seats');
      return getRoomRecord(roomId)!;
    });
    const t = backlogTask();
    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('provisioning');
    expect(getRoomRecord(ROOM_ID)!.saga.phase).toBe('wait_seats');

    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('active');
    expect(mocks.createRoom).toHaveBeenCalledTimes(1);
    expect(mocks.provisionMembers).toHaveBeenCalledTimes(2);
    expect(mocks.provisionMembers).toHaveBeenLastCalledWith(
      expect.objectContaining({ roomId: ROOM_ID, taskId: t.task_id }));
  });

  it('work recovery uses the durable room snapshot after config template removal', async () => {
    writeCustomTemplate(true);
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) => {
      advanceSaga(roomId, 'wait_seats', 5, 'waiting_seats');
      return getRoomRecord(roomId)!;
    });
    const t = backlogTask();
    await run('work', t.task_id, '--template', 'durable');
    writeCustomTemplate(false);
    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('active');
    expect(mocks.provisionMembers).toHaveBeenLastCalledWith(expect.objectContaining({
      template: expect.objectContaining({ name: 'durable', version: 7 }),
    }));
  });

  it('refuses to resume a waiting room under a different --template', async () => {
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) => {
      advanceSaga(roomId, 'wait_seats', 5, 'waiting_seats');
      return getRoomRecord(roomId)!;
    });
    const t = backlogTask();
    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('provisioning');

    await expect(run('work', t.task_id, '--template', 'team')).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('does not match the room’s provisioned template');
    expect(getTask(t.task_id).template?.name).toBe('single');

    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('active');
  });

  it('rejects a conflicting --template against an already-active room', async () => {
    const t = backlogTask();
    await run('work', t.task_id);
    expect(getTask(t.task_id).state).toBe('active');

    await expect(run('work', t.task_id, '--template', 'team')).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('does not match the room’s provisioned template');
    expect(getTask(t.task_id).template?.name).toBe('single');

    out = [];
    await run('work', t.task_id, '--template', 'single');
    expect(out.join('\n')).toContain('## 📋 Task already active');
    await run('work', t.task_id);
    expect(out.join('\n')).toContain('## 📋 Task already active');
  });

  it('reports a non-resumable room instead of silently stranding the task', async () => {
    mocks.provisionMembers.mockImplementationOnce(async ({ roomId }: { roomId: string }) => {
      advanceSaga(roomId, 'wait_seats', 5, 'waiting_seats');
      return getRoomRecord(roomId)!;
    });
    const t = backlogTask();
    await run('work', t.task_id);
    advanceSaga(ROOM_ID, 'create_room', 1);
    await expect(run('work', t.task_id)).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain(`task start ${t.task_id}`);
  });
});

// ── task finish ──────────────────────────────────────────────────────────

describe('task finish', () => {
  async function activeTask() {
    const t = backlogTask();
    await run('work', t.task_id);
    return getTask(t.task_id);
  }

  it.each(['finish', 'done'])('%s takes an active task through review and archives its room', async action => {
    const t = await activeTask();
    await run(action, t.task_id);
    expect(getTask(t.task_id).state).toBe('done');
    expect(mocks.deleteManagedRoom).not.toHaveBeenCalled();
    expect(mocks.closeManagedRoom).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM_ID }));
  });

  it('finishes a task already in review', async () => {
    const t = await activeTask();
    reviewTask(t.task_id);
    await run('finish', t.task_id);
    expect(getTask(t.task_id).state).toBe('done');
  });

  it('persists the --summary as the task outcome', async () => {
    const t = await activeTask();
    await run('finish', t.task_id, '--summary', 'shipped the fix');
    expect(getTask(t.task_id).outcome?.summary).toBe('shipped the fix');
  });

  it('reads --summary-file for the outcome', async () => {
    const t = await activeTask();
    const file = join(dir, 'summary.txt');
    writeFileSync(file, 'summary from file');
    await run('finish', t.task_id, '--summary-file', file);
    expect(getTask(t.task_id).outcome?.summary).toBe('summary from file');
  });

  it('does not close the same archived room twice', async () => {
    const t = await activeTask();
    mocks.closeManagedRoom.mockImplementationOnce(async () => {
      const { closeRoom } = await import('../src/rooms-tasks/room-state.js');
      return closeRoom(ROOM_ID);
    });
    await run('finish', t.task_id);
    const first = getTask(t.task_id);
    await run('finish', t.task_id);
    expect(getTask(t.task_id)).toEqual(first);
    expect(mocks.closeManagedRoom).toHaveBeenCalledOnce();
  });

  it('refuses a backlog task: nothing to finish', async () => {
    const t = backlogTask();
    await expect(run('finish', t.task_id)).rejects.toThrow(ExitError);
    expect(getTask(t.task_id).state).toBe('backlog');
  });

  it('does not report successful finish when deterministic room close fails', async () => {
    mocks.closeManagedRoom.mockRejectedValue(new Error('room close failed'));
    const t = await activeTask();
    await expect(run('finish', t.task_id)).rejects.toThrow(ExitError);
    expect(getTask(t.task_id)).toMatchObject({
      state: 'review', terminal_intent: { status: 'pending', error: 'room close failed' },
    });
    expect(out.join('\n')).toContain('## ⚠️ Command failed');
    expect(out.join('\n')).not.toContain('room close failed');
  });

  it('the hidden worker durably records failures after terminal acceptance', async () => {
    mocks.closeManagedRoom.mockRejectedValue(new Error('hidden worker failed'));
    const t = await activeTask();
    beginFleetAuditCollection();
    await expect(run('finish', t.task_id)).rejects.toThrow(ExitError);
    const events=consumeFleetAuditCollection().presentations ?? [];
    expect(events.filter(event=>event.kind==='lifecycle_failure' && event.category==='settlement_failed')).toHaveLength(1);
    out = [];
    await expect(run('_settle', t.task_id)).rejects.toThrow(ExitError);
    expect(getTask(t.task_id)).toMatchObject({
      state: 'review',
      terminal_intent: {
        status: 'pending',
        first_failure: 'hidden worker failed',
        first_recovery_hint: `Retry 'ours-fleet task done ${t.task_id}'.`,
        error: 'hidden worker failed',
        recovery_hint: 'External settle worker failed. Retry the originating task terminal command.',
      },
    });
  });

  it('the hidden worker delegates settlement exactly once to the application service', async () => {
    const t = await activeTask();
    const settleTask = vi.spyOn(TaskRoomApplicationService.prototype, 'settleTask')
      .mockResolvedValue({ ...t, state: 'done' });
    await run('_settle', t.task_id);
    expect(settleTask).toHaveBeenCalledOnce();
    expect(settleTask).toHaveBeenCalledWith({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId: t.task_id,
    });
  });

  it('records a CLI settlement-worker launch failure through durable terminal state', async () => {
    mocks.launchFleetWorker.mockRejectedValueOnce(new Error('worker spawn failed'));
    const t = createTask({
      title: 'Cancel launch failure', origin: { type: 'cli' }, start: false, room_id: ROOM_ID,
    });
    await expect(run('cancel', t.task_id, t.task_id)).rejects.toThrow(ExitError);
    expect(getTask(t.task_id)).toMatchObject({
      terminal_intent: {
        status: 'pending', error: 'worker spawn failed',
        recovery_hint: `External settle worker failed to start. Retry ours-fleet task cancel ${t.task_id} ${t.task_id}.`,
      },
    });
  });

  it('repeating task finish resumes a pending terminal intent to convergence', async () => {
    mocks.closeManagedRoom.mockRejectedValueOnce(new Error('room close failed'));
    const t = await activeTask();
    await expect(run('finish', t.task_id)).rejects.toThrow(ExitError);
    out = [];
    await run('finish', t.task_id);
    expect(getTask(t.task_id)).toMatchObject({
      state: 'done', terminal_intent: {
        status: 'settled', first_failure: 'room close failed',
        first_recovery_hint: `Retry 'ours-fleet task done ${t.task_id}'.`,
      },
    });
    expect(out.join('\n')).toContain('Task finished');
  });

  it('emits the finished task as --json', async () => {
    const t = await activeTask();
    out = [];
    mocks.markdownRender.mockClear();
    await run('finish', t.task_id, '--json');
    const payload = JSON.parse(out.join('\n'));
    expect(payload.task.state).toBe('done');
    expectExactJson({ schema_version: 1, task: getTask(t.task_id) });
  });
});

// ── task delete ──────────────────────────────────────────────────────────

describe('task delete', () => {
  function doneTask() {
    const t = createTask({ title: 'Completed work', origin: { type: 'cli' } });
    updateTaskRoom(t.task_id, ROOM_ID, 'c'.repeat(64));
    createRoomRecord({ room_id: ROOM_ID, room_name: 'Archived room', task_id: t.task_id });
    activateTask(t.task_id);
    reviewTask(t.task_id);
    return completeTask(t.task_id);
  }

  it('requires the exact task ID twice before looking up the task', async () => {
    await expect(run('delete', 'missing-task', 'different-id')).rejects.toThrow(ExitError);
    expect(out.join('\n')).toContain('The two task IDs must match.');
  });

  it('deletes a done task and retires its room through the managed saga', async () => {
    const t = doneTask();
    await run('delete', t.task_id, t.task_id);
    expect(() => getTask(t.task_id)).toThrow(/not found/);
    expect(out.join('\n')).toContain('## 🗑️ Task deleted');
    expect(out.join('\n')).toContain(t.task_id);
    expect(mocks.closeManagedRoom).toHaveBeenCalled();
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
  });

  it('deletes an active task without requiring a false done transition', async () => {
    const t = createTask({ title: 'Active work', origin: { type: 'cli' } });
    updateTaskRoom(t.task_id, ROOM_ID, 'c'.repeat(64));
    createRoomRecord({ room_id: ROOM_ID, room_name: 'Live room', task_id: t.task_id });
    activateTask(t.task_id);
    await run('delete', t.task_id, t.task_id);
    expect(() => getTask(t.task_id)).toThrow(/not found/);
    expect(out.join('\n')).toContain('## 🗑️ Task deleted');
    expect(getRoomRecord(ROOM_ID)).toBeUndefined();
  });

  it('reports repeat deletion as an idempotent already-absent result', async () => {
    const t = doneTask();
    await run('delete', t.task_id, t.task_id);
    out = [];
    mocks.markdownRender.mockClear();
    await run('delete', t.task_id, t.task_id, '--json');
    expectExactJson({ schema_version: 1, task_id: t.task_id, deleted: false, already_absent: true });
  });

  it('pins the pending shapes when cleanup cannot settle within the bounded wait', async () => {
    const t = doneTask();
    mocks.launchFleetWorker.mockImplementation(async () => { /* worker never completes */ });
    vi.useFakeTimers();
    // Admission awaits real filesystem work before installing its 100ms poll.
    // Yield the real event loop without advancing the command's fake deadline.
    const advanceAcceptedWait = async (command: Promise<void>) => {
      const timers = vi.spyOn(globalThis, 'setTimeout');
      while (!timers.mock.calls.some(([, delay]) => delay === 100)) {
        await nextTurn();
      }
      timers.mockRestore();
      let settled = false;
      void command.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(59_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_100);
      await command;
    };
    try {
      const pendingJson = run('delete', t.task_id, t.task_id, '--json');
      await advanceAcceptedWait(pendingJson);
      expectExactJson({
        schema_version: 1, task_id: t.task_id, accepted: true, deleted: false, pending: true,
      });
      out = [];
      const pendingHuman = run('delete', t.task_id, t.task_id);
      await advanceAcceptedWait(pendingHuman);
    } finally { vi.useRealTimers(); }
    const text = out.join('\n');
    expect(text).toContain('deletion was accepted and cleanup is still settling');
    expect(text).toContain(`task delete ${t.task_id} ${t.task_id}`);
    expect(text).not.toContain('## 🗑️ Task deleted');
    expect(getTask(t.task_id).deletion?.status).toBe('pending');
  });
});

describe('internal room deletion workers', () => {
  it.each(['_delete', '_close'])('%s delegates settlement exactly once', async alias => {
    const settle = vi.spyOn(TaskRoomApplicationService.prototype, 'settleRoomDeletion')
      .mockResolvedValueOnce({ room_id: ROOM_ID, deleted: true });
    await runRoom(alias, ROOM_ID, '--json');
    expect(settle).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledWith({
      actor: { kind: 'internal_worker', surface: 'cli' }, roomId: ROOM_ID,
    });
    settle.mockRestore();
  });

  it('records the durable recovery hint when settlement fails', async () => {
    const settle = vi.spyOn(TaskRoomApplicationService.prototype, 'settleRoomDeletion')
      .mockRejectedValueOnce(new Error('remote delete unavailable'));
    const record = vi.spyOn(TaskRoomApplicationService.prototype, 'recordRoomSettlementError')
      .mockResolvedValueOnce(undefined as never);
    await expect(runRoom('_delete', ROOM_ID)).rejects.toThrow(ExitError);
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      actor: { kind: 'internal_worker', surface: 'cli' }, roomId: ROOM_ID,
      error: 'remote delete unavailable',
      recoveryHint: `External delete worker failed. Retry room delete ${ROOM_ID} ${ROOM_ID}.`,
    }));
    settle.mockRestore();
    record.mockRestore();
  });
});


describe('live task readiness CLI failures', () => {
  it.each(['start', 'work'])('renders %s failure as a safe state diagnostic, never ready', async command => {
    const task = backlogTask();
    await run('work', task.task_id);
    out.length = 0;
    mocks.provisionMembers.mockClear();
    mocks.liveReadiness.mockResolvedValue({ state: 'unknown', reason: 'control_unavailable', member: 'dev' });
    await expect(run(command, task.task_id)).rejects.toBeInstanceOf(ExitError);
    expect(out.join('\n')).toContain('unknown');
    expect(out.join('\n')).toContain('control\\_unavailable');
    expect(out.join('\n')).toContain('Assistant');
    expect(out.join('\n')).not.toContain('already active');
    expect(out.join('\n')).not.toContain('provisioning complete');
    expect(mocks.provisionMembers).not.toHaveBeenCalled();
    expect(getTask(task.task_id).state).toBe('active');
  });
});

it.each(['ready', 'unknown', 'degraded'])('task show exposes %s health separately from active lifecycle', async state => {
  const t = backlogTask(); startTask(t.task_id); activateTask(t.task_id);
  mocks.liveReadiness.mockResolvedValue(state === 'ready' ? undefined : { state, reason: 'control_unavailable' });
  out.length = 0;
  await run('show', t.task_id, '--json');
  const value = JSON.parse(out.join('\n'));
  expect(value.task.state).toBe('active');
  expect(value.readiness.state).toBe(state);
  expect(mocks.coworkOptions).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 2000 }));
  expect(getTask(t.task_id).state).toBe('active');
  out.length = 0;
  await run('show', t.task_id);
  expect(out.join('\n')).toContain('Readiness');
  expect(out.join('\n')).toContain(state);
});

describe('pending task deletion status', () => {
  it('includes unresolved deletions explicitly in list and grouped JSON', async () => {
    const t = backlogTask();
    beginTaskDeletionIntent(t.task_id, { kind: 'local_control', surface: 'cli' });
    setTaskDeletionError(t.task_id, 'EACCES during cleanup', 'Retry explicit task deletion');
    const before = getTask(t.task_id);
    await runLocalTask('list', '--json');
    expect(JSON.parse(out.join('\n')).tasks).toEqual([]);
    out.length = 0;
    await runLocalTask('list', '--include-deleting', '--json');
    expect(JSON.parse(out.join('\n')).tasks).toEqual([before]);
    out.length = 0;
    await runLocalTask('list', '--include-deleting', '--group-by-list', '--json');
    expect(JSON.parse(out.join('\n')).groups.flatMap((group: { tasks: unknown[] }) => group.tasks)).toEqual([before]);
    out.length = 0;
    await runLocalTask('list', '--include-deleting');
    expect(out.join('\n')).toContain('Deletion pending');
    expect(out.join('\n')).toContain('EACCES during cleanup');
    expect(getTask(t.task_id)).toEqual(before);
    expect(mocks.launchFleetWorker).not.toHaveBeenCalled();
  });

  it('shows pending cleanup/error/retry without probing the retiring active agent', async () => {
    const t = backlogTask(); startTask(t.task_id); activateTask(t.task_id);
    beginTaskDeletionIntent(t.task_id, { kind: 'local_control', surface: 'cli' });
    setTaskDeletionError(t.task_id, 'EACCES during cleanup', 'Retry explicit task deletion');
    const before = getTask(t.task_id);
    await runLocalTask('show', t.task_id, '--json');
    const shown = JSON.parse(out.join('\n'));
    expect(shown.task.deletion).toEqual(before.deletion);
    expect(shown.readiness).toBeUndefined();
    out.length = 0;
    await runLocalTask('show', t.task_id);
    expect(out.join('\n')).toContain('cleanup is not complete');
    expect(out.join('\n')).toContain('EACCES during cleanup');
    expect(out.join('\n')).toContain(`ours-fleet task delete ${t.task_id} ${t.task_id}`);
    expect(mocks.liveReadiness).not.toHaveBeenCalled();
    expect(mocks.launchFleetWorker).not.toHaveBeenCalled();
    expect(getTask(t.task_id)).toEqual(before);
  });
});
