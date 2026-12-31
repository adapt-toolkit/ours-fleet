import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {canonicalAddress,loadConfig} from '../config.js';
import {FleetError} from '../application/errors.js';
import {agentDir} from '../paths.js';
import {OwnerAuthorizationState} from './state.js';

/** Recheck the initiating Owner after the detached worker has acquired the
 * role lock. The digest identifies a sender without putting a CID in argv. */
export function ownerRestartGuard(role:string,path:string|undefined,owner:string) {
  return ()=>{
    const config=loadConfig(path).roles.find(r=>r.name===role)?.owner_channel;
    if(config){
      const owners=config.agent?config.owners:new OwnerAuthorizationState(
        join(agentDir(role),'.owner-channel-owners.json'),config.owners).effective();
      for(const cid of owners)
        if(createHash('sha256').update(canonicalAddress(cid)).digest('hex')===owner)return;
    }
    throw new FleetError('forbidden','Owner authorization changed.');
  };
}
