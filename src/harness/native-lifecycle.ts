import type {ClaudeSessionCatalogue} from './claude-session-catalogue.js';
import {createHash} from 'node:crypto';
import type {NativeConversations} from '../application/native-conversations.js';
import type {ClaudeSessionResume} from './claude-session-resume.js';
import type {CodexSessionResume} from './codex-session-resume.js';
import type {NativeStopTarget} from '../application/lifecycle-policy.js';
import {FleetError} from '../application/errors.js';
import {finishCodexThread} from '../native-codex-wake.js';

type Finish=NativeStopTarget['finish'];
type Boundary={
  id:string;role:string;native:NativeConversations;
  claude:Pick<ClaudeSessionResume,'finish'>;codex:Pick<CodexSessionResume,'finish'>;
};

/** A terminal Claude plugin requests its own exit. A hosted runtime ends its hold. */
const claude=({id,role,native,claude}:Boundary):Finish=>async (actionId,verify)=>{
  verify();
  if(await claude.finish(id))return {state:'succeeded'};
  const session=await native.session(role);
  if(!session)throw new FleetError('role_not_found','Native participant is disconnected.');
  verify();
  // The plugin accepts a narrower identifier alphabet than the journal.
  const key=/^[A-Za-z0-9_-]{8,200}$/.test(actionId)?actionId:createHash('sha256').update(actionId).digest('hex');
  return session.finishNative(key);
};

/** A hosted Codex thread drops the hold before checking unload. External
 * threads may be unloaded only through the authorized App Server socket. */
const codex=({id,native,codex}:Boundary):Finish=>async (_actionId,verify)=>{
  verify();
  const hosted=await codex.finish(id);
  if(hosted!=='not_hosted')return hosted;
  const registry=await native.participation();
  verify();
  const socket=registry.authorization()?.codexSocket;
  if(!socket)throw new FleetError('capability_unavailable','Finish this session in your terminal.');
  return finishCodexThread(socket,id).catch(()=>({state:'uncertain' as const}));
};

const adapters={claude,codex};
export function nativeStopResolver(native:NativeConversations,claude:Boundary['claude'],codex:Boundary['codex']){
  return async(role:string):Promise<NativeStopTarget|undefined>=>{
    await native.initialize();
    const row=native.list().find(candidate=>candidate.name===role);
    if(!row)return;
    if('path' in row)throw new FleetError('capability_unavailable','Close this session in Codex Desktop.');
    const {nativeId:id,cid,generation,harness}=row;
    const registry=await native.participation();
    const grant=registry.authorization()?.grant;
    if(!grant||!id||!cid)throw new FleetError('capability_unavailable','Cannot verify native session ownership.');
    const finish=adapters[harness]({id,role,native,claude,codex});
    return {
      matches:expected=>expected.harness===harness && expected.nativeId===id && expected.cid===cid && expected.generation===generation,
      verify(){
        const current=native.list().find(candidate=>candidate.name===role);
        if(registry.authorization()?.grant!==grant || !current || 'path' in current || current.harness!==harness || current.nativeId!==id ||
          current.cid!==cid || current.generation!==generation)
          throw new FleetError('stale_state','The native session changed. Refresh before continuing.');
      },
      finish,
    };
  };
}

import {NativeSessionService} from '../application/native-session-service.js';

function limitOf(value:unknown,fallback:number,max:number){
  if(value===undefined)return fallback;
  if(typeof value!=='string'||!/^[1-9]\d{0,2}$/.test(value)||Number(value)>max)
    throw new FleetError('invalid_request',`limit must be an integer from 1 to ${max}`);
  return Number(value);
}

/** Compatibility with each installed native catalogue, including the Claude
 * active default and optional legacy send-on-resume. */
export function savedSessionService(catalogue:ClaudeSessionCatalogue,claude:ClaudeSessionResume,codex:CodexSessionResume){
  return new NativeSessionService({
    claude:{
      async list({state='active',cursor,limit}){
        if(state==='inactive')return catalogue.inactive(limitOf(limit,50,100),cursor);
        if(state!=='active')throw new FleetError('invalid_request','state must be active or inactive');
        if(cursor!==undefined||limit!==undefined)
          throw new FleetError('invalid_request','Pagination applies to inactive Claude sessions');
        return catalogue.active();
      },
      detail:id=>catalogue.session(id),
      transcript:(id,limit)=>catalogue.transcript(id,limitOf(limit,200,200)),
      resume:({id,requestId,text,guard})=>claude.start(id,requestId,text,guard),
      receipt:(id,requestId)=>claude.receipt(id,requestId),
    },
    codex:{
      async list({state='inactive',limit}){
        if(state!=='inactive')throw new FleetError('invalid_request','Running Codex sessions are listed with the roles; state must be inactive');
        return codex.inactive(limitOf(limit,50,100));
      },
      resume:({id,requestId,guard,confirmUnknownOwner})=>confirmUnknownOwner
        ? codex.start(id,requestId,guard,true)
        : codex.start(id,requestId,guard),
      receipt:(id,requestId)=>codex.receipt(id,requestId),
    },
  });
}
