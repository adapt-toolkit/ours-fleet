import {readCodexHistory} from '../native-codex-history.js';
import {withCodex,verifyCodexBinding} from '../native-codex-wake.js';
import type {NativeConversationTransport,NativeMessage} from './native-conversation.js';
import {FleetError} from './errors.js';
import {decideCodexApproval,readCodexApprovals} from '../native-codex-approvals.js';

type Item={id:string;type:string;text?:string;clientId?:string;phase?:string;content?:Array<{type:string;text?:string}>;moderation?:unknown;display?:{mode?:string}};
/**
 * Uses only read/queue RPCs plus the App's one fixed turn interrupt: the native terminal remains the controlling client
 * and its process is never stopped from here.
 */
export class NativeCodexConversation implements NativeConversationTransport {
 /** approvals: the directory where Fleet's worker holds this thread's approval requests for one App decision. */
 constructor(private socket:string,private threadId:string,private cid:string,private name:string,private guard:()=>void,private approvals?:string){}
 private permissions(){
  if(!this.approvals)return {};
  const {asks,outcomes,answers,stale}=readCodexApprovals(this.approvals);
  // A request whose App decision is on its way to Codex stays listed (pending, no longer answerable) until Codex settles
  // it; one whose connection is being re-established stays answerable (the App's card keeps its options).
  return {permissions:{asks:asks.map(({toolUseId,tool,title,at,answerable,sent,reconnecting})=>({toolUseId,tool,title,at,...(answerable?{answerable}:{}),
   ...(sent?{decided:'app' as const}:{}),...(reconnecting?{reconnecting}:{})})),outcomes,...(answers?{answers:true as const}:{}),...(stale?{stale:true as const}:{})}};
 }
 async decide(toolUseId:string,decision:'allow'|'deny'){
  this.guard();
  if(!this.approvals)throw new FleetError('capability_unavailable','Approve or deny this in the Codex terminal; the App cannot answer it.');
  const result=decideCodexApproval(this.approvals,toolUseId,decision);
  if(result==='unreachable'||result==='reconnecting')
   throw new FleetError('capability_unavailable','Couldn\'t reach Codex for this approval. It is still waiting in the session; try again in a moment, or answer it in the Codex terminal.');
  if(result==='not_held')throw new FleetError('stale_state','This request is no longer waiting for an App decision; answer it in the Codex terminal if it is still open there.');
  if(result==='answered')throw new FleetError('stale_state','This request was already answered.');
 }
 async read(){
  this.guard();
  return withCodex(this.socket,async request=>{
   let loaded:{thread:{status:{type:string};path?:string;turns:Array<{status:string;startedAt?:number;items:Item[]}>}};
   let fallback:Awaited<ReturnType<typeof readCodexHistory>>|undefined;
   try{loaded=await request('thread/read',{threadId:this.threadId,includeTurns:true}) as typeof loaded;}
   catch(error){
     if(!/list_turns is not supported/.test(String(error)))throw error;
     loaded=await request('thread/read',{threadId:this.threadId,includeTurns:false}) as typeof loaded;
     if(!loaded.thread.path)throw new FleetError('capability_unavailable','Native history path is unavailable');
     fallback=await readCodexHistory(loaded.thread.path,this.threadId);
   }
   const messages:NativeMessage[]=[];let cursor:string|null=null;
   for(const turn of loaded.thread.turns)for(const item of turn.items){
     if(item.type!=='userMessage'&&item.type!=='agentMessage')continue;
     if(item.moderation||item.display?.mode==='hide'||item.display?.mode==='block')continue;
     const text=item.type==='agentMessage'?item.text??'':(item.content??[]).filter(c=>c.type==='text').map(c=>c.text??'').join('\n');
     if(!text)continue;
     messages.push({id:item.id,role:item.type==='userMessage'?'user':'assistant',text,clientId:item.clientId,...(turn.startedAt?{at:new Date(turn.startedAt*1000).toISOString()}:{})});
   }
   const queued:string[]=[];cursor=null;
   do{const page=await request('thread/queue/list',{threadId:this.threadId,cursor,limit:100}) as {data:Array<{clientUserMessageId?:string}>;nextCursor:string|null};for(const item of page.data)if(item.clientUserMessageId)queued.push(item.clientUserMessageId);cursor=page.nextCursor;}while(cursor);
   const finished=loaded.thread.turns.flatMap(turn=>turn.status==='completed'||turn.status==='failed'||turn.status==='interrupted'?turn.items.filter(item=>item.type==='userMessage'&&item.clientId).map(item=>({clientId:item.clientId!,outcome:turn.status==='completed'?'completed' as const:turn.status==='interrupted'?'cancelled' as const:'failed' as const})):[]);
   this.guard();
   if(loaded.thread.status.type==='notLoaded')throw new FleetError('role_not_found','Native runtime is unloaded');
   return {messages:fallback?.messages??messages,queued,finished:fallback?.finished??finished,status:loaded.thread.status.type==='idle'?'idle' as const:'busy' as const,...this.permissions()};
  });
 }
 /**
  * End the thread's running turn: exactly the turn read as in progress now (an interrupt never reaches a later turn);
  * requested:false when no turn runs. The App Server ends it the way the terminal's own interrupt does.
  */
 async interrupt(_commandId:string):Promise<{requested:boolean}>{
  this.guard();
  return withCodex(this.socket,async request=>{
   const loaded=await request('thread/read',{threadId:this.threadId,includeTurns:true}) as {thread:{turns:Array<{id?:string;status:string}>}};
   const running=[...loaded.thread.turns].reverse().find(turn=>turn.status==='inProgress'&&typeof turn.id==='string');
   if(!running)return {requested:false};
   this.guard();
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
 async submit(text:string,clientId:string){
  this.guard();
  if(!await verifyCodexBinding(this.socket,this.threadId,this.cid,this.name))throw new FleetError('conflict','Native Ours identity changed');
  await withCodex(this.socket,async request=>{
   this.guard();
   await request('thread/queue/add',{threadId:this.threadId,clientUserMessageId:clientId,input:[{type:'text',text,text_elements:[]}]});
  });
 }
}
