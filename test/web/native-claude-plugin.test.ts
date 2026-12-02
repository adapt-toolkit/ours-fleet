import {expect,it,vi} from 'vitest';

// Drives the packaged Claude mod with a synthetic `$`; no Claude process or Fleet bridge runs.
async function plugin(run:(argv:string[],options:{stdin:string})=>Promise<{exitCode:number;stdout:string;stderr?:string}>,
  mcp:(...args:any[])=>Promise<any>=async()=>({content:[{type:'text',text:'No identity bound to this session. Call choose_identity (or create_identity) first.'}]})){
  vi.resetModules();
  const {register}=await import('../../contrib/claude-native/hooks/register.js' as string);
  let tick:(()=>Promise<void>)|undefined;
  const logs:string[]=[];
  const $={
    clock:{every:(_ms:number,f:()=>Promise<void>)=>{tick=f;}},
    session:{id:async()=>'6c28988d-2921-436b-904d-a6213861bae4',info:async()=>({transcriptPath:'/synthetic',state:{status:'idle'}}),messages:async()=>[]},
    process:{run:vi.fn(run)},mcp:{call:vi.fn(mcp)},prompt:{submit:vi.fn()},ui:{log:(line:string)=>{logs.push(line);}},
  };
  register((event:string,handler:any)=>{if(event==='session.start')handler($,{isInteractive:true},()=>undefined);});
  return {$,logs,tick:()=>tick!()};
}

it.each([
  ['a nonzero bridge exit',async()=>({exitCode:1,stdout:'',stderr:'trace\nError: daemon unreachable'}),/the Fleet bridge failed \(Error: daemon unreachable\)/],
  ['a bridge that cannot run',async()=>{throw Error('spawn ours-fleet ENOENT');},/the Fleet bridge could not run \(spawn ours-fleet ENOENT\)/],
  ['an unreadable reply',async()=>({exitCode:0,stdout:'not json'}),/unreadable reply/],
])('stops the pulse at %s, shows the action once and never runs the bridge again',async(_label,run,message)=>{
  const p=await plugin(run as any);
  await p.tick();await p.tick();await p.tick();
  expect(p.$.process.run).toHaveBeenCalledTimes(1);
  expect(p.logs).toHaveLength(1);
  expect(p.logs[0]).toMatch(message);
  expect(p.logs[0]).toMatch(/Fleet will not retry; fix the cause, then restart or resume this Claude session/);
});

it('reads the identity through the session\'s own MCP only when the bridge asks, and keeps idle observation going',async()=>{
  const replies=[{identity:'required'},{},{},{}];
  const p=await plugin(async()=>({exitCode:0,stdout:JSON.stringify(replies.shift()??{})}));
  await p.tick();await p.tick();await p.tick();
  expect(p.$.mcp.call).toHaveBeenCalledTimes(1);
  expect(p.$.mcp.call).toHaveBeenCalledWith('plugin:ours.network:ours','current_identity',{});
  const second=JSON.parse(p.$.process.run.mock.calls[1][1].stdin);
  expect(second.identity).toEqual({text:'No identity bound to this session. Call choose_identity (or create_identity) first.'});
  expect(p.$.process.run).toHaveBeenCalledTimes(4);
  expect(p.logs).toEqual([]);
});

it('answers an App read on the session\'s own MCP with current_identity around it, then returns to idle observation',async()=>{
  const replies:any[]=[{reads:[{id:'11111111-1111-4111-8111-111111111111',tool:'list_contacts',arguments:{}},{id:'x',tool:'send_message',arguments:{}}]},{},{}];
  const calls:string[]=[];
  const p=await plugin(async()=>({exitCode:0,stdout:JSON.stringify(replies.shift()??{})}),async(_server:string,tool:string)=>{calls.push(tool);return {content:[{type:'text',text:tool}],isError:false};});
  await p.tick();
  expect(calls).toEqual(['current_identity','list_contacts','current_identity']);
  const sent=JSON.parse(p.$.process.run.mock.calls[1][1].stdin);
  expect(sent.reads).toEqual([{id:'11111111-1111-4111-8111-111111111111',value:{before:'current_identity',result:{isError:false,content:[{type:'text',text:'list_contacts'}]},after:'current_identity'}}]);
  await p.tick();
  expect(p.logs).toEqual([]);
});
