import { agentId } from './fixtures/agent-id.mjs';
import {afterEach,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeParticipation} from '../src/native-participation.js';
import {callingSession} from '../src/native-participation-mcp.js';

const principalCid='a'.repeat(64);
const session='11111111-2222-3333-4444-555555555555',other='99999999-8888-7777-6666-555555555555';
const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});

function fixture(){
 const directory=mkdtempSync(join(tmpdir(),'native-notice-'));dirs.push(directory);
 const bound=new Map<string,any>();let current='';
 const connect=async(_p:unknown,id:string)=>{current=id;return {
  currentIdentity:async()=>{const v=bound.get(current);if(!v)throw Object.assign(Error('not bound'),{code:'NOT_BOUND'});return v;},
  ensureSessionIdentity:async({sessionHandle}:{sessionHandle:string})=>{const name='session-'+sessionHandle.slice(2,26);const v={name,type:'agent',principal:'default',principalCid,address:`${agentId(name)}@${principalCid}`,temporary:false};bound.set(id,v);return v;},
  close:async()=>{},
 } as any;};
 const registry=new NativeParticipation({expectedInstanceId:'00000000-0000-4000-8000-000000000000'} as any,directory,connect,{add:async()=>{},remove:async()=>{}} as any,()=>new Set(),async()=>{});
 return {registry,bound};
}

it('tells the model its own verified persistent Ours identity once per activation, without any tool call',async()=>{
 const {registry,bound}=fixture();await registry.authorize();
 expect(await registry.identityNotice(session,'act-1')).toBeUndefined();
 expect(await registry.start('claude',session,undefined,'act-1')).toBe(true);
 const self=registry.list()[0];
 const notice=await registry.identityNotice(session,'act-1');
 expect(notice).toContain(`"${self.name}"`);expect(notice).toContain(self.cid);
 expect(notice).toMatch(/already bound/);expect(notice).toMatch(/do not create/i);
 expect(await registry.identityNotice(session,'act-1')).toBeUndefined();
 // Another activation proof of the same session is not this participant: nothing is told.
 expect(await registry.identityNotice(session,'act-2')).toBeUndefined();
 // A rebound session (its live binding is no longer the participant) is told nothing.
 const fresh=fixture();await fresh.registry.authorize();await fresh.registry.start('claude',session,undefined,'act-1');
 fresh.bound.set(session,{...fresh.bound.get(session),id:agentId('someone-else'),name:'someone-else',address:agentId('someone-else')+'@'+'c'.repeat(64)});
 expect(await fresh.registry.identityNotice(session,'act-1')).toBeUndefined();
 void bound;
});

it('refuses a Fleet-hosted MCP call whose Claude session is not the hosted one',()=>{
 expect(callingSession({} as any,{CLAUDE_CODE_SESSION_ID:session,OURS_FLEET_HOSTED_SESSION:session})).toEqual({harness:'claude',session});
 expect(callingSession({} as any,{CLAUDE_CODE_SESSION_ID:session})).toEqual({harness:'claude',session});
 expect(()=>callingSession({} as any,{CLAUDE_CODE_SESSION_ID:other,OURS_FLEET_HOSTED_SESSION:session})).toThrow(/hosted/);
});
