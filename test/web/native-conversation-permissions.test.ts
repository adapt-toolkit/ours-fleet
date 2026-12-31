import { agentId } from '../fixtures/agent-id.mjs';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeConversation} from '../../src/application/native-conversation.js';
import {findStatus,permissionStatusId} from '../../src/statuses/status-store.js';

const cid=agentId('session-abc') + '@'+'f'.repeat(64);
let previous:string|undefined,root:string,directory:string;
beforeEach(()=>{previous=process.env.OURS_FLEET_HOME;root=mkdtempSync(join(tmpdir(),'native-perm-'));process.env.OURS_FLEET_HOME=root;directory=mkdtempSync(join(root,'conv-'));});
afterEach(()=>{if(previous===undefined)delete process.env.OURS_FLEET_HOME;else process.env.OURS_FLEET_HOME=previous;rmSync(root,{recursive:true,force:true});});
let hosted=true;
const conversation=()=>new NativeConversation({id:'session-abc',cid,harness:'claude',activationGeneration:'0b6f6a0e-5f5e-4a57-9d3b-2c1f7e9c1a11',directory,
 connected:()=>true,permissionStatuses:true,permissionsHosted:()=>hosted,
 native:{read:async()=>({status:'busy',messages:[],queued:[],finished:[]}),submit:async()=>{}}});

it('puts a hosted tool approval to the App as an exact card and applies the App answer once',async()=>{
 const c=conversation();
 try{
  expect((await c.describe()).features).toContain('permissions');
  const generation=(await c.conversationPage({limit:1000})).snapshot.sessionGeneration;
  expect(generation).toBe(`native-conversation:${cid}:0b6f6a0e-5f5e-4a57-9d3b-2c1f7e9c1a11`);
  const abort=new AbortController();
  const answer=c.requestPermission({toolUseID:'toolu_01ABC',toolName:'Write',title:'Claude wants to write notes.txt',signal:abort.signal});
  let page=await c.conversationPage({limit:1000});
  expect(page.snapshot).toMatchObject({readiness:'awaiting_permission',pendingPermissionIds:['claude-toolu_01ABC'],
   pendingPermissions:[{permissionId:'claude-toolu_01ABC',toolCallId:'toolu_01ABC',title:'Claude wants to write notes.txt',
    options:[{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}]}]});
  // The feed card: opaque compact ID, full live generation in its payload (what the App compares and sends back).
  const statusId=permissionStatusId(cid,generation,'claude-toolu_01ABC');
  expect(statusId).toMatch(/^permission:[^:]+@[0-9a-f]{64}:g-[0-9a-f]{40}:claude-toolu_01ABC$/i);
  expect(findStatus(statusId)).toMatchObject({kind:'permission',state:'active',author:{role:'session-abc'},
   permission:{session_generation:generation,permission_id:'claude-toolu_01ABC',tool_call_id:'toolu_01ABC'}});
  // Another generation, an unknown option or an unknown request is refused and changes nothing.
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_01ABC',optionId:'allow_once',sessionGeneration:'native-conversation:other'})).rejects.toMatchObject({code:'stale_state'});
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_01ABC',optionId:'allow_always',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_OTHER',optionId:'allow_once',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  expect(await c.respondPermissionV2({commandId:'cmd-1',permissionId:'claude-toolu_01ABC',optionId:'allow_once',sessionGeneration:generation})).toEqual({accepted:true,commandId:'cmd-1'});
  expect(await answer).toBe('allow');
  // Answered once: a second answer is stale, the card is closed with the manual outcome.
  await expect(c.respondPermissionV2({commandId:'cmd-2',permissionId:'claude-toolu_01ABC',optionId:'reject_once',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  page=await c.conversationPage({limit:1000});
  expect(page.snapshot).toMatchObject({pendingPermissionIds:[],pendingPermissions:[]});
  expect(page.events.filter(e=>e.kind.startsWith('permission.')).map(e=>[e.kind,(e.payload as any).decision])).toEqual([['permission.requested',undefined],['permission.resolved','allowed']]);
  expect(findStatus(statusId)).toMatchObject({state:'closed',permission:{resolution:{decision:'allowed',decision_source:'manual',option_id:'allow_once'}}});
  // Deny from the App.
  const denied=c.requestPermission({toolUseID:'toolu_02',toolName:'Bash',signal:abort.signal});
  await c.respondPermissionV2({commandId:'cmd-3',permissionId:'claude-toolu_02',optionId:'reject_once',sessionGeneration:generation});
  expect(await denied).toBe('deny');
  expect(findStatus(permissionStatusId(cid,generation,'claude-toolu_02'))).toMatchObject({state:'closed',permission:{resolution:{decision:'denied'}}});
 }finally{c.close();}
});

it('ends an ask the runtime aborted, or that outlived its runtime, without claiming an outcome',async()=>{
 let c=conversation();
 const generation=(await c.conversationPage({limit:1000})).snapshot.sessionGeneration;
 const abort=new AbortController();
 const aborted=c.requestPermission({toolUseID:'toolu_A',toolName:'Write',signal:abort.signal});
 abort.abort();
 expect(await aborted).toBe('deny');
 expect(findStatus(permissionStatusId(cid,generation,'claude-toolu_A'))).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic'}}});
 await expect(c.respondPermissionV2({commandId:'late',permissionId:'claude-toolu_A',optionId:'allow_once',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
 // Closing the conversation ends a still pending ask.
 const closing=c.requestPermission({toolUseID:'toolu_B',toolName:'Write',signal:new AbortController().signal});
 c.close();
 expect(await closing).toBe('deny');
 // A request journaled by a process that is gone (no in-memory ask) is ended when the conversation reopens.
 c=conversation();
 try{
  const page=await c.conversationPage({limit:1000});
  expect(page.snapshot.pendingPermissionIds).toEqual([]);
  const resolved=page.events.filter(e=>e.kind==='permission.resolved').map(e=>e.permissionId);
  expect(resolved.sort()).toEqual(['claude-toolu_A','claude-toolu_B']);
  expect(findStatus(permissionStatusId(cid,generation,'claude-toolu_B'))).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled'}}});
  // A conversation whose runtime is not hosted does not advertise App approvals.
  hosted=false;expect((await c.describe()).features).not.toContain('permissions');hosted=true;
 }finally{c.close();}
});

it('titles an ask by the tool and its target when Claude sends no prompt sentence',async()=>{
 const {permissionTitle}=await import('../../src/harness/native-claude-sdk.js');
 expect(permissionTitle('Write',{file_path:'/w/a.txt',content:'secret body'})).toBe('Claude wants to use Write: /w/a.txt');
 expect(permissionTitle('Bash',{command:'npm   test\n--watch'})).toBe('Claude wants to use Bash: npm test --watch');
 expect(permissionTitle('mcp__ours__send_message',{contact:'x',text:'hello'})).toBe('Claude wants to use mcp__ours__send_message');
 expect(permissionTitle('Bash',{command:'x'.repeat(500)})).toHaveLength(300);
});

it('shows a terminal ask read-only by its exact tool id and retires it when Claude runs or drops the call',async()=>{
 hosted=false;
 const snapshot:any={status:'waiting',messages:[],queued:[],finished:[],permissions:{asks:[],outcomes:[]}};
 const make=()=>new NativeConversation({id:'session-abc',cid,harness:'claude',activationGeneration:'0b6f6a0e-5f5e-4a57-9d3b-2c1f7e9c1a11',directory,
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>false,native:{read:async()=>snapshot,submit:async()=>{}}});
 let c=make();
 try{
  expect((await c.describe()).features).not.toContain('permissions');
  snapshot.permissions.asks=[{toolUseId:'toolu_R1',tool:'Read',title:'Claude wants to use Read: /w/a',at:1},{toolUseId:'toolu_R2',tool:'Read',title:'Claude wants to use Read: /w/a',at:2}];
  let page=await c.conversationPage({limit:1000});
  const generation=page.snapshot.sessionGeneration;
  expect(page.snapshot).toMatchObject({readiness:'awaiting_permission',pendingPermissionIds:['claude-toolu_R1','claude-toolu_R2']});
  expect(page.snapshot.pendingPermissions[0]).toEqual({permissionId:'claude-toolu_R1',toolCallId:'toolu_R1',options:[],
   title:'Claude wants to use Read: /w/a (approve or deny it in the Claude terminal; the App cannot answer it)'});
  const card=(id:string)=>findStatus(permissionStatusId(cid,generation,`claude-${id}`));
  expect(card('toolu_R1')).toMatchObject({state:'active',permission:{session_generation:generation,permission_id:'claude-toolu_R1',tool_call_id:'toolu_R1',options:[]}});
  // The App cannot answer a terminal ask, with any option.
  for(const optionId of ['allow_once','reject_once'])
   await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_R1',optionId,sessionGeneration:generation})).rejects.toMatchObject({code:'capability_unavailable'});
  // Journaled once, however often it is reported.
  await c.conversationPage({limit:1000});
  // R1 ran (approved in the terminal); R2 left without running: no verdict is claimed for it.
  snapshot.permissions={asks:[],outcomes:[{toolUseId:'toolu_R1',outcome:'approved'},{toolUseId:'toolu_R2',outcome:'ended'}]};
  page=await c.conversationPage({limit:1000});
  expect(page.snapshot.pendingPermissionIds).toEqual([]);
  expect(page.events.filter(e=>e.kind.startsWith('permission.')).map(e=>[e.kind,e.permissionId,(e.payload as any).decision])).toEqual([
   ['permission.requested','claude-toolu_R1',undefined],['permission.requested','claude-toolu_R2',undefined],
   ['permission.resolved','claude-toolu_R1','allowed'],['permission.resolved','claude-toolu_R2','cancelled']]);
  expect(card('toolu_R1')).toMatchObject({state:'closed',permission:{resolution:{decision:'allowed',decision_source:'manual',reason:'approved in the Claude terminal'}}});
  expect(card('toolu_R2')).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic'}}});
  // A pending terminal ask survives a Fleet restart (the live report decides), and the participant leaving retires it.
  snapshot.permissions={asks:[{toolUseId:'toolu_W',tool:'Write',title:'Claude wants to use Write: /w/b',at:3}],outcomes:snapshot.permissions.outcomes};
  await c.conversationPage({limit:1000});
  c.close();c=make();
  expect(c.hasObservedAsks()).toBe(true);
  expect(card('toolu_W')).toMatchObject({state:'active'});
  c.close(true);
  expect(card('toolu_W')).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic'}}});
  c=make();
  expect(c.hasObservedAsks()).toBe(false);
 }finally{c.close();hosted=true;}
});

it('ends a card left open by an abruptly ended Fleet once the same identity opens a new generation, without a verdict',async()=>{
 const {endEarlierNativePermissions}=await import('../../src/application/native-conversation.js');
 // The first runtime's conversation is abandoned mid-ask, as when Fleet is killed: nothing cancels or closes it.
 const crashed=new NativeConversation({id:'session-abc',cid,harness:'claude',activationGeneration:'gen-one',directory:join(root,'gen-one'),
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>true,native:{read:async()=>({status:'idle',messages:[],queued:[],finished:[]}),submit:async()=>{}}});
 void crashed.requestPermission({toolUseID:'toolu_before_crash',toolName:'Write',signal:new AbortController().signal});
 const old=permissionStatusId(cid,`native-conversation:${cid}:gen-one`,'claude-toolu_before_crash');
 expect(findStatus(old)).toMatchObject({state:'active'});
 // Another identity's open card is untouched by this identity's new generation.
 const otherCid=agentId('session-xyz') + '@'+'e'.repeat(64);
 const {recordPermissionRequest}=await import('../../src/statuses/status-store.js');
 recordPermissionRequest({identityCid:otherCid,role:'session-xyz'},{sessionGeneration:`native-conversation:${otherCid}:gen-x`,permissionId:'claude-toolu_other',options:[{optionId:'allow_once',name:'Allow',kind:'allow_once'}],requestedAt:new Date().toISOString()});
 const c=new NativeConversation({id:'session-abc',cid,harness:'claude',activationGeneration:'gen-two',directory:join(root,'gen-two'),
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>true,native:{read:async()=>({status:'idle',messages:[],queued:[],finished:[]}),submit:async()=>{}}});
 try{
  expect(findStatus(old)).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic'}}});
  expect(findStatus(permissionStatusId(otherCid,`native-conversation:${otherCid}:gen-x`,'claude-toolu_other'))).toMatchObject({state:'active'});
  // The live generation's own open cards are kept.
  const live=c.requestPermission({toolUseID:'toolu_live',toolName:'Read',signal:new AbortController().signal});
  const liveId=permissionStatusId(cid,`native-conversation:${cid}:gen-two`,'claude-toolu_live');
  await c.conversationPage({limit:1});
  endEarlierNativePermissions(cid,`native-conversation:${cid}:gen-two`);
  expect(findStatus(liveId)).toMatchObject({state:'active'});
  c.close();await live;
 }finally{c.close();}
});

it('the runtime sweep ends only cards nothing can answer or observe any more',async()=>{
 const {NativeConversations}=await import('../../src/application/native-conversations.js');
 const {recordPermissionRequest}=await import('../../src/statuses/status-store.js');
 const allow=[{optionId:'allow_once',name:'Allow',kind:'allow_once'}];
 const live=`native-conversation:${cid}:gen-live`,ended=`native-conversation:${cid}:gen-old`;
 const at=new Date().toISOString();
 const ask=(generation:string,permissionId:string,options:any[])=>{recordPermissionRequest({identityCid:cid,role:'session-abc'},{sessionGeneration:generation,permissionId,options,requestedAt:at});return permissionStatusId(cid,generation,permissionId);};
 const endedGen=ask(ended,'claude-toolu_old',allow);
 const orphanHosted=ask(live,'claude-toolu_orphan',allow);
 const waitingHosted=ask(live,'claude-toolu_waiting',allow);
 const observed=ask(live,'claude-toolu_terminal',[]);
 const managed=permissionStatusId(cid,'managed-generation','perm-1');
 recordPermissionRequest({identityCid:cid,role:'dev-1'},{sessionGeneration:'managed-generation',permissionId:'perm-1',options:allow,requestedAt:at});
 const native=new NativeConversations() as any;
 native.registry={list:()=>[{harness:'claude',name:'session-abc',cid,generation:'gen-live',nativeId:'n',lastSeen:0}]};
 native.sessions.set('session-abc',{key:'k',session:{hasPendingAsk:(id:string)=>id==='claude-toolu_waiting',close(){}}});
 native.retireEndedPermissions();
 expect(findStatus(endedGen)).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic'}}});
 expect(findStatus(orphanHosted)).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled'}}});
 expect(findStatus(waitingHosted)).toMatchObject({state:'active'});
 expect(findStatus(observed)).toMatchObject({state:'active'});
 expect(findStatus(managed)).toMatchObject({state:'active'});
});

it('a closed terminal-only card leaves the eligible feed and stays in the audit feed; other automatic endings keep their semantics',async()=>{
 const {listFeed}=await import('../../src/statuses/status-feed.js');
 const {recordPermissionRequest,recordPermissionResolution}=await import('../../src/statuses/status-store.js');
 const allow=[{optionId:'allow_once',name:'Allow',kind:'allow_once'}],at=new Date().toISOString();
 const native=`native-conversation:${cid}:gen-live`;
 const card=(generation:string,permissionId:string,options:any[],decision:'cancelled'|'allowed',source:'automatic'|'manual')=>{
  recordPermissionRequest({identityCid:cid,role:'session-abc'},{sessionGeneration:generation,permissionId,options,requestedAt:at});
  recordPermissionResolution(cid,{sessionGeneration:generation,permissionId,decision,decisionSource:source,reason:'r',at});
  return permissionStatusId(cid,generation,permissionId);
 };
 const terminalRefused=card(native,'claude-toolu_esc',[],'cancelled','automatic');
 const terminalApproved=card(native,'claude-toolu_yes',[],'allowed','manual');
 const hostedEnded=card(native,'claude-toolu_hosted',allow,'cancelled','automatic');
 const managedEnded=card('managed-generation','perm-1',allow,'cancelled','automatic');
 const managedEmpty=card('managed-generation','perm-2',[],'cancelled','automatic');
 const ids=(eligible:boolean)=>listFeed({kind:'agent',identityCid:cid},{eligible,limit:100}).items.map(i=>i.status_id);
 // Nothing to do for the Owner: the terminal already decided it (or it ended there).
 expect(ids(true)).not.toContain(terminalRefused);
 expect(ids(true)).not.toContain(terminalApproved);
 // Unchanged: other automatic endings still surface until the Owner sees them.
 expect(ids(true)).toEqual(expect.arrayContaining([hostedEnded,managedEnded,managedEmpty]));
 // The audit record is retained.
 expect(ids(false)).toEqual(expect.arrayContaining([terminalRefused,terminalApproved,hostedEnded,managedEnded,managedEmpty]));
 expect(findStatus(terminalRefused)).toMatchObject({state:'closed',permission:{options:[],resolution:{decision:'cancelled',decision_source:'automatic'}}});
});

it('the production refresh still ends terminal cards after the Claude process is gone (stale report, row still listed)',async()=>{
 const {NativeConversations}=await import('../../src/application/native-conversations.js');
 const native=new NativeConversations() as any;
 let observing=true,activity='waiting';
 native.registry={list:()=>[{harness:'claude',name:'session-abc',cid,generation:'g',nativeId:'n',lastSeen:Date.now()}],
  participant:()=>({nativeId:'n',harness:'claude',cid,generation:'g'}),claudeInputAvailable:()=>observing,
  claudeActivity:()=>activity,claudePermissionsObserved:()=>observing,claudePermissionsAnswered:()=>false,
  claudeInterruptAvailable:()=>false,claudeFinishAvailable:()=>false,claudeClient:()=>undefined};
 const synced:string[]=[];let showing=false;
 const session={hasObservedAsks:()=>showing,sync:async()=>{synced.push('sync');showing=false;},close(){}};
 native.sessions.set('session-abc',{key:'k',session});
 native.session=async()=>session;
 // A live report with a waiting ask is synchronized.
 await native.refreshPermissions();expect(synced).toEqual(['sync']);
 // The Claude process was killed with its card shown: the report is stale, nothing is waiting any more.
 showing=true;observing=false;activity='unknown';
 await native.refreshPermissions();expect(synced).toEqual(['sync','sync']);
 // Nothing shown and nothing reported: no work.
 await native.refreshPermissions();expect(synced).toEqual(['sync','sync']);
});

it('an ordinary terminal ask the plugin holds is answerable once from the App, delivered to that exact request',async()=>{
 const snapshot:any={status:'waiting',messages:[],queued:[],finished:[],permissions:{asks:[],outcomes:[],answers:true}};
 const decided:Array<[string,string]>=[];
 let refuse=false;
 const c=new NativeConversation({id:'session-abc',cid,harness:'claude',activationGeneration:'0b6f6a0e-5f5e-4a57-9d3b-2c1f7e9c1a11',directory,
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>false,
  native:{read:async()=>snapshot,submit:async()=>{},decide:async(id,decision)=>{
   if(refuse)throw Object.assign(new Error('This request was already answered.'),{code:'stale_state'});decided.push([id,decision]);}}});
 try{
  snapshot.permissions.asks=[{toolUseId:'toolu_H1',tool:'Write',title:'Claude wants to use Write: /w/a',at:1,answerable:true},
   {toolUseId:'toolu_T1',tool:'Bash',title:'Claude wants to use Bash: ls',at:2}];
  let page=await c.conversationPage({limit:1000});
  const generation=page.snapshot.sessionGeneration;
  // The session's plugin answers asks, so the conversation offers App permissions.
  expect((await c.describe()).features).toContain('permissions');
  expect(page.snapshot.pendingPermissions).toEqual([
   {permissionId:'claude-toolu_H1',toolCallId:'toolu_H1',title:'Claude wants to use Write: /w/a',
    options:[{optionId:'allow_once',name:'Allow once',kind:'allow_once'},{optionId:'reject_once',name:'Deny',kind:'reject_once'}]},
   {permissionId:'claude-toolu_T1',toolCallId:'toolu_T1',options:[],
    title:'Claude wants to use Bash: ls (approve or deny it in the Claude terminal; the App cannot answer it)'}]);
  // A non-held ask, another generation or an unknown option is refused and nothing is delivered.
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_T1',optionId:'allow_once',sessionGeneration:generation})).rejects.toMatchObject({code:'capability_unavailable'});
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_H1',optionId:'allow_once',sessionGeneration:'native-conversation:other'})).rejects.toMatchObject({code:'stale_state'});
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_H1',optionId:'allow_always',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  expect(decided).toEqual([]);
  // One App answer is delivered for that exact request; a second is refused. Followers are told at once that the
  // answer is recorded (accepted, not applied): the request stays pending, carrying the recorded option.
  const states:any[]=[];
  const follow=c.observeConversation(state=>states.push(state));
  expect(await c.respondPermissionV2({commandId:'cmd-1',permissionId:'claude-toolu_H1',optionId:'allow_once',sessionGeneration:generation})).toEqual({accepted:true,commandId:'cmd-1'});
  follow.unsubscribe();
  expect(decided).toEqual([['toolu_H1','allow']]);
  expect(states.at(-1)?.pendingPermissions.find((p:any)=>p.permissionId==='claude-toolu_H1')).toMatchObject({answered:{optionId:'allow_once'}});
  expect(states.at(-1)?.pendingPermissions.find((p:any)=>p.permissionId==='claude-toolu_T1')?.answered).toBeUndefined();
  expect(c.conversationSnapshot().pendingPermissionIds).toContain('claude-toolu_H1');
  await expect(c.respondPermissionV2({commandId:'cmd-2',permissionId:'claude-toolu_H1',optionId:'reject_once',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  // Claude ran it: the outcome names the App.
  snapshot.permissions={asks:[snapshot.permissions.asks[1]],outcomes:[{toolUseId:'toolu_H1',outcome:'approved',decidedBy:'app'}],answers:true};
  page=await c.conversationPage({limit:1000});
  const card=(id:string)=>findStatus(permissionStatusId(cid,generation,`claude-${id}`));
  expect(card('toolu_H1')).toMatchObject({state:'closed',permission:{resolution:{decision:'allowed',decision_source:'manual',option_id:'allow_once',reason:'allowed once in Ours App'}}});
  // Infrastructure faults never close an answerable card: a reconnecting waiter, an ask momentarily reported without
  // answerable, and a stale report (plugin not refreshing) all leave it pending with its Allow/Deny.
  snapshot.permissions.asks=[{toolUseId:'toolu_H2',tool:'Write',title:'Claude wants to use Write: /w/b',at:3,answerable:true}];
  await c.conversationPage({limit:1000});
  snapshot.permissions.asks=[{toolUseId:'toolu_H2',tool:'Write',title:'Claude wants to use Write: /w/b',at:3,answerable:true,reconnecting:true}];
  page=await c.conversationPage({limit:1000});
  // Claude's waiter is reconnecting: still answerable (recorded now, applied once it runs again).
  expect(page.snapshot.pendingPermissions[0]).toMatchObject({permissionId:'claude-toolu_H2',availability:'reconnecting'});
  snapshot.permissions.asks=[{toolUseId:'toolu_H2',tool:'Write',title:'Claude wants to use Write: /w/b',at:3}];
  await c.conversationPage({limit:1000});
  snapshot.permissions={asks:[],outcomes:snapshot.permissions.outcomes,stale:true};
  page=await c.conversationPage({limit:1000});
  expect(card('toolu_H2')).toMatchObject({state:'active'});
  // The App is told how it can answer now: unreachable while the report is stale.
  expect(page.snapshot.pendingPermissions[0]).toMatchObject({permissionId:'claude-toolu_H2',availability:'unreachable'});
  expect(page.snapshot.pendingPermissions).toEqual([expect.objectContaining({permissionId:'claude-toolu_H2',options:expect.arrayContaining([expect.objectContaining({optionId:'allow_once'})])})]);
  // The App can retry while it is unreachable: the refusal is retryable and the card stays answerable.
  refuse=true;
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_H2',optionId:'allow_once',sessionGeneration:generation})).rejects.toBeDefined();
  refuse=false;
  expect(c.hasPendingAsk('claude-toolu_H2')).toBe(true);
  // The person chose Claude's own prompt: the answerable card is closed durably as their choice, and a separate
  // read-only card takes over; neither can be answered from the App any more.
  snapshot.permissions={asks:[{toolUseId:'toolu_H2',tool:'Write',title:'Claude wants to use Write: /w/b',at:3,handedBack:'person'}],outcomes:snapshot.permissions.outcomes,answers:true};
  page=await c.conversationPage({limit:1000});
  expect(card('toolu_H2')).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'manual',
   reason:"you chose to let Claude decide; this session's own permission settings apply in the Claude terminal"}}});
  expect(page.snapshot.pendingPermissions).toEqual([{permissionId:'claude-toolu_H2.terminal',toolCallId:'toolu_H2',options:[],
   title:'Claude wants to use Write: /w/b (approve or deny it in the Claude terminal; the App cannot answer it)'}]);
  for(const permissionId of ['claude-toolu_H2','claude-toolu_H2.terminal'])
   await expect(c.respondPermissionV2({commandId:'x',permissionId,optionId:'allow_once',sessionGeneration:generation})).rejects.toBeDefined();
  // Decided (by the App or the pane) but not yet run is not a hand-back.
  snapshot.permissions.asks=[{toolUseId:'toolu_H2',tool:'Write',title:'Claude wants to use Write: /w/b',at:3},{toolUseId:'toolu_H3',tool:'Write',title:'Claude wants to use Write: /w/c',at:4,answerable:true},{toolUseId:'toolu_H4',tool:'Write',title:'Claude wants to use Write: /w/d',at:5,answerable:true}];
  await c.conversationPage({limit:1000});
  snapshot.permissions.asks=[{toolUseId:'toolu_H2',tool:'Write',title:'Claude wants to use Write: /w/b',at:3},{toolUseId:'toolu_H3',tool:'Write',title:'Claude wants to use Write: /w/c',at:4,answerable:true},{toolUseId:'toolu_H4',tool:'Write',title:'Claude wants to use Write: /w/d',at:5,decided:'terminal'}];
  page=await c.conversationPage({limit:1000});
  expect(page.snapshot.pendingPermissionIds).toEqual(['claude-toolu_H2.terminal','claude-toolu_H3','claude-toolu_H4']);
  snapshot.permissions.asks=[{toolUseId:'toolu_H3',tool:'Write',title:'Claude wants to use Write: /w/c',at:4,answerable:true}];
  await c.conversationPage({limit:1000});
  refuse=true;
  await expect(c.respondPermissionV2({commandId:'x',permissionId:'claude-toolu_H3',optionId:'reject_once',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  // The session switched to auto mode while an ask was held: the card closes as returned by the mode (not the person's
  // choice, nothing allowed), and no read-only terminal card follows, since auto mode now decides by itself.
  const h3={toolUseId:'toolu_H3',tool:'Write',title:'Claude wants to use Write: /w/c',at:4,answerable:true as const};
  snapshot.permissions.asks=[h3,{toolUseId:'toolu_H5',tool:'Write',title:'Claude wants to use Write: /w/e',at:6,answerable:true}];
  await c.conversationPage({limit:1000});
  snapshot.permissions.asks=[h3,{toolUseId:'toolu_H5',tool:'Write',title:'Claude wants to use Write: /w/e',at:6,handedBack:'mode'}];
  page=await c.conversationPage({limit:1000});
  expect(card('toolu_H5')).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic',
   reason:'this session switched to a mode where Claude decides by itself, such as auto mode; nothing was allowed from Ours'}}});
  expect(page.snapshot.pendingPermissionIds).toEqual(['claude-toolu_H3']);
  expect(findStatus(permissionStatusId(cid,generation,'claude-toolu_H5.terminal'))).toBeUndefined();
  // First seen already returned by the mode (a first report coalesced with the switch, or a reconnect): no card at all.
  snapshot.permissions.asks=[h3,{toolUseId:'toolu_H7',tool:'Write',title:'Claude wants to use Write: /w/g',at:8,handedBack:'mode'}];
  page=await c.conversationPage({limit:1000});
  expect(page.snapshot.pendingPermissionIds).toEqual(['claude-toolu_H3']);
  for(const id of ['claude-toolu_H7','claude-toolu_H7.terminal'])expect(findStatus(permissionStatusId(cid,generation,id))).toBeUndefined();
  // A request whose App answer cannot be tied to what Claude applied (identical prompts in auto mode) closes as
  // unattributed: never as the App's decision.
  snapshot.permissions.asks=[{toolUseId:'toolu_H3',tool:'Write',title:'Claude wants to use Write: /w/c',at:4,answerable:true},{toolUseId:'perm-6-abc',tool:'Write',title:'Claude wants to use Write: /w/f',at:7,answerable:true}];
  await c.conversationPage({limit:1000});
  snapshot.permissions={asks:[{toolUseId:'toolu_H3',tool:'Write',title:'Claude wants to use Write: /w/c',at:4,answerable:true}],outcomes:[...snapshot.permissions.outcomes,{toolUseId:'perm-6-abc',outcome:'ended',unattributed:true}],answers:true};
  await c.conversationPage({limit:1000});
  expect(card('perm-6-abc')).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic',
   reason:"Claude settled the request after the App's decision was sent; Ours can't confirm whose answer Claude applied"}}});
  // Denied in the terminal pane, and requests that ended without a decision.
  snapshot.permissions={asks:[],outcomes:[{toolUseId:'toolu_H3',outcome:'denied',decidedBy:'terminal'},{toolUseId:'toolu_H2',outcome:'ended'},
   {toolUseId:'toolu_T1',outcome:'ended'},{toolUseId:'toolu_H4',outcome:'denied',decidedBy:'terminal'}],answers:true};
  page=await c.conversationPage({limit:1000});
  expect(page.snapshot.pendingPermissionIds).toEqual([]);
  expect(card('toolu_H3')).toMatchObject({state:'closed',permission:{resolution:{decision:'denied',decision_source:'manual',reason:'denied in the Claude terminal'}}});
  expect(findStatus(permissionStatusId(cid,generation,'claude-toolu_H2.terminal'))).toMatchObject({state:'closed',permission:{resolution:{decision:'cancelled',decision_source:'automatic'}}});
 }finally{c.close();}
});
