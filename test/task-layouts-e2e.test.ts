/** End-to-end over HTTP with the real web server, task service, Room Layout engine
 * and on-disk state. Only Cowork and the agent supervisor are in-memory fakes, so
 * no live rooms, agents, daemons or gateways are touched. Detached workers run
 * in-process through the same `task _layout` entry used by the CLI worker. */
import { agentId } from './fixtures/agent-id.mjs';
import { it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, writeFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeV2Fixture } from './v2-fixture.js';
import { WebAuth } from '../src/web/auth.js';
import { AuditSink } from '../src/web/audit.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';
import { buildWebServer } from '../src/web/server.js';
import { RoomLayoutDefinitions } from '../src/application/room-layout-definitions.js';
import { TaskLayouts, taskBriefPath } from '../src/application/task-layouts.js';
import { TaskRoomApplicationService } from '../src/application/task-room-service.js';
import { RoomLayoutService, layoutRunPath } from '../src/rooms-tasks/layout-service.js';
import { RoomLayout, type LayoutInstance, type LayoutSupervisor } from '../src/rooms-tasks/layout.js';
import type { CoworkAdapter } from '../src/rooms-tasks/cowork-adapter.js';
import { stateRoot } from '../src/paths.js';
import { layoutOwnedMemberName } from '../src/rooms-tasks/layout-member-retirement.js';
import { activateTask, startTask } from '../src/rooms-tasks/task-state.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
let root: string, previousHome: string | undefined, previousUmask: number;
beforeEach(() => {
  previousUmask = process.umask(0o022); previousHome = process.env.OURS_FLEET_HOME;
  root = mkdtempSync(join(tmpdir(), 'task-layouts-e2e-')); process.env.OURS_FLEET_HOME = root;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previousHome;
  rmSync(root, { recursive: true, force: true }); process.umask(previousUmask);
});

function fakes() {
  const rooms = new Map<string, { seats: any[]; closed?: boolean; briefing: string; name: string }>();
  const running = new Map<string, LayoutInstance>();
  const events: string[] = [];
  let n = 0, runId = '';
  const supervisor: LayoutSupervisor = { id: stateRoot(),
    verify: async i => { if (JSON.stringify(running.get(i.launch)) !== JSON.stringify(i)) throw Error('stale instance'); },
    spawn: async (key, template) => { const i = { supervisor: stateRoot(), launch: `launch-${key}`, cid: `cid-${key}`, session: `s-${key}`, agent: layoutOwnedMemberName(runId, key), temporary: true };
      running.set(i.launch, i); events.push(`spawn ${key}:${template}`); return i; },
    join: async (i, invite) => { const [id, role] = invite.split('|'); rooms.get(id)!.seats.push({ identity_cid: i.cid, role, seat_state: 'active' }); events.push(`join ${i.cid}->${id}`); },
    assign: async (i, a) => { events.push(`assign ${a.id}`); expect(a.contract).toContain('Current task brief:'); },
    retire: async i => { running.delete(i.launch); events.push(`retire ${i.agent}`); },
  };
  const cowork = {
    createRoom: async (input: any) => { const id = `native-${++n}`; rooms.set(id, { seats: [], briefing: input.briefing, name: input.room_name }); events.push(`create ${input.room_name.split('-')[0]}`); return { room_id: id, identity_cid: `cid-room-${n}`, identity_name: id }; },
    issueInvite: async (id: string, o: any) => ({ invite: `${id}|${o.role}` }),
    getSeats: async (id: string) => rooms.get(id)!.seats,
    getRoom: async (id: string) => { const r = rooms.get(id); return r && { identity_cid: `cid-room-${id.split('-')[1]}`, state: r.closed ? 'closed' : 'active', seats: r.seats }; },
    closeRoom: async (id: string) => { rooms.get(id)!.closed = true; events.push(`close ${id}`); },
    deleteRoom: async (id: string) => { rooms.delete(id); events.push(`delete ${id}`); },
  } as unknown as CoworkAdapter;
  return { rooms, running, events, supervisor, cowork, setRunId: (id: string) => { runId = id; } };
}

it('launches a reviewed CLI template as one mission with its sealed slots and anonymous room rules', async () => {
  const config = join(root, 'fleet.yaml');
  writeV2Fixture(config, {
    roles: {}, rooms: { owner: { role: 'Owner', expected_cid: agentId('owner') + '@' + 'a'.repeat(64) }, defaults: { attach_owner: false } },
    room_templates: { pair: {
      version: 1, description: 'Pair', contract: 'Review each other.', room: { anonymous: true },
      members: [{ slot: 'dev', role: 'Developer', agent_template: 'Agent', count: 2 }],
    } },
  });
  mkdirSync(join(root, 'fleet', 'roles'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'fleet', 'roles', 'Reviewer.yaml'), 'mission: Review the mission\n', { mode: 0o600 });
  const f = fakes();
  const spawn = vi.spyOn(f.supervisor, 'spawn');
  const create = vi.spyOn(f.cowork, 'createRoom');
  class Service extends RoomLayoutService {
    override open(id: string) {
      f.setRunId(id);
      return new RoomLayout(layoutRunPath(id), f.cowork, f.supervisor, undefined, undefined, teamGuard(id, config));
    }
  }
  const layouts = new TaskLayouts(config, { service: new Service(config) });
  const app = new TaskRoomApplicationService(config, {
    taskLayouts: layouts, cowork: () => { throw Error('legacy provisioning'); },
  });
  const actor = { kind: 'local_control', surface: 'cli' } as const;
  const input = {
    actor, title: 'Ship', origin: { type: 'cli' as const }, template: 'pair', memberReview: {},
    idempotencyKey: 'ship-once', members: { dev: { model: 'test-model', cwd: root } },
  };
  const task = await app.createTask(input);
  expect(task).toMatchObject({ state: 'active', layout: { run_id: 'task-' + task.task_id } });
  const run = layouts.view(task)!;
  expect(run.rooms).toHaveLength(1);
  expect(run.rooms[0]).toMatchObject({ key: 'mission', state: 'active' });
  expect(run.rooms[0].ready).toHaveLength(2);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    anonymous: true, activation_requirements: [{ role: 'Developer', count: 2 }],
  }));
  const briefing = create.mock.calls[0][0].briefing!;
  expect(briefing).toContain('Review each other.');
  expect(briefing).toContain('anonymous room');
  expect(briefing).not.toContain('owner@');
  for (const call of spawn.mock.calls) {
    expect(call[2]).toMatchObject({ cwd: root, brain: { inline: { model: 'test-model' } } });
    expect(call[6]?.preview.model).toBe('test-model');
    expect(call[6]?.guard).toThrow();
  }
  expect(app.taskProvisioningOutcome(task.task_id)).toMatchObject({
    kind: 'ready', launch: { anonymous: true, owner_attached: false },
    members: { expected: 2, launched: 2, active: 2 },
  });
  expect((await app.createTask(input)).task_id).toBe(task.task_id);
  expect((await app.startTask({ actor, taskId: task.task_id, template: 'pair', memberReview: {} })).state).toBe('active');
  expect(create).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledTimes(2);
  const choice = { slot: 'Reviewer', role: 'Reviewer', agentTemplate: 'Agent' };
  const request = { ...choice, requestId: 'extra-reviewer', previewHash: (await app.previewMember(task.task_id, choice)).previewHash };
  await app.addMember(task.task_id, request, undefined, () => {});
  await expect.poll(async () => (await app.memberAddition(task.task_id, request.requestId)).state).toBe('succeeded');
  expect((await app.addMember(task.task_id, request, undefined, () => {})).state).toBe('succeeded');
  expect(layouts.view(task)!.rooms[0].ready).toHaveLength(3);
  expect(spawn).toHaveBeenCalledTimes(3);
});

it('observes a layout mission from its native seats without a legacy room or any new work', async () => {
  const config = join(root, 'fleet.yaml');
  writeV2Fixture(config, { roles: {}, rooms: {
    owner: { expected_cid: agentId('owner') + '@' + '0'.repeat(64) }, defaults: { attach_owner: false },
  } });
  mkdirSync(join(root, 'fleet', 'room_layouts'), { mode: 0o700 });
  await new RoomLayoutDefinitions(config).save('project', 'absent', {
    version: 1, participants: { dev: { agent_template: 'Agent' } },
    rooms: { design: { goal: 'Agree the design', members: ['dev'] } },
  });
  const f = fakes();
  class Service extends RoomLayoutService {
    override open(id: string) {
      f.setRunId(id);
      return new RoomLayout(layoutRunPath(id), f.cowork, f.supervisor);
    }
  }
  const taskLayouts = new TaskLayouts(config, { service: new Service(config) });
  const app = new TaskRoomApplicationService(config, { taskLayouts });
  const task = await app.createTask({
    actor: { kind: 'local_control', surface: 'web' }, title: 'Ship', origin: { type: 'web' }, layout: 'project',
  });
  expect(task.state).toBe('active');
  expect(task.room_id).toBeUndefined();
  const events = [...f.events];
  expect(await app.observeTaskReadiness(task.task_id)).toEqual({ state: 'ready' });
  vi.spyOn(f.cowork, 'getRoom').mockRejectedValueOnce(Error('connection interrupted'));
  expect(await app.observeTaskReadiness(task.task_id)).toMatchObject({ state: 'unknown' });
  f.rooms.get('native-1')!.seats.length = 0;
  expect(await app.observeTaskReadiness(task.task_id)).toMatchObject({ state: 'degraded', reason: 'layout_membership_changed' });
  expect(f.events).toEqual(events);
  expect(getTask(task.task_id).state).toBe('active');
});

it('recovers an ordinary mission after spawn before the room is recorded without launching twice', async () => {
  const config = join(root, 'fleet.yaml');
  writeV2Fixture(config, { roles: {}, rooms: {
    owner: { expected_cid: agentId('owner') + '@' + '0'.repeat(64) }, defaults: { attach_owner: false },
  } });
  mkdirSync(join(root, 'fleet', 'room_layouts'), { mode: 0o700 });
  await new RoomLayoutDefinitions(config).save('project', 'absent', {
    version: 1, participants: { dev: { agent_template: 'Agent' } },
    rooms: { design: { goal: 'Agree the design', members: ['dev'] } },
  });
  const f = fakes();
  const spawn = f.supervisor.spawn.bind(f.supervisor);
  const started = vi.spyOn(f.supervisor, 'spawn').mockImplementationOnce(async (...args) => {
    await spawn(...args);
    throw Error('lost spawn reply');
  });
  f.supervisor.recoverSpawn = async key => f.running.get('launch-' + key);
  class Service extends RoomLayoutService {
    override open(id: string) {
      f.setRunId(id);
      return new RoomLayout(layoutRunPath(id), f.cowork, f.supervisor, undefined, undefined, teamGuard(id, config));
    }
  }
  const reopen = () => new TaskLayouts(config, { service: new Service(config) });
  const layouts = reopen();
  const app = new TaskRoomApplicationService(config, { taskLayouts: layouts });
  const created = await app.createTask({
    actor: { kind: 'local_control', surface: 'web' }, title: 'Ship', origin: { type: 'web' },
    layout: 'project', backlog: true,
  });
  startTask(created.task_id);
  const task = getTask(created.task_id);
  await layouts.ensureRun(task);
  await expect(layouts.initializeRooms(task)).rejects.toThrow('lost spawn reply');
  expect(f.running.size).toBe(1);
  expect(f.rooms.size).toBe(0);
  await reopen().initializeRooms(task);
  expect(started).toHaveBeenCalledTimes(1);
  expect(f.rooms.size).toBe(1);
  expect(f.events.filter(event => event.startsWith('assign '))).toHaveLength(1);
});

it('authors a layout and preserves manual room recovery for a retained pre-autostart task, including cleanup', async () => {
  const config = join(root, 'fleet.yaml');
  writeV2Fixture(config, { roles: {}, rooms: { owner: { expected_cid: agentId('owner') + '@' + '0'.repeat(64) }, defaults: { attach_owner: false } } });
  mkdirSync(join(root, 'fleet', 'room_layouts'), { mode: 0o700 });
  const f = fakes();
  // The real #199 service, with the engine bound to the in-memory Cowork and supervisor.
  class FakeBoundLayouts extends RoomLayoutService {
    override open(id: string): RoomLayout { f.setRunId(id); return new RoomLayout(layoutRunPath(id), f.cowork, f.supervisor); }
  }
  const workers: Promise<unknown>[] = [];
  let app!: TaskRoomApplicationService;
  const layouts = new TaskLayouts(config, { service: new FakeBoundLayouts(config), launch: async args => {
    const [, , taskId, operation, maybeRoom] = args; const operationId = args[args.indexOf('--operation-id') + 1];
    const room = maybeRoom === '--operation-id' ? undefined : maybeRoom;
    workers.push(new Promise(resolve => setTimeout(resolve, 5)).then(() => app.runTaskLayoutOperation({
      actor: { kind: 'internal_worker', surface: 'cli' }, taskId, operation: operation as any, room, operationId })).catch(e => e));
  } });
  const deletions: Promise<unknown>[] = [];
  app = new TaskRoomApplicationService(config, { taskLayouts: layouts, workers: { settleTaskDeletion: async taskId => {
    deletions.push(app.settleTaskDeletion({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId }).catch(e => e));
  } } });
  const dir = mkdtempSync(join(tmpdir(), 'task-layouts-e2e-web-'));
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(dir));
  const server = await buildWebServer({ taskRooms: app, roomLayouts: new RoomLayoutDefinitions(config), audit: new AuditSink(join(dir, 'audit')) } as any, boundary, { auth });
  try {
    const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange',
      headers: { host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
    const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
    const headers = { host: boundary.host, cookie, origin: boundary.origin, 'x-csrf-token': exchange.json().csrfToken as string };
    const call = async (method: string, url: string, payload?: unknown) => {
      const response = await server.app.inject({ method: method as any, url, headers, ...(payload === undefined ? {} : { payload: payload as any }) });
      return { status: response.statusCode, body: response.json() };
    };
    const settle = async () => { while (workers.length) await workers.shift(); };
    const layoutOf = async (id: string) => (await call('GET', `/api/v1/tasks/${id}/layout`)).body.layout;

    // Author the layout through the editor API.
    const definition = { version: 1, participants: { dev: { agent_template: 'Agent' }, qa: { agent_template: 'Agent' } },
      rooms: { design: { goal: 'Agree the design', members: ['dev', 'qa'] }, delivery: { goal: 'Ship it', members: ['dev'] } } };
    expect((await call('PUT', '/api/v1/room-layouts/delivery', { revision: 'absent', definition })).status).toBe(200);
    expect((await call('GET', '/api/v1/room-layouts')).body.layouts[0]).toMatchObject({ name: 'delivery', issues: [] });

    // Seed the retained state used by the previous version: active task, declared rooms.
    // New automatic startup is covered separately through HTTP and the real engine.
    const created = await call('POST', '/api/v1/tasks', { title: 'Ship', brief: 'Original brief', layout: 'delivery', backlog: true });
    expect(created.status).toBe(201);
    const task = created.body.task; const id = task.task_id as string;
    expect(task).toMatchObject({ state: 'backlog', layout: { name: 'delivery', run_id: `task-${id}` } });
    expect(task).not.toHaveProperty('assistant_layout');
    const original = app.getTask(id);
    const projection = vi.spyOn(app, 'getTask').mockReturnValueOnce({
      ...original,
      task: { ...original.task, assistant_intent: true, assistant_telegram_route: 'private-route',
        assistant_team: { seal: 'private-seal' } as any },
    });
    try {
      const shown = (await call('GET', `/api/v1/tasks/${id}`)).body.task;
      expect(shown.assistant_layout).toBe(true);
      for (const key of ['assistant_team', 'assistant_telegram_route', 'assistant_intent'])
        expect(shown).not.toHaveProperty(key);
    } finally { projection.mockRestore(); }
    startTask(id); await layouts.ensureRun(app.getTask(id).task); activateTask(id);
    expect(task.room_id).toBeUndefined(); expect(created.body.provisioning).toBeUndefined();
    expect((await layoutOf(id)).rooms.map((r: any) => [r.key, r.state])).toEqual([['design', 'declared'], ['delivery', 'declared']]);

    // Editing the source afterwards never changes this task's run.
    await call('PUT', '/api/v1/room-layouts/delivery', { revision: (await call('GET', '/api/v1/room-layouts')).body.layouts[0].revision,
      definition: { ...definition, rooms: { solo: { goal: 'Changed', members: ['dev'] } } } });

    // Open the design room: agents spawn, join and receive task-scoped assignments; the room becomes a task chat.
    expect((await call('POST', `/api/v1/tasks/${id}/layout/rooms/design/open`)).status).toBe(202);
    await settle();
    let view = await layoutOf(id);
    expect(view.rooms[0]).toMatchObject({ key: 'design', state: 'active', ready: ['dev', 'qa'], identity_cid: 'cid-room-1' });
    expect(view.operation).toMatchObject({ operation: 'open', room: 'design', status: 'succeeded' });
    expect(f.events.filter(e => e.startsWith('spawn'))).toEqual(['spawn dev:Agent', 'spawn qa:Agent']);
    expect(JSON.parse(f.rooms.get('native-1')!.briefing).contract).toContain(`Task ${id}: Ship`);
    const listed = (await call('GET', '/api/v1/tasks')).body.tasks.find((t: any) => t.task_id === id);
    expect(listed.layout_rooms).toEqual([{ key: 'design', state: 'active', room_id: 'native-1', identity_cid: 'cid-room-1' }, { key: 'delivery', state: 'declared' }]);

    // A brief edit reaches the room that opens later through the private brief file.
    await call('PATCH', `/api/v1/tasks/${id}/description`, { brief: 'Edited brief', expectedBrief: 'Original brief' });
    expect(readFileSync(taskBriefPath({ task_id: id }), 'utf8')).toContain('Edited brief');

    // The delivery room reuses dev's running session (shared participant), then the design room closes on its own.
    await call('POST', `/api/v1/tasks/${id}/layout/rooms/delivery/open`); await settle();
    expect(f.events.filter(e => e.startsWith('spawn'))).toHaveLength(2);
    expect((await layoutOf(id)).rooms.map((r: any) => r.state)).toEqual(['active', 'active']);
    await call('POST', `/api/v1/tasks/${id}/layout/rooms/design/close`); await settle();
    view = await layoutOf(id);
    expect(view.rooms.map((r: any) => r.state)).toEqual(['closed', 'active']);
    expect(f.running.size).toBe(2); // closing a room keeps agents for other rooms

    // Finish: rooms archived and only the layout's own agents retired.
    expect((await call('POST', `/api/v1/tasks/${id}/review`, {})).status).toBe(200);
    expect((await call('POST', `/api/v1/tasks/${id}/finish`, {})).body.task.state).toBe('done');
    await settle();
    view = await layoutOf(id);
    expect(view).toMatchObject({ closed: true, operation: { operation: 'close', status: 'succeeded' } });
    expect(f.running.size).toBe(0);
    expect(f.rooms.get('native-2')!.closed).toBe(true);
    expect((await call('POST', `/api/v1/tasks/${id}/layout/rooms/delivery/open`)).status).toBe(409);

    // Delete: the run, provenance, brief and op record are gone with the task.
    const deleted = await call('DELETE', `/api/v1/tasks/${id}?confirm=${id}`);
    expect(await Promise.all(deletions)).not.toEqual(expect.arrayContaining([expect.any(Error)]));
    expect(f.rooms.size).toBe(0);
    expect(f.running.size).toBe(0);
    expect(f.events.filter(e => e.startsWith('delete'))).toEqual(['delete native-1', 'delete native-2']);
    expect([200, 202]).toContain(deleted.status);
    expect((await call('GET', `/api/v1/tasks/${id}`)).status).toBe(404);
    for (const path of [layoutRunPath(`task-${id}`), layoutRunPath(`task-${id}`).replace(/\.json$/, '.provenance.json'), taskBriefPath({ task_id: id })])
      expect(existsSync(path)).toBe(false);

    // Nothing leaked to HTTP clients along the way.
    expect(JSON.stringify(view)).not.toMatch(/agent_templates|fingerprint|launch-|"session"/);
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

import '../src/harness/codex.js';
import { vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { generateSetup, publishSetup } from '../src/init-wizard.js';
import { prepareTeamInputs, teamGuard, checkTeamSession, launchInputs, seatTemplate } from '../src/application/team-launch.js';
import { allocateLayoutMemberName } from '../src/rooms-tasks/layout-member-retirement.js';
import { getTask } from '../src/rooms-tasks/task-state.js';
import { agentDir } from '../src/paths.js';
import { activateChat, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { openChat } from '../src/assistant-chat/store.js';
import { AssistantIntents } from '../src/application/assistant-intents.js';
import { setTaskReviewMarkdown, getTaskReview } from '../src/rooms-tasks/task-review.js';

it('recovers the same request across an Assistant restart and two concurrent launches, up to one review', async () => {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  for(const key of ['OPENAI_API_KEY','CODEX_API_KEY','CODEX_HOME']) vi.stubEnv(key,undefined);
  try {
    const config=join(root,'fleet.yaml');
    const chosen={harness:'codex',session:'acp',model:'gpt-6.1-sol',effort:'medium'} as const;
    await publishSetup(config,generateSetup({assistantName: 'Max', subscriptions:['codex'],assignmentStrategy:'one-model',models:{development:chosen,review:chosen,coordination:chosen}}));
    const doc=parse(readFileSync(config,'utf8'));
    doc.rooms={owner:{expected_cid:agentId('owner') + '@'+'0'.repeat(64)},defaults:{attach_owner:false}};
    writeFileSync(config,stringify(doc));
    let email='proof@example.invalid';
    const inputs=()=>prepareTeamInputs(config,{kind:'pair'}, {},undefined,async()=>({email}));
    const dir=agentDir('Assistant'),cid=agentId('Assistant') + '@'+'a'.repeat(64);
    mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
    function connect(generation:number){
      const runtime={dir,cid,task:false,role:'Assistant',generation,capability:'local',promptIds:()=>['prompt']};
      writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
      activateChat(runtime);
      return verifiedChatBinding(runtime)!;
    }
    const binding=connect(1);
    const s=openChat(stateRoot());
    const {message_id:id}=s.commit(binding.scope,{side:'owner',key:'prompt',text:'Build',files:[]});
    s.db.prepare("UPDATE entries SET promptId='prompt',delivery='working' WHERE id=?").run(id);
    s.close();
    const drafts=[{title:'Build',brief:'Build and review'}];
    const original=new AssistantIntents(binding);
    const [{taskId}]=await original.create(id,drafts);
    const replay=new AssistantIntents(connect(2));
    await expect(original.create(id,drafts)).rejects.toThrow();
    expect((await replay.create(id,drafts))[0].taskId).toBe(taskId);
    replay.plan(id,taskId,1,{kind:'pair'},await inputs());
    const f=fakes(),spawn=f.supervisor.spawn;
    f.supervisor.spawn=async(key,template,...rest)=>{
      allocateLayoutMemberName('task-'+taskId,key,[{label:template,source:'template_ref'}]);
      return spawn(key,template,...rest);
    };
    const check=vi.fn(async()=>({reason:'ready',checkedAt:Date.now()}));
    class Bound extends RoomLayoutService {
      override open(runId:string) {
        f.setRunId(runId);
        return new RoomLayout(layoutRunPath(runId),f.cowork,f.supervisor,undefined,undefined,teamGuard(runId,config,{check}));
      }
    }
    const workers:string[]=[];
    const layouts=new TaskLayouts(config,{service:new Bound(config),launch:async args=>{workers.push(args.at(-1)!)}});
    const app=new TaskRoomApplicationService(config,{taskLayouts:layouts});
    const actor={kind:'internal_worker',surface:'cli'} as const;
    const run=()=>app.ensureTaskWork({taskId,actor,deferLayoutStart:true});
    const reply=()=>{
      const store=openChat(stateRoot());
      const {message_id:next}=store.commit(binding.scope,{side:'owner',key:crypto.randomUUID(),text:'Try again',files:[]});
      store.db.prepare("UPDATE entries SET promptId='prompt',delivery='working' WHERE id=?").run(next);
      store.close();
      return next;
    };
    await run();
    check.mockResolvedValueOnce({reason:'quota',checkedAt:Date.now()});
    await expect(app.runTaskLayoutOperation({taskId,actor,operation:'start',operationId:workers.shift()!})).rejects.toThrow(/quota/);
    expect(f.running.size).toBe(0);
    expect(getTask(taskId).state).toBe('provisioning');
    email='second@example.invalid';
    const resume=async()=>replay.continuePlan(reply(),taskId,1,{kind:'pair'},await inputs());
    const replace=async()=>replay.continuePlan(reply(),taskId,1,{kind:'single'},await inputs());
    const file=layoutRunPath('task-'+taskId),raw=readFileSync(file,'utf8');
    for(const delta of [{uncertain:'spawn:developer'},{participants:{developer:{owned:true,instance:{agent:'dev'}}}},{rooms:{task:{native:{id:'room'}}}}]){
      writeFileSync(file,JSON.stringify({...JSON.parse(raw),...delta}));
      await expect(replace()).rejects.toThrow('intent_team_locked');
      // The same request keeps the saved team, even with another account signed in.
      await resume();
      expect(existsSync(file)).toBe(true);
    }
    writeFileSync(file,raw);
    await resume();
    check.mockClear();
    await Promise.all([run(),run()]);
    expect(workers).toHaveLength(1);
    await app.runTaskLayoutOperation({taskId,actor,operation:'start',operationId:workers[0]});
    expect((await run()).status).toBe('already_active');
    expect(f.rooms.size).toBe(1);
    expect(f.running.size).toBe(2);
    email='third@example.invalid';
    await resume();
    await expect(replace()).rejects.toThrow('intent_team_locked');
    expect(f.events.filter(e=>e.startsWith('assign '))).toHaveLength(2);
    expect(check).toHaveBeenCalledTimes(2);
    setTaskReviewMarkdown(taskId,{markdown:'Verified',expectedMarkdown:'',author:{kind:'agent',role:'Developer',surface:'mcp'}});
    expect(getTaskReview(taskId)?.revision).toBe(1);
    expect(getTask(taskId).state).toBe('active');
  } finally { vi.unstubAllEnvs(); }
}, 45000);

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMcpEndpoint } from '../src/agent-ours/mcp-endpoint.js';
import { withAgentLaunch } from '../src/application/team-authority.js';
import { FleetConfigService } from '../src/web/fleet-config-service.js';
import { readSubscriptionState } from '../src/subscriptions/store.js';
import { agentActor } from '../src/application/agent-actor.js';
import { listTasks } from '../src/rooms-tasks/task-state.js';

it.each([false, true])('launches one room and one member via authenticated MCP without a chat (temporary=%s)', async temporary => {
  const role = temporary ? 'Analyst' : 'Planner';
  const dir = agentDir(role, temporary);
  const config = join(root, 'fleet.yaml');
  const f = fakes(), spawn = f.supervisor.spawn;
  const runtime = {
    role, dir, task: temporary, generation: 1, capability: 'local',
    cid: agentId(role) + '@' + 'a'.repeat(64),
  };
  const descriptor = join(dir, '.ours-bridge', 'descriptor.json');
  const params = { socket: join(root, 'm.sock'), capability: runtime.capability, generation: runtime.generation };
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  writeFileSync(descriptor, JSON.stringify({ ...runtime, ...params }));
  const probe = { check: async () => ({ reason: 'ready', checkedAt: Date.now() }) };
  class Bound extends RoomLayoutService {
    override open(id: string) {
      f.setRunId(id);
      return new RoomLayout(layoutRunPath(id), f.cowork, f.supervisor, undefined, undefined, teamGuard(id, config, probe));
    }
  }
  const workers: string[] = [];
  const layouts = new TaskLayouts(config, { service: new Bound(config), launch: async args => { workers.push(args.at(-1)!); } });
  const app = new TaskRoomApplicationService(config, { taskLayouts: layouts });
  const endpoint = await startMcpEndpoint({
    ...params, runtime: { admit: async () => () => {} } as never,
    client: {} as never, identities: { list: async () => [role] } as never,
    remoteDaemonFiles: true, managedRuntime: () => runtime,
    teamInputs: (_id, team, brains) => prepareTeamInputs(config, team, brains, undefined, async () => ({ email: 'proof@example.invalid' })),
    teamStart: async (taskId, check) => {
      check();
      return (await app.ensureTaskWork({ actor: agentActor(runtime), taskId, deferLayoutStart: true })).status;
    },
  });
  const client = new Client({ name: 'mission', version: '1' });
  try {
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME']) vi.stubEnv(key, undefined);
    const chosen = { harness: 'codex', session: 'acp', model: 'gpt-6.1-sol', effort: 'medium' } as const;
    await publishSetup(config, generateSetup({ assistantName: 'Max', subscriptions: ['codex'], assignmentStrategy: 'one-model',
      models: { development: chosen, review: chosen, coordination: chosen } }));
    const doc = parse(readFileSync(config, 'utf8'));
    doc.rooms = { owner: { expected_cid: agentId('owner') + '@' + '0'.repeat(64) }, defaults: { attach_owner: false } };
    writeFileSync(config, stringify(doc));
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(process.cwd(), 'dist/agent-ours/bridge.js')],
      cwd: root, env: { HOME: root, FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor }, stderr: 'pipe',
    }));
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain('fleet_assistant_task');
    expect(names).toContain('fleet_owner');
    const invoke = async (request: unknown) => {
      const result = await client.callTool({ name: 'fleet_assistant_task', arguments: { request } });
      const text = (result.content as Array<{text:string}>)[0].text;
      if (result.isError) throw Error(text);
      return JSON.parse(text);
    };
    const create = { action: 'create', requestId: 'draft', drafts: [{ title: 'Research', brief: 'Compare the options' }] };
    const [row] = await invoke(create);
    const { taskId } = row;
    expect(await invoke(create)).toEqual([row]);
    expect(listTasks()).toHaveLength(1);
    expect(getTask(taskId).origin).toEqual({ type: 'mcp', agent: role, identity_cid: runtime.cid });
    f.supervisor.spawn = async (key, template, ...rest) => {
      allocateLayoutMemberName('task-' + taskId, key, [{ label: template, source: 'template_ref' }]);
      return spawn(key, template, ...rest);
    };
    const purpose = temporary ? 'research' : 'coordination';
    const team = { kind: 'custom', seats: [{ key: 'lead', purpose, work: 'Compare alternatives', after: [] }] };
    const start = { action: 'start', requestId: 'run', ...row, team };
    const result = await invoke(start);
    expect(result).toMatchObject({ taskId, seats: ['lead'], status: 'in_progress' });
    expect(await invoke(start)).toEqual(result);
    expect(workers).toHaveLength(1);
    await app.runTaskLayoutOperation({ actor: { kind: 'internal_worker', surface: 'cli' }, taskId,
      operation: 'start', operationId: workers[0] });
    expect(await invoke(start)).toEqual(result);
    expect(getTask(taskId).state).toBe('active');
    expect(f.rooms.size).toBe(1);
    expect(f.running.size).toBe(1);
    expect(f.events.filter(e => e.startsWith('spawn '))).toHaveLength(1);
    if (temporary) {
      // The room exists now. Add one reviewed seat without changing the
      // launch seal or rerunning the original assignment.
      const guard = () => { agentActor(runtime); };
      const selection = {
        agentTemplate: 'Critic', role: 'Critic', slot: 'reviewer',
        configurationRevision: new FleetConfigService({ configPath: config }).read().revision,
      };
      const preview = await app.previewMember(taskId, selection, guard);
      const request = { ...selection, requestId: 'add-reviewer', previewHash: preview.previewHash };
      const add = () => withAgentLaunch(runtime, () => app.addMember(taskId, request, undefined, guard));
      const original = getTask(taskId).assistant_team!;
      await add();
      await expect.poll(async () => (await app.memberAddition(taskId, request.requestId)).state,
        { timeout: 5000 }).toBe('succeeded');
      expect((await add()).state).toBe('succeeded');
      expect(getTask(taskId).assistant_team).toEqual(original);
      expect(f.rooms.size).toBe(1);
      expect(f.running.size).toBe(2);
      expect(f.events.filter(e => e.startsWith('assign '))).toHaveLength(2);
      const runId = 'task-' + taskId;
      const snapshot = new Bound(config).open(runId).snapshot();
      expect(snapshot.rooms.task.ready).toEqual(['lead', 'reviewer']);
      expect(snapshot.definition.rooms.task.members).toEqual(['lead']);
      const pin = { profileId: readSubscriptionState().providers.codex.activeProfileId,
        provider: 'codex' as const, pinnedAt: new Date().toISOString() };
      for (const key of ['lead', 'reviewer']) {
        const name = snapshot.participants[key].instance!.agent!;
        const template = key === 'lead'
          ? seatTemplate(getTask(taskId), key, snapshot.agent_templates!.Researcher, true)
          : snapshot.agent_templates!['added-reviewer'];
        const selected = launchInputs(config).cfg.resolveAgentDefinition!(name, template);
        const owner = { taskId, creationActionId: runId + ':' + key, layout: { runId, participant: key } };
        await checkTeamSession(owner, selected, pin, config, probe);
        // A launched member restarts with whatever launch settings it has saved.
        await checkTeamSession(owner, { ...selected, model: 'other' }, pin, config, probe);
      }
      const verify = teamGuard(runId, config, probe);
      const changed = structuredClone(snapshot);
      changed.additional_members!.reviewer.hash = 'f'.repeat(64);
      await expect(verify(changed, 'assignment:task:reviewer')).rejects.toThrow();
      const foreign = structuredClone(snapshot);
      foreign.participants.reviewer.instance!.agent = 'Other';
      await expect(verify(foreign, 'assignment:task:reviewer')).rejects.toThrow();
    }
    writeFileSync(descriptor, JSON.stringify({ ...runtime, ...params, generation: 2 }));
    await expect(invoke(create)).rejects.toThrow('forbidden');
    expect(listTasks()).toHaveLength(1);
  } finally {
    await client.close();
    await endpoint.close();
    vi.unstubAllEnvs();
  }
}, 45000);
