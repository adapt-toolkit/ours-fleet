import { agentId } from './fixtures/agent-id.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
