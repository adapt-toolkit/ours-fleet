import {afterEach,beforeEach,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeConversation} from '../../src/application/native-conversation.js';
import {findStatus,permissionStatusId} from '../../src/statuses/status-store.js';

const cid='session-abc@'+'f'.repeat(64);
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
