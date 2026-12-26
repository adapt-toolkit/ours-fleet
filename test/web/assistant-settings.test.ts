import '../../src/harness/codex.js';
import '../../src/harness/claude-code.js';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getAdapter } from '../../src/harness/registry.js';
import { activateChat } from '../../src/assistant-chat/binding.js';
import { agentDir } from '../../src/paths.js';
import { generateSetup, publishSetup } from '../../src/init-wizard.js';
import { splitRootFor } from '../../src/config.js';
import { WebAuth } from '../../src/web/auth.js';
import { AuditSink } from '../../src/web/audit.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { buildWebServer } from '../../src/web/server.js';
import { FleetConfigService } from '../../src/web/fleet-config-service.js';
import { acpSettings, settingsSnapshot } from '../../src/session/model-settings.js';

const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
let home:string, close:()=>Promise<void>;
afterEach(async()=>{
  await close?.();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(home,{recursive:true,force:true});
});
async function fixture(readOnly=false){
  home=mkdtempSync(join(tmpdir(),'assistant-selection-'));
  for(const key of ['HOME','OURS_FLEET_HOME'])vi.stubEnv(key,home);
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  const configPath=join(home,'fleet.yaml'), dir=agentDir('Assistant');
  const brain={harness:'codex',session:'acp',model:'gpt-6.1-sol',effort:'medium'} as const;
  await publishSetup(configPath,generateSetup({subscriptions:['codex'],assignmentStrategy:'one-model',
    models:{development:brain,review:brain,coordination:brain},
    ...(readOnly?{assistantPermissions:{approval:'ask',filesystem:'read-only'}}:{})}));
  const configuration=new FleetConfigService({configPath});
  const runtime={role:'Assistant',dir,cid:'Assistant@'+'a'.repeat(64),generation:3,capability:'isolated',task:false};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  writeFileSync(join(dir,'.booted'),'previous');
  writeFileSync(join(dir,'.acp-session-id'),'private-backend-id');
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
  const server=await buildWebServer({
    audit:new AuditSink(join(home,'audit')), configuration,commands:{execute},
    codexModels,
    claudeModels:async()=>({state:'known',models:[{id:'claude-test',label:'Claude Test',efforts:['high']}]}),
    subscriptions:{check,list:async()=>['codex','claude'].map(provider=>({provider,activeProfileId:'private'}))},
    session:async()=>({configureModel,describe:async()=>({snapshot:live,features:['model_settings_v1']})}),
  } as any,boundary,{auth});
  close=()=>server.app.close();
  const exchange=await server.app.inject({method:'POST',url:'/api/v1/auth/exchange',
    headers:{...boundary,authorization:'Bootstrap '+server.auth.bootstrapSecret}});
  const cookie=([] as string[]).concat(exchange.headers['set-cookie']??[]).map(v=>v.split(';')[0]).join('; ');
  const headers={...boundary,cookie,'x-csrf-token':exchange.json().csrfToken as string};
  const url='/api/v1/assistant-chat/settings';
  const get=(suffix='')=>server.app.inject({method:'GET',url:url+suffix+'?scopeToken='+scopeToken,headers});
  const post=(payload:object,action='')=>server.app.inject({method:'POST',url:url+action,headers,payload:{scopeToken,...payload}});
  const revision=configuration.read(true).revision;
  return {configuration,get,post,revision,execute,check,brain,split:splitRootFor(configPath),live,adapter,configureModel,codexModels};
}
const other={harness:'claude-code',model:'claude-test',effort:'high'};
it('saves an isolated Assistant choice, reports actual runtime and confirms fresh restart separately',async()=>{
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
  expect((await post(request,'/restart')).statusCode).toBe(400);
  const restart=await post({...request,confirmation:'Assistant'},'/restart');
  expect(restart.statusCode,restart.body).toBe(202);
  expect(restart.body).not.toContain('private');
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({roleId:'Assistant',action:'restart_fresh'}));
});
it('rejects unsafe permissions, unavailable choices, stale scope and disconnected accounts',async()=>{
  const {configuration,post,revision,brain,check}=await fixture(true);
  for (const change of [other,{...brain,effort:'invalid'},{...brain,model:'other'},{...brain,scopeToken:'wrong'}])
    expect((await post({revision,...change})).statusCode).toBeGreaterThanOrEqual(400);
  check.mockResolvedValueOnce({health:{state:'signed_out'}});
  expect((await post({revision,...brain})).statusCode).toBeGreaterThanOrEqual(400);
  expect(configuration.read().revision).toBe(revision);
  const result=await post({revision,...brain,effort:'high'});
  expect(result.statusCode,result.body).toBe(200);
  expect(result.json().fresh).toBe(false);
  for (const mode of ['pause','legacy']){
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
it('refuses stale live revisions, an offline session, and choices absent from the current account',async()=>{
  const {get,post,revision,configuration,configureModel,adapter,live,codexModels}=await fixture();
  const path='/model-settings';
  const report=(await get(path)).json();
  const change={generation:report.generation,revision:report.revision,kind:'model',value:'gpt-6.2-sol'};
  configureModel.mockResolvedValueOnce(settingsSnapshot('replacement',adapter));
  expect((await post({change},path)).json().error).toBe('stale');
  codexModels.mockResolvedValue({state:'known',models:[]});
  expect((await post({change},path)).statusCode).toBe(400);
  live.alive=false;
  expect((await get(path)).json()).toMatchObject({fields:[],error:'offline'});
  expect(configuration.read().revision).toBe(revision);
});
