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

const BOUND=`Bound to "claude-session-identity" (${'D'.repeat(64)}) \u2014 role "x" under root "human".`;
const READ={id:'11111111-1111-4111-8111-111111111111',tool:'list_contacts',arguments:{format:'json'},expect:{name:'claude-session-identity',cid:'D'.repeat(64)}};
it('answers one App read off the pulse, on the session\'s own MCP, with current_identity checked first and after',async()=>{
  const replies:any[]=[{read:READ},{read:{...READ,id:'22222222-2222-4222-8222-222222222222'}},{},{}];
  const calls:string[]=[];let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  const p=await plugin(async()=>({exitCode:0,stdout:JSON.stringify(replies.shift()??{})}),async(_server:string,tool:string)=>{calls.push(tool);if(tool==='list_contacts')await gate;return {content:[{type:'text',text:tool==='current_identity'?BOUND:'{"contacts":[]}'}],isError:false};});
  await p.tick();
  // The pulse is not held by a slow read, and it advertises that it cannot take another one.
  await p.tick();
  expect(JSON.parse(p.$.process.run.mock.calls[1][1].stdin).canRead).toBe(false);
  release();await new Promise(r=>setTimeout(r,10));
  expect(calls).toEqual(['current_identity','list_contacts','current_identity']);
  const answer=p.$.process.run.mock.calls.map((c:any)=>JSON.parse(c[1].stdin)).find((x:any)=>x.reads);
  expect(answer.reads).toEqual([{id:READ.id,value:{before:BOUND,result:{isError:false,content:[{type:'text',text:'{"contacts":[]}'}]},after:BOUND}}]);
  expect(p.logs).toEqual([]);
});

it('does not run the read when current_identity no longer shows the participant',async()=>{
  const replies:any[]=[{read:READ},{}];const calls:string[]=[];
  const p=await plugin(async()=>({exitCode:0,stdout:JSON.stringify(replies.shift()??{})}),async(_server:string,tool:string)=>{calls.push(tool);return {content:[{type:'text',text:'No identity bound to this session. Call choose_identity (or create_identity) first.'}]};});
  await p.tick();await new Promise(r=>setTimeout(r,10));
  expect(calls).toEqual(['current_identity']);
  const answer=p.$.process.run.mock.calls.map((c:any)=>JSON.parse(c[1].stdin)).find((x:any)=>x.reads);
  expect(answer.reads[0].value.result).toEqual({isError:true,content:[]});
});

it('a failed or oversized App read fails only that request and never stops the session\'s pulse',async()=>{
  const big='x'.repeat(1024*1024);
  const replies:any[]=[{read:READ},{},{},{}];const sent:any[]=[];
  const p=await plugin(async(_argv:string[],{stdin}:{stdin:string})=>{const body=JSON.parse(stdin);sent.push(body);
      if(body.reads&&stdin.length>1024*1024)return {exitCode:1,stdout:'',stderr:'Claude bridge payload too large'};
      return {exitCode:0,stdout:JSON.stringify(body.reads?{}:replies.shift()??{})};},
    async(_server:string,tool:string)=>({content:[{type:'text',text:tool==='current_identity'?BOUND:big}],isError:false}));
  await p.tick();await new Promise(r=>setTimeout(r,20));
  const answers=sent.filter(x=>x.reads);
  expect(answers).toHaveLength(1);
  expect(answers[0].reads[0].value.result).toEqual({isError:true,content:[{type:'text',text:'the result is too large to hand to Fleet; request a smaller history page'}]});
  await p.tick();await p.tick();
  expect(p.logs).toEqual([]);
  expect(sent.filter(x=>!x.reads).length).toBe(3);
});
