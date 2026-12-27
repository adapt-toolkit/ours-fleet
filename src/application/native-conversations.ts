import {nativeSessions,DesktopSessions} from '../harness/native-sessions.js';
import {nativeTraits} from '../harness/native-traits.js';
import type {Participant,Locator} from '../harness/native-session-adapter.js';
import { canonicalAddress, OURS_ADDRESS, principalCidOf } from '../ours-address.js';
import {participantDirectory,transcriptDirectory} from '../session/native-directory.js';
import {NativeParticipation,nativeHostProfile,nativeParticipationRoot,type NativeHarness} from '../native-participation.js';
import {FleetError} from './errors.js';
import {NativeConversation} from './native-conversation.js';
import type {NativePermissionAsk} from './native-conversation.js';
import {listAllStatuses,recordPermissionResolution,SESSION_ENDED_REASON} from '../statuses/status-store.js';
import type {ConversationRoleObservation,ConversationRoleState} from './conversation-role-observer.js';

function matches(row:Participant,locator:Locator){
  return row.harness===locator.harness&&row.nativeId===locator.nativeId&&
    row.cid===locator.cid&&row.generation===locator.generation;
}
/** Owner answers are admitted only while the session's live Ours binding is the expected participant CID (held). */
export function nativeIdentityFence(registry:Pick<NativeParticipation,'withVerifiedSession'>,harness:NativeHarness,nativeId:string,generation?:string){
  return <T>(expected:string,work:()=>Promise<T>)=>registry.withVerifiedSession(harness,nativeId,self=>{
    if(self.cid!==canonicalAddress(expected)||(generation&&self.generation!==generation))throw new FleetError('conflict','identity_mismatch: this native session is bound to a different activation; nothing was admitted');
    return work();
  }).catch((error:unknown)=>{if(error instanceof FleetError&&error.code==='forbidden')throw new FleetError('conflict',`identity_mismatch: ${error.message}`);throw error;});
}

/** The web process owns projections, while native participation remains the authority for membership. */
export class NativeConversations {
  private hostedRoles=new Set<string>();
  /** Participants whose runtime Fleet itself hosts now (a resumed Claude SDK runtime, a Codex thread Fleet holds). */
  private hostedRuntimes=new Map<string, (()=>Promise<void>) | undefined>();
  private sessions=new Map<string,{key:string;generation?:string;session:NativeConversation}>();
  private registry?:NativeParticipation;
  async initialize(){if(!this.registry)this.registry=new NativeParticipation(await nativeHostProfile());}
  async participation(){await this.initialize();return this.registry!;}
  private desktop=new DesktopSessions();
  async refreshDesktop(){await this.desktop.refresh(this.registry);}
  private participants(registry:NativeParticipation,active:Participant[]){
    return active.map(row=>{
      const locator=registry.participant(row.name);
      const bound=!!locator&&matches(row,locator);
      const {waiting,capabilities}=nativeSessions[row.harness].project(registry,row,bound,this.hostedRoles.has(row.name));
      const hosted=this.hostedRuntimes.has(row.name);
      return {waiting,row:{...row,...capabilities,
        nativeRuntime:hosted?'hosted' as const:'external' as const,
        finishAvailable:hosted||capabilities.finishAvailable}};
    });
  }
  list(){
    if(!this.registry)return [];
    const active=this.registry.list();
    return [...this.desktop.list(this.registry,active),...this.participants(this.registry,active).map(item=>item.row)];
  }
  /** Keep grants, capability flags and permission waiting state together for a lease pass. */
  async refreshMembership(){
    const registry=await this.participation();
    await this.refreshDesktop();
    const active=registry.list();
    const desktop=this.desktop.list(registry,active);
    const participants=this.participants(registry,active);
    const generations=new Map(active.map(row=>[row.name,row.generation]));
    for(const row of desktop)generations.set(row.name,undefined);
    this.retireDisconnected(generations);
    await this.syncWaiting(participants);
    return [...desktop,...participants.map(item=>item.row)];
  }
  async session(id:string){
    const registry=this.registry;
    if(!registry)return undefined;
    const row=this.list().find(row=>row.name===id),grant=registry.authorization();
    if(!row||!grant)return undefined;
    if('path' in row){
      const storageKey=grant.grant+':'+id;
      const key=this.desktop.key(row,grant);
      const cached=this.cached(id,key);
      if(cached)return cached;
      const connected=()=>{
        const current=this.list().find(item=>item.name===id);
        const fresh=registry.authorization();
        return !!fresh&&!!current&&'path' in current&&this.desktop.key(current,fresh)===key;
      };
      const guard=()=>{if(!connected())throw new FleetError('role_not_found','Desktop session closed');};
      const native=this.desktop.open(row,grant,guard);
      if(!native)return undefined;
      const session=new NativeConversation({id,cid:id,harness:row.harness,readOnly:true,connected,
        directory:transcriptDirectory(nativeParticipationRoot(),storageKey),native});
      this.sessions.set(id,{key,session});
      return session;
    }
    const locator=registry.participant(id);
    if(!locator||!matches(row,locator)||locator.grant!==grant.grant)return undefined;
    const adapter=nativeSessions[row.harness];
    // Keep the durable transcript address stable. Runtime reuse also requires the same transport.
    const directory=participantDirectory(nativeParticipationRoot(),row,grant.grant);
    const binding=adapter.binding(locator,grant);
    const key=JSON.stringify([row.harness,row.nativeId,directory,binding]);
    const cached=this.cached(id,key);
    if(cached)return cached;
    const guard=()=>{
      const current=registry.participant(id),fresh=registry.authorization();
      if(!current||!fresh||fresh.grant!==grant.grant||current.grant!==grant.grant||
          !matches(row,current)||adapter.binding(current,fresh)!==binding)
        throw new FleetError('role_not_found','Native participant is disconnected');
    };
    const transport=adapter.open({locator,row,grant,directory,guard,hosted:()=>this.hostedRoles.has(id)});
    if(!transport)return undefined;
    const session=new NativeConversation({id,cid:row.cid,harness:row.harness,activationGeneration:locator.generation,
      beforeInput:()=>this.hostedRuntimes.get(id)?.() ?? adapter.beforeInput?.(registry,row),
      correspondence:(request)=>registry.correspondence(id,request),directory,
      connected:()=>{try{guard();return true;}catch{return false;}},
      identityFence:nativeIdentityFence(registry,locator.harness,locator.nativeId,locator.generation),
      ...transport});
    this.sessions.set(id,{key,generation:locator.generation,session});
    return session;
  }
  private cached(id:string,key:string){
    const previous=this.sessions.get(id);
    if(previous?.key===key)return previous.session;
    if(previous){previous.session.close();this.sessions.delete(id);}
    return undefined;
  }
  /**
   * Terminal asks reach the feed without an open App view: a session whose plugin reports a waiting ask, or that still
   * shows one, is synchronized (which journals new asks and retires those that left).
   */
  async refreshPermissions(){
    await this.initialize();
    const registry=this.registry!;
    await this.syncWaiting(this.participants(registry,registry.list()));
  }
  private async syncWaiting(participants:ReturnType<NativeConversations['participants']>){
    for(const {row,waiting} of participants){
      if(this.hostedRoles.has(row.name))continue;
      // Sync previously visible asks once more after the terminal stops reporting.
      const showing=!!this.sessions.get(row.name)?.session.hasObservedAsks();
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
  runtime(roleId:string,on:boolean,beforeInput?:()=>Promise<void>){if(on)this.hostedRuntimes.set(roleId,beforeInput);else this.hostedRuntimes.delete(roleId);}
  /** A hosted runtime's tool approval, put to the App through the role's own conversation; denied when there is none. */
  async ask(roleId:string,ask:NativePermissionAsk):Promise<'allow'|'deny'>{
    if(!this.hostedRoles.has(roleId))return 'deny';
    const conversation=await this.session(roleId);
    return conversation?conversation.requestPermission(ask):'deny';
  }
  observe(id:string,listener:(state:ConversationRoleState)=>void):ConversationRoleObservation{
    const initial=this.list().find(row=>row.name===id);
    const lifetime=()=>this.registry?.participant(id)?.generation;
    let state:ConversationRoleState={roleId:id,roleRevision:0,roleLifetime:lifetime()??(initial?.cid||id),availability:initial?'available':'missing',health:'healthy',fallbackHarness:initial?nativeTraits[initial.harness].roleHarness:'claude-code'};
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
