import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { openChat, type ChatStore } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding, type ChatBinding } from '../src/assistant-chat/binding.js';
import { publish } from '../src/assistant-chat/tools.js';
import { drainChatPush } from '../src/notifications/assistant-producer.js';
import type { ProducerConfig } from '../src/notifications/outbox.js';

let home:string,s:ChatStore,b:ChatBinding;
const cid=agentId('Assistant')+'@'+'a'.repeat(64);
/** What the installer provisions for a Fleet on the same computer as its workspace. */
const local:ProducerConfig={origin:'http://127.0.0.1:3050/notifications',token:'a'.repeat(40),gatewayCredential:'c',expectedInstanceId:'i1'};
beforeEach(()=>{
 home=mkdtempSync(join(tmpdir(),'chat-preview-'));vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');vi.stubEnv('OURS_FLEET_HOME',home);
 const dir=agentDir('Assistant');mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
 writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify({cid,generation:2,capability:'test'}));
 const runtime={role:'Assistant',dir,cid,generation:2,capability:'test',task:false};
 activateChat(runtime);b=verifiedChatBinding(runtime)!;s=openChat(stateRoot());
});
afterEach(()=>{s.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true})});
async function sent(config:ProducerConfig,reply=()=>Response.json({id:'ok'})){
 const bodies:string[]=[];
 await drainChatPush(s,config,async(_url:unknown,init:any)=>{bodies.push(init.body);return reply()});
 return bodies;
}

it('shows the message text through the notification service of the workspace on this computer',async()=>{
 const {message_id}=publish(b,{request_key:'a',text:'## Готово\n\n- Сборка прошла\n- PR открыт'});
 const [body]=await sent(local);
 expect(JSON.parse(body)).toEqual({eventId:'assistant:'+message_id,delivery:'push-only',title:'Your agent',
  body:'Готово Сборка прошла PR открыт',target:{kind:'agent',agentId:'Assistant'},anchor:{kind:'fleet-message',messageId:message_id}});
});
it.each<[string,ProducerConfig]>([
 ['another computer',{...local,origin:'https://ours.example/notifications'}],
 ['a name that may resolve elsewhere',{...local,origin:'http://localhost:3050/notifications'}],
 ['a loopback address without an installation, such as a tunnel',{origin:'http://127.0.0.1:3050',token:local.token}],
])('keeps the text on this computer when the service is reached at %s',async(_name,config)=>{
 publish(b,{request_key:'a',text:'private'});
 const [body]=await sent(config);
 expect(body).not.toContain('private');
 expect(JSON.parse(body)).toMatchObject({body:'New message'});
 expect(JSON.parse(body)).not.toHaveProperty('preview');
});
it('clips a long message without splitting a character',async()=>{
 publish(b,{request_key:'a',text:'😀'.repeat(300)});
 const {body}=JSON.parse((await sent(local))[0]);
 expect(body).toBe('😀'.repeat(99)+'…');
});
it('keeps the label for a message whose text has nothing to show',async()=>{
 publish(b,{request_key:'a',text:'# \n\n> '});
 expect(JSON.parse((await sent(local))[0]).body).toBe('New message');
});
it('repeats identical bytes after a lost reply',async()=>{
 publish(b,{request_key:'a',text:'Hi'});
 const first=await sent(local,()=>new Response('',{status:503}));
 s.db.exec('UPDATE jobs SET due=0');
 expect(await sent(local)).toEqual(first);
});
it('sends a push queued by an earlier release exactly as it was committed',async()=>{
 const {message_id}=publish(b,{request_key:'a',text:'private'});
 const {preview,...earlier}=JSON.parse(String(s.db.prepare('SELECT payload FROM jobs WHERE id=?').get(message_id)!.payload));
 expect(preview).toBe(true);
 s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(earlier),message_id);
 expect(await sent(local)).toEqual([JSON.stringify(earlier)]);
});

type Seen={url?:string;headers:http.IncomingHttpHeaders;body:string};
async function listen(seen:Seen[],status=200,headers:http.OutgoingHttpHeaders={}){
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  seen.push({url:req.url,headers:req.headers,body});
  res.writeHead(status,headers).end('{"id":"ok"}');
 });
 server.on('connect',(_req,socket)=>{seen.push({url:'CONNECT',headers:{},body:''});socket.destroy()});
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
 return {port:(server.address() as AddressInfo).port,close:()=>new Promise(done=>{server.closeAllConnections();server.close(done)})};
}
const at=(port:number)=>({...local,origin:`http://127.0.0.1:${port}/notifications`});
it('sends the text straight to this computer even when the environment routes requests through a proxy',async()=>{
 const direct:Seen[]=[],proxied:Seen[]=[],service=await listen(direct),proxy=await listen(proxied);
 // Node releases without this function cannot be switched at run time; there the direct path alone is checked.
 const useProxy=(http as any).setGlobalProxyFromEnv as undefined|((env:Record<string,string>)=>()=>void);
 const restore=useProxy?.({http_proxy:`http://127.0.0.1:${proxy.port}`});
 const fetched=vi.fn(fetch);vi.stubGlobal('fetch',fetched);
 try{
  publish(b,{request_key:'a',text:'private'});
  await drainChatPush(s,at(service.port));
  expect(proxied).toEqual([]);expect(fetched).not.toHaveBeenCalled();
  expect(direct).toHaveLength(1);
  expect(direct[0]).toMatchObject({url:'/notifications/api/v1/send',headers:{'content-type':'application/json','x-ours-api-token':'c','x-ours-notifications-producer':local.token}});
  expect(JSON.parse(direct[0].body).body).toBe('private');
  expect(s.pending(b.scope,'push')).toHaveLength(0);
 }finally{vi.unstubAllGlobals();restore?.();await service.close();await proxy.close()}
});
it('does not follow a redirect with the text and honours a requested delay',async()=>{
 const other:Seen[]=[],first:Seen[]=[],target=await listen(other);
 const service=await listen(first,307,{location:`http://127.0.0.1:${target.port}/`}),busy=await listen(first,429,{'retry-after':'600'});
 try{
  publish(b,{request_key:'a',text:'private'});
  await drainChatPush(s,at(service.port));
  expect(other).toEqual([]);
  expect(s.db.prepare('SELECT error FROM jobs').get()!.error).toBe('HTTP_307');
  s.db.exec('DELETE FROM jobs');
  publish(b,{request_key:'b',text:'private'});
  await drainChatPush(s,at(busy.port));
  expect(s.db.prepare('SELECT due FROM jobs').get()!.due).toBeGreaterThan(Date.now()+590000);
 }finally{await service.close();await busy.close();await target.close()}
});
