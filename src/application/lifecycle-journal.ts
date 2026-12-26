import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {replaceFileAtomically, withFileLock, withSynchronousFileLock} from '../atomic-file.js';
import {incarnationEnded, processIncarnation, type ProcessIncarnation} from '../process-incarnation.js';
import {stateRoot} from '../paths.js';
import {FleetError} from './errors.js';
import type {CommandReceipt} from './role-command-service.js';

interface Entry {
  version: 1;
  owner: {pid:number} & ProcessIncarnation;
  receipt: CommandReceipt;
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
  admit(receipt:CommandReceipt, guard?:()=>void) {
    return this.locked(()=>{
      const previous=this.readEntry(receipt.actionId);
      if (previous) return this.recover(previous);
      guard?.();
      this.persist({version:1,owner:{pid:process.pid,...processIncarnation(process.pid)},receipt});
      return receipt;
    });
  }
  update(receipt:CommandReceipt) {
    this.locked(()=>{
      const row=this.readEntry(receipt.actionId);
      if (!row || !pending(row.receipt) || row.owner.pid!==process.pid || incarnationEnded(process.pid,row.owner))
        throw new FleetError('conflict','The action is no longer owned by this worker.');
      this.persist({...row,receipt});
    });
  }
  serial<T>(roleId:string, fn:()=>Promise<T>) {
    return withFileLock(join(this.root,'roles',digest(roleId)),fn);
  }
}
