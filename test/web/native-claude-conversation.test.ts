import { agentId } from '../fixtures/agent-id.mjs';
import {expect,it} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {permissionOfferKey} from '../../src/session/native-requests.js';
import {NativeClaudeConversation} from '../../src/application/native-claude-conversation.js';
import {NativeConversation} from '../../src/application/native-conversation.js';
import {readCodexHistory} from '../../src/native-codex-history.js';
it('reads only visible native Claude text, claims input once, and rejects withdrawn grants',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'claude-bridge-')),id='native-session',path=join(dir,id+'.jsonl');let connected=true;
 const bridge=new NativeClaudeConversation(join(dir,'bridge'),id,()=>{if(!connected)throw Error('withdrawn');});
 const state={transcriptPath:path,lastMessageId:'a',status:'idle' as const,ready:true,correlations:{u:'command'},finished:[],at:Date.now()};
 try{
 writeFileSync(path,[{type:'user',sessionId:id,uuid:'u',message:{content:'hello'}},{type:'assistant',sessionId:id,uuid:'a',message:{content:[{type:'thinking',thinking:'secret'},{type:'text',text:'world'}]}},{type:'user',sessionId:'other',uuid:'foreign',message:{content:'not ours'}}].map(x=>JSON.stringify(x)).join('\n')+'\n');
 await bridge.pulse(state);await bridge.submit('new prompt','two');
 expect((await bridge.pulse(state)).command).toMatchObject({text:'new prompt',clientId:'two'});
 expect((await bridge.pulse(state)).command).toBeUndefined();
 await bridge.submit('first prompt','first');await bridge.submit('second prompt','second');
 expect((await bridge.pulse(state)).command?.clientId).toBe('first');
 expect((await bridge.pulse(state)).command?.clientId).toBe('second');
 expect((await bridge.read()).messages).toEqual([{id:'u',role:'user',text:'hello',clientId:'command'},{id:'a',role:'assistant',text:'world'}]);
 connected=false;await expect(bridge.submit('bad','three')).rejects.toThrow('withdrawn');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
it('reads Codex item envelopes and actual completion without exposing reasoning or duplicate API rows',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'codex-history-')),path=join(dir,'history.jsonl');
 try{
 const rows=[{type:'session_meta',payload:{id:'thread'}},{type:'event_msg',payload:{type:'item_completed',thread_id:'thread',turn_id:'turn',item:{type:'UserMessage',id:'u',client_id:'command',content:[{type:'text',text:'hello'}]}}},{type:'response_item',payload:{type:'message',role:'user',content:'duplicate'}},{type:'event_msg',payload:{type:'item_completed',thread_id:'thread',turn_id:'turn',item:{type:'Reasoning',id:'hidden',text:'secret'}}},{type:'event_msg',payload:{type:'task_complete',turn_id:'turn'}}];
 writeFileSync(path,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
 expect(await readCodexHistory(path,'thread')).toEqual({messages:[{id:'u',role:'user',text:'hello',clientId:'command'}],finished:[{clientId:'command',outcome:'completed'}]});
 await expect(readCodexHistory(path,'wrong')).rejects.toThrow('identity mismatch');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
it('does not expose a PWA echo before its correlation pulse',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'claude-pulse-race-')),id='session',path=join(dir,id+'.jsonl');
 const bridge=new NativeClaudeConversation(join(dir,'bridge'),id,()=>{});
 const row=(uuid:string,text:string)=>({uuid,sessionId:id,type:'user',message:{content:text}});
 try{
 writeFileSync(path,[row('old','terminal'),row('new','PWA')].map(r=>JSON.stringify(r)).join('\n')+'\n');
 const state={transcriptPath:path,lastMessageId:'old',status:'idle' as const,ready:false,correlations:{},finished:[],at:Date.now()};
 await bridge.pulse(state);expect((await bridge.read()).messages.map(m=>m.id)).toEqual(['old']);
 await bridge.pulse({...state,lastMessageId:'new',correlations:{new:'command'}});
 expect((await bridge.read()).messages.at(-1)).toMatchObject({id:'new',clientId:'command'});
 await bridge.pulse({...state,lastMessageId:'new'});
 expect((await bridge.read()).messages.at(-1)).toMatchObject({clientId:'command'});
 }finally{rmSync(dir,{recursive:true,force:true});}
});
it('reads an existing session without the new plugin, but refuses native input until it loads',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'claude-legacy-')),id='6c28988d-2921-436b-904d-a6213861bae4';
 const {mkdirSync}=await import('node:fs');const projects=join(dir,'projects'),project=join(projects,'project');mkdirSync(project,{recursive:true});
 const path=join(project,id+'.jsonl');
 const bridge=new NativeClaudeConversation(join(dir,'bridge'),id,()=>{},projects);
 try{
 writeFileSync(path,JSON.stringify({sessionId:id,uuid:'u',type:'user',message:{content:'existing conversation'}})+'\n');
 expect((await bridge.read()).messages).toEqual([{id:'u',role:'user',text:'existing conversation'}]);
 await expect(bridge.submit('new input','one')).rejects.toMatchObject({code:'capability_unavailable'});
 }finally{rmSync(dir,{recursive:true,force:true});}
});

it('accepts App input while the plugin watcher heartbeat is fresh, without a recent state exchange',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'claude-alive-')),id='native-session',bridgeDir=join(dir,'bridge');
 const bridge=new NativeClaudeConversation(bridgeDir,id,()=>{});
 try{
  await bridge.pulse({transcriptPath:join(dir,id+'.jsonl'),lastMessageId:null,status:'idle',ready:false,correlations:{},finished:[],at:0});
  // The event-driven plugin exchanges state only on session events, so state.json can be old while idle.
  const statePath=join(bridgeDir,'state.json'),state=JSON.parse(readFileSync(statePath,'utf8'));
  writeFileSync(statePath,JSON.stringify({...state,at:Date.now()-60_000}));
  await expect(bridge.submit('no plugin','one')).rejects.toMatchObject({code:'capability_unavailable'});
  writeFileSync(join(bridgeDir,'alive.json'),JSON.stringify({pid:1,at:Date.now()}));
  await bridge.submit('plugin running','two');
  expect((await bridge.pulse({transcriptPath:join(dir,id+'.jsonl'),lastMessageId:null,status:'idle',ready:true,correlations:{},finished:[],at:0})).command).toMatchObject({clientId:'two'});
 }finally{rmSync(dir,{recursive:true,force:true});}
});

it('refuses a stale App generation after the same persistent identity resumes', async () => {
 const root = mkdtempSync(join(tmpdir(), 'claude-activation-'));
 const cid = agentId('kept') + '@' + 'a'.repeat(64);
 const make = (generation: string) => new NativeConversation({
  id: 'kept', cid, harness: 'claude', activationGeneration: generation, directory: join(root, generation),
  connected: () => true, native: {
   read: async () => ({ status: 'idle', messages: [], queued: [] }),
   submit: async () => { throw Error('A stale request reached the native bridge'); },
  },
 });
 const original = make('first'), resumed = make('second');
 try {
  const expectedSessionGeneration = (await original.snapshot()).sessionId!;
  expect((await resumed.snapshot()).sessionId).not.toBe(expectedSessionGeneration);
  await expect(resumed.submitPromptV2({
   commandId: 'stale-command', text: 'Do not deliver', actorBrowserSession: 'app',
   source: 'owner_admin_console', expectedSessionGeneration,
  })).rejects.toMatchObject({ code: 'stale_state' });
 } finally { original.close(); resumed.close(); rmSync(root, { recursive: true, force: true }); }
});
it('rechecks the offered Claude rule when the plugin changes it between display and submission',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'claude-perm-')),id='native-session',path=join(dir,id+'.jsonl');
 const bridge=new NativeClaudeConversation(join(dir,'bridge'),id,()=>{});
 const ask={toolUseId:'toolu_1',tool:'Write',title:'Write',at:1,answerable:true as const,
   suggestions:[{type:'addRules' as const,items:['Write(notes)'],destination:'session' as const}]};
 const base={transcriptPath:path,lastMessageId:null,status:'waiting' as const,ready:false,correlations:{},finished:[],at:Date.now(),
   observesPermissions:true as const,answersPermissions:true as const,permissionOutcomes:[]};
 try {
  writeFileSync(path,'');
  await bridge.pulse({...base,permissions:[ask]});
  const shown=permissionOfferKey(ask);
  await bridge.pulse({...base,permissions:[{...ask,suggestions:[{...ask.suggestions[0],destination:'userSettings'}]}]});
  await expect(bridge.decide(ask.toolUseId,'allow',{suggestion:0},shown)).rejects.toMatchObject({code:'stale_state'});
  await expect(bridge.decide(ask.toolUseId,'deny',{},permissionOfferKey((await bridge.read()).permissions!.asks[0]))).resolves.toBeUndefined();
 } finally {rmSync(dir,{recursive:true,force:true});}
});

it('carries a valid plugin permission report, keeps outcomes, and names no live ask once the plugin stops refreshing',async()=>{
 const {validPermissionReport}=await import('../../src/application/native-claude-conversation.js');
 const dir=mkdtempSync(join(tmpdir(),'claude-perm-')),id='native-session',path=join(dir,id+'.jsonl');
 const bridge=new NativeClaudeConversation(join(dir,'bridge'),id,()=>{});
 const ask={toolUseId:'toolu_1',tool:'Write',title:'Claude wants to use Write: /w/a',at:1};
 const base={transcriptPath:path,lastMessageId:null,status:'waiting' as const,ready:false,correlations:{},finished:[],at:Date.now()};
 try{
  writeFileSync(path,'');
  expect(validPermissionReport({})).toBe(true);
  expect(validPermissionReport({observesPermissions:true,permissions:[ask],permissionOutcomes:[]})).toBe(true);
  for(const bad of [{observesPermissions:true,permissions:[{...ask,toolUseId:'../x'}],permissionOutcomes:[]},{observesPermissions:true,permissions:[ask],permissionOutcomes:[{toolUseId:'toolu_1',outcome:'allowed'}]},
   {observesPermissions:true,permissions:[{...ask,title:'x'.repeat(301)}],permissionOutcomes:[]},{permissions:[ask]}] as any[])expect(validPermissionReport(bad)).toBe(false);
  await bridge.pulse({...base,observesPermissions:true,permissions:[ask],permissionOutcomes:[{toolUseId:'toolu_0',outcome:'approved'}]});
  await bridge.pulse({...base,observesPermissions:true,permissions:[ask],permissionOutcomes:[]});
  expect((await bridge.read()).permissions).toEqual({asks:[ask],outcomes:[{toolUseId:'toolu_0',outcome:'approved'}]});
  // The plugin stopped refreshing (its session is gone): no ask is live any more.
  const state=JSON.parse(readFileSync(join(dir,'bridge','state.json'),'utf8'));state.at=Date.now()-60_000;writeFileSync(join(dir,'bridge','state.json'),JSON.stringify(state));
  expect((await bridge.read()).permissions?.asks).toEqual([]);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

it('binds native Feed output to a claimed command and retains quiet recency across activation', async () => {
 const dir=mkdtempSync(join(tmpdir(),'claude-feed-reply-'));
 const id='6c28988d-2921-436b-904d-a6213861bae4';
 const user='25a27121-4f4d-45d7-b185-27851ea2b252',answer='92e4cc28-e8df-44b3-bfeb-472cc4ade1de';
 const other='9d38db13-236c-4822-a9ef-2a80ef077008';
 const normalUser='96a58c64-680c-4cc2-8cd2-83d0b914628b';
 const path=join(dir,id+'.jsonl'),projection=join(dir,'projections',id+'.json');
 const bridge=(generation:string)=>new NativeClaudeConversation(join(dir,generation),id,()=>{},dir,undefined,undefined,projection);
 const first=bridge('first');
 const before='2026-12-11T00:00:00.000Z',after='2026-12-11T00:01:00.000Z';
 const state={transcriptPath:path,lastMessageId:null,status:'idle' as const,ready:true,correlations:{},finished:[],at:Date.now()};
 const supported={...state,feedReplySupport:true as const,feedReplyMessages:[]};
 const reply={origin:{statusId:'st_fixture00001'},chatActivityAt:before,promptId:'exact-prompt'};
 const row=(uuid:string,type:string)=>JSON.stringify({sessionId:id,uuid,type,timestamp:after,message:{content:type}});
 try{
  writeFileSync(path,[row(user,'user'),row(answer,'assistant'),row(normalUser,'user'),row(other,'assistant')].join('\n')+'\n');
  await first.pulse(state);
  await expect(first.submit('quiet','right-client',reply)).rejects.toMatchObject({code:'capability_unavailable'});
  await first.pulse(supported);
  await first.submit('quiet','right-client',reply);
  expect((await first.pulse(state)).command).toBeUndefined();
  expect((await first.pulse(supported)).command).toMatchObject({clientId:'right-client',feedReply:reply});
  expect(JSON.parse(readFileSync(projection,'utf8')).chatActivityAt).toBe(before);
  const observed={...supported,lastMessageId:other,correlations:{[user]:'right-client'},
   feedReplyMessages:[{id:user,clientId:'right-client'},{id:answer,clientId:'right-client'},{id:other,clientId:'unclaimed'}]};
  expect((await first.pulse({...observed,feedReplyMore:true})).feedReplyReportAccepted).toBe(true);
  expect((await first.read()).messages).toEqual([]);
  await first.pulse(observed);
  const messages=(await first.read()).messages;
  expect(messages.map(m=>[m.id,m.feedReply?.statusId,m.promptId])).toEqual([
   [user,reply.origin.statusId,reply.promptId],[answer,reply.origin.statusId,reply.promptId],[normalUser,undefined,undefined],[other,undefined,undefined],
  ]);
  const resumed=bridge('resumed');
  await resumed.pulse({...supported,lastMessageId:other,ordinaryPromptIds:[normalUser],chatActivityAt:after});
  expect((await resumed.read()).messages[1]).toMatchObject({id:answer,feedReply:reply.origin,promptId:reply.promptId});
  expect(JSON.parse(readFileSync(projection,'utf8')).chatActivityAt).toBe(after);
 }finally{rmSync(dir,{recursive:true,force:true});}
});


it('retains unreported Feed output across activation without promoting it to ordinary chat', async () => {
 const dir=mkdtempSync(join(tmpdir(),'claude-feed-reply-restart-'));
 const id='6c28988d-2921-436b-904d-a6213861bae4';
 const prior='25a27121-4f4d-45d7-b185-27851ea2b252',user='92e4cc28-e8df-44b3-bfeb-472cc4ade1de';
 const quiet='9d38db13-236c-4822-a9ef-2a80ef077008',next='34525ee9-f8e6-40ea-99a2-34474de78819',answer='b5b5bcaf-7f28-4ae3-85b1-ba0d4ab66651';
 const path=join(dir,id+'.jsonl'),projection=join(dir,'projections',id+'.json');
 const make=(generation:string)=>new NativeClaudeConversation(join(dir,generation),id,()=>{},dir,undefined,undefined,projection);
 const first=make('first'),resumed=make('second');
 const before='2026-12-11T00:00:00.000Z',after='2026-12-11T00:01:00.000Z',ordinary='2026-12-11T00:02:00.000Z';
 const state={transcriptPath:path,lastMessageId:prior,status:'idle' as const,ready:true,correlations:{},finished:[],at:Date.now(),
  feedReplySupport:true as const,feedReplyMessages:[]};
 const reply={origin:{statusId:'st_fixture00001'},chatActivityAt:before,promptId:'exact-prompt'};
 const row=(uuid:string,type:string,text:string,timestamp:string)=>JSON.stringify({sessionId:id,uuid,type,timestamp,message:{content:text}});
 const priorRow=row(prior,'assistant','previous ordinary answer',before);
 const following=[row(user,'user','unreported Feed prompt',after),row(quiet,'assistant','unreported Feed answer',after)];
 const write=(rows:string[])=>writeFileSync(path,rows.join('\n')+'\n');
 const ledger=join(dir,'ledger');
 const {conversationActivity,conversationPreview}=await import('../../src/application/conversation-history.js');
 let conversation:NativeConversation|undefined;
 try{
  write([priorRow]);
  await first.pulse(state);
  await first.submit('quiet','right-client',reply);
  expect((await first.pulse(state)).command?.clientId).toBe('right-client');
  // Claude kept its answer. The process exits before reporting any of the quiet UUIDs.
  write([priorRow,...following]);
  await resumed.pulse({...state,lastMessageId:quiet,chatActivityAt:after});
  conversation=new NativeConversation({id:'role',cid:agentId('role') + '@'+'a'.repeat(64),harness:'claude',directory:ledger,connected:()=>true,native:resumed});
  const signal=new AbortController().signal;
  const snapshot=await conversation.conversationPage({limit:100});
  const retained=snapshot.events.find(event=>event.messageId==='native:'+quiet);
  expect(retained).toMatchObject({chatActivityUnverified:true,payload:{content:{text:'unreported Feed answer'}}});
  expect(retained?.feedReply).toBeUndefined();
  expect(retained?.promptId).toBeUndefined();
  expect(await conversationPreview(ledger,signal)).toEqual({text:'previous ordinary answer',at:before});
  expect(await conversationActivity(ledger,signal)).toEqual({at:before});
  expect(JSON.parse(readFileSync(projection,'utf8')).chatActivityAt).toBe(before);
  // A new native user prompt is explicit boundary evidence. Its answer counts normally.
  write([priorRow,...following,row(next,'user','ordinary prompt after restart',ordinary),row(answer,'assistant','new ordinary answer',ordinary)]);
  await resumed.pulse({...state,lastMessageId:answer,ordinaryPromptIds:[next],chatActivityAt:ordinary});
  const recovered=await conversation.conversationPage({limit:100});
  expect(recovered.events.find(event=>event.messageId==='native:'+quiet)?.chatActivityUnverified).toBe(true);
  expect(recovered.events.find(event=>event.messageId==='native:'+answer)?.chatActivityUnverified).toBeUndefined();
  expect(await conversationPreview(ledger,signal)).toMatchObject({text:'new ordinary answer'});
  expect(JSON.parse(readFileSync(projection,'utf8')).chatActivityAt).toBe(ordinary);
 }finally{conversation?.close();rmSync(dir,{recursive:true,force:true});}
});
it('ties Claude output to the App input it follows by the transcript parent chain; a terminal prompt starts its own chain',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'claude-chain-')),id='native-session',path=join(dir,id+'.jsonl');
 const bridge=new NativeClaudeConversation(join(dir,'bridge'),id,()=>{});
 const state={transcriptPath:path,lastMessageId:'a3',status:'idle' as const,ready:true,correlations:{u1:'tour'},finished:[],at:Date.now()};
 try{
  writeFileSync(path,[
   {type:'assistant',sessionId:id,uuid:'a0',message:{content:[{type:'text',text:'earlier terminal turn'}]}},
   {type:'user',sessionId:id,uuid:'u1',parentUuid:'a0',message:{content:'say hello'}},
   {type:'assistant',sessionId:id,uuid:'t1',parentUuid:'u1',message:{content:[{type:'tool_use',id:'x',name:'Read',input:{}}]}},
   {type:'user',sessionId:id,uuid:'r1',parentUuid:'t1',message:{content:[{type:'tool_result',tool_use_id:'x',content:'ok'}]}},
   {type:'assistant',sessionId:id,uuid:'a1',parentUuid:'r1',message:{content:[{type:'text',text:'Hello!'}]}},
   {type:'user',sessionId:id,uuid:'u2',parentUuid:'a1',message:{content:'typed in the terminal'}},
   {type:'assistant',sessionId:id,uuid:'a3',parentUuid:'u2',message:{content:[{type:'text',text:'terminal reply'}]}}].map(x=>JSON.stringify(x)).join('\n')+'\n');
  await bridge.pulse(state);
  const messages=(await bridge.read()).messages;
  const of=(mid:string)=>messages.find(m=>m.id===mid);
  expect(of('a0')?.replyTo).toBeUndefined();
  expect(of('a1')?.replyTo).toBe('tour');
  expect(of('a3')?.replyTo).toBeUndefined();
 }finally{rmSync(dir,{recursive:true,force:true});}
});

it('correlates saved Codex replies only when exactly one input contributed, including hidden inputs',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'codex-fallback-')),path=join(dir,'history.jsonl');
 try{
  const item=(type:string,id:string,extra:object={})=>({type:'event_msg',payload:{type:'item_completed',thread_id:'thread',turn_id:'t',
   item:{type,id,content:[{type:'text',text:id}],...extra}}});
  const input=item('UserMessage','u',{client_id:'app'});
  const rows=[{type:'session_meta',payload:{id:'thread'}},input,input,item('AgentMessage','answer')];
  const save=()=>writeFileSync(path,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  save();
  expect((await readCodexHistory(path,'thread')).messages[1]).toMatchObject({replyTo:'app'});
  rows.push(item('UserMessage','hidden',{display:{mode:'hide'}})); save();
  const result=await readCodexHistory(path,'thread');
  expect(result.messages).toHaveLength(2);
  expect(result.messages[1]).toMatchObject({chatActivityUnverified:true});
  expect(result.messages[1]).not.toHaveProperty('replyTo');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
