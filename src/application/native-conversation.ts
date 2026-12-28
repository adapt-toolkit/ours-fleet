import { nativeTraits } from '../harness/native-traits.js';
import { commandArguments } from '../session/command-arguments.js';
import {nativeModelSettings,nativeFieldOptions} from '../harness/native-model-settings.js';
import type {HarnessCapabilityDeps} from './harness-capabilities.js';
import type {Change} from '../session/model-settings.js';
import { canonicalAddress } from '../ours-address.js';
import type { AgentHistoryQuery } from '../agent-ours/correspondence.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {atomicPrivateWrite} from '../agent-ours/state.js';
import {ConversationEventStore} from '../session/conversation-store.js';
import {startConversationReplay, type ConversationReplayRequest} from '../session/conversation-replay.js';
import type {BoundedJson,ConversationEventV1,ConversationObservationState,ToolUpsertPayload,FeedReplyOrigin,PermissionRequestedPayload,PromptReceipt} from '../session/conversation-types.js';
import {startPermissionProjection} from '../statuses/permission-projection.js';
import {permissionOfferKey as offerKey,type AskChoices,type NativeChoice, type NativeCommandRun, type NativePermissionPolicy} from '../session/native-requests.js';
import type {NativeHarness} from '../native-participation.js';
import {nativePermissions} from '../harness/native-permissions.js';
import {listAuthorStatuses,recordPermissionResolution,SESSION_ENDED_REASON} from '../statuses/status-store.js';
import type {SessionSnapshot} from '../session/types.js';
import type {RoleSessionControl,LegacyConversationFollowRequest,PassiveConversationFollow} from './session-control.js';
import {conversationTailPage} from './conversation-history.js';
import {FleetError} from './errors.js';

/**
 * replyTo: the App input (clientId) whose native turn produced this output, when the transport can tell it exactly (Codex:
 * the turn holding that one input; Claude: the transcript's parent chain back to it). Unknown otherwise; never guessed.
 */
export interface NativeMessage {id:string;role:'user'|'assistant';text:string;clientId?:string;at?:string;feedReply?:FeedReplyOrigin;promptId?:string;chatActivityUnverified?:true;replyTo?:string}
/** A native tool call as its row shows it: the provider's own id, never renamed; bounded input and final output only. */
export interface NativeTool {id:string;title:string;status?:string;kind?:string;rawInput?:BoundedJson;rawOutput?:BoundedJson;replyTo?:string}
export interface NativeTranscript {status:'idle'|'busy'|'waiting'|'unavailable';messages:NativeMessage[];queued:string[];
 /** Tool calls the native session made (Codex), each by its provider id. */
 tools?:NativeTool[];finished?:Array<{clientId:string;outcome:'completed'|'cancelled'|'failed'}>;
 /** This activation's bridge can report exact Feed-reply output attribution. */
 feedReplies?:boolean;
 /** Asks Claude puts to the person in its own terminal (exact tool_use_id), and how earlier ones left; read-only. */
 /** answerable: held for one App decision now; decided: answered (by the App or the terminal pane) and not yet settled. */
 /** reconnecting: held, but the native side's link to Fleet is being retried; handedBack: the native prompt took over and why. */
 permissions?:{asks:Array<{toolUseId:string;tool:string;title:string;at:number;answerable?:true;decided?:'app'|'terminal';reconnecting?:true;handedBack?:'person'|'ended'|'mode';
  suggestions?:Array<{type:string;items:string[];destination:string;change?:string;behavior?:string}>;more?:true;feedback?:true;stop?:true;
  choices?:Array<{kind:string;detail?:string;allow?:false}>}>;
  /**
   * unconfirmed: the App's decision was sent but the native client never confirmed applying it. unattributed: the
   * native client settled the request after the App's decision was sent, without saying whose answer it applied.
   */
  outcomes:Array<{toolUseId:string;outcome:'approved'|'denied'|'ended';decidedBy?:'app'|'terminal';unconfirmed?:true;unattributed?:true;
   saved?:'confirmed'|'unchanged'|'unconfirmed'|'session';where?:string}>;
  /** The session's plugin holds ordinary asks open for one App decision (those marked answerable). */
  answers?:true;
  /** The report could not be refreshed: asks are unknown now (not gone), so nothing is opened, closed or handed back. */
  stale?:true};
 /** The installed Ours integration update for this session (see NativeIntegrationUpdate); absent when none applies. */
 integrationUpdate?:NativeIntegrationUpdate;
 /** The session's own settings as it reports them now (read-only unless the transport can change them). */
 settings?:{model?:string;mode?:string;effort?:string;approvals?:string;sandbox?:string;profile?:string};
 /** Slash commands the App may run in the session through its own command path, and the App's runs with their outcome. */
 commands?:Array<{name:string;description:string;source:string;plugin?:string;scope?:'session_and_default'}>;
 commandRuns?:NativeCommandRun[];
 /** Listed commands left out because their entry was malformed (the rest of the report still applies). */
 commandsOmitted?:number;
 /** When the session last reported its settings (ms), and the values it offers for each, where it can change them. */
 settingsAt?:number;
 settingsOptions?:{model?:Array<{value:string;label?:string}>;effort?:Record<string,Array<{value:string;label?:string}>>;approvals?:Array<{value:string;label?:string}>;sandbox?:Array<{value:string;label?:string}>;profile?:Array<{value:string;label?:string}>}}
/**
 * The Ours integration update as the App may act on it. ready: a newer release is installed and this session's running
 * plugin can reload into it (Owner action). waiting: requested, handed over once the session is idle. applying: handed
 * to the session's plugin. updated: the replacement plugin reported the expected version (the only success). failed:
 * the reload failed or was not confirmed in time; it may be requested again. next_start: the running plugin predates
 * the reload control, so the update applies when the session next starts.
 */
export interface NativeIntegrationUpdate {state:'ready'|'waiting'|'applying'|'updated'|'failed'|'next_start';loaded?:string;installed?:string;commandId?:string}
export interface NativeFeedInput {
 origin:FeedReplyOrigin;chatActivityAt:string;promptId:string;
 guard?:()=>void;
 /** Only if the adapter can prove that no input was accepted. Silence leaves an uncertain intent. */
 notSent?:()=>void;
}
export interface NativeConversationTransport {read():Promise<NativeTranscript>;submit(text:string,clientId:string,feedReply?:NativeFeedInput):Promise<void>;
 /** Deliver the App's one decision for an answerable ask; refuses (stale_state) once it is no longer held for the App. */
 decide?(toolUseId:string,decision:'allow'|'deny',choice?:NativeChoice,expectedOffer?:string):Promise<void>;
 /** Request the one fixed reload of this session's plugins into the installed release (Owner action); idempotent per commandId. */
 requestReload?(commandId:string,guard?:()=>void):Promise<NativeIntegrationUpdate>;
 /**
  * The App's one fixed interrupt: end the session's running turn, fenced to the exact turn observed now (never a later
  * one). requested:false when nothing runs. Never stops the session's process.
  */
 interrupt?(commandId:string,guard?:()=>void):Promise<{requested:boolean}>;
 /** Ask the session to end itself the way the person would (Claude: the plugin runs built-in /exit). */
 finish?(requestId:string):Promise<void>;
 /** The session's reported failure for that Finish, `expired` when it was never handed over; undefined while pending. */
 finishOutcome?(requestId:string):{failure?:string;expired?:true;ended?:true}|undefined;
 /** Run one listed slash command through the session's own command path; idempotent per runId. */
 runCommand?(runId:string,command:string,args?:string,guard?:()=>void):Promise<NativeCommandRun>;
 /** Change the session's own model or effort for this session only; applied only once the session reports it. */
 updateSettings?(commandId:string,change:NativeSettingsFields,guard?:()=>void):Promise<void | 'unconfirmed'>}
/** The settings an App change can name (Codex: model, effort, approval policy, sandbox). */
export type NativeSettingsFields={model?:string;effort?:string;approvals?:string;sandbox?:string;profile?:string};
type SettingReceipt = NonNullable<ConversationObservationState['nativeSettingsChange']>;
type SettingField = keyof NativeSettingsFields;
const settingGroup = (field:SettingField) => field === 'profile' ? 'sandbox' : field;
const SETTING_FIELDS=['model','effort','approvals','sandbox','profile'] as const;
type NativeRequest={commandId:string;sessionGeneration:string;command:string;args?:string};
interface Options {beforeInput?:()=>Promise<void>|undefined;readOnly?:boolean;id:string;cid:string;harness:NativeHarness;directory:string;activationGeneration?:string;connected():boolean;native:NativeConversationTransport;correspondence?:(request?:AgentHistoryQuery)=>Promise<unknown>;
 /**
  * Identity-bound admission: verifies the session's live Ours binding is `expectedCid` and holds that binding while
  * `work` admits the prompt (throws `identity_mismatch` otherwise). Without it the session refuses identity-bound prompts.
  */
 identityFence?:<T>(expectedCid:string,work:()=>Promise<T>)=>Promise<T>;
 /** Whether a runtime Fleet hosts for this session can put its permission asks to the App now. */
 permissionsHosted?:()=>boolean;
 /** Feed cards for permission asks; omitted in tests that need no status store. */
 permissionStatuses?:boolean}
/** A tool approval the hosted native runtime is waiting for, answered once from the App or ended by the runtime. */
export interface NativePermissionAsk {toolUseID:string;toolName:string;title?:string;signal:AbortSignal}
type PendingPermission = {permissionId:string;presented:PermissionRequestedPayload;settle:(decision:'allow'|'deny')=>void;cancel:()=>void};
const PERMISSION_OPTIONS=[{optionId:'allow_once',name:'Allow',kind:'allow_once'},{optionId:'reject_once',name:'Deny',kind:'reject_once'}];
/** A settings change the session has not reported within this long is unconfirmed (never assumed applied). */
export const NATIVE_SETTINGS_CONFIRM_MS=20_000;
const APP_APPROVED='allowed once in Ours App';
const APP_DENIED='denied in Ours App';
/** Terminal wording per harness: the native client that owns the request. */
const terminalText=({name,ended}:NativePermissionPolicy)=>({
 only:` (approve or deny it in the ${name} terminal; the App cannot answer it)`,
 approved:`approved in the ${name} terminal`,denied:`denied in the ${name} terminal`,
 handedBack:`you chose to let ${name} decide; this session's own permission settings apply in the ${name} terminal`,
 handedBackEnded:`this session stopped taking part in Ours, so ${name}'s own permission settings apply in its terminal; nothing was allowed from Ours`,
 handedBackMode:`this session switched to a mode where ${name} decides by itself, such as auto mode; nothing was allowed from Ours`,
 unattributed:`${name} settled the request after the App's decision was sent; Ours can't confirm whose answer ${name} applied`,
 unconfirmed:`the App's decision was sent to ${name}, but ${name} did not confirm applying it before the connection ended`,
 ended,
 refuse:`Approve or deny this in the ${name} terminal; the App cannot answer it.`});
type Command = {digest:string;receipt:PromptReceipt;status:'intent'|'sent'|'not_sent';clientId:string;feedReply?:FeedReplyOrigin};
// The persisted ledger sequence stays ordered across restarts, including same-millisecond sends.
const byAdmission=(a:Command,b:Command)=>Number(a.receipt.eventCursor)-Number(b.receipt.eventCursor);
const textBlock = (text:string) => ({type:'text' as const,text,bytes:Buffer.byteLength(text)});

/**
 * A native participant has one live conversation generation at a time: once a new one opens (a new activation after a
 * Fleet crash, exit or resume), every card still open from an earlier generation of the same identity is over. It is
 * ended as the session having ended, never as allowed or denied. Reads only this author's own statuses.
 */
export function endEarlierNativePermissions(cid:string,liveGeneration:string,live:(generation:string)=>boolean=generation=>generation===liveGeneration){
  const prefix=`native-conversation:${cid}`;
  for(const status of listAuthorStatuses(cid)){
    const generation=status.permission?.session_generation;
    if(status.kind!=='permission'||status.state==='closed'||!generation)continue;
    if(generation!==prefix&&!generation.startsWith(prefix+':'))continue;
    if(live(generation))continue;
    recordPermissionResolution(cid,{sessionGeneration:generation,permissionId:status.permission!.permission_id,
      decision:'cancelled',decisionSource:'automatic',reason:SESSION_ENDED_REASON,at:new Date().toISOString()});
  }
}

/** Native Human conversation implementation of Fleet's existing conversation contract. It never controls the native terminal. */
export class NativeConversation implements RoleSessionControl {
  private changingModel=false;
  private settingsBusy(){
    return this.options.readOnly===true || this.state().readiness!=='idle' ||
      this.pendingSetting() ||
      !!this.nativeState.commandRuns?.some(c=>c.state==='waiting'||c.state==='running');
  }

  private modelTarget(guard?:()=>void) {
    const generation=this.generation;
    return {
      generation,read:()=>this.nativeState,
      write:this.options.native.updateSettings && !this.options.readOnly ? (c:Change)=>this.writeSetting(
        {commandId:randomUUID(),sessionGeneration:generation,[c.kind]:c.value},guard) : undefined,
      run:this.options.native.runCommand && !this.options.readOnly ? (c:Change)=>this.dispatchCommand(
        {commandId:randomUUID(),sessionGeneration:generation,command:c.kind,args:c.value},guard) : undefined,
    };
  }

  async configureModel(change?:Change,deps:HarnessCapabilityDeps={},guard?:()=>void){
    this.assertConnected();
    guard?.();
    const alreadyChanging=this.changingModel;
    if(change&&!alreadyChanging)this.changingModel=true;
    try{
      const result=await nativeModelSettings(this.options.harness,{
        ...this.modelTarget(guard),busy:()=>alreadyChanging||this.settingsBusy(),
      },deps,change);
      if(!change)guard?.();
      return result;
    }finally{if(change&&!alreadyChanging)this.changingModel=false;}
  }
  private store:ConversationEventStore;
  private generation:string;
  private seen=new Map<string,string>();
  /** Ledger time of each native message, and the latest time in the ledger. */
  private times=new Map<string,string>();
  private lastAt='';
  private commands=new Map<string,Command>();
  private completed=new Set<string>();
  /** Prompts whose exact native input was observed (journaled once as prompt.started, replayed from the ledger). */
  private started=new Set<string>();
  private nativeState:NativeTranscript={status:'idle',messages:[],queued:[]};
  private listeners=new Set<(state:ConversationObservationState)=>void>();
  private revision=0;
  private syncing?:Promise<void>;
  private sending=Promise.resolve();
  private timer?:ReturnType<typeof setInterval>;
  private follows=0;
  private failed=false;
  private disposed=false;
  private permissions=new Map<string,PendingPermission>();
  private projection?:{stop():void};
  /** Asks Claude put to the person in its terminal, shown read-only until Claude runs the call or it ends. */
  private observed=new Map<string,PermissionRequestedPayload>();
  private readonly permissionsPolicy: NativePermissionPolicy;
  private readonly offers=new Map<string,string>();
  private readonly deciding=new Set<string>();
  constructor(private options:Options){
    this.permissionsPolicy=nativePermissions[options.harness];
    this.generation=`native-conversation:${options.cid}${options.activationGeneration ? ':' + options.activationGeneration : ''}`;
    this.store=new ConversationEventStore(join(options.directory,'.conversation'),{roleId:options.id});
    for(let after: string|undefined;;){
      const page=this.store.page({after,limit:1000});
      for(const event of page.events){if(event.at>this.lastAt)this.lastAt=event.at;if(event.messageId?.startsWith('native:')){this.seen.set(event.messageId,JSON.stringify({payload:event.payload,feedReply:event.feedReply,promptId:event.promptId,chatActivityUnverified:event.chatActivityUnverified}));this.times.set(event.messageId,event.at);}if(event.kind==='tool.upsert'&&event.toolCallId&&event.source==='agent')this.seen.set('tool:'+event.toolCallId,JSON.stringify({payload:event.payload,promptId:event.promptId}));if(event.kind==='prompt.started'&&event.promptId)this.started.add(event.promptId);if(event.kind==='turn.completed'&&event.promptId)this.completed.add(event.promptId);}
      if(!page.hasMore)break;after=page.nextCursor;
    }
    for(const file of readdirSync(options.directory).filter(n=>/^command-[a-f0-9]+\.json$/.test(n))){
      const row=JSON.parse(readFileSync(join(options.directory,file),'utf8')) as Command;
      this.commands.set(row.clientId,row);
    }
    // Asks live only in the process that hosts the runtime; one recorded without an answer belongs to a runtime that is
    // gone, so it is ended (without claiming whether the tool ran or was refused).
    const asked=new Map<string,ConversationEventV1>(),answered=new Set<string>();
    for(let after: string|undefined;;){
      const page=this.store.page({after,limit:1000});
      for(const event of page.events){if(event.sessionGeneration!==this.generation||!event.permissionId)continue;
        if(event.kind==='permission.requested')asked.set(event.permissionId,event);else if(event.kind==='permission.resolved')answered.add(event.permissionId);}
      if(!page.hasMore)break;after=page.nextCursor;
    }
    // A terminal ask (no App options) stays shown: the live plugin report decides when it leaves.
    for(const [id,event] of asked)if(!answered.has(id)&&!(event.payload as PermissionRequestedPayload).options?.length)this.observed.set(id,event.payload as PermissionRequestedPayload);
    const orphaned=[...asked.keys()].filter(id=>!answered.has(id)&&!this.observed.has(id));
    for(const permissionId of orphaned)this.append({sessionGeneration:this.generation,kind:'permission.resolved',permissionId,
      payload:{decision:'cancelled',decisionSource:'automatic',reason:`the ${this.permissionsPolicy.name} runtime ended this request before it was answered`}});
    if(asked.size)this.project();
    if(options.permissionStatuses)endEarlierNativePermissions(options.cid,this.generation);
  }
  /** Feed cards for this conversation's permission asks (the same projection managed roles use). */
  private project(){
    if(this.projection||!this.options.permissionStatuses)return;
    this.projection=startPermissionProjection(this,{stateDir:this.options.directory,
      binding:()=>({identityCid:this.options.cid,role:this.options.id,displayName:this.options.id})},()=>{});
  }
  conversationSnapshot(){return this.state();}
  /** Terminal asks are shown now (a sync retires them once they leave). */
  hasObservedAsks(){return this.observed.size>0;}
  /** The App can still answer this ask: a hosted one pending in this process, or a terminal ask held for the App. */
  hasPendingAsk(permissionId:string){return this.permissions.has(permissionId)||!!this.observed.get(permissionId)?.options.length;}
  /**
   * Mirror the terminal asks the plugin reports: each exact tool_use_id is journaled once as a request with no App
   * options, and retired when it leaves the report: approved when Claude ran the call, otherwise ended without a verdict.
   */
  private observe(snapshot:NativeTranscript){
    const report=snapshot.permissions;
    if(!report)return;
    // A stale report says nothing about the asks: every card stays exactly as it is (answerable ones keep their options),
    // shown as unreachable: an App answer is refused for now and can be tried again.
    if(report.stale){for(const [id,p] of this.observed)if(p.options.length)this.availability.set(id,'unreachable');return;}
    const prefix=`${this.options.harness}-`,text=terminalText(this.permissionsPolicy);
    const answerable=(ask:{answerable?:true})=>!!ask.answerable&&!!report.answers&&!!this.options.native.decide;
    // An ask handed back to the terminal is a separate, read-only card: the answerable one is closed durably first.
    const keyOf=(ask:{toolUseId:string})=>this.handedBack.has(prefix+ask.toolUseId)?`${prefix}${ask.toolUseId}.terminal`:prefix+ask.toolUseId;
    const present=(ask:{toolUseId:string;title:string;answerable?:true}&AskChoices):PermissionRequestedPayload=>{
      const options=answerable(ask)?this.permissionsPolicy.options(ask):[];
      return options.length
        ?{toolCallId:ask.toolUseId,title:ask.title.slice(0,2000),options,...(ask.more?{more:true as const}:{})}
        :{toolCallId:ask.toolUseId,title:(ask.title+text.only).slice(0,2000),options:[]};
    };
    for(const ask of report.asks){
      const base=prefix+ask.toolUseId;
      const shown=this.observed.get(base);
      // Held for the App before, and the native side reports that its own prompt took over (the person's choice, or the
      // session leaving Ours). A failing link alone (reconnecting, or an ask
      // that is momentarily not answerable) never closes the App's card: it stays actionable.
      if(shown?.options.length&&ask.handedBack&&!ask.decided&&!this.answered.has(base)){
        this.observed.delete(base);this.offers.delete(base);this.retired.add(base);this.availability.delete(base);
        this.append({sessionGeneration:this.generation,kind:'permission.resolved',permissionId:base,toolCallId:ask.toolUseId,
          payload:{decision:'cancelled',decisionSource:ask.handedBack==='person'?'manual':'automatic',
            reason:ask.handedBack==='person'?text.handedBack:ask.handedBack==='mode'?text.handedBackMode:text.handedBackEnded}});
        this.handedBack.add(base);
      }
      // Returned because the session's mode now decides by itself (auto): not a person ask any more, so no read-only
      // terminal card follows, whether or not an answerable card was seen first (a first report may already carry it).
      // Whatever the mode then does is the native session's own.
      if(ask.handedBack==='mode')continue;
      const permissionId=keyOf(ask);
      // How the App can answer it now: Claude records an answer durably while its waiter reconnects (applied once it
      // runs again); a Codex request whose connection is being re-established cannot be answered until it is back.
      if(ask.reconnecting)this.availability.set(permissionId,this.permissionsPolicy.reconnecting);
      else this.availability.delete(permissionId);
      if(this.permissions.has(permissionId)||this.retired.has(permissionId)||this.observed.has(permissionId))continue;
      const presented=this.handedBack.has(base)?{toolCallId:ask.toolUseId,title:(ask.title+text.only).slice(0,2000),options:[]}:present(ask);
      this.project();
      this.append({sessionGeneration:this.generation,kind:'permission.requested',permissionId,toolCallId:ask.toolUseId,payload:presented});
      this.observed.set(permissionId,presented);
      if(presented.options.length)this.offers.set(permissionId,offerKey(ask));
    }
    const live=new Set(report.asks.map(keyOf));
    for(const [permissionId,presented] of [...this.observed]){
      if(live.has(permissionId))continue;
      const outcome=report.outcomes.find(o=>o.toolUseId===presented.toolCallId);
      this.retireObserved(permissionId,presented,outcome);
    }
  }
  /** Asks (by base permission id) that went back to the native client's own permission handling without an App decision. */
  private handedBack=new Set<string>();
  private retired=new Set<string>();
  /** The App's decision already handed to the plugin (its option, by permission id), so a second answer is refused. */
  private answered=new Map<string,string>();
  /** Answerable observed asks whose link to the native session is degraded, by permission id. */
  private availability=new Map<string,'reconnecting'|'unreachable'>();
  private retireObserved(permissionId:string,presented:PermissionRequestedPayload,outcome?:{outcome:'approved'|'denied'|'ended';decidedBy?:'app'|'terminal';unconfirmed?:true;unattributed?:true;
    saved?:'confirmed'|'unchanged'|'unconfirmed'|'session';where?:string}){
    // The App's exact choice (an "always" or a message included), so the settled card names what was chosen.
    const chosen=this.answered.get(permissionId);
    this.observed.delete(permissionId);this.offers.delete(permissionId);this.retired.add(permissionId);this.answered.delete(permissionId);this.availability.delete(permissionId);
    const app=outcome?.decidedBy==='app',text=terminalText(this.permissionsPolicy);
    // The settled card names the App's exact choice when it matches the outcome; otherwise the plain one.
    const kindOf=presented.options.find(o=>o.optionId===chosen)?.kind;
    const plain=(prefix:'allow'|'reject')=>presented.options.find(o=>o.kind===`${prefix}_once`)?.optionId??`${prefix}_once`;
    const allowId=chosen&&kindOf?.startsWith('allow')?chosen:plain('allow'),rejectId=chosen&&kindOf?.startsWith('reject')?chosen:plain('reject');
    const payload=outcome?.outcome==='approved'
      ?{decision:'allowed' as const,decisionSource:'manual' as const,...(app?{optionId:allowId}:{}),reason:app?this.permissionsPolicy.savedReason?.(outcome)??APP_APPROVED:text.approved}
      :outcome?.outcome==='denied'
        ?{decision:'denied' as const,decisionSource:'manual' as const,...(app?{optionId:rejectId}:{}),reason:app?APP_DENIED:text.denied}
        :{decision:'cancelled' as const,decisionSource:'automatic' as const,reason:outcome?.unattributed?text.unattributed:outcome?.unconfirmed?text.unconfirmed:text.ended};
    this.append({sessionGeneration:this.generation,kind:'permission.resolved',permissionId,toolCallId:presented.toolCallId,payload});
  }
  private commandPath(id:string){return join(this.options.directory,`command-${createHash('sha256').update(id).digest('hex')}.json`);}
  private assertConnected(){if(this.disposed||!this.options.connected())throw new FleetError('role_not_found','Native participant is disconnected');}
  private state():ConversationObservationState{
    // Waiting: admitted but its native input not seen yet. Active: the native session accepted it and is answering.
    const open=[...this.commands.values()].filter(c=>c.status!=='not_sent'&&!this.completed.has(c.receipt.promptId));
    const active=open.filter(c=>this.started.has(c.receipt.promptId));
    // A persisted intent protects against duplicate sends. Only native acknowledgement makes it queued.
    const unconfirmedPromptIds=open.filter(c=>c.status==='intent'&&!this.started.has(c.receipt.promptId)).map(c=>c.receipt.promptId);
    const pending=open.filter(c=>c.status==='sent'&&!this.started.has(c.receipt.promptId)).sort(byAdmission);
    return {sessionGeneration:this.generation,stateRevision:this.revision,ledgerBarrier:Number(this.store.lastCursor()??0),
      alive:!this.disposed&&this.options.connected(),readiness:!this.options.connected()?'offline':this.nativeState.status==='unavailable'?'failed':this.nativeState.status==='waiting'||this.permissions.size||this.observed.size?'awaiting_permission':this.nativeState.status==='busy'?'running':'idle',
      queueDepth:pending.length,pendingPermissionIds:[...this.permissions.keys(),...this.observed.keys()],
      pendingPermissions:[...[...this.permissions.values()].map(p=>({permissionId:p.permissionId,...p.presented})),
        ...[...this.observed].map(([permissionId,presented])=>({permissionId,...presented,
          ...(presented.options.length&&this.availability.has(permissionId)?{availability:this.availability.get(permissionId)}:{}),
          ...(this.answered.has(permissionId)?{answered:{optionId:this.answered.get(permissionId)!}}:{})}))],historyDegraded:this.store.degraded,
      ...(unconfirmedPromptIds.length?{unconfirmedPromptIds}:{}),
      pendingPrompts:pending.map(c=>({promptId:c.receipt.promptId,source:'owner_admin_console' as const,admittedAt:c.receipt.acceptedAt,bytes:0})),
      pendingPromptCount:pending.length,activePromptIds:active.map(c=>c.receipt.promptId),...(this.failed?{observationFailure:'capture_failed' as const}:{}),
      ...(this.nativeState.integrationUpdate?{integrationUpdate:this.nativeState.integrationUpdate}:{}),
      ...this.nativeControls()};
  }
  /** The session's reported settings (read-only) and its App-runnable commands with the App's runs. */
  private nativeControls():Pick<ConversationObservationState,'nativeSettings'|'nativeCommandRuns'|'nativeSettingsChange'|'nativeCommandsOmitted'>&{commands:ConversationObservationState['commands']}{
    const {settings,commands,commandRuns}=this.nativeState;
    // Editable only where the transport can change it and the session lists the values it accepts.
    const editable=!!this.options.native.updateSettings && !this.options.readOnly;
    const choices=(field:keyof NativeSettingsFields)=>editable?nativeFieldOptions(this.nativeState,field):[];
    const models=choices('model'), efforts=choices('effort');
    const nativeSettings={...(settings?.model?{model:{value:settings.model,...(models.length?{editable:true as const,options:models}:{})}}:{}),
      ...(settings?.effort?{effort:{value:settings.effort,...(nativeTraits[this.options.harness].observedEffort?{observed:true as const}:{}),...(efforts.length?{editable:true as const,options:efforts}:{})}}:{}),
      ...(settings?.mode?{mode:{value:settings.mode}}:{}),
      ...(['approvals','sandbox','profile'] as const).reduce((all,field)=>{
        const value=settings?.[field],options=choices(field);
        // Sandbox and profile are one choice: the active one offers the other when the session lists both.
        const other=field==='sandbox'?'profile':field==='profile'?'sandbox':undefined;
        const alternate=other&&options.length?choices(other):[];
        return value?{...all,[field]:{value,...(options.length?{editable:true as const,options}:{}),...(other&&alternate.length?{switchTo:{field:other,options:alternate}}:{})}}:all;},{})};
    const change=this.settleSettingsChange();
    for (const field of SETTING_FIELDS) {
      const shown = (nativeSettings as ConversationObservationState['nativeSettings'])?.[field];
      if (shown && this.unresolved.has(settingGroup(field))) shown.unconfirmed = true;
    }
    return {commands:this.options.native.runCommand&&!this.options.readOnly?(commands??[]).map(c=>({name:c.name,description:textBlock(c.description),native:true as const,source:c.source,
      ...(c.scope?{scope:c.scope,inputHint:c.name==='model'?'<model>':'<level>'}:{})})):[],
      ...(Object.keys(nativeSettings).length?{nativeSettings}:{}),
      ...(commandRuns?.length?{nativeCommandRuns:commandRuns.slice(-20)}:{}),
      ...(this.options.native.runCommand&&this.nativeState.commandsOmitted?{nativeCommandsOmitted:this.nativeState.commandsOmitted}:{}),
      ...(change?{nativeSettingsChange:change}:{})};
  }
  // The change belongs to this activation only. While discovery or the RPC
  // is outstanding, a concurrent read must not settle or replace the request.
  private settingsChange?: SettingReceipt & {
    at: number; sending: boolean; effortModel?: string;
  };
  // Only ids and final receipts from this activation. A superseded request
  // must never start another write, even after its waiting period expired.
  private readonly earlier = new Map<string,SettingReceipt>();
  private readonly unresolved = new Map<SettingField, number>();
  private pendingSetting() {
    const current = this.settleSettingsChange();
    return current?.state === 'applying' || (current?.state === 'unconfirmed' && !current.canChoose);
  }
  private settleSettingsChange(): SettingReceipt | undefined {
    const change = this.settingsChange;
    if (!change) return;
    const {settings,settingsAt} = this.nativeState;
    const field = SETTING_FIELDS.find(key => change.fields[key] !== undefined)!;
    const group = settingGroup(field);
    const fresh = settingsAt !== undefined && settingsAt > change.at;
    const value = settings?.[field];
    const other = field === 'sandbox' ? 'profile' : field === 'profile' ? 'sandbox' : undefined;
    const reported = value !== undefined || (other && settings?.[other] !== undefined);
    const prior = this.unresolved.get(group);
    // Observation time, not the first UI read, defines the confirmation window.
    const timely = fresh && settingsAt - change.at < NATIVE_SETTINGS_CONFIRM_MS;
    if (!change.sending && (!change.canChoose || timely) && (change.state === 'applying' || change.state === 'unconfirmed')) {
      const obsolete = field === 'effort' && fresh && settings?.model && settings.model !== change.effortModel;
      const expired = Date.now() - change.at >= NATIVE_SETTINGS_CONFIRM_MS;
      const matches = value === change.fields[field];
      // A late value from a superseded request cannot prove refusal of the
      // current one. Only the requested value can confirm a replacement.
      if (timely && reported && (field !== 'effort' || settings?.model === change.effortModel) &&
          (matches || prior === undefined)) {
        change.state = matches ? 'applied' : 'kept';
        delete change.canChoose;
        this.unresolved.delete(group);
      } else if (expired || obsolete) {
        change.state = 'unconfirmed';
        change.canChoose = true;
        this.unresolved.set(group,change.at);
      }
    }
    // A terminal report after expiry describes the current field, not
    // who changed it. Even an exact match cannot settle an expired request.
    const observed = (key:SettingField, since:number) =>
      settingsAt !== undefined && settingsAt > since &&
      (key !== 'effort' || !!settings?.model) &&
      SETTING_FIELDS.some(k=>settingGroup(k)===key && settings?.[k] !== undefined);
    for (const [key, since] of this.unresolved) {
      if ((key !== group || change.canChoose || change.state === 'failed') && observed(key,since))
        this.unresolved.delete(key);
    }
    const {at:_at,sending:_sending,effortModel:_model,...shown}=change;
    if (change.canChoose && observed(group,change.at)) shown.currentObserved=true;
    return shown;
  }
  async nativeSettingsStatus(commandId:string) {
    this.assertConnected();
    await this.sync();
    this.assertConnected();
    const {nativeSettings,nativeSettingsChange} = this.nativeControls();
    return {
      sessionGeneration:this.generation, nativeSettings,nativeSettingsChange,
      known:nativeSettingsChange?.commandId===commandId || this.earlier.has(commandId),
    };
  }
  /** Change the session's own model or effort for this session only (Codex `thread/settings/update`). */
  async changeNativeSettings(request:{commandId:string;sessionGeneration:string}&NativeSettingsFields,guard?:()=>void){
    if (this.changingModel) throw new FleetError('conflict','Another setting is being changed.');
    return this.writeSetting(request,guard);
  }
  private async writeSetting(request:{commandId:string;sessionGeneration:string}&NativeSettingsFields,guard?:()=>void){
    this.assertConnected();
    guard?.();
    if(typeof request.commandId!=='string'||!request.commandId.trim())throw new FleetError('invalid_request','commandId is required');
    if(request.sessionGeneration!==this.generation)throw new FleetError('stale_state','Agent session changed. Reopen it to change its settings.');
    const fields:NativeSettingsFields=Object.fromEntries(SETTING_FIELDS.flatMap(field=>request[field]!==undefined?[[field,request[field]]]:[]));
    if(Object.keys(fields).length!==1)throw new FleetError('invalid_request','Choose one setting to change');
    if(!this.options.native.updateSettings || this.options.readOnly)
      throw new FleetError('capability_unavailable','Change it in the terminal.');
    const current = this.settleSettingsChange();
    const prior = current?.commandId === request.commandId ? current : this.earlier.get(request.commandId);
    if(prior){
      if(SETTING_FIELDS.some(k=>prior.fields[k]!==fields[k]))
        throw new FleetError('idempotency_conflict','Command ID was already used for a different setting.');
      return prior;
    }
    const field=Object.keys(fields)[0] as keyof NativeSettingsFields;
    if(!nativeFieldOptions(this.nativeState,field).some(o=>o.value===fields[field]))
      throw new FleetError('invalid_request','This session does not offer that choice.');
    if(this.settingsBusy())throw new FleetError('conflict','The session is busy.');
    const model=this.nativeState.settings?.model;
    if (current) this.earlier.set(current.commandId,current);
    const observed = this.nativeState.settingsAt;
    if (observed !== undefined && Math.abs(Date.now()-observed) < NATIVE_SETTINGS_CONFIRM_MS &&
        this.nativeState.settings?.[field] === fields[field] && !this.unresolved.has(settingGroup(field))) {
      this.settingsChange={commandId:request.commandId,fields,state:'applied',at:Date.now(),sending:false};
      this.changed();
      return this.settleSettingsChange()!;
    }
    const change: NonNullable<typeof this.settingsChange> = {
      ...(field==='effort'?{effortModel:model}:{}),
      commandId:request.commandId,fields,state:'applying',at:Math.max(Date.now(),observed??0),sending:true,
    };
    this.settingsChange=change;
    this.changed();
    try{
      const delivery=await this.options.native.updateSettings(request.commandId,fields,()=>{
        this.assertConnected();
        guard?.();
        if(this.settingsChange?.commandId!==request.commandId || this.state().readiness!=='idle' ||
            (field==='effort' && model!==this.nativeState.settings?.model) ||
            !nativeFieldOptions(this.nativeState,field).some(o=>o.value===fields[field]))
          throw new FleetError('stale_state','The session changed before the setting could be applied.');
        change.at=Math.max(Date.now(),this.nativeState.settingsAt??0);
      });
      if(delivery==='unconfirmed')change.state='unconfirmed';
    } catch(error) {
      change.state='failed';
      change.reason=(error as Error).message.slice(0,300);
      throw error;
    } finally {
      change.sending=false;
      this.changed();
    }
    return this.settleSettingsChange()!;
  }
  /** Run one of the session's App-runnable slash commands through its own command path (Claude's `$.command.run`). */
  async runNativeCommand(request:NativeRequest,guard?:()=>void,deps:HarnessCapabilityDeps={}){
    this.checkCommand(request,guard);
    if(typeof request.args==='string' && request.args.length<=2000)
      request={...request,args:commandArguments(request.command,request.args)};
    const previous=this.nativeState.commandRuns?.find(r=>r.runId===request.commandId);
    if(previous){
      if(previous.command!==request.command || (previous.args??'')!==(request.args??''))
        throw new FleetError('idempotency_conflict','Command ID was already used for a different command.');
      return previous;
    }
    const command=this.nativeState.commands?.find(c=>c.name===request.command);
    if (!command) throw new FleetError('capability_unavailable','This command is not offered.');
    if (!command.scope) return this.dispatchCommand(request,guard);
    if(this.changingModel)throw new FleetError('conflict','Another setting is being changed.');
    this.changingModel=true;
    try {
      const current=await nativeModelSettings(this.options.harness,{...this.modelTarget(guard),busy:()=>this.settingsBusy()},deps);
      this.checkCommand(request,guard);
      const options=current.fields.find(f=>f.kind===request.command)?.options;
      if(!options?.length)
        throw new FleetError('capability_unavailable','The list of available choices could not be loaded.',
          {details:{reason:'catalog_unavailable'}});
      if(!options.some(o=>o.value===request.args))
        throw new FleetError('invalid_request','Use an exact value from the list of available choices.');
      if(this.settingsBusy())throw new FleetError('conflict','The session is busy.');
      return await this.dispatchCommand(request,guard);
    }finally{this.changingModel=false;}
  }

  private checkCommand(request:NativeRequest,guard?:()=>void){
    this.assertConnected();
    guard?.();
    if(request.sessionGeneration!==this.generation)throw new FleetError('stale_state','Agent session changed. Reopen it to run the command.');
    if(!this.options.native.runCommand||this.options.readOnly)throw new FleetError('capability_unavailable',`/${request.command} works only in the terminal.`);
  }

  private async dispatchCommand(request:NativeRequest,guard?:()=>void){
    this.checkCommand(request,guard);
    const offered=this.nativeState.commands?.find(c=>c.name===request.command);
    const model=this.nativeState.settings?.model;
    const run=await this.options.native.runCommand!(request.commandId,request.command,request.args??'',()=>{
      this.checkCommand(request,guard);
      const current=this.nativeState.commands?.find(c=>c.name===request.command);
      if(!current || current.source!==offered?.source || current.scope!==offered.scope ||
          (current.scope && (model!==this.nativeState.settings?.model || this.settingsBusy())))
        throw new FleetError('stale_state','The command or session changed.');
    });
    const runs=(this.nativeState.commandRuns??[]).filter(r=>r.runId!==run.runId);
    this.nativeState={...this.nativeState,commandRuns:[...runs,run]};this.changed();
    return run;
  }
  // Apps order the conversation by event time. Native clocks are coarser than the ledger's (Codex reports a
  // turn's start in whole seconds), so a reply could carry a time before the prompt admitted for it. A native
  // message keeps the time it was first recorded with, and a new one is never placed before the ledger's end.
  private nativeAt(lastAt:string,at?:string):string{
    const parsed=at&&!Number.isNaN(Date.parse(at))?new Date(at).toISOString():new Date().toISOString();
    return parsed>lastAt?parsed:new Date(Date.parse(lastAt)+1).toISOString();
  }
  private append(draft:Parameters<ConversationEventStore['append']>[0]){
    const event=this.store.append(draft);if(event.at>this.lastAt)this.lastAt=event.at;
    if(event.messageId?.startsWith('native:'))this.times.set(event.messageId,event.at);
    return event;
  }
  private changed(){this.revision++;for(const listener of this.listeners)listener(this.state());}
  async describe(){return {backend:nativeTraits[this.options.harness].backend,protocolVersion:3,features:['conversation_v3','conversation_live_complete',...(this.options.identityFence?['identity_bound_prompts']:[]),...(this.options.correspondence?['agent_correspondence']:[]),...(this.options.permissionsHosted?.()||this.nativeState.permissions?.answers?['permissions']:[])],snapshot:await this.snapshot()};}
  /**
   * Put one tool approval of the Fleet-hosted runtime to the App: journaled (a feed card), answered once by the App, or
   * ended when the runtime aborts it or this conversation closes. Nothing else answers it, and it never outlives them.
   */
  requestPermission(ask:NativePermissionAsk):Promise<'allow'|'deny'>{
    if(!this.permissionsPolicy.direct||this.disposed||!this.options.connected()||ask.signal.aborted)return Promise.resolve('deny');
    if(!/^[A-Za-z0-9_.-]{1,200}$/.test(ask.toolUseID))return Promise.resolve('deny');
    const permissionId=`${this.options.harness}-${ask.toolUseID}`;
    if(this.permissions.has(permissionId))return Promise.resolve('deny');
    const title=(ask.title?.trim()||`${this.permissionsPolicy.name} wants to use ${ask.toolName}`).slice(0,2000);
    const presented:PermissionRequestedPayload={toolCallId:ask.toolUseID,title,options:PERMISSION_OPTIONS};
    this.project();
    return new Promise(resolve=>{
      let done=false;
      const end=(decision:'allow'|'deny',resolution?:{decision:'allowed'|'denied'|'cancelled';decisionSource:'automatic'|'manual';optionId?:string;reason?:string})=>{
        if(done)return;done=true;ask.signal.removeEventListener('abort',aborted);this.permissions.delete(permissionId);
        if(resolution)this.append({sessionGeneration:this.generation,kind:'permission.resolved',permissionId,toolCallId:ask.toolUseID,payload:resolution});
        this.changed();resolve(decision);
      };
      const aborted=()=>end('deny',{decision:'cancelled',decisionSource:'automatic',reason:`the ${this.permissionsPolicy.name} runtime ended this request before it was answered`});
      this.permissions.set(permissionId,{permissionId,presented,settle:decision=>end(decision,decision==='allow'
        ?{decision:'allowed',decisionSource:'manual',optionId:'allow_once'}:{decision:'denied',decisionSource:'manual',optionId:'reject_once'}),cancel:aborted});
      ask.signal.addEventListener('abort',aborted,{once:true});
      this.append({sessionGeneration:this.generation,kind:'permission.requested',permissionId,toolCallId:ask.toolUseID,payload:presented});
      this.changed();
    });
  }
  /**
   * The Owner's one fixed action: reload this session's Ours plugin into the installed release (Claude's own
   * /reload-plugins, run by the session's plugin once it is idle). Bound to the session generation; no other command.
   */
  async applyIntegrationUpdate(request:{commandId:string;sessionGeneration:string},guard?:()=>void){
    this.assertConnected();
    if(typeof request.commandId!=='string'||!request.commandId.trim())throw new FleetError('invalid_request','commandId is required');
    if(request.sessionGeneration!==this.generation)throw new FleetError('stale_state','Agent session changed. Reopen it to apply the update.');
    if(!this.options.native.requestReload)throw new FleetError('capability_unavailable','This session cannot apply an Ours update. It applies when the session next starts.');
    const update=await this.options.native.requestReload(request.commandId,guard);
    this.nativeState={...this.nativeState,integrationUpdate:update};this.changed();
    return update;
  }
  /**
   * Finish a session running in its terminal or the Claude app through its own supported channel, and confirm it only
   * by real session-end evidence (the session's SessionEnd hook recording its end after this request). A registration
   * that merely disappears (withdrawn, grant lost) is not proof: that answers uncertain. Never a signal or a kill.
   */
  async finishNative(requestId:string,options:{timeoutMs?:number;pollMs?:number}={}):Promise<{state:'succeeded'|'failed'|'uncertain';reason?:string}>{
    this.assertConnected();
    if(!this.options.native.finish)throw new FleetError('capability_unavailable','This session cannot be finished from Ours.');
    await this.options.native.finish(requestId);
    const until=Date.now()+(options.timeoutMs??20_000);
    for(;;){
      const outcome=this.options.native.finishOutcome?.(requestId);
      if(outcome?.ended)return {state:'succeeded'};
      if(outcome?.failure)return {state:'failed',reason:outcome.failure};
      if(outcome?.expired)return {state:'uncertain'};
      // The hook records the end before the registration leaves: read again once the registration is gone.
      if(!this.options.connected())return this.options.native.finishOutcome?.(requestId)?.ended?{state:'succeeded'}:{state:'uncertain'};
      if(Date.now()>=until)return {state:'uncertain'};
      await new Promise(resolve=>setTimeout(resolve,options.pollMs??500));
    }
  }
  /** Turn interrupt through the session's own channel (Claude's plugin, Codex's App Server); the process keeps running. */
  async interruptV2(commandId:string,guard?:()=>void){
    this.assertConnected();
    if(typeof commandId!=='string'||!commandId.trim())throw new FleetError('invalid_request','commandId is required');
    if(!this.options.native.interrupt)throw new FleetError('capability_unavailable','This session cannot stop a turn from Ours.');
    const result=await this.options.native.interrupt(commandId,guard);
    if(!result.requested)throw new FleetError('conflict','Nothing is running.');
    return {accepted:true as const,state:'requested' as const,commandId};
  }
  async respondPermissionV2(request:{commandId:string;permissionId:string;optionId:string;sessionGeneration:string;feedback?:string}){
    this.assertConnected();
    const observed=this.observed.get(request.permissionId);
    if(observed){
      if(!observed.options.length||!this.options.native.decide)
        throw new FleetError('capability_unavailable',terminalText(this.permissionsPolicy).refuse);
      const option=observed.options.find(o=>o.optionId===request.optionId);
      if(request.sessionGeneration!==this.generation||this.answered.has(request.permissionId)||!option)
        throw new FleetError('stale_state','permission is settled, expired, invalid, or belongs to another session generation');
      if(request.feedback!==undefined&&!option.input)
        throw new FleetError('invalid_request','This choice takes no note.');
      const note=typeof request.feedback==='string'&&request.feedback.trim()?request.feedback.trim():undefined;
      const toolUseId=observed.toolCallId;
      const report=this.nativeState.permissions;
      const ask=report?.asks.find(a=>a.toolUseId===toolUseId);
      if(report?.stale || this.availability.get(request.permissionId)==='unreachable')
        throw new FleetError('capability_unavailable','The session is reconnecting. Try again when it is available.');
      if(!ask?.answerable || !report?.answers || ask.decided || ask.handedBack ||
         this.deciding.has(request.permissionId) || this.offers.get(request.permissionId)!==offerKey(ask))
        throw new FleetError('stale_state','The offered permissions changed. Check the current request in the terminal.');
      const {decision,choice}=this.permissionsPolicy.choice(request.optionId,option.kind,ask,note);
      this.deciding.add(request.permissionId);
      try {
        await this.options.native.decide(ask.toolUseId,decision,choice,this.offers.get(request.permissionId));
        if(this.observed.get(request.permissionId)===observed)this.answered.set(request.permissionId,request.optionId);
      } finally { this.deciding.delete(request.permissionId); }
      // Followers see the recorded answer at once (the card shows it sent), not only when the session settles it.
      this.changed();
      return {accepted:true as const,commandId:request.commandId};
    }
    const pending=this.permissions.get(request.permissionId);
    if(request.sessionGeneration!==this.generation||!pending||!PERMISSION_OPTIONS.some(o=>o.optionId===request.optionId))
      throw new FleetError('stale_state','permission is settled, expired, invalid, or belongs to another session generation');
    pending.settle(request.optionId==='allow_once'?'allow':'deny');
    return {accepted:true as const,commandId:request.commandId};
  }
  async snapshot():Promise<SessionSnapshot>{return {backend:nativeTraits[this.options.harness].backend,alive:this.options.connected(),readiness:!this.options.connected()||this.nativeState.status==='unavailable'?'failed':this.nativeState.status==='idle'?'idle':'running',sessionId:this.generation};}
  async agentContacts(){this.assertConnected();if(!this.options.correspondence)throw new FleetError('capability_unavailable','Native correspondence unavailable');return this.options.correspondence();}
  async agentHistory(request:AgentHistoryQuery){this.assertConnected();if(!/^[a-f0-9]{64}$/i.test(request.peer_cid)||!Number.isInteger(request.limit??100)||(request.limit??100)<1||(request.limit??100)>1000||!Number.isInteger(request.before_seq??0)||(request.before_seq??0)<0)throw new FleetError('invalid_request','Invalid history query');if(!this.options.correspondence)throw new FleetError('capability_unavailable','Native correspondence unavailable');return this.options.correspondence(request);}
  async recentOutput(){return {events:[],truncated:false};}
  async sendText(text:string){const receipt=await this.submitPromptV2({commandId:randomUUID(),text,actorBrowserSession:'legacy',source:'owner_admin_console'});return {accepted:true,promptId:receipt.promptId,queuedBehind:0,terminalOutcomeKnown:false,detail:'Native input queued; terminal remains independently controlled'};}
  async sync(){
    if(this.syncing)return this.syncing;
    this.syncing=this.sending.then(async()=>{
      this.assertConnected();
      const snapshot=await this.options.native.read();
      this.assertConnected();this.nativeState=snapshot;
      const open=[...this.commands.values()].filter(c=>c.status!=='not_sent'&&!this.completed.has(c.receipt.promptId))
        .sort(byAdmission);
      const start=(command:Command)=>{
        if(this.started.has(command.receipt.promptId))return;
        this.append({sessionGeneration:this.generation,kind:'prompt.started',promptId:command.receipt.promptId,source:'owner_admin_console',feedReply:command.feedReply,payload:{}});
        this.started.add(command.receipt.promptId);
      };
      for(const command of open){
        const observed=snapshot.messages.some(m=>m.clientId===command.clientId);
        if(command.status==='intent'&&(observed||snapshot.queued.includes(command.clientId)||snapshot.finished?.some(item=>item.clientId===command.clientId))){
          command.status='sent';atomicPrivateWrite(this.commandPath(command.receipt.commandId),command);
        }
        // The native session accepted this exact input (its correlated user message): started, once. Journaled before
        // the reply it causes, so the reply's ledger time follows it.
        if(observed)start(command);
      }
      const drafts: Parameters<ConversationEventStore['appendTranscript']>[0] = [];
      const pending = new Map<string,string>(), times = new Map<string,string>();
      const updates: [string,string][] = [];
      let lastAt = this.lastAt;
      for(const message of snapshot.messages){
        if(message.clientId&&this.commands.has(message.clientId))continue;
        const messageId=`native:${message.id}`;
        const payload={role:message.role,content:textBlock(message.text)};
        // Output of an App prompt's own native turn carries that prompt's id (apps count only their own prompt's reply).
        const replyTo=message.role==='assistant'&&!message.promptId&&message.replyTo?this.commands.get(message.replyTo):undefined;
        const attribution={feedReply:message.feedReply??replyTo?.feedReply,promptId:message.promptId??replyTo?.receipt.promptId,chatActivityUnverified:message.chatActivityUnverified};
        const digest=JSON.stringify({payload,...attribution});if((pending.get(messageId)??this.seen.get(messageId))===digest)continue;
        const at=times.get(messageId)??this.times.get(messageId)??this.nativeAt(lastAt,message.at);
        times.set(messageId,at);
        if(at>lastAt)lastAt=at;
        drafts.push({sessionGeneration:this.generation,kind:'message.replace',messageId,
          source:message.role==='user'?'local_console':'agent',...attribution,at,payload});
        pending.set(messageId,digest); updates.push([messageId,digest]);
      }
      for(const tool of snapshot.tools??[]){
        // The provider's own tool id is the row's id: a live row and its persisted form are the same row, never two.
        const payload:ToolUpsertPayload={toolCallId:tool.id,snapshot:true,title:tool.title,...(tool.kind?{kind:tool.kind}:{}),...(tool.status?{status:tool.status}:{}),
          ...(tool.rawInput?{rawInput:tool.rawInput}:{}),...(tool.rawOutput?{rawOutput:tool.rawOutput}:{})};
        const promptId=tool.replyTo?this.commands.get(tool.replyTo)?.receipt.promptId:undefined;
        const key='tool:'+tool.id,digest=JSON.stringify({payload,promptId});if((pending.get(key)??this.seen.get(key))===digest)continue;
        drafts.push({sessionGeneration:this.generation,kind:'tool.upsert',toolCallId:tool.id,source:'agent',...(promptId?{promptId}:{}),payload});
        pending.set(key,digest); updates.push([key,digest]);
      }
      this.store.appendTranscript(drafts, (event,index) => {
        if(event.at>this.lastAt)this.lastAt=event.at;
        if(event.messageId)this.times.set(event.messageId,event.at);
        this.seen.set(...updates[index]!);
      });
      this.observe(snapshot);
      for(const command of open){
        // A queue acknowledgement is not a completed native turn; only the native outcome for this exact input is.
        const finished=snapshot.finished?.find(item=>item.clientId===command.clientId);
        if(!finished)continue;
        // A turn that ended before its input was observed still starts before it completes.
        start(command);
        this.append({sessionGeneration:this.generation,kind:'turn.completed',promptId:command.receipt.promptId,feedReply:command.feedReply,payload:{outcome:finished.outcome}});
        this.completed.add(command.receipt.promptId);
      }
      this.failed=false;this.changed();
    }).catch(error=>{this.failed=true;this.changed();throw error;}).finally(()=>{this.syncing=undefined;});
    this.sending=this.syncing.then(()=>{},()=>{});
    return this.syncing;
  }
  async conversationPage(request:{after?:string;limit?:number}={}){await this.sync();return {...this.store.page(request),snapshot:this.state()};}
  async conversationTail(request:{before?:string;limit?:number;signal?:AbortSignal}={}){await this.sync();return conversationTailPage(this.options.directory,request,this.state(),undefined,request.signal);}
  async submitPromptV2(request:{commandId:string;text:string;actorBrowserSession:string;source:'owner_admin_console';expectedSessionGeneration?:string;requireIdle?:boolean;expectedIdentityCid?:string;feedReply?:FeedReplyOrigin},guard?:()=>void):Promise<PromptReceipt>{
    if(this.options.readOnly)throw new FleetError('capability_unavailable',nativeTraits[this.options.harness].readOnly);
    await this.sync();
    let replayOnly = false;
    const run=async()=>{
      this.assertConnected();
      // Never wait for an external roster while holding session or grant locks.
      if (this.options.beforeInput && request.commandId) {
        const path=this.commandPath(request.commandId);
        replayOnly = existsSync(path) && (!request.feedReply || JSON.parse(readFileSync(path,'utf8')).status!=='not_sent');
        if (!replayOnly) {
          await this.options.beforeInput();
          this.assertConnected();
        }
      }
      // Identity fence: admit only while the session's live Ours binding is the CID the caller expects (e.g. a status
      // answer). The registry's recorded CID alone is not proof: the fence re-verifies the actual binding and holds it.
      if(request.expectedIdentityCid!==undefined){
        const expected=canonicalAddress(request.expectedIdentityCid);
        if(!this.options.identityFence)throw new FleetError('capability_unavailable','this native session cannot verify its identity at admission');
        if(expected!==canonicalAddress(this.options.cid))
          throw new FleetError('conflict','identity_mismatch: this native session is bound to a different identity; nothing was admitted');
        return this.options.identityFence(expected,admit);
      }
      return admit();
    };
    const admit=async():Promise<PromptReceipt>=>{
      this.assertConnected();
      if(request.requireIdle)throw new FleetError('capability_unavailable','Atomic idle-only admission is unavailable for native sessions');
      if(request.expectedSessionGeneration&&request.expectedSessionGeneration!==this.generation)throw new FleetError('stale_state','Participant generation changed');
      if(!request.commandId||!request.text.trim())throw new FleetError('invalid_request','A command ID and nonempty message are required');
      const digest=ConversationEventStore.bodyDigest(request.text);
      const path=this.commandPath(request.commandId);
      let retry:PromptReceipt|undefined;
      if(existsSync(path)){
        const previous=JSON.parse(readFileSync(path,'utf8')) as Command;
        if(previous.digest!==digest||previous.feedReply?.statusId!==request.feedReply?.statusId)throw new FleetError('idempotency_conflict','Command ID was already used for a different prompt');
        if(previous.status==='sent')return previous.receipt;
        if(!request.feedReply||previous.status!=='not_sent')throw new FleetError('conflict','Native input outcome is unknown. Check the terminal before sending a new command.');
        if(previous.receipt.sessionGeneration!==this.generation)throw new FleetError('stale_state','Participant generation changed');
        retry=previous.receipt;
      }
      if(this.nativeState.status==='unavailable')throw new FleetError('capability_unavailable',nativeTraits[this.options.harness].unavailable);
      if(request.feedReply&&(!request.expectedIdentityCid||!this.nativeState.feedReplies))
        throw new FleetError('capability_unavailable',nativeTraits[this.options.harness].feedUnavailable);
      let chatActivityAt='';
      if(request.feedReply)for(const message of this.nativeState.messages){
        const at=message.at&&Date.parse(message.at);
        if(!message.feedReply&&!message.chatActivityUnverified&&at&&Number.isFinite(at)){
          const date=new Date(at).toISOString();
          if(date>chatActivityAt)chatActivityAt=date;
        }
      }
      // Losing a receipt while acquiring the fence cannot turn a replay into an unchecked send.
      if (replayOnly) throw new FleetError('conflict', 'Native input outcome is unknown. Check the conversation before sending a new command.');
      // The serialized send can outlive the caller’s authority.
      guard?.();
      const receipt=retry??(():PromptReceipt=>{
        const promptId=randomUUID();
        const event=this.append({sessionGeneration:this.generation,kind:'prompt.admitted',promptId,commandId:request.commandId,source:'owner_admin_console',feedReply:request.feedReply,actor:{browserSession:request.actorBrowserSession},payload:{text:textBlock(request.text),queuedBehind:0}});
        return {commandId:request.commandId,promptId,state:'queued',queuedBehind:0,acceptedAt:event.at,eventCursor:String(event.seq),sessionGeneration:this.generation};
      })();
      const clientId=`ours-fleet-human:${this.options.cid}:${request.commandId}`;
      const command:Command={digest,receipt,status:'intent',clientId,feedReply:request.feedReply};
      atomicPrivateWrite(path,command);this.commands.set(clientId,command);
      try{
        this.assertConnected();await this.options.native.submit(request.text,clientId,
          request.feedReply?{origin:request.feedReply,chatActivityAt,promptId:receipt.promptId,guard,
            notSent:()=>{command.status='not_sent';atomicPrivateWrite(path,command);}}:undefined);
        command.status='sent';atomicPrivateWrite(path,command);
        this.changed();return receipt;
      }catch(error){this.failed=true;this.changed();throw error;}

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
  /** `ended`: the participant left (exit, withdrawal, revocation); its terminal asks are retired without a verdict. */
  close(ended=false){this.disposed=true;clearInterval(this.timer);
    for(const pending of [...this.permissions.values()])pending.cancel();
    if(ended)for(const [permissionId,presented] of [...this.observed])this.retireObserved(permissionId,presented);
    this.projection?.stop();this.changed();this.store.close();this.listeners.clear();}
}
