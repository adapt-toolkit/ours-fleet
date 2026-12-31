import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {withFileLock} from '../atomic-file.js';
import {isNativeHidden} from '../session-hidden.js';
import {FleetError} from './errors.js';

type Key={directory:string;id:string;requestId:string};
type Stored={id:string;requestId:string;settled:boolean;state:string};
type Admission<T extends Stored,R>=Key & {
  harness:Parameters<typeof isNativeHidden>[0];
  lock:string;
  guard?:()=>void;
  closing:()=>boolean;
  replay:(prior:T)=>R;
};

export function nativeReceiptPath({directory,id,requestId}:Key){
  const digest=createHash('sha256').update(requestId).digest('hex');
  return join(directory,'receipts',`${id}-${digest}.json`);
}

/** A missing receipt is the only evidence that permits a new request.
 * Truncation, mismatched identity and unreadable files must not relaunch. */
export function readNativeReceipt<T extends Stored>(key:Key):T|undefined{
  try {
    const row=JSON.parse(readFileSync(nativeReceiptPath(key),'utf8'));
    if(row?.id===key.id && row.requestId===key.requestId && typeof row.settled==='boolean' &&
       ['starting','ready','submitted','failed','delivery_unknown'].includes(row.state))return row as T;
  } catch(error) {
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;
  }
  throw new FleetError('backend_failure','Cannot verify the native resume receipt. Check the session before continuing.');
}

/** Keep the deployed lock locations and receipt formats. The adapter supplies
 * its extra replay checks and launch, and calls verify after slow discovery. */
export async function admitNativeResume<T extends Stored,R>(input:Admission<T,R>,launch:(verify:()=>void)=>Promise<R>):Promise<R>{
  const accessible=()=>{
    input.guard?.();
    if(isNativeHidden(input.harness,input.id))
      throw new FleetError('resource_not_found','This session was removed from Ours. Restore it first.');
  };
  const verify=()=>{
    accessible();
    if(input.closing())throw new FleetError('capability_unavailable','Fleet is shutting down');
  };
  accessible();
  mkdirSync(join(input.directory,'receipts'),{recursive:true,mode:0o700});
  return withFileLock(input.lock,async()=>{
    accessible();
    const prior=readNativeReceipt<T>(input);
    if(prior)return input.replay(prior);
    verify();
    return launch(verify);
  });
}
