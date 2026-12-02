import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

// Synthetic only: a private Fleet home and a fake daemon client. No daemon, attachment or native client is reached.
// Any use of the native attachment module would be counted here; Fleet must never load it.
const attachment=vi.hoisted(()=>({calls:0}));
vi.mock('@ours.network/mcp/dist/native-session.js',()=>({
  nativeClientFor:async()=>{attachment.calls++;throw Error('native attachment opened');},
  nativeClientForAtRoot:async()=>{attachment.calls++;throw Error('native attachment opened');},
  endNativeSession:async()=>{attachment.calls++;},
}));

const attached=vi.hoisted(()=>({options:[] as unknown[]}));
vi.mock('@ours.network/sdk/client',async original=>({...await original<object>(),
  attachOursClient:async(options:unknown)=>{attached.options.push(options);return {listIdentities:async()=>[],readNotificationPage:async()=>({cursor:0,events:[]}),close:async()=>{}};}}));

const codexReads=vi.hoisted(()=>({next:undefined as unknown,calls:[] as unknown[][]}));
vi.mock('../../src/native-codex-wake.js',async original=>({...await original<object>(),
  readCodexOursTool:async(...args:unknown[])=>{codexReads.calls.push(args);return codexReads.next;}}));

const ROOT='A'.repeat(64),OTHER_ROOT='B'.repeat(64),CID='D'.repeat(64),SESSION='6c28988d-2921-436b-904d-a6213861bae4';
const profile={endpoint:'ws://127.0.0.1:1',expectedInstanceId:'88888888-8888-4888-8888-888888888888',credentialPath:'/nonexistent'} as any;
const bound=(name='claude-session-identity',cid=CID,root='human')=>`Bound to "${name}" (${cid}) — role "${name}" under root "${root}".
TEMPORARY identity owned by this session — session-scoped local lifetime: closed (best-effort remove-me to each contact, then full local deletion) on close_temporary_identity or an authoritative owner release. Native MCP/stdio exit alone retains it for resume.`;
let home:string;
beforeEach(()=>{home=mkdtempSync(join(tmpdir(),'native-existing-'));vi.stubEnv('OURS_FLEET_HOME',join(home,'fleet'));attachment.calls=0;});
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();rmSync(home,{recursive:true,force:true});});

function daemon(tree:unknown[]=[{name:'human',cid:ROOT,kind:'root',temp:null,session:null},{name:'claude-session-identity',cid:CID,kind:'role',temp:{state:'other-live',ownerPid:7},session:null}]){
  const calls={connects:0,creator:[] as string[],pages:[] as Array<number|'tip'|undefined>};
  let events:Array<{event:string}>=[],cursor=40;
  const creator=(name:string)=>async()=>{calls.creator.push(name);throw Error(`${name} must never be called`);};
  const connect=async()=>{calls.connects++;return {
    listIdentities:async()=>tree,
    readNotificationPage:async(_name:string,{since}:{since?:number|'tip'})=>{calls.pages.push(since);const page={cursor,events};events=[];return page;},
    close:async()=>{},
    currentIdentity:creator('currentIdentity'),createTemporaryIdentity:creator('createTemporaryIdentity'),
    closeTemporaryIdentityOp:creator('closeTemporaryIdentityOp'),chooseIdentity:creator('chooseIdentity'),
    ensureSessionIdentity:creator('ensureSessionIdentity'),releaseLease:creator('releaseLease'),
  } as any;};
  return {calls,connect,mail(){events=[{event:'message_received'}];cursor+=10;}};
}
async function registry(d:ReturnType<typeof daemon>){
  const {NativeParticipation}=await import('../../src/native-participation.js');
  const store=new NativeParticipation(profile,undefined,d.connect);
  await store.authorize(ROOT,'/nonexistent/app-server-control.sock');
  return store;
}
const errors=()=>{const lines:string[]=[];vi.spyOn(console,'error').mockImplementation((line:string)=>{lines.push(line);});return lines;};

it('reads the identity format current_identity reports through the live session',async()=>{
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  expect(parseCurrentIdentity(bound())).toEqual({name:'claude-session-identity',cid:CID,temporary:true,rootName:'human'});
  expect(parseCurrentIdentity(`Bound to "human" (${ROOT}) — the ROOT identity of this host.`)).toEqual({name:'human',cid:ROOT,temporary:false});
  expect(parseCurrentIdentity('No identity bound to this session. Call choose_identity (or create_identity) first.')).toBeUndefined();
  expect(parseCurrentIdentity(undefined)).toBeUndefined();
});

it('joins the identity the live session already uses, wakes on new mail only, and leaves without touching the identity',async()=>{
  const d=daemon();const store=await registry(d);
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  expect(await store.start('claude',SESSION,parseCurrentIdentity(bound()))).toBe(true);
  expect(store.list()).toEqual([expect.objectContaining({harness:'claude',cid:CID,name:'claude-session-identity'})]);
  // The join starts at the inbox tip: earlier mail does not start a turn, and nothing is read or marked read.
  expect(d.calls.pages).toEqual(['tip']);
  const wake=vi.fn(async()=>true);
  expect(await store.poll('claude',SESSION,wake)).toBe('wait');
  expect(wake).not.toHaveBeenCalled();
  d.mail();
  expect(await store.poll('claude',SESSION,wake)).toBe('wake');
  expect(wake).toHaveBeenCalledTimes(1);
  expect(d.calls.pages).toEqual(['tip',40,40]);
  // SessionEnd, explicit leave and disable only remove Fleet's state.
  await store.leave('claude',SESSION,false);
  expect(store.list()).toEqual([]);
  expect(await store.start('claude',SESSION,parseCurrentIdentity(bound()))).toBe(true);
  await store.leave('claude',SESSION);
  await store.disable();
  expect(d.calls.creator).toEqual([]);
  expect(attachment.calls).toBe(0);
});

it('refuses an unbound session once, with the next step, never creating an identity or retrying',async()=>{
  const lines=errors();const d=daemon();const store=await registry(d);
  expect(await store.start('codex',SESSION,undefined,'No identity bound to this session. Call choose_identity (or create_identity) first.')).toBe(false);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/has no Ours identity bound in its own Ours integration \(No identity bound to this session\. Call choose_identity \(or create_identity\) first\.\).*never creates one\. In that terminal, bind one with the session's own Ours tool create_temporary_identity.*reload this Codex thread/);
  // Not tried again for this session, and nothing reaches the daemon or the attachment.
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  expect(await store.start('codex',SESSION,parseCurrentIdentity(bound()))).toBe(false);
  expect(lines).toHaveLength(1);
  expect(d.calls.connects).toBe(0);expect(d.calls.creator).toEqual([]);expect(attachment.calls).toBe(0);
  // The session ending clears the refusal; a new session decides again.
  await store.leave('codex',SESSION,false);
  expect(store.refused('codex',SESSION)).toBe(false);
});

it('Claude refusals are kept for the hook to show once',async()=>{
  const lines=errors();const store=await registry(daemon());
  expect(await store.start('claude',SESSION,undefined)).toBe(false);
  expect(lines).toEqual([]);
  expect(store.takeRefusal('claude',SESSION)).toMatch(/restart or resume this Claude session/);
  expect(store.takeRefusal('claude',SESSION)).toBeUndefined();
  expect(store.refused('claude',SESSION)).toBe(true);
});

it.each([
  ['a durable identity',`Bound to "someone" (${CID}) — role "someone" under root "human".`,undefined,/not a temporary identity under a Human root/],
  ['the Human root itself',`Bound to "human" (${ROOT}) — the ROOT identity of this host.`,undefined,/not a temporary identity under a Human root/],
  ['a temporary identity under another root',bound('claude-session-identity',CID,'other'),[{name:'other',cid:OTHER_ROOT,kind:'root',temp:null,session:null},{name:'human',cid:ROOT,kind:'root',temp:null,session:null},{name:'claude-session-identity',cid:CID,kind:'role',temp:{state:'other-live',ownerPid:7},session:null}],/not a temporary identity under the Human root this participation was enabled for/],
  ['a name whose CID the daemon does not confirm',bound('claude-session-identity','E'.repeat(64)),undefined,/not a temporary identity under the Human root this participation was enabled for/],
])('refuses %s without joining it',async(_label,text,tree,message)=>{
  const lines=errors();const d=daemon(tree as unknown[]|undefined);const store=await registry(d);
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  expect(await store.start('codex',SESSION,parseCurrentIdentity(text))).toBe(false);
  expect(lines.at(-1)).toMatch(message);
  expect(store.list()).toEqual([]);expect(d.calls.creator).toEqual([]);expect(attachment.calls).toBe(0);
});

it('refuses a session whose identity changed after joining',async()=>{
  const lines=errors();const d=daemon([{name:'human',cid:ROOT,kind:'root',temp:null,session:null},{name:'claude-session-identity',cid:CID,kind:'role',temp:{state:'other-live',ownerPid:7},session:null},{name:'next',cid:'E'.repeat(64),kind:'role',temp:{state:'other-live',ownerPid:7},session:null}]);
  const store=await registry(d);
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  expect(await store.start('codex',SESSION,parseCurrentIdentity(bound()))).toBe(true);
  expect(await store.start('codex',SESSION,parseCurrentIdentity(bound('next','E'.repeat(64))))).toBe(false);
  expect(lines.at(-1)).toMatch(/now bound to a different Ours identity.*participation leave codex/);
});

const textOnlyContacts={content:[{type:'text',text:'Contacts (1):\n\u2022 peer \u2014 '+'F'.repeat(64)}]};
it.each([
  ['typed contacts',undefined,{structuredContent:{contacts:[{name:'peer',container_id:'F'.repeat(64)}]},content:[]},{contacts:[{name:'peer',container_id:'F'.repeat(64)}]}],
  ['typed history',{peer_cid:'f'.repeat(64),limit:1},{structuredContent:{count:1,items:[{seq:3}],next_cursor:2}},{items:[{seq:3}],next_cursor:2}],
])('reads %s on demand through the Codex thread\'s own MCP connection',async(_label,request,result,expected)=>{
  const store=await registry(daemon());
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  await store.start('codex',SESSION,parseCurrentIdentity(bound()));
  codexReads.calls.length=0;codexReads.next={before:bound(),result,after:bound()};
  expect(await store.correspondence('claude-session-identity',request)).toEqual({identity:{name:'claude-session-identity',cid:CID,generation:expect.any(String)},...expected});
  expect(codexReads.calls).toEqual([['/nonexistent/app-server-control.sock',SESSION,request?'list_history':'list_contacts',{...(request??{}),format:'json'},{name:'claude-session-identity',cid:CID},expect.any(Function)]]);
  // The pre-read consent check the helper runs after its identity readback.
  expect((codexReads.calls[0][5] as ()=>boolean)()).toBe(true);
  vi.spyOn(store,'authorization').mockReturnValue(undefined); // the grant was withdrawn meanwhile
  expect((codexReads.calls[0][5] as ()=>boolean)()).toBe(false);
  expect(attachment.calls).toBe(0);
});

it('does not parse text-only contacts and refuses a read whose identity changed around it',async()=>{
  const store=await registry(daemon());
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  await store.start('codex',SESSION,parseCurrentIdentity(bound()));
  codexReads.next={before:bound(),result:textOnlyContacts,after:bound()};
  await expect(store.correspondence('claude-session-identity')).rejects.toMatchObject({code:'capability_unavailable',message:expect.stringMatching(/did not return typed contacts.*supports format:"json"/)});
  codexReads.next={before:bound(),result:{structuredContent:{contacts:[]}},after:'No identity bound to this session. Call choose_identity (or create_identity) first.'};
  await expect(store.correspondence('claude-session-identity')).rejects.toMatchObject({code:'conflict',message:expect.stringMatching(/no data was returned/)});
  // The helper's gate declined (identity moved before the read): reported as a conflict, nothing read.
  codexReads.next={before:'No identity bound to this session. Call choose_identity (or create_identity) first.',result:{isError:true,content:[]}};
  await expect(store.correspondence('claude-session-identity')).rejects.toMatchObject({code:'conflict'});
  codexReads.next={before:bound(),result:{isError:true,content:[{type:'text',text:'daemon unavailable'}]},after:bound()};
  await expect(store.correspondence('claude-session-identity',{peer_cid:'f'.repeat(64)})).rejects.toMatchObject({code:'rejected',message:expect.stringMatching(/list_history failed: daemon unavailable/)});
  // A tool error counts only with the identity read before and after it.
  codexReads.next={before:bound(),result:{isError:true,content:[{type:'text',text:'daemon unavailable'}]},after:undefined};
  await expect(store.correspondence('claude-session-identity',{peer_cid:'f'.repeat(64)})).rejects.toMatchObject({code:'conflict'});
  // A failure generated by the bridge itself is explicit while consent holds, and hidden once it is gone.
  codexReads.next={local:true,result:{isError:true,content:[{type:'text',text:'the result is too large to hand to Fleet; request a smaller history page'}]}};
  await expect(store.correspondence('claude-session-identity',{peer_cid:'f'.repeat(64)})).rejects.toMatchObject({code:'rejected',message:expect.stringMatching(/too large/)});
  vi.spyOn(store,'authorization').mockReturnValue(undefined);
  codexReads.next={before:bound(),result:{isError:true,content:[{type:'text',text:'private detail'}]},after:bound()};
  await expect(store.correspondence('claude-session-identity',{peer_cid:'f'.repeat(64)})).rejects.toMatchObject({code:'role_not_found'});
  expect(attachment.calls).toBe(0);
});

it('hands a Claude read to the plugin once through the bridge mailbox and keeps no answer after it ends',async()=>{
  const store=await registry(daemon());
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  await store.start('claude',SESSION,parseCurrentIdentity(bound()));
  const claim=async()=>{for(let i=0;i<50;i++){const read=store.claimRead(SESSION);if(read)return read;await new Promise(r=>setTimeout(r,20));}throw Error('no read');};
  const pending=store.correspondence('claude-session-identity',{peer_cid:'f'.repeat(64),limit:5});
  const read=await claim();
  expect(read).toEqual({id:expect.any(String),tool:'list_history',arguments:{peer_cid:'f'.repeat(64),limit:5,format:'json'},expect:{name:'claude-session-identity',cid:CID}});
  // Claimed exactly once.
  expect(store.claimRead(SESSION)).toBeUndefined();
  // Claude's plugin API carries only content: the provider's single JSON text block is the typed result.
  await store.answerRead(SESSION,read.id,{before:bound(),result:{content:[{type:'text',text:JSON.stringify({count:1,items:[{seq:9}],next_cursor:null},null,2)}]},after:bound()});
  await expect(pending).resolves.toEqual({identity:expect.objectContaining({cid:CID}),items:[{seq:9}],next_cursor:null});
  // A late answer after the request ended leaves nothing on disk.
  await store.answerRead(SESSION,read.id,{before:bound(),result:{content:[{type:'text',text:'{"count":0,"items":[],"next_cursor":null}'}]},after:bound()});
  const {readdirSync}=await import('node:fs');
  const {nativeParticipationRoot}=await import('../../src/native-participation.js');
  const leftovers=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?leftovers(join(dir,e.name)):[e.name]);
  expect(leftovers(nativeParticipationRoot()).filter(name=>/result|claimed|request/.test(name))).toEqual([]);
  // Presentation text (a provider without json mode) is refused with the action, not parsed.
  const contacts=store.correspondence('claude-session-identity');
  const second=await claim();
  await store.answerRead(SESSION,second.id,{before:bound(),result:textOnlyContacts,after:bound()});
  await expect(contacts).rejects.toMatchObject({code:'capability_unavailable',message:expect.stringMatching(/did not return typed contacts/)});
  const two=store.correspondence('claude-session-identity');
  const third=await claim();
  await store.answerRead(SESSION,third.id,{before:bound(),result:{content:[{type:'text',text:'{"contacts":[]}'},{type:'text',text:'extra'}]},after:bound()});
  await expect(two).rejects.toMatchObject({code:'capability_unavailable'});
  expect(attachment.calls).toBe(0);
});

it('refuses a history page larger than the provider supports before asking the session',async()=>{
  const store=await registry(daemon());
  const {parseCurrentIdentity}=await import('../../src/native-participation.js');
  await store.start('codex',SESSION,parseCurrentIdentity(bound()));
  codexReads.calls.length=0;
  await expect(store.correspondence('claude-session-identity',{peer_cid:'f'.repeat(64),limit:201})).rejects.toMatchObject({code:'invalid_request',message:expect.stringMatching(/at most 200/)});
  expect(codexReads.calls).toEqual([]);
});

it('uses its own local-mode API client, which registers no external owner',async()=>{
  attached.options.length=0;
  const {NativeParticipation,parseCurrentIdentity}=await import('../../src/native-participation.js');
  const store=new NativeParticipation(profile);
  await store.authorize(ROOT);
  vi.spyOn(console,'error').mockImplementation(()=>{});
  await store.start('claude',SESSION,parseCurrentIdentity(bound()));
  expect(attached.options).toEqual([{endpoint:profile.endpoint,expectedInstanceId:profile.expectedInstanceId,credentialPath:profile.credentialPath,
    sessionMode:'local',requiredCapabilities:['root-first-identities-v1'],env:{}}]);
  expect(attachment.calls).toBe(0);
});
