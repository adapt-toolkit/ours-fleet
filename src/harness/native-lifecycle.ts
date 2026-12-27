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

import { nativeSessions } from './native-sessions.js';

export function savedSessionService(catalogue:ClaudeSessionCatalogue,claude:ClaudeSessionResume,codex:CodexSessionResume,native?:NativeConversations){
  const sources={catalogue,claude,codex};
  return new NativeSessionService(Object.fromEntries(
    Object.entries(nativeSessions).map(([key,adapter]) => [key,adapter.saved(sources)])
  ),()=>native?.list()??[]);
}
