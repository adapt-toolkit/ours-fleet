import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createInterface} from 'node:readline';
import type {NativeMessage,NativeTranscript} from './application/native-conversation.js';

/** Read only the file named by thread/read, and verify its embedded thread ID. */
export async function readCodexHistory(path:string,threadId:string){
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 const messages=new Map<string,NativeMessage>();
 const clients=new Map<string,string[]>();
 const outcomes=new Map<string,'completed'|'cancelled'|'failed'>();
 try{
  const stat=await file.stat();if(!stat.isFile()||stat.uid!==process.getuid?.())throw Error('Native history must be a regular file owned by this user');
  const lines=createInterface({input:file.createReadStream(),crlfDelay:Infinity});
  let first=true;
  for await(const line of lines){
   if(!line)continue;
   let row:any;try{row=JSON.parse(line);}catch{continue;} // native writer may leave an incomplete final line
   const p=row.payload;
   if(first){first=false;if(row.type!=='session_meta'||p?.id!==threadId)throw Error('Native history thread identity mismatch');continue;}
   if(row.type!=='event_msg')continue;
   if(p.type==='task_complete')outcomes.set(p.turn_id,'completed');
   if(p.type==='turn_aborted')outcomes.set(p.turn_id,'cancelled');
   if(p.type!=='item_completed')continue;
   const item=p.item;
   if(p.thread_id!==threadId||!item?.id||!['UserMessage','AgentMessage'].includes(item.type))continue;
   const text=(item.content??[]).filter((b:any)=>b.type==='text'||b.type==='Text').map((b:any)=>b.text??'').join('\n');
   if(!text)continue;
   messages.set(item.id,{id:item.id,role:item.type==='UserMessage'?'user':'assistant',text,clientId:item.client_id,at:row.timestamp});
   if(item.type==='UserMessage'&&item.client_id)clients.set(p.turn_id,[...(clients.get(p.turn_id)??[]),item.client_id]);
  }
  if(first)throw Error('Native history has no session metadata');
  const finished:NonNullable<NativeTranscript['finished']>=[];
  for(const [turn,outcome] of outcomes)for(const clientId of clients.get(turn)??[])finished.push({clientId,outcome});
  return {messages:[...messages.values()],finished};
 }finally{await file.close().catch(()=>{});}
}

export type CodexMessageItem={id:string;type:string;text?:string;clientId?:string;phase?:string;content?:Array<{type:string;text?:string}>;moderation?:unknown;display?:{mode?:string}};
/** The live and saved views must suppress exactly the same provider items. */
export function visibleCodexMessage(item:CodexMessageItem,startedAt?:number):NativeMessage|undefined {
 if(item.type!=='userMessage'&&item.type!=='agentMessage')return;
 if(item.moderation||item.display?.mode==='hide'||item.display?.mode==='block')return;
 const text=item.type==='agentMessage'?item.text??'':(item.content??[]).filter(c=>c.type==='text').map(c=>c.text??'').join('\n');
 if(!text)return;
 return {id:item.id,role:item.type==='userMessage'?'user':'assistant',text,
  ...(startedAt?{at:new Date(startedAt*1000).toISOString()}:{})};
}
