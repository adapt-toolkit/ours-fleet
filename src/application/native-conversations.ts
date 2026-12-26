import {stat} from 'node:fs/promises';
import {discoverDesktop} from '../codex-desktop.js';
import {isNativeHidden} from '../session-hidden.js';
import { canonicalAddress, OURS_ADDRESS, principalCidOf } from '../ours-address.js';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {NativeParticipation,nativeHostProfile,nativeParticipationRoot,type NativeHarness} from '../native-participation.js';
import {FleetError} from './errors.js';
import {NativeConversation} from './native-conversation.js';
import {NativeClaudeConversation,claudeFeedReplyPath} from './native-claude-conversation.js';
import {readCodexApprovals} from '../native-codex-approvals.js';
import {NativeCodexConversation} from './native-codex-conversation.js';
import type {NativeHostedPermissions} from '../harness/claude-session-resume.js';
import type {NativePermissionAsk} from './native-conversation.js';
import {listAllStatuses,recordPermissionResolution,SESSION_ENDED_REASON} from '../statuses/status-store.js';
import type {ConversationRoleObservation,ConversationRoleState} from './conversation-role-observer.js';

/** Owner answers are admitted only while the session's live Ours binding is the expected participant CID (held). */
export function nativeIdentityFence(registry:Pick<NativeParticipation,'withVerifiedSession'>,harness:NativeHarness,nativeId:string,generation?:string){
  return <T>(expected:string,work:()=>Promise<T>)=>registry.withVerifiedSession(harness,nativeId,self=>{
    if(self.cid!==canonicalAddress(expected)||(generation&&self.generation!==generation))throw new FleetError('conflict','identity_mismatch: this native session is bound to a different activation; nothing was admitted');
    return work();
  }).catch((error:unknown)=>{if(error instanceof FleetError&&error.code==='forbidden')throw new FleetError('conflict',`identity_mismatch: ${error.message}`);throw error;});
}

/** The web process owns projections, while native participation remains the authority for membership. */
export class NativeConversations implements NativeHostedPermissions {
  private hostedRoles=new Set<string>();
  /** Participants whose runtime Fleet itself hosts now (a resumed Claude SDK runtime, a Codex thread Fleet holds). */
  private hostedRuntimes=new Set<string>();
  private sessions=new Map<string,{key:string;generation?:string;session:NativeConversation}>();
  private registry?:NativeParticipation;
  async initialize(){if(!this.registry)this.registry=new NativeParticipation(await nativeHostProfile());}
  async participation(){await this.initialize();return this.registry!;}
  private desktop:Awaited<ReturnType<typeof discoverDesktop>>=[];
  async refreshDesktop(){
    this.desktop=this.registry?await discoverDesktop(this.registry).catch(()=>[]):[];
  }
  list(){
    const grant=this.desktop.length ? this.registry?.authorization() : undefined;
    const active=this.registry?.list()??[];
    const desktop=this.desktop.filter(r=>grant?.codexDesktop && r.grant===grant.grant &&
      !active.some(a=>a.nativeId===r.nativeId) && this.registry?.desktopAllowed(r.nativeId) && !isNativeHidden('codex',r.nativeId));
    return [...desktop,...active.map(row=>{
    const locator=this.registry?.participant(row.name);
    return {...row,inputAvailable:row.harness==='codex'||!!(locator&&this.registry?.claudeInputAvailable(locator.nativeId)),
      activity:row.harness==='claude'&&locator?this.registry!.claudeActivity(locator.nativeId):row.activity??'unknown' as const,
      // Answerable in the App: a hosted runtime's asks, an ordinary Claude session whose plugin holds asks for the App,
      // or a Codex thread whose approval requests Fleet's worker holds. Other asks are shown, answered in the terminal.
      permissions:row.harness==='claude'?this.hostedRoles.has(row.name)||!!(locator&&this.registry?.claudePermissionsAnswered(locator.nativeId))
        :!!(locator&&this.codexApprovals(locator.nativeId)?.answers),
      permissionsObserved:row.harness==='claude'?(this.hostedRoles.has(row.name)||!!(locator&&this.registry?.claudePermissionsObserved(locator.nativeId)))
        :!!(locator&&this.codexApprovals(locator.nativeId)?.answers),
      // Turn interrupt through the session's own channel: Codex's App Server, or a Claude plugin that supports it.
      interruptAvailable:row.harness==='codex'||!!(locator&&this.registry?.claudeInterruptAvailable(locator.nativeId)),
      nativeRuntime:this.hostedRuntimes.has(row.name)?'hosted' as const:'external' as const,
      // Finish: a runtime Fleet hosts is stopped; a Claude terminal/app session ends itself through its plugin; a
      // Codex thread is unloaded through its App Server (archive, then unarchive).
      finishAvailable:this.hostedRuntimes.has(row.name)||row.harness==='codex'||!!(locator&&this.registry?.claudeFinishAvailable(locator.nativeId)),
      ...(row.harness==='codex'?{nativeClient:'terminal' as const}:(()=>{const client=locator&&this.registry?.claudeClient(locator.nativeId);return client?{nativeClient:client}:{};})())};
  })];}
  /** The Codex thread's approval requests held by Fleet's worker, read from the conversation's directory. */
  private codexApprovals(nativeId:string){
    const directory=this.registry?.conversationDirectory('codex',nativeId);
    return directory?readCodexApprovals(join(directory,'codex-approvals')):undefined;
  }
  async session(id:string){
    const row=this.list().find(row=>row.name===id),grant=this.registry?.authorization();
    if(!row||!grant)return undefined;
    if('path' in row && grant.codexSocket){
      const key=grant.grant+':'+id;
      const cached=this.sessions.get(id);
      if(cached?.key===key)return cached.session;
      cached?.session.close();
      const connected=()=>this.list().some(item=>item.name===id && 'path' in item && item.grant===row.grant);
      const guard=()=>{if(!connected())throw new FleetError('role_not_found','Desktop session closed');};
      const source=new NativeCodexConversation(grant.codexSocket,row.nativeId,'',id,guard);
      let cachedRead:{version:string;data:Awaited<ReturnType<typeof source.read>>}|undefined;
      const session=new NativeConversation({id,cid:id,harness:'codex',readOnly:true,connected,
        directory:join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex')),
        native:{read:async()=>{
          guard();
          const info=await stat(row.path);
          const version=[info.ino,info.size,info.mtimeMs].join(':');
          if(cachedRead?.version!==version)cachedRead={version,data:await source.read(row.path)};
          guard();
          return {...cachedRead.data,status:this.desktop.find(r=>r.name===id)?.activity==='running'?'busy':'idle'};
        },
          submit:async()=>{throw new FleetError('capability_unavailable','Send messages in Codex Desktop');}}});
      this.sessions.set(id,{key,session});
      return session;
    }
    const locator=this.registry?.participant(id);
    if(!locator)return undefined;
    const key=locator.generation?`${row.cid}:${grant.grant}:${locator.generation}`:`${row.cid}:${grant.grant}`;
    const previous=this.sessions.get(id);
    if(previous&&previous.key!==key){previous.session.close();this.sessions.delete(id);}
    let session=this.sessions.get(id)?.session;
    if(!session){
      const guard=()=>{const current=this.registry?.participant(id);if(!current||current.cid!==row.cid||current.generation!==locator.generation||this.registry?.authorization()?.grant!==grant.grant)throw new FleetError('role_not_found','Native participant is disconnected');};
      const identityFence=nativeIdentityFence(this.registry!,locator.harness,locator.nativeId,locator.generation);
      if(row.harness==='codex'&&grant.codexSocket){
        session=new NativeConversation({id,cid:row.cid,harness:row.harness,activationGeneration:locator.generation,correspondence:(request)=>this.registry!.correspondence(id,request),
          directory:join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex')),
          connected:()=>{try{guard();return true;}catch{return false;}},identityFence,
          native:new NativeCodexConversation(grant.codexSocket,locator.nativeId,row.cid,id,guard,
           join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex'),'codex-approvals'))});
      }else if(row.harness==='claude'){
        session=new NativeConversation({id,cid:row.cid,harness:row.harness,activationGeneration:locator.generation,correspondence:(request)=>this.registry!.correspondence(id,request),
          directory:join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex')),
          connected:()=>{try{guard();return true;}catch{return false;}},identityFence,
          permissionStatuses:true,permissionsHosted:()=>this.hostedRoles.has(id),
          native:new NativeClaudeConversation(join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex'),'bridge'),locator.nativeId,guard,undefined,undefined,undefined,claudeFeedReplyPath(locator.nativeId),locator.activation)});
      }else return undefined;
      this.sessions.set(id,{key,generation:locator.generation,session});
    }
    return session;
  }
  /**
   * Terminal asks reach the feed without an open App view: a session whose plugin reports a waiting ask, or that still
   * shows one, is synchronized (which journals new asks and retires those that left).
   */
  async refreshPermissions(){
    await this.initialize();
    for(const row of this.list()){
      if(this.hostedRoles.has(row.name))continue;
      // A session still showing terminal asks is synchronized even after its plugin stopped reporting (its Claude
      // exited or was killed): the stale report names no live ask, so its cards end. A new ask needs a live report.
      const showing=!!this.sessions.get(row.name)?.session.hasObservedAsks();
      const locator=this.registry?.participant(row.name);
      const waiting=row.harness==='claude'?row.permissionsObserved&&row.activity==='waiting'
        :!!(locator&&this.codexApprovals(locator.nativeId)?.asks.length);
      if(!showing&&!waiting)continue;
      try{await (await this.session(row.name))?.sync();}catch{/* the next pass retries; reads report the error */}
    }
  }
  /**
   * Native permission cards that can no longer be answered or observed end as the session having ended (no verdict):
   * those of a generation that is no longer live, and hosted asks no runtime in this process is waiting on. Run when
   * native membership changes (and at startup), reading the status store only.
   */
  retireEndedPermissions(){
    const live=new Set((this.registry?.list()??[]).map(row=>`native-conversation:${row.cid}${row.generation?':'+row.generation:''}`));
    for(const status of listAllStatuses()){
      const generation=status.permission?.session_generation;
      if(status.kind!=='permission'||status.state==='closed'||!generation?.startsWith('native-conversation:'))continue;
      const hostedAsk=(status.permission!.options?.length??0)>0;
      const waiting=this.sessions.get(status.author.role)?.session.hasPendingAsk(status.permission!.permission_id);
      if(live.has(generation)&&(!hostedAsk||waiting))continue;
      recordPermissionResolution(status.author.identity_cid,{sessionGeneration:generation,permissionId:status.permission!.permission_id,
        decision:'cancelled',decisionSource:'automatic',reason:SESSION_ENDED_REASON,at:new Date().toISOString()});
    }
  }
  hosted(roleId:string,on:boolean){if(on)this.hostedRoles.add(roleId);else this.hostedRoles.delete(roleId);}
  runtime(roleId:string,on:boolean){if(on)this.hostedRuntimes.add(roleId);else this.hostedRuntimes.delete(roleId);}
  /** A hosted runtime's tool approval, put to the App through the role's own conversation; denied when there is none. */
  async ask(roleId:string,ask:NativePermissionAsk):Promise<'allow'|'deny'>{
    if(!this.hostedRoles.has(roleId))return 'deny';
    const conversation=await this.session(roleId);
    return conversation?conversation.requestPermission(ask):'deny';
  }
  observe(id:string,listener:(state:ConversationRoleState)=>void):ConversationRoleObservation{
    const initial=this.list().find(row=>row.name===id);
    const lifetime=()=>this.registry?.participant(id)?.generation;
    let state:ConversationRoleState={roleId:id,roleRevision:0,roleLifetime:lifetime()??(initial?.cid||id),availability:initial?'available':'missing',health:'healthy',fallbackHarness:initial?.harness==='codex'?'codex':'claude-code'};
    const listeners=new Set<(state:ConversationRoleState)=>void>();
    const timer=setInterval(()=>{
      const row=this.list().find(row=>row.name===id);
      const availability=row?'available':'missing',roleLifetime=lifetime()??(row?.cid||state.roleLifetime);
      if(availability===state.availability&&roleLifetime===state.roleLifetime)return;
      state={...state,availability,roleLifetime,roleRevision:state.roleRevision+1};listener({...state});for(const fn of listeners)fn({...state});
    },1000);timer.unref();
    return {snapshot:()=>({...state}),subscribe(fn){listeners.add(fn);return {snapshot:{...state},unsubscribe:()=>{listeners.delete(fn);}};},dispose(){clearInterval(timer);listeners.clear();}};
  }
  /** The participant's CID only when its session is live-bound to it now; undefined when disconnected or rebound. */
  /** The session's own Ours identity, verified against its live binding: its identity name and bare CID. */
  /**
   * The session's own Ours identity, verified against its live binding. The registry keeps the full address
   * (`name@principalCid`); it is returned as is, with its Principal CID separately. Undefined unless the address is a
   * well-formed Ours address whose identity name is the verified one.
   */
  async verifiedIdentity(id:string):Promise<{name:string;address:string;principalCid:string}|undefined>{
    await this.initialize();const locator=this.registry?.participant(id);if(!locator||!this.registry)return undefined;
    try{
      const self=await this.registry.verifiedSession(locator.harness,locator.nativeId);
      if(!OURS_ADDRESS.test(self.cid)||self.cid.slice(0,self.cid.lastIndexOf('@'))!==self.name)return undefined;
      return {name:self.name,address:self.cid,principalCid:principalCidOf(self.cid)};
    }catch{return undefined;}
  }
  async verifiedCid(id:string){
    await this.initialize();const locator=this.registry?.participant(id);if(!locator||!this.registry)return undefined;
    try{return (await this.registry.verifiedSession(locator.harness,locator.nativeId)).cid;}catch{return undefined;}
  }
  /** The App's agent tools for a native participant, or undefined when the role is not one. */
  async oursTools(id:string){await this.initialize();return this.list().some(row=>row.name===id&&row.cid)?this.registry:undefined;}
  retireDisconnected(active: ReadonlyMap<string,string|undefined>) {
    for (const [id, {session,generation}] of this.sessions) {
      if (active.has(id) && active.get(id) === generation) continue;
      session.close(true);
      this.sessions.delete(id);
    }
  }
  close(){for(const {session} of this.sessions.values())session.close();this.sessions.clear();}
}
