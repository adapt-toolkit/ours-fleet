import {expect,it} from 'vitest';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeConversation} from '../../src/application/native-conversation.js';

it('imports terminal history, correlates queued Human input, and completes only after native execution',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-history-'));
 let connected=true, sends=0;
 let snapshot:any={status:'idle',messages:[{id:'u0',role:'user',text:'remember blue'},{id:'a0',role:'assistant',text:'remembered'}],queued:[]};
 const native={read:async()=>snapshot,submit:async(text:string,clientId:string)=>{sends++;snapshot={...snapshot,status:'busy',queued:[clientId]};}};
 const options={id:'native',cid:'a'.repeat(64),harness:'codex' as const,directory,connected:()=>connected,native};
 let c=new NativeConversation(options);
 try{
  let page=await c.conversationTail({});
  expect(page.events.filter(e=>e.kind==='message.replace').map(e=>(e.payload as any).content.text)).toEqual(['remember blue','remembered']);
  const request={commandId:'one',text:'what color?',actorBrowserSession:'test',source:'owner_admin_console' as const};
  const receipt=await c.submitPromptV2(request);expect(sends).toBe(1);
  page=await c.conversationTail({});expect(page.snapshot.pendingPromptCount).toBe(1);expect(page.events.some(e=>e.kind==='turn.completed')).toBe(false);
  const clientId=snapshot.queued[0];snapshot={status:'busy',queued:[],messages:[...snapshot.messages,{id:'u1',clientId,role:'user',text:request.text},{id:'a1',role:'assistant',text:'bl'}]};
  page=await c.conversationTail({});expect(page.events.filter(e=>e.kind==='message.replace'&&(e.payload as any).role==='user')).toHaveLength(1);
  c.close();c=new NativeConversation(options);expect(await c.submitPromptV2(request)).toEqual(receipt);expect(sends).toBe(1);
  snapshot.messages.at(-1).text='blue';snapshot.status='idle';snapshot.finished=[{clientId,outcome:'completed'}];page=await c.conversationTail({});
  expect(page.snapshot.pendingPromptCount).toBe(0);expect(page.events.filter(e=>e.kind==='turn.completed')).toHaveLength(1);
  expect(page.events.filter(e=>e.messageId==='native:a1').at(-1)?.payload).toMatchObject({content:{text:'blue'}});
  connected=false;await expect(c.submitPromptV2({...request,commandId:'two'})).rejects.toMatchObject({code:'role_not_found'});expect(sends).toBe(1);
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('never blindly resubmits after a lost native queue acknowledgement',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-uncertain-'));let sends=0;
 const options={id:'native',cid:'b'.repeat(64),harness:'codex' as const,directory,connected:()=>true,native:{read:async()=>({status:'idle' as const,queued:[],messages:[]}),submit:async()=>{sends++;throw Error('ack lost');}}};
 let c=new NativeConversation(options);const request={commandId:'one',text:'hello',actorBrowserSession:'test',source:'owner_admin_console' as const};
 try{await expect(c.submitPromptV2(request)).rejects.toThrow('ack lost');c.close();c=new NativeConversation(options);
 const page=await c.conversationPage();
 expect(page.snapshot.pendingPromptCount).toBe(0);
 expect(page.snapshot.unconfirmedPromptIds).toEqual([page.events[0]!.promptId]);
 await expect(c.submitPromptV2(request)).rejects.toMatchObject({code:'conflict'});expect(sends).toBe(1);}
 finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('imports earlier terminal text before direct POST and reconciles lost acknowledgements with native outcomes',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-reconcile-'));let sends=0,clientId='';
 const snapshot:any={status:'idle',queued:[],messages:[{id:'old',role:'user',text:'earlier'}],finished:[]};
 const c=new NativeConversation({id:'native',cid:'c'.repeat(64),harness:'codex',directory,connected:()=>true,native:{read:async()=>snapshot,submit:async(_text,id)=>{sends++;clientId=id;snapshot.queued=[id];throw Error('ack lost');}}});
 const request={commandId:'one',text:'later',actorBrowserSession:'test',source:'owner_admin_console' as const};
 try{
  await expect(c.submitPromptV2(request)).rejects.toThrow('ack lost');
  const receipt=await c.submitPromptV2(request);expect(sends).toBe(1);
  let page=await c.conversationTail({});
  expect(page.snapshot.unconfirmedPromptIds).toBeUndefined();
  expect(page.snapshot.pendingPromptCount).toBe(1);
  expect(page.events.slice(0,2).map(e=>e.kind)).toEqual(['message.replace','prompt.admitted']);
  snapshot.messages.push({id:'new',role:'user',text:'later',clientId});snapshot.queued=[];
  page=await c.conversationTail({});expect(page.events.some(e=>e.kind==='turn.completed')).toBe(false);
  snapshot.finished=[{clientId,outcome:'cancelled'}];page=await c.conversationTail({});
  expect(page.events.find(e=>e.kind==='turn.completed')).toMatchObject({promptId:receipt.promptId,payload:{outcome:'cancelled'}});
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('never times a native reply before the App prompt it answers, and keeps a message time when its text changes',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-order-'));
 // Codex reports a turn's start in whole seconds, which can precede the millisecond admission time.
 const turnStart=new Date(Math.floor(Date.now()/1000)*1000-1000).toISOString();
 const snapshot:any={status:'idle',queued:[],messages:[],finished:[]};
 const c=new NativeConversation({id:'native',cid:'d'.repeat(64),harness:'codex',directory,connected:()=>true,native:{read:async()=>snapshot,submit:async(_text,id)=>{snapshot.queued=[id];}}});
 try{
  await c.submitPromptV2({commandId:'one',text:'how are you?',actorBrowserSession:'test',source:'owner_admin_console'});
  const clientId=snapshot.queued[0];snapshot.queued=[];
  snapshot.messages=[{id:'u1',role:'user',text:'how are you?',clientId,at:turnStart},{id:'a1',role:'assistant',text:'fine',at:turnStart}];
  let page=await c.conversationTail({});
  const admitted=page.events.find(e=>e.kind==='prompt.admitted')!,reply=page.events.find(e=>e.messageId==='native:a1')!;
  expect(reply.at>admitted.at).toBe(true);
  const first=reply.at;snapshot.messages[1].text='fine, thanks';page=await c.conversationTail({});
  expect(page.events.filter(e=>e.messageId==='native:a1').map(e=>e.at)).toEqual([first,first]);
  const times=page.events.map(e=>e.at);expect([...times].sort()).toEqual(times);
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('moves an App prompt from waiting to started on its exact native input, once and across restarts',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-started-'));
 const snapshot:any={status:'idle',queued:[],messages:[],finished:[]};
 const options={id:'native',cid:'e'.repeat(64),harness:'claude' as const,directory,connected:()=>true,native:{read:async()=>snapshot,submit:async(_text:string,id:string)=>{snapshot.queued.push(id);}}};
 let c=new NativeConversation(options);
 const started=(events:any[])=>events.filter(e=>e.kind==='prompt.started');
 try{
  const first=await c.submitPromptV2({commandId:'one',text:'first',actorBrowserSession:'test',source:'owner_admin_console'});
  const second=await c.submitPromptV2({commandId:'two',text:'second',actorBrowserSession:'test',source:'owner_admin_console'});
  const [one,two]=snapshot.queued;
  let page=await c.conversationPage({limit:1000});
  expect(page.snapshot).toMatchObject({activePromptIds:[],pendingPromptCount:2,queueDepth:2});
  expect(started(page.events)).toEqual([]);
  // Another native message (not this prompt) never starts it.
  snapshot.messages=[{id:'n0',role:'user',text:'typed in the terminal'}];snapshot.status='busy';
  page=await c.conversationPage({limit:1000});expect(started(page.events)).toEqual([]);
  // The exact correlated native input: started, no longer waiting, while the answer is still running.
  snapshot.queued=[two];snapshot.messages.push({id:'u1',role:'user',text:'first',clientId:one});
  page=await c.conversationPage({limit:1000});
  expect(page.snapshot).toMatchObject({activePromptIds:[first.promptId],pendingPromptCount:1,queueDepth:1,readiness:'running'});
  expect(page.snapshot.pendingPrompts.map((p:any)=>p.promptId)).toEqual([second.promptId]);
  expect(started(page.events).map(e=>e.promptId)).toEqual([first.promptId]);
  await c.conversationPage({limit:1000});
  // Restart: the started fact is replayed from the ledger, never journaled twice.
  c.close();c=new NativeConversation(options);
  page=await c.conversationPage({limit:1000});
  expect(started(page.events).map(e=>e.promptId)).toEqual([first.promptId]);
  expect(page.snapshot).toMatchObject({activePromptIds:[first.promptId],pendingPromptCount:1});
  // A turn that finished before its input was ever observed is started before it completes.
  snapshot.finished=[{clientId:one,outcome:'completed'},{clientId:two,outcome:'completed'}];snapshot.queued=[];snapshot.status='idle';
  page=await c.conversationPage({limit:1000});
  expect(page.events.filter(e=>e.promptId).map(e=>`${e.kind}:${e.promptId===first.promptId?1:2}`)).toEqual(
   ['prompt.admitted:1','prompt.admitted:2','prompt.started:1','turn.completed:1','prompt.started:2','turn.completed:2']);
  expect(page.snapshot).toMatchObject({activePromptIds:[],pendingPromptCount:0,queueDepth:0});
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('attributes native output to an App prompt only when the transport ties it to that exact input',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-attribution-'));
 const snapshot:any={status:'busy',queued:[],messages:[],finished:[]};
 const c=new NativeConversation({id:'native',cid:'e'.repeat(64),harness:'codex',directory,connected:()=>true,native:{read:async()=>snapshot,submit:async(_text,id)=>{snapshot.queued=[id];}}});
 try{
  const receipt=await c.submitPromptV2({commandId:'tour',text:'say hello',actorBrowserSession:'test',source:'owner_admin_console'});
  const clientId=snapshot.queued[0];snapshot.queued=[];
  snapshot.messages=[
   // A terminal turn's output, already running before the App prompt: never this prompt's.
   {id:'term',role:'assistant',text:'earlier terminal output'},
   {id:'u1',role:'user',text:'say hello',clientId},
   {id:'a1',role:'assistant',text:'Hello!',replyTo:clientId},
   // Tied to an input this conversation never sent: not attributed.
   {id:'a2',role:'assistant',text:'other',replyTo:'someone-else'}];
  const page=await c.conversationTail({});
  const by=(id:string)=>page.events.filter(e=>e.messageId===id).at(-1);
  expect(by('native:a1')).toMatchObject({promptId:receipt.promptId,source:'agent'});
  expect(by('native:term')?.promptId).toBeUndefined();
  expect(by('native:a2')?.promptId).toBeUndefined();
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('reimports only the missing suffix after a torn transcript batch',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-torn-'));
 const messages=Array.from({length:20},(_,i)=>({id:String(i),role:'assistant' as const,text:'row '+i,at:'2026-01-01T00:00:00Z'}));
 const native={read:async()=>({status:'idle' as const,messages,queued:[]}),submit:async()=>{}};
 const options={id:'native',cid:'a'.repeat(64),harness:'codex' as const,directory,connected:()=>true,native};
 let c=new NativeConversation(options);
 try{
  const original=await c.conversationTail({});
  c.close();
  const path=join(directory,'.conversation/events-000001.jsonl');
  const lines=readFileSync(path,'utf8').split('\n');
  writeFileSync(path,lines.slice(0,8).join('\n')+'\n'+lines[8]!.slice(0,25));
  c=new NativeConversation(options);
  await c.sync();
  const page=await c.conversationTail({});
  expect(page.events.map(e=>[e.messageId,e.at])).toEqual(original.events.map(e=>[e.messageId,e.at]));
  expect(new Set(page.events.map(e=>e.seq)).size).toBe(20);
 }finally{c.close();rmSync(directory,{recursive:true,force:true});}
});

it('checks authority after syncing native history and before adding an input to the ledger',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-guard-'));
 let active=true,submitted=0;
 const native={read:async()=>{active=false;return {status:'idle' as const,messages:[],queued:[]};},submit:async()=>{submitted++;}};
 const conversation=new NativeConversation({id:'role',cid:'a'.repeat(64),harness:'codex',directory,connected:()=>true,native});
 try{
  await expect(conversation.submitPromptV2({source:'owner_admin_console',commandId:'case',text:'Hi',actorBrowserSession:'browser'},()=>{
   if(!active)throw Error('revoked');
  })).rejects.toThrow('revoked');
  expect(submitted).toBe(0);
  expect((await conversation.conversationTail({})).events).toEqual([]);
 }finally{conversation.close();rmSync(directory,{recursive:true,force:true});}
});
