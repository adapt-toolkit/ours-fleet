import {afterEach,expect,it} from 'vitest';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeParticipation,launchedByFleet,managedSessionIds} from '../src/native-participation.js';
import {managedHookSession} from '../src/native-participation-cli.js';

const principalCid='a'.repeat(64);
const terminal='11111111-2222-3333-4444-555555555555',managedId='99999999-8888-7777-6666-555555555555';
const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const temp=(prefix:string)=>{const dir=mkdtempSync(join(tmpdir(),prefix));dirs.push(dir);return dir;};

function fixture(managed:Set<string>){
 const directory=temp('native-managed-');
 const calls:string[]=[];
 const bound=new Map<string,any>();
 let current='';
 const connect=async(_profile:unknown,session:string)=>{current=session;return {
  currentIdentity:async()=>{const value=bound.get(current);if(!value)throw Object.assign(Error('not bound'),{code:'NOT_BOUND'});return value;},
  ensureSessionIdentity:async({sessionHandle,persistent}:{sessionHandle:string;persistent:boolean})=>{expect(persistent).toBe(true);calls.push('keep');const name='session-'+sessionHandle.slice(2,26);const value={name,type:'agent',principal:'default',principalCid,address:`${name}@${principalCid}`,temporary:false};bound.set(session,value);return value;},
  readNotificationPage:async()=>({items:[],cursor:0}),
  close:async()=>{},
 } as any;};
 const visibility:any={add:async()=>{},remove:async()=>{}};
 const registry=new NativeParticipation({expectedInstanceId:'00000000-0000-4000-8000-000000000000'} as any,directory,connect,visibility,()=>managed,
  async()=>{calls.push('end-owner');});
 const sessionFiles=()=>readdirSync(directory,{recursive:true}).map(String).filter(name=>/session-[a-f0-9]+[.]json$/.test(name));
 return {registry,directory,calls,sessionFiles};
}

it('cannot attach or end a Claude activation without proof, including a legacy row', async()=>{
 const {registry,directory,calls,sessionFiles}=fixture(new Set());
 await registry.authorize();
 expect(await registry.start('claude',terminal)).toBe(false);
 expect(calls).toEqual([]);
 const activation='f54f9dfa-ed41-4fdb-a257-35556a994f14';
 expect(await registry.start('claude',terminal,undefined,activation)).toBe(true);
 const path=join(directory,sessionFiles()[0]);
 const row=JSON.parse(readFileSync(path,'utf8'));
 delete row.activation;delete row.generation;
 writeFileSync(path,JSON.stringify(row));
 await registry.leave('claude',terminal,false);
 expect(calls).not.toContain('end-owner');
 expect(readFileSync(path,'utf8')).toBe(JSON.stringify(row));
 expect(registry.claudeBridge(terminal)).toBeUndefined();
 await expect(registry.verifiedSession('claude',terminal,{activation:undefined})).rejects.toMatchObject({code:'forbidden'});
});

it('never registers a managed Claude session as a terminal session, and still registers a genuine terminal session',async()=>{
 const {registry,calls,sessionFiles}=fixture(new Set([managedId]));
 await registry.authorize();
 expect(await registry.start('claude',managedId,undefined,managedId)).toBe(false);
 expect(sessionFiles()).toEqual([]);
 expect(calls).toEqual([]);
 expect(await registry.start('claude',terminal,undefined,terminal)).toBe(true);
 expect(registry.list()).toEqual([expect.objectContaining({harness:'claude'})]);
 expect(registry.claudeBridge(terminal)).toBeDefined();
});

it('never registers a managed Codex thread under an authorized Codex grant, and still registers a standalone one',async()=>{
 const thread='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
 const {registry,calls,sessionFiles}=fixture(new Set([managedId]));
 await registry.authorize('/private/codex/app-server-control.sock');
 let verified=0;
 const verify=async()=>{verified++;return true;};
 expect(await registry.start('codex',managedId,verify)).toBe(false);
 expect(sessionFiles()).toEqual([]);
 expect(calls).toEqual([]);
 expect(verified).toBe(0);
 expect(await registry.start('codex',thread,verify)).toBe(true);
 expect(registry.list()).toEqual([expect.objectContaining({harness:'codex'})]);
});

it('hides an existing registration of a managed session without withdrawing it or touching its identity',async()=>{
 const managed=new Set<string>();
 const {registry,directory,calls,sessionFiles}=fixture(managed);
 await registry.authorize();
 expect(await registry.start('claude',managedId,undefined,managedId)).toBe(true);
 expect(await registry.start('claude',terminal,undefined,terminal)).toBe(true);
 const [first,second]=registry.list().map(row=>row.name);
 expect(registry.list()).toHaveLength(2);
 const files=sessionFiles();
 const before=files.map(file=>readFileSync(join(directory,file),'utf8'));
 // The managed role's runtime records its session id: the earlier native row is that agent, a duplicate.
 managed.add(managedId);
 const rows=registry.list();
 expect(rows).toHaveLength(1);
 expect(registry.claudeBridge(managedId)).toBeUndefined();
 expect(registry.claudeBridge(terminal)).toBeDefined();
 const hidden=[first,second].find(name=>!rows.some(row=>row.name===name))!;
 expect(registry.participant(hidden)).toBeUndefined();
 await expect(registry.listOursTools(hidden)).rejects.toMatchObject({code:'role_not_found'});
 // Nothing was withdrawn, closed or rewritten: identity and history ownership stay as they were.
 expect(sessionFiles()).toEqual(files);
 expect(files.map(file=>readFileSync(join(directory,file),'utf8'))).toEqual(before);
 expect(calls.filter(call=>call==='close-identity')).toEqual([]);
 // A further start or refresh of the managed session is refused too.
 expect(await registry.start('claude',managedId,undefined,managedId)).toBe(false);
});

it('reads managed session ownership from each role\'s recorded ACP session and Codex thread',()=>{
 const agents=temp('agents-'),tmp=temp('tmp-');
 mkdirSync(join(agents,'Lead'));writeFileSync(join(agents,'Lead','.acp-session-id'),`${managedId}\n`);
 mkdirSync(join(tmp,'Worker'));writeFileSync(join(tmp,'Worker','.session-id'),'thread-1\n');
 mkdirSync(join(tmp,'Fresh'));
 writeFileSync(join(tmp,'stray-file'),'x');
 expect([...managedSessionIds([agents,tmp,join(tmp,'missing')])].sort()).toEqual([managedId,'thread-1'].sort());
});

it('skips the native hook for a Fleet-launched session even before its id is recorded',()=>{
 const registry={managed:(session:string)=>session===managedId};
 expect(launchedByFleet({FLEET_OURS_MANAGED:'1'})).toBe(true);
 expect(launchedByFleet({})).toBe(false);
 expect(managedHookSession(registry,terminal,{FLEET_OURS_MANAGED:'1'})).toBe(true);
 expect(managedHookSession(registry,managedId,{})).toBe(true);
 expect(managedHookSession(registry,terminal,{})).toBe(false);
});
