import { conversationFile, sharesRunnerId } from '../session/retained-conversation.js';
import {startsNewConversation} from '../harness/registry.js';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import type {ResolvedRole} from '../config.js';
import {replaceFileAtomically,withSynchronousFileLock} from '../atomic-file.js';

type Backend = {harness:string;session:string};
type Binding = Backend & {
  state:'starting'|'ready'|'initial'|'created';
  previousId?:string|null;
  replacement?:string;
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
  return join(dir,conversationFile(backend.session));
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
    if (saved.state==='initial' && saved.id===id && (sharesRunnerId(backend.session)||id===null)) return 'first';
    if(saved.state==='created' && validId(saved.id) && saved.prompted===false &&
      (saved.id===id || saved.previousId===id)) return 'resume';
    return saved.state==='ready' && !!id && saved.id===id ? 'resume' : 'unknown';
  }catch { return 'unknown'; }
}
/** Older installations have no binding for ordinary roles. A known different
 * backend, malformed evidence or a pending replacement must not be overwritten. */
export function canStartNewConversation(dir:string,role:Backend) {
  if(!startsNewConversation(role.harness))return false;
  try {
    if(readRequest(dir))return false;
    const saved=read(dir);
    return !saved || matches(saved,role);
  } catch { return false; }
}
export function replacementConfirmed(dir:string,role:Backend,token:string,id:string) {
  const saved=read(dir);
  return !!saved && saved.replacement===token && matches(saved,role) && saved.id===id &&
    identity(dir,role)===id && !readRequest(dir);
}
export function savedConversationId(dir:string,backend:Backend) {
  const saved=read(dir);
  return sessionOrigin(dir,backend)==='resume' && saved?.id ? saved.id : identity(dir,backend);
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
export function bindAssistantSession(dir:string,backend:Backend,state:'starting'|'ready',expected?:string) {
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
    const pending=readRequest(dir);
    if(pending && (state!=='ready' || !validId(id) || id===pending.id || !matches(pending,backend) || pending.token!==expected))
      throw Error('New conversation not confirmed. Replacement is still pending.');
    if(expected && !pending && previous?.replacement!==expected)
      throw Error('Replacement changed before startup completed.');
    write(dir,{state,harness,session,id,instructions:fingerprint,prompted:same ? previous.prompted:undefined,
      replacement:pending?.token ?? (same ? previous.replacement:undefined)});
    if(pending)rmSync(requestFile(dir),{force:true});
  });
}


const requestFile=(dir:string)=>join(dir,'.fresh-request.json');
function matches(value:Backend,role:Backend) {
  return value.harness===role.harness && value.session===role.session;
}
function validId(id:unknown):id is string {
  return typeof id==='string' && !!id && id.trim()===id && !/[\r\n\0]/.test(id);
}
function readRequest(dir:string): (Backend & {id:string|null;token:string})|undefined {
  try {
    const value=JSON.parse(readFileSync(requestFile(dir),'utf8'));
    if(validId(value?.cancelled) && Object.keys(value).length===1) return;
    if(!value || typeof value!=='object' || !validId(value.token) ||
      !validId(value.harness) || !validId(value.session) || (value.id!==null && !validId(value.id)))
      throw Error('Invalid replacement request');
    // A crash between publishing the confirmed binding and removing the
    // request must never create a second replacement.
    let previous:Binding|undefined;
    try{previous=read(dir)}catch{/* explicit request may supersede an unreadable old binding */}
    if(previous?.replacement===value.token) return;
    return value;
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;}
}

/** Explicit replacement is scoped to the requested harness and prior ID. The previous binding
 * remains usable if creation or permission confirmation fails. */
export function requestFreshSession(dir:string,role:Backend) {
  return withSynchronousFileLock(file(dir)+'.lock',()=>{
    const {harness,session}=role;
    const token=randomUUID();
    replaceFileAtomically(requestFile(dir),JSON.stringify({harness,session,id:identity(dir,role),token}),0o600,{}, {durable:true});
    return token;
  });
}
export function pendingReplacement(dir:string) {
  return readRequest(dir)?.token;
}
export function cancelFreshSession(dir:string,expected:string) {
  withSynchronousFileLock(file(dir)+'.lock',()=>{
    const pending=readRequest(dir);
    if(!pending || pending.token!==expected || pending.id!==identity(dir,pending))
      throw Error('Replacement has changed. Check the current conversation.');
    // A durable tombstone prevents the original request reappearing after a crash.
    replaceFileAtomically(requestFile(dir),JSON.stringify({cancelled:expected}),0o600,{}, {durable:true});
    rmSync(requestFile(dir),{force:true});
  });
}

/** Only a launching runner may repair a confirmed transport ID after a crash.
 * Read-only inventory never mutates either file. */
export function launchEvidence(dir:string,role:ResolvedRole,expectedOrigin?:'first'|'resume'|'new'):import('../session/types.js').LaunchEvidence {
  const {harness,session}=role;
  const lock=file(dir)+'.lock';
  const {original,replacement}=withSynchronousFileLock(lock,()=>{
    if(expectedOrigin==='new'){
      if(!canStartNewConversation(dir,role))throw Error('Conversation changed before launch');
      return {original:identity(dir,role),replacement:undefined};
    }
    if(expectedOrigin && sessionOrigin(dir,role)!==expectedOrigin)
      throw Error('Conversation changed before launch');
    const request=readRequest(dir);
    if(request){
      if(!matches(request,role)||request.id!==identity(dir,role)) throw Error('Replacement target changed');
    }else{
      const current=read(dir);
      if(!current || !matches(current,role) || sessionOrigin(dir,role)==='unknown')
        throw Error('Conversation changed before launch');
      if(current.state==='created' && validId(current.id) && current.id!==identity(dir,role))
        replaceFileAtomically(identityPath(dir,role),current.id+'\n',0o600,{}, {durable:true});
    }
    return {original:identity(dir,role),replacement:request?.token};
  });
  let dispatched=false;
  return {
    replacement,
    created(id) {
      withSynchronousFileLock(lock,()=>{
        if(!validId(id) || id===original || original!==identity(dir,role))
          throw Error('Cannot confirm a new conversation');
        if(pendingReplacement(dir)!==replacement) throw Error('Replacement was changed or cancelled.');
        write(dir,{state:'created',harness,session,id,previousId:original,prompted:false,instructions:instructions(role),replacement});
        if(replacement)rmSync(requestFile(dir),{force:true});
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
        const initial={harness,session,state:'initial' as const,id:sharesRunnerId(session)?id:null};
        write(dir,initial);
        if(!sharesRunnerId(session)) rmSync(identityPath(dir,role));
      });
    },
  };
}
