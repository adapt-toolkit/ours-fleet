import {getAdapter, knownAdapters} from '../harness/registry.js';
import { personalModelSettings } from './personal-model-settings.js';
import {checkChoice, type Change, type Settings} from '../session/model-settings.js';
import {registerModelSettings} from './model-settings.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import { harnessCapabilities, validateBrainChoice } from '../application/harness-capabilities.js';
import { digest } from '../assistant-chat/store.js';
import { chatEnabled, type ChatConfig } from '../assistant-chat/binding.js';
import {instructionsPending,pendingReplacement} from '../assistant-chat/session-binding.js';
import {agentDir} from '../paths.js';
import type {CommandReceipt} from '../application/role-command-service.js';
import { continuation, ContinuationError } from '../application/continuation.js';
import { findRole, loadConfig, type AgentSelection } from '../config.js';
import { setupPermissions } from '../init-wizard.js';
import type { WebServices } from './server.js';

const legacyRoute = '/api/v1/assistant-chat/settings';
const invalid = (message: string) => new FleetError('invalid_request', message);
const stale = () => new FleetError('stale_state', 'Settings changed. Reload before continuing.');
const unavailable = () => new FleetError('capability_unavailable', 'Chat settings are unavailable on this host.');
type Input = {harness?: string; model?: string; effort?: string | null; revision?: string};

function read(services: WebServices, id:string, revision?: string) {
  const configuration = services.configuration;
  if (!configuration) throw unavailable();
  const current = configuration.read(true);
  if (revision !== undefined && current.revision !== revision) throw stale();
  const agent = current.model.agents[id];
  if (!agent) throw unavailable();
  const selection = agent.brain as AgentSelection;
  const brain = 'ref' in selection ? current.model.brains?.[selection.ref] : selection.inline;
  if (!brain) throw unavailable();
  const role = findRole(loadConfig(configuration.path), id);
  return {configuration, current, agent, brain, role};
}

export async function view(services:WebServices,id:string) {
  // The actual session can predate a save. Whitelist live metadata, never a
  // transcript, prompt, error, identity, login or local storage path.
  const snapshot = await services.session(id).then(c=>c.describe()).then(d=>d.snapshot).catch(()=>undefined);
  const {current,role} = read(services,id);
  const reported=snapshot?.runtimeModel?.value;
  const running = snapshot?.alive ? {
    harness:snapshot.runningHarness, model:reported, launchModel:snapshot.launchModel,
    effort:snapshot.reasoningEffort?.value, readiness:snapshot.readiness,
  } : null;
  const saved = {harness:role.harness,model:role.model??null,effort:role.effort??null};
  const pendingFresh=pendingReplacement(agentDir(id));
  let fresh = !!pendingFresh || !!(running?.harness && running.harness!==role.harness);
  try { continuation(role); }
  catch (error) {
    if (!(error instanceof ContinuationError)) throw error;
    fresh=true;
  }
  return {revision:current.revision,running,saved,fresh,pendingFresh,instructionsPending:instructionsPending(agentDir(id),role)};
}

export async function verify(services: WebServices, input: Input, checkReadiness: boolean | 'existing' = true) {
  const {harness,model,effort} = input;
  if ((!harness || !knownAdapters().includes(harness)) || typeof model!=='string' || !model.trim() ||
      (effort!=null && typeof effort!=='string')) throw invalid('Choose a supported harness, model and effort.');
  const provider = getAdapter(harness).modelSettings?.profile.provider;
  if(!provider)throw unavailable();
  const subscriptions = services.subscriptions;
  if (!subscriptions) throw unavailable();
  const active = async()=> (await subscriptions.list(true)).find(p=>p.provider===provider)?.activeProfileId;
  const id = await active();
  if (!id) throw invalid('Connect the selected subscription in Settings.');
  const [account, report] = await Promise.all([
    subscriptions.check(provider,id),
    harnessCapabilities({harnesses:[harness],checkReadiness,codexModels:services.codexModels,claudeModels:services.claudeModels}),
  ]);
  if (id!==await active()) throw stale();
  if (!['ok','expiring'].includes(account.health.state)) throw invalid('Sign in to the selected subscription in Settings.');
  const available = report.harnesses[0];
  if (!available?.ready || available.discovery?.state!=='known')
    throw invalid('Check the installation and model list for this account, then retry.');
  const choice = validateBrainChoice(report,{harness,session:'acp',model,effort});
  if (!choice.ok || !choice.model) throw invalid('Choose a supported model and effort for this account.');
  return {harness,model,effort};
}

export function registerAssistantSettings(app:FastifyInstance, services:WebServices,
  current:(r:FastifyRequest,write?:boolean)=>ChatConfig,route=legacyRoute,
  targetRole:(req:FastifyRequest)=>string=()=> 'Assistant') {
  const personal=route!==legacyRoute;
  const receiptKey=(scope:string,id:string,actionId:string)=>personal?digest([scope,id,actionId]):actionId;
  function check(req:FastifyRequest,write=false){
    const chat=current(req,write);
    if(!personal&&!chatEnabled())throw unavailable();
    if(!write && (req.query as {scopeToken?:string}).scopeToken!==chat.scope) throw stale();
    return chat.scope;
  }
  app.get(route,async req=>{
    check(req);
    const data=await view(services,targetRole(req));
    check(req);
    return data;
  });
  async function save(req:FastifyRequest,input:Input, live?:Settings){
    const scope=check(req,true),id=targetRole(req);
    return saveAgentSettings(services,id,input,()=>{if(check(req,true)!==scope)throw stale()},undefined,
      live && {scope,snapshot:live});
  }
  app.post(route,req=>save(req,req.body as Input));

  registerModelSettings(app,route+'/model-settings',async(req,change?:Change):Promise<Settings>=>{
    const scope=check(req,!!change);
    const id=targetRole(req);
    const {role,current}=read(services,id);
    const {harness}=role;
    const before=await personalModelSettings(services,id,scope,current.revision,role);
    if(check(req,!!change)!==scope)throw stale();
    read(services,id,current.revision);
    if(!change || before.error)return before;
    const error=checkChoice(before,change,false);
    if(error)return {...before,error};
    const selected=(kind:Change['kind'])=>before.fields.find(f=>f.kind===kind)?.value;
    const model=change.kind==='model'?change.value:selected('model');
    if(!model)return {...before,error:'unsupported'};
    const reset = before.fields.find(field=>field.kind==='model')?.options.find(option=>option.value===model)?.resetEffort;
    const effort=change.kind==='effort'?change.value:reset?undefined:selected('effort');
    const next=await save(req,{harness,revision:current.revision,model,effort},before);
    const after=read(services,id,next.revision);
    const response=await personalModelSettings(services,id,scope,next.revision,after.role);
    if(check(req,true)!==scope)throw stale();
    return response;
  });
  app.post(route+'/restart',async(req,reply)=>{
    const scope=check(req,true),id=targetRole(req);
    const receipt=await restartAgent(services,id,req.body as Restart,()=>{if(check(req,true)!==scope)throw stale()},key=>receiptKey(scope,id,key));
    const actionId=(req.body as Restart).actionId;
    reply.code(202);
    return restartSummary(actionId,receipt);
  });
  app.post(route+'/cancel-fresh',async(req,reply)=>{
    const scope=check(req,true),id=targetRole(req);
    const {actionId,confirmation,expectedRequest}=req.body as {actionId?:string;confirmation?:string;expectedRequest?:string};
    if(typeof actionId!=='string'|| !/^[A-Za-z0-9_-]{8,200}$/.test(actionId)) throw invalid('Invalid action ID.');
    const guard=()=>{if(check(req,true)!==scope)throw stale()};
    const result=await services.commands.execute({roleId:id,action:'cancel_fresh',actionId:receiptKey(scope,id,actionId),
      confirmation,expectedRequest,guard});
    reply.code(202);
    return restartSummary(actionId,result);
  });
  if(personal)app.get(route+'/actions/:actionId',async req=>{
    const scope=check(req),id=targetRole(req);
    const {actionId}=req.params as {actionId:string};
    const receipt=services.commands.get(receiptKey(scope,id,actionId));
    if(!receipt||receipt.roleId!==id||(!receipt.action.startsWith('restart_') && receipt.action!=='cancel_fresh'))
      throw new FleetError('resource_not_found','Restart not found.');
    return restartSummary(actionId,receipt);
  });
}

export async function saveAgentSettings(services:WebServices,id:string,input:Input,guard:()=>void,onPublishing?:()=>void,live?:{scope:string;snapshot:Settings}){
    if(!input.revision)throw stale();
    const {configuration,current:document,agent,role,brain}=read(services,id,input.revision);
    const {harness,model,effort}=await verify(services,input,!(live && input.harness===role.harness && role.session==='acp'));
    if(live){
      guard();
      const latest=await personalModelSettings(services,id,live.scope,input.revision,role);
      if(latest.error || latest.generation!==live.snapshot.generation || latest.revision!==live.snapshot.revision)throw stale();
    }
    const changing=role.harness!==harness || role.session!=='acp';
    if(changing){
      try{setupPermissions(role.permissions,harness)}
      catch{throw invalid('The current permissions are incompatible with this harness. Review agent permissions first.')}
    }
    const inline:Record<string,unknown>=changing?{}:{...brain};
    if(role.model!==model)delete inline.model_chain;
    Object.assign(inline,{harness,session:'acp',model});
    if(effort)inline.effort=effort;
    else delete inline.effort;
    agent.brain={inline};
    guard();
    if(configuration.read().revision!==input.revision)throw stale();
    try { await configuration.write(input.revision,document.model,()=>{
      guard();
      onPublishing?.();
      // Only a runner that established the conversation can bind its backend.
    }); }
    catch(error) {
      if(error instanceof FleetError && ['stale_state','conflict','forbidden'].includes(error.code))throw stale();
      throw invalid('Could not save this choice. Check agent configuration and reload.');
    }
    guard();
    return view(services,id);
  }

function restartSummary(actionId:string|undefined,receipt:CommandReceipt){
  return {
    actionId,state:receipt.state,
    ...(receipt.state==='failed' && receipt.startupFailure &&
        ['permissions','adapter','circuit'].includes(receipt.startupFailure)
      ? {startupFailure:receipt.startupFailure}:{}),
    ...(receipt.action==='cancel_fresh'?{action:'cancel_fresh'}:{}),
    ...(receipt.replacementPending===true?{replacementPending:true}:{}),
    ...(receipt.instructionsPending===true ? {instructionsPending:true} : {}),
    ...(receipt.state==='succeeded' && Array.isArray(receipt.applied)
      ? {applied:(['model','effort','permissions'] as const).filter(field=>receipt.applied!.includes(field))} : {}),
  };
}
type Restart={actionId?:string;confirmation?:string;revision?:string;fresh?:boolean};
export async function restartAgent(services:WebServices,id:string,body:Restart,checkScope:()=>void,key:(s:string)=>string){
    if(body.confirmation!==id||typeof body.actionId!=='string'|| !/^[A-Za-z0-9_-]{8,200}$/.test(body.actionId))
      throw invalid('Confirm the agent restart.');
    const data=await view(services,id);
    if(data.pendingFresh || data.revision!==body.revision || body.fresh!==data.fresh)throw stale();
    const {actionId,confirmation}=body;
    await verify(services,{...data.saved,model:data.saved.model??undefined},
      data.fresh ? true : data.running?.harness===data.saved.harness ? false : 'existing');
    const guard=()=>{
      checkScope();
      read(services,id,body.revision);
    };
    guard();
    return await services.commands.execute({roleId:id,actionId:key(actionId),confirmation,guard,
      action:data.fresh?'restart_fresh':'restart_resume'});
}
