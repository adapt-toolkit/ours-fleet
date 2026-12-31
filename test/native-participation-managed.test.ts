import { agentId } from './fixtures/agent-id.mjs';
import {afterEach,expect,it} from 'vitest';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {NativeParticipation,launchedByFleet,managedSessionIds} from '../src/native-participation.js';
import {managedHookSession,registerNativeParticipationCommands} from '../src/native-participation-cli.js';
import {Command} from 'commander';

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
  ensureSessionIdentity:async({sessionHandle,persistent}:{sessionHandle:string;persistent:boolean})=>{expect(persistent).toBe(true);calls.push('keep');const name='session-'+sessionHandle.slice(2,26);const value={name,type:'agent',principal:'default',principalCid,address:`${agentId(name)}@${principalCid}`,temporary:false};bound.set(session,value);return value;},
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
 const {registry,calls,sessionFiles,directory}=fixture(new Set([managedId]));
 await registry.authorize('/private/codex/app-server-control.sock');
 let verified=0;
 const verify=async()=>{verified++;return true;};
 expect(await registry.start('codex',managedId,verify)).toBe(false);
 expect(sessionFiles()).toEqual([]);
 expect(calls).toEqual([]);
 expect(verified).toBe(0);
 expect(await registry.start('codex',thread,verify)).toBe(true);
 expect(registry.list()).toEqual([expect.objectContaining({harness:'codex'})]);
 registry.setMetadata('codex',thread,{activity:'running',title:'Review'});
 expect(registry.list()[0]).toMatchObject({activity:'running',title:'Review'});
 registry.setMetadata('codex',thread,{activity:'waiting'});
 expect(registry.list()[0]).toMatchObject({activity:'waiting',title:'Review'});
 const metadata=join(directory,sessionFiles().find(file=>file.endsWith('.json'))!+'.metadata');
 writeFileSync(metadata,JSON.stringify({title:'Review',activity:'running',observedAt:Date.now()-20000}));
 expect(registry.list()[0]?.activity).toBeUndefined();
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

it('adopts a still-open Claude session that joined before activation proofs, only with its roster process proof', async()=>{
 const {registry,directory,sessionFiles}=fixture(new Set());
 await registry.authorize();
 const first='f54f9dfa-ed41-4fdb-a257-35556a994f14';
 expect(await registry.start('claude',terminal,undefined,first)).toBe(true);
 const path=join(directory,sessionFiles()[0]);
 const joined=JSON.parse(readFileSync(path,'utf8'));
 // The registration an earlier Fleet wrote for this open session: same participant, no activation.
 const legacy={...joined};delete legacy.activation;
 writeFileSync(path,JSON.stringify(legacy));
 expect(registry.list()).toEqual([]);
 expect(registry.claudeBridge(terminal)).toBeUndefined();
 expect(registry.legacyClaudeSessions()).toEqual([terminal]);
 // No proof for the roster pid (not a Claude process now): untouched.
 expect(await registry.adoptLegacyClaude(terminal,4242,async()=>undefined)).toBe(false);
 expect(JSON.parse(readFileSync(path,'utf8'))).toEqual(legacy);
 const proof='p-'+'c'.repeat(64);
 expect(await registry.adoptLegacyClaude(terminal,4242,async pid=>{expect(pid).toBe(4242);return proof;})).toBe(true);
 const adopted=JSON.parse(readFileSync(path,'utf8'));
 expect(adopted).toMatchObject({activation:proof,name:joined.name,cid:joined.cid,generation:joined.generation});
 expect(registry.legacyClaudeSessions()).toEqual([]);
 expect(registry.list()).toEqual([expect.objectContaining({name:joined.name,nativeId:terminal})]);
 expect(registry.claudeBridge(terminal)?.activation).toBe(proof);
 // A row that already carries an activation is never re-adopted with another proof.
 expect(await registry.adoptLegacyClaude(terminal,4243,async()=>'p-'+'d'.repeat(64))).toBe(false);
 expect(JSON.parse(readFileSync(path,'utf8')).activation).toBe(proof);
});

it('lists the exact native session id, counts the plugin heartbeat as liveness and reports only the plugin turn state', async()=>{
 const {registry,directory,sessionFiles}=fixture(new Set());
 await registry.authorize();
 const activation='f54f9dfa-ed41-4fdb-a257-35556a994f14';
 expect(await registry.start('claude',terminal,undefined,activation)).toBe(true);
 const path=join(directory,sessionFiles()[0]);
 const bridge=registry.claudeBridge(terminal)!;
 expect(registry.claudeActivity(terminal)).toBe('unknown');
 // A stale poll and no plugin heartbeat: not live.
 writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path,'utf8')),lastSeen:Date.now()-120_000}));
 expect(registry.list()).toEqual([]);
 mkdirSync(bridge.directory,{recursive:true});
 writeFileSync(join(bridge.directory,'alive.json'),JSON.stringify({at:Date.now()}));
 expect(registry.list()).toEqual([expect.objectContaining({nativeId:terminal,harness:'claude'})]);
 expect(registry.claudeActivity(terminal)).toBe('unknown');
 for(const [status,activity] of [['busy','running'],['idle','idle'],['waiting','waiting']] as const){
  writeFileSync(join(bridge.directory,'state.json'),JSON.stringify({status,at:Date.now(),correlations:{},finished:[]}));
  expect(registry.claudeActivity(terminal)).toBe(activity);
 }
 // The plugin stopped reporting: its last "busy" is no longer evidence.
 writeFileSync(join(bridge.directory,'state.json'),JSON.stringify({status:'busy',at:Date.now()-60_000,correlations:{},finished:[]}));
 writeFileSync(join(bridge.directory,'alive.json'),JSON.stringify({at:Date.now()-60_000}));
 expect(registry.claudeActivity(terminal)).toBe('unknown');
});

it('adopting a registration written before generations keeps its live bridge, so App input stays available', async()=>{
 const {registry,directory,sessionFiles}=fixture(new Set());
 await registry.authorize();
 expect(await registry.start('claude',terminal,undefined,'f54f9dfa-ed41-4fdb-a257-35556a994f14')).toBe(true);
 const path=join(directory,sessionFiles()[0]);
 const joined=JSON.parse(readFileSync(path,'utf8'));
 // The exact shape an earlier Fleet stored for a still-open session: no activation and no generation.
 const legacy={...joined};delete legacy.activation;delete legacy.generation;
 writeFileSync(path,JSON.stringify(legacy));
 const {createHash}=await import('node:crypto');
 const grant=JSON.parse(readFileSync(join(directory,readdirSync(directory)[0],'authorization.json'),'utf8')).grant;
 const oldBridge=join(directory,'native-conversations',createHash('sha256').update(`${legacy.cid}:${grant}`).digest('hex'),'bridge');
 mkdirSync(oldBridge,{recursive:true});
 // The session's running plugin keeps its state and heartbeat at the location it was given.
 writeFileSync(join(oldBridge,'state.json'),JSON.stringify({status:'idle',at:Date.now(),correlations:{},finished:[]}));
 writeFileSync(join(oldBridge,'alive.json'),JSON.stringify({at:Date.now()}));
 const proof='p-'+'c'.repeat(64);
 expect(await registry.adoptLegacyClaude(terminal,4242,async()=>proof)).toBe(true);
 const adopted=JSON.parse(readFileSync(path,'utf8'));
 expect(adopted.activation).toBe(proof);
 expect(adopted).not.toHaveProperty('generation');
 expect(registry.claudeBridge(terminal)?.directory).toBe(oldBridge);
 expect(registry.claudeInputAvailable(terminal)).toBe(true);
 expect(registry.claudeActivity(terminal)).toBe('idle');
 expect(registry.list()).toEqual([expect.objectContaining({nativeId:terminal,name:joined.name})]);
 // Fencing is unchanged: another proof cannot take the adopted registration.
 expect(await registry.start('claude',terminal,undefined,'p-'+'d'.repeat(64))).toBe(false);
});

it('a session removed from Ours (hidden) is not registered again until Restore, then joins as the same identity',async()=>{
 const previous=process.env.OURS_FLEET_HOME;process.env.OURS_FLEET_HOME=temp('native-hidden-home-');
 try{
  const {hideSession,nativeSessionKey,unhideSession}=await import('../src/session-hidden.js');
  const {registry,calls,sessionFiles}=fixture(new Set());
  await registry.authorize();
  expect(await registry.start('claude',terminal,undefined,terminal)).toBe(true);
  const before=registry.list()[0];
  hideSession({key:nativeSessionKey('claude',terminal),origin:'native',harness:'claude',name:'Terminal',nativeId:terminal});
  await expect(registry.forget('claude',terminal,{cid:before.cid,generation:'other'}))
    .rejects.toThrow('registration changed');
  expect(sessionFiles()).toHaveLength(1);
  await registry.forget('claude',terminal,{cid:before.cid,generation:before.generation});
  expect(sessionFiles()).toEqual([]);
  expect(calls).toContain('end-owner');
  // Hooks (SessionStart/Stop watch) and serve-codex all register through start(): refused while hidden.
  expect(await registry.start('claude',terminal,undefined,terminal)).toBe(false);
  expect(registry.list()).toEqual([]);
  unhideSession(nativeSessionKey('claude',terminal));
  expect(await registry.start('claude',terminal,undefined,terminal)).toBe(true);
  expect(registry.list()[0]).toMatchObject({name:before.name,cid:before.cid});
 }finally{if(previous===undefined)delete process.env.OURS_FLEET_HOME;else process.env.OURS_FLEET_HOME=previous;}
});


it('records default daemon provenance only on explicit enable and preserves the grant identity', async () => {
 const {registry}=fixture(new Set());
 const home='/private/codex-profile', socket=join(home,'app-server-control','app-server-control.sock');
 await registry.authorize(socket);
 const original=registry.authorization()!;
 expect(original).not.toHaveProperty('codexHome');
 await registry.authorize(socket,home);
 expect(registry.authorization()).toEqual({...original,codexHome:home});
 await registry.authorize(socket);
 expect(registry.authorization()).toEqual({...original,codexHome:home});
 await registry.disable();
 expect(registry.authorization()).toBeUndefined();
});


it('public enable distinguishes default consent from a custom socket and permits the default before first startup', async()=>{
 const {registry}=fixture(new Set());
 const previous=process.env.CODEX_HOME;
 const home=temp('codex-default-');
 process.env.CODEX_HOME=home;
 try {
  const command=()=>{const program=new Command().exitOverride();registerNativeParticipationCommands(program,async()=>registry);return program;};
  await expect(command().parseAsync(['node','fleet','participation','enable','--authorize-registration-and-wake','--codex-socket',join(home,'missing-custom.sock')])).rejects.toMatchObject({code:'ENOENT'});
  expect(registry.authorization()).toBeUndefined();
  await command().parseAsync(['node','fleet','participation','enable','--authorize-registration-and-wake','--codex']);
  expect(registry.authorization()).toMatchObject({codexHome:home,codexSocket:join(home,'app-server-control','app-server-control.sock')});
  await registry.disable();
  expect(registry.authorization()).toBeUndefined();
 } finally { if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous; }
});
