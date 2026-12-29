import { agentId } from './fixtures/agent-id.mjs';
import { it, expect, vi } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMcpEndpoint } from '../src/agent-ours/mcp-endpoint.js';
import { startWebControlServer } from '../src/web/control.js';
import { ownerTicket } from '../src/web/owner-runner.js';
import type { WebServices } from '../src/web/server.js';
import { socketPath } from '../src/socket-path.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { activateChat, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { openChat } from '../src/assistant-chat/store.js';
import { agentChatSettings } from '../src/assistant-chat/agent-scope.js';
import { provision } from './agent-chat-fixture.js';

it('inspects an isolated conversation over MCP, marks only the requested prefix and pauses via the real policy', async () => {
  const { home } = await provision();
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT', '1');
  const dir = agentDir('Assistant'),
    bridge = join(dir, '.ours-bridge'),
    desc = join(bridge, 'descriptor.json');
  const params = { socket: socketPath(join(bridge, 'g2.sock')), generation: 2, capability: 'test' };
  let channel:object|undefined={};
  const runtime = {
    ...params,
    role: 'Assistant',
    dir,
    cid: agentId('Assistant') + '@' + 'a'.repeat(64),
    task: false,
    appResultChannel: () => channel,
  };
  mkdirSync(bridge, { recursive: true });
  writeFileSync(desc, JSON.stringify(runtime));
  activateChat(runtime);
  const binding = verifiedChatBinding(runtime)!;
  const endpoint = await startMcpEndpoint({
    ...params,
    runtime: { admit: async () => () => {} } as never,
    client: {} as never,
    identities: { list: async () => ['Assistant'] } as never,
    remoteDaemonFiles: true,
    personal: () => binding,
    teamInputs: () => {
      throw Error('unused');
    },
    teamStart: async () => 'in_progress',
  });
  const record = vi.fn();
  const services = { audit: { record } } as unknown as WebServices;
  const web = await startWebControlServer({
    onRevokeAll() {},
    onOwnerTicket: (ticket, proof, read) => ownerTicket(services, ticket, proof, read),
  });
  const client = new Client({ name: 'privacy', version: '1' });
  const db = openChat(stateRoot());
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/agent-ours/bridge.js')],
        cwd: home,
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: desc },
        stderr: 'pipe',
      }),
    );
    const target = 'Analyst';
    let seq=0;
    function request(_text:string,action:string,params:Record<string,unknown>={}) {
      const requestId='action-'+ ++seq;
      return async (source?:string,telegramWireId?:string) => {
        const result=await client.callTool({name:'fleet_owner',arguments:{
          request:{requestId,source,action,target,params},telegramWireId,
        }});
        expect(result.isError,action).not.toBe(true);
        return JSON.parse((result.content as Array<{text:string}>)[0].text);
      };
    }
    const {scope,revision,instance}=await request('','privacy.get')();
    expect(scope).toBeTruthy();
    const content = 'Тест🧪'.repeat(400);
    const one = db.commit(scope, { side: 'assistant', key: 'one', text: content, files: [] });
    db.commit(scope, { side: 'assistant', key: 'two', text: 'after', files: [] });
    const through = one.seq;
    const inspect = request('Покажи Analyst от ' + through + ' до ' + through, 'chat.inspect', {
      scope,
      from: through,
      through,
    });
    const result = await inspect();
    expect(result).toMatchObject({
      fleet_private_result: true,
      state: 'succeeded',
      messages: [{ text: content }],
    });
    expect(await inspect()).toEqual(result);
    // An App turn ending while the local control request is in flight
    // must not hand the result to the next turn, even another App turn.
    const current = runtime.appResultChannel;
    let reads=0;
    runtime.appResultChannel=()=> ++reads === 1 ? channel : {};
    expect(await inspect()).toEqual({fleet_private_result:true,state:'succeeded',detailsInApp:true});
    runtime.appResultChannel=current;
    channel=undefined;
    for (const args of [[],['ap1_'+'b'.repeat(32),'a'.repeat(64)]]) {
      expect(await inspect(...args)).toEqual({fleet_private_result:true,state:'succeeded',detailsInApp:true});
    }
    const technical=await request('','privacy.get')();
    expect(technical).toMatchObject({scope,revision,instance,detailsInApp:true,firstUnread:{seq:through}});
    expect(JSON.stringify(technical)).not.toContain('Тест');
    const seen = () => db.page(scope, { limit: 2 }).items.map((row) => row.seen);
    expect(seen()).toEqual([false, false]);
    expect(
      await request('Отметь Analyst до ' + through, 'chat.seen', {
        scope:technical.scope,
        through:technical.firstUnread.seq,
        })(),
    ).toMatchObject({ state: 'succeeded' });
    expect(seen()).toEqual([true, false]);
    expect(JSON.stringify(record.mock.calls)).not.toContain('Тест');
    expect(
      await request('Analyst pause', 'privacy.change', {
        revision:technical.revision,
        instance:technical.instance,
        action: 'pause',
        })(),
    ).toMatchObject({ state: 'succeeded' });
    expect(agentChatSettings(target).selected).toBe('paused');
  } finally {
    db.close();
    await client.close();
    await web.close();
    await endpoint.close();
  }
}, 30000);

it.each([false,true])('changes mode as the actual work actor and resumes the same conversation (mission=%s)',async task=>{
  const {first,second,ready}=await provision();
  const {activateAgentChat,resolveAgentChat}=await import('../src/assistant-chat/agent-scope.js');
  const {OwnerTickets}=await import('../src/application/owner-operations.js');
  const {executeOwner}=await import('../src/web/owner-runner.js');
  const actor={...second.runtime,task,dir:agentDir('Reader',task)};
  mkdirSync(join(actor.dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(actor.dir,'.ours-bridge','descriptor.json'),JSON.stringify(actor));
  const tickets=new OwnerTickets();
  const target='Analyst';
  const claim=(action:'privacy.get'|'privacy.change',params:Record<string,unknown>={},requestId?:string)=>
    tickets.take(tickets.offerWork(actor,{action,target,params,requestId}))!;
  const before=resolveAgentChat(target,true).binding!;
  const record=vi.fn();
  const resume=vi.fn(async ({roleIds,action,actionId,guard})=>{
    guard();
    const next=await ready(target,first.runtime.cid,2+resume.mock.calls.length,first.state.instance);
    activateAgentChat(next.runtime,next.member);
    return [{action,actionId,roleId:roleIds[0],state:'succeeded',conversation:'resumed'}];
  });
  const services={audit:{record},commands:{executeBatch:resume}} as unknown as WebServices;
  const read=()=>executeOwner(services,claim('privacy.get'));
  const current=await read();
  expect(current).toMatchObject({selected:'personal',mode:'personal'});
  for(const field of ['scope','unread','recent','questions','cid','firstUnread'])expect(current).not.toHaveProperty(field);
  expect(await executeOwner(services,{...claim('privacy.get'),scope:'other'})).toMatchObject({state:'rejected'});
  const change=claim('privacy.change',{action:'legacy',instance:current.instance,revision:current.revision},'switch1');
  expect(await executeOwner(services,{...change,cid:agentId('other') + '@'+'a'.repeat(64)})).toMatchObject({state:'rejected'});
  const result=await executeOwner(services,change);
  expect(result).toMatchObject({state:'succeeded',code:'legacy',application:'applied',conversation:'resumed'});
  expect(await executeOwner(services,change)).toEqual(result);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({roleIds:[target],action:'restart_resume'}));
  expect(record).toHaveBeenCalledWith(expect.objectContaining({actorRole:'Reader',roleId:target}));
  const legacy=await read();
  expect(legacy).toMatchObject({mode:'legacy',selected:'legacy',restartRequired:false});
  expect(await executeOwner(services,claim('privacy.change',{action:'enable',instance:current.instance,revision:current.revision},'stale'))).toMatchObject({state:'rejected'});
  const restored=await executeOwner(services,claim('privacy.change',{action:'enable',instance:legacy.instance,revision:legacy.revision},'switch2'));
  expect(restored).toMatchObject({state:'succeeded',code:'personal',application:'applied',conversation:'resumed'});
  expect(resolveAgentChat(target,true).binding?.scope).toEqual(before.scope);
  expect(resume).toHaveBeenCalledTimes(2);
  for(const action of ['chat.inspect','chat.seen','session.send','agent.restart'] as const)
    expect(()=>tickets.offerWork(actor,{action,target,params:{},requestId:'private'})).toThrow();
});

it('applies Assistant mode as an ordinary agent without the personal channel and reports uncertain restarts',async()=>{
  const {second,ready}=await provision();
  const {OwnerTickets}=await import('../src/application/owner-operations.js');
  const {executeOwner}=await import('../src/web/owner-runner.js');
  const {activateAgentChat}=await import('../src/assistant-chat/agent-scope.js');
  const target='Assistant',cid=agentId(target)+'@'+'d'.repeat(64);
  const old=await ready(target,cid);
  const tickets=new OwnerTickets();
  const resume=vi.fn(async ({action,actionId,guard})=>{
    guard();
    const next=await ready(target,cid,2,old.state.instance);
    activateAgentChat(next.runtime,next.member);
    return [{action,actionId,roleId:target,state:'succeeded',conversation:'resumed'}];
  });
  const services={commands:{executeBatch:resume}} as unknown as WebServices;
  const run=(action:'privacy.get'|'privacy.change',params:Record<string,unknown>={},requestId?:string)=>
    executeOwner(services,tickets.take(tickets.offerWork(second.runtime,{action,target,params,requestId}))!);
  const initial=await run('privacy.get');
  const result=await run('privacy.change',{action:'enable',instance:initial.instance,revision:initial.revision},'on');
  expect(result).toMatchObject({state:'succeeded',application:'applied',code:'personal'});
  const current=await run('privacy.get');
  expect(current).toMatchObject({mode:'personal',selected:'personal'});
  resume.mockRejectedValueOnce(Error('lost receipt'));
  const params={action:'legacy',instance:current.instance,revision:current.revision};
  const failed=await run('privacy.change',params,'off');
  expect(failed).toMatchObject({state:'uncertain',application:'needs_recovery',code:'legacy'});
  expect(await run('privacy.change',params,'off')).toEqual(failed);
  const pending=await run('privacy.get');
  expect(pending).toMatchObject({selected:'legacy',restartRequired:true});
  expect(await run('privacy.change',params,'off-stale')).toMatchObject({state:'rejected'});
  const retry={action:'legacy',instance:pending.instance,revision:pending.revision};
  const applied=await run('privacy.change',retry,'off-retry');
  expect(applied).toMatchObject({state:'succeeded',application:'applied',conversation:'resumed',revision:pending.revision});
  expect(await run('privacy.change',params,'off')).toEqual(failed);
  expect(await run('privacy.change',retry,'off-retry')).toEqual(applied);
  const latest=await run('privacy.get');
  expect(latest).toMatchObject({selected:'legacy',restartRequired:false,revision:pending.revision});
  expect(await run('privacy.change',retry,'stale-instance')).toMatchObject({state:'rejected'});
  expect(await run('privacy.change',{...retry,instance:latest.instance},'already')).toMatchObject({
    state:'succeeded',application:'applied',revision:pending.revision,
  });
  expect(resume).toHaveBeenCalledTimes(3);
});

it('records a durable notice before self restart and never counts a fresh conversation as resumed',async()=>{
  const {first}=await provision();
  const {OwnerTickets}=await import('../src/application/owner-operations.js');
  const {executeOwner}=await import('../src/web/owner-runner.js');
  const {listAuthorStatuses}=await import('../src/statuses/status-store.js');
  const tickets=new OwnerTickets();
  const {instance,revision}=agentChatSettings('Analyst');
  const change=tickets.take(tickets.offerWork(first.runtime,{
    action:'privacy.change',target:'Analyst',params:{instance,revision,action:'legacy'},requestId:'self',
  }))!;
  let notice=false;
  const services={commands:{executeBatch:async ({action,actionId,guard})=>{
    guard();
    notice=listAuthorStatuses(first.runtime.cid).some(row=>row.author.role==='Analyst'&&row.kind==='update');
    return [{action,actionId,roleId:'Analyst',state:'succeeded',conversation:'new'}];
  }}} as unknown as WebServices;
  expect(await executeOwner(services,change)).toMatchObject({state:'uncertain',application:'needs_recovery'});
  expect(notice).toBe(true);
});

it('uses the audited CLI caller’s own MCP endpoint when changing Assistant mode', async()=>{
  const {second,ready}=await provision();
  const {SupervisorOursTools}=await import(resolve('dist/application/supervisor-ours-tools.js'));
  const caller=await import(resolve('dist/fleet-caller.js'));
  const {member,state}=await ready('Assistant',agentId('Assistant') + '@'+'d'.repeat(64));
  const {writeMember}=await import('../src/supervisor/catalog.js');
  writeMember({...member,desired:'stopped',generation:undefined});
  const runtime=second.runtime;
  const socket=socketPath(join(runtime.dir,'.ours-bridge','g1.sock'));
  writeFileSync(join(runtime.dir,'.identity'),runtime.role);
  writeFileSync(second.descriptor,JSON.stringify({...runtime,socket,identity:runtime.role}));
  const endpoint=await startMcpEndpoint({socket,generation:1,capability:runtime.capability,
    runtime:{admit:async()=>()=>{}} as never,client:{} as never,identities:{list:async()=>['Reader']} as never,
    remoteDaemonFiles:true,managedRuntime:()=>runtime,
  });
  const resume=vi.fn(async ({action,actionId,guard})=>{
    guard();
    const next=await ready('Assistant',state.cid,2,state.instance);
    const {activateAgentChat}=await import('../src/assistant-chat/agent-scope.js');
    activateAgentChat(next.runtime,next.member);
    return [{action,actionId,roleId:'Assistant',state:'succeeded',conversation:'resumed'}];
  });
  const web=await startWebControlServer({onRevokeAll(){},
    onOwnerTicket:(ticket,signature,read)=>ownerTicket({commands:{executeBatch:resume}} as unknown as WebServices,ticket,signature,read)});
  caller.setVerifiedFleetCaller(runtime.role,runtime.dir);
  try{
    const tools=new SupervisorOursTools();
    expect(await tools.assistantChat('on','cli-one')).toMatchObject({state:'succeeded',code:'personal',application:'saved'});
    expect(await tools.assistantChat('legacy','cli-two')).toMatchObject({state:'succeeded',code:'legacy',application:'saved'});
    writeMember(member);
    resume.mockRejectedValueOnce(Error('lost receipt'));
    const pending=await tools.assistantChat('on','cli-first-attempt');
    expect(pending).toMatchObject({state:'uncertain',application:'needs_recovery'});
    expect(await tools.assistantChat('on','cli-reapply')).toMatchObject({
      state:'succeeded',application:'applied',conversation:'resumed',revision:pending.revision,
    });
    expect(await tools.assistantChat('on','cli-already')).toMatchObject({
      state:'succeeded',application:'applied',revision:pending.revision,
    });
    expect(resume).toHaveBeenCalledTimes(2);
    caller.setVerifiedFleetCaller(runtime.role,agentDir('Reader',true));
    await expect(tools.assistantChat('on','cli-three')).rejects.toMatchObject({code:'forbidden'});
  }finally{await web.close();await endpoint.close();}
},30000);
