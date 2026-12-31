import { agentId } from '../fixtures/agent-id.mjs';
import {expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeParticipation} from '../../src/native-participation.js';

it('serves the App agent tools for a native participant over its own bound identity, and refuses after a rebind',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-tools-'));
 const principalCid='b'.repeat(64),session='11111111-2222-3333-4444-555555555555';
 let bound:any; let closes=0;
 const client:any={
  currentIdentity:async()=>{if(!bound)throw Object.assign(Error('not bound'),{code:'NOT_BOUND'});return bound;},
  ensureSessionIdentity:async({sessionHandle,persistent}:{sessionHandle:string;persistent:boolean})=>{expect(persistent).toBe(true);const name='session-'+sessionHandle.slice(2,26);bound={name,type:'agent',principal:'default',principalCid,address:`${agentId(name)}@${principalCid}`,temporary:false};return bound;},
  close:async()=>{closes++;},
 };
 const visibility:any={add:async()=>{},remove:async()=>{}};
 const registry=new NativeParticipation({expectedInstanceId:'00000000-0000-4000-8000-000000000000'} as any,directory,async()=>client,visibility);
 try{
  await registry.authorize();
  expect(await registry.start('claude',session,undefined,session)).toBe(true);
  const name=registry.list()[0].name;
  const tools=await registry.listOursTools(name);
  expect(tools.identity).toMatchObject({name,principalCid,address:bound.address});
  expect(tools.tools.map(tool=>tool.name)).toEqual(expect.arrayContaining(['generate_invite','list_invites','revoke_invite','add_contact','list_contacts','remove_contact']));
  await expect(registry.callOursTool(name,{tool:'create_temporary_identity'})).rejects.toMatchObject({code:'forbidden'});
  vi.stubEnv('OURS_FLEET_PROXY_CALLER','Coordinator');
  try {
   await expect(registry.listOursTools(name)).rejects.toMatchObject({code:'forbidden'});
   await expect(registry.callOursTool(name,{tool:'list_contacts'})).rejects.toMatchObject({code:'forbidden'});
  } finally { vi.unstubAllEnvs(); }
  bound={...bound,address:`${agentId('other')}@${principalCid}`};
  await expect(registry.callOursTool(name,{tool:'list_contacts'})).rejects.toMatchObject({code:'conflict'});
  expect(closes).toBeGreaterThanOrEqual(3);
  await expect(registry.listOursTools('fleet-claude-missing')).rejects.toMatchObject({code:'role_not_found'});
 }finally{rmSync(directory,{recursive:true,force:true});}
});
