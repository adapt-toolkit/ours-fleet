import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { replaceFileAtomically } from '../atomic-file.js';
import type { ProducerConfig } from './outbox.js';

// A provisioned route is bound to the installation even as its credentials rotate.
// A raw URL/token pair alone supplies no proof of continuity across a token change.
export function recipient(c:ProducerConfig){
 const identity=c.expectedInstanceId?['instance',c.origin,c.expectedInstanceId]:[c.origin,c.token];
 return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
const marker=()=>join(stateRoot(),'assistant-notification-recipient');
// Only the manager reads notification secrets. Authors snapshot its opaque binding.
export function bindRecipient(c:ProducerConfig){
 const key=recipient(c);
 if(currentRecipient()!==key)replaceFileAtomically(marker(),key,0o600,{}, {durable:true});
}
export function currentRecipient(){
 let key:string;
 try{key=readFileSync(marker(),'utf8')}catch(e){
  if((e as NodeJS.ErrnoException).code==='ENOENT')return null;
  throw e;
 }
 if(!/^[a-f0-9]{64}$/.test(key))throw Error('invalid_recipient');
 return key;
}
