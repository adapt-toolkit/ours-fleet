import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FleetError } from '../application/errors.js';
import { harnessCapabilities, validateBrainChoice } from '../application/harness-capabilities.js';
import { chatEnabled, type ChatConfig } from '../assistant-chat/binding.js';
import { needsFreshSession, rememberAssistantSession } from '../assistant-chat/session-binding.js';
import { findRole, loadConfig, type AgentSelection } from '../config.js';
import { setupPermissions } from '../init-wizard.js';
import { agentDir } from '../paths.js';
import type { WebServices } from './server.js';

const route = '/api/v1/assistant-chat/settings';
const invalid = (message: string) => new FleetError('invalid_request', message);
const stale = () => new FleetError('stale_state', 'Settings changed. Reload before continuing.');
const unavailable = () => new FleetError('capability_unavailable', 'Assistant settings are unavailable on this host.');
type Input = {harness?: string; model?: string; effort?: string | null; revision?: string};

function read(services: WebServices, revision?: string) {
  const configuration = services.configuration;
  if (!configuration) throw unavailable();
  const current = configuration.read(true);
  if (revision !== undefined && current.revision !== revision) throw stale();
  const agent = current.model.agents.Assistant;
  if (!agent) throw unavailable();
  const selection = agent.brain as AgentSelection;
  const brain = 'ref' in selection ? current.model.brains?.[selection.ref] : selection.inline;
  if (!brain) throw unavailable();
  const role = findRole(loadConfig(configuration.path), 'Assistant');
  return {configuration, current, agent, brain, role};
}

async function view(services:WebServices) {
  // The actual session can predate a save. Whitelist live metadata, never a
  // transcript, prompt, error, identity, login or local storage path.
  const snapshot = await services.session('Assistant').then(c=>c.describe()).then(d=>d.snapshot).catch(()=>undefined);
  const {current,role} = read(services);
  const running = snapshot?.alive ? {
    harness:snapshot.runningHarness, model:snapshot.runtimeModel?.value,
    effort:snapshot.reasoningEffort?.value, readiness:snapshot.readiness,
  } : null;
  const saved = {harness:role.harness,model:role.model??null,effort:role.effort??null};
  const fresh = needsFreshSession(agentDir('Assistant'), role) ||
    !!(running?.harness && running.harness!==role.harness);
  return {revision:current.revision,running,saved,fresh};
}

async function verify(services: WebServices, input: Input) {
  const {harness,model,effort} = input;
  if ((harness!=='codex' && harness!=='claude-code') || typeof model!=='string' || !model.trim() ||
      (effort!=null && typeof effort!=='string')) throw invalid('Choose a supported harness, model and effort.');
  const provider = harness==='codex' ? 'codex' : 'claude';
  const subscriptions = services.subscriptions;
  if (!subscriptions) throw unavailable();
  const active = async()=> (await subscriptions.list(true)).find(p=>p.provider===provider)?.activeProfileId;
  const id = await active();
  if (!id) throw invalid('Connect the selected subscription in Settings.');
  const [account, report] = await Promise.all([
    subscriptions.check(provider,id),
    harnessCapabilities({harnesses:[harness],codexModels:services.codexModels,claudeModels:services.claudeModels}),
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
  current:(r:FastifyRequest,write?:boolean)=>ChatConfig) {
  function check(req:FastifyRequest,write=false){
    const chat=current(req,write);
    if(!chatEnabled())throw unavailable();
    if(!write && (req.query as {scopeToken?:string}).scopeToken!==chat.scope) throw stale();
  }
  app.get(route,async req=>{
    check(req);
    const data=await view(services);
    check(req);
    return data;
  });
  app.post(route,async req=>{
    check(req,true);
    const input=req.body as Input;
    if(!input.revision)throw stale();
    const {configuration,current:document,agent,role,brain}=read(services,input.revision);
    const {harness,model,effort}=await verify(services,input);
    const changing=role.harness!==harness || role.session!=='acp';
    if(changing){
      try{setupPermissions(role.permissions,harness)}
      catch{throw invalid('The current permissions are incompatible with this harness. Review Assistant permissions first.')}
    }
    const inline:Record<string,unknown>=changing?{}:{...brain};
    if(role.model!==model)delete inline.model_chain;
    Object.assign(inline,{harness,session:'acp',model});
    if(effort)inline.effort=effort;
    else delete inline.effort;
    agent.brain={inline};
    check(req,true);
    if(configuration.read().revision!==input.revision)throw stale();
    rememberAssistantSession(agentDir('Assistant'),role);
    try { await configuration.write(input.revision,document.model); }
    catch(error) {
      if(error instanceof FleetError && error.code==='stale_state')throw stale();
      throw invalid('Could not save this choice. Check Assistant configuration and reload.');
    }
    check(req,true);
    return view(services);
  });
  app.post(route+'/restart',async(req,reply)=>{
    check(req,true);
    const body=req.body as {actionId?:string;confirmation?:string;revision?:string;fresh?:boolean};
    if(body.confirmation!=='Assistant'||typeof body.actionId!=='string'|| !/^[A-Za-z0-9_-]{8,200}$/.test(body.actionId))
      throw invalid('Confirm the Assistant restart.');
    const data=await view(services);
    if(data.revision!==body.revision || body.fresh!==data.fresh)throw stale();
    const {actionId,confirmation}=body;
    await verify(services,{...data.saved,model:data.saved.model??undefined});
    check(req,true);
    read(services,body.revision);
    const receipt=await services.commands.execute({roleId:'Assistant',actionId,confirmation,
      action:data.fresh?'restart_fresh':'restart_resume'});
    reply.code(202);
    return {actionId:receipt.actionId,state:receipt.state};
  });
}
