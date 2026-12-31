import {it,expect,vi} from 'vitest';
import Fastify from 'fastify';
import {NativeSessionService} from '../src/application/native-session-service.js';
import {registerNativeSessionRoutes} from '../src/web/native-session-routes.js';
import {FleetError} from '../src/application/errors.js';

const path='/api/v1/native/sample/sessions';
function setup(){
  let valid=true;
  const row={id:'saved-one',requestId:'resume-1',state:'ready' as const,settled:true,roleId:'Example'};
  const list=vi.fn(async()=>({sessions:[]}));
  const resume=vi.fn(async({guard})=>{guard();return row});
  const receipt=vi.fn(()=>row);
  const service=new NativeSessionService({sample:{harness:'sample-cli',label:'Sample CLI',states:['inactive'],list,resume,receipt}});
  const app=Fastify();
  app.setErrorHandler((e,_,reply)=>reply.code(400).send({code:e.code}));
  const auth={authenticate:vi.fn(()=>({id:'s'})),sessionValid:()=>valid};
  registerNativeSessionRoutes(app,auth as never,service);
  return {app,auth,service,list,resume,receipt,row,revoke:()=>{valid=false}};
}

it('routes a new native driver through the same list, resume and receipt contract',async()=>{
  const {app,auth,service,list,resume,receipt,row}=setup();
  try{
    expect((await app.inject({url:path+'?state=inactive&limit=5'})).json()).toEqual({sessions:[]});
    expect(list).toHaveBeenCalledWith({state:'inactive',limit:'5'});
    const url=path+'/saved-one/resume';
    const response=await app.inject({method:'POST',url,payload:{requestId:row.requestId}});
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual(row);
    expect(auth.authenticate).toHaveBeenLastCalledWith(expect.anything(),true);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({id:row.id,requestId:row.requestId,guard:expect.any(Function)}));
    expect((await app.inject({url:url+'/'+row.requestId})).json()).toEqual(row);
    expect(receipt).toHaveBeenCalledWith(row.id,row.requestId);
    await expect(service.resume('sample',row.id,row.requestId,undefined,()=>{})).resolves.toEqual(row);
    expect(resume).toHaveBeenCalledTimes(2);
  }finally{await app.close()}
});
it('refuses an expired workspace session and never chooses another driver',async()=>{
  const {app,revoke,service,resume,row}=setup();
  try{
    revoke();
    const response=await app.inject({method:'POST',url:path+'/saved-one/resume',payload:{requestId:row.requestId}});
    expect(response.json().code).toBe('unauthorized');
    for(const id of ['absent','constructor','__proto__']){
      await expect(service.resume(id,row.id,row.requestId,undefined,()=>{})).rejects.toMatchObject({code:'capability_unavailable'});
    }
    expect(resume).not.toHaveBeenCalled();
  }finally{await app.close()}
});
it('keeps the existing HTTP status for a driver that cannot resume here',async()=>{
  const {app,resume,row}=setup();
  try{
    resume.mockRejectedValueOnce(new FleetError('capability_unavailable','Unavailable here'));
    const response=await app.inject({method:'POST',url:path+'/saved-one/resume',payload:{requestId:row.requestId}});
    expect(response.statusCode).toBe(422);
  }finally{await app.close()}
});

it('native-resume-replay retains both installed catalogues and their distinct native constraints',async()=>{
  const {codexDriver}=await import('../src/harness/codex-native-session.js');
  const catalogue={active:vi.fn(async()=>({sessions:[]})),inactive:vi.fn(async()=>({sessions:[]})),transcript:vi.fn(async()=>({messages:[]}))};
  const claude={start:vi.fn(),receipt:vi.fn()};
  const codex={active:vi.fn(async()=>({sessions:[]})),transcript:vi.fn(async()=>({messages:[]})),inactive:vi.fn(async()=>({sessions:[]})),start:vi.fn(),receipt:vi.fn()};
  const {claudeDriver}=await import('../src/harness/claude-native-session.js');
  const service=new NativeSessionService({claude:claudeDriver(catalogue as never,claude as never),codex:codexDriver(codex as never)});
  const guard=vi.fn();
  await service.list('claude',{});
  expect(catalogue.active).toHaveBeenCalledOnce();
  await service.list('claude',{state:'inactive',cursor:'next'});
  expect(catalogue.inactive).toHaveBeenCalledWith(50,'next');
  await service.list('codex',{});
  expect(codex.inactive).toHaveBeenCalledWith(50,undefined);
  await service.list('codex',{state:'active',cursor:'page-2'});
  expect(codex.active).toHaveBeenCalledWith(50,'page-2');
  await expect(service.list('codex',{state:'invalid'})).rejects.toMatchObject({code:'invalid_request'});
  await expect(service.list('claude',{state:'inactive',limit:'101'})).rejects.toMatchObject({code:'invalid_request'});
  await service.transcript('claude','N','99');
  expect(catalogue.transcript).toHaveBeenCalledWith('N',99);
  await service.transcript('codex','N');
  expect(codex.transcript).toHaveBeenCalledWith('N',200);
  await service.resume('claude','N','request-1','message',guard);
  expect(claude.start).toHaveBeenCalledWith('N','request-1','message',guard);
  await service.resume('codex','N','request-2',undefined,guard);
  expect(codex.start).toHaveBeenCalledWith('N','request-2',guard);
  service.receipt('codex','N','request-2');
  expect(codex.receipt).toHaveBeenCalledWith('N','request-2');
  expect(claude.receipt).not.toHaveBeenCalled();
});

it('passes only explicit confirmation for this activation to a native driver',async()=>{
  const {app,resume,row}=setup();
  try{
    for(const value of [true,'true',false,undefined]){
      const payload={requestId:row.requestId,confirmUnknownOwner:value};
      const response=await app.inject({method:'POST',url:path+'/saved-one/resume',payload});
      expect(response.statusCode).toBe(202);
      expect(resume).toHaveBeenLastCalledWith(expect.objectContaining({confirmUnknownOwner:value===true}));
    }
  }finally{await app.close()}
});

it('discovers a third driver and opens its history without activating or exposing its implementation', async () => {
  const app = Fastify();
  const auth = { authenticate: vi.fn(() => ({id:'browser'})), sessionValid: () => true };
  const id='external-001', roleId='NativeSample';
  const session={id,title:'Earlier work',updatedAt:'2026-12-27T00:00:00Z',state:'inactive' as const,input:'resume' as const};
  const receipt={id,roleId,requestId:'activation-1',state:'ready' as const,settled:true};
  let launches=0;
  const service = new NativeSessionService({ sample: {
    harness:'sample-cli',label: 'Sample CLI', states: ['inactive'],
    list: async ({cursor}) => cursor ? {sessions:[session]} : {sessions:[],nextCursor:'page-2'},
    detail: async () => ({session}),
    transcript: async () => ({messages:[{id:'m1',role:'user',text:'Previous prompt'}]}),
    resume: async ({guard}) => {guard();launches++;return receipt;},
    receipt: () => receipt,
  }});
  registerNativeSessionRoutes(app,auth as never,service);
  try {
    const discovery=await app.inject({url:'/api/v1/native/adapters'});
    expect(discovery.statusCode).toBe(200);
    expect(auth.authenticate).toHaveBeenCalledOnce();
    expect(discovery.json()).toEqual({adapters:[{
      key:'sample',harness:'sample-cli',label:'Sample CLI',states:['inactive'],detail:true,transcript:true,
    }]});
    expect((await app.inject({url:path+'?state=inactive'})).json().nextCursor).toBe('page-2');
    const page=(await app.inject({url:path+'?state=inactive&cursor=page-2'})).json();
    expect(page.sessions).toMatchObject([{...session,adapter:'sample',capabilities:{
      history:{available:true}, activate:{available:true}, input:{available:false}, interrupt:{available:false}, finish:{available:false}, permissions:{available:false},
    }}]);
    const url=path+'/'+id;
    expect((await app.inject({url})).json().session).toEqual(page.sessions[0]);
    expect((await app.inject({url:url+'/transcript'})).json().messages).toEqual([{id:'m1',role:'user',text:'Previous prompt'}]);
    expect(launches).toBe(0);
    const started=await app.inject({method:'POST',url:url+'/resume',payload:{requestId:'activation-1'}});
    expect(started.statusCode).toBe(202);
    expect(started.json()).toEqual(receipt);
    expect((await app.inject({url:url+'/resume/activation-1'})).json()).toEqual(receipt);
    expect(launches).toBe(1);
  } finally {await app.close();}
});

it('advertises only the live capabilities of the exact native session and role',async()=>{
  const session={id:'one',title:'Live',updatedAt:'now',state:'active' as const,input:'bridge' as const,roleId:'Role'};
  const live={name:'Role',nativeId:'one',harness:'sample',inputAvailable:false,interruptAvailable:true,finishAvailable:true,permissions:{available:true}};
  const service=new NativeSessionService({sample:{harness:'sample-cli',label:'Sample',states:['active'],
    list:async()=>({sessions:[session]}),resume:vi.fn(),receipt:vi.fn()}},()=>[live]);
  const read=async()=> (await service.list('sample',{})).sessions[0];
  expect(await read()).toMatchObject({capabilities:{input:{available:false,reason:{code:'input_unavailable'}},interrupt:{available:true},finish:{available:true},permissions:{available:true}}});
  live.nativeId='two';
  expect(await read()).toMatchObject({capabilities:{input:{available:false,reason:{code:'not_connected'}},interrupt:{available:false},finish:{available:false},permissions:{available:false}}});
});

it('passes unknown safe driver reasons through separately for the page and each unavailable action', async()=>{
 const page={code:'stream_delayed',message:'Some workspaces are syncing.'};
 const history={code:'cold_media',message:'Mount the volume to read this history.'};
 const activate={code:'updating',message:'Wait for the local installer to finish.'};
 const service=new NativeSessionService({sample:{harness:'sample-cli',label:'Sample CLI',states:['inactive'],
   list:async()=>({partial:true,reason:page,sessions:[{id:'sample1',title:'Work',updatedAt:'now',state:'inactive',input:'unavailable',unavailable:{history,activate}}]}),
   transcript:async()=>({messages:[]}),resume:vi.fn(),receipt:vi.fn()}});
 const result=await service.list('sample',{});
 expect(result.reason).toEqual(page);
 expect(result.sessions[0].capabilities.history).toEqual({available:false,reason:history});
 expect(result.sessions[0].capabilities.activate).toEqual({available:false,reason:activate});
 expect(result.sessions[0]).not.toHaveProperty('unavailable');
});

it('keeps the original inactive-only Codex page readable for old tabs and opts into all states with view=2',async()=>{
 const {codexDriver}=await import('../src/harness/codex-native-session.js');
 const rows=['inactive','unknown','elsewhere'].map(state=>({id:'thread-'+state,state,title:'Saved',updatedAt:'now',
   input:state==='elsewhere'?'unavailable':'resume',...(state==='unknown'?{confirmUnknownOwner:true}:{})}));
 const service=new NativeSessionService({codex:codexDriver({inactive:async()=>({sessions:rows})} as never)});
 const app=Fastify();
 registerNativeSessionRoutes(app,{authenticate:()=>({})} as never,service);
 const url='/api/v1/native/codex/sessions?state=inactive&limit=50';
 try{
   const before=(await app.inject({url})).json();
   expect(before.sessions.map((r:any)=>[r.id,r.state])).toEqual([['thread-inactive','inactive'],['thread-unknown','inactive']]);
   const after=(await app.inject({url:url+'&view=2'})).json();
   expect(after.sessions.map((r:any)=>r.state)).toEqual(['inactive','unknown','elsewhere']);
   expect(after.sessions[1].warning.message).toBeTruthy();
   expect(after.sessions[2].capabilities.activate.available).toBe(false);
 }finally{await app.close();}
});
