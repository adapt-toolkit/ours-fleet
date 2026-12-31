import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {desktopFiles,desktopOpen} from '../src/codex-desktop.js';
import {NativeParticipation} from '../src/native-participation.js';
import {NativeConversation} from '../src/application/native-conversation.js';

const id='019ad854-6a66-7121-96aa-090000050001';
const dirs:string[]=[];
function temp(){const dir=mkdtempSync(join(tmpdir(),'desktop-'));dirs.push(dir);return dir;}
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});

it('lists a Desktop writer once, ignores history previews and drops it on close',async()=>{
 const root=temp(),dir=join(root,'100');
 mkdirSync(join(root,'sessions'));
 for(const d of ['fd','fdinfo'])mkdirSync(join(dir,d),{recursive:true});
 writeFileSync(join(dir,'comm'),'codex\n');
 writeFileSync(join(dir,'cmdline'),'codex\0app-server\0');
 symlinkSync('/usr/lib/chatgpt/resources/codex',join(dir,'exe'));
 const path=join(root,'sessions/2026/12/14/rollout-2026-12-14T17-52-49-'+id+'.jsonl');
 for(const fd of ['2','3']){
   symlinkSync(path,join(dir,'fd',fd));
   writeFileSync(join(dir,'fdinfo',fd),'flags: 0100000');
 }
 expect((await desktopFiles(root,root)).size).toBe(0);
 for(const fd of ['2','3'])writeFileSync(join(dir,'fdinfo',fd),'flags: 02102002');
 expect(await desktopFiles(root,root)).toEqual(new Map([[id,path]]));
 const {codexWriters}=await import('../src/codex-desktop.js');
 expect((await codexWriters(root,root)).desktop(id)).toBe(true);
 expect((await desktopFiles(join(root,'other'),root)).size).toBe(0);
 writeFileSync(join(dir,'cmdline'),'codex\0app-server\0--listen\0unix://');
 expect((await desktopFiles(root,root)).size).toBe(0);
 rmSync(dir,{recursive:true});
 expect((await desktopFiles(root,root)).size).toBe(0);
});
it('requires explicit Desktop permission and respects withdrawal without an identity',async()=>{
 const registry=new NativeParticipation({expectedInstanceId:'0b9913b4-3420-45b0-a6ef-ab6600ab63c4'} as any,temp(),undefined,undefined,()=>new Set());
 await registry.authorize('/example/socket','/example');
 expect((await desktopOpen(registry)).size).toBe(0);
 await registry.authorize('/example/socket','/example',true);
 expect(registry.desktopAllowed(id)).toBe(true);
 await registry.leave('codex',id);
 expect(registry.desktopAllowed(id)).toBe(false);
});
it('refuses input before recording or submitting a read-only prompt',async()=>{
 const session=new NativeConversation({id,cid:id,harness:'codex',readOnly:true,directory:temp(),connected:()=>true,
 native:{read:async()=>({messages:[],queued:[],status:'idle'}),submit:async()=>{throw Error('unexpected submit');}}});
 try{
  await expect(session.sendText('example')).rejects.toThrow('Send messages in Codex Desktop');
  expect((await session.conversationTail({})).events).toEqual([]);
 }finally{session.close();}
});

it('uses only writer evidence from the selected home for occupancy without making a terminal a Desktop chat',async()=>{
  const {codexWriters}=await import('../src/codex-desktop.js');
  expect(codexWriters).toBeTypeOf('function');
  const root=temp(),dir=join(root,'100');
  mkdirSync(join(root,'sessions'));
  mkdirSync(join(root,'other','sessions'),{recursive:true});
  for(const d of ['fd','fdinfo'])mkdirSync(join(dir,d),{recursive:true});
  writeFileSync(join(dir,'comm'),'codex\n');
  writeFileSync(join(dir,'cmdline'),'codex\0--no-daemon\0');
  symlinkSync('/fixture/bin/codex',join(dir,'exe'));
  const path=join(root,'sessions/2026/12/14/rollout-2026-12-14T17-52-49-'+id+'.jsonl');
  symlinkSync(path,join(dir,'fd','2'));
  writeFileSync(join(dir,'fdinfo','2'),'flags: 0100000');
  expect((await codexWriters(root,root)).state(id)).toBe('free');
  writeFileSync(join(dir,'fdinfo','2'),'flags: 02102002');
  expect((await codexWriters(root,root)).state(id)).toBe('elsewhere');
  expect((await codexWriters(join(root,'other'),root)).state(id)).toBe('free');
  expect((await desktopFiles(root,root)).size).toBe(0);
  expect((await codexWriters(root,root)).desktop(id)).toBe(false);
  writeFileSync(join(dir,'fdinfo','2'),'not available');
  expect((await codexWriters(root,root)).state(id)).toBe('unknown');
  expect((await codexWriters(root,join(root,'missing'))).state(id)).toBe('unknown');
});

it('detects an independent server through a symlinked Codex home and treats missing roots as unknown',async()=>{
 const {codexWriters}=await import('../src/codex-desktop.js');
 const root=temp(),dir=join(root,'100'),home=join(root,'real'),alias=join(root,'alias');
 mkdirSync(join(home,'sessions'),{recursive:true});
 symlinkSync(home,alias);
 for(const d of ['fd','fdinfo'])mkdirSync(join(dir,d),{recursive:true});
 writeFileSync(join(dir,'comm'),'codex\n');
 writeFileSync(join(dir,'cmdline'),'codex\0--no-daemon\0');
 symlinkSync(join(home,'sessions/2026/12/14/rollout-2026-12-14T17-52-49-'+id+'.jsonl'),join(dir,'fd','2'));
 writeFileSync(join(dir,'fdinfo','2'),'flags: 02102002');
 expect((await codexWriters(alias,root)).state(id)).toBe('elsewhere');
 writeFileSync(join(dir,'cmdline'),'codex\0app-server\0--listen\0unix:///other/socket\0');
 expect((await codexWriters(home,root)).state(id)).toBe('elsewhere');
 writeFileSync(join(dir,'cmdline'),'codex\0app-server\0--listen\0unix://\0');
 expect((await codexWriters(home,root)).state(id)).toBe('free');
 expect((await codexWriters(join(root,'missing'),root)).state(id)).toBe('unknown');
});

it.runIf(process.platform==='linux')('reports unknown for a protected codex process owned by this user',async()=>{
 const {codexWriters}=await import('../src/codex-desktop.js');
 const root=temp(),dir=join(root,'100');
 mkdirSync(dir);
 mkdirSync(join(root,'sessions'));
 writeFileSync(join(dir,'comm'),'codex\n');
 writeFileSync(join(dir,'status'),'Name:\tcodex\nUid:\t98765\t98765\t98765\t98765\n');
 const uid=vi.spyOn(process,'getuid').mockReturnValue(98765);
 try{expect((await codexWriters(root,root)).state(id)).toBe('unknown');}
 finally{uid.mockRestore();}
});
