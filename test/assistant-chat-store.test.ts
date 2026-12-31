import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRequire } from 'node:module';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
import { mkdtempSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { staged, stageBytes } from '../src/assistant-chat/files.js';
import { openChat, type ChatStore } from '../src/assistant-chat/store.js';

let root:string, db:ChatStore;
const scope='scope1', msg={side:'assistant' as const,key:'op',text:'Hi'};
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),'chat-'));db=openChat(root)});
afterEach(()=>{db.close();rmSync(root,{recursive:true,force:true})});

it('recovers the same receipt and frozen push across connections and restart',()=>{
 const first=db.commit(scope,msg);
 const other=openChat(root);
 try{expect(other.commit(scope,msg)).toEqual(first)}finally{other.close()}
 db.close();db=openChat(root);
 expect(db.commit(scope,msg)).toEqual(first);
 expect(db.page(scope,{}).items.map(x=>x.text)).toEqual(['Hi']);
 expect(db.page('scope2',{}).items).toHaveLength(0);
 expect(db.pending(scope,'push')).toMatchObject([{id:first.message_id,payload:{eventId:'assistant:'+first.message_id,delivery:'push-only',body:'New message'}}]);
 expect(()=>db.commit(scope,{...msg,text:'oops'})).toThrow(/conflict/);
 expect(()=>db.commit(scope,{...msg,files:[{id:'a',sha256:'changed',size:4,name:'a',mime:'text/plain'}]})).toThrow(/conflict/);
 expect(statSync(db.path).mode&0o777).toBe(0o600);
});
it('rolls back both message and receipt if outbox insert fails',()=>{
 const raw=new DatabaseSync(db.path);
 raw.exec("CREATE TRIGGER stop BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'disk error'); END");
 expect(()=>db.commit(scope,msg)).toThrow(/disk error/);
 expect(db.page(scope,{}).items).toHaveLength(0);
 raw.exec('DROP TRIGGER stop');raw.close();
 expect(db.commit(scope,msg).seq).toBe(1);
});
it('pages and acknowledges only visible ids without crossing scope',()=>{
 const ids=Array.from({length:110},(_,i)=>db.commit(scope,{...msg,key:String(i)}).message_id);
 const page=db.page(scope,{});
 expect(page.items).toHaveLength(50);
 expect(db.page(scope,{before:page.nextBefore}).items[0].seq).toBe(11);
 expect(db.page(scope,{around:ids[1]}).items.some(m=>m.id===ids[1])).toBe(true);
 expect(()=>db.page('other',{around:ids[1]})).toThrow(/not_found/);
 db.seen(scope,[ids[3]]);
 expect(db.summary(scope).unread).toBe(109);
 expect(db.changes(scope,page.cursor).items.map(x=>x.id)).toEqual([ids[3]]);
 const raw=new DatabaseSync(db.path);
 for(const sql of ["SELECT seq FROM entries WHERE scope='a' AND id='b'","SELECT id FROM jobs WHERE scope='a' AND kind='push' AND due<=1 ORDER BY due LIMIT 1"])
 expect(raw.prepare('EXPLAIN QUERY PLAN '+sql).all().some(x=>String(x.detail).includes('SEARCH'))).toBe(true);
 raw.close();
});
it('backs up a consistent snapshot, including the pending outbox',()=>{
 db.commit(scope,msg);
 const path=join(root,'backup.db');
 db.backup(path);
 const raw=new DatabaseSync(path);
 expect(raw.prepare('select count(*) as n from jobs').get().n).toBe(1);
 raw.close();
});
it('does not bootstrap over a future version or lost history',()=>{
 const path=db.path;db.close();
 const raw=new DatabaseSync(path);raw.exec('PRAGMA user_version=42');raw.close();
 expect(()=>openChat(root)).toThrow(/version/);
 unlinkSync(path);
 expect(()=>openChat(root)).toThrow(/missing/);
});

it('persists a bounded image header ratio on both sides without reopening files on history reads',()=>{
 for(const [side,hex,expected] of [
  ['owner','89504e470d0a1a0a0000000d494844520000040000000200',2],
  ['assistant','ffd8ffe0000400aaffc0000b080100030001011100',3],
  ['owner','ffd8ffe0ffff00aaffc0000b080100030001011100',undefined],
  ['assistant','89504e470d0a1a0a0000000d494844520000000100000000',undefined],
 ] as const){
  const f=stageBytes(db,scope,side,'photo.png','application/octet-stream',Buffer.from(hex,'hex'));
  const files=staged(db,scope,side,[f.id]);
  expect(files[0].aspectRatio).toBe(expected);
  db.commit(scope,{...msg,side,files,key:f.id});
  expect(db.page(scope,{}).items.at(-1)?.files[0].aspectRatio).toBe(expected);
 }
});

it.each(['II','MM'])('honours the first EXIF orientation in a %s JPEG without following invalid offsets',order=>{
 const fixture=(orientation:number,offset=8)=>{
  const tiff=Buffer.alloc(26);
  const little=order==='II';
  const short=(at:number,n:number)=>little?tiff.writeUInt16LE(n,at):tiff.writeUInt16BE(n,at);
  const long=(at:number,n:number)=>little?tiff.writeUInt32LE(n,at):tiff.writeUInt32BE(n,at);
  tiff.write(order);short(2,42);long(4,offset);short(8,1);
  short(10,0x112);short(12,3);long(14,1);short(18,orientation);
  const data=Buffer.concat([Buffer.from('ffd8ffe10022457869660000','hex'),tiff,
   Buffer.from('ffc0000b080bb80fa001011100','hex')]);
  const item=stageBytes(db,scope,'owner','phone.jpeg','image/jpeg',data);
  return staged(db,scope,'owner',[item.id])[0].aspectRatio;
 };
 for(let i=1;i<=8;i++)expect(fixture(i)).toBe(i<5?4/3:3/4);
 expect(fixture(6,0xfffffff0)).toBeUndefined();
 expect(fixture(9)).toBeUndefined();
});
