import {recordGreeting} from './welcome.js';
import {hostFileLinks} from './guidance.js';
import {linkRecovery} from './reply-recovery.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { FileDeliveryInput, DeliveredFile } from '../file-delivery/types.js';
import type { ToolRequestExtra } from '@ours.network/mcp/dist/types/mcp/tool.js';
import { z } from 'zod';
import { stateRoot } from '../paths.js';
import { activePrompts, fenced, type ChatBinding } from './binding.js';
import { staged, linkFiles } from './files.js';
import { editLinked } from '../statuses/status-store.js';
import { openChat } from './store.js';

interface PublishInput {request_key:string;text?:string;attachment_ids?:string[]}
export function publish(b:ChatBinding,input:PublishInput){
 return fenced(b,()=>{
  const s=openChat(stateRoot());
  try{
   const files=staged(s,b.scope,'assistant',input.attachment_ids??[]);
   const prompts=activePrompts(b.runtime);
   const greeting=b.agentFence&&b.runtime.greetingKey;
   if(!greeting && /^hello:[a-f0-9-]{36}$/.test(input.request_key))throw Error('greeting_closed');
   if(greeting && (files.length||!input.text?.trim()||input.text.length>500))throw Error('short_text_only');
   return s.commit(b.scope,{side:'assistant',agentId:b.runtime.role,agentName:b.runtime.name,key:greeting??input.request_key,text:input.text??'',files,promptId:prompts.length===1?prompts[0]:undefined},
    id=>{if(greeting)recordGreeting(s,b.scope,greeting,id);else if(b.agentFence)linkRecovery(s,b.scope,prompts,id);linkFiles(s,b.scope,files,id);s.linkShared(b.scope,id,prompts)});
  }finally{s.close()}
 });
}
export function registerChatTools(server:McpServer,bind:()=>ChatBinding|undefined,admit:()=>Promise<()=>void>,
 stage:(input:FileDeliveryInput,extra:ToolRequestExtra)=>Promise<DeliveredFile>){
 const run=async(work:(b:ChatBinding)=>unknown)=>{
  let release:(()=>void)|undefined;
  try{
   release=await admit();const binding=bind();if(!binding)throw Error('forbidden');
   const result=await work(binding);
   return {content:[{type:'text' as const,text:JSON.stringify(result)}]};
  }catch(error){
   const reason=error instanceof Error && /^(?:[a-zA-Z_]{1,80}|current revision [0-9]+|rate_limited: retry after 5 seconds|request_key conflict)$/.test(error.message)?error.message:'publication_unavailable';
   return {isError:true,content:[{type:'text' as const,text:reason}]};
  }finally{release?.()}
 };
 // Freeze the endpoint audience at connection, then recheck the binding after
 // admission. publish() rechecks again under the identity lock before writing.
 const initial=bind();
 if(initial?.personalText && initial.agentFence){
  server.registerTool('fleet_agent_reply_text',{
   description:'Send plain text to the Owner in your own personal chat. Reuse the same request_key only for retries. Each new message notifies. A question the Owner has to answer goes out with fleet_status_publish (kind question), not here. '+hostFileLinks,
   inputSchema:z.strictObject({
    request_key:z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
    text:z.string().max(16384).refine(t=>!!t.trim() && Buffer.byteLength(t)<=16384),
   }),
  },({request_key,text})=>run(b=>{
   if(!b.personalText || !b.agentFence || b.runtime.task || b.runtime.role==='Assistant' ||
      b.runtime.role!==initial.runtime.role || b.scope!==initial.scope || b.cid!==initial.cid ||
      b.runtime.generation!==initial.runtime.generation || b.runtime.capability!==initial.runtime.capability)
    throw Error('forbidden');
   return publish(b,{request_key,text});
  }));
 }
 server.registerTool('fleet_assistant_publish',{
  description:'Publish one personal message to the Owner, also proactively. Each new message notifies. Reuse the same request_key on retries. Final responses are private. A question the Owner has to answer goes out with fleet_status_publish (kind question), not here. '+hostFileLinks,
  inputSchema:{request_key:z.string(),text:z.string().optional(),attachment_ids:z.array(z.string()).optional()}
 },input=>run(b=>publish(b,input)));
 server.registerTool('fleet_assistant_edit_card',{
  description:'Update your own active update or alert in place without notifying again. Use the current revision and a new stable edit request key.',
  inputSchema:{request_key:z.string(),status_id:z.string(),expected_revision:z.number().int().positive(),title:z.string(),body:z.string()}
 },input=>run(b=>editLinked(b,input)));
 server.registerTool('fleet_assistant_stage_file',{
  description:'Prepare a file for the Owner after file permission. Then pass its id in attachment_ids to fleet_assistant_publish or fleet_status_publish.',
  inputSchema:{path:z.string(),filename:z.string().optional(),mime:z.string().optional()}
 },(input,extra)=>run(async()=>{const {id,name,size}=await stage(input,extra);return {id,name,size}}));
}
