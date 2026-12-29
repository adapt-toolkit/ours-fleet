import { agentId } from './fixtures/agent-id.mjs';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResolvedRole } from '../src/config.js';
import { binderKey } from '../src/agent-ours/state.js';
import {
  prepareManagedAgent,
  preparePermanentAssignment,
  releaseManagedAgent,
  storeTemporaryLaunch,
  storeRoomSecret,
  privateRuntimeRoot,
  readRoomReadiness,
  readDefaultPrincipalCid,
} from '../src/agent-ours/service.js';
const principalCid = 'a'.repeat(64);
const roomAddress = agentId('cowork:room') + '@' + 'b'.repeat(64);
const daemon = vi.hoisted(() => ({
  rows: new Map<string, any>(),
  owners: new Map<string, string>(),
  created: 0,
  releases: 0,
  closed: 0,
  failCreate: false,
  failRelease: false,
  redeems: 0,
  invites: [] as string[],
  member: false,
  roomAddress: '',
  localAdmissions: 0,
  profileWrites: [] as string[],
  failPersona: false,
  principals: [] as unknown[],
}));
vi.mock('@ours.network/sdk/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@ours.network/sdk/client')>(),
  attachOursClient: async (opts: any) => {
    let local: string | undefined;
    const current = () => daemon.rows.get(daemon.owners.get(opts.leaseToken) ?? local);
    return {
      listPrincipals: async () => daemon.principals,
      listIdentities: async () =>
        [...daemon.rows.values()].map(row => ({ ...row, principalCid: row.principalCid.toUpperCase() })),
      createIdentity: async (args: any) => create(args, false),
      createTemporaryIdentity: async (args: any) => create(args, true),
      chooseIdentity: async ({ id }: any) => {
        const name = [...daemon.rows].find(([, row]) => row.id === id)?.[0];
        if (!name) throw Error('NO_SUCH_IDENTITY');
        local = name;
        if (opts.leaseToken) daemon.owners.set(opts.leaseToken, name);
      },
      currentIdentity: async () => {
        const row = current();
        if (!row) throw Error('NOT_BOUND');
        return row;
      },
      setBio: async ({ bio }: any) => { daemon.profileWrites.push('bio'); current().bio = bio; },
      setPersona: async ({ persona }: any) => {
        daemon.profileWrites.push('persona');
        if (daemon.failPersona) throw Error('persona failed');
        current().persona = persona;
      },
      listContacts: async () => ({ contacts: daemon.member ? [{ address: roomAddress }] : [] }),
      addContact: async ({ invite }: { invite: string }) => {
        daemon.redeems++;
        daemon.invites.push(invite);
        daemon.member = true;
        return { address: roomAddress };
      },
      releaseLease: async () => {
        daemon.releases++;
        if (daemon.failRelease) throw Error('release failed');
        const row = current();
        daemon.owners.delete(opts.leaseToken);
        if (row?.temporary) daemon.rows.delete(row.name);
        return {
          released: row ? [row.name] : [],
          closed: row?.temporary ? [row.name] : [],
          attempted: 0,
          notified: 0,
          failed: 0,
        };
      },
      close: async () => {
        daemon.closed++;
      },
    };
    function create(args: any, temporary: boolean) {
      daemon.created++;
      if (daemon.failCreate) throw Error('create response lost');
      const row = { id: agentId(args.name), name: args.name, address: `${agentId(args.name)}@${principalCid}`, principal: 'default', principalCid,
        type: args.type, temporary, bio: args.bio, persona: '' };
      daemon.rows.set(args.name, row);
      daemon.owners.set(opts.leaseToken, args.name);
      return { info: row };
    }
  },
}));
vi.mock('../src/rooms-tasks/cowork-adapter.js', () => ({
  createCoworkAdapter: () => ({
    admitLocal: async () => { daemon.localAdmissions++; daemon.member = true; },
    getRoom: async () => ({
      identity_cid: daemon.roomAddress,
      seats: daemon.member
        ? [
            {
              invite_id: 'seat',
              identity_cid: daemon.rows.get('Agent')?.address,
              role: 'Developer',
              seat_state: 'active',
            },
          ]
        : [],
    }),
  }),
}));
let root: string, role: ResolvedRole, stateDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-service-'));
  stateDir = join(root, 'agent');
  mkdirSync(stateDir);
  const profile = join(root, 'profile.json');
  writeFileSync(
    profile,
    JSON.stringify({
      serverUrl: 'http://127.0.0.1:1', endpoint: 'http://127.0.0.1:1/daemon',
      expectedInstanceId: '11111111-1111-1111-1111-111111111111',
      credentialPath: join(root, 'token'),
    }),
    { mode: 0o600 },
  );
  process.env.OURS_FLEET_HOME = root;
  role = {
    name: 'Agent',
    identity: 'Agent',
    harness: 'codex',
    sourceFile: 'test',
    env: { OURS_CONFIG: profile },
  } as ResolvedRole;
  daemon.rows.clear();
  daemon.owners.clear();
  daemon.created = daemon.releases = daemon.closed = daemon.redeems = 0;
  daemon.invites = [];
  daemon.roomAddress = roomAddress;
  daemon.localAdmissions = 0;
  daemon.profileWrites = [];
  daemon.failPersona = false;
  daemon.failCreate = daemon.failRelease = daemon.member = false;
});
afterEach(() => {
  delete process.env.OURS_FLEET_HOME;
  rmSync(root, { recursive: true, force: true });
});
it('reads the default principal by its mark, not by its name', async () => {
  const other = { handle: 'other', name: 'default', cid: 'E'.repeat(64), default: false, routable: true, identities: 0 };
  const env = { OURS_CONFIG: role.env!.OURS_CONFIG };
  daemon.principals = [other, { handle: 'default', name: 'alice@host', cid: 'AB'.repeat(32), default: true, routable: true, identities: 1 }];
  expect(await readDefaultPrincipalCid(env)).toBe('ab'.repeat(32));
  daemon.principals = [other];
  await expect(readDefaultPrincipalCid(env)).rejects.toThrow('DEFAULT_PRINCIPAL_UNAVAILABLE');
});
it.each(['ordinary','template','custom path','corrupt proof'])('starts a registered permanent member with %s and isolates chat failures', async variant => {
  await import('../src/harness/codex.js');
  const { writeV2Fixture } = await import('./v2-fixture.js');
  const { registerMember, writeMember } = await import('../src/supervisor/catalog.js');
  const { defaultConfigPath,agentDir } = await import('../src/paths.js');
  const { captureChatPopulation } = await import('../src/assistant-chat/population.js');
  const { managedChatMember,resolveAgentChat } = await import('../src/assistant-chat/agent-scope.js');
  const { findRole,loadConfig } = await import('../src/config.js');
  const { randomUUID } = await import('node:crypto');
  captureChatPopulation();
  const config=variant==='custom path'?join(root,'custom.yaml'):defaultConfigPath();
  if (variant==='custom path') captureChatPopulation(config);
  writeV2Fixture(config,{roles:{Agent:{harness:'codex',session:'acp'}}});
  if(variant==='template'){
    const file=join(root,'fleet','agents','Agent.yaml');
    writeFileSync(join(root,'fleet','agent_templates','Base.yaml'),readFileSync(file));
    writeFileSync(file,'template: Base\n');
  }
  role=findRole(loadConfig(config),'Agent');
  stateDir=agentDir('Agent');
  mkdirSync(stateDir,{recursive:true});
  if (variant==='custom path') writeFileSync(join(stateDir,'.config-path'),config+'\n');
  const registered=await registerMember({name:'Agent',kind:'permanent',dir:stateDir,
    environment:{OURS_CONFIG:join(root,'profile.json')}});
  const launch = async () => {
    const member={...registered.member,generation:randomUUID()};
    writeMember(member);
    return managedChatMember.run(member,()=>prepareManagedAgent({...role,env:{...role.env,...member.environment}},stateDir,false));
  };
  expect(resolveAgentChat('Agent').mode).toBe('pending');
  const first=await launch();
  const original=resolveAgentChat('Agent').binding;
  try {
    expect(original).toMatchObject({instance:first.runtime.snapshot.instance, cid:first.runtime.snapshot.cid});
    await first.runtime.startHarness(async()=>{});
    expect(resolveAgentChat('Agent').binding).toEqual(original);
  } finally { await first.close(false); }
  expect(resolveAgentChat('Agent').binding).toEqual(original);
  if(variant==='corrupt proof')writeFileSync(join(root,'.ours-fleet','assistant-chat','agents',registered.member.incarnation+'.json'),'{');
  const resumed=await launch();
  try {
    if(variant==='corrupt proof')expect(resolveAgentChat('Agent').mode).toBe('unavailable');
    else expect(resolveAgentChat('Agent').binding).toEqual({...original,generation:resumed.runtime.snapshot.generation});
  } finally { await resumed.close(true); }
  expect(resolveAgentChat('Agent').binding).toBeUndefined();
});

it('temporary harness reconnect retains identity; logical termination releases it once', async () => {
  storeTemporaryLaunch(role, 'launch-1');
  const first = await prepareManagedAgent(role, stateDir, true);
  const cid = first.runtime.snapshot.cid;
  await first.runtime.startHarness(async () => {});
  await first.close(false);
  expect(daemon.releases).toBe(0);
  const second = await prepareManagedAgent(role, stateDir, true);
  expect(second.runtime.snapshot.cid).toBe(cid);
  expect(daemon.created).toBe(1);
  await second.close(false);
  await releaseManagedAgent(role);
  await releaseManagedAgent(role);
  expect(daemon.releases).toBe(1);
  expect(daemon.rows.size).toBe(0);
  await expect(prepareManagedAgent(role, stateDir, true)).rejects.toThrow(
    'TERMINAL_TEMP_REQUIRES_NEW_LAUNCH',
  );
  storeTemporaryLaunch(role, 'launch-2');
  const next = await prepareManagedAgent(role, stateDir, true);
  expect(next.runtime.snapshot.cid).toBe(cid);
  expect(next.runtime.snapshot.instance).not.toBe(first.runtime.snapshot.instance);
  expect(daemon.created).toBe(2);
  await next.close(true);
});
it('permanent room member clean stop/start preserves CID and established seat without redeem', async () => {
  role = {
    ...role,
    roomMemberStartup: {
      room_id: 'room',
      room_identity_cid: roomAddress,
      identity_name: 'Agent',
      invite_id: 'seat',
      invite: 'test-only-invite',
      role: 'Developer',
      task: 'test',
    },
  } as ResolvedRole;
  storeRoomSecret(role);
  const first = await prepareManagedAgent(role, stateDir, false),
    cid = first.runtime.snapshot.cid;
  await first.close(true);
  expect(daemon.redeems).toBe(1);
  const second = await prepareManagedAgent(role, stateDir, false);
  expect(second.runtime.snapshot.cid).toBe(cid);
  expect(daemon.redeems).toBe(1);
  expect(daemon.created).toBe(1);
  await second.close(true);
});
it('publishes readiness for a local room admission without writing an invite secret', async () => {
  const localRoom = `${agentId('cowork:local')}@${principalCid}`;
  daemon.roomAddress = localRoom;
  role.roomMemberStartup = {
    room_id: 'local-room', room_identity_cid: localRoom, identity_name: 'Agent',
    invite_id: 'local:seat', invite: '', role: 'Developer', task: 'test',
  };
  storeTemporaryLaunch(role, 'local-launch');
  const managed = await prepareManagedAgent(role, stateDir, true);
  expect(daemon.localAdmissions).toBe(1);
  expect(daemon.redeems).toBe(0);
  expect(readRoomReadiness(localRoom, role.name)).toMatchObject({
    room: 'local-room', invite: 'local:seat', cid: `${agentId('Agent')}@${principalCid}`,
  });
  expect(readdirSync(join(privateRuntimeRoot(), 'room-inputs'))).toEqual([
    `${binderKey(localRoom, role.name)}.ready.json`,
  ]);
  await managed.close(true);
});

it('verifies a permanent assignment when the daemon emits uppercase Principal CIDs', async () => {
  const first = await prepareManagedAgent(role, stateDir, false);
  const address = first.runtime.snapshot.cid;
  await first.close(true);
  await expect(preparePermanentAssignment(role, undefined, () => {
    throw Error('reuse not authorized');
  })).rejects.toThrow('reuse not authorized');
  expect(await preparePermanentAssignment(role)).toBe('verified');
  const restarted = await prepareManagedAgent(role, stateDir, false);
  expect(restarted.runtime.snapshot.cid).toBe(address);
  await restarted.close(true);
});

it('uncertain provisioning releases the local connection and binder without repeating creation', async () => {
  daemon.failCreate = true;
  await expect(prepareManagedAgent(role, stateDir, false)).rejects.toThrow('create response lost');
  expect(daemon.closed).toBe(1);
  await expect(prepareManagedAgent(role, stateDir, false)).rejects.toThrow(
    'UNCERTAIN_PROVISIONING',
  );
  expect(daemon.created).toBe(1);
});

it('keeps each invite attempt private and rejects changed secrets for the same attempt', () => {
  const startup = { room_id: 'room', room_identity_cid: roomAddress, identity_name: 'Agent', invite_id: 'first', invite: 'first-secret', role: 'Developer', task: 'test' };
  role.roomMemberStartup = startup;
  storeRoomSecret(role);
  const dir = join(privateRuntimeRoot(), 'room-inputs');
  const firstPath = join(dir, readdirSync(dir)[0]);
  const original = readFileSync(firstPath, 'utf8');
  storeRoomSecret(role);
  role.roomMemberStartup = { ...startup, invite: 'changed-secret' };
  expect(() => storeRoomSecret(role)).toThrow('ROOM_SECRET_COLLISION');
  role.roomMemberStartup = { ...startup, invite_id: 'second', invite: 'second-secret' };
  storeRoomSecret(role);
  expect(readFileSync(firstPath, 'utf8')).toBe(original);
  expect(readdirSync(dir)).toHaveLength(2);
  role.roomMemberStartup = { ...startup, identity_name: 'Other' };
  expect(() => storeRoomSecret(role)).toThrow('ROOM_SECRET_MISMATCH');
});

it('a new launch redeems only its new invite and preserves the failed attempt descriptor', async () => {
  const startup = { room_id: 'room', room_identity_cid: roomAddress, identity_name: 'Agent', invite_id: 'failed', invite: 'old-secret', role: 'Developer', task: 'test' };
  role.roomMemberStartup = startup;
  storeRoomSecret(role);
  const dir = join(privateRuntimeRoot(), 'room-inputs');
  const firstPath = join(dir, readdirSync(dir)[0]);
  const old = readFileSync(firstPath, 'utf8');
  role.roomMemberStartup = { ...startup, invite_id: 'seat', invite: 'new-secret' };
  storeRoomSecret(role);
  storeTemporaryLaunch(role, 'new-launch');
  const managed = await prepareManagedAgent(role, stateDir, true);
  expect(daemon.invites).toEqual(['new-secret']);
  expect(readFileSync(firstPath, 'utf8')).toBe(old);
  await managed.close(true);
});

it.each([false, true])('legacy descriptors are accepted only for their exact assignment (mismatch=%s)', async mismatch => {
  const startup = { room_id: 'room', room_identity_cid: roomAddress, identity_name: 'Agent', invite_id: 'seat', invite: '', role: 'Developer', task: 'test' };
  role.roomMemberStartup = startup;
  const dir = join(privateRuntimeRoot(), 'room-inputs');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, binderKey(roomAddress, 'Agent') + '.json');
  writeFileSync(path, JSON.stringify({ ...startup, invite: 'legacy-secret', room_id: mismatch ? 'other-room' : 'room' }), { mode: 0o600 });
  if (mismatch) {
    await expect(prepareManagedAgent(role, stateDir, false)).rejects.toThrow('ROOM_SECRET_MISMATCH');
    expect(daemon.invites).toEqual([]);
    expect(readFileSync(path, 'utf8')).toContain('other-room');
  } else {
    const managed = await prepareManagedAgent(role, stateDir, false);
    expect(daemon.invites).toEqual(['legacy-secret']);
    await managed.close(true);
  }
});
it('release failure closes the connection and unlocks for explicit cleanup retry', async () => {
  const managed = await prepareManagedAgent(role, stateDir, false);
  daemon.failRelease = true;
  await expect(managed.close(true)).rejects.toThrow('release failed');
  expect(daemon.closed).toBe(1);
  daemon.failRelease = false;
  await releaseManagedAgent(role);
  expect(daemon.releases).toBe(2);
});

it.each([false, true])('provisions custom Role profile before harness, preserves it on reconnect (temporary=%s)', async temporary => {
  role.bio = 'Public custom role';
  role.persona = 'Private custom operating contract';
  if (temporary) storeTemporaryLaunch(role, 'profile-launch');
  let managed = await prepareManagedAgent(role, stateDir, temporary);
  const cid = managed.runtime.snapshot.cid;
  await managed.runtime.startHarness(async () => {
    expect(daemon.rows.get('Agent')).toMatchObject({ bio: role.bio, persona: role.persona });
  });
  expect(daemon.profileWrites).toEqual(['persona']);
  await managed.close(false);
  managed = await prepareManagedAgent(role, stateDir, temporary);
  expect(managed.runtime.snapshot.cid).toBe(cid);
  expect(daemon.profileWrites).toEqual(['persona']);
  await managed.close(true);
});
it('omitted profile preserves existing custom values, explicit empty values clear them', async () => {
  role.bio = 'Custom bio'; role.persona = 'Custom persona';
  let managed = await prepareManagedAgent(role, stateDir, false);
  await managed.close(false);
  delete role.bio; delete role.persona;
  managed = await prepareManagedAgent(role, stateDir, false);
  expect(daemon.rows.get('Agent')).toMatchObject({ bio: 'Custom bio', persona: 'Custom persona' });
  expect(daemon.profileWrites).toEqual(['persona']);
  await managed.close(false);
  role.bio = ''; role.persona = '';
  managed = await prepareManagedAgent(role, stateDir, false);
  expect(daemon.rows.get('Agent')).toMatchObject({ bio: '', persona: '' });
  expect(daemon.profileWrites).toEqual(['persona', 'bio', 'persona']);
  await managed.close(true);
});
it('profile failure does not publish room readiness or redeem invite; retry preserves identity', async () => {
  role.persona = 'Required contract';
  role.roomMemberStartup = { room_id: 'room', room_identity_cid: roomAddress, identity_name: 'Agent', invite_id: 'seat', invite: 'test-only-invite', role: 'Developer', task: 'test' };
  storeRoomSecret(role); storeTemporaryLaunch(role, 'profile-launch');
  daemon.failPersona = true;
  await expect(prepareManagedAgent(role, stateDir, true)).rejects.toThrow('persona failed');
  const cid = daemon.rows.get('Agent').address;
  expect(daemon.redeems).toBe(0);
  expect(readdirSync(join(privateRuntimeRoot(), 'room-inputs')).some(x => x.endsWith('.ready.json'))).toBe(false);
  daemon.failPersona = false;
  const managed = await prepareManagedAgent(role, stateDir, true);
  expect(managed.runtime.snapshot.cid).toBe(cid);
  expect(daemon.created).toBe(1);
  expect(daemon.redeems).toBe(1);
  await managed.close(true);
});

it.each(['cid', 'action', 'instance', 'owner', 'unsafe-owner'])('fences suspended task retirement before releasing the durable owner: %s', async mismatch => {
  storeTemporaryLaunch(role, 'owned-task-action');
  const service = await prepareManagedAgent(role, stateDir, true), cid = service.runtime.snapshot.cid!;
  await service.close(false);
  const dir = join(privateRuntimeRoot(), binderKey('11111111-1111-1111-1111-111111111111', role.identity));
  const expected = { cid, action: 'owned-task-action' };
  if (mismatch === 'cid') expected.cid = 'foreign-cid';
  if (mismatch === 'action') expected.action = 'foreign-action';
  if (mismatch === 'instance') {
    const value = JSON.parse(readFileSync(join(dir, 'instance.json'), 'utf8'));
    writeFileSync(join(dir, 'instance.json'), JSON.stringify({ ...value, instance: 'replacement' }));
  }
  if (mismatch === 'owner') rmSync(join(dir, 'owner.json'));
  if (mismatch === 'unsafe-owner') {
    const value = readFileSync(join(dir, 'owner.json'));
    writeFileSync(join(root, 'foreign-owner'), value); rmSync(join(dir, 'owner.json'));
    symlinkSync(join(root, 'foreign-owner'), join(dir, 'owner.json'));
  }
  await expect(releaseManagedAgent(role, expected)).rejects.toThrow();
  expect(daemon.releases).toBe(0); expect(daemon.rows.get(role.identity)?.address).toBe(cid);
});
it('retries exact retirement after owner release before saga erasure without touching a sibling', async () => {
  storeTemporaryLaunch(role, 'owned-task-action');
  const service = await prepareManagedAgent(role, stateDir, true), cid = service.runtime.snapshot.cid!;
  await service.close(false);
  daemon.rows.set('PersonalAssistant', { id: agentId('PersonalAssistant'), name: 'PersonalAssistant', address: `${agentId('PersonalAssistant')}@${principalCid}`, principal: 'default', principalCid, type: 'agent', temporary: false });
  const sibling = structuredClone(daemon.rows.get('PersonalAssistant'));
  const expected = { cid, action: 'owned-task-action' };
  await releaseManagedAgent(role, expected); await releaseManagedAgent(role, expected);
  expect(daemon.releases).toBe(1); expect(daemon.rows.has(role.identity)).toBe(false);
  expect(daemon.rows.get('PersonalAssistant')).toEqual(sibling);
});

it.each(['Assistant','Agent'])('retains the chat over a real permanent RELEASED handoff for %s', async name => {
  await import('../src/harness/codex.js');
  const { writeV2Fixture } = await import('./v2-fixture.js');
  const { registerMember, writeMember } = await import('../src/supervisor/catalog.js');
  const { defaultConfigPath,agentDir,stateRoot } = await import('../src/paths.js');
  const { captureChatPopulation } = await import('../src/assistant-chat/population.js');
  const { managedChatMember,resolveAgentChat } = await import('../src/assistant-chat/agent-scope.js');
  const { findRole,loadConfig } = await import('../src/config.js');
  const { randomUUID } = await import('node:crypto');
  captureChatPopulation();
  const config=defaultConfigPath();
  writeV2Fixture(config,{roles:{[name]:{harness:'codex',session:'acp'}}});
  role=findRole(loadConfig(config),name);
  stateDir=agentDir(name);
  mkdirSync(stateDir,{recursive:true});
  const registered=await registerMember({name,kind:'permanent',dir:stateDir,
    environment:{OURS_CONFIG:join(root,'profile.json')}});
  const launch = async (mode:string) => {
    writeFileSync(join(stateRoot(),'assistant-chat-mode.json'),JSON.stringify({version:1,mode}));
    const member={...registered.member,generation:randomUUID()};
    writeMember(member);
    const service=await managedChatMember.run(member,()=>prepareManagedAgent({...role,env:{...role.env,...member.environment}},stateDir,false));
    try {
      await service.runtime.startHarness(async()=>{});
      return {instance:service.runtime.snapshot.instance,chat:resolveAgentChat(name).binding};
    } finally {await service.close(true);}
  };
  const initial=await launch('on');
  expect(initial.chat?.scope).toMatch(/^ap_/);
  const vault=join(privateRuntimeRoot(),binderKey('11111111-1111-1111-1111-111111111111',name));
  const read=(...p:string[])=>JSON.parse(readFileSync(join(vault,...p),'utf8'));
  expect(read('state.json').phase).toBe('RELEASED');
  expect(read('instance.json').predecessor).toBeUndefined();
  const next=await launch('on');
  expect(next.instance).not.toBe(initial.instance);
  expect(next.chat?.scope).toEqual(initial.chat?.scope);
  expect(read('instance.json').predecessor).toBe(initial.instance);
  await launch('pause');
  await launch('legacy');
  await launch('legacy');
  const last=await launch('on');
  expect(last.chat?.scope).toEqual(initial.chat?.scope);
});
