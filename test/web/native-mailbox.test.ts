import {expect,it,vi,afterEach} from 'vitest';
vi.mock('../../src/client-profile.js',()=>({readClientProfile:()=>({serverUrl:'http://localhost:3050',credentialPath:'test'})}));
vi.mock('@ours.network/sdk/connector',()=>({readPrivateFile:()=>Buffer.from('test')}));
import {NativeHumanMailbox} from '../../src/application/native-mailbox.js';
const cid='a'.repeat(64),root='b'.repeat(64);
afterEach(()=>vi.unstubAllGlobals());
const response=(body:unknown)=>({ok:true,json:async()=>body});
it('imports chronological pages without reversing messages within each page',async()=>{
 let pages=0;
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.endsWith('/identity')?response({cid:root}):url.endsWith('/contacts')?response({contacts:[]}):response({contact:cid,messages:(++pages===1?['3','4']:['1','2']).map(wire_id=>({wire_id,dir:'in',peer_cid:cid,text:wire_id})),hasMore:pages===1,nextBefore:'3'})));
 expect((await new NativeHumanMailbox(cid,root).history()).map(m=>m.wire_id)).toEqual(['1','2','3','4']);
});
it('does not send if membership is withdrawn during identity verification',async()=>{
 let connected=true;const fetcher=vi.fn(async(url:string)=>{if(url.endsWith('/identity'))return response({cid:root});connected=false;return response({contacts:[]});});vi.stubGlobal('fetch',fetcher);
 const mailbox=new NativeHumanMailbox(cid,root,()=>{if(!connected)throw Error('withdrawn');});
 await expect(mailbox.send('hello')).rejects.toThrow('withdrawn');expect(fetcher).toHaveBeenCalledTimes(2);
});
it('rejects a different Human and ambiguous legacy name resolution',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>response({cid:'c'.repeat(64)})));
 await expect(new NativeHumanMailbox(cid,root).send('hello')).rejects.toMatchObject({code:'forbidden'});
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.endsWith('/identity')?response({cid:root}):response({contacts:[{name:cid,container_id:'c'.repeat(64)}]})));
 await expect(new NativeHumanMailbox(cid,root).history()).rejects.toMatchObject({code:'conflict'});
});
