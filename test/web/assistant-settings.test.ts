import { agentId } from '../fixtures/agent-id.mjs';
import '../../src/harness/codex.js';
import '../../src/harness/claude-code.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { offeredClaudeModels } from '../../src/harness/claude-models.js';
import { getAdapter } from '../../src/harness/registry.js';
import { bindAssistantSession } from '../../src/assistant-chat/session-binding.js';
import { agentAction } from '../../src/web/owner-agents.js';
import { executeOwner } from '../../src/web/owner-runner.js';
import { appOwner, OwnerTickets } from '../../src/application/owner-operations.js';
import { activateChat, chatConfig } from '../../src/assistant-chat/binding.js';
import { agentDir } from '../../src/paths.js';
import { generateSetup, publishSetup } from '../../src/init-wizard.js';
import { splitRootFor } from '../../src/config.js';
import { FleetError } from '../../src/application/errors.js';
import { subscriptionsRoot,updateSubscriptionState,readSubscriptionState,type SubscriptionProvider } from '../../src/subscriptions/store.js';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { SessionCatalog } from '../../src/application/session-catalog.js';
import { stringify } from 'yaml';
import { FleetConfigService } from '../../src/web/fleet-config-service.js';
import { acpSettings } from '../../src/harness/acp-settings.js';
import { settingsSnapshot } from '../../src/session/model-settings.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
let home:string, close:()=>Promise<void>;
afterEach(async()=>{
  await close?.();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(home,{recursive:true,force:true});
});
async function fixture(readOnly=false,afterSave?:()=>Promise<void>){
  home=mkdtempSync(join(tmpdir(),'assistant-selection-'));
  for(const key of ['HOME','OURS_FLEET_HOME'])vi.stubEnv(key,home);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  const configPath=join(home,'fleet.yaml'), dir=agentDir('Assistant');
  const brain={harness:'codex',session:'acp',model:'gpt-6.1-sol',effort:'medium'} as const;
  await publishSetup(configPath,generateSetup({assistantName: 'Max', subscriptions:['codex'],assignmentStrategy:'one-model',
    models:{development:brain,review:brain,coordination:brain},
    ...(readOnly?{assistantPermissions:{approval:'ask',filesystem:'workspace'}}:{})}));
  // Saved by an earlier release, which also offered read-only access.
  if(readOnly){
    const file=join(home,'fleet','agents','Assistant.yaml');
    writeFileSync(file,readFileSync(file,'utf8').replace(/filesystem: workspace/,'filesystem: read-only'));
  }
  const configuration=new FleetConfigService({configPath,catalog:new SessionCatalog({
    codexModels:()=>codexModels(),claudeModels:()=>claudeModels(),
  })});
  const runtime={role:'Assistant',dir,cid:agentId('Assistant') + '@'+'a'.repeat(64),generation:3,capability:'isolated',task:false};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  writeFileSync(join(dir,'.booted'),'previous');
  writeFileSync(join(dir,'.acp-session-id'),'private-backend-id');
  bindAssistantSession(dir,brain,'ready');
  const {scope:scopeToken}=activateChat(runtime);
  for(const harness of ['codex','claude-code'])
    vi.spyOn(getAdapter(harness),'checkPrereqs').mockResolvedValue({ok:true,checks:[]});
  const check=vi.fn(async()=>({health:{state:'ok'}}));
  const execute=vi.fn(async()=>({actionId:'restart-test',state:'accepted',detail:'private'}));
  const auth=new WebAuth(boundary.origin,boundary.host,Date.now,new TrustedDeviceStore(home));
  const live = {alive:true,backend:'acp',readiness:'idle',runningHarness:'codex',
    runtimeModel:{value:'gpt-6.1-sol'},reasoningEffort:{value:'medium'},lastError:'private'};
  const adapter = acpSettings([
    {category:'model',type:'select',id:'provider-model',currentValue:brain.model,
      options:[{value:brain.model},{value:'gpt-6.2-sol'}]},
    {category:'thought_level',type:'select',id:'provider-effort',currentValue:'medium',
      options:[{value:'medium'},{value:'high'}]},
  ],async()=>{throw Error('must never change a running personal session')});
  const configureModel = vi.fn(async()=>settingsSnapshot('session-one',adapter));
  const codexModels = vi.fn(async()=>({state:'known',models:[brain.model,'gpt-6.2-sol']}));
  const claudeModels=vi.fn(async()=>({state:'known',models:[{id:'claude-test',label:'Claude Test',efforts:['high']}]}));
  const describe = vi.fn(async()=>({snapshot:live,features:['model_settings_v1']}));
  const replaceBinding = () => {
    const next = {...runtime,cid:agentId('Assistant') + '@'+'b'.repeat(64)};
    writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(next));
    activateChat(next);
  };
  const server=await buildWebServer({
    audit:new AuditSink(join(home,'audit')), configuration,commands:{execute},
    codexModels,
    claudeModels,
    subscriptions:{check,list:async()=>(['codex','claude'] as const).map(provider=>({provider,activeProfileId:readSubscriptionState().providers[provider].activeProfileId}))},
    session:async()=>({configureModel,describe}),
  } as any,boundary,{auth});
  if(afterSave)server.app.addHook('preSerialization',async(req,reply,payload)=>{
    if(req.method==='POST' && req.url.endsWith('/settings') && reply.statusCode===200)
      await afterSave();
    return payload;
  });
  close=()=>server.app.close();
  const exchange=await server.app.inject({method:'POST',url:'/api/v1/auth/exchange',
    headers:{...boundary,authorization:'Bootstrap '+server.auth.bootstrapSecret}});
  const cookie=([] as string[]).concat(exchange.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; ');
  const headers={...boundary,cookie,'x-csrf-token':exchange.json().csrfToken as string};
  const url='/api/v1/assistant-chat/settings';
  const get=(suffix='')=>server.app.inject({method:'GET',url:url+suffix+'?scopeToken='+scopeToken,headers});
  const post=(payload:object,action='')=>server.app.inject({method:'POST',url:url+action,headers,payload:{scopeToken,...payload}});
  const initialConfig=configuration.read(true).revision;
  const revision=(await get()).json().revision;
  describe.mockClear();
  return {runtime,auth,describe,replaceBinding,initialConfig,configuration,get,post,revision,execute,check,brain,split:splitRootFor(configPath),live,adapter,configureModel,codexModels,claudeModels};
}
it('cancels a scoped pending replacement using only the opaque request token',async()=>{
  const {requestFreshSession}=await import('../../src/assistant-chat/session-binding.js');
  const {get,post,execute,brain}=await fixture();
  const expectedRequest=requestFreshSession(agentDir('Assistant'),brain);
  const state=await get();
  expect(state.json()).toMatchObject({pendingFresh:expectedRequest,fresh:true});
  const result=await post({confirmation:'Assistant',expectedRequest,actionId:'cancel-test'},'/cancel-fresh');
  expect(result.statusCode,result.body).toBe(202);
  expect(result.body).not.toContain('private');
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({roleId:'Assistant',action:'cancel_fresh',
    expectedRequest,confirmation:'Assistant',guard:expect.any(Function)}));
});
it.each(['permissions','adapter','circuit','private'])('limits restart failure diagnostics to verified categories (%s)',async startupFailure=>{
  const {post,execute,revision}=await fixture();
  execute.mockResolvedValueOnce({actionId:'restart-test',state:'failed',startupFailure,error:{message:'private'}} as never);
  const result=await post({confirmation:'Assistant',revision,actionId:'restart-test',fresh:false},'/restart');
  expect(result.json()).toEqual({actionId:'restart-test',state:'failed',...(startupFailure==='private'?{}:{startupFailure})});
});
it.each([{state:'succeeded',awaitingPermission:true},{state:'uncertain',supersededBy:'stop'}])('exposes safe restart context %j',async outcome=>{
  const {post,execute,revision}=await fixture();
  execute.mockResolvedValueOnce({actionId:'restart-test',...outcome,error:{message:'private'}} as never);
  const result=await post({confirmation:'Assistant',revision,actionId:'restart-test',fresh:false},'/restart');
  expect(result.json()).toEqual({actionId:'restart-test',...outcome});
});
it('leaves instructions pending while accepting a compatible restart',async()=>{
  const {get,post,execute,revision}=await fixture();
  const marker=join(agentDir('Assistant'),'.assistant-session-harness.json');
  writeFileSync(marker,JSON.stringify({...JSON.parse(readFileSync(marker,'utf8')),instructions:'previous'}));
  expect((await get()).json()).toMatchObject({fresh:false,instructionsPending:true});
  execute.mockResolvedValueOnce({actionId:'restart-test',state:'succeeded',applied:['model','private'],instructionsPending:true,detail:'private'} as never);
  const result=await post({confirmation:'Assistant',revision,actionId:'restart-test',fresh:false},'/restart');
  expect(result.statusCode,result.body).toBe(202);
  expect(result.json()).toEqual({actionId:'restart-test',state:'succeeded',applied:['model'],instructionsPending:true});
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({action:'restart_resume'}));
});
const other={harness:'claude-code',model:'claude-test',effort:'high'};
it('saves an isolated Assistant choice, reports actual runtime and can restart with the current revision and action ID',async()=>{
  const {configuration,get,post,revision,execute,split}=await fixture();
  const before=configuration.read(true).model;
  const shared=()=>readFileSync(join(split,'brains',(before.agents.Assistant.brain as any).ref+'.yaml'),'utf8');
  const bytes=shared();
  const res=await post({revision,...other});
  expect(res.statusCode,res.body).toBe(200);
  expect(execute).not.toHaveBeenCalled();
  const after=configuration.read(true).model;
  expect(after.agents.Assistant.brain).toEqual({inline:{...other,session:'acp'}});
  expect({...after,agents:{...after.agents,Assistant:before.agents.Assistant}}).toEqual(before);
  expect(shared()).toBe(bytes);
  const data=await get();
  expect(data.body).not.toContain('private');
  expect(data.json()).toMatchObject({running:{harness:'codex',model:'gpt-6.1-sol',effort:'medium'},saved:other,fresh:true});
  expect((await post({revision,...other})).statusCode).toBe(409);
  const request={revision:data.json().revision,actionId:'restart-test',fresh:true};
  expect((await post({...request,confirmation:'Different'},'/restart')).statusCode).toBe(400);
  const restart=await post(request,'/restart');
  expect(restart.statusCode,restart.body).toBe(202);
  expect(restart.body).not.toContain('private');
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({roleId:'Assistant',action:'restart_fresh'}));
});
it('rejects unsafe permissions, unavailable choices, stale scope and disconnected accounts',async()=>{
  const {configuration,post,revision,initialConfig,brain,check}=await fixture(true);
  for (const change of [other,{...brain,effort:'invalid'},{...brain,model:'other'},{...brain,scopeToken:'wrong'}])
    expect((await post({revision,...change})).statusCode).toBeGreaterThanOrEqual(400);
  check.mockResolvedValueOnce({health:{state:'signed_out'}});
  expect((await post({revision,...brain})).statusCode).toBeGreaterThanOrEqual(400);
  expect(configuration.read().revision).toBe(initialConfig);
  const result=await post({revision,...brain,effort:'high'});
  expect(result.statusCode,result.body).toBe(200);
  expect(result.json().fresh).toBe(false);
  for (const mode of ['pause','invalid']){
    vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT',mode);
    expect((await post({revision:result.json().revision,...brain})).statusCode).toBeGreaterThanOrEqual(400);
  }
});

it('can reset a saved inline Assistant effort to the harness default and set it again',async()=>{
  const {configuration,post,revision}=await fixture();
  const first=await post({revision,...other});
  expect(first.statusCode,first.body).toBe(200);
  const reset=await post({revision:first.json().revision,...other,effort:null});
  expect(reset.statusCode,reset.body).toBe(200);
  expect(reset.json().saved.effort).toBeNull();
  expect(configuration.read(true).model.agents.Assistant.brain).toEqual({
    inline:{harness:other.harness,model:other.model,session:'acp'},
  });
  const again=await post({revision:reset.json().revision,...other});
  expect(again.statusCode,again.body).toBe(200);
  expect(again.json().saved.effort).toBe('high');
});

it('scopes adapter settings to the selected personal agent and rejects stale or non-model changes',async()=>{
  const {get,post,execute}=await fixture();
  const path='/model-settings';
  const data=(await get(path)).json();
  expect(data.fields.map((f:any)=>f.kind)).toEqual(['model','effort']);
  expect(JSON.stringify(data)).not.toContain('private');
  const change={generation:data.generation,revision:data.revision,kind:'effort',value:'high'};
  expect((await post({change:{...change,kind:'mode'}},path)).statusCode).toBe(400);
  expect((await post({change},path)).json().fields[1].value).toBe('high');
  expect((await post({change},path)).json().error).toBe('stale');
  expect(execute).not.toHaveBeenCalled();
});

it('uses the live selection contract when plugin diagnostics fail and saves only for restart',async()=>{
  const {get,post,execute,configureModel,live,brain}=await fixture();
  const plugin=vi.mocked(getAdapter('codex').checkPrereqs);
  plugin.mockResolvedValue({ok:false,installed:true,checks:[{name:'ours plugin',ok:false,detail:'timeout'}]});
  const path='/model-settings';
  const report=(await get(path)).json();
  expect(report.fields.map((f:any)=>f.options.map((o:any)=>o.value))).toEqual([[brain.model,'gpt-6.2-sol'],['medium','high']]);
  expect(report.fields.every((f:any)=>f.scope==='agent'&&f.effect==='restart')).toBe(true);
  plugin.mockImplementation(()=>new Promise(()=>{}));
  const change={generation:report.generation,revision:report.revision,kind:'effort',value:'high'};
  expect((await post({change},path)).json().fields[1].value).toBe('high');
  const data=(await get()).json();
  expect(data.saved.effort).toBe('high');
  expect(data.running.effort).toBe('medium');
  expect(live.reasoningEffort.value).toBe('medium');
  expect(execute).not.toHaveBeenCalled();
  expect((await post({revision:data.revision,fresh:false,actionId:'restart-test',confirmation:'Assistant'},'/restart')).statusCode).toBe(202);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(plugin).not.toHaveBeenCalled();
  expect(configureModel.mock.calls.every(call=>call.at(0)===undefined)).toBe(true);
});
it('refuses stale revisions and unverified choices even while offline',async()=>{
  const {get,post,initialConfig,configuration,configureModel,adapter,live,codexModels}=await fixture();
  const path='/model-settings';
  const report=(await get(path)).json();
  const change={generation:report.generation,revision:report.revision,kind:'model',value:'gpt-6.2-sol'};
  configureModel.mockResolvedValueOnce(settingsSnapshot('replacement',adapter));
  expect((await post({change},path)).json().error).toBe('stale');
  codexModels.mockResolvedValue({state:'known',models:[]});
  expect((await post({change},path)).json().error).toBe('account_unavailable');
  live.alive=false;
  expect((await get(path)).json()).toMatchObject({profileState:'offline',error:'account_unavailable',
    fields:[{value:'gpt-6.1-sol',options:[]},{value:'medium',options:[]}]});
  expect(configuration.read().revision).toBe(initialConfig);
});

it('uses the guarded session control and its configured catalogue for a profile read',async()=>{
  const f=await fixture();
  expect((await f.get('/model-settings')).statusCode).toBe(200);
  expect(f.describe).toHaveBeenCalledTimes(1);
  expect(f.configureModel).toHaveBeenCalledWith(undefined,
    {codexModels:f.codexModels,claudeModels:f.claudeModels},expect.any(Function));
});
it.each(['describe','settings'])('stops profile discovery on a binding change during %s',async phase=>{
  const f=await fixture();
  if(phase==='describe') f.describe.mockImplementationOnce(async()=>{
    f.replaceBinding();
    return {snapshot:f.live,features:['model_settings_v1']};
  });
  else f.configureModel.mockImplementationOnce(async()=>{
    f.replaceBinding();
    return settingsSnapshot('session-one',f.adapter);
  });
  const result=await f.get('/model-settings');
  expect(result.statusCode).toBeGreaterThanOrEqual(400);
  if(phase==='describe') expect(f.configureModel).not.toHaveBeenCalled();
  expect(f.codexModels).not.toHaveBeenCalled();
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it.each(['describe','settings'])('preserves session access denial during %s instead of offering offline edits',async phase=>{
  const f=await fixture();
  const denied=new FleetError('forbidden','Session access revoked.');
  if(phase==='describe') f.describe.mockRejectedValueOnce(denied);
  else f.configureModel.mockRejectedValueOnce(denied);
  const response=await f.get('/model-settings');
  expect(response.statusCode).toBe(403);
  expect(f.codexModels).not.toHaveBeenCalled();
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it('charges one mutation per profile POST while still rechecking the browser session',async()=>{
  const f=await fixture();
  const report=await readFields(f);
  const authenticate=vi.spyOn(f.auth,'authenticate');
  const valid=vi.spyOn(f.auth,'sessionValid');
  const response=await saveField(f,'effort','high',report);
  expect(response.statusCode).toBe(200);
  expect(authenticate.mock.calls.filter(([,write])=>write)).toHaveLength(1);
  expect(valid.mock.calls.length).toBeGreaterThan(2);
});
it('refuses to publish a profile if the browser expires while checking the account',async()=>{
  const f=await fixture();
  const report=await readFields(f);
  f.check.mockImplementationOnce(async()=>{
    vi.spyOn(f.auth,'sessionValid').mockReturnValue(false);
    return {health:{state:'ok'}};
  });
  const result=await saveField(f,'effort','high',report);
  expect(result.statusCode).toBe(401);
  expect(result.json().error.details).toMatchObject({submitted:false,write:"not_written"});
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
async function selectAccount(provider:SubscriptionProvider='codex',id='private-second'){
  await updateSubscriptionState(state=>{
    const accounts=state.providers[provider];
    if(!accounts.profiles.some(p=>p.id===id))accounts.profiles.push({id,label:id,createdAt:''});
    accounts.activeProfileId=id;
  });
}
it.each(['switch','switch-back'])('account-change-race refuses old model and restart after %s with identical options',async mode=>{
  const f=await fixture();
  const prior=(await f.get()).json();
  const fields=await readFields(f);
  await selectAccount();
  if(mode==='switch-back')await selectAccount('codex','default');
  const current=await f.get();
  expect(current.body).not.toContain('private-second');
  expect((await saveField(f,'effort','high',fields)).json().error).toBe('stale');
  expect((await f.post({...f.brain,effort:'high',revision:prior.revision})).statusCode).toBe(409);
  expect((await f.post({confirmation:'Assistant',revision:prior.revision,actionId:'restart-test',fresh:false},'/restart')).statusCode).toBe(409);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.configuration.read().revision).toBe(f.initialConfig);
  const updated=await saveField(f,'effort','high',await readFields(f));
  expect(updated.statusCode,updated.body).toBe(200);
});
it('account-change-race also fences the destination account when changing harness',async()=>{
  const f=await fixture();
  const prior=(await f.get()).json();
  await selectAccount('claude');
  expect((await f.post({...other,revision:prior.revision})).statusCode).toBe(409);
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it('account-change-race rechecks inside the configuration publication guard',async()=>{
  const f=await fixture();
  const prior=(await f.get()).json();
  const write=f.configuration.write.bind(f.configuration);
  vi.spyOn(f.configuration,'write').mockImplementationOnce(async(...args)=>{
    await selectAccount();
    return write(...args);
  });
  const result=await f.post({...f.brain,revision:prior.revision,effort:'high'});
  expect(result.statusCode).toBe(409);
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it('account-change-race rechecks within queued restart admission',async()=>{
  const f=await fixture();
  const prior=(await f.get()).json();
  const request={confirmation:'Assistant',revision:prior.revision,actionId:'restart-test',fresh:false};
  expect((await f.post(request,'/restart')).statusCode).toBe(202);
  const [command]=f.execute.mock.calls.at(-1)! as unknown as [{guard:()=>void}];
  await selectAccount();
  expect(()=>command.guard()).toThrow(/Settings changed/);
});
it('account-change-race ignores a rename or an inactive profile added to the account list',async()=>{
  const f=await fixture();
  const prior=(await f.get()).json();
  await updateSubscriptionState(state=>{
    state.providers.codex.profiles[0].label='New label';
    state.providers.codex.profiles.push({id:'extra',label:'extra',createdAt:''});
  });
  const result=await f.post({...f.brain,revision:prior.revision,effort:'high'});
  expect(result.statusCode,result.body).toBe(200);
  expect(result.json().saved.effort).toBe('high');
});
it('account-change-race rejects an unreadable selection without disclosing the store path',async()=>{
  const f=await fixture();
  await selectAccount();
  writeFileSync(join(subscriptionsRoot(),'state.json'),'{');
  const response=await f.get();
  expect(response.statusCode).toBeGreaterThanOrEqual(400);
  expect(response.body).not.toContain(subscriptionsRoot());
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it('withholds the committed profile if the active account changes during serialization',async()=>{
  const f=await fixture(false,()=>selectAccount());
  const result=await f.post({...f.brain,revision:f.revision,effort:'high'});
  expect(result.statusCode).toBe(409);
  expect(result.json().error.details).toMatchObject({submitted:true,write:'written',response:'withheld'});
  expect(result.body).not.toContain(f.brain.model);
  expect((f.configuration.read(true).model.agents.Assistant.brain as any).inline.effort).toBe('high');
});
type Fixture=Awaited<ReturnType<typeof fixture>>;
const path='/model-settings';
const readFields=async(f:Fixture)=>(await f.get(path)).json();
const saveField=async(f:Fixture,kind:string,value:string,state:any)=>f.post({
  change:{generation:state.generation,revision:state.revision,kind,value},
},path);
async function claudeFixture(model?:string){
  const f=await fixture();
  const doc=f.configuration.read(true);
  doc.model.agents.Assistant.brain={inline:{harness:'claude-code',session:'acp',...(model?{model}:{}),effort:'high'}};
  // A pre-existing unpinned profile with an effort can be read but cannot be authored by the editor.
  if(!model)writeFileSync(join(f.split,'agents','Assistant.yaml'),stringify(doc.model.agents.Assistant));
  else await f.configuration.write(doc.revision,doc.model, () => {});
  Object.assign(f.live,{runningHarness:'claude-code',launchModel:model,runtimeModel:{value:'sonnet'}});
  const rows=[
    ['opus','claude-opus-5-6'],['fable','claude-fable-5-2'],['haiku','claude-haiku-5-5'],
    ['sonnet','claude-sonnet-5-6'],['claude-sonnet-5-5','claude-sonnet-5-5'],
    ['claude-haiku-4-5-20251001','claude-haiku-4-5-20251001'],
  ].map(([value,resolvedModel])=>({value,resolvedModel,displayName:resolvedModel,
    supportedEffortLevels:resolvedModel.includes('haiku-4')?[]:['medium','high']}));
  f.claudeModels.mockResolvedValue({state:'known',models:offeredClaudeModels(rows)});
  const live=acpSettings([
    {category:'model',type:'select',id:'m',currentValue:'sonnet',options:[...rows,{value:'unknown'},{value:'default'}]},
    {category:'thought_level',type:'select',id:'e',currentValue:'medium',options:[{value:'default'},{value:'medium'},{value:'high'}]},
  ],async()=>{throw Error('must never apply to live session')});
  f.configureModel.mockResolvedValue(settingsSnapshot('claude',live));
  return f;
}
it('offers exact account versions for aliases, including the path back to a previously selected model',async()=>{
  const f=await claudeFixture('claude-sonnet-5-6');
  const before=await readFields(f);
  const ids=before.fields[0].options.map((o:any)=>o.value);
  for(const id of ['claude-opus-5-6','claude-fable-5-2','claude-haiku-5-5','claude-sonnet-5-6'])
    expect(ids.filter((v:string)=>v===id)).toEqual([id]);
  for(const id of ['default','sonnet','opus','unknown'])expect(ids).not.toContain(id);
  expect((await saveField(f,'model','unknown',before)).json().error).toBe('unsupported');
  const older=await saveField(f,'model','claude-sonnet-5-5',before);
  expect(older.statusCode,older.body).toBe(200);
  expect(older.json().fields[0].value).toBe('claude-sonnet-5-5');
  const back=await saveField(f,'model','claude-sonnet-5-6',older.json());
  expect(back.statusCode,back.body).toBe(200);
  expect((await f.get()).json().saved).toMatchObject({model:'claude-sonnet-5-6',effort:'high'});
});
it('reports the live alias after a switch, never an old launch ID from the same family',async()=>{
  const f=await claudeFixture('claude-sonnet-5-5');
  expect((await f.get()).json().running.model).toBe('sonnet');
});
it.each(['claude-haiku-4-5-20251001','gpt-new-unlisted'])('announces and clears an incompatible saved effort on switch to %s',async id=>{
  const f=id.startsWith('claude')?await claudeFixture('claude-sonnet-5-6'):await fixture();
  if(id.startsWith('gpt')){
    f.codexModels.mockResolvedValue({state:'known',models:[f.brain.model,id]});
    f.adapter.fields[0].options.push({value:id});
  }
  const before=await readFields(f);
  const response=await saveField(f,'model',id,before);
  expect(response.statusCode,response.body).toBe(200);
  expect(before.fields[0].options.find((o:any)=>o.value===id)).toMatchObject({resetEffort:true});
  expect((await f.get()).json().saved).toMatchObject({model:id,effort:null});
  expect(response.json().fields[1]).toMatchObject({options:[]});
  expect(response.json().fields[1].value).toBeUndefined();
  expect(f.execute).not.toHaveBeenCalled();
});
it.each(['offline','restart_required'])('edits the account catalogue when %s without contacting the session',async mode=>{
  const f=await fixture();
  if(mode==='offline')f.live.alive=false;
  else f.live.runningHarness='claude-code';
  const before=await readFields(f);
  expect(before.profileState).toBe(mode);
  expect(before.fields[0].options.map((o:any)=>o.value)).toEqual(expect.arrayContaining([f.brain.model,'gpt-6.2-sol']));
  expect(before.fields[1].options).toHaveLength(6);
  const after=await saveField(f,'effort','high',before);
  expect(after.statusCode,after.body).toBe(200);
  expect((await f.get()).json().saved).toMatchObject({model:f.brain.model,effort:'high'});
  expect(f.configureModel).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
  f.live.alive=true; f.live.runningHarness='codex';
  expect((await saveField(f,'effort','medium',after.json())).json().error).toBe('stale');
});
it('requires explicit selection for an unpinned profile without silently saving the live model',async()=>{
  const f=await claudeFixture();
  const before=await readFields(f);
  expect(before.fields[0].value).toBeUndefined();
  expect(before.fields[1].options).toEqual([]);
  expect(before.warning).toBe('choose_model');
  expect((await saveField(f,'effort','medium',before)).json().error).toBe('unsupported');
  expect((await f.get()).json().saved.model).toBeNull();
});
it('explains unavailable account discovery without writing a new effort or hiding live values',async()=>{
  const f=await fixture();
  f.codexModels.mockRejectedValue(Error('private'));
  const before=await readFields(f);
  expect(before.fields[0].value).toBe(f.brain.model);
  expect(before.error).toBe('account_unavailable');
  expect(JSON.stringify(before)).not.toContain('private');
  expect((await saveField(f,'effort','high',before)).json().error).toBe('account_unavailable');
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it('refuses an unavailable target in a populated catalogue including a forged change',async()=>{
  const f=await fixture();
  f.codexModels.mockResolvedValue({state:'known',models:[f.brain.model]});
  const before=await readFields(f);
  expect(before.fields[0].options.map((o:any)=>o.value)).toEqual([f.brain.model]);
  expect((await saveField(f,'model','gpt-6.2-sol',before)).json().error).toBe('unsupported');
  expect(f.configuration.read().revision).toBe(f.initialConfig);
});
it('does not silently clear effort if account support changes while the form is open',async()=>{
  const f=await claudeFixture('claude-sonnet-5-6');
  const before=await readFields(f);
  const selected='claude-opus-5-6';
  f.claudeModels.mockResolvedValue({state:'known',models:[{id:'claude-new-unknown',label:'New',efforts:[]}]});
  const result=await saveField(f,'model',selected,before);
  expect(result.json().error).toBe('stale');
  expect((await f.get()).json().saved).toMatchObject({model:'claude-sonnet-5-6',effort:'high'});
});
it('accepts a stopped restart after a timed-out optional diagnostic but refuses confirmed missing prerequisites',async()=>{
  const {live,revision,post,execute}=await fixture();
  live.alive=false;
  const plugin=vi.mocked(getAdapter('codex').checkPrereqs);
  const request={revision,confirmation:'Assistant',actionId:'offline-restart',fresh:false};
  for (const installed of [false,true]) {
    plugin.mockResolvedValueOnce({ok:false,installed,checks:[]});
    expect((await post(request,'/restart')).statusCode).toBe(400);
  }
  expect(execute).not.toHaveBeenCalled();
  plugin.mockResolvedValue({ok:false,installed:true,allowExistingLaunch:true,checks:[
    {name:'ours plugin',ok:false,detail:'unverified'}]});
  const result=await post(request,'/restart');
  expect(result.statusCode,result.body).toBe(202);
  expect(execute).toHaveBeenCalledOnce();
});
it('separates active permission evidence from the saved policy without exposing arbitrary adapter fields',async()=>{
  const {live,get}=await fixture(true);
  Object.assign(live,{runningHarness:'claude-code',confirmed:['permissions'],
    permissionMode:{nativeMode:'dontAsk',fleetMode:'auto',description:'private',token:'private'}});
  const result=await get();
  expect(result.statusCode).toBe(200);
  expect(result.json().access).toMatchObject({
    current:{nativeMode:'dontAsk',confirmed:true,description:expect.stringMatching(/never prompts/)},
    saved:{source:'explicit',approval:'ask'},
  });
  expect(JSON.stringify(result.json().access)).not.toContain('private');
  Object.assign(live,{confirmed:[]});
  expect((await get()).json().access.current.confirmed).toBe(false);
  Object.assign(live,{alive:false});
  expect((await get()).json().access.current).toBeUndefined();
});
it.each(['field','profile','account'])('retains the write result after losing response access for %s',async phase=>{
  const f=await fixture();
  const report=await readFields(f);
  const write=f.configuration.write.bind(f.configuration);
  vi.spyOn(f.configuration,'write').mockImplementationOnce(async(...args)=>{
    const result=await write(...args);
    if(phase==='account')await selectAccount();
    else vi.spyOn(f.auth,'sessionValid').mockReturnValue(false);
    return result;
  });
  const result=phase==='field'?await saveField(f,'effort','high',report):
    await f.post({...f.brain,revision:f.revision,effort:'high'});
  expect(result.statusCode).toBe(phase==='account'?409:401);
  expect(result.json().error.details).toMatchObject({submitted:true,write:'written',response:'withheld'});
  expect(result.body).not.toContain(f.brain.model);
  expect(f.configuration.write).toHaveBeenCalledOnce();
  expect((f.configuration.read(true).model.agents.Assistant.brain as any).inline.effort).toBe('high');
  expect(f.execute).not.toHaveBeenCalled();
});
it.each(['uncertain','written'] as const)('reports %s if storage loses the response during publication',async state=>{
  const f=await fixture();
  const write=f.configuration.write.bind(f.configuration);
  vi.spyOn(f.configuration,'write').mockImplementationOnce(async(...args)=>{
    if(state==='written')await write(...args);
    else args[2]?.();
    throw Error('private storage diagnostic');
  });
  const result=await f.post({...f.brain,revision:f.revision,effort:'high'});
  expect(result.json().error.details).toMatchObject({submitted:true,write:state,response:'withheld'});
  expect(result.body).not.toContain('private');
  expect(f.configuration.write).toHaveBeenCalledOnce();
  expect(f.configuration.read().revision===f.initialConfig).toBe(state==='uncertain');
  expect(f.execute).not.toHaveBeenCalled();
});

it.each([
  {approval:'allow',filesystem:'unrestricted'},
  {approval:'ask',filesystem:'workspace'},
  {approval:'auto',filesystem:'workspace'},
])('saves the target permissions and Brain as one revision in both directions: %j', async permissions=>{
  const {post,get,revision,brain,configuration,execute}=await fixture(true);
  const old=configuration.read().revision;
  for (const bad of [null,{approval:'allow',filesystem:'workspace'},{approval:'ask',filesystem:'read-only'},
    {...permissions,permission_mode:'default'}]) {
    expect((await post({revision,...other,permissions:bad})).statusCode).toBe(400);
    expect(configuration.read().revision).toBe(old);
  }
  const first=await post({revision,...other,permissions});
  expect(first.statusCode,first.body).toBe(200);
  expect(first.json().saved).toEqual({...other,permissions});
  const read=(await get()).json();
  expect(read.saved).toEqual(first.json().saved);
  expect(read.access.saved.nativeMode).toBe(permissions.approval==='allow'?'bypassPermissions':
    permissions.approval==='auto'?'auto':'default');
  expect((await post({revision,...brain,permissions:{approval:'ask',filesystem:'workspace'}})).statusCode).toBe(409);
  expect((await get()).json().saved).toEqual(read.saved);
  const back=await post({...brain,revision:read.revision,permissions});
  expect(back.statusCode,back.body).toBe(200);
  expect(back.json().saved).toMatchObject({harness:brain.harness,permissions});
  expect(execute).not.toHaveBeenCalled();
});
it('does not silently override an explicit native mode',async()=>{
  const {post,get,configuration,brain}=await fixture();
  const doc=configuration.read(true);
  doc.model.agents.Assistant.brain={inline:{...brain,harness_options:{sandbox:'workspace-write'}}};
  await configuration.write(doc.revision,doc.model,()=>{},()=>{});
  const revision=(await get()).json().revision;
  const result=await post({...brain,revision,permissions:{approval:'allow',filesystem:'unrestricted'}});
  expect(result.statusCode,result.body).toBe(400);
  expect((await get()).json().revision).toBe(revision);
});

it('offers the bound Codex session access choices in Assistant chat and applies only a confirmed selection', async () => {
  const { get, post, configureModel, adapter, execute, configuration, initialConfig } = await fixture();
  const options = ['read-only', 'workspace-write', 'agent', 'agent-full-access'].map(value => ({ value }));
  let value = 'agent-full-access';
  const read = () => settingsSnapshot('codex-session', {
    fields: [...adapter.fields, { kind: 'permission', scope: 'session', effect: 'next_turn', value, options }],
  });
  const apply = vi.fn();
  configureModel.mockImplementation(async (change?: { value: string }) => {
    if (change) {
      apply(change);
      value = change.value;
    }
    return read();
  });
  const path = '/model-settings';
  const { scope, cid } = chatConfig()!;
  const liveSettings = () => agentAction(
    { session: async () => ({ configureModel }) } as never,
    { input: { action: 'live.settings', target: 'Assistant', params: {} },
      scope, cid, generation: 3, owner: appOwner(cid) },
    'assistant-read', vi.fn(),
  );
  const live = read();
  expect(await liveSettings()).toMatchObject({ state: 'succeeded', ...live });
  const report = (await get(path)).json();
  expect(report.fields).toContainEqual(live.fields.at(-1));
  const change = { generation: report.generation, revision: report.revision, kind: 'permission', value: 'workspace-write' };
  const request = { change, confirmation: 'Assistant', confirmValue: change.value };
  for (const body of [{ ...request, confirmation: 'Reader' }, { ...request, confirmValue: 'agent' }])
    expect((await post(body, path)).statusCode).toBe(403);
  expect((await post({ ...request, scopeToken: 'stale' }, path)).statusCode).toBe(409);
  expect((await post({ ...request, change: { ...change, revision: 'old' } }, path)).json().error).toBe('stale');
  expect(apply).not.toHaveBeenCalled();
  const applied = await post(request, path);
  expect(applied.statusCode, applied.body).toBe(200);
  expect(applied.json().error).toBeUndefined();
  expect(await liveSettings()).toMatchObject({ state: 'succeeded', ...read() });
  expect(applied.json().fields).toContainEqual({ ...live.fields.at(-1), value: change.value });
  expect((await post(request, path)).json().error).toBe('stale');
  expect(apply.mock.calls).toEqual([[{ ...change, generation: live.generation, revision: live.revision }]]);
  expect(configuration.read(true).revision).toBe(initialConfig);
  expect(execute).not.toHaveBeenCalled();
});

it('keeps a shared Brain reference when only permissions change', async () => {
  const { get, post, configuration, brain, execute } = await fixture();
  const doc = configuration.read(true);
  doc.model.brains = { ...doc.model.brains, shared: brain };
  doc.model.agents.Assistant.brain = { ref: 'shared' };
  await configuration.write(doc.revision, doc.model, () => {});
  const before = configuration.read(true);
  const { revision, saved } = (await get()).json();
  const permissions = { approval: 'auto', filesystem: 'workspace' };
  const result = await post({ revision, ...saved, permissions });
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json().saved.permissions).toMatchObject(permissions);
  const after = configuration.read(true);
  expect(after.model.agents.Assistant.brain).toEqual({ ref: 'shared' });
  expect(after.model.brains).toEqual(before.model.brains);
  expect(execute).not.toHaveBeenCalled();
});

it('saves Assistant next-start permissions through bound agent.save and config.save without restarting', async () => {
  const f = await fixture();
  const tickets = new OwnerTickets();
  const services = {
    configuration: f.configuration, codexModels: f.codexModels, claudeModels: f.claudeModels,
    subscriptions: {check: f.check, list: async () => [{provider:'codex',activeProfileId:'test'}]},
    session: async () => ({ describe: f.describe, configureModel: f.configureModel }),
  };
  const run = (action: string, params: object) => executeOwner(services as never, tickets.take(
    tickets.offerWork(f.runtime, { action, target:'Assistant', params, requestId:action + '-self' }),
  )!);
  const permissions = { approval:'auto', filesystem:'workspace' };
  const {revision, saved} = (await f.get()).json();
  const choice = await run('agent.save', { revision, ...saved, permissions });
  expect(choice).toMatchObject({state:'succeeded'});
  expect((await f.get()).json().saved.permissions).toMatchObject(permissions);
  const config = f.configuration.read(true);
  const next = {approval:'auto',filesystem:'workspace'};
  const params = {revision:config.revision, changes:{permissions:next}, confirmation:'Assistant'};
  const preview = await run('config.preview', params);
  expect(preview).toMatchObject({state:'succeeded',valid:true});
  expect(await run('config.save',{...params,previewHash:preview.previewHash})).toMatchObject({state:'succeeded'});
  expect((await f.get()).json().saved.permissions).toMatchObject(next);
  expect(f.configuration.read(true).model.agents.Assistant.brain).toEqual(config.model.agents.Assistant.brain);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.configureModel).not.toHaveBeenCalled();
});
