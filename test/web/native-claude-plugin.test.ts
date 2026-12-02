import {expect,it,vi} from 'vitest';

// Drives the packaged Claude mod with a synthetic `$`; no Claude process or Fleet bridge runs.
async function plugin(run:(argv:string[],options:{stdin:string})=>Promise<{exitCode:number;stdout:string;stderr?:string}>,
  mcp=async()=>({content:[{type:'text',text:'No identity bound to this session. Call choose_identity (or create_identity) first.'}]})){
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
