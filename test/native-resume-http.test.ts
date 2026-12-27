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
  const service=new NativeSessionService({sample:{list,resume,receipt}});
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
  const {savedSessionService}=await import('../src/harness/native-lifecycle.js');
  const catalogue={active:vi.fn(async()=>[]),inactive:vi.fn(async()=>[]),transcript:vi.fn(async()=>[])};
  const claude={start:vi.fn(),receipt:vi.fn()};
  const codex={inactive:vi.fn(async()=>[]),start:vi.fn(),receipt:vi.fn()};
  const service=savedSessionService(catalogue as never,claude as never,codex as never);
  const guard=vi.fn();
  await service.list('claude',{});
  expect(catalogue.active).toHaveBeenCalledOnce();
  await service.list('claude',{state:'inactive',cursor:'next'});
  expect(catalogue.inactive).toHaveBeenCalledWith(50,'next');
  await service.list('codex',{});
  expect(codex.inactive).toHaveBeenCalledWith(50);
  await expect(service.list('codex',{state:'active'})).rejects.toMatchObject({code:'invalid_request'});
  await expect(service.list('claude',{state:'inactive',limit:'101'})).rejects.toMatchObject({code:'invalid_request'});
  await service.transcript('claude','N','99');
  expect(catalogue.transcript).toHaveBeenCalledWith('N',99);
  expect(()=>service.transcript('codex','N')).toThrow(/unavailable/);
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
