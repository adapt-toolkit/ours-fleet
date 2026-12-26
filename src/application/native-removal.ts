import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {withFileLock} from '../atomic-file.js';
import {atomicPrivateWrite} from '../agent-ours/state.js';
import {stateRoot} from '../paths.js';
import {FleetError} from './errors.js';

export interface NativeRemovalTarget {
  harness:'claude'|'codex';
  nativeId:string;
  cid:string;
  generation?:string;
}
type Record = NativeRemovalTarget & {
  roleId:string;
  actionId:string;
  name:string;
  phase:'requested'|'finished'|'hidden';
};
const directory=()=>join(stateRoot(),'session-removals');
const path=(key:string)=>join(directory(),createHash('sha256').update(key).digest('hex')+'.json');

export function previousRemoval(roleId:string,actionId:string):Record|undefined{
  let row:Record;
  try {
    row=JSON.parse(readFileSync(path(actionId),'utf8'));
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;
    throw new FleetError('backend_failure','Cannot read the session removal receipt.');
  }
  if(!row || row.actionId!==actionId || !['requested','finished','hidden'].includes(row.phase) ||
    !['claude','codex'].includes(row.harness) || typeof row.nativeId!=='string' || typeof row.cid!=='string' ||
    typeof row.name!=='string' || (row.generation!==undefined && typeof row.generation!=='string'))
    throw new FleetError('backend_failure','Invalid session removal receipt.');
  if(row.roleId!==roleId)throw new FleetError('idempotency_conflict','This request refers to another session.');
  return row;
}

/** A confirmed Finish may remove the only live row before a detach or hide
 * succeeds. Retain the exact coordinates privately for recovery by action ID.
 * Requested reuses the Stop journal. Hidden is terminal even after Restore. */
export async function continueRemoval<T>(input:Omit<Record,'phase'>,guard:(()=>void)|undefined,
  finish:(record:Record)=>Promise<void>,hide:(record:Record)=>Promise<T>,completed:(record:Record)=>T){
  guard?.();
  mkdirSync(directory(),{recursive:true,mode:0o700});
  const file=path(input.actionId);
  return withFileLock(file+'.lock',async()=>{
    guard?.();
    const previous=previousRemoval(input.roleId,input.actionId);
    if (previous && (previous.harness !== input.harness || previous.nativeId !== input.nativeId ||
        previous.cid !== input.cid || previous.generation !== input.generation)) {
      throw new FleetError('idempotency_conflict', 'This request refers to another session.');
    }
    const record:Record=previous??{...input,phase:'requested'};
    if(record.phase==='hidden')return completed(record);
    if(!previous)atomicPrivateWrite(file,record);
    if(record.phase==='requested'){
      await finish(record);
      record.phase='finished';
      atomicPrivateWrite(file,record);
    }
    guard?.();
    const result=await hide(record);
    record.phase='hidden';
    atomicPrivateWrite(file,record);
    return result;
  });
}
