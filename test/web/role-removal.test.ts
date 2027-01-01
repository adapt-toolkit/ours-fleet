import { agentId } from '../fixtures/agent-id.mjs';
import { fleetHostBackend } from '../../src/supervisor/fleet.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RoleRemovalService } from '../../src/application/role-removal-service.js';
import { agentDir, stateRoot } from '../../src/paths.js';
import { makeTempSupervisorLauncher, prepareTempSupervisor } from '../../src/temp-lifecycle.js';
import { writeV2Fixture } from '../v2-fixture.js';
import { registerMember } from '../../src/supervisor/catalog.js';
import {
  GENERATED_AGENT_SOURCE_MARKER, recordGeneratedAgentSource,
} from '../../src/generated-agent-source.js';

const previous = process.env.OURS_FLEET_HOME;
afterEach(() => previous === undefined ? delete process.env.OURS_FLEET_HOME : process.env.OURS_FLEET_HOME = previous);

function fixture(roles: string): { root: string; calls: string[]; service: RoleRemovalService } {
  const root = mkdtempSync(join(tmpdir(), 'role-removal-'));
  process.env.OURS_FLEET_HOME = root;
  writeV2Fixture(join(root, 'fleet.yaml'), `roles:\n${roles}`);
  const calls: string[] = [];
  const backend: any = {
    id: 'test', async uninstall(name: string) { calls.push(name); return { removed: true, detail: 'removed' }; },
  };
  return { root, calls, service: new RoleRemovalService({
    configPath: join(root, 'fleet.yaml'), ops: { backend, binPath: '/bin/true', log() {} },
  }) };
}

describe('safe web role removal', () => {
  it('refuses task-owned preview and removal before copying state or stopping the member, even without a task record', async () => {
    const { root, calls, service } = fixture('  Stable: {}\n');
    const state = agentDir('OwnedTask', true); mkdirSync(state, { recursive: true });
    prepareTempSupervisor(state, 'OwnedTask', { taskId: 'missing-task', roomId: 'original-room',
      roomIdentityCid: 'original-room-cid', creationActionId: 'original-action' });
    writeFileSync(join(state, 'owner.json'), 'original owner proof');
    const before = readFileSync(join(state, '.temp-supervisor.json'));
    expect(() => service.previewWeb('OwnedTask')).toThrow('TASK_MEMBER_IS_TASK_OWNED');
    await expect(service.removeWeb({ role: 'OwnedTask', confirmed: true })).rejects.toMatchObject({ code: 'conflict' });
    await expect(service.removeDirect({ actor: { kind: 'local_control', surface: 'cli' }, role: 'OwnedTask' }))
      .rejects.toThrow('TASK_MEMBER_IS_TASK_OWNED');
    expect(calls).toEqual([]);
    expect(readFileSync(join(state, '.temp-supervisor.json'))).toEqual(before);
    expect(readFileSync(join(state, 'owner.json'), 'utf8')).toBe('original owner proof');
    expect(existsSync(join(state, '.temp-stop-request.json'))).toBe(false);
    expect(existsSync(join(root, '.ours-fleet', 'recovery'))).toBe(false);
  });
  it.each(['cli','sdk'] as const)('reports coordinator dependents and preserves recovery evidence through %s', async surface => {
    const { root, calls, service } = fixture(
      '  Coordinator: {}\n  Worker: { coordinator: Coordinator }\n');
    mkdirSync(agentDir('Coordinator'), { recursive: true });
    writeFileSync(join(agentDir('Coordinator'), 'WORKLOG.md'), 'direct evidence');
    const input={actor:{kind:'local_control' as const,surface},role:'Coordinator'};
    expect(await service.removeDirect(input)).toMatchObject({dependents:['Worker']});
    expect(calls).toEqual(['Coordinator']);
    expect(existsSync(agentDir('Coordinator'))).toBe(false);
    expect(existsSync(join(root, 'fleet.yaml'))).toBe(true);
    const archive=join(stateRoot(),'recovery','removed');
    expect(readdirSync(archive)).toHaveLength(1);
    expect(readFileSync(join(archive,readdirSync(archive)[0],'state','WORKLOG.md'),'utf8')).toBe('direct evidence');
  });
  it('never sends a second remove of a hidden session to temporary-role deletion', async()=>{
    const {calls,service}=fixture('  Stable: {}\n');
    const {hideSession,roleSessionKey}=await import('../../src/session-hidden.js');
    const {DURABLE_SESSION_FILE}=await import('../../src/temp-lifecycle.js');
    const dir=agentDir('Saved',true);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,DURABLE_SESSION_FILE),'{}');
    hideSession({key:roleSessionKey('Saved'),origin:'ours',roleId:'Saved',name:'Saved',harness:'codex'});
    await expect(service.removeDirect({actor:{kind:'local_control',surface:'cli'},role:'Saved'}))
      .rejects.toMatchObject({code:'stale_state'});
    expect(existsSync(join(dir,DURABLE_SESSION_FILE))).toBe(true);
    expect(calls).toEqual([]);
  });
  it('routes agent.delete of a saved session through the reversible operation and its command id', async()=>{
    const {root}=fixture('  Stable: {}\n');
    const {agentAction}=await import('../../src/web/owner-agents.js');
    const {activateChat}=await import('../../src/assistant-chat/binding.js');
    const {workScope}=await import('../../src/application/owner-operations.js');
    const {SessionRemovalService}=await import('../../src/application/session-removal.js');
    const {isRoleHidden}=await import('../../src/session-hidden.js');
    const dir=agentDir('Assistant'),cid=agentId('Assistant') + '@'+'a'.repeat(64);
    mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
    writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify({role:'Assistant',cid,generation:1,capability:'local'}));
    const {scope}=activateChat({role:'Assistant',dir,cid,generation:1,task:false,capability:'local',promptIds:()=>[]});
    const ids:string[]=[];
    const sessionRemoval=new SessionRemovalService({
      rows:async()=>[{role:{id:'Saved',durableSession:true},status:{supervisor:{liveness:ids.length?'stopped':'running'}}}] as never,
      finish:async(_,id,guard)=>{guard?.(); ids.push(id);return {state:'succeeded'}},
    });
    let changes=0;
    const saved=agentDir('Saved',true);
    mkdirSync(saved,{recursive:true});
    const {markDurableSession}=await import('../../src/temp-lifecycle.js');
    markDurableSession(saved);
    const removal=new RoleRemovalService({configPath:join(root,'fleet.yaml'),sessions:sessionRemoval,
      ops:{backend:{uninstall(){throw Error('wrong operation')}} as any,binPath:'/bin/true',log(){}}});
    const run=(key='remove-saved')=>agentAction({sessionRemoval,removal} as any,
      {...workScope('Assistant',false,cid,true),cid,generation:1,actor:{role:'Assistant',task:false,temporary:false,workspaceOwner:true},input:{
        action:'agent.delete',target:'Saved',params:{},requestId:key}},
      key,()=>{changes++});
    expect(await run()).toMatchObject({state:'succeeded',roleId:'Saved',restorable:true});
    expect(ids).toEqual(['remove-saved']);
    expect(changes).toBe(1);
    expect(isRoleHidden('Saved')).toBe(true);
    await expect(run('second-id')).rejects.toMatchObject({code:'stale_state'});
    expect(existsSync(saved)).toBe(true);
    expect(ids).toEqual(['remove-saved']);
    await sessionRemoval.restore((await import('../../src/session-hidden.js')).roleSessionKey('Saved'));
    expect(isRoleHidden('Saved')).toBe(false);
  });
  it('refuses ambiguous targets and a missing reversible service without stopping anything', async () => {
    const {service,calls}=fixture('  Stable: {}\n');
    const {markDurableSession}=await import('../../src/temp-lifecycle.js');
    for (const role of ['Stable','Saved']) {
      const dir=agentDir(role,true);
      mkdirSync(dir,{recursive:true});
      markDurableSession(dir);
      await expect(service.removeWeb({role,confirmation:role,confirmed:true}))
        .rejects.toMatchObject({code:role==='Stable'?'conflict':'capability_unavailable'});
      expect(existsSync(dir)).toBe(true);
    }
    expect(calls).toEqual([]);
  });
  it('does not stop or uninstall when the recovery copy cannot be written',async()=>{
    const {service,calls}=fixture('  Stable: {}\n');
    mkdirSync(agentDir('Stable'),{recursive:true});
    writeFileSync(join(stateRoot(),'recovery'),'blocked');
    await expect(service.removeDirect({actor:{kind:'local_control',surface:'cli'},role:'Stable'})).rejects.toThrow();
    expect(calls).toEqual([]);
    expect(existsSync(agentDir('Stable'))).toBe(true);
  });
  it('does not use a saved-session retry id to delete a permanent replacement', async () => {
    const {service,calls}=fixture('  Stable: {}\n');
    await expect(service.removeDirect({
      actor:{kind:'local_control',surface:'cli'},role:'Stable',actionId:'saved-retry',
    })).rejects.toMatchObject({code:'stale_state'});
    expect(calls).toEqual([]);
  });

  it('observes an unconfirmed Finish on retry and never submits it twice', async () => {
    const {root,calls}=fixture('  Stable: {}\n');
    const {markDurableSession}=await import('../../src/temp-lifecycle.js');
    const {SessionRemovalService}=await import('../../src/application/session-removal.js');
    const {isRoleHidden}=await import('../../src/session-hidden.js');
    const dir=agentDir('Saved',true);
    mkdirSync(dir,{recursive:true});
    markDurableSession(dir);
    const sessions=new SessionRemovalService({
      rows:async()=>[{role:{id:'Saved',durableSession:true},status:{supervisor:{liveness:'running'}}}] as never,
      finish:async(_,id)=>{calls.push('finish '+id);return {state:'uncertain'}},
      observeFinish:async(_,id)=>{calls.push('observe '+id);return {state:'uncertain'}},
    });
    const service=new RoleRemovalService({configPath:join(root,'fleet.yaml'),sessions,
      ops:{backend:{uninstall(){throw Error('wrong operation')}} as any,binPath:'/bin/true',log(){}}});
    for (let i=0;i<2;++i){
      await expect(service.removeDirect({actor:{kind:'local_control',surface:'sdk'},role:'Saved',actionId:'removal-retry'}))
        .rejects.toMatchObject({details:{finish:'uncertain'}});
      expect(isRoleHidden('Saved')).toBe(false);
      expect(existsSync(dir)).toBe(true);
    }
    expect(calls).toEqual(['finish removal-retry','observe removal-retry']);
  });
  it('archives ordinary files while a control socket is listening',async()=>{
    const {service,calls}=fixture('  Worker: {}\n');
    const {createServer}=await import('node:net');
    const {once}=await import('node:events');
    const dir=agentDir('Worker');
    mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
    const socket=join(dir,'.ours-bridge','g5.sock');
    const server=createServer();
    try {
      server.listen(socket);
      await once(server,'listening');
      writeFileSync(join(dir,'WORKLOG.md'),'evidence');
      const result=await service.removeDirect({actor:{kind:'local_control',surface:'cli'},role:'Worker'});
      expect(calls).toEqual(['Worker']);
      if(!('recoveryPath' in result))throw Error('missing copy');
      const state=join(result.recoveryPath,'state');
      expect(readFileSync(join(state,'WORKLOG.md'),'utf8')).toBe('evidence');
      expect(existsSync(join(state,'.ours-bridge','g5.sock'))).toBe(false);
    } finally {server.close();}
  });
  it('rejects a conflicting legacy role name and preserves hand-written configuration with recovery', async () => {
    const { root, calls, service } = fixture('  Worker: { harness: codex }\n');
    mkdirSync(agentDir('Worker'), { recursive: true });
    writeFileSync(join(agentDir('Worker'), 'WORKLOG.md'), 'recover me');
    writeFileSync(join(agentDir('Worker'), '.self-reminders.json'), '{"private":"reminder"}', { mode: 0o600 });
    expect(() => service.previewWeb('worker')).toThrow(/case-sensitive.*Worker/);
    await expect(service.removeWeb({ role: 'Worker', confirmation: 'worker' })).rejects.toMatchObject({ code: 'invalid_request' });
    const result = await service.removeWeb({ role: 'Worker' });
    expect(calls).toEqual(['Worker']);
    expect(result.recoveryPath).toContain('-Worker');
    expect(existsSync(join(result.recoveryPath, 'state', 'WORKLOG.md'))).toBe(true);
    // A removed agent's reminders end with it: not kept in recovery evidence.
    expect(existsSync(join(result.recoveryPath, 'state', '.self-reminders.json'))).toBe(false);
    expect(existsSync(join(root, 'fleet.yaml'))).toBe(true);
  });

  it('archives deletion authority and source before removing a proven generated Agent document', async () => {
    const { root, service } = fixture('  Worker: { harness: codex }\n');
    const state = agentDir('Worker');
    mkdirSync(state, { recursive: true });
    const source = join(root, 'fleet', 'agents', 'Worker.yaml');
    recordGeneratedAgentSource(state, join(root, 'fleet.yaml'), source);

    const result = await service.removeWeb({ role: 'Worker', confirmation: 'Worker',confirmed:false });

    expect(existsSync(source)).toBe(false);
    expect(existsSync(join(result.recoveryPath, 'state', GENERATED_AGENT_SOURCE_MARKER))).toBe(true);
    expect(existsSync(join(result.recoveryPath, 'Worker.yaml'))).toBe(true);
  });

  it('fails closed on case-fold collisions and cleans orphaned failed-start state', async () => {
    const collision = fixture('  Coordinator: {}\n');
    mkdirSync(agentDir('coordinator'), { recursive: true });
    expect(() => collision.service.previewWeb('coordinator')).toThrow(/case-fold collision/);
    const orphan = fixture('  Stable: {}\n');
    mkdirSync(agentDir('dangling'), { recursive: true });
    writeFileSync(join(agentDir('dangling'), 'briefing.md'), 'minimal');
    writeFileSync(join(agentDir('dangling'), '.self-reminders.json'), '{}', { mode: 0o600 });
    const result = await orphan.service.removeWeb({ role: 'dangling', confirmation: 'dangling' });
    expect(orphan.calls).toEqual(['dangling']);
    expect(existsSync(agentDir('dangling'))).toBe(false);
    expect(existsSync(join(result.recoveryPath, 'orphan-state', 'briefing.md'))).toBe(true);
    expect(existsSync(join(result.recoveryPath, 'orphan-state', '.self-reminders.json'))).toBe(false);
  });

  it('protects the current control role and reports affected agents', async () => {
    const { root, service } = fixture('  Coordinator: {}\n  Worker: { coordinator: Coordinator }\n');
    const self = new RoleRemovalService({ configPath: join(root, 'fleet.yaml'), ops: (service as any).options.ops, currentControlRole: 'Coordinator' });
    await expect(self.removeWeb({ role: 'Coordinator', confirmation: 'Coordinator', coordinatorAcknowledged: true }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(service.removeWeb({ role: 'Coordinator' }))
      .resolves.toMatchObject({dependents:['Worker']});
  });

  it('stops and archives a state-backed temporary role through the exact temp lifecycle', async () => {
    const { root, calls, service } = fixture('  Stable: {}\n');
    const state = agentDir('Temp', true);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'role.yaml'), 'name: Temp\nharness: codex\nsession: acp\n');
    writeFileSync(join(state, 'WORKLOG.md'), 'temporary evidence');
    prepareTempSupervisor(state, 'Temp');
    await fleetHostBackend(async () => ({ stdout: '', stderr: '', code: 0 }), 'linux').init('/fixture/fleet');
    await makeTempSupervisorLauncher({
      platform: 'linux', supervisor: 'systemd',
      exec: async () => ({ stdout: 'active', stderr: '', code: 0 }),
    })('/bin/ours-fleet', ['_run-temp', 'Temp'], state);
    (service as any).options.ops.exec = async (_command: string, args: string[]) => ({
      stdout: args.includes('show') ? 'inactive\n' : '', stderr: '', code: 0,
    });
    (service as any).options.ops.sleep = async () => {};

    const result = await service.removeWeb({ role: 'Temp', confirmed: true });

    expect(calls).toEqual([]); // permanent backend is not used for a temp supervisor
    expect(existsSync(state)).toBe(false);
    expect(existsSync(join(result.recoveryPath, 'state', 'WORKLOG.md'))).toBe(true);
    expect(existsSync(join(root, '.ours-fleet', 'recovery', 'temporary'))).toBe(true);
  });
});

it.each([['direct',false],['web',false],['direct',true],['web',true]] as const)('queues canonical notification retirement only after authorized %s removal, by the agent ID when registered (%s)',async(surface,registered)=>{
 const oldOrigin=process.env.OURS_NOTIFICATIONS_ORIGIN,oldToken=process.env.OURS_NOTIFICATIONS_PRODUCER_TOKEN;
 process.env.OURS_NOTIFICATIONS_ORIGIN='http://127.0.0.1:1';process.env.OURS_NOTIFICATIONS_PRODUCER_TOKEN='t'.repeat(40);
 try{
  const {root,service}=fixture(surface==='direct'?'  Worker: {}\n':'  Stable: {}\n');mkdirSync(agentDir('Worker'),{recursive:true});
  const id=registered?(await registerMember({name:'Worker',kind:'permanent',dir:agentDir('Worker')})).member.incarnation:undefined;
  if(surface==='direct')recordGeneratedAgentSource(agentDir('Worker'),join(root,'fleet.yaml'),join(root,'fleet','agents','Worker.yaml'));
  if(surface==='direct')await service.removeDirect({actor:{kind:'local_control',surface:'cli'},role:'Worker'});
  else await service.removeWeb({role:'Worker',confirmation:'Worker'});
  const dir=join(stateRoot(),'notifications','removed-targets');
  expect(readdirSync(dir)).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]),'utf8'))).toEqual({target:{kind:'agent',agentId:'Worker'},...(registered?{instance:id}:{})});
 }finally{
  if(oldOrigin===undefined)delete process.env.OURS_NOTIFICATIONS_ORIGIN;else process.env.OURS_NOTIFICATIONS_ORIGIN=oldOrigin;
  if(oldToken===undefined)delete process.env.OURS_NOTIFICATIONS_PRODUCER_TOKEN;else process.env.OURS_NOTIFICATIONS_PRODUCER_TOKEN=oldToken;
 }
});
