import { it,expect } from 'vitest';
import { resultForChannel } from '../src/assistant-chat/owner-tool.js';
const hidden = { label:'PRIVATE', address:'PRIVATE@example', text:'PRIVATE', name:'PRIVATE', message:'PRIVATE', future:'PRIVATE' };
const envelope = {fleet_private_result:true,state:'succeeded',detailsInApp:true};
const rev = {revision:'r1'};
const time = {seq:2,at:1};
const profile = {id:'p1',active:true,health:'ok',exhausted:false};
const device = {id:'d1',createdAt:100,lastUsedAt:300};
const question = {card:'st_k123',revision:2,at:'2026-12-27T00:00:00Z'};

it('projects only technical fields for each sensitive action outside the verified App', () => {
  const project=(action:string,data:object)=>resultForChannel(action,{state:'succeeded',...hidden,...data});
  const privacy={...rev,scope:'ap_123',instance:'i1',unread:2};
  expect(project('privacy.get',{...privacy,firstUnread:{...time,...hidden},questions:[{...question,...hidden}]}))
    .toEqual({...envelope,...privacy,firstUnread:time,questions:[question]});
  expect(project('chat.inspect',{messages:[hidden]})).toEqual(envelope);
  expect(project('contact.list',{sender:hidden.address,generation:1,more:false,contacts:[hidden]}))
    .toEqual({...envelope,generation:1,more:false,count:1});
  expect(project('devices',{activeDeviceIds:['d1'],devices:[{...device,...hidden}]}))
    .toEqual({...envelope,activeDeviceIds:['d1'],devices:[device]});
  expect(project('profiles',{providers:[{...hidden,provider:'codex',profiles:[{...profile,...hidden}]}]}))
    .toEqual({...envelope,providers:[{provider:'codex',profiles:[profile]}]});
  expect(project('topology.preview',{previewHash:'h1',agent:hidden,links:['PRIVATE'],schedule:hidden}))
    .toEqual({...envelope,previewHash:'h1'});
  const channel={primaryRevision:'p1',deliveryRevision:'d1'};
  expect(project('telegram.get',{...channel,primary:'PRIVATE',delivery:'PRIVATE',bots:[{...hidden,...rev,
    username:'PRIVATE',chats:[{...hidden,...rev,route:'PRIVATE',target:hidden}]}]}))
    .toEqual({...envelope,...channel,bots:[{...rev,chats:[rev]}]});
  for (const action of ['login.status','setup.status']) {
    expect(project(action,{...rev,code:'pending'})).toEqual({...envelope,...rev,code:'pending'});
    expect(project(action,{state:'rejected',code:'forbidden',reason:'device_required',activeDeviceIds:['d1']}))
      .toMatchObject({state:'rejected',code:'forbidden',reason:'device_required',activeDeviceIds:['d1'],
        message:expect.stringContaining('deviceId')});
    expect(JSON.stringify(project(action,{revision:hidden.address,code:'private text'}))).not.toMatch(/PRIVATE|private text/);
  }
});
