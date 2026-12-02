import {readPrivateFile} from '@ours.network/sdk/connector';
import {readClientProfile} from '../client-profile.js';
import {FleetError} from './errors.js';
import type {NativeMailbox,NativeMail} from './native-correspondence.js';

/** Uses the already configured Messenger Human. Does not bind or impersonate the native agent. */
export class NativeHumanMailbox implements NativeMailbox {
  constructor(private cid:string,private rootCid:string,private assertConnected:()=>void=()=>{}){}
  private transport(){
    const profile=readClientProfile();
    const base=profile.serverUrl.replace(/\/$/,'');
    const credential=readPrivateFile(profile.credentialPath,4096).toString('utf8').trim();
    return async (path:string,body?:unknown):Promise<any> => {
    const response=await fetch(`${base}/messenger/api${path}`,{
      method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(15_000),redirect:'error',
      headers:{'X-Ours-Api-Token':credential,Origin:new URL(base).origin,'X-Ours-Messenger-CSRF':'1',...(body===undefined?{}:{'Content-Type':'application/json'})},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),
    });
    if(!response.ok)throw new FleetError('backend_failure',`Local Messenger returned HTTP ${response.status}`);
    return response.json();
    };
  }
  private async verify(request:ReturnType<NativeHumanMailbox['transport']>){
    const identity=await request('/identity');
    if(identity.cid?.toUpperCase()!==this.rootCid.toUpperCase())throw new FleetError('forbidden','Messenger Human differs from native participation authorization');
    const directory=await request('/contacts');
    // Older Messenger versions resolve name-or-CID. Reject ambiguous addresses instead of reading another peer.
    if(!Array.isArray(directory.contacts)||directory.contacts.some((row:any)=>row.name===this.cid&&row.container_id?.toUpperCase()!==this.cid.toUpperCase()))
      throw new FleetError('conflict','Messenger cannot resolve this participant CID unambiguously');
  }
  async history():Promise<NativeMail[]>{
    const request=this.transport();
    this.assertConnected();
    await this.verify(request);
    const pages:NativeMail[][]=[];let before:string|undefined;
    for(let pageNo=0;pageNo<100;pageNo++){
      const page=await request(`/conversations/${encodeURIComponent(this.cid)}/page?limit=200${before?'&before='+encodeURIComponent(before):''}`);
      if(page.contact?.toUpperCase()!==this.cid.toUpperCase()||!Array.isArray(page.messages))throw new FleetError('backend_failure','Invalid Messenger correspondence response');
      const rows:NativeMail[]=[];
      for(const row of page.messages){
        if(row.peer_cid&&row.peer_cid.toUpperCase()!==this.cid.toUpperCase())throw new FleetError('conflict','Messenger history belongs to another peer');
        if(typeof row.wire_id==='string'&&row.wire_id&&['in','out'].includes(row.dir))rows.push({wire_id:row.wire_id,dir:row.dir,text:typeof row.text==='string'?row.text:'[Non-text Ours message]',date:row.date});
      }
      pages.unshift(rows);
      if(!page.hasMore){await this.verify(request);this.assertConnected();return pages.flat();}
      if(!page.nextBefore||page.nextBefore===before)throw new FleetError('backend_failure','Messenger history did not advance');
      before=page.nextBefore;
    }
    throw new FleetError('capability_unavailable','Native correspondence exceeds the bounded history import');
  }
  async send(text:string):Promise<{wire_id:string|null}>{
    const request=this.transport();
    this.assertConnected();
    await this.verify(request);
    this.assertConnected();
    const result=await request('/messages/send',{contact:this.cid,text});
    if(typeof result.wire_id!=='string'&&!(result.wire_id===null&&result.delivery==='introduced'))throw new FleetError('backend_failure','Messenger did not confirm mail acceptance');
    return {wire_id:result.wire_id};
  }
}
