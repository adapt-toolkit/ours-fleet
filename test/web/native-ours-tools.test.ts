import {expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeParticipation} from '../../src/native-participation.js';

it('serves the App agent tools for a native participant over its own bound identity, and refuses after a rebind',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'native-tools-'));
 const root='a'.repeat(64),cid='b'.repeat(64),session='11111111-2222-3333-4444-555555555555';
 let bound:any; let closes=0;
 const client:any={
  currentIdentity:async()=>{if(!bound)throw Object.assign(Error('not bound'),{code:'NOT_BOUND'});return bound;},
  listIdentities:async()=>[{kind:'root',cid:root,name:'Human'}],
  createTemporaryIdentity:async({name}:{name:string})=>{bound={name,cid,rootCid:root,temporary:true};return {info:bound};},
  close:async()=>{closes++;},
 };
 const visibility:any={add:async()=>{},remove:async()=>{}};
 const registry=new NativeParticipation({expectedInstanceId:'00000000-0000-4000-8000-000000000000'} as any,directory,async()=>client,visibility);
 try{
  await registry.authorize(root);
  expect(await registry.start('claude',session)).toBe(true);
  const name=registry.list()[0].name;
  const tools=await registry.listOursTools(name);
  expect(tools.identity).toMatchObject({name,cid});
  expect(tools.tools.map(tool=>tool.name)).toEqual(expect.arrayContaining(['generate_invite','list_invites','revoke_invite','add_contact','list_contacts','remove_contact']));
  await expect(registry.callOursTool(name,{tool:'create_temporary_identity'})).rejects.toMatchObject({code:'forbidden'});
  bound={...bound,cid:'c'.repeat(64)};
  await expect(registry.callOursTool(name,{tool:'list_contacts'})).rejects.toMatchObject({code:'conflict'});
  expect(closes).toBeGreaterThanOrEqual(3);
  await expect(registry.listOursTools('fleet-claude-missing')).rejects.toMatchObject({code:'role_not_found'});
 }finally{rmSync(directory,{recursive:true,force:true});}
});
