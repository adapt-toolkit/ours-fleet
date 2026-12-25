import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { mkdirSync, readFileSync, readSync, fstatSync, rmSync, writeFileSync, openSync, fsyncSync, closeSync, constants } from 'node:fs';
import { stateRoot } from '../paths.js';
import type { FileDeliveryInput } from '../file-delivery/types.js';
import { MAX_FILE_BYTES } from '../file-delivery/reader.js';
import { fenced, type ChatBinding } from './binding.js';
import { openChat, type ChatStore } from './store.js';
import type { ChatFile, Command } from './types.js';

export function filePath(s:ChatStore,id:string){
 if(!/^[a-f0-9-]{36}$/.test(id))throw Error('invalid_file');
 return join(dirname(s.path),'files',id);
}
export function sweepFiles(s:ChatStore,now=Date.now()){
 s.transaction(()=>{
  for(const row of s.db.prepare('SELECT id FROM files WHERE ref IS NULL AND created<?').all(now-86400000)){
   rmSync(filePath(s,String(row.id)),{force:true});
   s.db.prepare('DELETE FROM files WHERE id=?').run(row.id);
  }
 });
}
export function stageBytes(s:ChatStore,scope:string,side:Command['side'],name:string,mime:string,bytes:Buffer):ChatFile{
 if(bytes.length>MAX_FILE_BYTES)throw Error('invalid_file_size');
 if(!name||name==='.'||name==='..'||Buffer.byteLength(name)>240||/[\/\\\x00-\x1f]/.test(name)
   ||mime.length>200||!/^[-A-Za-z0-9.+_]+\/[-A-Za-z0-9.+_]+$/.test(mime))throw Error('invalid_file');
 sweepFiles(s);
 const id=randomUUID(), path=filePath(s,id),size=bytes.length,sha256=createHash('sha256').update(bytes).digest('hex');
 mkdirSync(dirname(path),{recursive:true,mode:0o700});
 s.transaction(()=>{
  const used=Number(s.db.prepare('SELECT sum(size) AS n FROM files WHERE scope=? AND removed=0').get(scope)!.n);
  if(used+size>200*1024*1024)throw Error('file_quota_exceeded');
  s.db.prepare('INSERT INTO files(id,scope,side,name,mime,size,sha256,created) VALUES(?,?,?,?,?,?,?,?)')
    .run(id,scope,side,name,mime,size,sha256,Date.now());
 });
 try {
  writeFileSync(path,bytes,{mode:0o400,flag:'wx',flush:true});
  const fd=openSync(dirname(path),'r');try{fsyncSync(fd)}finally{closeSync(fd)}
  s.db.prepare('UPDATE files SET ready=1 WHERE id=?').run(id);
  return {id,name,mime,size,sha256};
 }catch(error){
  rmSync(path,{force:true});s.db.prepare('DELETE FROM files WHERE id=?').run(id);throw error;
 }
}
// APP1's TIFF offsets are relative to its own payload. Read only the
// primary directory's orientation, never thumbnails, nested pointers or GPS.
function exifOrientation(tiff:Buffer):number | undefined {
 if(tiff.length<8)return;
 const order=tiff.toString('latin1',0,2);
 if(order!=='II'&&order!=='MM')return;
 const short=(at:number)=>order==='II'?tiff.readUInt16LE(at):tiff.readUInt16BE(at);
 const long=(at:number)=>order==='II'?tiff.readUInt32LE(at):tiff.readUInt32BE(at);
 if(short(2)!==42)return;
 const first=long(4);
 if(first<8||first+2>tiff.length)return;
 const count=short(first);
 if(first+2+count*12>tiff.length)return;
 for(let n=0;n<count;n++){
  const entry=first+2+n*12;
  if(short(entry)!==0x0112)continue;
  if(short(entry+2)!==3||long(entry+4)!==1)return;
  const orientation=short(entry+8);
  return orientation>=1&&orientation<=8?orientation:undefined;
 }
 return 1;
}

// Record a layout hint once when attaching the staged file. Never decode images
// or walk historical files during pagination. The hint does not authorize preview.
function imageRatio(s:ChatStore, file:ChatFile):number | undefined {
 if(!file.mime.startsWith('image/')&&!/\.(png|jpe?g|gif)$/i.test(file.name))return;
 let fd:number|undefined;
 try {
  fd=openSync(filePath(s,file.id),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.size!==file.size)return;
  const buf=Buffer.alloc(Math.min(file.size,32768));
  const b=buf.subarray(0,readSync(fd,buf,0,buf.length,0));
  const ratio=(w:number,h:number)=> w>0&&h>0&&w<=100000&&h<=100000?w/h:undefined;
  if(b.length>=24 && b.toString('hex',0,16)==='89504e470d0a1a0a0000000d49484452')
   return ratio(b.readUInt32BE(16),b.readUInt32BE(20));
  if(b.length>=10 && /^GIF8[79]a$/.test(b.toString('latin1',0,6)))
   return ratio(b.readUInt16LE(6),b.readUInt16LE(8));
  if(b[0]!==0xff||b[1]!==0xd8)return;
  // JPEG segments up to the first frame header. Stop before compressed data.
  let rotate=false;
  for(let i=2;i+4<=b.length;){
   if(b[i++]!==0xff)return;
   while(b[i]===0xff)i++;
   const marker=b[i++];
   if(i+2>b.length||marker===0xda||marker===0xd9)return;
   const length=b.readUInt16BE(i);
   if(length<2||i+length>b.length)return;
   if(marker===0xe1&&length>=8&&b.toString('hex',i+2,i+8)==='457869660000'){
    const orientation=exifOrientation(b.subarray(i+8,i+length));
    if(!orientation)return;
    rotate=orientation>=5;
   }
   if([0xc0,0xc1,0xc2].includes(marker)&&length>=8){
    const width=b.readUInt16BE(i+5),height=b.readUInt16BE(i+3);
    return rotate?ratio(height,width):ratio(width,height);
   }
   i+=length;
  }
 }catch{/* Unavailable dimensions leave a stable fallback frame. */}
 finally{if(fd!==undefined)closeSync(fd)}
}

export function staged(s:ChatStore,scope:string,side:Command['side'],ids:string[]):ChatFile[]{
 if(!Array.isArray(ids)||ids.length>10||new Set(ids).size!==ids.length)throw Error('invalid_files');
 return ids.map(id=>{
  if(typeof id!=='string')throw Error('invalid_file');
  const f=s.db.prepare('SELECT id,name,mime,size,sha256 FROM files WHERE scope=? AND side=? AND id=? AND ready=1').get(scope,side,id);
  if(!f)throw Error('file_not_found');
  const file=f as unknown as ChatFile;
  const aspectRatio=imageRatio(s,file);
  return aspectRatio ? {...file,aspectRatio} : file;
 });
}
export function linkFiles(s:ChatStore,scope:string,files:ChatFile[],ref:string){
 for(const f of files){
  if(!s.db.prepare('UPDATE files SET ref=? WHERE id=? AND scope=? AND removed=0 AND (ref IS NULL OR ref=?) AND ready=1')
   .run(ref,f.id,scope,ref).changes)throw Error('file_unavailable');
 }
}
export function loadFile(s:ChatStore,scope:string,ref:string,id:string){
 const f=s.db.prepare('SELECT name,mime,size,sha256 FROM files WHERE scope=? AND ref=? AND id=? AND removed=0 AND ready=1').get(scope,ref,id);
 if(!f)throw Error('file_not_found');
 const fd=openSync(filePath(s,id),constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const bytes=readFileSync(fd);
  if(bytes.length!==f.size||createHash('sha256').update(bytes).digest('hex')!==f.sha256)throw Error('file_corrupt');
  return {bytes,name:String(f.name),mime:String(f.mime)};
 }finally{closeSync(fd)}
}
export function removeFile(s:ChatStore,scope:string,ref:string,id:string){
 s.transaction(()=>{
  const message=s.db.prepare('SELECT files,delivery FROM entries WHERE scope=? AND id=?').get(scope,ref);
  if(!message)throw Error('not_found');
  if(['saved','accepted','working'].includes(String(message.delivery)))throw Error('delivery_pending');
  if(!s.db.prepare('UPDATE files SET removed=1 WHERE scope=? AND ref=? AND id=?').run(scope,ref,id).changes)throw Error('file_not_found');
  const files=(JSON.parse(String(message.files)) as ChatFile[]).map(f=>f.id===id?{...f,removed:true}:f);
  s.db.prepare('UPDATE entries SET files=? WHERE id=?').run(JSON.stringify(files),ref);
  s.changed(scope,ref);
 });
 rmSync(filePath(s,id),{force:true});
}
interface Source {size:number;path:string;body:ReadableStream<Uint8Array>;close():Promise<void>}
export async function stageFromBridge(binding:ChatBinding,input:FileDeliveryInput,read:()=>Promise<Source>,privatePaths:readonly string[]){
 const source=await read();
 try{
  if(privatePaths.some(p=>source.path===resolve(p)||source.path.startsWith(resolve(p)+'/')))throw Error('PRIVATE_STATE_CANNOT_BE_SENT');
  if(!Number.isSafeInteger(source.size)||source.size<0||source.size>MAX_FILE_BYTES)throw Error('invalid_file_size');
  const reader=source.body.getReader(),bytes=Buffer.alloc(source.size);
  let offset=0;
  for(;;){
   const part=await reader.read();if(part.done)break;
   if(offset+part.value.length>source.size)throw Error('SOURCE_SIZE_CHANGED');
   bytes.set(part.value,offset);offset+=part.value.length;
  }
  if(offset!==source.size)throw Error('SOURCE_SIZE_CHANGED');
  return fenced(binding,()=>{
   const s=openChat(stateRoot());
   try{return stageBytes(s,binding.scope,'assistant',input.filename??basename(input.path),input.mime??'application/octet-stream',bytes)}
   finally{s.close()}
  });
 }finally{await source.close()}
}
