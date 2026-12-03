import {readCodexHistory} from '../native-codex-history.js';
import {withCodex,verifyCodexBinding} from '../native-codex-wake.js';
import type {NativeConversationTransport,NativeMessage} from './native-conversation.js';
import {FleetError} from './errors.js';

type Item={id:string;type:string;text?:string;clientId?:string;phase?:string;content?:Array<{type:string;text?:string}>;moderation?:unknown;display?:{mode?:string}};
/** Uses only read/queue RPCs: the native terminal remains the controlling client. */
export class NativeCodexConversation implements NativeConversationTransport {
 constructor(private socket:string,private threadId:string,private cid:string,private name:string,private guard:()=>void){}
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
   return {messages:fallback?.messages??messages,queued,finished:fallback?.finished??finished,status:loaded.thread.status.type==='idle'?'idle' as const:'busy' as const};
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
