import { agentId } from './fixtures/agent-id.mjs';
import { writeManagedRecovery } from '../src/managed-recovery.js';
import { fleetHostBackend } from '../src/supervisor/fleet.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { tasksDir, createTask, startTask, updateTaskRoom, beginTaskDeletionIntent } from '../src/rooms-tasks/task-state.js';
import { createRoomRecord, updateMemberSeats } from '../src/rooms-tasks/room-state.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { prepareTempSupervisor, readTempSupervisor, makeTempSupervisorLauncher, reclaimStaleTempState, stopTempSupervisor, tempSupervisorLiveness, tempArchiveForLaunch, TEMP_STOP_REQUEST_FILE } from '../src/temp-lifecycle.js';
import { memberKey, memberPath, readMember, unregisterTaskMember, assertTaskRegistrationsAbsent } from '../src/supervisor/catalog.js';
import { taskSupervisorMayRun } from '../src/task-supervision.js';
import { retireTaskMemberService } from '../src/rooms-tasks/task-service-retirement.js';
import { runTemp, readRestartLedger, writeRestartLedger } from '../src/runner.js';
import { recoverTaskMembers } from '../src/rooms-tasks/recovery.js';
import { adoptLegacyTaskMember } from '../src/rooms-tasks/legacy-task-member.js';
import { binderKey } from '../src/agent-ours/state.js';
import { readClientProfile } from '../src/client-profile.js';
import { parse } from 'yaml';
import { gatewayFixture } from './gateway-fixture.js';

let root: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'fleet-task-durable-'));
  vi.stubEnv('OURS_FLEET_HOME', root);
  vi.stubEnv('OURS_CONFIG', gatewayFixture(root).env.OURS_CONFIG);
  const setup = async () => ({ code: 0, stdout: '', stderr: '' });
  await fleetHostBackend(setup, 'linux').init('/fixture/fleet');
  await fleetHostBackend(setup, 'darwin').init('/fixture/fleet');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const task = createTask({ title: 'Durable', origin: { type: 'cli' }, start: false });
  startTask(task.task_id);
  const room = createRoomRecord({ room_id: 'task-room', room_name: 'Durable', room_identity_cid: 'ROOMCID', task_id: task.task_id });
  updateTaskRoom(task.task_id, room.room_id, 'ROOMCID');
  const name = 'TaskDeveloper', dir = agentDir(name, true), action = 'task-action';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'role.yaml'), stringify({ name, identity: name, harness: 'codex', cwd: task.workspace!.path, monitor: { mode: 'fleet' }, roomMemberStartup: {
    workspace: task.workspace, task_id: task.task_id, room_id: room.room_id, room_identity_cid: 'ROOMCID', identity_name: name, invite_id: 'invite', role: 'Developer', task: 'Work', invite: '', owner_seat_cid: null,
  } }));
  writeFileSync(join(dir, 'creation.json'), JSON.stringify({ role: name, creationActionId: action }));
  const metadata = prepareTempSupervisor(dir, name, { taskId: task.task_id, roomId: room.room_id, roomIdentityCid: 'ROOMCID', creationActionId: action });
  updateMemberSeats(room.room_id, [{ role_name: name, slot: 'developer', cowork_role: 'Developer', seat_state: 'pending', invite_id: 'invite', launch: {
    state: 'intent', action_id: action, attempt: 1, updated_at: '',
  } }]);
  return { task, room, name, dir, metadata };
}

it.each(['linux', 'darwin'] as const)('registers task members under the single Fleet service on %s and removes only membership', async platform => {
  const f = fixture(), calls: string[][] = [];
  const exec = vi.fn(async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd === 'launchctl' && args[0] === 'print') return calls.some(call => call[1] === 'bootstrap')
      ? { code: 0, stdout: 'state = running', stderr: '' } : { code: 1, stdout: '', stderr: 'Could not find service' };
    return { code: 0, stdout: 'active\n', stderr: '' };
  });
  await makeTempSupervisorLauncher({ platform, supervisor: platform === 'linux' ? 'systemd' : 'launchd', exec })('/fixture/fleet', ['_run-temp', f.name], f.dir);
  const service = platform === 'linux'
    ? join(root, '.config/systemd/user/ours-fleet.service')
    : join(root, 'Library/LaunchAgents/network.ours.fleet.plist');
  const text = readFileSync(service, 'utf8');
  expect(text).toContain('_run-fleet');
  expect(readMember(memberKey(f.name, 'task'))?.taskOwner).toEqual(f.metadata.taskOwner);
  expect(text).toContain(platform === 'linux' ? 'WantedBy=default.target' : '<key>RunAtLoad</key><true/>');
  expect(text).not.toContain('OURS_API_TOKEN');
  expect(calls.some(call => call[0] === 'systemd-run' || call[1] === 'submit')).toBe(false);
  expect(readTempSupervisor(f.dir)?.taskOwner).toEqual(f.metadata.taskOwner);
  const id = readTempSupervisor(f.dir)?.launchId;
  await reclaimStaleTempState({ now: () => Date.now() + 100_000, exec: async () => ({ code: 0, stdout: 'inactive\n', stderr: '' }) });
  expect(existsSync(f.dir)).toBe(true);
  await stopTempSupervisor(f.name, { exec });
  expect(existsSync(service)).toBe(true);
  expect(readMember(memberKey(f.name, 'task'))).toBeUndefined();
  expect(readTempSupervisor(f.dir)?.launchId).toBe(id);
  expect(calls.some(call => call.includes('disable') || call.includes('bootout') || call.includes('restart'))).toBe(false);
});

it('fences deleted tasks and mismatched actions before harness/identity work', async () => {
  const f = fixture();
  expect(taskSupervisorMayRun(f.name)).toBe(true);
  const attempt = vi.fn();
  beginTaskDeletionIntent(f.task.task_id, { kind: 'local_control', surface: 'cli' });
  expect(taskSupervisorMayRun(f.name)).toBe(false);
  await runTemp(f.name, {}, attempt);
  expect(attempt).not.toHaveBeenCalled();
  expect(existsSync(f.dir)).toBe(true);
  writeFileSync(join(f.dir, 'creation.json'), JSON.stringify({ role: f.name, creationActionId: 'wrong' }));
  await expect(runTemp(f.name, {}, attempt)).rejects.toThrow('TASK_SUPERVISOR_OWNERSHIP_MISMATCH');
});

it('retains state and owner on orderly supervisor stop and counts failures across resumes', async () => {
  const f = fixture(), release = vi.fn();
  writeFileSync(join(f.dir, '.session-id'), 'stable-session\n');
  let stop = false, clock = 0;
  const attempts = vi.fn(async (_name, options) => {
    expect(options).toMatchObject({ temp: true, allowResumeRotation: false });
    return { elapsedSecs: 0, mode: 'resume' as const, rotated: false, exit: { version: 1 as const, class: 'unknown' as const, detail: 'failed session' } };
  });
  await runTemp(f.name, { shouldStop: () => stop, releaseAgentOurs: release, now: () => clock, sleep: async ms => { clock += ms; stop = true; }, log: () => {} }, attempts);
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(readRestartLedger(f.dir).consecutiveImmediateFailures).toBe(1);
  stop = false;
  await runTemp(f.name, { shouldStop: () => stop, releaseAgentOurs: release, now: () => clock, sleep: async ms => { clock += ms; stop = true; }, log: () => {} }, attempts);
  expect(readRestartLedger(f.dir).consecutiveImmediateFailures).toBe(2);
  expect(readFileSync(join(f.dir, '.session-id'), 'utf8')).toBe('stable-session\n');
  expect(readTempSupervisor(f.dir)?.launchId).toBe(f.metadata.launchId);
  expect(release).not.toHaveBeenCalled();
  expect(existsSync(join(f.dir, '.supervisor-run.json'))).toBe(false);
  expect(existsSync(join(f.dir, 'termination.jsonl'))).toBe(false);
});

it('recovers the same task launch after real process signals and rejects an overlapping supervisor', async () => {
  const f = fixture(), driver = join(root, 'task-worker.mjs');
  const runner = fileURLToPath(new URL('../dist/runner.js', import.meta.url));
  const metadataPath = join(f.dir, '.temp-supervisor.json');
  writeFileSync(join(f.dir, '.session-id'), 'stable-session\n');
  writeFileSync(driver, `import {runTemp} from ${JSON.stringify(runner)};
    import {readFileSync} from 'node:fs';
    await runTemp(${JSON.stringify(f.name)}, {log:()=>{}}, async(name,opts,deps)=>{
      process.send({pid:process.pid,session:readFileSync(${JSON.stringify(join(f.dir, '.session-id'))},'utf8'),opts});
      while(!deps.shouldStop()) await new Promise(r=>setTimeout(r,10));
      return {elapsedSecs:100,mode:'resume',rotated:false,exit:{version:1,class:'clean',detail:'shutdown'}};
    });`);
  const children: ReturnType<typeof spawn>[] = [];
  const launch = () => {
    const child = spawn(process.execPath, [driver], { env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.push(child);
    let error = ''; child.stderr!.on('data', chunk => { error += chunk; });
    const exited = new Promise<{code: number | null; signal: string | null; error: string}>(resolve => child.once('exit', (code, signal) => resolve({ code, signal, error })));
    const started = new Promise<{pid: number; session: string; opts: unknown}>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('worker readiness timeout')), 10_000);
      child.once('message', value => { clearTimeout(timeout); resolve(value as any); });
      child.once('exit', () => { clearTimeout(timeout); reject(Error(error || 'worker exited')); });
    });
    return { child, exited, started };
  };
  try {
    const first = launch(), a = await first.started;
    expect(a.opts).toMatchObject({ temp: true, allowResumeRotation: false });
    const overlap = launch();
    await expect(overlap.started).rejects.toThrow(/overlap|handoff|within/);
    expect((await overlap.exited).code).not.toBe(0);
    expect(JSON.parse(readFileSync(metadataPath, 'utf8')).pid).toBe(a.pid);
    first.child.kill('SIGTERM');
    expect((await first.exited).code).toBe(0);
    expect(existsSync(f.dir)).toBe(true);
    expect(existsSync(join(f.dir, 'termination.jsonl'))).toBe(false);
    const second = launch(), b = await second.started;
    expect(b.session).toBe(a.session);
    second.child.kill('SIGKILL'); await second.exited;
    const third = launch(), c = await third.started;
    expect(c.session).toBe(a.session);
    expect(c.pid).not.toBe(b.pid);
    expect(readRestartLedger(f.dir).lastTermination?.class).toBe('abrupt');
    expect(readTempSupervisor(f.dir)?.launchId).toBe(f.metadata.launchId);
    third.child.kill('SIGTERM'); expect((await third.exited).code).toBe(0);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}, 25_000);

function admittedFixture(cid = 'MEMBERCID') {
  const f = fixture(), daemon = readClientProfile(process.env).expectedInstanceId;
  updateMemberSeats(f.room.room_id, [{ role_name: f.name, identity_cid: cid, slot: 'developer', cowork_role: 'Developer',
    seat_state: 'active', invite_id: 'invite', launch: { state: 'launched', action_id: 'task-action',
      launch_id: f.metadata.launchId, attempt: 1, updated_at: '' } }]);
  const privateDir = join(stateRoot(), 'private-ours', binderKey(daemon, f.name));
  mkdirSync(privateDir, { recursive: true });
  writeFileSync(join(privateDir, 'instance.json'), JSON.stringify({ instance: 'instance', role: f.name, temporary: true }));
  writeFileSync(join(privateDir, 'owner.json'), JSON.stringify({ instance: 'instance', token: 'fixture-owner' }));
  writeFileSync(join(privateDir, 'identity-pin.json'), JSON.stringify({ daemon, name: f.name, cid }));
  writeFileSync(join(privateDir, 'state.json'), JSON.stringify({ version: 1, instance: 'instance', generation: 1,
    daemon, name: f.name, cid, lifetime: 'temporary', action: 'task-action', phase: 'RECOVERING', revision: 1, updatedAt: '',
    room: { id: f.room.room_id, cid: 'ROOMCID', seat: 'Developer', agentCid: cid, action: 'invite' } }));
  const launchDir = join(stateRoot(), 'private-ours', 'launches'); mkdirSync(launchDir, { recursive: true });
  writeFileSync(join(launchDir, binderKey('temporary', f.name) + '.json'), JSON.stringify({ role: f.name, identity: f.name, action: 'task-action' }));
  const inputs = join(stateRoot(), 'private-ours', 'room-inputs'); mkdirSync(inputs, { recursive: true });
  writeFileSync(join(inputs, binderKey('ROOMCID', f.name) + '.ready.json'), JSON.stringify({ room: f.room.room_id, cid, invite: 'invite', generation: 1 }));
  writeFileSync(join(f.dir, '.session-id'), 'stable-runner');
  writeFileSync(join(f.dir, '.acp-session-id'), 'stable-acp');
  writeFileSync(join(f.dir, '.booted'), 'previous-start');
  writeFileSync(join(f.dir, '.identity'), f.name);
  const remote = { room_id: f.room.room_id, identity_cid: 'ROOMCID', state: 'active', seats: [{
    display_name: f.name, identity_cid: cid, invite_id: 'invite', role: 'Developer', seat_state: 'active' }] };
  return { ...f, privateDir, cowork: { getRoom: vi.fn(async () => remote as any) } };
}

it.each(['running', 'held', 'release-failed', 'wrong-owner'])('terminally retires only an explicitly stopped exact task member: %s', async mode => {
  const f = admittedFixture(), release = vi.fn(async () => {});
  const stop = () => writeFileSync(join(f.dir, TEMP_STOP_REQUEST_FILE), JSON.stringify({ reason: 'operator-stop' }));
  const attempt = vi.fn(async () => {
    stop();
    return { elapsedSecs: 100, mode: 'resume' as const, rotated: false,
      exit: { version: 1 as const, class: 'clean' as const, detail: 'operator stop' } };
  });
  if (mode === 'held') {
    writeRestartLedger(f.dir, { version: 1, consecutiveImmediateFailures: 5, circuit: 'open',
      resumeDiscarded: false, nextDelayMs: 0, updatedAt: '' });
  }
  if (mode === 'release-failed') release.mockRejectedValueOnce(Error('release unavailable'));
  if (mode === 'wrong-owner') {
    stop(); writeFileSync(join(f.dir, 'creation.json'), JSON.stringify({ role: f.name, creationActionId: 'foreign' }));
  }
  const run = runTemp(f.name, { releaseAgentOurs: release, sleep: async () => stop(), log: () => {} }, attempt);
  if (mode === 'wrong-owner' || mode === 'release-failed') {
    await expect(run).rejects.toThrow(mode === 'wrong-owner' ? 'TASK_SUPERVISOR_OWNERSHIP_MISMATCH' : 'release unavailable');
    expect(existsSync(f.dir)).toBe(true); expect(tempArchiveForLaunch(f.name, f.metadata.launchId)).toBeUndefined();
    if (mode === 'wrong-owner') expect(release).not.toHaveBeenCalled();
  } else {
    await run;
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ name: f.name, identity: f.name }), { cid: 'MEMBERCID', action: 'task-action' });
    expect(existsSync(f.dir)).toBe(false);
    const archive = tempArchiveForLaunch(f.name, f.metadata.launchId)!;
    expect(readFileSync(join(archive, 'termination.jsonl'), 'utf8')).toContain('operator-stop');
    if (mode === 'held') expect(attempt).not.toHaveBeenCalled();
  }
});

it('resumes proven members and resets a held circuit without changing launch/context', async () => {
  const f = admittedFixture(), resume = vi.fn(async () => {});
  writeRestartLedger(f.dir, { version: 1, consecutiveImmediateFailures: 5, circuit: 'open',
    resumeDiscarded: false, nextDelayMs: 0, updatedAt: '' });
  const cowork = vi.fn(() => f.cowork as unknown as import('../src/rooms-tasks/cowork-adapter.js').CoworkAdapter);
  const service = new TaskRoomApplicationService(undefined, {
    loadConfiguration: () => ({ roles: [] } as unknown as import('../src/config.js').FleetConfig), cowork, binPath: () => '/fixture/fleet',
    memberRecovery: { liveness: async () => 'stopped', resume },
  });
  const request = { actor: { kind: 'local_control', surface: 'cli' }, taskId: f.task.task_id } as const;
  expect(await service.recoverTaskMembers(request)).toEqual([{ name: f.name, status: 'resumed' }]);
  expect(resume).toHaveBeenCalledWith(f.name, '/fixture/fleet');
  expect(readRestartLedger(f.dir).circuit).toBe('closed');
  expect(readTempSupervisor(f.dir)?.launchId).toBe(f.metadata.launchId);
  expect(readFileSync(join(f.dir, '.acp-session-id'), 'utf8')).toBe('stable-acp');
  rmSync(join(tasksDir(), request.taskId + '.json'));
  await expect(service.recoverTaskMembers(request)).rejects.toThrow('task not found');
  expect(cowork).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledTimes(1);
});

it('leaves running legacy members untouched, then adopts only proven stopped state', async () => {
  const f = admittedFixture(), resume = vi.fn(async () => {});
  const metadata = readTempSupervisor(f.dir)!; delete metadata.taskOwner;
  writeFileSync(join(f.dir, '.temp-supervisor.json'), JSON.stringify(metadata));
  const role = parse(readFileSync(join(f.dir, 'role.yaml'), 'utf8')); delete role.roomMemberStartup.task_id;
  writeFileSync(join(f.dir, 'role.yaml'), stringify(role));
  const before = readFileSync(join(f.dir, 'role.yaml'));
  expect(await recoverTaskMembers({ taskId: f.task.task_id, binPath: '/fixture/fleet', cowork: f.cowork,
    deps: { liveness: async () => 'running', resume } })).toEqual([{ name: f.name, status: 'migration_pending' }]);
  expect(readFileSync(join(f.dir, 'role.yaml'))).toEqual(before); expect(resume).not.toHaveBeenCalled();
  await recoverTaskMembers({ taskId: f.task.task_id, binPath: '/fixture/fleet', cowork: f.cowork,
    deps: { liveness: async () => 'stopped', resume, adopt: async () => {
      await adoptLegacyTaskMember(f.metadata.taskOwner!, f.name, { liveness: async () => 'stopped', verifyIdentity: async () => {} });
    } } });
  expect(resume).toHaveBeenCalledTimes(1);
  expect(readTempSupervisor(f.dir)?.launchId).toBe(f.metadata.launchId);
});

it('permits a first backend retry under the exact admitted owner only before any prompt could run', () => {
  const f = admittedFixture(); rmSync(join(f.dir, '.acp-session-id'));
  writeManagedRecovery(f.dir, { version: 1, session: 'pending', readiness: false, initial: 'pending', active: false });
  expect(taskSupervisorMayRun(f.name)).toBe(true);
  writeManagedRecovery(f.dir, { version: 1, session: 'established', readiness: false, initial: 'pending', active: false });
  expect(() => taskSupervisorMayRun(f.name)).toThrow();
  writeManagedRecovery(f.dir, { version: 1, session: 'pending', readiness: false, initial: 'dispatching', active: true });
  expect(() => taskSupervisorMayRun(f.name)).toThrow();
});

it.each(['unknown', 'session', 'runner', 'unsafe-session', 'owner', 'workspace', 'retirement', 'remote'])('fails recovery closed for %s evidence', async missing => {
  const f = admittedFixture(), resume = vi.fn(async () => {});
  if (missing === 'runner') rmSync(join(f.dir, '.session-id'));
  if (missing === 'unsafe-session') writeFileSync(join(f.dir, '.acp-session-id'), '  stable-acp  ');
  if (missing === 'session') rmSync(join(f.dir, '.acp-session-id'));
  if (missing === 'owner') rmSync(join(f.privateDir, 'owner.json'));
  if (missing === 'workspace') writeFileSync(join(f.task.workspace!.path, '.fleet-workspace.json'), '{}');
  if (missing === 'retirement') writeFileSync(join(f.dir, '.temp-stop-request.json'), JSON.stringify({ reason: 'operator-stop' }));
  if (missing === 'remote') f.cowork.getRoom.mockRejectedValue(Error('authority unavailable'));
  await expect(recoverTaskMembers({ taskId: f.task.task_id, binPath: '/fixture/fleet', cowork: f.cowork,
    deps: { liveness: async () => missing === 'unknown' ? 'unknown' : 'stopped', resume } })).rejects.toThrow();
  expect(resume).not.toHaveBeenCalled();
  expect(readTempSupervisor(f.dir)?.launchId).toBe(f.metadata.launchId);
});

it('does not bootstrap an existing macOS service when liveness cannot be read', async () => {
  const f = fixture(), exec = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'permission denied' }));
  await expect(makeTempSupervisorLauncher({ platform: 'darwin', supervisor: 'launchd', exec })(
    '/fixture/fleet', ['_run-temp', f.name], f.dir)).rejects.toThrow('FLEET_SERVICE_LIVENESS_UNKNOWN');
  expect(exec.mock.calls).toHaveLength(1);
});

import { allocateLayoutMemberName } from '../src/rooms-tasks/layout-member-retirement.js';
it.each(['legacy','allocated'])('uses explicit %s layout ownership and excludes borrowed participants from recovery', async (naming) => {
  const task = createTask({ title: 'Layout', origin: { type: 'cli' }, layout: { name: 'work', definition_hash: 'hash' } });
  const runId = task.layout!.run_id, key = 'room:developer';
  const name = naming === 'allocated' ? allocateLayoutMemberName(runId,key,[{label:'Developer',source:'template_ref'}]) : `layout-${createHash('sha256').update(runId + ':' + key).digest('hex').slice(0, 16)}`;
  const dir = agentDir(name, true); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'role.yaml'), stringify({ name, identity: name, cwd: task.workspace!.path }));
  writeFileSync(join(dir, 'creation.json'), JSON.stringify({ role: name, creationActionId: `${runId}:${key}` }));
  prepareTempSupervisor(dir, name, { taskId: task.task_id, layout: { runId, participant: key }, creationActionId: `${runId}:${key}` });
  const layoutDir = join(stateRoot(), 'layouts'); mkdirSync(layoutDir, { recursive: true });
  const path = join(layoutDir, runId + '.json');
  writeFileSync(path, JSON.stringify({ participants: { [key]: { owned: true } } }));
  expect(taskSupervisorMayRun(name)).toBe(true); // provisioning intent precedes the first instance
  if(naming==='allocated'){
    const {NativeLayoutSupervisor}=await import('../src/rooms-tasks/layout-service.js');
    const supervisor=new NativeLayoutSupervisor(undefined,runId,{});
    const instance={agent:name,temporary:true,supervisor:supervisor.id,launch:'launch',session:'session',cid:'cid'};
    const inspect=vi.spyOn(supervisor,'inspect').mockResolvedValue(instance);
    expect(await supervisor.recoverSpawn(key)).toEqual(instance);
    expect(inspect).toHaveBeenCalledWith(name,true);
    writeFileSync(join(dir,'creation.json'),JSON.stringify({role:name,creationActionId:'different'}));
    await expect(supervisor.recoverSpawn(key)).rejects.toThrow();
    expect(inspect).toHaveBeenCalledTimes(1);
    writeFileSync(join(dir,'creation.json'),JSON.stringify({role:name,creationActionId:runId+':'+key}));
  }
  writeFileSync(path, JSON.stringify({ participants: { [key]: { owned: false } } }));
  expect(() => taskSupervisorMayRun(name)).toThrow('TASK_LAYOUT_PARTICIPANT_MISMATCH');
  const resume = vi.fn(async () => {}), liveness = vi.fn(async () => 'stopped' as const);
  expect(await recoverTaskMembers({ taskId: task.task_id, binPath: '/fixture/fleet', deps: { resume, liveness } })).toEqual([]);
  expect(resume).not.toHaveBeenCalled(); expect(liveness).not.toHaveBeenCalled();
});

it('lets an agent added to a custom team run in the mission folder, until it is removed', async () => {
  const task = createTask({ title: 'Custom team', origin: { type: 'cli' }, layout: { name: 'assistant-custom', definition_hash: 'hash' } });
  const { updateTaskContribution } = await import('../src/rooms-tasks/task-state.js');
  updateTaskContribution(task.task_id, t => {
    t.assistant_team = { request: { kind: 'custom', seats: [] }, seats: [{ key: 'lead' }] } as never;
    return { value: undefined, changed: true };
  });
  const runId = task.layout!.run_id, key = 'reviewer', action = `${runId}:${key}`;
  const name = allocateLayoutMemberName(runId, key, [{ label: 'Critic', source: 'role_override' }]);
  const dir = agentDir(name, true); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'role.yaml'), stringify({ name, identity: name, cwd: task.workspace!.path }));
  writeFileSync(join(dir, 'creation.json'), JSON.stringify({ role: name, creationActionId: action }));
  prepareTempSupervisor(dir, name, { taskId: task.task_id, layout: { runId, participant: key }, creationActionId: action });
  mkdirSync(join(stateRoot(), 'layouts'), { recursive: true });
  const save = (run: object) => writeFileSync(join(stateRoot(), 'layouts', runId + '.json'), JSON.stringify(run));
  save({ participants: { [key]: { owned: true } }, additional_members: { [key]: { room: 'task' } } });
  expect(taskSupervisorMayRun(name)).toBe(true);
  save({ participants: { [key]: { owned: true, removed: { at: 'now' } } }, additional_members: { [key]: { room: 'task' } } });
  expect(taskSupervisorMayRun(name)).toBe(false);
  save({ participants: { [key]: { owned: true } } }); // neither planned nor added
  expect(() => taskSupervisorMayRun(name)).toThrow('TASK_WORKSPACE_MISMATCH');
});

it('removes the exact retained service after losing live task member state', async () => {
  const f = fixture(), exec = vi.fn(async () => ({ code: 0, stdout: 'active', stderr: '' }));
  await makeTempSupervisorLauncher({ platform: 'linux', supervisor: 'systemd', exec })(
    '/fixture/fleet', ['_run-temp', f.name], f.dir);
  const proof = memberPath(memberKey(f.name, 'task'));
  const service = join(root, '.config/systemd/user/ours-fleet.service');
  rmSync(f.dir, { recursive: true });
  await expect(unregisterTaskMember(f.name, { taskId: 'other-task', creationActionId: 'task-action' }, { exec }))
    .rejects.toThrow('TASK_SERVICE_OWNER_MISMATCH');
  expect(existsSync(service)).toBe(true); expect(existsSync(proof)).toBe(true);
  await unregisterTaskMember(f.name, f.metadata.taskOwner!, { exec });
  expect(existsSync(service)).toBe(true); expect(existsSync(proof)).toBe(false);
  await unregisterTaskMember(f.name, f.metadata.taskOwner!, { exec: async () => ({ code: 0, stdout: 'not-found', stderr: '' }) }); // retry
});

it('refuses corrupt task supervisor metadata instead of entering standalone temporary retirement', async () => {
  const f = fixture(), attempt = vi.fn();
  writeFileSync(join(f.dir, '.temp-supervisor.json'), '{}');
  await expect(runTemp(f.name, {}, attempt)).rejects.toThrow('TASK_SUPERVISOR_OWNER_MISSING');
  expect(attempt).not.toHaveBeenCalled(); expect(existsSync(f.dir)).toBe(true);
});

it.each(['permanent', 'symlink'])('refuses retained task startup with %s ownership evidence', mode => {
  const f = admittedFixture();
  if (mode === 'permanent') mkdirSync(agentDir(f.name), { recursive: true });
  else { const path = join(f.privateDir, 'identity-pin.json'), copy = join(root, 'other-pin');
    writeFileSync(copy, readFileSync(path)); rmSync(path); symlinkSync(copy, path); }
  expect(() => taskSupervisorMayRun(f.name)).toThrow();
});

it('blocks task erasure while a surviving service proof references a lost layout or room', async () => {
  const f = fixture(), exec = async () => ({ code: 0, stdout: 'active', stderr: '' });
  await makeTempSupervisorLauncher({ platform: 'linux', supervisor: 'systemd', exec })('/fixture/fleet', ['_run-temp', f.name], f.dir);
  expect(() => assertTaskRegistrationsAbsent('another-task')).not.toThrow();
  rmSync(f.dir, { recursive: true });
  expect(() => assertTaskRegistrationsAbsent(f.task.task_id)).toThrow('TASK_SERVICES_REMAIN');
  await unregisterTaskMember(f.name, { taskId: f.task.task_id, launchId: f.metadata.launchId }, { exec });
  expect(() => assertTaskRegistrationsAbsent(f.task.task_id)).not.toThrow();
});

it.each(['systemd-persistent', 'launchd-persistent', 'unknown'])('rejects unsupported supervisor kind %s before startup or retirement', async kind => {
  const f = fixture(), exec = vi.fn(), attempt = vi.fn();
  writeFileSync(join(f.dir, '.temp-supervisor.json'), JSON.stringify({ ...f.metadata, kind }));
  await expect(runTemp(f.name, {}, attempt)).rejects.toThrow('TEMP_SUPERVISOR_KIND_UNSUPPORTED');
  await expect(tempSupervisorLiveness(f.dir, { exec })).rejects.toThrow('TEMP_SUPERVISOR_KIND_UNSUPPORTED');
  await expect(stopTempSupervisor(f.name, { exec })).rejects.toThrow('TEMP_SUPERVISOR_KIND_UNSUPPORTED');
  await expect(retireTaskMemberService(f.name, f.metadata.taskOwner!, exec)).rejects.toThrow('TEMP_SUPERVISOR_KIND_UNSUPPORTED');
  expect(attempt).not.toHaveBeenCalled(); expect(exec).not.toHaveBeenCalled();
  expect(existsSync(join(f.dir, TEMP_STOP_REQUEST_FILE))).toBe(false);
});

it('binds channel pages to a live mission seat without granting a personal profile', async () => {
  const { default: fastify } = await import('fastify');
  const { registerChannels, channelToolIdentity } = await import('../src/web/channels.js');
  const { profileContext } = await import('../src/assistant-chat/agent-scope.js');
  const { registerMember, writeMember } = await import('../src/supervisor/catalog.js');
  const { writeV2Fixture } = await import('./v2-fixture.js');
  const address = agentId('TaskDeveloper') + '@' + 'a'.repeat(64);
  const f = admittedFixture(address);
  writeV2Fixture(join(root, 'fleet.yaml'), { defaults:{harness:'codex',session:'acp'}, roles:{ Other:{} } });
  const {member} = await registerMember({dir:f.dir, kind:'task', name:f.name, taskOwner:f.metadata.taskOwner, launchId:f.metadata.launchId});
  member.generation = 'live';
  writeMember(member);
  const file = join(f.privateDir, 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.phase = 'SERVING';
  state.room.seat = 'invite';
  writeFileSync(file, JSON.stringify(state));
  mkdirSync(join(f.dir,'.ours-bridge'));
  writeFileSync(join(f.dir,'.ours-bridge','descriptor.json'),JSON.stringify({
    role:f.name, identity:f.name, cid:address, generation:1, capability:'fixture',
  }));
  const identity = {name:f.name,address,generation:1,instance:'instance'};
  const principalCid = 'c'.repeat(64), peer = agentId('Peer') + '@'+principalCid;
  const contacts = [{type:'human',address:peer,principalCid,at:''}];
  const control = {
    agentContacts:vi.fn(), channelContacts:async()=>({identity,contacts}),
    agentHistory:vi.fn(async()=>({identity,items:[],next_cursor:null})),
  };
  const app = fastify();
  registerChannels(app, {authenticate:vi.fn()} as any, {session:async()=>control} as any);
  const get = (path:string) => app.inject({url:'/api/v1/channels/'+path});
  try {
    expect(()=>profileContext(f.name)).toThrow();
    const index = (await get('sources')).json();
    expect(index.sources).toMatchObject([{roleId:f.name,mission:expect.stringContaining('Durable'),address}]);
    expect(index.incomplete).toBe(false);
    const {revision} = index.sources[0];
    const operation = channelToolIdentity(f.name,revision,'remove_contact');
    expect(operation).toMatchObject({address,generation:1});
    expect(()=>channelToolIdentity(f.name,revision,'send_message')).toThrow();
    const page = f.name+'/contacts?revision='+revision;
    const history = f.name+'/history?revision='+revision+'&peer='+encodeURIComponent(peer);
    expect((await get(page)).json().items).toMatchObject([{peer}]);
    expect((await get(history)).statusCode).toBe(200);
    writeMember({...member, generation:'restarted'});
    expect(operation.assertCurrent).toThrow();
    expect((await get(page)).statusCode).toBeGreaterThanOrEqual(400);
    writeMember({...member, launchId:'replaced'});
    expect((await get('sources')).json().sources).toEqual([]);
    writeMember(member);
    control.agentHistory.mockImplementationOnce(async()=>{
      beginTaskDeletionIntent(f.task.task_id,{kind:'local_control',surface:'cli'});
      return {identity,items:[],next_cursor:null};
    });
    expect((await get(history)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await get('sources')).json()).toMatchObject({sources:[],incomplete:false});
  } finally { await app.close(); }
});
