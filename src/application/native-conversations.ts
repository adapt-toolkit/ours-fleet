import { canonicalAddress } from '../ours-address.js';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {NativeParticipation,nativeHostProfile,nativeParticipationRoot,type NativeHarness} from '../native-participation.js';
import {FleetError} from './errors.js';
import {NativeConversation} from './native-conversation.js';
import {NativeClaudeConversation} from './native-claude-conversation.js';
import {NativeCodexConversation} from './native-codex-conversation.js';
import type {NativeHostedPermissions} from './claude-session-resume.js';
import type {NativePermissionAsk} from './native-conversation.js';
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
  private sessions=new Map<string,{key:string;generation?:string;session:NativeConversation}>();
  private registry?:NativeParticipation;
  async initialize(){if(!this.registry)this.registry=new NativeParticipation(await nativeHostProfile());}
  async participation(){await this.initialize();return this.registry!;}
  list(){return (this.registry?.list()??[]).map(row=>{
    const locator=this.registry?.participant(row.name);
    return {...row,inputAvailable:row.harness==='codex'||!!(locator&&this.registry?.claudeInputAvailable(locator.nativeId)),
      activity:row.harness==='claude'&&locator?this.registry!.claudeActivity(locator.nativeId):'unknown' as const,
      permissions:row.harness==='claude'&&this.hostedRoles.has(row.name)};
  });}
  async session(id:string){
    const row=this.list().find(row=>row.name===id),grant=this.registry?.authorization();
    if(!row||!grant)return undefined;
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
          native:new NativeCodexConversation(grant.codexSocket,locator.nativeId,row.cid,id,guard)});
      }else if(row.harness==='claude'){
        session=new NativeConversation({id,cid:row.cid,harness:row.harness,activationGeneration:locator.generation,correspondence:(request)=>this.registry!.correspondence(id,request),
          directory:join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex')),
          connected:()=>{try{guard();return true;}catch{return false;}},identityFence,
          permissionStatuses:true,permissionsHosted:()=>this.hostedRoles.has(id),
          native:new NativeClaudeConversation(join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex'),'bridge'),locator.nativeId,guard)});
      }else return undefined;
      this.sessions.set(id,{key,generation:locator.generation,session});
    }
    return session;
  }
  hosted(roleId:string,on:boolean){if(on)this.hostedRoles.add(roleId);else this.hostedRoles.delete(roleId);}
  /** A hosted runtime's tool approval, put to the App through the role's own conversation; denied when there is none. */
  async ask(roleId:string,ask:NativePermissionAsk):Promise<'allow'|'deny'>{
    if(!this.hostedRoles.has(roleId))return 'deny';
    const conversation=await this.session(roleId);
    return conversation?conversation.requestPermission(ask):'deny';
  }
  observe(id:string,listener:(state:ConversationRoleState)=>void):ConversationRoleObservation{
    const initial=this.list().find(row=>row.name===id);
    const lifetime=()=>this.registry?.participant(id)?.generation;
    let state:ConversationRoleState={roleId:id,roleRevision:0,roleLifetime:lifetime()??initial?.cid??id,availability:initial?'available':'missing',health:'healthy',fallbackHarness:initial?.harness==='codex'?'codex':'claude-code'};
    const listeners=new Set<(state:ConversationRoleState)=>void>();
    const timer=setInterval(()=>{
      const row=this.list().find(row=>row.name===id);
      const availability=row?'available':'missing',roleLifetime=lifetime()??row?.cid??state.roleLifetime;
      if(availability===state.availability&&roleLifetime===state.roleLifetime)return;
      state={...state,availability,roleLifetime,roleRevision:state.roleRevision+1};listener({...state});for(const fn of listeners)fn({...state});
    },1000);timer.unref();
    return {snapshot:()=>({...state}),subscribe(fn){listeners.add(fn);return {snapshot:{...state},unsubscribe:()=>{listeners.delete(fn);}};},dispose(){clearInterval(timer);listeners.clear();}};
  }
  /** The participant's CID only when its session is live-bound to it now; undefined when disconnected or rebound. */
  async verifiedCid(id:string){
    await this.initialize();const locator=this.registry?.participant(id);if(!locator||!this.registry)return undefined;
    try{return (await this.registry.verifiedSession(locator.harness,locator.nativeId)).cid;}catch{return undefined;}
  }
  /** The App's agent tools for a native participant, or undefined when the role is not one. */
  async oursTools(id:string){await this.initialize();return this.list().some(row=>row.name===id)?this.registry:undefined;}
  retireDisconnected(active: ReadonlyMap<string,string|undefined>) {
    for (const [id, {session,generation}] of this.sessions) {
      if (active.has(id) && active.get(id) === generation) continue;
      session.close();
      this.sessions.delete(id);
    }
  }
  close(){for(const {session} of this.sessions.values())session.close();this.sessions.clear();}
}
