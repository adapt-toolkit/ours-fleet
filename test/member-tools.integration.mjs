// Run with an isolated prefix containing the packed Fleet and its dependencies.
// This uses the installed bridge and server. No user identity, real room or model.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const prefix = realpathSync(process.argv[2]);
const dist = realpathSync(join(prefix, 'node_modules/@ours.network/fleet/dist'));
assert.ok(dist.startsWith(prefix + '/node_modules/'));
const root = mkdtempSync('/tmp/seat-');
const cleanup = [];
try {
  for (const key of Object.keys(process.env))
    if (/^(OURS|FLEET|CODEX|CLAUDE|XDG)_/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: root,
    TMPDIR: root,
    OURS_FLEET_HOME: root,
    OURS_FLEET_ASSISTANT_CHAT: '1',
    OURS_FLEET_SUPERVISOR: 'none',
  });
  const load = (name) => import(join(dist, name + '.js'));
  const require = createRequire(join(dist, 'cli.js'));
  const { Client } = await import(require.resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { StdioClientTransport } = await import(
    require.resolve('@modelcontextprotocol/sdk/client/stdio.js')
  );
  const { agentDir, stateRoot } = await load('paths');
  assert.ok(stateRoot() === root || stateRoot().startsWith(root + '/'));
  const { activateChat, verifiedChatBinding } = await load('assistant-chat/binding');
  const { openChat } = await load('assistant-chat/store');
  const { startMcpEndpoint } = await load('agent-ours/mcp-endpoint');
  const { socketPath } = await load('socket-path');
  const { ownerTicket } = await load('web/owner-runner');
  const { startWebControlServer } = await load('web/control');
  const { FleetConfigService } = await load('web/fleet-config-service');
  const { RoomLayoutDefinitions } = await load('application/room-layout-definitions');
  const { RoomLayoutService, layoutRunPath } = await load('rooms-tasks/layout-service');
  const { RoomLayout } = await load('rooms-tasks/layout');
  const { layoutOwnedMemberName } = await load('rooms-tasks/layout-member-retirement');
  const { TaskLayouts } = await load('application/task-layouts');
  const { TaskRoomApplicationService } = await load('application/task-room-service');
  const { buildWebServer } = await load('web/server');
  const { AuditSink } = await load('web/audit');
  const { WebAuth } = await load('web/auth');
  const { TrustedDeviceStore } = await load('web/device-store');
  const owner = { role: 'Owner', cid: 'owner@' + 'a'.repeat(64), invite: 'fixture-owner-invite' };
  const config = join(root, 'fleet.yaml');
  const write = (file, body) => writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
  write(config, {
    api_version: 'ours.network/fleet/v2',
    rooms: { owner: { expected_cid: owner.cid, public_invite: owner.invite } },
  });
  for (const name of ['roles', 'agents', 'brains', 'agent_templates'])
    mkdirSync(join(root, 'fleet', name), { recursive: true, mode: 0o700 });
  write(join(root, 'fleet/brains/Standard.yaml'), {
    harness: 'codex',
    session: 'acp',
    model: 'gpt-6-luna',
    effort: 'low',
  });
  for (const [name, role] of [
    ['Build', 'Builder'],
    ['Coordinate', 'Lead'],
    ['Check', 'Reviewer'],
  ]) {
    write(join(root, 'fleet/roles', role + '.yaml'), { mission: 'Fixture role ' + role });
    write(join(root, 'fleet/agent_templates', name + '.yaml'), {
      role: { ref: role },
      brain: { ref: 'Standard' },
      permissions: { approval: 'allow', filesystem: 'unrestricted', unattended: 'wait' },
    });
  }

  const seats = [],
    starts = [],
    assigned = [],
    rooms = new Map();
  let run;
  const supervisor = {
    id: stateRoot(),
    async verify(i) {
      assert.ok(starts.some((s) => s.instance.cid === i.cid));
    },
    async spawn(slot, template, definition, labels, recheck, refuse, review) {
      assert.ok(recheck && review);
      recheck();
      const instance = {
        supervisor: stateRoot(),
        launch: 'launch-' + slot,
        cid: 'cid-' + slot,
        session: 'session-' + slot,
        agent: layoutOwnedMemberName(run, slot),
        temporary: true,
      };
      assert.equal(instance.agent, review.roleId);
      starts.push({ slot, template, instance, preview: review.preview });
      return instance;
    },
    async join(instance, invite, cid, membership) {
      assert.equal(rooms.get(membership.roomId).identity_cid, cid);
      seats.push({ identity_cid: instance.cid, role: membership.role, seat_state: 'active' });
    },
    async assign(instance) {
      assigned.push(instance.launch);
    },
    async retire() {
      assert.fail('an existing seat was retired');
    },
  };
  const cowork = {
    async createRoom() {
      assert.equal(rooms.size, 0);
      const room = {
        room_id: 'room-1',
        identity_cid: 'room-cid-1',
        identity_name: 'room-1',
        state: 'active',
        seats,
      };
      rooms.set(room.room_id, room);
      return room;
    },
    async acceptInvite(id, invite, opts) {
      seats.push({ identity_cid: opts.expected_cid, role: opts.role, seat_state: 'active' });
    },
    async setRoleCommands() {},
    async issueInvite() {
      return { invite: 'fixture-invite' };
    },
    async getSeats(id) {
      return rooms.get(id).seats;
    },
    async getRoom(id) {
      return rooms.get(id);
    },
  };
  class LocalLayouts extends RoomLayoutService {
    open(id, clean = false) {
      run = id;
      return new RoomLayout(layoutRunPath(id), cowork, supervisor, clean ? undefined : owner);
    }
  }
  const workers = [];
  const layouts = new TaskLayouts(config, {
    service: new LocalLayouts(config),
    launch: async (args) => {
      assert.equal(args[3], 'start');
      workers.push(() =>
        taskRooms.runTaskLayoutOperation({
          actor: { kind: 'internal_worker', surface: 'cli' },
          taskId: args[2],
          operation: 'start',
          operationId: args[args.indexOf('--operation-id') + 1],
        }),
      );
    },
  });
  const taskRooms = new TaskRoomApplicationService(config, {
    taskLayouts: layouts,
    binPath: () => join(dist, 'cli.js'),
  });
  const services = {
    taskRooms,
    configuration: new FleetConfigService({ configPath: config }),
    roomLayouts: new RoomLayoutDefinitions(config),
    audit: new AuditSink(join(root, 'audit')),
  };
  const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
  const auth = new WebAuth(
    boundary.origin,
    boundary.host,
    Date.now,
    new TrustedDeviceStore(join(root, 'web')),
  );
  const server = await buildWebServer(services, boundary, { auth });
  cleanup.push(() => server.close());
  const exchange = await server.app.inject({
    method: 'POST',
    url: '/api/v1/auth/exchange',
    headers: { ...boundary, authorization: 'Bootstrap ' + server.auth.bootstrapSecret },
  });
  assert.equal(exchange.statusCode, 200);
  const cookie = []
    .concat(exchange.headers['set-cookie'])
    .map((v) => v.split(';')[0])
    .join('; ');
  const headers = { ...boundary, cookie, 'x-csrf-token': exchange.json().csrfToken };
  async function app(method, path, payload) {
    const res = await server.app.inject({ method, url: '/api/v1/tasks' + path, headers, payload });
    assert.ok(res.statusCode < 300, res.body);
    while (workers.length) await workers.shift()();
    return res.json();
  }
  const task = (await app('POST', '', { title: 'Shared room' })).task;
  const target = task.key ?? task.task_id;
  async function settled(id) {
    for (let i = 0; i < 100; i++) {
      const row = await app('GET', '/' + target + '/member-additions/' + id);
      if (row.state === 'running') {
        await delay(35);
        continue;
      }
      assert.equal(row.state, 'succeeded', JSON.stringify(row));
      return row;
    }
    assert.fail('member still pending');
  }
  const selection = {
    configurationRevision: services.configuration.read().revision,
    slot: 'first',
    role: 'Builder',
    agentTemplate: 'Build',
  };
  const path = '/' + target + '/members';
  const first = await app('POST', path + '/preview', selection);
  await app('POST', path, {
    ...selection,
    previewHash: first.previewHash,
    requestId: 'initial-member',
  });
  await settled('initial-member');
  assert.equal(starts.length, 1);
  assert.equal(seats.length, 2);
  const original = structuredClone(seats);
  let active = [];
  let binding;
  async function connect(role) {
    const dir = agentDir(role),
      cid = role + '@' + 'a'.repeat(64);
    const bridge = join(dir, '.ours-bridge');
    mkdirSync(bridge, { recursive: true, mode: 0o700 });
    const desc = join(bridge, 'descriptor.json');
    const params = {
      capability: 'isolated-' + role,
      generation: 2,
      socket: socketPath(join(bridge, 'g2.sock')),
    };
    write(desc, { ...params, cid, role });
    const runtime = { ...params, role, dir, cid, task: false, promptIds: () => active };
    const assistant = role === 'Assistant';
    if (assistant) {
      activateChat(runtime);
      binding = verifiedChatBinding(runtime);
      assert.ok(binding);
    }
    const endpoint = await startMcpEndpoint({
      ...params,
      runtime: { admit: async () => () => {} },
      client: {},
      identities: { list: async () => [role] },
      remoteDaemonFiles: true,
      personal: () => (assistant ? verifiedChatBinding(runtime) : undefined),
      teamInputs: assistant ? () => assert.fail('wrong launch path') : undefined,
      teamStart: async () => assert.fail('new team attempted'),
    });
    cleanup.push(() => endpoint.close());
    const client = new Client({ name: 'room-members', version: '1' });
    cleanup.push(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(dist, 'agent-ours/bridge.js')],
        cwd: root,
        env: { HOME: root, FLEET_OURS_BRIDGE_DESCRIPTOR: desc },
        stderr: 'pipe',
      }),
    );
    const { tools } = await client.listTools();
    assert.equal(
      tools.some((t) => t.name === 'fleet_owner'),
      assistant,
    );
    assert.equal(
      tools.some((t) => t.name === 'fleet_assistant_task'),
      assistant,
    );
    return client;
  }
  await connect('Builder');
  const assistant = await connect('Assistant');
  let drop = false,
    lost,
    redeemed = 0;
  const control = await startWebControlServer({
    onRevokeAll() {},
    async onOwnerTicket(ticket, proof, read) {
      const response = await ownerTicket(services, ticket, proof, read, auth);
      redeemed++;
      if (drop) {
        lost = response;
        drop = false;
        throw Error('response lost after command');
      }
      return response;
    },
  });
  cleanup.push(() => control.close());
  const chat = openChat(stateRoot());
  cleanup.push(() => chat.close());
  let index = 0;
  function message(side, text) {
    const key = 'turn-' + ++index;
    const { message_id } = chat.commit(binding.scope, { side, key, text, files: [] });
    if (side === 'owner') {
      chat.db
        .prepare('UPDATE entries SET promptId=?,delivery=? WHERE id=?')
        .run(key, 'working', message_id);
      active = [key];
    }
    return message_id;
  }
  const parse = (r) => {
    assert.ok(!r.isError, JSON.stringify(r.content));
    return JSON.parse(r.content[0].text);
  };
  const sources = async () =>
    parse(
      await assistant.callTool({
        name: 'fleet_assistant_task',
        arguments: { request: { action: 'sources' } },
      }),
    );
  const send = (request) => assistant.callTool({ name: 'fleet_owner', arguments: { request } });
  let source = message('owner', 'Add Coordinate to ' + target + ' with Brain Standard');
  assert.ok((await sources()).includes(source));
  const invoke = async (action, params = {}, to = target, extra = {}) =>
    parse(await send({ source, action, params, target: to, ...extra }));
  const help = await invoke('help', {}, 'missions');
  assert.match(help.actions['member.add'], /previewHash/);
  const configRead = await invoke('config.get', {}, 'fleet');
  assert.equal(configRead.templateRoles.Coordinate, 'Lead');
  const add = {
    agentTemplate: 'Coordinate',
    role: configRead.templateRoles.Coordinate,
    slot: 'second',
    brain: 'Standard',
    configurationRevision: configRead.revision,
  };
  const preview = await invoke('member.preview', add);
  const http = await app('POST', path + '/preview', add);
  for (const field of ['previewHash', 'model', 'harness', 'effort', 'fallbacks'])
    assert.deepEqual(preview[field], http[field]);
  assert.equal(preview.model, 'gpt-6-luna');
  assert.equal(preview.effort, 'low');
  const params = { ...add, previewHash: preview.previewHash };
  const request = { source, action: 'member.add', target, params };
  drop = true;
  const failed = await send(request);
  assert.equal(failed.isError, true);
  assert.ok(lost.requestId, JSON.stringify(lost));
  const receipt = await settled(lost.requestId);
  const status = await invoke('member.get', { requestId: receipt.requestId });
  assert.equal(status.state, 'succeeded');
  assert.equal(status.roleId, receipt.roleId);
  assert.equal(status.roleId, starts[1].instance.agent);
  assert.equal(starts[1].preview.previewHash, preview.previewHash);
  const replay = parse(await send(request));
  assert.equal(replay.requestId, status.requestId);
  assert.equal(replay.roleId, status.roleId);
  const conflict = await invoke('member.add', { ...params, slot: 'renamed' });
  assert.equal(conflict.reason, 'member_already_requested');
  assert.equal(conflict.previousReceipt, lost.receipt);
  assert.equal(starts.length, 2);
  assert.deepEqual(seats.slice(0, 2), original);
  assert.equal(seats.length, 3);
  assert.equal(seats[2].identity_cid, starts[1].instance.cid);
  const visible = (await app('GET', '/' + target + '/layout')).layout;
  assert.equal(visible.rooms[0].room_id, 'room-1');
  assert.deepEqual(visible.participants.map((p) => p.key).sort(), ['first', 'second']);
  console.log(
    'Existing room, HTTP preview and receipt, MCP add, lost reply, replay and renamed retry verified',
  );
  source = message('owner', 'Add another reviewer to ' + target);
  const check = { ...add, agentTemplate: 'Check', slot: 'third', role: 'Reviewer' };
  delete check.brain;
  const shown = await invoke('member.preview', check);
  const denied = await invoke('member.add', { ...check, previewHash: shown.previewHash });
  assert.equal(denied.reason, 'confirm_choice');
  assert.equal(starts.length, 2);
  message('assistant', 'Add Check to ' + target + ' using the template default gpt-6-luna low?');
  source = message('owner', 'Да');
  const approved = await invoke('member.preview', check);
  assert.equal(approved.changed, false);
  const confirmed = await invoke(
    'member.add',
    { ...check, previewHash: approved.previewHash },
    target,
    { confirmedProposal: 'member.add' },
  );
  assert.ok(confirmed.requestId, JSON.stringify(confirmed));
  await settled(confirmed.requestId);
  assert.equal(starts.length, 3);
  assert.equal(assigned.length, 3);
  assert.equal(rooms.size, 1);
  assert.deepEqual(seats.slice(0, 2), original);
  const backlog = (await app('POST', '', { title: 'No room', backlog: true })).task;
  source = message('owner', 'Add Check to ' + backlog.key);
  const unavailable = await invoke('member.preview', check, backlog.key);
  assert.equal(unavailable.reason, 'room_unavailable');
  assert.equal(starts.length, 3);
  console.log(
    'One supplied proposal and yes, no room refusal, three total seats launched including original, tickets redeemed',
    redeemed,
  );
} finally {
  for (const close of cleanup.reverse()) await close();
  rmSync(root, { recursive: true, force: true });
}
