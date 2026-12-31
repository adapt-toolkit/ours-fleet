import { mkdtempSync, chmodSync, statSync, rmSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { attachmentPrompt, storeAgentAttachment, storeUploadedAttachment, MAX_ATTACHMENT_BYTES, prepareAttachmentPresentation, presentAttachmentEvent, readAgentAttachment } from '../../src/web/agent-attachments.js';
const dirs:string[]=[];const temp=()=>{const dir=mkdtempSync(join(tmpdir(),'fleet-attachments-'));dirs.push(dir);return dir;};
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
const input=(name='hello.txt',data=Buffer.from('exact file bytes'))=>({name,mimeType:'application/octet-stream',data:data.toString('base64')});
describe('agent attachment storage',()=>{
 it('yields during big uploads, preserving the exact on-disk contract and canonical padding',async()=>{
  const body=input('block.dat',Buffer.alloc(4*1024*1024+1,43));
  const root=temp();
  let tick=false;
  setImmediate(()=>{tick=true;});
  const result=await storeUploadedAttachment(root,'gen',body);
  expect(tick).toBe(true);
  expect(result).toEqual(storeAgentAttachment(root,'gen',body));
  expect(await storeUploadedAttachment(root,'gen',body)).toEqual(result);
  for(const data of ['A===','AA=A','ab==','AA==AAAA',body.data.slice(0,1048574)+'=='+body.data.slice(1048576),body.data+'AAAA'])
    await expect(storeUploadedAttachment(root,'gen',{...body,data})).rejects.toThrow(/Invalid/);
  await expect(storeUploadedAttachment(root,'gen',input('large',Buffer.alloc(MAX_ATTACHMENT_BYTES+1)))).rejects.toThrow(/20 MiB/);
 });
 it('requires an exact base64 round trip even for unicode, URL-safe input, whitespace and internal padding',async()=>{
  const root=temp();
  for(const data of ['AＡA=', 'AŁA=', 'AA_=', 'AA-=', 'AA =', 'AA\t=', 'AA\n=', 'AA\u0000=', 'AA==AAAA', 'QQ=='.padStart(1048576,'A')+'AAAA','AB==','AAB=']){
   await expect(storeUploadedAttachment(root,'gen',{...input(),data})).rejects.toThrow(/Invalid/);
  }
  for(const size of [0,1,2,3,786431,786432,786433]){
   const file=Buffer.alloc(size,0xff);
   const saved=await storeUploadedAttachment(root,'gen',input('test.bin',file));
   expect(saved.size).toEqual(size);
  }
 });
 it('preserves bytes, safely names paths, and gives identical IDs and prompts on retry',()=>{
  const dir=temp(),body=input('../../metadata.json'),a=storeAgentAttachment(dir,'gen1',body),b=storeAgentAttachment(dir,'gen1',body);expect(a).toEqual(b);
  const prompt=attachmentPrompt(dir,'gen1',[a.id],'Read this');const files=JSON.parse(prompt.slice(prompt.indexOf('[\n')));expect(readFileSync(files[0].path).toString()).toBe('exact file bytes');expect(files[0].path.startsWith(join(dir,'web-attachments',a.id)+'/')).toBe(true);expect(attachmentPrompt(dir,'gen1',[a.id],'Read this')).toBe(prompt);
  expect(()=>attachmentPrompt(dir,'gen2',[a.id],'')).toThrow(/different agent session/);expect(()=>attachmentPrompt(temp(),'gen1',[a.id],'')).toThrow();
 });
 it.each([0o755,0o775])('accepts runtime parent mode %i and readable upload storage (M1)',(parentMode)=>{
  const dir=temp();chmodSync(dir,parentMode);const a=storeAgentAttachment(dir,'gen1',input());
  expect(attachmentPrompt(dir,'gen1',[a.id],'')).toContain('hello.txt');expect(statSync(dir).mode&0o777).toBe(parentMode);
  const root=join(dir,'web-attachments');expect(statSync(root).mode&0o777).toBe(0o700);expect(statSync(join(root,a.id)).mode&0o777).toBe(0o700);
  chmodSync(root,0o775);expect(attachmentPrompt(dir,'gen1',[a.id],'')).toContain('hello.txt');expect(storeAgentAttachment(dir,'gen1',input()).id).toBeTruthy();
 });
 it('rejects malformed/oversize data and invalid IDs without guessing a file',()=>{
  const dir=temp();expect(()=>storeAgentAttachment(dir,'gen1',{...input(),data:'a=='})).toThrow();expect(()=>storeAgentAttachment(dir,'gen1',input('large',Buffer.alloc(MAX_ATTACHMENT_BYTES+1)))).toThrow(/20 MiB/);expect(() => attachmentPrompt(dir, 'gen1', ['../outside'], '')).toThrow();
 });
 it('detects symlink replacement and changed bytes before a prompt is sent',()=>{
  const dir=temp(),a=storeAgentAttachment(dir,'gen1',input());const file=join(dir,'web-attachments',a.id,'content-hello.txt');const other=join(dir,'other');writeFileSync(other,'private');unlinkSync(file);symlinkSync(other,file);expect(()=>attachmentPrompt(dir,'gen1',[a.id],'')).toThrow();expect(()=>storeAgentAttachment(dir,'gen1',input())).toThrow();expect(readFileSync(other,'utf8')).toBe('private');unlinkSync(file);writeFileSync(file,'changed');expect(()=>attachmentPrompt(dir,'gen1',[a.id],'')).toThrow(/changed/);
 });
 it('allows empty files and refuses symlink storage roots',()=>{
  const dir=temp(),a=storeAgentAttachment(dir,'gen1',input('empty',Buffer.alloc(0)));expect(a.size).toBe(0);expect(attachmentPrompt(dir,'gen1',[a.id],'')).toContain('empty');const other=temp();symlinkSync(dir,join(other,'web-attachments'));expect(()=>storeAgentAttachment(other,'gen1',input())).toThrow(/directory/);
 });
});

describe('attachment presentation',()=>{
 it('binds persisted display to exact admitted command and transport; never guesses markers',()=>{
  const dir=temp(),a=storeAgentAttachment(dir,'gen1',input());
  const text='Attached files is ordinary user text',transport=attachmentPrompt(dir,'gen1',[a.id],text);
  const event={kind:'prompt.admitted',source:'owner_admin_console',commandId:'cmd',sessionGeneration:'gen1',payload:{text:{type:'text',text:transport}}};
  expect(presentAttachmentEvent(dir,'agent',event)).toEqual(event);
  prepareAttachmentPresentation(dir,'gen1','cmd',[a.id],text,transport);
  const visible:any=presentAttachmentEvent(dir,'agent',event);
  expect(visible.payload.text.text).toBe(text);expect(visible.payload.attachments[0].url).toBe('/api/v1/roles/agent/attachments/'+a.id);
  expect(JSON.stringify(visible)).not.toContain(dir);expect(readAgentAttachment(dir,a.id).bytes.toString()).toBe('exact file bytes');
  expect(presentAttachmentEvent(dir,'agent',{...event,commandId:'other'})).toEqual({...event,commandId:'other'});
  expect(presentAttachmentEvent(dir,'agent',{...event,payload:{text:{type:'text',text:'different'}}})).toEqual({...event,payload:{text:{type:'text',text:'different'}}});
  expect(()=>prepareAttachmentPresentation(dir,'gen1','cmd',[a.id],'conflict',transport)).toThrow();
  prepareAttachmentPresentation(dir,'gen1','cmd',[a.id],text,transport);
 });
});
