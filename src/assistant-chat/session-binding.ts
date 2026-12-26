import {createHash} from 'node:crypto';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import type {ResolvedRole} from '../config.js';
import {replaceFileAtomically,withSynchronousFileLock} from '../atomic-file.js';

type Backend = {harness:string;session:string};
type Binding = Backend & {
  state:'starting'|'ready'|'initial';
  id:string|null;
  instructions?:string;
};
const file=(dir:string)=>join(dir,'.assistant-session-harness.json');
function read(dir:string):Binding|undefined {
  try {
    const value=JSON.parse(readFileSync(file(dir),'utf8'));
    if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('Invalid session binding');
    return value;
  }
  catch(e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return; throw e; }
}
function identity(dir:string,backend:Backend) {
  const path=join(dir,backend.session==='acp'?'.acp-session-id':'.session-id');
  return existsSync(path)?readFileSync(path,'utf8').trim():null;
}
function write(dir:string,binding:Binding) {
  replaceFileAtomically(file(dir),JSON.stringify(binding),0o600,{}, {durable:true});
}

/** Only owner-authored instructions. Generated Fleet wording and access policy
 * change independently. The launch always takes permissions from current config.
 */
function instructions(role:ResolvedRole):string {
  const values=role.briefing_file
    ? {body:readFileSync(role.briefing_file,'utf8').trim()}
    : {persona:role.persona?.trim(),bio:role.bio?.trim(),mission:role.mission?.trim()};
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
export function instructionsPending(dir:string,role:ResolvedRole):boolean {
  if (sessionOrigin(dir,role)!=='resume') return false;
  try {
    const saved=read(dir);
    return saved?.state==='ready' && !!saved.instructions && saved.instructions!==instructions(role);
  } catch { return true; }
}

/** A launch marker is written before the first attempt, when no conversation
 * exists. The native backend can already have a preallocated runner UUID.
 * A new ID after a crash is evidence of a possible conversation, never a retry token.
 */
export function sessionOrigin(dir:string,backend:Backend):'first'|'resume'|'unknown' {
  try {
    const saved=read(dir);
    if (!saved) return existsSync(join(dir,'.booted')) || existsSync(join(dir,'.acp-session-id'))
      ? 'unknown' : 'first';
    if (saved.harness!==backend.harness || saved.session!==backend.session) return 'unknown';
    const id=identity(dir,backend);
    if (saved.state==='initial' && saved.id===id && (backend.session!=='acp'||id===null)) return 'first';
    return saved.state==='ready' && !!id && saved.id===id ? 'resume' : 'unknown';
  }catch { return 'unknown'; }
}
export function needsFreshSession(dir:string,backend:Backend) {
  return sessionOrigin(dir,backend)==='unknown';
}
export function markFirstAttempt(dir:string,role:ResolvedRole) {
  withSynchronousFileLock(file(dir)+'.lock',()=>{
    if (sessionOrigin(dir,role)!=='first') throw Error('Session changed before initial launch.');
    write(dir,{state:'initial',harness:role.harness,session:role.session,id:identity(dir,role)});
  });
}
export function bindAssistantSession(dir:string,backend:Backend,state:'starting'|'ready') {
  withSynchronousFileLock(file(dir)+'.lock',()=>{
    const {harness,session}=backend;
    const id=state==='ready'?identity(dir,backend):null;
    const previous=read(dir);
    const same=previous?.state==='ready' && previous.harness===harness && previous.session===session && previous.id===id;
    let fingerprint=same ? previous.instructions : undefined;
    if (!fingerprint && state==='ready' && 'name' in backend) {
      try { fingerprint=instructions(backend as ResolvedRole); }
      catch { fingerprint='unavailable'; }
    }
    write(dir,{state,harness,session,id,instructions:fingerprint});
  });
}

export function clearSessionBinding(dir:string) {
  withSynchronousFileLock(file(dir)+'.lock',()=>rmSync(file(dir),{force:true}));
}
