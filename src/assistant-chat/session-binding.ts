import {createHash} from 'node:crypto';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import type {ResolvedRole} from '../config.js';
import {replaceFileAtomically,withSynchronousFileLock} from '../atomic-file.js';

type Backend = {harness:string;session:string};
type Binding = Backend & {
  state:'starting'|'ready'|'initial'|'created';
  previousId?:string|null;
  prompted?:boolean;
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
function identityPath(dir:string,backend:Backend) {
  return join(dir,backend.session==='acp'?'.acp-session-id':'.session-id');
}
function identity(dir:string,backend:Backend) {
  const path=identityPath(dir,backend);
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
    return !!saved?.instructions && saved.instructions!==instructions(role);
  } catch { return true; }
}

/** A launch marker is written before the first attempt, when no conversation
 * exists. The native backend can already have a preallocated runner UUID.
 * A new ID after a crash is evidence of a possible conversation, never a retry token.
 */
export function sessionOrigin(dir:string,backend:Backend):'first'|'resume'|'unknown' {
  try {
    const request=readRequest(dir);
    if(request) return matches(request,backend) && request.id===identity(dir,backend) ? 'first':'unknown';
    const saved=read(dir);
    if (!saved) return existsSync(join(dir,'.booted')) || existsSync(join(dir,'.acp-session-id'))
      ? 'unknown' : 'first';
    if (saved.harness!==backend.harness || saved.session!==backend.session) return 'unknown';
    const id=identity(dir,backend);
    if (saved.state==='initial' && saved.id===id && (backend.session!=='acp'||id===null)) return 'first';
    if(saved.state==='created' && validId(saved.id) && saved.prompted===false &&
      (saved.id===id || saved.previousId===id)) return 'resume';
    return saved.state==='ready' && !!id && saved.id===id ? 'resume' : 'unknown';
  }catch { return 'unknown'; }
}
export function needsFreshSession(dir:string,backend:Backend) {
  return sessionOrigin(dir,backend)==='unknown';
}
export function markFirstAttempt(dir:string,role:ResolvedRole) {
  withSynchronousFileLock(file(dir)+'.lock',()=>{
    if (sessionOrigin(dir,role)!=='first') throw Error('Session changed before initial launch.');
    if(readRequest(dir)) return;
    write(dir,{state:'initial',harness:role.harness,session:role.session,id:identity(dir,role)});
  });
}
export function bindAssistantSession(dir:string,backend:Backend,state:'starting'|'ready') {
  withSynchronousFileLock(file(dir)+'.lock',()=>{
    const {harness,session}=backend;
    const id=state==='ready'?identity(dir,backend):null;
    const previous=read(dir);
    const same=(previous?.state==='ready'||previous?.state==='created') && previous.harness===harness && previous.session===session && previous.id===id;
    let fingerprint=same ? previous.instructions : undefined;
    if (!fingerprint && state==='ready' && 'name' in backend) {
      try { fingerprint=instructions(backend as ResolvedRole); }
      catch { fingerprint='unavailable'; }
    }
    if(state==='ready')rmSync(requestFile(dir),{force:true});
    write(dir,{state,harness,session,id,instructions:fingerprint,prompted:same ? previous.prompted:undefined});
  });
}


const requestFile=(dir:string)=>join(dir,'.fresh-request.json');
function matches(value:Backend,role:Backend) {
  return value.harness===role.harness && value.session===role.session;
}
function validId(id:unknown):id is string {
  return typeof id==='string' && !!id && id.trim()===id && !/[\r\n\0]/.test(id);
}
function readRequest(dir:string): (Backend & {id:string|null})|undefined {
  try {
    const value=JSON.parse(readFileSync(requestFile(dir),'utf8'));
    if(!value || typeof value!=='object') throw Error('Invalid replacement request');
    return value;
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
}

/** Explicit replacement is scoped to the requested harness and prior ID. The previous binding
 * remains usable if creation or permission confirmation fails. */
export function requestFreshSession(dir:string,role:Backend) {
  withSynchronousFileLock(file(dir)+'.lock',()=>{
    const {harness,session}=role;
    replaceFileAtomically(requestFile(dir),JSON.stringify({harness,session,id:identity(dir,role)}),0o600,{}, {durable:true});
  });
}

/** Only a launching runner may repair a confirmed transport ID after a crash.
 * Read-only inventory never mutates either file. */
export function launchEvidence(dir:string,role:ResolvedRole):import('../session/types.js').LaunchEvidence {
  const {harness,session}=role;
  const lock=file(dir)+'.lock';
  const original=withSynchronousFileLock(lock,()=>{
    const request=readRequest(dir);
    if(request){
      if(!matches(request,role)||request.id!==identity(dir,role)) throw Error('Replacement target changed');
      // A refused replacement can return to a verified same-backend session.
      // For a switch, keep explicit consent scoped to the unchanged target
      // until the new backend has confirmed a conversation.
      let prior:Binding|undefined;
      try{prior=read(dir)}catch{/* a separate explicit replacement is authorized */}
      if(prior && matches(prior,role) && prior.state==='ready' && prior.id===request.id)
        rmSync(requestFile(dir));
    }else{
      const current=read(dir);
      if(!current || !matches(current,role) || sessionOrigin(dir,role)==='unknown')
        throw Error('Conversation changed before launch');
      if(current.state==='created' && validId(current.id) && current.id!==identity(dir,role))
        replaceFileAtomically(identityPath(dir,role),current.id+'\n',0o600,{}, {durable:true});
    }
    return identity(dir,role);
  });
  let dispatched=false;
  return {
    created(id) {
      withSynchronousFileLock(lock,()=>{
        if(!validId(id) || id===original || original!==identity(dir,role))
          throw Error('Cannot confirm a new conversation');
        rmSync(requestFile(dir),{force:true});
        write(dir,{state:'created',harness,session,id,previousId:original,prompted:false,instructions:instructions(role)});
      });
    },
    beforePrompt(id) {
      if(dispatched)return;
      withSynchronousFileLock(lock,()=>{
        const current=read(dir);
        if(!current || !matches(current,role) || current.id!==id || identity(dir,role)!==id ||
            (current.state!=='created' && current.state!=='ready')) throw Error('Conversation changed before dispatch');
        if(current.prompted===false) write(dir,{...current,state:'ready',prompted:true});
        dispatched=true;
      });
    },
    missing(id) {
      withSynchronousFileLock(lock,()=>{
        const current=read(dir);
        if(!current || !matches(current,role) || current.id!==id || identity(dir,role)!==id ||
            current.prompted!==false || (current.state!=='created' && current.state!=='ready')) return;
        // An exact negative response can retire a proven empty conversation.
        // Never create a replacement in the same attempt.
        const initial={harness,session,state:'initial' as const,id:session==='acp'?null:id};
        write(dir,initial);
        if(session==='acp') rmSync(identityPath(dir,role));
      });
    },
  };
}
