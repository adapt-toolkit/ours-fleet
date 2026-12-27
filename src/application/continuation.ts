import { isSessionBackend } from '../session/backends.js';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ResolvedRole} from '../config.js';
import {agentDir} from '../paths.js';
import {getAdapter} from '../harness/registry.js';
import {personalBriefing} from '../assistant-chat/agent-policy.js';
import {canStartNewConversation,sessionOrigin,instructionsPending,pendingReplacement} from '../assistant-chat/session-binding.js';
import {generateBriefing} from '../briefing.js';
import {managedCliBriefing} from '../managed-cli.js';
import {FleetError} from './errors.js';

export function launchBriefing(role:ResolvedRole, dir:string, opts:{
  temp?:boolean; configPath?:string; identityGuarantee?:'verified'|'created'|'unverified';
}) {
  const briefingBody=role.briefing_file ? readFileSync(role.briefing_file,'utf8') : undefined;
  return generateBriefing(role,getAdapter(role.harness).vocabulary,{
    stateDir:dir,worklogPath:join(dir,'WORKLOG.md'),routinesPath:join(dir,'ROUTINES.md'),briefingBody,
    identityGuarantee:opts.identityGuarantee,temporaryIdentity:opts.temp===true,
    personalConversation:!opts.temp && !role.roomMemberStartup && isSessionBackend(role.session)
      && personalBriefing(role.name,dir,opts.configPath),
    managedCli:managedCliBriefing(role,opts.configPath,opts.temp===true),
  });
}

export class ContinuationError extends FleetError {
  constructor(role:string,reason:string) {
    super('conflict',role+': '+reason+' Confirm a fresh start separately to begin a new conversation.',
      {details:{requiresFresh:true}});
  }
}

export function continuation(role:ResolvedRole, purpose:'recover'|'apply'='recover'):'first'|'resume'|'new' {
  const dir=agentDir(role.name);
  if(canStartNewConversation(dir,role))return 'new';
  const origin=sessionOrigin(dir,role);
  if (origin==='unknown')
    throw new ContinuationError(role.name,'Cannot verify the previous conversation and its harness.');
  if (origin==='first') return origin;
  if (!getAdapter(role.harness).supportsResume)
    throw new ContinuationError(role.name,'This harness cannot resume the previous conversation.');
  if (purpose==='apply' && instructionsPending(dir,role))
    throw new ContinuationError(role.name,'Instructions changed and cannot be verified on resume.');
  return 'resume';
}

/** Read-only inventory for upgrade planning. Never infer ownership from an ID alone. */
export function continuationReport(roles: readonly ResolvedRole[]) {
  return roles.map(role => {
    const {name}=role;
    try {
      const pending=pendingReplacement(agentDir(name));
      if(pending)return {name,state:'replacement_pending',pending};
      const state=continuation(role);
      return {name,state:state==='resume' && instructionsPending(agentDir(name),role)
        ? 'instructions_pending' : state};
    } catch (error) {
      if (!(error instanceof ContinuationError)) throw error;
      return {name,state:'unverified'};
    }
  });
}
