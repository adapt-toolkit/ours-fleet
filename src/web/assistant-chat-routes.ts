import {pendingSetup,openSetup} from './owner-handoff.js';
import {publicAgentChat,resolveAgentChat,withAgentConversation,type AgentChatState} from '../assistant-chat/agent-scope.js';
import {listMemberKeys,readMember} from '../supervisor/catalog.js';
import {guardResourcePayload,currentResourcePayload} from './resource-views.js';
import { registerAssistantSettings } from './assistant-settings.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { agentDir, stateRoot } from '../paths.js';
import { z } from 'zod';
import { assistantConversation, chatEnabled, chatConfig, type ChatConfig } from '../assistant-chat/binding.js';
import { answerSetup, openFirstSetup, setupView, type SetupAnswer } from '../assistant-chat/setup.js';
import { openChat, type ChatStore } from '../assistant-chat/store.js';
import { loadFile, removeFile, stageBytes } from '../assistant-chat/files.js';
import {channelTarget,verifyChannelReference,reopenReference} from '../assistant-chat/channel-reference.js';
import {channelReads} from './channel-reads.js';
import { queueOwner } from '../assistant-chat/delivery.js';
import { findStatus, markPersonalCardsSeen } from '../statuses/status-store.js';
import { sessionIdentityCid } from '../statuses/status-ledger.js';
import { publicStatus } from '../statuses/status-routes.js';
import {statusFor} from './error-status.js';
import { FleetError } from '../application/errors.js';
import { checkNewAgentName } from '../application/agent-name.js';
import { ownAgentName } from '../application/agent-display-name.js';
import type { WebAuth, BrowserSession } from './auth.js';
import { bindAppBrowser } from './owner-browser.js';
import type { WebServices } from './server.js';
import { MAX_ATTACHMENT_BODY } from './agent-attachments.js';

const base='/api/v1/assistant-chat';
const label=z.string().trim().min(1).max(200);
const answers=z.discriminatedUnion('action',[
 z.object({action:z.literal('name'),key:label,name:z.string()}),
 z.object({action:z.literal('brain'),key:label,text:label,brain:z.strictObject({harness:label,model:label,effort:label.nullable()})}),
 z.object({action:z.literal('access'),key:label,access:z.enum(['ask','auto','allow'])}),
 z.object({action:z.literal('ready')}),
]);
function setupAnswer(body:unknown):SetupAnswer{
 const parsed=answers.safeParse(body);
 if(!parsed.success)throw new FleetError('invalid_request','Unknown setup answer');
 return parsed.data;
}
function project<T>(b:ChatConfig,work:(s:ChatStore,b:ChatConfig)=>T):T{
 const s=openChat(stateRoot());
 try{return work(s,b)}catch(e){
  if(e instanceof FleetError)throw e;
  const code=(e as Error).message;
  if(['not_found','file_not_found'].includes(code))throw new FleetError('resource_not_found','Message or file unavailable');
  if(['delivery_pending','file_unavailable','idempotency_conflict'].includes(code))throw new FleetError('conflict',code);
  if(code==='setup_saved')throw new FleetError('conflict','These choices are already saved');
  if(['invalid_request','invalid_file','invalid_files','file_quota_exceeded','invalid_file_size','prompt_too_large'].includes(code))
   throw new FleetError('invalid_request',code);
  throw new FleetError('capability_unavailable','Personal conversation storage unavailable');
 }finally{s.close()}
}
export function chatSummary(){
 const b=assistantConversation();
 return b?project(b,s=>({...s.summary(b.scope),scopeToken:b.scope})):{unread:0,cursor:'0'};
}
// Snapshot only the scopes the current owner can read. A queued SSE frame is
// checked again immediately before it is sent, including after a mode change.
export function agentChatSummaries(){
 const targets:{roleId:string;scope:string;mode:'personal'|'paused'}[]=[];
 const assistant=assistantConversation();
 if(assistant)targets.push({roleId:'Assistant',scope:assistant.scope,mode:chatEnabled()?'personal':'paused'});
 const cache=new Map();
 for(const key of listMemberKeys()){
  try{
   const member=readMember(key);
   if(!member||member.kind!=='permanent'||member.name==='Assistant')continue;
   const state=resolveAgentChat(member.name,false,cache);
   if(state.binding)targets.push({roleId:member.name,scope:state.binding.scope,mode:state.mode});
  }catch{/* An invalid member must not grant access or break the remaining chats. */}
 }
 if(!targets.length)return {chats:[]};
 const s=openChat(stateRoot());
 try{
  const chats=s.transaction(()=>targets.map(({roleId,scope,mode})=>({roleId,mode,...s.summary(scope)})),false);
  return guardResourcePayload({chats},()=>{
   const fresh=new Map();
   return targets.every(({roleId,scope,mode})=>{
    if(roleId==='Assistant'){
     try{return assistantConversation()?.scope===scope&&chatEnabled()===(mode==='personal')}catch{return false}
    }
    const now=resolveAgentChat(roleId,false,fresh);
    return now.mode===mode&&now.binding?.scope===scope;
   });
  });
 }finally{s.close()}
}
export function chatPreview(){
 const b=chatConfig();
 return b&&project(b,s=>{
  const last=s.page(b.scope,{limit:1}).items[0];
  return {text:last?(last.statusId?'Update':last.text.slice(0,160)||'Attachment'):'',at:last?new Date(last.at).toISOString():''};
 });
}
export function registerChatRoutes(app:FastifyInstance,services:WebServices,auth:WebAuth,bounded=channelReads()){
 const browser=new WeakMap<FastifyRequest,BrowserSession>();
 const assistantConfigured=()=>{
  try{return !!services.configuration?.read(false).model.agents.Assistant}catch{return false}
 };
 async function assistantOnline(){
  try{
   const control=await services.session('Assistant');
   return !!control.submitPromptV2&&(await control.describe()).features.includes('identity_bound_prompts');
  }catch{return false} // Stopped sessions keep their durable queue.
 }
 const profileReplies=new WeakMap<FastifyRequest,()=>void>();
 function current(request:FastifyRequest,write=false){
  browser.set(request,auth.authenticate(request,write));
  return currentBinding(request,write);
 }
 // Authentication (including CSRF and rate accounting) is per HTTP request.
 // Lease and target validation also run at every delayed admission boundary.
 function settingsAccess(request:FastifyRequest,write:boolean){
  const session=browser.get(request);
  if(!session)browser.set(request,auth.authenticate(request,write));
  else if(!auth.sessionValid(session))throw new FleetError('unauthorized','Session has expired');
 }
 function currentBinding(request:FastifyRequest,write:boolean){
  const b=assistantConversation();
  if(!b)throw new FleetError('capability_unavailable','Personal conversation unavailable');
  if(write&&!chatEnabled())throw new FleetError('forbidden','Personal conversation is read only');
  const body=request.body as {scopeToken?:string}|undefined;
  const expected=write?body?.scopeToken:(request.query as {scopeToken?:string}).scopeToken;
  if((write||expected!==undefined)&&expected!==b.scope)throw new FleetError('conflict','Conversation changed');
  const cid=b.cid&&sessionIdentityCid(agentDir('Assistant'));
  if(cid&&cid!==b.cid)throw new FleetError('forbidden','The identity of your agent changed');
  const lease=browser.get(request);
  if (lease && chatEnabled()) {
    const path=(request.body as {workspacePath?:unknown}|undefined)?.workspacePath ??
      (request.query as {workspacePath?:unknown})?.workspacePath;
    const origin=request.headers.origin;
    const workspace=origin && origin===auth.appOrigin && typeof path==='string' &&
      path.startsWith((auth.accountBasePath??'')+'/workspace/') &&
      /^\/(nightly\/)?workspace\/[A-Za-z0-9_-]{1,128}$/.test(path) ? origin+path : undefined;
    bindAppBrowser(auth,b.scope,{...lease,workspace});
  }
  return b;
 }
 registerAssistantSettings(app,services,(request,write=false)=>{
  settingsAccess(request,write);
  const b=currentBinding(request,write);
  if(!b.cid)throw new FleetError('capability_unavailable','Finish setting up your agent first');
  return b;
 },profileReplies);
 app.post(base+'/device-action',async(req,reply)=>{
   const b=current(req,true);
   const id=browser.get(req)!.id;
   reply.header('Cache-Control','private, no-store');
   const result=await openSetup(services,auth,id,b.scope,req.body);
   if(chatConfig()?.scope!==b.scope||!chatEnabled()||!auth.sessionValid(browser.get(req)!))
     throw new FleetError('forbidden','Conversation changed');
   await services.audit?.record({requestId:req.id,browser:id,action:'assistant.device',result:result.state});
   return result;
 });
 app.get(base+'/capabilities',async request=>{
  auth.authenticate(request);
  // A new computer has no conversation yet. A configured Assistant opens its own on the next start.
  if(!assistantConversation())return {mode:assistantConfigured()?'pending':'setup',canSend:false,canUpload:false};
  const b=current(request);
  let setup:ReturnType<typeof setupView>;
  try{chatSummary();setup=project(b,s=>setupView(s,b.scope))}catch{return {mode:'read_only',canSend:false,canUpload:false,reason:'storage_unavailable'}}
  if(!chatEnabled())return {mode:'read_only',scopeToken:b.scope,canSend:false,canUpload:false,online:false};
  const online=!!b.cid&&await assistantOnline();
  return {mode:'personal',scopeToken:b.scope,canSend:true,canUpload:true,canOpenFiles:!!b.cid,online,...(setup?{setup}:{}),
    ...(b.restoredFrom ? {restoredFrom:b.restoredFrom} : {})};
 });
 // The first conversation: setup answers and the Assistant's lines are kept like any other message.
 app.post(base+'/setup',async request=>{
  const body=(request.body??{}) as Record<string,unknown>;
  if(body.action==='open'){
   browser.set(request,auth.authenticate(request,true));
   if(assistantConfigured())throw new FleetError('conflict','Your agent is already set up');
   const s=openChat(stateRoot());
   try{const scope=openFirstSetup(s);return {scopeToken:scope,setup:setupView(s,scope)}}
   finally{s.close()}
  }
  current(request,true);
  if(body.action==='ready'&&!(assistantConversation()?.cid&&await assistantOnline()))
   throw new FleetError('conflict',`${ownAgentName('Your agent')} is not online yet`);
  const answer=setupAnswer(body);
  if(answer.action==='name')answer.name=await checkNewAgentName(answer.name);
  // The Assistant may have started while this request waited. Check the conversation again.
  const b=currentBinding(request,true);
  return {scopeToken:b.scope,setup:project(b,s=>answerSetup(s,b.scope,answer,assistantConfigured()))};
 });

 const guarded=new WeakMap<FastifyRequest,()=>boolean>();
 app.addHook('onSend',async(req,reply,payload)=>{
  const verifyProfile=profileReplies.get(req);
  if(verifyProfile && reply.statusCode<400){
    // Serialization may yield after a committed edit. Its guard includes
    // both the request's original chat binding and the account selection.
    try {verifyProfile();return payload}
    catch(error){
      if(!(error instanceof FleetError))throw error;
      reply.removeHeader('Content-Encoding').removeHeader('Content-Length').removeHeader('Content-Disposition');
      reply.code(statusFor(error.code)).type('application/json');
      await services.audit?.record({requestId:req.id,action:'profile.save',result:'response_withheld',errorCode:error.code});
      return JSON.stringify({error:error.toJSON()});
    }
  }
  const allowed=guarded.get(req);
  if(!allowed||reply.statusCode>=400||allowed())return payload;
  reply.removeHeader('Content-Encoding').removeHeader('Content-Length').removeHeader('Content-Disposition');
  reply.code(409).type('application/json');
  return JSON.stringify({error:{code:'conflict',message:'Conversation changed'}});
 });
 function checkTarget(req:FastifyRequest,state:AgentChatState,write:boolean){
  if(!state.binding)throw new FleetError('capability_unavailable','Personal conversation unavailable');
  if(write&&state.mode!=='personal')throw new FleetError('forbidden','Personal conversation is read only');
  const target=(write?req.body:req.query) as Record<string,unknown>|undefined;
  const b=state.binding;
  if(target?.scopeToken!==b.scope||target?.instance!==publicAgentChat(state).instance||
     target?.generation!==(write?b.generation:String(b.generation)))
    throw new FleetError('conflict','Conversation changed');
  return b;
 }
 app.get('/api/v1/agent-chats/summary',async req=>{
  auth.authenticate(req);
  const snapshot=agentChatSummaries();
  guarded.set(req,()=>currentResourcePayload(snapshot));
  return snapshot;
 });
 const personal='/api/v1/agents/:roleId/personal';
 const role=(req:FastifyRequest)=>(req.params as {roleId:string}).roleId;
 registerAssistantSettings(app,services,(req,write=false)=>{
  settingsAccess(req,write);
  const id=role(req);
  const validate=()=>{
    const state=resolveAgentChat(id);
    const binding=checkTarget(req,state,write);
    if(state.mode!=='personal')throw new FleetError('forbidden','Personal conversation is read only');
    return {...binding,since:0};
  };
  guarded.set(req,()=>{try{validate();return true}catch{return false}});
  return validate();
 },profileReplies,personal+'/settings',role);
 app.get(personal+'/capabilities',async req=>{
  auth.authenticate(req);
  const id=role(req),state=resolveAgentChat(id),binding=state.binding;
  if(!binding)return {mode:state.mode,canSend:false,canUpload:false};
  const description=publicAgentChat(state);
  const available=()=>{
    const now=resolveAgentChat(id);
    return now.mode===state.mode&&now.binding?.scope===binding.scope&&now.binding.generation===binding.generation;
  };
  guarded.set(req,available);
  try{project({...binding,since:0},s=>s.summary(binding.scope))}
  catch{return {mode:'unavailable',canSend:false,canUpload:false,reason:'storage_unavailable'}}
  let online=false;
  try{
    const control=await services.session(id);
    online=!!control.submitPromptV2&&(await control.describe()).features.includes('identity_bound_prompts');
  }catch{/* Stopped sessions keep their durable queue. */}
  const canSend=state.mode==='personal';
  return {roleId:id,instance:description.instance,scopeToken:binding.scope,generation:binding.generation,mode:state.mode,canSend,canUpload:canSend,canOpenFiles:canSend,online};
 });
 for(const routeBase of [base,personal]){
 const read=<T>(req:FastifyRequest,write:boolean,work:(s:ChatStore,b:ChatConfig)=>T):T=>{
  if(routeBase===base)return project(current(req,write),work);
  auth.authenticate(req,write);
  const id=role(req);
  const execute=(state:AgentChatState)=>{
    const b=checkTarget(req,state,write);
    guarded.set(req,()=>{
      try{checkTarget(req,resolveAgentChat(id),write);return true}catch{return false}
    });
    return project({...b,since:0},work);
  };
  return write?withAgentConversation(id,execute):execute(resolveAgentChat(id));
 };
 app.get(routeBase+'/summary',async req=>read(req,false,(s,b)=>({...s.summary(b.scope),scopeToken:b.scope})));
 for(const endpoint of ['messages','changes'])app.get(routeBase+'/'+endpoint,async request=>{
  const q=request.query as Record<string,string>;
  return read(request,false,(s,b)=>{
   const page=endpoint==='messages'?s.page(b.scope,{after:q.after===undefined?undefined:Number(q.after),before:q.before===undefined?undefined:Number(q.before),around:q.around,firstUnread:q.firstUnread==='true',
    limit:q.limit===undefined?undefined:Number(q.limit),unread:q.unread==='true'}):s.changes(b.scope,q.after);
   const linked=s.discussions(b.scope,page.items.filter(r=>r.side==='owner').map(r=>r.id));
   const deviceAction=routeBase===base&&chatEnabled()?pendingSetup(auth,browser.get(request)!.id,b.scope):undefined;
   const setup=routeBase===base?setupView(s,b.scope):undefined;
   return {...page,scopeToken:b.scope,deviceAction,setup,items:page.items.map(row=>{
    if(linked.has(row.id))return {...row,discussion:true};
    if(!row.statusId)return row;
    const card=findStatus(row.statusId);
    return {...row,...(card?.personal?.scope===b.scope&&card.personal.id===row.id?{card:publicStatus(card)}:{unavailable:true})};
   })};
  });
 });
 app.get(routeBase+'/messages/:messageId/channel',async req=>{
  const id=routeBase===base?'Assistant':role(req);
  const {messageId}=req.params as {messageId:string};
  const reference=read(req,false,(s,b)=>{
    const ref=s.discussions(b.scope,[messageId]).get(messageId);
    if(!ref)throw Error('not_found');
    return reopenReference(ref,id,b);
  });
  const result=await bounded(id,async signal=>verifyChannelReference(reference,await services.session(id),signal),true);
  read(req,false,(_s,b)=>channelTarget(reference,id,b));
  const previous=guarded.get(req);
  guarded.set(req,()=>{
   try{
    auth.authenticate(req);
    if(previous&&!previous())return false;
    const binding=routeBase===base?current(req):checkTarget(req,resolveAgentChat(id),false);
    channelTarget(reference,id,binding);return true;
   }catch{return false}
  });
  return result;
 });
 // A different route prevents older servers from silently stripping the reference.
 app.post(routeBase+'/messages/channel',async req=>{
  const id=routeBase===base?'Assistant':role(req);
  const target=(b:ChatConfig)=>channelTarget((req.body as {reference?:unknown})?.reference,id,b);
  const ref=read(req,true,(_s,b)=>target(b));
  const body=req.body as {key:string;text:string;attachment_ids?:unknown};
  if(body.attachment_ids!==undefined||typeof body.text!=='string'||!body.text.trim()||typeof body.key!=='string')
    throw new FleetError('invalid_request','Expected a private message without files');
  await bounded(id,async signal=>{
    const control=await services.session(id);
    await verifyChannelReference(ref,control,signal);
  },true);
  return read(req,true,(s,b)=>queueOwner(s,b,{key:body.key,text:body.text,reference:target(b)}));
 });
 app.post(routeBase+'/messages',async req=>read(req,true,(s,b)=>{
  if((req.body as {reference?:unknown})?.reference!==undefined)throw new FleetError('invalid_request','Use the channel discussion endpoint');
  const body=req.body as Parameters<typeof queueOwner>[2];
  const receipt=queueOwner(s,b,{key:body.key,text:body.text??'',attachment_ids:body.attachment_ids});
  return receipt;
 }));
 app.post(routeBase+'/seen',async req=>{
  const body=req.body as {ids?:string[];throughCursor?:string};
  // Give other clients a turn between batches. Each iteration reacquires the
  // agent lock and revalidates the original target before opening the store.
  for(;;){
   const done=read(req,true,(s,b)=>{
    if(body.ids!==undefined&&!Array.isArray(body.ids))throw Error('invalid_request');
    if(body.throughCursor!==undefined && (typeof body.throughCursor!=='string'||!/^\d+$/.test(body.throughCursor)))throw Error('invalid_request');
    const more=s.seen(b.scope,body.ids??[],body.throughCursor===undefined?undefined:Number(body.throughCursor),ids=>{
      markPersonalCardsSeen(b.cid,b.scope,ids);
    });
    return more?undefined:s.summary(b.scope);
   });
   if(done)return done;
   await new Promise<void>(resolve=>setImmediate(resolve));
  }
 });
 app.post(routeBase+'/uploads',{bodyLimit:MAX_ATTACHMENT_BODY},async req=>read(req,true,(s,b)=>{
  const body=req.body as {name:string;mime:string;data:string};
  if(typeof body.name!=='string'||typeof body.mime!=='string'||typeof body.data!=='string')throw Error('invalid_file');
  const bytes=Buffer.from(body.data,'base64');
  if(bytes.toString('base64')!==body.data)throw Error('invalid_file');
  return stageBytes(s,b.scope,'owner',body.name,body.mime||'application/octet-stream',bytes);
 }));
 const route=routeBase+'/messages/:id/files/:fileId';
 type Params={id:string;fileId:string};
 app.get<{Params:Params}>(route,async(req,reply)=>{
  const f=read(req,false,(s,b)=>loadFile(s,b.scope,req.params.id,req.params.fileId));
  reply.header('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(f.name).replace(/'/g,'%27'));
  return reply.type('application/octet-stream').send(f.bytes);
 });
 app.delete<{Params:Params}>(route,async req=>read(req,true,(s,b)=>{
  removeFile(s,b.scope,req.params.id,req.params.fileId);return {removed:true};
 }));
}
}
