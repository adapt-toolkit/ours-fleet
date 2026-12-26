import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ResolvedRole} from '../config.js';
import {agentDir} from '../paths.js';
import {getAdapter} from '../harness/registry.js';
import {personalBriefing} from '../assistant-chat/agent-policy.js';
import {needsFreshSession} from '../assistant-chat/session-binding.js';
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
    personalConversation:!opts.temp && !role.roomMemberStartup && ['acp','codex-app-server'].includes(role.session)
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

/** No current adapter confirms replacement of an existing conversation's instructions.
 * Rewriting briefing.md alone is not delivery: the resume prompt intentionally skips it.
 */
export function continuation(role:ResolvedRole,configPath?:string,briefing?:string):'first'|'resume' {
  const dir=agentDir(role.name);
  if (needsFreshSession(dir,role))
    throw new ContinuationError(role.name,'Cannot verify the previous conversation and its harness.');
  if (!existsSync(join(dir,'.booted'))) return 'first';
  if (!getAdapter(role.harness).supportsResume)
    throw new ContinuationError(role.name,'This harness cannot resume the previous conversation.');
  const file=join(dir,'briefing.md');
  if (existsSync(file) && readFileSync(file,'utf8')!==(briefing ?? launchBriefing(role,dir,{configPath})))
    throw new ContinuationError(role.name,'Instructions changed and cannot be verified on resume.');
  return 'resume';
}
