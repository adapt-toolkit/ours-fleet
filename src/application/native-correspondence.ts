import { nativeTraits } from '../harness/native-traits.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {atomicPrivateWrite} from '../agent-ours/state.js';
import {ConversationEventStore} from '../session/conversation-store.js';
import {startConversationReplay, type ConversationReplayRequest} from '../session/conversation-replay.js';
import type {ConversationEventV1,ConversationObservationState,PromptReceipt} from '../session/conversation-types.js';
import type {SessionSnapshot} from '../session/types.js';
import type {RoleSessionControl,LegacyConversationFollowRequest,PassiveConversationFollow} from './session-control.js';
import {conversationTailPage} from './conversation-history.js';
import {FleetError} from './errors.js';

export interface NativeMail {wire_id:string;dir:'in'|'out';text:string;date?:string}
export interface NativeMailbox {
  history():Promise<NativeMail[]>;
  send(text:string):Promise<{wire_id:string|null}>;
}
interface Options {id:string;cid:string;harness:'claude'|'codex';directory:string;connected():boolean;mailbox:NativeMailbox}
type Command = {digest:string;receipt:PromptReceipt;status:'intent'|'sent';wireId?:string|null};
const textBlock = (text:string) => ({type:'text' as const,text,bytes:Buffer.byteLength(text)});

/** Mail-only implementation of Fleet's existing conversation contract. It never controls the native terminal. */
export class NativeCorrespondence implements RoleSessionControl {
  private store:ConversationEventStore;
  private generation:string;
  private seen=new Set<string>();
  private outgoing=new Set<string>();
  private listeners=new Set<(state:ConversationObservationState)=>void>();
  private revision=0;
  private syncing?:Promise<void>;
  private sending=Promise.resolve();
  private timer?:ReturnType<typeof setInterval>;
  private follows=0;
  private failed=false;
  private disposed=false;
  constructor(private options:Options){
    this.generation=`native-mail:${options.cid}`;
    this.store=new ConversationEventStore(join(options.directory,'.conversation'),{roleId:options.id});
    for(let after: string|undefined;;){
      const page=this.store.page({after,limit:1000});
      for(const event of page.events)if(event.messageId?.startsWith('mail:'))this.seen.add(event.messageId.slice(5));
      if(!page.hasMore)break;after=page.nextCursor;
    }
    for(const file of readdirSync(options.directory).filter(n=>/^command-[a-f0-9]+\.json$/.test(n))){
      const row=JSON.parse(readFileSync(join(options.directory,file),'utf8')) as Command;
      if(row.wireId)this.outgoing.add(row.wireId);
    }
    // Receipt generations survive web restarts; unknown in-flight sends are not replayed.
    for(const prompt of this.store.openPrompts())this.store.append({sessionGeneration:this.generation,kind:'turn.completed',promptId:prompt.promptId,payload:{outcome:'unknown_after_restart'}});
  }
  private assertConnected(){if(this.disposed||!this.options.connected())throw new FleetError('role_not_found','Native participant is disconnected');}
  private state():ConversationObservationState{return {
    sessionGeneration:this.generation,stateRevision:this.revision,ledgerBarrier:Number(this.store.lastCursor()??0),
    alive:!this.disposed&&this.options.connected(),readiness:this.options.connected()?'idle':'offline',queueDepth:0,pendingPermissionIds:[],
    pendingPrompts:[],pendingPromptCount:0,activePromptIds:[],pendingPermissions:[],commands:[],historyDegraded:this.store.degraded,
    ...(this.failed?{observationFailure:'capture_failed' as const}:{}),
  };}
  private changed(){this.revision++;for(const listener of this.listeners)listener(this.state());}
  async describe(){return {backend:nativeTraits[this.options.harness].backend,protocolVersion:3,features:['conversation_v3','conversation_live_complete'],snapshot:await this.snapshot()};}
  async snapshot():Promise<SessionSnapshot>{return {backend:nativeTraits[this.options.harness].backend,alive:this.options.connected(),readiness:this.options.connected()?'idle':'failed',sessionId:this.generation};}
  async recentOutput(){return {events:[],truncated:false};}
  async sendText(text:string){const receipt=await this.submitPromptV2({commandId:randomUUID(),text,actorBrowserSession:'legacy',source:'owner_admin_console'});return {accepted:true,promptId:receipt.promptId,queuedBehind:0,terminalOutcomeKnown:false,detail:'Ours mail accepted; terminal remains independently controlled'};}
  async sync(){
    if(this.syncing)return this.syncing;
    this.syncing=this.sending.then(async()=>{
      this.assertConnected();
      const messages=await this.options.mailbox.history();
      this.assertConnected();
      for(const mail of messages){
        if(this.seen.has(mail.wire_id)||this.outgoing.has(mail.wire_id))continue;
        this.store.append({sessionGeneration:this.generation,kind:'message.replace',messageId:`mail:${mail.wire_id}`,
          source:mail.dir==='in'?'agent':'owner_admin_console',...(mail.date?{at:mail.date}:{}),
          payload:{role:mail.dir==='in'?'assistant':'user',content:textBlock(mail.text)}});
        this.seen.add(mail.wire_id);
      }
      this.failed=false;this.changed();
    }).catch(error=>{this.failed=true;this.changed();throw error;}).finally(()=>{this.syncing=undefined;});
    this.sending=this.syncing.then(()=>{},()=>{});
    return this.syncing;
  }
  async conversationPage(request:{after?:string;limit?:number}={}){await this.sync();return {...this.store.page(request),snapshot:this.state()};}
  async conversationTail(request:{before?:string;limit?:number;signal?:AbortSignal}={}){await this.sync();return conversationTailPage(this.options.directory,request,this.state(),undefined,request.signal);}
  async submitPromptV2(request:{commandId:string;text:string;actorBrowserSession:string;source:'owner_admin_console';expectedSessionGeneration?:string;requireIdle?:boolean}):Promise<PromptReceipt>{
    const run=async()=>{
      this.assertConnected();
      if(request.requireIdle)throw new FleetError('capability_unavailable','Native terminal idle state is controlled by its operator');
      if(request.expectedSessionGeneration&&request.expectedSessionGeneration!==this.generation)throw new FleetError('stale_state','Participant generation changed');
      if(!request.commandId||!request.text.trim())throw new FleetError('invalid_request','A command ID and nonempty message are required');
      const digest=ConversationEventStore.bodyDigest(request.text);
      const path=join(this.options.directory,`command-${createHash('sha256').update(request.commandId).digest('hex')}.json`);
      if(existsSync(path)){
        const previous=JSON.parse(readFileSync(path,'utf8')) as Command;
        if(previous.digest!==digest)throw new FleetError('idempotency_conflict','Command ID was already used for different text');
        if(previous.status!=='sent')throw new FleetError('conflict','Mail delivery outcome is unknown. Check correspondence before sending a new message.');
        return previous.receipt;
      }
      // Finish any concurrent history capture before admitting a send, so its outgoing row cannot race the receipt.

      const promptId=randomUUID();
      const event=this.store.append({sessionGeneration:this.generation,kind:'prompt.admitted',promptId,commandId:request.commandId,source:'owner_admin_console',actor:{browserSession:request.actorBrowserSession},payload:{text:textBlock(request.text),queuedBehind:0}});
      const receipt:PromptReceipt={commandId:request.commandId,promptId,state:'queued',queuedBehind:0,acceptedAt:event.at,eventCursor:String(event.seq),sessionGeneration:this.generation};
      atomicPrivateWrite(path,{digest,receipt,status:'intent'} satisfies Command);
      try{
        this.assertConnected();
        const sent=await this.options.mailbox.send(request.text);
        if(sent.wire_id)this.outgoing.add(sent.wire_id);
        atomicPrivateWrite(path,{digest,receipt,status:'sent',wireId:sent.wire_id} satisfies Command);
        this.store.append({sessionGeneration:this.generation,kind:'turn.completed',promptId,source:'owner_admin_console',payload:{outcome:'completed',stopReason:'Ours mail accepted; this does not assert completion of a native model turn'}});
        this.changed();return receipt;
      }catch(error){
        this.store.append({sessionGeneration:this.generation,kind:'turn.completed',promptId,payload:{outcome:'inconclusive',stopReason:'Mail acceptance could not be confirmed; automatic resend is disabled'}});
        this.changed();throw error;
      }
    };
    const result=this.sending.then(run);this.sending=result.then(()=>{},()=>{});return result;
  }
  observeConversation(listener:(state:ConversationObservationState)=>void){this.listeners.add(listener);return {snapshot:this.state(),unsubscribe:()=>{this.listeners.delete(listener);}};}
  subscribeConversation(listener:(event:ConversationEventV1)=>void){return this.store.subscribe(listener);}
  subscribeConversationFailure(listener:(generation:string)=>void){return this.store.subscribeFailure(listener);}
  replayConversation(request:ConversationReplayRequest){return this.store.replay(request);}
  async followConversation(request:LegacyConversationFollowRequest|PassiveConversationFollow){
    await this.sync();
    this.follows++;
    if(!this.timer){this.timer=setInterval(()=>{if(!this.options.connected())this.changed();else void this.sending.then(()=>this.sync()).catch(()=>{});},1000);this.timer.unref();}
    let release:()=>void;
    if('controller' in request){
      const follow=startConversationReplay(this,request,{replay:request.onReplay,ready:request.onReady,event:request.onEvent,state:request.onState,close:request.onClose});
      release=follow.close;
    }else{
      request.onPage({...this.store.page({after:request.after}),snapshot:this.state()});
      release=this.store.subscribe(request.onEvent);
    }
    let closed=false;
    return {close:()=>{if(closed)return;closed=true;release();if(!--this.follows){clearInterval(this.timer);this.timer=undefined;}}};
  }
  close(){this.disposed=true;clearInterval(this.timer);this.changed();this.store.close();this.listeners.clear();}
}
