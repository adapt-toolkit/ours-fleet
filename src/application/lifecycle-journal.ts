import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {replaceFileAtomically, withFileLock, withSynchronousFileLock} from '../atomic-file.js';
import {incarnationEnded, processIncarnation, type ProcessIncarnation} from '../process-incarnation.js';
import {stateRoot} from '../paths.js';
import {FleetError} from './errors.js';
import type {CommandReceipt} from './role-command-service.js';

import type {NativeRemovalTarget} from './removal-journal.js';

interface Entry {
  removal?:NativeRemovalTarget;
  version: 1;
  owner: {pid:number} & ProcessIncarnation;
  receipt: CommandReceipt;
  sequence?:number;
  claimed?:boolean;
}
const digest = (id:string) => createHash('sha256').update(id).digest('hex');
const pending = (r:CommandReceipt) => r.state==='accepted' || r.state==='running';
function ended(owner: Entry['owner']) {
  if (incarnationEnded(owner.pid,owner)) return true;
  try { process.kill(owner.pid,0); return false; }
  catch(e) { return (e as NodeJS.ErrnoException).code==='ESRCH'; }
}

/** Disk is authoritative for retries from any transport/process.
 * The short journal lock never encloses an await or any backend operation.
 * A separate per-role lock fences effects, including from detached workers.
 */
export class LifecycleJournal {
  private readonly root = join(stateRoot(),'lifecycle-actions');
  private path(id:string) { return join(this.root,digest(id)+'.json'); }

  private fencePath(id:string){return join(this.root,'effect-'+digest(id)+'.head')}
  private fence(id:string):{admitted:number; claimed:number; action?:CommandReceipt['action']} {
    try {
      const row=JSON.parse(readFileSync(this.fencePath(id),'utf8'));
      if(Number.isSafeInteger(row?.admitted) && Number.isSafeInteger(row.claimed) &&
         row.admitted>=row.claimed && row.claimed>=0)return row;
    } catch (e) {
      if((e as NodeJS.ErrnoException).code==='ENOENT')return {admitted:0,claimed:0};
    }
    throw new FleetError('backend_failure','Invalid lifecycle sequence. Check the current session.');
  }
  private setFence(id:string,value:ReturnType<LifecycleJournal['fence']>) {
    replaceFileAtomically(this.fencePath(id),JSON.stringify(value)+'\n',0o600,{}, {durable:true});
  }
  private readEntry(id:string): Entry | undefined {
    let source:string;
    try { source=readFileSync(this.path(id),'utf8'); }
    catch(e) {
      if ((e as NodeJS.ErrnoException).code==='ENOENT') return;
      throw new FleetError('backend_failure','Cannot read the action journal.');
    }
    try {
      const row:Entry=JSON.parse(source);
      if (row.version===1 && row.receipt.actionId===id && typeof row.receipt.roleId==='string'
          && Number.isSafeInteger(row.owner.pid) && row.owner.pid>0
          && ['accepted','running','succeeded','failed','uncertain'].includes(row.receipt.state)) return row;
    } catch { /* Corruption must never be treated as an invitation to start again. */ }
    throw new FleetError('backend_failure','Invalid action receipt. Check the session before continuing.');
  }
  private persist(row:Entry) {
    replaceFileAtomically(this.path(row.receipt.actionId),JSON.stringify(row)+'\n',0o600,{}, {durable:true});
  }
  private locked<T>(fn:()=>T) {
    mkdirSync(this.root,{recursive:true,mode:0o700});
    return withSynchronousFileLock(join(this.root,'.journal'),fn);
  }
  private recover(row:Entry) {
    if (pending(row.receipt) && ended(row.owner)) {
      // The worker may have died on either side of the effect. Do not retry.
      row.receipt.state='uncertain';
      row.receipt.completedAt=new Date().toISOString();
      this.persist(row);
    }
    return row.receipt;
  }
  get(id:string) {
    const row=this.readEntry(id);
    if (!row || !pending(row.receipt) || !ended(row.owner)) return row?.receipt;
    return this.locked(()=>this.recover(this.readEntry(id)!));
  }
  matchesRemoval(id:string,target:NativeRemovalTarget){
    const original=this.readEntry(id)?.removal;
    return original?.harness===target.harness && original.nativeId===target.nativeId &&
      original.cid===target.cid && original.generation===target.generation;
  }
  admit(receipt:CommandReceipt, guard?:()=>void,removal?:NativeRemovalTarget) {
    return this.locked(()=>{
      const previous=this.readEntry(receipt.actionId);
      if (previous) return this.recover(previous);
      guard?.();
      const fence=this.fence(receipt.roleId);
      const sequence=++fence.admitted;
      this.setFence(receipt.roleId,fence);
      this.persist({version:1,owner:{pid:process.pid,...processIncarnation(process.pid)},receipt,sequence,removal});
      return receipt;
    });
  }
  // Admission alone never supersedes a running operation. Claim only after
  // its authority is rechecked and under the role effect lock.
  claim(receipt:CommandReceipt) {
    return this.locked(()=>{
      const row=this.readEntry(receipt.actionId);
      if(!row?.sequence || row.claimed || row.owner.pid!==process.pid || !pending(row.receipt))
        throw new FleetError('conflict','The action is no longer available.');
      const fence=this.fence(receipt.roleId);
      if(row.sequence<=fence.claimed) {
        this.supersede(receipt,fence.action);
        return false;
      }
      this.setFence(receipt.roleId,{...fence,claimed:row.sequence,action:receipt.action});
      this.persist({...row,claimed:true});
      return true;
    });
  }
  private supersede(receipt:CommandReceipt,action:CommandReceipt['action']|undefined) {
    receipt.state='uncertain';
    receipt.supersededBy=action;
    receipt.applied=[];
    delete receipt.conversation;
    delete receipt.startupFailure;
    delete receipt.error;
    delete receipt.awaitingPermission;
    delete receipt.stoppedWithoutStart;
    delete receipt.replacementPending;
  }
  superseded(receipt:CommandReceipt) {
    const row=this.readEntry(receipt.actionId);
    return row?.claimed && row.sequence!==this.fence(receipt.roleId).claimed;
  }
  update(receipt:CommandReceipt) {
    this.locked(()=>{
      const row=this.readEntry(receipt.actionId);
      if (!row || !pending(row.receipt) || row.owner.pid!==process.pid || incarnationEnded(process.pid,row.owner))
        throw new FleetError('conflict','The action is no longer owned by this worker.');
      if(row.claimed && !pending(receipt)){
        const fence=this.fence(receipt.roleId);
        if(fence.claimed!==row.sequence)this.supersede(receipt,fence.action);
      }
      this.persist({...row,receipt});
    });
  }
  serial<T>(roleId:string, fn:()=>Promise<T>) {
    return withFileLock(join(this.root,'roles',digest(roleId)),fn);
  }
}
