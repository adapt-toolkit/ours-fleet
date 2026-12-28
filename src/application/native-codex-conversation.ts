import {codexReply,readCodexHistory, visibleCodexMessage, type CodexMessageItem as Item} from '../native-codex-history.js';
import {CodexRequestError,withCodex,verifyCodexBinding,codexActivity} from '../native-codex-wake.js';
import type {NativeConversationTransport,NativeFeedInput,NativeMessage,NativeTool} from './native-conversation.js';
import {FleetError} from './errors.js';
import {decideCodexApproval,readCodexApprovals,readCodexSettings} from '../native-codex-approvals.js';
import {toolTitle,withCodexLive,withCodexLiveTools} from '../native-codex-live.js';
import {codexToolFields,toolItem} from '../session/codex-app-server.js';
import type {NativeChoice} from '../session/native-requests.js';

type CodexModel={model:string;displayName?:string;hidden?:boolean;supportedReasoningEfforts?:Array<{reasoningEffort:string;description?:string}>};
/** The model catalogue is re-read at most this often (`model/list`); settings themselves are never cached here. */
const MODELS_MS=300_000;
/**
 * The approval policies and sandbox modes the App Server protocol (v2) accepts in thread/settings/update, identical in
 * Codex 0.162.1 and 0.166.0: these are the protocol's own variants, not a catalogue of ours. A granular approval policy
 * (experimental) is shown but not offered; the external sandbox is not offered.
 */
export const CODEX_APPROVAL_POLICIES=['untrusted','on-request','never'] as const;
export const CODEX_SANDBOX_MODES=['readOnly','workspaceWrite','dangerFullAccess'] as const;
/** Each offered sandbox mode with its fields explicit, as the protocol's generated types require. */
const CODEX_SANDBOX_POLICY:Record<typeof CODEX_SANDBOX_MODES[number],object>={
 readOnly:{type:'readOnly',networkAccess:false},
 workspaceWrite:{type:'workspaceWrite',writableRoots:[],networkAccess:false,excludeTmpdirEnvVar:false,excludeSlashTmp:false},
 dangerFullAccess:{type:'dangerFullAccess'}};


/**
 * Human input may join the exact active turn. The native terminal remains the controlling client
 * and its process is never stopped from here.
 */
export class NativeCodexConversation implements NativeConversationTransport {
 /** approvals: the directory where Fleet's worker holds this thread's approval requests for one App decision. */
 constructor(private socket:string,private threadId:string,private cid:string,private name:string,private guard:()=>void,private approvals?:string){}
 private models?:{at:number;data:CodexModel[]};
 private profiles?:{at:number;cwd?:string;data:Array<{id:string;description?:string}>};
 /** The permission profiles this thread may switch to (`permissionProfile/list`, allowed ones only); empty when unavailable. */
 private async allowedProfiles(request:(method:string,params:object)=>Promise<unknown>){
  const cwd=this.approvals?readCodexSettings(this.approvals)?.cwd:undefined;
  if(this.profiles&&this.profiles.cwd===cwd&&Date.now()-this.profiles.at<MODELS_MS)return this.profiles.data;
  const data:Array<{id:string;description?:string}>=[];
  let cursor:string|null=null;
  do{const page=await request('permissionProfile/list',{cursor,limit:100,...(cwd?{cwd}:{})}) as {data?:Array<{id?:unknown;description?:unknown;allowed?:unknown}>;nextCursor?:string|null};
   for(const p of page.data??[])if(p?.allowed===true&&typeof p.id==='string'&&p.id&&p.id.length<=200)
    data.push({id:p.id,...(typeof p.description==='string'&&p.description?{description:p.description.slice(0,300)}:{})});
   cursor=page.nextCursor??null;}while(cursor&&data.length<100);
  this.profiles={at:Date.now(),...(cwd?{cwd}:{}),data};
  return data;
 }
 /** The running Codex's model catalogue (`model/list`, visible models), re-read every few minutes; empty when unavailable. */
 private async catalogue(request:(method:string,params:object)=>Promise<unknown>):Promise<CodexModel[]>{
  if(this.models&&Date.now()-this.models.at<MODELS_MS)return this.models.data;
  const data:CodexModel[]=[];
  let cursor:string|null=null;
  do{const page=await request('model/list',{cursor,limit:100}) as {data?:CodexModel[];nextCursor?:string|null};
   for(const m of page.data??[])if(typeof m?.model==='string'&&m.model&&!m.hidden)data.push(m);
   cursor=page.nextCursor??null;}while(cursor&&data.length<200);
  this.models={at:Date.now(),data};
  return data;
 }
 /**
  * The thread's settings as Codex last reported them to Fleet's worker (resume response, then thread/settings/updated),
  * and the options the running Codex offers (its model catalogue, and that model's efforts). Only while the worker runs.
  */
 private settings(models:CodexModel[],profiles:Array<{id:string;description?:string}>=[]){
  if(!this.approvals||!readCodexApprovals(this.approvals).answers)return {};
  const reported=readCodexSettings(this.approvals);
  if(!reported)return {};
  const {model,effort,approvalPolicy,sandbox,profile,at}=reported;
  // The active one is a value the App can show among its options: an allowed profile, or a protocol sandbox mode.
  const permissionsShown=profile?profiles.some(p=>p.id===profile):!!sandbox&&(CODEX_SANDBOX_MODES as readonly string[]).includes(sandbox);
  // A named profile stands in for the sandbox: one or the other is shown, never both. Both option lists are offered
  // (the App switches between them as one change); the profiles are only those Codex allows here.
  return {settings:{...(model?{model}:{}),...(effort?{effort}:{}),...(approvalPolicy?{approvals:approvalPolicy}:{}),...(profile?{profile}:sandbox?{sandbox}:{})},settingsAt:at,
   settingsOptions:{
    ...(models.length?{model:models.map(m=>({value:m.model,...(m.displayName?{label:m.displayName}:{})})),
     effort:Object.fromEntries(models.map(m=>[m.model,(m.supportedReasoningEfforts??[]).filter(e=>typeof e?.reasoningEffort==='string').map(e=>({value:e.reasoningEffort}))]))}:{}),
    // Offered only while the session reports a value the App can show among them (a granular policy is not).
    ...(approvalPolicy&&(CODEX_APPROVAL_POLICIES as readonly string[]).includes(approvalPolicy)?{approvals:CODEX_APPROVAL_POLICIES.map(value=>({value}))}:{}),
    ...(permissionsShown?{sandbox:CODEX_SANDBOX_MODES.map(value=>({value}))}:{}),
    ...(permissionsShown&&profiles.length?{profile:profiles.map(p=>({value:p.id,...(p.description?{label:p.description}:{})}))}:{})}};
 }
 /**
  * Change this thread's model or effort for its next turns (`thread/settings/update`: scoped to this thread, never the
  * person's defaults). Only values the running Codex lists. Its empty reply only acknowledges the request; the change is
  * applied when Codex reports it (thread/settings/updated, recorded by Fleet's worker).
  */
 async updateSettings(_commandId:string,change:{model?:string;effort?:string;approvals?:string;sandbox?:string;profile?:string},guard?:()=>void){
  this.guard();
  if(!this.approvals||!readCodexApprovals(this.approvals).answers)
   throw new FleetError('capability_unavailable','Ours isn\'t connected to this Codex session\'s settings right now. Change it in the Codex terminal.');
  return withCodex(this.socket,async request=>{
   const models=change.model!==undefined||change.effort!==undefined?await this.catalogue(request):[];
   const current=readCodexSettings(this.approvals!);
   const model=models.find(m=>m.model===(change.model??current?.model));
   if(change.model!==undefined&&!model)throw new FleetError('invalid_request','This Codex session doesn\'t offer that model.');
   if(change.effort!==undefined&&!(model?.supportedReasoningEfforts??[]).some(e=>e.reasoningEffort===change.effort))
    throw new FleetError('invalid_request','That effort isn\'t available for this model.');
   if(change.approvals!==undefined&&!(CODEX_APPROVAL_POLICIES as readonly string[]).includes(change.approvals))
    throw new FleetError('invalid_request','Codex doesn\'t offer that approval policy here.');
   if(change.sandbox!==undefined&&!(CODEX_SANDBOX_MODES as readonly string[]).includes(change.sandbox))
    throw new FleetError('invalid_request','Codex doesn\'t offer that sandbox here.');
   if(change.profile!==undefined&&!(await this.allowedProfiles(request)).some(p=>p.id===change.profile))
    throw new FleetError('invalid_request','Codex didn\'t allow this profile.');
   this.guard();
   guard?.();
   // A sandbox mode is sent with its fields explicit (the protocol's own defaults: no extra writable roots, no network).
   // Only a change of the sandbox itself sends it: a model, effort, approval or profile change never touches it.
   return request('thread/settings/update',{threadId:this.threadId,...(change.model!==undefined?{model:change.model}:{}),...(change.effort!==undefined?{effort:change.effort}:{}),
    ...(change.approvals!==undefined?{approvalPolicy:change.approvals}:{}),...(change.sandbox!==undefined?{sandboxPolicy:CODEX_SANDBOX_POLICY[change.sandbox as typeof CODEX_SANDBOX_MODES[number]]}:{}),
    ...(change.profile!==undefined?{permissions:change.profile}:{})})
    .then(() => undefined)
    .catch(error => {
      if (error instanceof CodexRequestError && error.delivery === 'unconfirmed') return 'unconfirmed' as const;
      if (error instanceof CodexRequestError && error.delivery === 'rejected')
        throw new FleetError('rejected', 'Codex declined the setting.', {details:{delivery:'rejected'}});
      throw error;
    });
  }).catch(error => {
    // Connection, initialization and discovery failures precede the only
    // mutation above. Preserve local authorization and validation failures.
    if (error instanceof FleetError) throw error;
    throw new FleetError('rejected', 'Could not send this setting to Codex.', {details:{delivery:'not_sent'}});
  });
 }
 private permissions(){
  if(!this.approvals)return {};
  const {asks,outcomes,answers,stale}=readCodexApprovals(this.approvals);
  // A request whose App decision is on its way to Codex stays listed (pending, no longer answerable) until Codex settles
  // it; one whose connection is being re-established stays answerable (the App's card keeps its options).
  // `choices`: what this request offers, in Codex's order (absent: answered in the terminal only).
  return {permissions:{asks:asks.map(({toolUseId,tool,title,at,answerable,sent,reconnecting,choices})=>({toolUseId,tool,title,at,...(answerable?{answerable}:{}),
   ...(choices?{choices}:{}),
   ...(sent?{decided:'app' as const}:{}),...(reconnecting?{reconnecting}:{})})),outcomes,...(answers?{answers:true as const}:{}),...(stale?{stale:true as const}:{})}};
 }
 async decide(toolUseId:string,decision:'allow'|'deny',choice:NativeChoice={},expectedOffer?:string){
  this.guard();
  if(!this.approvals)throw new FleetError('capability_unavailable','Approve or deny this in the Codex terminal; the App cannot answer it.');
  if(choice.suggestion!==undefined||choice.message!==undefined||choice.stop!==undefined)throw new FleetError('invalid_request','Invalid permission decision');
  const result=decideCodexApproval(this.approvals,toolUseId,decision,{...(choice.offered!==undefined?{offered:choice.offered}:{}),...(choice.scope?{scope:choice.scope}:{})},expectedOffer);
  if(result==='not_offered')throw new FleetError('stale_state','That choice is no longer offered for this request.');
  if(result==='unreachable'||result==='reconnecting')
   throw new FleetError('capability_unavailable','Couldn\'t reach Codex for this approval. It is still waiting in the session; try again in a moment, or answer it in the Codex terminal.');
  if(result==='not_held')throw new FleetError('stale_state','This request is no longer waiting for an App decision; answer it in the Codex terminal if it is still open there.');
  if(result==='answered')throw new FleetError('stale_state','This request was already answered.');
 }
 async read(desktopPath?:string){
  this.guard();
  return withCodex(this.socket,async request=>{
   let loaded:{thread:{id:string;status:{type:string};path?:string;turns:Array<{id?:string;status:string;startedAt?:number;items:Item[]}>}};
   let fallback:Awaited<ReturnType<typeof readCodexHistory>>|undefined;
   try{loaded=await request('thread/read',{threadId:this.threadId,includeTurns:true}) as typeof loaded;}
   catch(error){
     if(!/list_turns is not supported/.test(String(error)))throw error;
     loaded=await request('thread/read',{threadId:this.threadId,includeTurns:false}) as typeof loaded;
     if(!loaded.thread.path)throw new FleetError('capability_unavailable','Native history path is unavailable');
     fallback=await readCodexHistory(loaded.thread.path,this.threadId);
   }
   if(loaded.thread.id!==this.threadId)throw new FleetError('role_not_found','Codex thread changed');
   const messages:NativeMessage[]=[];const tools:NativeTool[]=[];const replyByTurn=new Map<string,ReturnType<typeof codexReply>>();let cursor:string|null=null;
   for(const turn of loaded.thread.turns){
    // The turn's output belongs to its input only when the turn holds exactly one input and it is an App one.
    const inputs=turn.items.filter(item=>item.type==='userMessage');
    const reply=codexReply(inputs.map(item=>item.clientId));
    const {replyTo}=reply;
    if(turn.id)replyByTurn.set(turn.id,reply);
    for(const item of turn.items){
     const tool=item.type!=='userMessage'&&item.type!=='agentMessage'&&item.id?toolItem(item as Record<string,unknown>):undefined;
     if(tool){tools.push({id:item.id!,title:toolTitle(tool.title),...(tool.status?{status:tool.status}:{}),kind:item.type,...codexToolFields(item as Record<string,unknown>),...(replyTo?{replyTo}:{})});continue;}
     const message=visibleCodexMessage(item,turn.startedAt);
     if(message)messages.push({...message,clientId:item.clientId,...(item.type==='agentMessage'?reply:{})});
    }
   }
   const queued:string[]=[];cursor=null;
   if(!desktopPath) do{const page=await request('thread/queue/list',{threadId:this.threadId,cursor,limit:100}) as {data:Array<{clientUserMessageId?:string}>;nextCursor:string|null};for(const item of page.data)if(item.clientUserMessageId)queued.push(item.clientUserMessageId);cursor=page.nextCursor;}while(cursor);
   const finished=loaded.thread.turns.flatMap(turn=>turn.status==='completed'||turn.status==='failed'||turn.status==='interrupted'?turn.items.filter(item=>item.type==='userMessage'&&item.clientId).map(item=>({clientId:item.clientId!,outcome:turn.status==='completed'?'completed' as const:turn.status==='interrupted'?'cancelled' as const:'failed' as const})):[]);
   this.guard();
   if(desktopPath){
    if(loaded.thread.path!==desktopPath || loaded.thread.status.type!=='notLoaded')throw new FleetError('role_not_found','Desktop session changed');
    return {messages:fallback?.messages??messages,tools,queued:[],status:'idle' as const};
   }
   if(loaded.thread.status.type==='notLoaded')throw new FleetError('role_not_found','Native runtime is unloaded');
   const connected=!!this.approvals&&readCodexApprovals(this.approvals).answers;
   const models=connected?await this.catalogue(request).catch(()=>[]):[];
   const profiles=connected?await this.allowedProfiles(request).catch(()=>[]):[];
   // Agent messages and tool calls Codex is still streaming (thread/read holds only persisted ones), from the worker's own
   // subscription. A live row belongs to the turn Codex streamed it in (never to whichever turn runs now): it answers
   // that turn's App input when persisted history shows that turn with exactly one.
   const persisted=fallback?.messages??messages;
   const shown=this.approvals?withCodexLive(this.approvals,this.threadId,persisted,(id,text,turnId):NativeMessage=>({id,role:'assistant',text,...(replyByTurn.get(turnId)??{chatActivityUnverified:true})})):persisted;
   const shownTools=this.approvals?withCodexLiveTools(this.approvals,this.threadId,tools,(tool,turnId):NativeTool=>{const replyTo=replyByTurn.get(turnId)?.replyTo;return {...tool,...(replyTo?{replyTo}:{})};}):tools;
   return {feedReplies:true,messages:shown,...(shownTools.length?{tools:shownTools}:{}),queued,finished:fallback?.finished??finished,status:loaded.thread.status.type==='idle'?'idle' as const:'busy' as const,...this.permissions(),...this.settings(models,profiles)};
  });
 }
 /**
  * End the thread's running turn: exactly the turn read as in progress now (an interrupt never reaches a later turn);
  * requested:false when no turn runs. The App Server ends it the way the terminal's own interrupt does.
  */
 async interrupt(_commandId:string,guard?:()=>void):Promise<{requested:boolean}>{
  this.guard();
  return withCodex(this.socket,async request=>{
   const loaded=await request('thread/read',{threadId:this.threadId,includeTurns:true}) as {thread:{turns:Array<{id?:string;status:string}>}};
   const running=[...loaded.thread.turns].reverse().find(turn=>turn.status==='inProgress'&&typeof turn.id==='string');
   if(!running)return {requested:false};
   this.guard();
   guard?.();
   try{await request('turn/interrupt',{threadId:this.threadId,turnId:running.id});}
   catch(error){
    // The turn ended between the read and the request: nothing is running any more.
    const again=await request('thread/read',{threadId:this.threadId,includeTurns:true}) as {thread:{turns:Array<{id?:string;status:string}>}};
    if(!again.thread.turns.some(turn=>turn.id===running.id&&turn.status==='inProgress'))return {requested:false};
    throw error;
   }
   return {requested:true};
  });
 }
 async submit(text:string,clientId:string,feed?:NativeFeedInput){
  let attempted=false;
  try{
   this.guard();
   await withCodex(this.socket,async request=>{
   const send=async(method:'turn/start'|'turn/steer'|'thread/queue/add',params:object)=>{
    feed?.guard?.();
    attempted=true;
    const result=await request(method,params) as {turn?:{id:string};turnId?:string;queuedSubmission?:{id:string;clientUserMessageId?:string}};
    if(!feed)return;
    const entry=result?.queuedSubmission;
    const acknowledged=method==='turn/start'?result?.turn?.id:method==='turn/steer'?result?.turnId===expectedTurnId:
      entry?.id&&entry.clientUserMessageId===clientId;
    if(!acknowledged)throw new CodexRequestError('unconfirmed','Codex did not confirm the submitted input.');
   };
   const threadId=this.threadId;
   const {thread}=await request('thread/read',{threadId,includeTurns:false}) as {thread:{id:string;status:{type:string;activeFlags?:string[]}}};
   if(thread.id!==threadId||thread.status.type==='notLoaded')throw new FleetError('role_not_found','Native runtime is unloaded');
   const input=[{type:'text',text,text_elements:[]}];
   const params={threadId,clientUserMessageId:clientId,input};
   // Only explicit human messages steer. Never turn a mail wake or a pending decision into steering.
   let expectedTurnId:string|undefined;
   if(codexActivity(thread.status)==='running'){
    try{
     const page=await request('thread/turns/list',{threadId,limit:1,sortDirection:'desc'}) as {data:{status:string;id:string}[]};
     if(page.data[0]?.status==='inProgress')expectedTurnId=page.data[0].id;
    }catch(error){
     if(!/unsupported|not supported|unknown method|method not found/i.test(String(error)))throw error;
     // Older servers can expose an active turn through thread/read only.
     try{
      const result=await request('thread/read',{threadId,includeTurns:true}) as {thread:{turns:{status:string;id:string}[]}};
      expectedTurnId=result.thread.turns.reverse().find(turn=>turn.status==='inProgress')?.id;
     }catch(fallback){if(!/list_turns is not supported/.test(String(fallback)))throw fallback;}
    }
   }
   this.guard();
   if(!await verifyCodexBinding(this.socket,threadId,this.cid,this.name))throw new FleetError('conflict','Native Ours identity changed');
   this.guard();
   // A passive native queue can stay undrained without a foreground client.
   // Starting an idle thread is an explicit user action. Never replay a lost response.
   if(thread.status.type==='idle'){
    await send('turn/start',params);
    return;
   }
   if(expectedTurnId){
    // A lost acknowledgement must never trigger a second submission.
    try{await send('turn/steer',{...params,expectedTurnId});return;}
    catch(error){
     // The server explicitly rejected the steer because the observed turn ended.
     if(!(error instanceof CodexRequestError)||error.delivery!=='rejected'||error.message!=='no active turn to steer')throw error;
     attempted=false;
     const latest=await request('thread/read',{threadId,includeTurns:false}) as {thread:typeof thread};
     if(latest.thread.id!==threadId||latest.thread.status.type==='notLoaded')throw new FleetError('role_not_found','Native runtime is unloaded');
     this.guard();
     if(!await verifyCodexBinding(this.socket,threadId,this.cid,this.name))throw new FleetError('conflict','Native Ours identity changed');
     this.guard();
     if(latest.thread.status.type==='idle'){
      await send('turn/start',params);
      return;
     }
    }
   }
   await send('thread/queue/add',params);
   });
  }catch(error){
   if(!attempted||(error instanceof CodexRequestError&&error.delivery!=='unconfirmed'))feed?.notSent?.();
   throw error;
  }
 }
}
