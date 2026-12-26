import { commandArguments } from '../session/command-arguments.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,readdirSync,mkdirSync,rmSync,writeFileSync,linkSync,constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {join,basename,dirname} from 'node:path';
import {homedir} from 'node:os';
import {createInterface} from 'node:readline';
import {atomicPrivateWrite} from '../agent-ours/state.js';
import {fsyncDirectory,withFileLock} from '../atomic-file.js';
import type {NativeConversationTransport,NativeTranscript,NativeMessage,NativeIntegrationUpdate} from './native-conversation.js';
import {nativeParticipationRoot} from '../native-participation.js';
import {nativeClaudeProfileDirectory, NATIVE_CLAUDE_UUID} from '../harness/native-claude-sdk.js';
import type {FeedReplyOrigin} from '../session/conversation-types.js';
import {FleetError} from './errors.js';

/**
 * answerable: the plugin is holding this exact request open for one App decision (an ordinary ask to the person).
 * reconnecting: still held, but the plugin's waiter is failing and being retried (an App decision is recorded and
 * applied once it runs again). handedBack: Claude's own prompt took over: the person chose it (`person`), the session
 * stopped taking part in Ours (`ended`), or the session switched to a mode whose asks are not the person's, such as auto
 * (`mode`). No infrastructure fault hands a request back.
 */
export type NativePermissionAskView={toolUseId:string;tool:string;title:string;at:number;answerable?:true;decided?:'app'|'terminal';
 reconnecting?:true;handedBack?:'person'|'ended'|'mode';
 /**
  * Claude's own suggested permission changes for this request (`permission_suggestions`), one per received entry and in
  * the order received. The API exposes the entries, not Claude's buttons, labels or order: each is described from its own
  * type, items and destination, and choosing it echoes exactly that one frozen entry. `more`: some entry is not shown.
  */
 suggestions?:NativeSuggestion[];more?:true;
 /** The request can be refused with a message for Claude ("No, and tell Claude what to do differently"). */
 feedback?:true;
 /** The request can be refused and Claude's turn stopped with it (a deny with `interrupt`). */
 stop?:true};
export type NativeSuggestionDestination='session'|'localSettings'|'projectSettings'|'userSettings'|'cliArg';
/** update: a change that replaces or removes rules, or removes folders (`change`/`behavior` say which). */
export type NativeSuggestion={type:'addRules'|'setMode'|'addDirectories'|'update';items:string[];destination:NativeSuggestionDestination;
 change?:'replaceRules'|'removeRules'|'removeDirectories';behavior?:'allow'|'deny'|'ask'};
const ALWAYS_DESTINATIONS=['session','localSettings','projectSettings','userSettings','cliArg'];
export const MAX_SUGGESTIONS=8;
export const MAX_OFFERED=12;
function validSuggestion(v:NativeSuggestion):boolean{
 if(!v||!ALWAYS_DESTINATIONS.includes(v.destination)||!Array.isArray(v.items)||!v.items.length||v.items.length>20
  ||!v.items.every(i=>typeof i==='string'&&i.length>0&&i.length<=300))return false;
 if(v.type==='addRules'||v.type==='addDirectories')return v.change===undefined&&v.behavior===undefined;
 if(v.type==='setMode')return v.items.length===1&&/^[A-Za-z]{1,40}$/.test(v.items[0])&&v.items[0]!=='bypassPermissions'&&v.change===undefined&&v.behavior===undefined;
 if(v.type!=='update')return false;
 if(v.change==='removeDirectories')return v.behavior===undefined;
 return (v.change==='replaceRules'||v.change==='removeRules')
  &&(v.behavior==='allow'||v.behavior==='deny'||v.behavior==='ask');
}
export const MAX_FEEDBACK=1000;
/** One App choice beyond allow/deny: Claude's suggestion or note or stop; Codex's offered decision or session scope. */
export type NativeChoice={suggestion?:number;message?:string;stop?:true;offered?:number;scope?:'session'};
/** How a request left: run (approved), refused by an explicit decision (denied), or ended without one; decidedBy names who decided. */
/** unattributed: the App's decision was sent, but whose answer the native client applied is unknown (never claimed as the App's). */
/**
 * `saved`/`where` (the App's chosen suggestion only): what its destination file holds once the call settled, read by the
 * plugin. confirmed / unchanged (not there) / unconfirmed (unreadable); `session`: a session or run change, in no file.
 */
export type NativePermissionOutcome={toolUseId:string;outcome:'approved'|'denied'|'ended';decidedBy?:'app'|'terminal';unattributed?:true;
 saved?:'confirmed'|'unchanged'|'unconfirmed'|'session';where?:NativeSuggestionDestination};
/** One decision for one held request: allow or deny, or `native` (hand it back to Claude's own prompt). */
/**
 * `suggestion`: allow and apply that one received suggestion (by its index); `message`: a deny's words for Claude;
 * `stop`: deny and stop the turn. Codex: `offered` answers with that one offered decision (by index), exactly as Codex
 * offered it; `scope: 'session'` grants requested permissions for the session instead of the turn.
 */
export type NativePermissionDecision={toolUseId:string;decision:'allow'|'deny'|'native';by:'app'|'terminal'|'timeout'|'ended';at:number;
 suggestion?:number;message?:string;stop?:true;offered?:number;scope?:'session'};
export function claudeDecisionPath(directory:string,toolUseId:string){return join(directory,'decision-'+createHash('sha256').update(toolUseId).digest('hex')+'.json');}
/**
 * Create the one decision file for an exact request; false when a decision already exists (the first one stands).
 * Linked into place from a private temporary file, so it is never seen half-written and never replaced.
 */
export function claimClaudeDecision(directory:string,row:Omit<NativePermissionDecision,'at'>):boolean{
 if(!TOOL_USE_ID.test(row.toolUseId))throw new FleetError('invalid_request','Invalid permission request id');
 const path=claudeDecisionPath(directory,row.toolUseId),temporary=`${path}.${process.pid}.${randomUUID()}.tmp`;
 writeFileSync(temporary,JSON.stringify({...row,at:Date.now()}),{mode:0o600,flag:'wx'});
 try{linkSync(temporary,path);return true;}
 catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')return false;throw error;}
 finally{rmSync(temporary,{force:true});}
}
export function readClaudeDecision(directory:string,toolUseId:string):NativePermissionDecision|undefined{
 try{
  const row=JSON.parse(readFileSync(claudeDecisionPath(directory,toolUseId),'utf8')) as NativePermissionDecision;
  return row.toolUseId===toolUseId&&['allow','deny','native'].includes(row.decision)
   &&(row.suggestion===undefined||(row.decision==='allow'&&Number.isInteger(row.suggestion)&&row.suggestion>=0&&row.suggestion<MAX_SUGGESTIONS))
   &&(row.message===undefined||(row.decision==='deny'&&typeof row.message==='string'&&row.message.length>0&&row.message.length<=MAX_FEEDBACK))
   &&(row.stop===undefined||(row.decision==='deny'&&row.stop===true))
   &&(row.offered===undefined||(row.decision!=='native'&&Number.isInteger(row.offered)&&row.offered>=0&&row.offered<MAX_OFFERED))
   &&(row.scope===undefined||(row.decision==='allow'&&row.scope==='session'))?row:undefined;
 }catch{return undefined;}
}
/**
 * The decisions in a session's bridge directory not reported yet, each once: a decision file counts only when it is
 * the valid first-wins winner read back through its exact request's own path (a file under another name, a half
 * written or invalid one is never reported). `reported` keeps the names already reported across calls.
 */
export function unreportedClaudeDecisions(directory:string,reported:Set<string>):NativePermissionDecision[]{
 const found:NativePermissionDecision[]=[];
 let names:string[];try{names=readdirSync(directory);}catch{return found;}
 for(const name of names){
  if(!/^decision-[a-f0-9]{64}\.json$/.test(name)||reported.has(name))continue;
  try{
   const toolUseId=(JSON.parse(readFileSync(join(directory,name),'utf8')) as {toolUseId?:unknown}).toolUseId;
   const decided=typeof toolUseId==='string'?readClaudeDecision(directory,toolUseId):undefined;
   if(!decided||basename(claudeDecisionPath(directory,decided.toolUseId))!==name)continue;
   reported.add(name);found.push(decided);
  }catch{/* not readable now: a later scan retries */}
 }
 return found;
}
/** The line the session's claude-watch child prints for one decision; the plugin applies it to that exact held request. */
export function claudeDecisionLine(row:NativePermissionDecision):string{
 return 'decided '+JSON.stringify({toolUseId:row.toolUseId,decision:row.decision,by:row.by,
  ...(row.suggestion!==undefined?{suggestion:row.suggestion}:{}),...(row.message!==undefined?{message:row.message}:{}),...(row.stop?{stop:true}:{})});
}
export type ClaudePulse={transcriptPath:string;lastMessageId:string|null;status:'idle'|'busy'|'waiting';correlations:Record<string,string>;finished:NonNullable<NativeTranscript['finished']>;ready:boolean;at:number;
 /** The plugin reports the tool approvals Claude puts to the person (exact tool_use_id), read-only for the App. */
 feedReplySupport?:true;feedReplyMessages?:Array<{id:string;clientId:string}>;
 ordinaryPromptIds?:string[];feedReplyMore?:true;chatActivityAt?:string;
 observesPermissions?:boolean;permissions?:NativePermissionAskView[];permissionOutcomes?:NativePermissionOutcome[];
 /** The plugin can hold an ordinary ask open for one App decision (asks marked answerable). */
 answersPermissions?:true;
 /**
  * The plugin can run one Owner-requested reload of this session's plugins (Claude's own /reload-plugins), and reports
  * the version of its own running module and of the release the hook settings name now; a failed reload once.
  */
 reloadSupport?:true;pluginVersion?:string|null;installedPluginVersion?:string|null;reloadFailure?:string;
 /**
  * The plugin can end its running main-loop turn ($.turn.abort) and reports that turn's id (`turnId`, null when no
  * turn runs), so an App interrupt is fenced to the exact turn it was requested for.
  */
 interruptSupport?:true;turnId?:string|null;
 /** The plugin can end its Claude session the way the person would (built-in /exit), and reports a failed attempt once. */
 finishSupport?:true;finishFailure?:string;
 /** Where the session runs, for the App's wording. */
 client?:'terminal'|'claude-app';
 /**
  * The session's settings as Claude reports them (model: `$.session.model()`; mode: the engine's permission mode;
  * effort: what the last main-loop model request used). Read-only: no session-local setter is established.
  */
 settings?:{model?:string;mode?:string;effort?:string};
 /** The plugin runs App-requested slash commands through Claude's own `$.command.run` and reports each result once. */
 commandSupport?:true;commands?:ClaudeCommand[];commandResults?:ClaudeCommandResult[]};
export type ClaudeCommand={name:string;description:string;source:string;plugin?:string};
/**
 * `saved` (/model, /effort with a value): what Claude's settings files hold afterwards, read by the plugin before and
 * after the run. confirmed: a file holds the value under the command's key (`already`: it did before the run);
 * unchanged: every file read, none holds it; unconfirmed: a file could not be read. Never inferred from the request.
 */
export type ClaudeSavedDefault={state:'confirmed'|'unchanged'|'unconfirmed';source?:'user'|'project'|'local';key?:string;already?:true};
/** `prior`/`after` (/model): the session's model read right before and right after this run (correlated readback). */
export type ClaudeCommandResult={id:string;state:'done'|'failed';text?:string;error?:string;saved?:ClaudeSavedDefault;prior?:string;after?:string};
const SAVED_SOURCES=['user','project','local'];
const validSaved=(v:ClaudeSavedDefault|undefined)=>v===undefined||(!!v&&['confirmed','unchanged','unconfirmed'].includes(v.state)
 &&(v.source===undefined||SAVED_SOURCES.includes(v.source))&&(v.key===undefined||(typeof v.key==='string'&&v.key.length>0&&v.key.length<=64))
 &&(v.already===undefined||v.already===true)&&(v.state==='confirmed'?v.source!==undefined&&v.key!==undefined:v.source===undefined&&v.key===undefined&&v.already===undefined));
const COMMAND_NAME=/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,99}$/;
const RUN_ID=/^[A-Za-z0-9_-]{8,200}$/;
const reportText=(v:unknown,max:number)=>v===undefined||(typeof v==='string'&&v.length>0&&v.length<=max);
/** The session's reported settings are well formed (each value absent, or a bounded non-empty string). */
export function validClaudeSettings(settings:ClaudePulse['settings']):boolean{
 return settings===undefined||(!!settings&&typeof settings==='object'&&reportText(settings.model,200)&&reportText(settings.mode,64)&&reportText(settings.effort,32));
}
/** One listed slash command is well formed. */
export function validClaudeCommand(c:ClaudeCommand):boolean{
 return !!c&&typeof c.name==='string'&&COMMAND_NAME.test(c.name)&&typeof c.description==='string'&&c.description.length<=300
  &&typeof c.source==='string'&&c.source.length<=32&&reportText(c.plugin,100);
}
/** The plugin's command results are well formed. */
export function validCommandResults(results:ClaudePulse['commandResults']):boolean{
 return results===undefined||(Array.isArray(results)&&results.length<=50&&results.every(r=>r&&typeof r.id==='string'&&RUN_ID.test(r.id)
  &&(r.state==='done'||r.state==='failed')&&(r.text===undefined||(typeof r.text==='string'&&r.text.length<=8000))&&reportText(r.error,300)&&validSaved(r.saved)&&reportText(r.after,200)&&(r.after===undefined||r.state==='done')&&reportText(r.prior,200)&&(r.prior===undefined||r.state==='done')));
}
/** The plugin's settings and command report is well formed as a whole (every part; see claudeCommandReport for the parts). */
export function validCommandReport(state:Pick<ClaudePulse,'settings'|'commandSupport'|'commands'|'commandResults'>):boolean{
 return validClaudeSettings(state.settings)
  &&(state.commandSupport===undefined||state.commandSupport===true)
  &&(state.commands===undefined||(Array.isArray(state.commands)&&state.commands.length<=300&&state.commands.every(validClaudeCommand)))
  &&validCommandResults(state.commandResults);
}
/**
 * The plugin's report, part by part: a malformed part never hides the others. Valid settings stand on their own; a
 * malformed listed command is left out alone (counted, by name in `omittedNames` for diagnosis); command runs need the
 * plugin's command support and well-formed results.
 */
export function claudeCommandReport(state:Pick<ClaudePulse,'settings'|'commandSupport'|'commands'|'commandResults'>):{
 settings?:NonNullable<ClaudePulse['settings']>;commands:ClaudeCommand[];omittedNames:string[];runs:boolean}{
 const listed=Array.isArray(state.commands)?state.commands.slice(0,300):[];
 const commands=listed.filter(validClaudeCommand);
 const omittedNames=listed.filter(c=>!validClaudeCommand(c)).map(c=>String(c?.name??'').slice(0,100));
 return {...(state.settings&&validClaudeSettings(state.settings)?{settings:state.settings}:{}),commands,omittedNames,
  runs:state.commandSupport===true&&validCommandResults(state.commandResults)};
}
const loggedOmissions=new Set<string>();
/** Name the commands a session's report left out, once per distinct set, so a blank `/` entry can be diagnosed. */
function logOmitted(session:string,names:string[]){
 if(!names.length)return;
 const key=session+'\0'+names.join('\0');
 if(loggedOmissions.has(key)||loggedOmissions.size>=200)return;
 loggedOmissions.add(key);
 console.error(`Claude session ${session}: ${names.length} listed command(s) left out as malformed: ${names.slice(0,20).map(n=>JSON.stringify(n)).join(', ')}`);
}
/**
 * Built-in commands the App may run in a Claude session: ones that act on the session or answer in text. Every other
 * built-in stays with the terminal: it opens a panel or dialog there (/permissions, /config, /status, login, and /model
 * or /effort without a value), or switches mode or session (/plan, /resume, /exit).
 */
export const CLAUDE_REMOTE_BUILTINS=new Set(['compact','context','cost','usage','clear','init','review','security-review','pr-comments','todos','release-notes']);
/**
 * Built-ins that, typed with a value, change the session and save Claude Code's own default for new sessions (Claude's
 * documented behavior for inline `/model <name>` and `/effort <level>`). Run only on the person's explicit action, with
 * that scope stated first; never without a value (their picker is a terminal panel).
 */
export const CLAUDE_DEFAULT_COMMANDS=new Set(['model','effort']);
/** The session's commands the App may run: the built-ins above, and every plugin, user and MCP command except Ours'. */
export function claudeRemoteCommands(commands:ClaudeCommand[]|undefined):Array<ClaudeCommand&{scope?:'session_and_default'}>{
 return (commands??[]).flatMap(c=>c.source==='builtin'
  ?CLAUDE_REMOTE_BUILTINS.has(c.name)?[c]:CLAUDE_DEFAULT_COMMANDS.has(c.name)?[{...c,scope:'session_and_default' as const}]:[]
  :['plugin','user','mcp'].includes(c.source)&&c.plugin!=='ours-fleet-native'?[c]:[]);
}
/** One App-requested command run, handed to the plugin once. */
/** `before`: for /model and /effort, the session's reported value when the run was requested (its readback baseline). */
type RunRequest={runId:string;command:string;args?:string;at:number;handedAt?:number;expiredAt?:number;before?:string|null};
/** A run not handed to the plugin within this long (the plugin stopped exchanging) has expired. */
export const RUN_HANDOFF_MS=60_000;
/** Runs, with their outcome, are kept this long for the App and then dropped. */
const RUN_KEEP_MS=3_600_000;
export type NativeCommandRun={runId:string;command:string;args?:string;state:'waiting'|'running'|'done'|'failed'|'expired';text?:string;error?:string;at:number;before?:string|null;saved?:ClaudeSavedDefault;prior?:string;after?:string};
/** The plugin's finish report, or nothing when it is malformed. */
export function validFinishReport(state:Pick<ClaudePulse,'finishSupport'|'finishFailure'|'client'>):boolean{
 return (state.finishSupport===undefined||state.finishSupport===true)
  &&(state.finishFailure===undefined||(typeof state.finishFailure==='string'&&state.finishFailure.length>0&&state.finishFailure.length<=200))
  &&(state.client===undefined||state.client==='terminal'||state.client==='claude-app');
}
/** One App Finish for this activation: handed to the plugin once; its failure, if the plugin reports one, is kept here. */
type FinishRequest={requestId:string;at:number;handedAt?:number;failure?:string};
export const FINISH_EXPIRY_MS=30_000;
const TURN_ID=/^[A-Za-z0-9_.:-]{1,200}$/;
/** The plugin's interrupt report, or nothing when it is malformed. */
export function validInterruptReport(state:Pick<ClaudePulse,'interruptSupport'|'turnId'>):boolean{
 return (state.interruptSupport===undefined||state.interruptSupport===true)
  &&(state.turnId===undefined||state.turnId===null||(typeof state.turnId==='string'&&TURN_ID.test(state.turnId)));
}
/** One App interrupt for the exact main-loop turn the plugin last reported; it expires and never outlives that turn. */
type InterruptRequest={requestId:string;turnId:string;at:number};
export const INTERRUPT_EXPIRY_MS=30_000;
const PLUGIN_VERSION=/^[0-9A-Za-z.+-]{1,64}$/;
/** The plugin's update report, or nothing when it is malformed. */
export function validReloadReport(state:Pick<ClaudePulse,'reloadSupport'|'pluginVersion'|'installedPluginVersion'|'reloadFailure'>):boolean{
 const version=(v:unknown)=>v===undefined||v===null||(typeof v==='string'&&PLUGIN_VERSION.test(v));
 return (state.reloadSupport===undefined||state.reloadSupport===true)&&version(state.pluginVersion)&&version(state.installedPluginVersion)
  &&(state.reloadFailure===undefined||(typeof state.reloadFailure==='string'&&state.reloadFailure.length>0&&state.reloadFailure.length<=200));
}
/** One Owner-requested reload, bound to this session's activation directory. */
type ReloadRequest={commandId:string;from:string;expected:string;at:number;claimedAt?:number;confirmedAt?:number;failedAt?:number;failure?:string};
/** An applying reload not confirmed by the replacement module's version within this long has failed. */
export const RELOAD_CONFIRM_MS=60_000;
/** How long a confirmed update stays reported as just applied. */
const RELOAD_UPDATED_MS=30_000;
const TOOL_USE_ID=/^[A-Za-z0-9_.-]{1,200}$/;
/** The plugin's permission report, or nothing when it is malformed (a bridge state is never trusted blindly). */
export function validPermissionReport(state:Pick<ClaudePulse,'observesPermissions'|'permissions'|'permissionOutcomes'|'answersPermissions'>):boolean{
 if(state.observesPermissions===undefined&&state.permissions===undefined&&state.permissionOutcomes===undefined&&state.answersPermissions===undefined)return true;
 if(state.answersPermissions!==undefined&&state.answersPermissions!==true)return false;
 return state.observesPermissions===true&&Array.isArray(state.permissions)&&state.permissions.length<=100&&Array.isArray(state.permissionOutcomes)&&state.permissionOutcomes.length<=500
  &&state.permissions.every(a=>a&&TOOL_USE_ID.test(a.toolUseId)&&typeof a.tool==='string'&&a.tool.length<=200&&typeof a.title==='string'&&a.title.length<=300&&Number.isFinite(a.at)
   &&(a.answerable===undefined||(a.answerable===true&&state.answersPermissions===true))
   &&(a.decided===undefined||a.decided==='app'||a.decided==='terminal')
   &&(a.reconnecting===undefined||a.reconnecting===true)
   &&(a.handedBack===undefined||a.handedBack==='person'||a.handedBack==='ended'||a.handedBack==='mode')
   &&(a.suggestions===undefined||(Array.isArray(a.suggestions)&&a.suggestions.length>0&&a.suggestions.length<=MAX_SUGGESTIONS&&a.suggestions.every(validSuggestion)))
   &&(a.more===undefined||a.more===true)
   &&(a.feedback===undefined||a.feedback===true)&&(a.stop===undefined||a.stop===true))
  &&state.permissionOutcomes.every(o=>o&&TOOL_USE_ID.test(o.toolUseId)&&(o.outcome==='approved'||o.outcome==='denied'||o.outcome==='ended')
   &&(o.decidedBy===undefined||o.decidedBy==='app'||o.decidedBy==='terminal')&&(o.unattributed===undefined||o.unattributed===true)
   &&(o.saved===undefined||(o.outcome==='approved'&&['confirmed','unchanged','unconfirmed','session'].includes(o.saved)&&ALWAYS_DESTINATIONS.includes(o.where as string)))
   &&(o.where===undefined||o.saved!==undefined));
}
const MAX_FEED_REPLY_REPORT=100;
const activityTime=(value:unknown):value is string=>typeof value==='string'&&value.length===24
 && Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
export function validFeedReplyReport(state:Pick<ClaudePulse,'feedReplySupport'|'feedReplyMessages'|'ordinaryPromptIds'|'feedReplyMore'|'chatActivityAt'>):boolean{
 if(state.feedReplySupport===undefined&&state.feedReplyMessages===undefined&&state.ordinaryPromptIds===undefined&&state.feedReplyMore===undefined&&state.chatActivityAt===undefined)return true;
 return state.feedReplySupport===true&&Array.isArray(state.feedReplyMessages)&&state.feedReplyMessages.length<=MAX_FEED_REPLY_REPORT
  &&state.feedReplyMessages.every(row=>row&&typeof row.id==='string'&&NATIVE_CLAUDE_UUID.test(row.id)&&typeof row.clientId==='string'&&row.clientId.length<=512)
  &&(state.ordinaryPromptIds===undefined||(Array.isArray(state.ordinaryPromptIds)&&state.ordinaryPromptIds.length<=MAX_FEED_REPLY_REPORT
      &&state.ordinaryPromptIds.every(id=>typeof id==='string'&&NATIVE_CLAUDE_UUID.test(id))))
  &&(state.feedReplyMore===undefined||state.feedReplyMore===true)
  &&(state.chatActivityAt===undefined||activityTime(state.chatActivityAt));
}
type FeedReplyInput={origin:FeedReplyOrigin;chatActivityAt:string;promptId:string};
type QuietOutput={origin:FeedReplyOrigin;promptId:string};
/** Existing transcript watermark and the next proven independent prompt, neither included. */
type AttributionFence={after:string|null;before?:string;previousOrdinaryPromptIds?:string[]};
/** Exact native UUID and profile; the projection survives a process or participation generation. */
export function claudeFeedReplyPath(nativeId:string,profile=nativeClaudeProfileDirectory()):string{
 if(!NATIVE_CLAUDE_UUID.test(nativeId))throw new Error('Invalid Claude session identity');
 return join(nativeParticipationRoot(),'claude-archive',createHash('sha256').update(profile).digest('hex'),'feed-replies',nativeId+'.json');
}
function readProjection<T>(file:string|undefined):T|undefined{
 if(!file)return undefined;
 try{return JSON.parse(readFileSync(file,'utf8')) as T;}
 catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}
export function claudeChatActivityAt(nativeId:string):string|undefined{
 try{
  const time=readProjection<{chatActivityAt:string}>(claudeFeedReplyPath(nativeId))?.chatActivityAt;
  return time===''||activityTime(time)?time:undefined;
 }
 catch{return undefined;}
}
/** The Claude bridge ran out of its time budget; nothing was claimed. */
export class ClaudeBridgeDeadlineError extends Error{}

/** Where the SessionEnd hook records that a Claude session really ended (durable, per session, latest end only). */
export const claudeEndedPath=(session:string)=>join(nativeParticipationRoot(),'claude-ended',`${createHash('sha256').update(session).digest('hex')}.json`);
export type ClaudeSessionEnd={at:number;reason?:string;activation?:string};
export function recordClaudeSessionEnd(session:string,end:{reason?:string;activation?:string}):void{
 mkdirSync(join(nativeParticipationRoot(),'claude-ended'),{recursive:true,mode:0o700});
 atomicPrivateWrite(claudeEndedPath(session),{at:Date.now(),...(end.reason?{reason:end.reason}:{}),...(end.activation?{activation:end.activation}:{})} satisfies ClaudeSessionEnd);
}
export function claudeSessionEnd(session:string):ClaudeSessionEnd|undefined{
 try{const end=JSON.parse(readFileSync(claudeEndedPath(session),'utf8')) as ClaudeSessionEnd;return Number.isFinite(end?.at)?end:undefined;}catch{return undefined;}
}
type Queued={text:string;clientId:string;sequence:number;claimed?:boolean;feedReply?:FeedReplyInput};
export class NativeClaudeConversation implements NativeConversationTransport{
 /**
  * handoff: the final admission boundary. It must run `claim` synchronously as part of its own live verification of the
  * session's Ours binding (directly after the check, before any cleanup) and resolve true only when it did. Otherwise,
  * or on an error, the input stays queued and unclaimed and is not returned to the plugin.
  *
  * lockDeadline: absolute time (ms) after which pulse neither waits for nor enters pulse.lock; it rejects with
  * ClaudeBridgeDeadlineError, holding nothing and changing nothing (a holder killed mid-pulse leaves the lock for
  * up to the lock's stale age).
  */
 constructor(private directory:string,private nativeId:string,private guard:()=>void,private projects=join(process.env.CLAUDE_CONFIG_DIR??join(homedir(),'.claude'),'projects'),private handoff?:(claim:()=>void)=>Promise<boolean>,private lockDeadline?:number,private feedReplyPath?:string,private activation?:string){}
 /**
  * The plugin's watcher process is still running (it exits with its Claude process). A report that stopped
  * refreshing while it runs is stale (asks unknown); once it is gone, Claude is gone and so are its asks.
  */
 private watcherRunning(){
  let pid=0;try{pid=Number((JSON.parse(readFileSync(join(this.directory,'alive.json'),'utf8')) as {pid?:number}).pid)||0;}catch{}
  if(!pid)return false;
  try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}
 }
 private fresh(state:ClaudePulse){
  let alive=0;try{alive=Number((JSON.parse(readFileSync(join(this.directory,'alive.json'),'utf8')) as {at?:number}).at)||0;}catch{}
  return Date.now()-Math.max(state.at,alive)<=15000;
 }
 private snapshot(){this.guard();const path=join(this.directory,'state.json');if(!existsSync(path))throw new FleetError('capability_unavailable','Enable the Ours native Claude plugin and restart this Claude session');return JSON.parse(readFileSync(path,'utf8')) as ClaudePulse;}
 private existingTranscript():string{
  if(!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(this.nativeId))throw new FleetError('capability_unavailable','Invalid native session identity');
  const paths=existsSync(this.projects)?readdirSync(this.projects,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>join(this.projects,entry.name,this.nativeId+'.jsonl')).filter(existsSync):[];
  if(paths.length!==1)throw new FleetError('capability_unavailable','A unique saved transcript for this Claude session is unavailable');
  return paths[0];
 }
 async read():Promise<NativeTranscript>{
  this.guard();
  const bridged=existsSync(join(this.directory,'state.json'));
  const state:ClaudePulse=bridged?this.snapshot():{transcriptPath:this.existingTranscript(),lastMessageId:null,status:'idle',correlations:{},finished:[],ready:false,at:0};const messages:NativeMessage[]=[];
  const quietMessages=this.feedReplyPath?readProjection<Record<string,QuietOutput>>(this.feedReplyPath+'.messages'):undefined;
  const fences=this.feedReplyPath?readProjection<AttributionFence[]>(this.feedReplyPath+'.fences')??[]:[];
  const anchors=new Set(fences.flatMap(fence=>[fence.after,fence.before].filter((id):id is string=>!!id)));
  const positions=new Map<string,{before:number;after:number}>();
  if(basename(state.transcriptPath)!==this.nativeId+'.jsonl')throw Error('Claude transcript identity mismatch');
  if((!bridged||state.lastMessageId)&&existsSync(state.transcriptPath)){
   const file=await open(state.transcriptPath,constants.O_RDONLY|constants.O_NOFOLLOW);
   try{
    const stat=await file.stat();if(!stat.isFile()||stat.uid!==process.getuid?.())throw Error('Claude transcript must be an owned regular file');
    const lines=createInterface({input:file.createReadStream(),crlfDelay:Infinity});
    // Each main-chain row's App input (clientId), by the transcript's parent chain: a person's prompt starts a new
    // chain (an App one by its correlation, a terminal one with none); tool results and replies continue their parent's.
    const roots=new Map<string,string|null>();
    for await(const line of lines){let row:any;try{row=JSON.parse(line);}catch{continue;}
     if(row.sessionId===this.nativeId&&!row.isSidechain&&typeof row.uuid==='string'){
      const body=row.message?.content;
      const prompt=row.type==='user'&&!row.isMeta&&(typeof body==='string'||(Array.isArray(body)&&body.some((b:any)=>b?.type==='text')));
      roots.set(row.uuid,prompt?state.correlations[row.uuid]??null:typeof row.parentUuid==='string'?roots.get(row.parentUuid)??null:null);
     }
     const boundary=row.uuid===state.lastMessageId;
     const anchor=row.sessionId===this.nativeId&&!row.isSidechain&&anchors.has(row.uuid)
      ? {before:messages.length,after:messages.length}:undefined;
     if(anchor)positions.set(row.uuid,anchor);
     if(boundary&&!(row.sessionId===this.nativeId&&!row.isSidechain&&!row.isMeta&&['user','assistant'].includes(row.type)))break;
     if(row.sessionId!==this.nativeId||row.isSidechain||row.isMeta||!row.uuid||!['user','assistant'].includes(row.type))continue;
     const content=row.message?.content;const text=typeof content==='string'?content:Array.isArray(content)?content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n'):'';
     if(text){
      const quiet=quietMessages?.[row.uuid];
      const replyTo=row.type==='assistant'?roots.get(row.uuid):undefined;
      messages.push({id:row.uuid,role:row.type,text,clientId:state.correlations[row.uuid],at:row.timestamp,
       ...(quiet?{feedReply:quiet.origin,promptId:quiet.promptId}:{}),...(replyTo?{replyTo}:{})});
     }
     if(anchor)anchor.after=messages.length;
     if(boundary)break;
    }
   }finally{await file.close().catch(()=>{});}
  }
  // A handoff is durable before Claude sees it. A crash can keep a transcript row without
  // its asynchronous UUID report; preserve it in history without treating it as chat activity.
  if(fences.length){
   const transitions=new Int32Array(messages.length+1);
   for(const fence of fences){
    const start=fence.after?positions.get(fence.after)?.after??0:0;
    const end=fence.before?positions.get(fence.before)?.before??messages.length:messages.length;
    if(start<end){transitions[start]++;transitions[end]--;}
   }
   let unverified=0;
   for(const [index,message] of messages.entries()){
    unverified+=transitions[index]!;
    if(unverified&&message.role==='assistant'&&!message.feedReply)message.chatActivityUnverified=true;
   }
  }
  this.guard();
  // If the plugin appeared while reading, use its correlation watermark before
  // publishing anything that could be a newly accepted PWA input echo.
  if(!bridged&&existsSync(join(this.directory,'state.json')))return this.read();
  const queued=this.commands().filter(c=>!state.finished.some(f=>f.clientId===c.clientId)&&!Object.values(state.correlations).includes(c.clientId)).map(c=>c.clientId);
  return {messages,queued,finished:state.finished,status:bridged?state.status:'unavailable',
   feedReplies:!!this.feedReplyPath&&bridged&&this.fresh(state)&&state.feedReplySupport===true&&validFeedReplyReport(state),
   // A report that stopped refreshing while the plugin's watcher still runs is stale: its asks are unknown now, not
   // gone, and stay as they were. Once the watcher is gone too, Claude has exited: its asks leave, without a verdict.
   ...(bridged&&state.observesPermissions&&validPermissionReport(state)?(()=>{const fresh=this.fresh(state),stale=!fresh&&this.watcherRunning();
    return {permissions:{asks:fresh||stale?state.permissions??[]:[],outcomes:state.permissionOutcomes??[],
     ...(stale?{stale:true as const}:{}),...(fresh&&state.answersPermissions?{answers:true as const}:{})}};})():{}),
   ...(bridged?(()=>{const update=this.integrationUpdate(state);return update?{integrationUpdate:update}:{};})():{}),
   ...(bridged&&this.fresh(state)?(()=>{const report=claudeCommandReport(state);
    if(report.runs)logOmitted(this.nativeId,report.omittedNames);
    return {...(report.settings?{settings:{...report.settings}}:{}),
     ...(report.runs?{commands:claudeRemoteCommands(report.commands),commandRuns:this.commandRuns(state),
      ...(report.omittedNames.length?{commandsOmitted:report.omittedNames.length}:{})}:{})};})():{})};
 }
 private runPath(runId:string){return join(this.directory,'run-'+createHash('sha256').update(runId).digest('hex')+'.json');}
 private runRequests():RunRequest[]{
  if(!existsSync(this.directory))return [];
  const rows:RunRequest[]=[];
  for(const name of readdirSync(this.directory))if(/^run-[a-f0-9]{64}\.json$/.test(name)){
   try{const row=JSON.parse(readFileSync(join(this.directory,name),'utf8')) as RunRequest;if(typeof row.runId==='string'&&Number.isFinite(row.at))rows.push(row);}catch{/* being replaced: read next time */}
  }
  return rows.sort((a,b)=>a.at-b.at);
 }
 /**
  * The App's runs and how each went, from this activation's requests and the plugin's reports: `waiting` until handed
  * to the plugin, `running` once handed (Claude queues it until the session is idle), then the plugin's `done` (with the
  * command's own text, if it printed any) or `failed`; `expired` when the plugin never took it.
  */
 private commandRuns(state:ClaudePulse):NativeCommandRun[]{
  const results=new Map((state.commandResults??[]).map(r=>[r.id,r]));
  return this.runRequests().map(row=>{
   const result=results.get(row.runId);
   const base={runId:row.runId,command:row.command,...(row.args?{args:row.args}:{}),at:row.at,...(row.before!==undefined?{before:row.before}:{})};
   if(result)return {...base,state:result.state,...(result.text?{text:result.text}:{}),...(result.error?{error:result.error}:{}),...(result.saved?{saved:result.saved}:{}),...(result.prior?{prior:result.prior}:{}),...(result.after?{after:result.after}:{})};
   return {...base,state:row.expiredAt?'expired' as const:row.handedAt?'running' as const:'waiting' as const};
  });
 }
 /**
  * Run one slash command in the session through Claude's own command path, as if the person typed `/command args`.
  * Only commands the session lists and the App may run remotely (claudeRemoteCommands). Idempotent per runId; the
  * outcome is the plugin's report (commandRuns), never this acceptance.
  */
 async runCommand(runId:string,command:string,args='',guard?:()=>void):Promise<NativeCommandRun>{
  if(typeof runId!=='string'||!RUN_ID.test(runId))throw new FleetError('invalid_request','commandId is required');
  if(typeof command!=='string'||!COMMAND_NAME.test(command)||typeof args!=='string'||args.length>2000)throw new FleetError('invalid_request','Invalid command');
  args=commandArguments(command,args);
  this.guard();
  return withFileLock(join(this.directory,'run.lock'),async()=>{
   this.guard();
   guard?.();
   const state=this.snapshot();
   if(!this.fresh(state))throw new FleetError('capability_unavailable','The ours-fleet-native plugin is not running in this Claude session.');
   const report=claudeCommandReport(state);
   if(!report.runs)
    throw new FleetError('capability_unavailable','This Claude session\'s Ours plugin cannot run commands yet. It can once the plugin is updated.');
   const listed=claudeRemoteCommands(report.commands).find(c=>c.name===command);
   if(!listed)throw new FleetError('capability_unavailable',`/${command} works only in the terminal.`);
   if(listed.scope&&!args)throw new FleetError('invalid_request',`Add a value to /${command} here. Its picker works only in the terminal.`);
   const requests=this.runRequests();
   const prior=requests.find(r=>r.runId===runId);
   if(prior){
    if(prior.command!==command||(prior.args??'')!==args)throw new FleetError('idempotency_conflict','Command ID was already used for a different command');
    return this.commandRuns(state).find(r=>r.runId===runId)!;
   }
   const results=new Set((state.commandResults??[]).map(r=>r.id));
   if(requests.filter(r=>!r.expiredAt&&!results.has(r.runId)).length>=5)throw new FleetError('conflict','Several commands are already waiting for this session. Try again once they ran.');
   const at=Date.now();
   // A settings command settles only on the session's fresh report differing from this baseline (never on its text).
   const before=listed.scope?(state.settings?.[command as 'model'|'effort']??null):undefined;
   atomicPrivateWrite(this.runPath(runId),{runId,command,...(args?{args}:{}),at,...(before!==undefined?{before}:{})} satisfies RunRequest);
   return {runId,command,...(args?{args}:{}),state:'waiting',at,...(before!==undefined?{before}:{})};
  });
 }
 /** Under pulse.lock: hand the oldest waiting run to the plugin once; expire runs it never took; drop old ones. */
 private takeRun(state:ClaudePulse):{id:string;command:string;args?:string}|undefined{
  const now=Date.now();let next:RunRequest|undefined;
  for(const row of this.runRequests()){
   if(now-row.at>RUN_KEEP_MS){rmSync(this.runPath(row.runId),{force:true});continue;}
   if(row.handedAt||row.expiredAt)continue;
   if(now-row.at>RUN_HANDOFF_MS){atomicPrivateWrite(this.runPath(row.runId),{...row,expiredAt:now});continue;}
   next??=row;
  }
  if(!next||!claudeCommandReport(state).runs)return undefined;
  atomicPrivateWrite(this.runPath(next.runId),{...next,handedAt:now});
  return {id:next.runId,command:next.command,...(next.args?{args:next.args}:{})};
 }
 private reloadPath(){return join(this.directory,'reload.json');}
 private reloadRequest():ReloadRequest|undefined{try{return JSON.parse(readFileSync(this.reloadPath(),'utf8')) as ReloadRequest;}catch{return undefined;}}
 /**
  * The update as the App may act on it, from the running plugin's own report and this activation's one request.
  * Success is only the replacement module reporting the expected version; HTTP acceptance or a hand-off is not.
  */
 private integrationUpdate(state:ClaudePulse,now=Date.now()):NativeIntegrationUpdate|undefined{
  if(!validReloadReport(state))return undefined;
  // A running plugin from before the reload control: its update applies when the session next starts.
  if(state.reloadSupport!==true)return this.fresh(state)?{state:'next_start'}:undefined;
  const loaded=state.pluginVersion??undefined,installed=state.installedPluginVersion??undefined,request=this.reloadRequest();
  const versions={...(loaded?{loaded}:{}),...(installed?{installed}:{})};
  if(request){
   const tagged={...versions,commandId:request.commandId};
   // The running module's version wins over a recorded failure: proof of the expected version is the update applied
   // (a timeout or refusal stays in the request as history), and a failure is reported only while an update remains.
   const proven=loaded!==undefined&&loaded===request.expected;
   if(request.confirmedAt||proven){
    const at=request.confirmedAt??now;
    return now-at<=RELOAD_UPDATED_MS?{state:'updated',...tagged}:this.updateReady(state,versions);
   }
   const failed=!!request.failedAt||(!!request.claimedAt&&now-request.claimedAt>RELOAD_CONFIRM_MS);
   if(failed)return loaded&&installed&&loaded!==installed?{state:'failed',...tagged}:this.updateReady(state,versions);
   if(request.claimedAt)return {state:'applying',...tagged};
   return {state:'waiting',...tagged};
  }
  return this.updateReady(state,versions);
 }
 private updateReady(state:ClaudePulse,versions:{loaded?:string;installed?:string}):NativeIntegrationUpdate|undefined{
  return this.fresh(state)&&versions.loaded&&versions.installed&&versions.loaded!==versions.installed?{state:'ready',...versions}:undefined;
 }
 /** The Owner's one fixed reload request. Repeating the same commandId returns its state; one request at a time. */
 async requestReload(commandId:string):Promise<NativeIntegrationUpdate>{
  if(typeof commandId!=='string'||!commandId.trim()||commandId.length>200)throw new FleetError('invalid_request','commandId is required');
  this.guard();mkdirSync(this.directory,{recursive:true,mode:0o700});
  return withFileLock(join(this.directory,'reload.lock'),async()=>{
   this.guard();
   const state=this.snapshot();
   if(!this.fresh(state))throw new FleetError('capability_unavailable','The ours-fleet-native plugin is not running in this Claude session.');
   const current=this.integrationUpdate(state);
   const request=this.reloadRequest();
   if(request?.commandId===commandId&&current&&current.state!=='ready')return current;
   if(!current||current.state==='next_start')throw new FleetError('capability_unavailable','This Claude session has no Ours update it can apply now. An installed update applies when the session next starts.');
   if(current.state==='waiting'||current.state==='applying')throw new FleetError('stale_state','An Ours update is already being applied in this session.');
   if(current.state==='updated')throw new FleetError('stale_state','The Ours update was already applied in this session.');
   if(!current.loaded||!current.installed||current.loaded===current.installed)throw new FleetError('capability_unavailable','This Claude session has no Ours update it can apply now.');
   atomicPrivateWrite(this.reloadPath(),{commandId,from:current.loaded,expected:current.installed,at:Date.now()} satisfies ReloadRequest);
   return {state:'waiting',loaded:current.loaded,installed:current.installed,commandId};
  });
 }
 /**
  * Under pulse.lock: settle the request from the running module's report, or hand it over. Handed over only while the
  * session is ready for App input and no App input is being handed over, and only to the module it was requested from.
  */
 private async reloadHandoff(state:ClaudePulse,handingInput:boolean):Promise<boolean>{
  // Never after App input was claimed in this exchange: its reply must not wait on reload state (settled next time).
  if(handingInput||!validReloadReport(state)||state.reloadSupport!==true)return false;
  const pending=this.reloadRequest();
  if(!pending||pending.confirmedAt)return false;
  // Within the bridge's budget: a busy reload.lock ends the wait before the deadline, with nothing written (retried on
  // the next exchange), and the deadline is checked again before any write.
  const deadline=this.lockDeadline;
  const expired=()=>deadline!==undefined&&Date.now()>=deadline;
  if(expired())return false;
  const busy=new Error('reload.lock busy until the bridge deadline');
  const bounded=deadline===undefined?{}:{sleep:(ms:number)=>Date.now()+ms>=deadline?Promise.reject(busy):new Promise<void>(done=>{setTimeout(done,ms);})};
  // Every transition of reload.json happens under reload.lock (the Owner's request in the web process, settlement and
  // hand-over here, taken inside pulse.lock: one lock order), re-read under that lock, so no transition writes over
  // another: a retry accepted meanwhile is never overwritten with an older request's settlement.
  return withFileLock(join(this.directory,'reload.lock'),async()=>{
   if(expired())return false;
   this.guard();
   const request=this.reloadRequest();
   if(!request||request.confirmedAt)return false;
   const write=(change:Partial<ReloadRequest>)=>{this.guard();atomicPrivateWrite(this.reloadPath(),{...request,...change});};
   // Proof of the expected version settles the request even after a recorded failure (kept as history).
   if(state.pluginVersion===request.expected){write({confirmedAt:Date.now()});return false;}
   if(request.failedAt)return false;
   if(request.claimedAt){
    if(state.reloadFailure)write({failedAt:Date.now(),failure:state.reloadFailure});
    else if(Date.now()-request.claimedAt>RELOAD_CONFIRM_MS)write({failedAt:Date.now(),failure:'not confirmed in time'});
    return false;
   }
   if(!state.ready||handingInput||state.pluginVersion!==request.from)return false;
   write({claimedAt:Date.now()});
   return true;
  },bounded).catch(error=>{if(error===busy)return false;throw error;});
 }
 private commands(){if(!existsSync(this.directory))return [];return readdirSync(this.directory).filter(n=>/^input-[a-f0-9]+\.json$/.test(n)).map(n=>JSON.parse(readFileSync(join(this.directory,n),'utf8')) as Queued).sort((a,b)=>a.sequence-b.sequence);}
 async submit(text:string,clientId:string,feedReply?:FeedReplyInput){const state=this.snapshot();
  if(feedReply&&(!this.feedReplyPath||state.feedReplySupport!==true||!validFeedReplyReport(state)))
   throw new FleetError('capability_unavailable','Feed replies require the updated native Claude bridge.');
  // The plugin's long-lived watcher keeps alive.json fresh; state.json changes only on session events.
  let alive=0;try{alive=Number((JSON.parse(readFileSync(join(this.directory,'alive.json'),'utf8')) as {at?:number}).at)||0;}catch{}
  if(Date.now()-Math.max(state.at,alive)>15000)throw new FleetError('capability_unavailable','The ours-fleet-native plugin is not running in this Claude session. Restart or resume the session in the terminal to send it input from the App.');this.guard();await withFileLock(join(this.directory,'input.lock'),()=>{this.guard();const sequence=Math.max(0,...this.commands().map(row=>row.sequence))+1;atomicPrivateWrite(join(this.directory,'input-'+createHash('sha256').update(clientId).digest('hex')+'.json'),{text,clientId,sequence,...(feedReply?{feedReply}:{})});});}
 /**
  * Record the App's one decision for an exact request the plugin is holding open. The first decision is the only one
  * (the person may have answered in the terminal's Ours pane already): a second, or a request no longer held for the
  * App, is refused with nothing written; a plugin that stopped refreshing is refused as retryable. The plugin's waiter
  * applies it, also after it reconnects.
  */
 async decide(toolUseId:string,decision:'allow'|'deny',choice:NativeChoice={}){
  if(!TOOL_USE_ID.test(toolUseId)||(decision!=='allow'&&decision!=='deny'))throw new FleetError('invalid_request','Invalid permission decision');
  if(choice.suggestion!==undefined&&(decision!=='allow'||!Number.isInteger(choice.suggestion)||choice.suggestion<0||choice.suggestion>=MAX_SUGGESTIONS))throw new FleetError('invalid_request','Invalid permission decision');
  if(choice.message!==undefined&&(decision!=='deny'||typeof choice.message!=='string'||!choice.message.trim()||choice.message.length>MAX_FEEDBACK))
   throw new FleetError('invalid_request','Write what Claude should do differently (up to 1000 characters).');
  if(choice.stop!==undefined&&(decision!=='deny'||choice.stop!==true))throw new FleetError('invalid_request','Invalid permission decision');
  if(choice.offered!==undefined||choice.scope!==undefined)throw new FleetError('invalid_request','Invalid permission decision');
  const state=this.snapshot();
  // The plugin stopped refreshing: the request may well still be held, so this is a retry, not the request's end.
  if(!this.fresh(state)&&this.watcherRunning())
   throw new FleetError('capability_unavailable','Couldn\'t reach Claude for this approval. It is still waiting in the session; try again in a moment, or answer it in the Claude terminal.');
  const ask=state.permissions?.find(a=>a.toolUseId===toolUseId&&a.answerable);
  if(!this.fresh(state)||state.answersPermissions!==true||!validPermissionReport(state)||!ask)
   throw new FleetError('stale_state','This request is no longer waiting for an App decision; answer it in the Claude terminal if it is still open there.');
  // Only a choice this exact request offers: one of its own received suggestions, feedback only where Claude takes it.
  if(choice.suggestion!==undefined&&!ask.suggestions?.[choice.suggestion])throw new FleetError('stale_state','That choice is no longer offered for this request.');
  if(choice.stop&&!ask.stop)throw new FleetError('stale_state','That choice is no longer offered for this request.');
  if(choice.message!==undefined&&!ask.feedback)throw new FleetError('stale_state','That choice is no longer offered for this request.');
  if(!claimClaudeDecision(this.directory,{toolUseId,decision,by:'app',...(choice.suggestion!==undefined?{suggestion:choice.suggestion}:{}),...(choice.message!==undefined?{message:choice.message.trim()}:{}),...(choice.stop?{stop:true as const}:{})}))
   throw new FleetError('stale_state','This request was already answered.');
 }
 async pulse(state:ClaudePulse):Promise<{command?:Queued;feedReplyReportAccepted?:true;reload?:true;interrupt?:{turnId:string};finish?:{requestId:string};run?:{id:string;command:string;args?:string}}>{
  this.guard();mkdirSync(this.directory,{recursive:true,mode:0o700});
  const deadline=this.lockDeadline;
  const bounded=deadline===undefined?{}:{sleep:(ms:number)=>Date.now()+ms>deadline
   ?Promise.reject(new ClaudeBridgeDeadlineError('The Claude bridge state lock stayed busy (another or an interrupted exchange holds pulse.lock); nothing was exchanged, retried on the next session event'))
   :new Promise<void>(done=>{setTimeout(done,ms);})};
  return withFileLock(join(this.directory,'pulse.lock'),async()=>{
   this.checkDeadline(deadline);
   this.guard();
   const commands=state.ready||state.feedReplyMessages?.length?this.commands():[];
   const report=!!this.feedReplyPath&&state.feedReplySupport===true&&validFeedReplyReport(state);
   if(!report)return this.exchange(state,commands,false,false);
   const projection=this.feedReplyPath!;
   const stable=existsSync(projection)||existsSync(projection+'.fences')
    ||commands.some(command=>!command.claimed&&!!command.feedReply);
   if(!stable)return this.exchange(state,commands,true,false);
   // A previous activation's last report and the next activation's report can overlap.
   // Serialize the shared journal across both, then recheck the live activation inside it.
   mkdirSync(dirname(projection),{recursive:true,mode:0o700});
   return withFileLock(projection+'.lock',()=>{
    this.checkDeadline(deadline);
    this.guard();
    return this.exchange(state,commands,true,true);
   },bounded);
  },bounded);
 }

 private checkDeadline(deadline:number|undefined){
  if(deadline!==undefined&&Date.now()>=deadline)
   throw new ClaudeBridgeDeadlineError('The Claude bridge ran out of time before exchanging state; nothing was exchanged, retried on the next session event');
 }

 private async exchange(state:ClaudePulse,commands:Queued[],report:boolean,stable:boolean){
  const reply=await this.exchangeState(state,commands,report,stable);
  this.dropSettledDecisions(state);
  const interrupt=this.takeInterrupt(state);
  const finish=this.takeFinish(state);
  const run=this.takeRun(state);
  const withInterrupt={...reply,...(interrupt?{interrupt}:{}),...(finish?{finish}:{}),...(run?{run}:{})};
  return await this.reloadHandoff(state,!!(reply as {command?:unknown}).command)?{...withInterrupt,reload:true as const}:withInterrupt;
 }

 private finishPath(){return join(this.directory,'finish.json');}
 private finishRequest():FinishRequest|undefined{try{return JSON.parse(readFileSync(this.finishPath(),'utf8')) as FinishRequest;}catch{return undefined;}}
 /**
  * The App's Finish for a session running in its terminal or the Claude app: the plugin ends it the way the person
  * would (built-in /exit, after ending a running turn). Recorded for this activation only; success is the session
  * actually ending, which the caller observes.
  */
 async finish(requestId:string):Promise<void>{
  if(typeof requestId!=='string'||!/^[A-Za-z0-9_-]{8,200}$/.test(requestId))throw new FleetError('invalid_request','actionId is required');
  const state=this.snapshot();
  if(!this.fresh(state))throw new FleetError('capability_unavailable','The ours-fleet-native plugin is not running in this Claude session.');
  if(state.finishSupport!==true||!validFinishReport(state))
   throw new FleetError('capability_unavailable','This Claude session\'s Ours plugin cannot finish it yet. Finish it in its terminal or the Claude app, or update Ours.');
  this.guard();
  const prior=this.finishRequest();
  if(prior?.requestId===requestId)return;
  atomicPrivateWrite(this.finishPath(),{requestId,at:Date.now()} satisfies FinishRequest);
 }
 /**
  * The plugin's reported failure for this Finish, `ended` once the session's own SessionEnd hook recorded its end after
  * this request (same activation where known); undefined while it may still succeed.
  */
 finishOutcome(requestId:string):{failure?:string;expired?:true;ended?:true}|undefined{
  const request=this.finishRequest();
  if(!request||request.requestId!==requestId)return {expired:true};
  const end=claudeSessionEnd(this.nativeId);
  if(end&&end.at>=request.at&&(!this.activation||!end.activation||end.activation===this.activation))return {ended:true};
  if(request.failure)return {failure:request.failure};
  if(!request.handedAt&&Date.now()-request.at>FINISH_EXPIRY_MS)return {expired:true};
  return undefined;
 }
 /** Under pulse.lock: hand a pending Finish over once; record the plugin's reported failure; expire an unhanded one. */
 private takeFinish(state:ClaudePulse):{requestId:string}|undefined{
  const request=this.finishRequest();
  if(!request||typeof request.requestId!=='string'||!Number.isFinite(request.at))return undefined;
  if(request.handedAt){
   if(state.finishFailure&&validFinishReport(state)&&!request.failure)atomicPrivateWrite(this.finishPath(),{...request,failure:state.finishFailure});
   return undefined;
  }
  if(Date.now()-request.at>FINISH_EXPIRY_MS||state.finishSupport!==true||!validFinishReport(state)){rmSync(this.finishPath(),{force:true});return undefined;}
  atomicPrivateWrite(this.finishPath(),{...request,handedAt:Date.now()});
  return {requestId:request.requestId};
 }
 private interruptPath(){return join(this.directory,'interrupt.json');}
 /**
  * The App's one fixed action: end the session's running main-loop turn. Recorded for exactly the turn the plugin last
  * reported as running; refused (requested:false) when nothing runs. The bridge directory belongs to one activation and
  * participation generation, so a new generation never sees an older request.
  */
 async interrupt(requestId:string):Promise<{requested:boolean}>{
  if(typeof requestId!=='string'||!/^[A-Za-z0-9_-]{8,200}$/.test(requestId))throw new FleetError('invalid_request','commandId is required');
  const state=this.snapshot();
  if(!this.fresh(state))throw new FleetError('capability_unavailable','The ours-fleet-native plugin is not running in this Claude session.');
  if(state.interruptSupport!==true||!validInterruptReport(state))
   throw new FleetError('capability_unavailable','This Claude session\'s Ours plugin cannot stop a turn yet. It can once the plugin is updated.');
  if(state.status==='idle'||!state.turnId)return {requested:false};
  this.guard();
  atomicPrivateWrite(this.interruptPath(),{requestId,turnId:state.turnId,at:Date.now()} satisfies InterruptRequest);
  return {requested:true};
 }
 /** Under pulse.lock: hand a pending interrupt over once, only for the turn it names; expired or stale ones are dropped. */
 private takeInterrupt(state:ClaudePulse):{turnId:string}|undefined{
  let request:InterruptRequest|undefined;
  try{request=JSON.parse(readFileSync(this.interruptPath(),'utf8')) as InterruptRequest;}catch{return undefined;}
  rmSync(this.interruptPath(),{force:true});
  if(!request||typeof request.turnId!=='string'||!Number.isFinite(request.at))return undefined;
  if(Date.now()-request.at>INTERRUPT_EXPIRY_MS)return undefined;
  if(state.interruptSupport!==true||!validInterruptReport(state)||state.status==='idle'||state.turnId!==request.turnId)return undefined;
  return {turnId:request.turnId};
 }

 /** A decision file outlives its request only until the plugin's report no longer names that request. */
 private dropSettledDecisions(state:ClaudePulse){
  if(!state.observesPermissions||!validPermissionReport(state)||!existsSync(this.directory))return;
  const live=new Set((state.permissions??[]).map(a=>claudeDecisionPath(this.directory,a.toolUseId)));
  for(const name of readdirSync(this.directory))
   if(/^decision-[a-f0-9]+\.json$/.test(name)&&!live.has(join(this.directory,name)))rmSync(join(this.directory,name),{force:true});
 }

 private async exchangeState(state:ClaudePulse,commands:Queued[],report:boolean,stable:boolean){
  const path=join(this.directory,'state.json');
  const previous=existsSync(path)?JSON.parse(readFileSync(path,'utf8')) as ClaudePulse:undefined;
  state={...state,correlations:{...previous?.correlations,...state.correlations},finished:[...new Map([...(previous?.finished??[]),...state.finished].map(row=>[row.clientId,row])).values()],
   ...(state.commandSupport===true&&validCommandResults(state.commandResults)?{commandResults:[...new Map([...(previous?.commandResults??[]),...(state.commandResults??[])].map(row=>[row.id,row])).values()].slice(-50)}:{}),
   ...(state.observesPermissions?{permissionOutcomes:[...new Map([...(previous?.permissionOutcomes??[]),...(state.permissionOutcomes??[])].map(row=>[row.toolUseId,row])).values()].slice(-500)}:{})};
  const activityVerified=stable&&!this.writeAttributionFence(state);
  if(stable)this.updateFeedReplyProjection(state,commands,activityVerified);
  // Publish the transcript watermark only after publishing attribution for its rows.
  atomicPrivateWrite(path,{...state,...(state.feedReplyMore?{lastMessageId:previous?.lastMessageId??null}:{}),at:Date.now()});
  const acknowledged=report?{feedReplyReportAccepted:true as const}:{};
  if(!state.ready||state.feedReplyMore)return acknowledged;
  const command=commands.find(c=>!c.claimed);
  if(!command||(command.feedReply&&!stable))return acknowledged;
  const inputPath=join(this.directory,'input-'+createHash('sha256').update(command.clientId).digest('hex')+'.json');
  // Claim before handing off: a lost local process reply must not duplicate a turn.
  const claim=()=>{
   this.guard();
   if(command.feedReply){
    this.updateFeedReplyProjection(state,commands,activityVerified,command.feedReply.chatActivityAt);
    this.writeAttributionFence(state,true);
   }
   atomicPrivateWrite(inputPath,{...command,claimed:true});
  };
  const reply={...acknowledged,command};
  if(!this.handoff){claim();return reply;}
  // Claimed only inside the live binding check, so a rebound session keeps the input queued and unclaimed.
  let claimed=false;try{claimed=await this.handoff(claim);}catch{claimed=false;}
  return claimed?reply:acknowledged;
 }

 private writeAttributionFence(state:ClaudePulse,claim=false){
  const file=this.feedReplyPath!+'.fences';
  const fences=readProjection<AttributionFence[]>(file)??[];
  const pending=fences.at(-1);
  if(!claim&&(!pending||pending.before))return false;
  if(pending&&!pending.before){
   const next=state.ordinaryPromptIds?.find(id=>!pending.previousOrdinaryPromptIds?.includes(id));
   if(!next)return true;
   fences[fences.length-1]={after:pending.after,before:next};
  }
  if(claim)fences.push({after:state.lastMessageId,previousOrdinaryPromptIds:state.ordinaryPromptIds});
  atomicPrivateWrite(file,fences);
  if(claim)fsyncDirectory(dirname(file));
  return claim;
 }

 private updateFeedReplyProjection(state:ClaudePulse,commands:Queued[],activityVerified:boolean,baseline?:string){
  const file=this.feedReplyPath!;
  const previous=readProjection<{chatActivityAt:string}>(file);
  if(!previous&&baseline===undefined)return;
  const before=previous?.chatActivityAt??baseline??'';
  const chatActivityAt=activityVerified&&state.chatActivityAt&&state.chatActivityAt>before?state.chatActivityAt:before;
  if(state.feedReplyMessages?.length){
   const messagesFile=file+'.messages';
   const messages=readProjection<Record<string,QuietOutput>>(messagesFile)??{};
   const quietCommands=new Map(commands.flatMap(command=>command.claimed&&command.feedReply?[[command.clientId,command.feedReply] as const]:[]));
   let changed=false;
   for(const row of state.feedReplyMessages){
    const claimed=quietCommands.get(row.clientId);
    if(!claimed||Object.hasOwn(messages,row.id))continue;
    messages[row.id]={origin:claimed.origin,promptId:claimed.promptId};
    changed=true;
   }
   if(changed)atomicPrivateWrite(messagesFile,messages);
  }
  if(!previous||chatActivityAt!==previous.chatActivityAt){
   mkdirSync(dirname(file),{recursive:true,mode:0o700});
   atomicPrivateWrite(file,{chatActivityAt});
  }
 }
}
