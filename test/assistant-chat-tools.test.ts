import { agentId } from './fixtures/agent-id.mjs';
import { registerTeamTools } from '../src/assistant-chat/team-tools.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding, type ManagedRuntime } from '../src/assistant-chat/binding.js';
import { stageBytes, loadFile, removeFile, sweepFiles, stageFromBridge } from '../src/assistant-chat/files.js';
import { publish } from '../src/assistant-chat/tools.js';

let home:string,runtime:ManagedRuntime;
const cid=agentId('Assistant') + '@'+'a'.repeat(64);
beforeEach(()=>{
 home=mkdtempSync(join(tmpdir(),'chat-tools-'));vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');vi.stubEnv('OURS_FLEET_HOME',home);
 const dir=agentDir('Assistant');mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
 writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify({cid,generation:2,capability:'test'}));
 runtime={role:'Assistant',dir,cid,generation:2,capability:'test',task:false};
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true})});
function enable(){activateChat(runtime);return verifiedChatBinding(runtime)!}
it('titles pushes with the name of the agent, never its role ID, without changing destination or idempotency',()=>{
 let name='Ori · Assistant';
 Object.assign(runtime,{displayName:()=>name});
 const bound=enable();
 const input={request_key:'first',text:'Hi'};
 const first=publish(bound,input);
 name='Other · Assistant';
 expect(publish(bound,input)).toEqual(first);
 publish(bound,{...input,request_key:'second'});
 runtime.name='Max';
 publish(verifiedChatBinding(runtime)!,{...input,request_key:'third'});
 const chat=openChat(stateRoot());
 try{
  expect(chat.pending(bound.scope,'push').map(job=>job.payload)).toMatchObject([
    {title:'Your agent',target:{agentId:'Assistant'}},
    {title:'Your agent',target:{agentId:'Assistant'}},
    {title:'Max',target:{agentId:'Assistant'}}
  ]);
 }finally{chat.close()}
});
it('requires explicit activation and checks the live bridge generation on every publication',()=>{
 expect(verifiedChatBinding(runtime)).toBeUndefined();
 const binding=enable();
 for(const bad of [{role:'other'},{dir:agentDir('Assistant',true)},{task:true},{cid:agentId('Other') + '@'+'a'.repeat(64)},{generation:3},{capability:'other'}])
  expect(verifiedChatBinding({...runtime,...bad})).toBeUndefined();
 writeFileSync(join(runtime.dir,'.ours-bridge','descriptor.json'),'{}');
 expect(()=>publish(binding,{request_key:'k',text:'Hi'})).toThrow(/forbidden/);
});
it('keeps staged bytes private and publishes a caption and file exactly once',()=>{
 const b=enable(),s=openChat(stateRoot());
 try{
  const file=stageBytes(s,b.scope,'assistant','a.png','image/png',Buffer.from('bytes'));
  expect(()=>loadFile(s,b.scope,'no',file.id)).toThrow();
  expect(()=>publish({...b,scope:'other'},{request_key:'x',attachment_ids:[file.id]})).toThrow();
  const cmd={request_key:'x',text:'picture',attachment_ids:[file.id]};
  const r=publish(b,cmd);
  expect(publish(b,cmd)).toEqual(r);
  expect(loadFile(s,b.scope,r.message_id,file.id).bytes.toString()).toBe('bytes');
  const orphan=stageBytes(s,b.scope,'assistant','a.png','image/png',Buffer.from('bytes'));
  expect(publish(b,{...cmd,attachment_ids:[orphan.id]})).toEqual(r);
  sweepFiles(s,Date.now()+86401000);
  expect(()=>publish(b,{request_key:'new',attachment_ids:[orphan.id]})).toThrow();
  expect(s.page(b.scope,{}).items).toHaveLength(1);
  expect(s.pending(b.scope,'push')).toHaveLength(1);
  expect(loadFile(s,b.scope,r.message_id,file.id).bytes.toString()).toBe('bytes');
  removeFile(s,b.scope,r.message_id,file.id);
  expect(()=>loadFile(s,b.scope,r.message_id,file.id)).toThrow();
  expect(s.page(b.scope,{}).items[0].files[0].removed).toBe(true);
 }finally{s.close()}
});
it('bounds each upload and the shared allocation even with two connections',()=>{
 const b=enable(),s=openChat(stateRoot()),other=openChat(stateRoot());
 try{
  const max=20*1024*1024;
  expect(()=>stageBytes(s,b.scope,'owner','a','text/plain',Buffer.alloc(max+1))).toThrow(/size/);
  const a=stageBytes(s,b.scope,'owner','a','text/plain',Buffer.alloc(max));
  expect(a.size).toBe(max);
  s.db.prepare('UPDATE files SET size=? WHERE id=?').run(200*1024*1024-1,a.id);
  stageBytes(other,b.scope,'owner','b','text/plain',Buffer.alloc(1));
  expect(()=>stageBytes(s,b.scope,'owner','c','text/plain',Buffer.alloc(1))).toThrow(/quota/);
 }finally{s.close();other.close()}
});
it('blocks missing file permission, bridge failure and a real private path behind a symlink',async()=>{
 const b=enable(), input={path:'link'};
 for(const err of ['FILE_SEND_DENIED','FILE_BRIDGE_DISCONNECTED']){
  await expect(stageFromBridge(b,input,async()=>{throw Error(err)},[])).rejects.toThrow(err);
 }
 const source={path:join(stateRoot(),'assistant-chat','chat.db'),size:3,body:new ReadableStream(),close:async()=>{}};
 await expect(stageFromBridge(b,input,async()=>source,[join(stateRoot(),'assistant-chat')])).rejects.toThrow(/PRIVATE/);
});

it('checks the Assistant generation before and after an asynchronous readiness read', async()=>{
 const binding=enable(),release=vi.fn();
 const tools:Record<string,()=>Promise<{isError?:boolean;content:Array<{text:string}>}>>={};
 let retire=false;
 const read=vi.fn(async()=>{
   if(retire)writeFileSync(join(runtime.dir,'.ours-bridge','descriptor.json'),'{}');
   return [{purpose:'critic',reason:'missing'}];
 });
 registerTeamTools({registerTool:(n:string,_d:unknown,f:()=>Promise<any>)=>{tools[n]=f}} as any,
   ()=>binding,async()=>release,read);
 const call=tools.fleet_assistant_team_readiness;
 expect(JSON.parse((await call()).content[0].text)).toEqual([{purpose:'critic',reason:'missing'}]);
 retire=true;
 expect((await call()).isError).toBe(true);
 expect((await call()).isError).toBe(true);
 expect(read).toHaveBeenCalledTimes(2);
 expect(release).toHaveBeenCalledTimes(3);
});
