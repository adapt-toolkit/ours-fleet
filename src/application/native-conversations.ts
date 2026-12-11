import { canonicalAddress } from '../ours-address.js';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {NativeParticipation,nativeHostProfile,nativeParticipationRoot,type NativeHarness} from '../native-participation.js';
import {FleetError} from './errors.js';
import {NativeConversation} from './native-conversation.js';
import {NativeClaudeConversation} from './native-claude-conversation.js';
import {NativeCodexConversation} from './native-codex-conversation.js';
import type {ConversationRoleObservation,ConversationRoleState} from './conversation-role-observer.js';

/** Owner answers are admitted only while the session's live Ours binding is the expected participant CID (held). */
export function nativeIdentityFence(registry:Pick<NativeParticipation,'withVerifiedSession'>,harness:NativeHarness,nativeId:string){
  return <T>(expected:string,work:()=>Promise<T>)=>registry.withVerifiedSession(harness,nativeId,self=>{
    if(self.cid!==canonicalAddress(expected))throw new FleetError('conflict','identity_mismatch: this native session is bound to a different identity; nothing was admitted');
    return work();
  }).catch((error:unknown)=>{if(error instanceof FleetError&&error.code==='forbidden')throw new FleetError('conflict',`identity_mismatch: ${error.message}`);throw error;});
}

/** The web process owns projections, while native participation remains the authority for membership. */
export class NativeConversations {
  private sessions=new Map<string,NativeConversation>();
  private registry?:NativeParticipation;
  async initialize(){if(!this.registry)this.registry=new NativeParticipation(await nativeHostProfile());}
  list(){return this.registry?.list()??[];}
  async session(id:string){
    const row=this.list().find(row=>row.name===id),grant=this.registry?.authorization();
    if(!row||!grant)return undefined;
    const key=`${row.cid}:${grant.grant}`;
    let session=this.sessions.get(key);
    if(!session){
      const guard=()=>{if(!this.list().some(item=>item.name===id&&item.cid===row.cid)||this.registry?.authorization()?.grant!==grant.grant)throw new FleetError('role_not_found','Native participant is disconnected');};
      const locator=this.registry?.participant(id);
      const identityFence=locator?nativeIdentityFence(this.registry!,locator.harness,locator.nativeId):undefined;
      if(row.harness==='codex'&&locator&&grant.codexSocket){
        session=new NativeConversation({id,cid:row.cid,harness:row.harness,correspondence:(request)=>this.registry!.correspondence(id,request),
          directory:join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex')),
          connected:()=>{try{guard();return true;}catch{return false;}},identityFence,
          native:new NativeCodexConversation(grant.codexSocket,locator.nativeId,row.cid,id,guard)});
      }else if(locator){
        session=new NativeConversation({id,cid:row.cid,harness:row.harness,correspondence:(request)=>this.registry!.correspondence(id,request),
          directory:join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex')),
          connected:()=>{try{guard();return true;}catch{return false;}},identityFence,
          native:new NativeClaudeConversation(join(nativeParticipationRoot(),'native-conversations',createHash('sha256').update(key).digest('hex'),'bridge'),locator.nativeId,guard)});
      }else return undefined;
      this.sessions.set(key,session);
    }
    return session;
  }
  observe(id:string,listener:(state:ConversationRoleState)=>void):ConversationRoleObservation{
    const initial=this.list().find(row=>row.name===id);
    let state:ConversationRoleState={roleId:id,roleRevision:0,roleLifetime:initial?.cid??id,availability:initial?'available':'missing',health:'healthy',fallbackHarness:initial?.harness==='codex'?'codex':'claude-code'};
    const listeners=new Set<(state:ConversationRoleState)=>void>();
    const timer=setInterval(()=>{
      const row=this.list().find(row=>row.name===id);
      const availability=row?'available':'missing',lifetime=row?.cid??state.roleLifetime;
      if(availability===state.availability&&lifetime===state.roleLifetime)return;
      state={...state,availability,roleLifetime:lifetime,roleRevision:state.roleRevision+1};listener({...state});for(const fn of listeners)fn({...state});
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
  close(){for(const session of this.sessions.values())session.close();this.sessions.clear();}
}
