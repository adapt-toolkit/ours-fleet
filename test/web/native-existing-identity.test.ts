import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

// Synthetic only: a private Fleet home and a fake attachment client. No daemon or native client is reached.
const ROOT='a'.repeat(64),SESSION='6c28988d-2921-436b-904d-a6213861bae4';
const profile={endpoint:'ws://127.0.0.1:1',expectedInstanceId:'88888888-8888-4888-8888-888888888888',credentialPath:'/nonexistent'} as any;
let home:string;
beforeEach(()=>{home=mkdtempSync(join(tmpdir(),'native-existing-'));vi.stubEnv('OURS_FLEET_HOME',join(home,'fleet'));});
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();rmSync(home,{recursive:true,force:true});});

function attachment(bound?:{cid:string;name:string;temporary:boolean;rootCid:string}){
  const calls={created:[] as string[],closed:[] as string[]};
  const connect=async()=>({
    currentIdentity:async()=>{if(!bound)throw Object.assign(Error('unbound'),{code:'NOT_BOUND'});return bound;},
    listIdentities:async()=>[{kind:'root',cid:ROOT,name:'root'}],
    createTemporaryIdentity:async({name}:{name:string})=>{calls.created.push(name);bound={cid:'c'.repeat(64),name,temporary:true,rootCid:ROOT};return {info:bound};},
    closeTemporaryIdentityOp:async({name}:{name:string})=>{calls.closed.push(name);},
    readNotificationPage:async()=>({cursor:0,events:[]}),
    close:async()=>{},
  }) as any;
  const visibility={added:[] as string[],removed:[] as string[],add:async(n:string)=>{visibility.added.push(n);},remove:async(n:string)=>{visibility.removed.push(n);}};
  return {calls,connect,visibility};
}
async function registry(a:ReturnType<typeof attachment>){
  const {NativeParticipation}=await import('../../src/native-participation.js');
  const store=new NativeParticipation(profile,undefined,a.connect,a.visibility as any);
  await store.authorize(ROOT);
  return store;
}

it('joins an identity the session is already bound to, keeps its CID, and never creates or closes it',async()=>{
  const existing={cid:'d'.repeat(64),name:'claude-session-identity',temporary:true,rootCid:ROOT};
  const a=attachment(existing);const store=await registry(a);
  expect(await store.start('claude',SESSION)).toBe(true);
  expect(store.list()).toEqual([expect.objectContaining({harness:'claude',cid:existing.cid,name:existing.name})]);
  expect(a.calls.created).toEqual([]);
  // A later lifecycle event finds the same row.
  expect(await store.start('claude',SESSION)).toBe(true);
  // Leaving (SessionEnd) and disabling only remove Fleet's state: the CID stays with the native session.
  await store.leave('claude',SESSION,false);
  expect(store.list()).toEqual([]);
  expect(a.calls.closed).toEqual([]);expect(a.visibility.removed).toEqual([]);
  expect(await store.start('claude',SESSION)).toBe(true);
  await store.disable();
  expect(a.calls.closed).toEqual([]);
});

it('still creates and later closes its own identity for an unbound session (the original path)',async()=>{
  const a=attachment();const store=await registry(a);
  expect(await store.start('claude',SESSION)).toBe(true);
  expect(a.calls.created).toHaveLength(1);
  await store.leave('claude',SESSION,false);
  expect(a.calls.closed).toEqual(a.calls.created);
});

it('refuses, with an actionable message and no retry, an identity that is not a temporary identity under this root or that changed',async()=>{
  const errors:string[]=[];vi.spyOn(console,'error').mockImplementation((line:string)=>{errors.push(line);});
  const durable={cid:'d'.repeat(64),name:'someone',temporary:false,rootCid:ROOT};
  const a=attachment(durable);const store=await registry(a);
  expect(await store.start('claude',SESSION)).toBe(false);
  expect(errors.at(-1)).toMatch(/not a temporary identity under this workspace's Human root/);
  expect(a.calls.created).toEqual([]);expect(store.list()).toEqual([]);
  // Joined, then the session's attachment moves to another identity: refused, with the next step.
  const moving={cid:'d'.repeat(64),name:'claude-session-identity',temporary:true,rootCid:ROOT};
  const b=attachment(moving);const other=await registry(b);
  expect(await other.start('claude',SESSION)).toBe(true);
  moving.cid='e'.repeat(64);
  expect(await other.start('claude',SESSION)).toBe(false);
  expect(errors.at(-1)).toMatch(/different Ours identity; leave it in Fleet and rejoin/);
});
