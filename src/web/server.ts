import {registerModelSettings} from './model-settings.js';
import { registerAgentPrivacy, livePersonalScope, withChatModes } from './agent-chat-privacy.js';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { RoleRecord } from '../application/types.js';
import { createWelcomeFeed } from '../statuses/welcome-feed.js';
import { registerTelegramRoutes, type TelegramRoutes } from './telegram-routes.js';
import { setupTourLanguage, applyTourTransition, beginOnboardingSetup, onboardingTour, readOnboardingTour, reservedTourTransition, reserveTourTransition, startOnboardingTour, updateOnboardingTour } from '../application/onboarding-tour.js';
import { registerFileReferenceRoutes } from './file-references.js';
import { registerNativeClaudeRoutes, type NativeClaudeRoutes } from './native-claude-routes.js';
import { registerNativeCodexRoutes, type NativeCodexRoutes } from './native-codex-routes.js';
import {channelReads} from './channel-reads.js';
import { registerChannels,channelAccess } from './channels.js';
import { registerAgentProfile } from './agent-profile.js';
import { RuntimeActivity, publicActivity } from './runtime-activity.js';
import { FleetResourceViews, ResourceBindingError, guardResourcePayload, currentResourcePayload, canonicalResourceDescriptor, type ResourceDescriptor } from './resource-views.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import { stateRoot, defaultConfigPath } from '../paths.js';
import { EMPTY_TASK_LAYOUT } from '../rooms-tasks/empty-layout.js';
import type { FleetResourceScope } from '../application/resource-observer.js';
import { conversationActivity, conversationPreview } from '../application/conversation-history.js';
import { chatConfig, transcriptAccess, privateTranscriptBlocked } from '../assistant-chat/binding.js';
import { agentChatSummaries, chatSummary, chatPreview, registerChatRoutes } from './assistant-chat-routes.js';
import { TeamConsent, teamInputs } from '../application/team-consent.js';
import { registerTeamConsentRoutes } from './team-consent-routes.js';
import { registerConversationStream } from './conversation-stream.js';
import type { ConversationRoleObservation, ConversationRoleState } from '../application/conversation-role-observer.js';
import { conversationHasAttachment } from '../application/conversation-history.js';
import { readDeliveredFile } from '../file-delivery/store.js';
import { WorkspaceDeviceAuthError } from './workspace-devices.js';
import { PURPOSE_BRAINS, PurposeBrainConflictError, setupPermissions, type InitAnswers, type PurposeChoice, type Subscription, type WorkKind } from '../init-wizard.js';
import { harnessCapabilities, validateBrainChoice, type OfferedClaudeModels } from '../application/harness-capabilities.js';
import { getAdapter } from '../harness/registry.js';
import { storeUploadedAttachment, attachmentPrompt, MAX_ATTACHMENT_BODY, readAgentAttachment, prepareAttachmentPresentation, presentAttachmentEvent } from './agent-attachments.js';
import { readChatIdle } from '../temp-idle.js';
import { agentDir } from '../paths.js';
import { SupervisorOursTools, type SupervisorToolRequest } from '../application/supervisor-ours-tools.js';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import { createHmac, randomBytes } from 'node:crypto';
import { FleetError, normalizeError } from '../application/errors.js';
import type { FleetQueryService } from '../application/fleet-query-service.js';
import type { RoleRepository } from '../application/role-repository.js';
import type { RoleSessionControl } from '../application/session-control.js';
import type { StructuredLogService } from '../application/log-service.js';
import type { RoleCommandService } from '../application/role-command-service.js';
import type { LifecycleAction } from '../application/role-command-service.js';
import type {
  CreateRoleSessionRequest, RoleCreationService,
} from '../application/role-creation-service.js';
import { VERSION } from '../version.js';
import type { WatchdogQueryService } from '../watchdog/query.js';
import { AuditSink } from './audit.js';
import { WebAuth } from './auth.js';
import { FleetEventBus } from './events.js';
import type { FleetConfigService } from './fleet-config-service.js';
import type { MergedTopology } from './topology-model.js';
import type { TopologyDraftStore } from './topology-draft-store.js';
import type { TopologyPromoteService } from './topology-promote.js';
import type { RoleRemovalService } from '../application/role-removal-service.js';
import type { SessionRemovalService } from '../application/session-removal.js';
import { ROLE_NAME_RE } from '../config.js';
import type { TaskRoomApplicationService } from '../application/task-room-service.js';
import { scheduleAssociationReconcile, sessionLookupFrom } from '../application/session-missions.js';
import { workingFilesSummary } from '../rooms-tasks/workspace-removal.js';
import type { RoomLayoutDefinitions } from '../application/room-layout-definitions.js';
import type { PresetProvenance } from '../application/preset-provenance.js';
import { TaskListError } from '../rooms-tasks/task-lists.js';
import { acknowledgeTaskProgress, acknowledgeTaskReview, contributionUnread, resolveTaskRef, TaskStateError } from '../rooms-tasks/task-state.js';
import { CONTRIBUTION_CUTOFF_MAX, CONTRIBUTION_PAGE_MAX, listTaskContributions, readTaskContributions, type ContributionCutoff } from '../rooms-tasks/task-contributions.js';
import { MissionKeyError } from '../rooms-tasks/mission-keys.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import {
  appendTaskProgress, getTaskReview, taskProgressSnapshot, publicProgressEntry, publicReview, readTaskReviewArtifact,
  setTaskReviewMarkdown, taskContributionSummary, TaskReviewError,
} from '../rooms-tasks/task-review.js';
import { isProvider, type SubscriptionProvider } from '../subscriptions/store.js';
import type { OfferedModels } from '../subscriptions/cli.js';
import type { SubscriptionService } from '../subscriptions/service.js';

import type { LayoutBindingGrants } from '../rooms-tasks/layout-binding-grants.js';
import { registerStatusAnswerRoutes, statusFleetError } from '../statuses/status-routes.js';
import { feedScope, listFeed } from '../statuses/status-feed.js';

const ONBOARDING_WORK = ['coordination', 'development', 'review'] as const;

const gzipPage = promisify(gzip);

export interface WebServices {
  resourceScope?: FleetResourceScope;
  invalidateResourceCaches?(): void;
  observeRole?(roleId: string, listener: (state: ConversationRoleState) => void): ConversationRoleObservation;
  layoutBindings?: Pick<LayoutBindingGrants, 'control'>;
  query: FleetQueryService;
  repository: RoleRepository;
  session(roleId: string, resolved?: { role?: RoleRecord }): Promise<RoleSessionControl>;
  logs: StructuredLogService;
  commands: RoleCommandService;
  creation: RoleCreationService;
  audit?: AuditSink;
  events?: FleetEventBus;
  watchdogs?: WatchdogQueryService;
  configuration?: FleetConfigService;
  topology?: () => Promise<MergedTopology>;
  topologyDrafts?: TopologyDraftStore;
  topologyPromote?: TopologyPromoteService;
  removal?: RoleRemovalService;
  taskRooms?: TaskRoomApplicationService;
  roomLayouts?: RoomLayoutDefinitions;
  presetProvenance?: PresetProvenance;
  oursTools?: Pick<SupervisorOursTools, 'list' | 'call'>;
  /** The CID a connected native terminal participant's session is live-bound to now; undefined when none or rebound. */
  nativeParticipantCid?(name: string): Promise<string | undefined>;
  nativeClaude?: NativeClaudeRoutes;
  nativeCodex?: NativeCodexRoutes;
  /**
   * Finish of a native session: undefined when `roleId` is not a native participant (the managed lifecycle applies).
   * Answers succeeded (the session ended and stays saved), failed (with the reason) or uncertain.
   */
  nativeLifecycle?: { stop(roleId: string, actionId: string): Promise<{ state: 'succeeded' | 'failed' | 'uncertain'; reason?: string } | undefined> };
  /**
   * Remove (hide, reversibly) and Restore for sessions, whatever started them: Ours durable sessions and native Claude
   * and Codex sessions. Configured agents keep `removal` (destructive Delete).
   */
  sessionRemoval?: SessionRemovalService;
  /** Telegram bots, chats and pairing for the App (the Telegram connector holds tokens and routes). */
  telegram?: TelegramRoutes;
  subscriptions?: SubscriptionService;
  /** First-time setup from the packaged presets; the account App supplies only the model choices. */
  onboardingSetup?(answers: InitAnswers, personalChat: boolean): Promise<void>;
  /** The Codex models the runtime that sessions will use offers the active account. Absent: this server cannot tell, and filters nothing. */
  codexModels?(): Promise<OfferedModels>;
  /** The models the installed Claude Code offers the active account. Absent: only the maintained list is known. */
  claudeModels?(): Promise<OfferedClaudeModels>;
  /** Why a supported harness cannot start on this host, when its executable is missing. */
  harnessMissing?(harness: string): Promise<string | undefined>;
}

export interface WebServer {
  app: FastifyInstance;
  auth: WebAuth;
  audit: AuditSink;
  events: FleetEventBus;
  close(): Promise<void>;
}

const statusFor = (code: string): number => ({
  role_not_found: 404, resource_not_found: 404, unauthorized: 401, forbidden: 403, conflict: 409,
  idempotency_conflict: 409, stale_state: 409, rate_limited: 429,
  invalid_request: 400, capability_unavailable: 409, prerequisite_unavailable: 503,
}[code] ?? 500);

export async function buildWebServer(
  services: WebServices,
  boundary: { origin: string; host: string },
  options: { auth?: WebAuth } = {},
): Promise<WebServer> {
  const app = Fastify({
    trustProxy: false, bodyLimit: 512 * 1024, logger: false,
    requestIdHeader: false, genReqId: () => cryptoRandomId(),
    // Status IDs are route parameters. A permission status ID (CID, harness generation and permission ID) is
    // about 150 characters for UUIDs and up to ~400 URL-encoded; the router's default of 100 answers 414.
    // (routerOptions needs fastify >= 5.5; the top-level option is deprecated.)
    routerOptions: { maxParamLength: 1024 },
  });
  const auth = options.auth ?? new WebAuth(boundary.origin, boundary.host);
  const audit = services.audit ?? new AuditSink();
  const events = services.events ?? new FleetEventBus();
  const digestKey = randomBytes(32);

  await app.register(fastifyWebsocket, {
    options: { maxPayload: 64 * 1024, perMessageDeflate: false },
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=()');
    // Fleet serves an API only: nothing it returns may run, load or be framed as a page.
    reply.header('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    if (auth.appOrigin && request.headers.origin === auth.appOrigin && request.url.startsWith('/api/')) {
      reply.header('Access-Control-Allow-Origin',auth.appOrigin).header('Vary','Origin');
      reply.header('Access-Control-Allow-Methods','GET,POST,PUT,PATCH,DELETE,OPTIONS');
      // The App binds resource reads by these headers; it must be able to send and read them cross-origin.
      reply.header('Access-Control-Expose-Headers','X-Ours-Workspace-Auth, X-Ours-Request-Id, X-Resource-Producer, X-Resource-Revision, X-Resource-Source-Generation, X-Resource-Source-Position, X-Resource-Connection, X-Resource-View, X-Resource-Epoch, X-Resource-Baseline');
      reply.header('Access-Control-Allow-Headers','Authorization,Content-Type,X-CSRF-Token,Idempotency-Key,X-Ours-Messenger-CSRF,X-Resource-Connection,X-Resource-View,X-Resource-Epoch,X-Resource-Baseline');
      if (request.method === 'OPTIONS') {auth.validateBoundary(request,false);return reply.code(204).send();}
    }
    auth.validateBoundary(request, false);
  });

  app.addHook('onResponse',async(request,reply)=>{
    if(reply.statusCode<400 && ['POST','PUT','PATCH','DELETE'].includes(request.method) && !request.url.includes('/resource-subscriptions')) {
      publishFleetResourceCommit(services.configuration?.path??defaultConfigPath());
      publishFleetResourceCommit(stateRoot());
    }
  });

  app.post<{ Params: { id: string } }>('/api/v1/layout-bindings/:id/control', async request => {
    // Initial support is direct same-host Fleet-to-Fleet transport.
    const forwarded = Object.keys(request.headers).some(name =>
      name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-real-ip' || name === 'via');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) || forwarded)
      throw new FleetError('forbidden', 'layout bindings require direct loopback access');
    // Machine credentials cannot authenticate browser or lifecycle routes.
    if (request.headers.origin) auth.validateBoundary(request, true);
    if (!services.layoutBindings) throw new FleetError('capability_unavailable', 'layout bindings unavailable');
    return services.layoutBindings.control(request.params.id, request.headers.authorization, request.body);
  });

  app.setErrorHandler(async (error, request, reply) => {
    if(error instanceof ResourceBindingError)return reply.code(error.status).send({error:{code:'resource_binding',message:error.message}});
    const privateToolParseError = ['/api/v1/roles/:id/ours/call', '/api/v1/layout-bindings/:id/control'].includes(request.routeOptions.url ?? '')
      && error instanceof Error && 'code' in error
      && typeof error.code === 'string' && error.code.startsWith('FST_ERR_CTP_');
    const fleetError = normalizeError(privateToolParseError
      ? new FleetError('invalid_request', 'expected a valid JSON tool request') : error, request.id);
    await audit.record({
      requestId: request.id, action: `${request.method} ${request.routeOptions.url ?? request.url}`,
      result: 'rejected', errorCode: fleetError.code,
    });
    if (error instanceof WorkspaceDeviceAuthError) reply.header('X-Ours-Workspace-Auth', 'rejected');
    if (fleetError.code === 'unauthorized') reply.header('X-Ours-Request-Id', request.id);
    reply.code(statusFor(fleetError.code)).send({ error: fleetError.toJSON() });
  });

  registerAgentPrivacy(app,auth);
  registerModelSettings(app,'/api/v1/roles/:id/model-settings',async(req,change)=>{
    const session=auth.authenticate(req,!!change);
    const id=(req.params as {id:string}).id;
    const control=await services.session(id);
    if (!control.configureModel) throw new FleetError('capability_unavailable','Model settings are not supported.');
    try{
      const data=await control.configureModel(change,{codexModels:services.codexModels,claudeModels:services.claudeModels});
      if(change)await audit.record({requestId:req.id,browser:session.id,roleId:id,action:'session.model_settings',result:data.error??'applied'});
      return data;
    }catch(error){
      if(error instanceof FleetError&&error.code==='capability_unavailable')throw error;
      throw new FleetError('offline','Could not confirm session settings.');
    }
  });
  const boundedChannels=channelReads();
  registerChatRoutes(app,services,auth,boundedChannels);
  registerAgentProfile(app,auth);
  registerChannels(app,auth,services,boundedChannels);
  const configurationForTeams = services.configuration;
  if (configurationForTeams) {
    const consent = new TeamConsent(() => teamInputs(auth.workspaceIdentity().workspaceId, configurationForTeams));
    registerTeamConsentRoutes(app, consent, (request, mutation) => auth.authenticate(request, mutation));
  }
  registerConversationStream(app, services, auth);
  if (services.nativeClaude) registerNativeClaudeRoutes(app, auth, services.nativeClaude);
  if (services.nativeCodex) registerNativeCodexRoutes(app, auth, services.nativeCodex);
  if (services.telegram) registerTelegramRoutes(app, auth, {
    ...services.telegram,
    // A primary-channel change reaches a running Assistant as a Fleet notice: a technical origin (`fleet_monitor`,
    // no retained body) that is never shown or counted as Owner input, and never interrupts its current turn. The
    // authenticated Owner action that caused it is audited here. Not running or an older supervisor: false, and the
    // briefing carries it from its next start.
    notifyAssistant: async (text, request) => {
      const session = auth.authenticate(request, true);
      let control: Awaited<ReturnType<typeof services.session>>;
      try { control = await services.session('Assistant'); } catch { return false; }
      if (!control.fleetNotice) return false;
      let receipt: { state: string };
      try { receipt = await control.fleetNotice('owner_channel', text); }
      catch (error) {
        if (error instanceof FleetError && ['capability_unavailable', 'offline', 'control_unavailable'].includes(error.code)) return false;
        throw error;
      }
      await audit.record({
        requestId: request.id, browser: session.id, roleId: 'Assistant', action: 'session.fleet_notice', result: receipt.state,
        bytes: Buffer.byteLength(text), digest: createHmac('sha256', digestKey).update(text).digest('hex').slice(0, 24),
      });
      return true;
    },
  });
  registerFileReferenceRoutes(app, services, auth);
  registerStatusAnswerRoutes(app, services, auth, digestKey, audit);

  app.post('/api/v1/auth/exchange', async (request, reply) => {
    const { session, device } = auth.exchange(request);
    setAuthCookies(reply, session.id, device.token, auth.secureCookies);
    await audit.record({ requestId: request.id, browser: session.id, action: 'auth.exchange', result: 'succeeded' });
    return { csrfToken: session.csrf, expiresAt: new Date(session.absoluteExpiresAt).toISOString() };
  });

  app.get('/api/v1/auth/mode', async () => ({
    mode: auth.mode,
    warning: auth.mode === 'none'
      ? 'Unprotected mode: anyone who can reach this address can control the fleet.' : undefined,
  }));

  app.post('/api/v1/auth/login', async (request, reply) => {
    const { session, device } = auth.login(request, String((request.body as { password?: unknown })?.password ?? ''));
    setAuthCookies(reply, session.id, device.token, auth.secureCookies);
    await audit.record({ requestId: request.id, browser: session.id, action: 'auth.password', result: 'succeeded' });
    return { csrfToken: session.csrf, expiresAt: new Date(session.absoluteExpiresAt).toISOString() };
  });

  app.post('/api/v1/auth/anonymous', async (request, reply) => {
    const session = auth.anonymous(request);
    setSessionCookie(reply, session.id, auth.secureCookies);
    return { csrfToken: session.csrf, expiresAt: new Date(session.absoluteExpiresAt).toISOString() };
  });

  app.post('/api/v1/auth/resume', async (request, reply) => {
    const { session, device } = auth.resume(request);
    setAuthCookies(reply, session.id, device.token, auth.secureCookies);
    await audit.record({ requestId: request.id, browser: session.id, action: 'auth.resume', result: 'succeeded' });
    return { csrfToken: session.csrf, expiresAt: new Date(session.absoluteExpiresAt).toISOString() };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    auth.logout(request);
    clearAuthCookies(reply);
    await audit.record({ requestId: request.id, action: 'auth.logout', result: 'succeeded' });
    return { ok: true };
  });

  app.get('/api/v1/auth/session', async request => {
    const session = auth.authenticate(request);
    return { csrfToken: session.csrf, expiresAt: new Date(session.absoluteExpiresAt).toISOString() };
  });

  app.get('/api/v1/workspace/identity',async () => auth.workspaceIdentity());
  app.post('/api/v1/devices/enroll',async (request,reply) => {
    reply.header('Cache-Control','no-store');
    const input=request.body as { enrollment: string; workspaceId: string; label: string; credential?: unknown };
    if (!input) throw new FleetError('invalid_request','device enrollment body required');
    return auth.enrollWorkspace(request,input);
  });
  // Refresh credentials travel between the account server and this host; these routes refuse browsers.
  const refreshInput=(request: { body: unknown }, name: 'refreshToken' | 'refreshHash') => {
    const value=(request.body as Record<string, unknown> | null)?.[name];
    if (typeof value!=='string') throw new FleetError('invalid_request',`${name} is required`);
    return value;
  };
  app.post('/api/v1/devices/refresh',async (request,reply) => {
    reply.header('Cache-Control','no-store');
    return auth.refreshWorkspace(request,refreshInput(request,'refreshToken'));
  });
  app.post('/api/v1/devices/exchange',async (request,reply) => {
    reply.header('Cache-Control','no-store');
    return auth.exchangeWorkspace(request);
  });
  app.post('/api/v1/devices/revoke',async request => ({revoked:auth.revokeWorkspaceRefresh(request,refreshInput(request,'refreshHash'))}));
  app.post('/api/v1/devices/link',async (request,reply) => {
    const proof=(request.body as Record<string, unknown> | null)?.refreshToken;
    if (proof!==undefined) {
      reply.header('Cache-Control','no-store');
      const {enrollment,enrollmentExpiresAt,...credentials}=auth.linkWorkspaceDevice(request,refreshInput(request,'refreshToken'));
      return {...credentials,code:{version:1,origin:auth.origin,enrollment,workspaceId:credentials.workspaceId,expiresAt:enrollmentExpiresAt}};
    }
    const session=auth.authenticate(request,true);
    // A short-lived access credential must not be able to create a lasting one.
    if (session.rotating) throw new FleetError('forbidden','linking another device requires this link\'s refresh credential');
    return {version:1,origin:auth.origin,...auth.workspaceEnrollment(session.id)};
  });
  app.get('/api/v1/devices/current',async request => {
    const session=auth.authenticate(request);
    if (!session.id.startsWith('workspace:')) throw new FleetError('resource_not_found','no workspace device');
    return {deviceId:session.id.slice(10),authorizedUntil:session.absoluteExpiresAt};
  });
  app.get('/api/v1/devices',async request => {auth.authenticate(request);return {devices:auth.listWorkspaceDevices()};});
  app.delete<{Params:{id:string}}>('/api/v1/devices/:id',async request => {auth.authenticate(request,true);auth.revokeWorkspaceDevice(request.params.id);return {revoked:true};});

  app.get('/api/v1/meta', async request => {
    auth.authenticate(request);
    return {
      version: VERSION, api: { major: 1, minor: 1 },
      websocketProtocols: [
        'ours-fleet-events.v1', 'ours-fleet-conversation.v1',
      ],
      auditDegraded: audit.degraded,
    };
  });

  let onboardingObserved: { owner: string; revision: unknown; payload: Record<string, unknown> } | undefined;
  app.get<{ Querystring: { view?: string } }>('/api/v1/onboarding',async request=>{
    const browser=auth.authenticate(request);
    const revision=services.configuration?.read().revision;
    // Opening an existing workspace needs configuration state, not CLI/account discovery.
    // Keep the full report for the setup screens and older App clients.
    if(request.query.view==='state')return {configured:onboardingConfigured()};
    const harnesses=await Promise.all((['codex','claude-code'] as const).map(async harness=>{
      try{return {harness,...await getAdapter(harness).checkPrereqs()};}catch{return {harness,ok:false,checks:[{name:'availability',ok:false,detail:'Harness checks unavailable'}]};}
    }));
    // The catalog is each adapter's maintained models, narrowed to what the active Codex account offers.
    const capabilities=await harnessCapabilities({harnesses:['codex','claude-code'],codexModels:services.codexModels,checkReadiness:false});
    const codex=capabilities.harnesses.find(item=>item.harness==='codex');
    const catalog=capabilities.harnesses.flatMap(item=>item.models.filter(model=>model.available && model.efforts!==null)
      .map(model=>({harness:item.harness,session:'acp',model:model.id,label:model.label,efforts:model.efforts})));
    const payload = {harnesses,catalog,...(codex?.discovery?{codexModels:codex.discovery}:{}),providers:services.subscriptions ? await services.subscriptions.list() : [],coordinator:'Assistant',configured:onboardingConfigured()};
    if(revision===services.configuration?.read().revision) { onboardingObserved={owner:browser.id,revision,payload}; events.publish('onboarding.changed',{}); }
    return payload;
  });

  // First-time setup is what creates the persistent coordinator. A configuration that loads and
  // has it is set up, whatever its brains are called; its models are then changed by editing it.
  const onboardingConfigured=():boolean=>{
    if(!services.configuration)return false;
    try{return Boolean(services.configuration.read(false).model.agents.Assistant);}catch{return false;}
  };
  let onboardingSetupQueue:Promise<unknown>=Promise.resolve();

  app.post('/api/v1/onboarding/setup',async request=>{
    auth.authenticate(request,true);
    if(!services.configuration || !services.onboardingSetup)throw new FleetError('capability_unavailable','first-time Fleet setup is unavailable');
    const tourLanguage = setupTourLanguage((request.body as { tourLanguage?: unknown } | undefined)?.tourLanguage);
    const requested=(request.body as {models?:Record<string,{harness?:unknown;model?:unknown;effort?:unknown}>}|undefined)?.models;
    const capabilities=await harnessCapabilities({harnesses:['codex','claude-code'],codexModels:services.codexModels,checkReadiness:false});
    const models={} as Record<WorkKind,PurposeChoice>;
    for(const work of ONBOARDING_WORK){
      const choice=requested?.[work];
      const label=PURPOSE_BRAINS[work].label;
      if(!choice || typeof choice!=='object' || !('effort' in choice))
        throw new FleetError('invalid_request',`choose a harness, model and effort for the ${label} Brain`);
      const {harness,model,effort}=choice as {harness?:unknown;model?:unknown;effort?:unknown};
      if(typeof harness!=='string' || typeof model!=='string' || (effort!==null && typeof effort!=='string'))
        throw new FleetError('invalid_request',`choose a harness, model and effort for the ${label} Brain`);
      const check=validateBrainChoice(capabilities,{harness,session:'acp',model,effort});
      // Setup offers the adapters' maintained models only, each with an explicit effort when it has one.
      if(!check.ok)throw new FleetError('invalid_request',`${label} Brain: ${check.message}`);
      if(!check.model || check.model.source!=='adapter')throw new FleetError('invalid_request',`${label} Brain: choose a supported model`);
      if(check.model.efforts?.length && effort===null)
        throw new FleetError('invalid_request',`${label} Brain: choose an effort for ${check.model.label} (${check.model.efforts.join(', ')})`);
      models[work]={harness:harness as PurposeChoice['harness'],session:'acp',model,effort:effort as string|null};
    }
    let assistantPermissions: InitAnswers['assistantPermissions'];
    try {
      assistantPermissions = setupPermissions((request.body as { assistantPermissions?: unknown }).assistantPermissions, models.coordination.harness);
    } catch (error) {
      throw new FleetError('invalid_request', (error as Error).message);
    }
    const chosen=Object.values(models);
    const subscriptions=[...new Set(chosen.map(model=>model.harness==='codex'?'codex':'claude'))] as Subscription[];
    const oneModel=new Set(chosen.map(model=>`${model.harness}\0${model.model}`)).size===1;
    const configuration=services.configuration,setup=services.onboardingSetup;
    // One setup at a time: the first-time check and the publication it guards must not interleave.
    const run=onboardingSetupQueue.then(async()=>{
      if(onboardingConfigured())throw new FleetError('conflict','Fleet is already set up; change its models in the configuration');
      // Recoverable enrollment: this account is fresh before setup runs, so an interrupted setup never reads as existing.
      beginOnboardingSetup();
      try{await setup({subscriptions,assignmentStrategy:oneModel?'one-model':'per-job',models,...(assistantPermissions ? {assistantPermissions} : {})}, (request.body as {personalChat?:unknown}).personalChat === true);}
      catch(error){
        if(error instanceof PurposeBrainConflictError)throw new FleetError('conflict',error.message);
        throw new FleetError('backend_failure',`Fleet setup did not complete: ${(error as Error).message}`);
      }
      // Setup preserves files it finds, so confirm each prepared agent now resolves to exactly the chosen triple.
      const published=configuration.read(true).model,brains=published.brains ?? {};
      const brainOf=(holder:Record<string,unknown>|undefined)=>brains[String((holder?.brain as {ref?:unknown}|undefined)?.ref ?? '')];
      const assigned:Record<WorkKind,Record<string,unknown>|undefined>={coordination:brainOf(published.agents.Assistant),development:brainOf(published.agent_templates?.Developer),review:brainOf(published.agent_templates?.Critic)};
      for(const work of ONBOARDING_WORK)if(assigned[work]?.harness!==models[work].harness || assigned[work]?.model!==models[work].model || assigned[work]?.session!==models[work].session || (assigned[work]?.effort ?? null)!==models[work].effort)
        throw new FleetError('conflict','Fleet was set up with different models; review its configuration');
      if (assistantPermissions) {
        const actual = published.agents.Assistant.permissions as InitAnswers['assistantPermissions'];
        if (actual?.approval !== assistantPermissions.approval || actual?.filesystem !== assistantPermissions.filesystem)
          throw new FleetError('conflict','Review the existing Assistant permissions before starting');
      }
      // The App can opt into Feed updates. Older clients still own their tour.
      if ((request.body as { welcomeFeed?: boolean }).welcomeFeed === true) {
        createWelcomeFeed();
        startOnboardingTour(new Date(), undefined, true);
      } else startOnboardingTour(new Date(), tourLanguage);
      return {configured:true};
    });
    onboardingSetupQueue=run.catch(()=>{});
    return run;
  });

  // The guided tour's record for this account (per Fleet home on the host): never per browser, device or App version.
  app.get('/api/v1/onboarding/tour', async request => {
    auth.authenticate(request);
    return onboardingTour(onboardingConfigured());
  });
  app.post('/api/v1/onboarding/tour', async request => {
    const session = auth.authenticate(request, true);
    const body = (request.body ?? {}) as { checkpoint?: unknown; language?: unknown; state?: unknown; workspace?: unknown; brainApply?: unknown; brainApplyOwner?: unknown; notify?: unknown };
    const row = updateOnboardingTour({ checkpoint: body.checkpoint, language: body.language, state: body.state, brainApply: body.brainApply, brainApplyOwner: body.brainApplyOwner, ...(body.workspace !== undefined ? { workspace: body.workspace } : {}) });
    // End tour: once the ending is written (only an active tour gets here), the Assistant is told, best effort; the
    // ending never waits for it or depends on it.
    if (body.notify === true && body.state === 'completed') {
      try {
        const control = await services.session('Assistant');
        if (control.submitPromptV2) {
          const text = 'End the tour.';
          const receipt = await control.submitPromptV2({ commandId: `tour-end-${randomBytes(12).toString('hex')}`, text, source: 'owner_admin_console', actorBrowserSession: 'onboarding-tour' });
          await audit.record({ requestId: request.id, browser: session.id, roleId: 'Assistant', action: 'session.submit_prompt', result: receipt.state,
            bytes: Buffer.byteLength(text), digest: createHmac('sha256', digestKey).update(text).digest('hex').slice(0, 24) });
        }
      } catch { /* the tour is ended either way */ }
    }
    return row;
  });
  // A tour message to the Assistant, captured for one workspace: reserved in that workspace's record before it is
  // sent, sent with its command id (admitted once), then applied there. Any device resumes a reserved one by its id.
  app.post('/api/v1/onboarding/tour/transition', async request => {
    const session = auth.authenticate(request, true);
    const reserved = reserveTourTransition((request.body ?? {}) as Record<string, unknown>);
    if ('applied' in reserved) return reserved.row;
    const { transition } = reserved;
    const control = await services.session('Assistant');
    if (!control.submitPromptV2) throw new FleetError('capability_unavailable', 'Your Assistant can’t take tour messages right now.');
    // Checked again after the wait, with no await before the send starts: an ending (or another request applying it)
    // that landed meanwhile means nothing is sent.
    const workspace = reserved.row.workspace;
    if (!reservedTourTransition(transition.commandId, workspace)) {
      const row = readOnboardingTour(workspace);
      if (!row) throw new FleetError('stale_state', 'The tour starts once Fleet setup is complete.');
      if (row.lastCommandId === transition.commandId) return row;
      throw new FleetError('stale_state', `The tour was already ${row.state === 'active' ? 'moved on' : row.state}.`);
    }
    const receipt = await control.submitPromptV2({ commandId: transition.commandId, text: transition.text, source: 'owner_admin_console', actorBrowserSession: 'onboarding-tour' });
    await audit.record({ requestId: request.id, browser: session.id, roleId: 'Assistant', action: 'session.submit_prompt', result: receipt.state,
      bytes: Buffer.byteLength(transition.text), digest: createHmac('sha256', digestKey).update(transition.text).digest('hex').slice(0, 24) });
    return applyTourTransition(transition.commandId, workspace);
  });

  app.get('/api/v1/harness-capabilities', async request => {
    auth.authenticate(request);
    return harnessCapabilities({codexModels:services.codexModels,claudeModels:services.claudeModels});
  });

  app.get('/api/v1/creation-capabilities', async request => {
    auth.authenticate(request);
    return services.creation.capabilities();
  });

  // A new agent's own harness/model/effort must be one its adapter supports; saved Brains are used as they are.
  const checkBrainChoice=async(brain:object|undefined)=>{
    if(!brain || typeof brain!=='object')return;
    const value=brain as Record<string,unknown>;
    const check=validateBrainChoice(await harnessCapabilities({harnesses:[String(value.harness)],codexModels:services.codexModels,claudeModels:services.claudeModels,checkReadiness:false}),{
      harness:String(value.harness),session:value.session as string|undefined,
      model:value.model as string|null|undefined,effort:value.effort as string|undefined});
    if(!check.ok)throw new FleetError('invalid_request',`Brain: ${check.message}`);
    const missing=await services.harnessMissing?.(String(value.harness));
    if(missing)throw new FleetError('prerequisite_unavailable',`Brain: ${missing}`);
  };
  const checkInlineBrain=(creation:CreateRoleSessionRequest|undefined)=>
    checkBrainChoice((creation as {brain?:{inline?:object}}|undefined)?.brain?.inline);

  app.post('/api/v1/roles/preview', async request => {
    auth.authenticate(request, true);
    await checkInlineBrain(request.body as CreateRoleSessionRequest);
    return services.creation.preview(request.body as CreateRoleSessionRequest);
  });

  app.post('/api/v1/roles', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as { request?: CreateRoleSessionRequest; previewHash?: string };
    const idempotencyKey = String(request.headers['idempotency-key'] ?? '');
    if (!body?.request || !body.previewHash)
      throw new FleetError('invalid_request', 'request and previewHash are required');
    const action = await services.creation.create(
      body.request, body.previewHash, idempotencyKey, session.id, checkInlineBrain);
    events.publish('creation.changed', action, action.roleId);
    reply.header('Location', `/api/v1/creation-actions/${encodeURIComponent(action.actionId)}`);
    reply.code(202);
    return action;
  });

  app.get('/api/v1/roles', async request => {
    auth.authenticate(request);
    const query = request.query as { includeTemporary?: string };
    // Unbound REST retains the existing problem-bearing inventory. Bound reads
    // are handled by the strict resource preHandler before this route.
    services.invalidateResourceCaches?.();
    return { roles: withChatModes(await services.query.list(query.includeTemporary === 'true')) };
  });

  const taskApi = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); }
    catch (error) {
      if (error instanceof TaskListError) {
        const code = error.code === 'list_not_found' ? 'resource_not_found'
          : ['duplicate_name', 'destination_required', 'same_destination', 'default_immutable'].includes(error.code)
            ? 'conflict' : 'invalid_request';
        throw new FleetError(code, error.message);
      }
      if (error instanceof MissionKeyError)
        throw new FleetError(error.code === 'invalid_prefix' ? 'invalid_request' : 'conflict', error.message,
          { details: { reason: error.code } });
      if (error instanceof TaskStateError && 'accepted' in error && error.accepted === false) return Promise.reject(Object.assign(new FleetError('invalid_request',error.message),{memberNotAccepted:true}));
      if (error instanceof TaskStateError) {
        throw new FleetError(error.message.startsWith('task not found:') ? 'resource_not_found' : 'conflict', error.message);
      }
      throw error;
    }
  };
  /** Canonical task ID for a `:id` param holding an ID or a mission key; call only after authentication. */
  const taskRef = (request: { params: unknown }, options: { allowDeleted?: boolean } = {}): string => {
    const ref = String((request.params as { id?: unknown }).id ?? '');
    try { return resolveTaskRef(ref, options); }
    catch (error) {
      if (error instanceof MissionKeyError) throw new FleetError('resource_not_found', error.message);
      if (error instanceof TaskStateError)
        throw new FleetError(error.message.startsWith('task not found:') ? 'resource_not_found' : 'invalid_request', error.message);
      throw error;
    }
  };
  const reviewApi = async <T>(fn: () => T | Promise<T>): Promise<T> => taskApi(async () => {
    try { return await fn(); }
    catch (error) {
      if (error instanceof TaskReviewError) {
        const code = error.code === 'not_found' ? 'resource_not_found' : error.code === 'limit_exceeded' ? 'conflict' : error.code;
        throw new FleetError(code, error.message);
      }
      if (error instanceof TaskStateError && error.message.startsWith('invalid task ID'))
        throw new FleetError('resource_not_found', 'task not found');
      throw error;
    }
  });
  /** Browser task payloads carry Progress/To review counts; bodies have their own routes. */
  const wireTask = <T extends TaskRecord>(task: T) => {
    const { progress: _progress, review: _review, member_naming: _naming,
      assistant_telegram_route: _route, assistant_intent, assistant_team, ...rest } = task;
    // The pinned layout belongs to this task. Its grants and delivery proof stay on the host.
    const pinned = !!(assistant_intent && assistant_team && task.layout);
    return { ...rest, ...(pinned ? { assistant_layout: true } : {}), ...taskContributionSummary(task), working_files: workingFilesSummary(task) };
  };
  const wireTaskResult = <T>(result: T): T => {
    const value = result as Record<string, unknown> | undefined;
    if (value && typeof value === 'object' && value.task && typeof value.task === 'object')
      return { ...value, task: wireTask(value.task as TaskRecord) } as T;
    return result;
  };
  const requireTaskRooms = (): TaskRoomApplicationService => {
    if (!services.taskRooms) throw new FleetError('capability_unavailable', 'task operations are unavailable');
    return services.taskRooms;
  };

  const projectTasks = async (query: Record<string,string|undefined>, strict = true) => {
    const states = ['backlog', 'provisioning', 'active', 'review', 'done', 'cancelled', 'failed'];
    if (query.state && query.state !== 'all' && !states.includes(query.state))
      throw new FleetError('invalid_request', 'invalid task state filter');
    if (query.groupByList !== undefined && !['true', 'false'].includes(query.groupByList))
      throw new FleetError('invalid_request', 'groupByList must be true or false');
    if (query.includeDeleting !== undefined && !['true', 'false'].includes(query.includeDeleting))
      throw new FleetError('invalid_request', 'includeDeleting must be true or false');
    const state = query.state && query.state !== 'all' ? query.state as import('../rooms-tasks/types.js').TaskState : undefined;
    const filter = { strict, ...(state ? { state } : {}), ...(query.list ? { list: query.list } : {}),
      ...(query.includeDeleting === 'true' ? { includeDeleting: true } : {}) };
    const api = requireTaskRooms();
    // Navigation totals cover every task in scope, not only the filtered or visible cards.
    const unreadTotal = () => api.listTasks({ strict, ...(query.includeDeleting === 'true' ? { includeDeleting: true } : {}) })
      .reduce((sum, task) => { const unread = contributionUnread(task); return sum + unread.progress + (unread.review ? 1 : 0); }, 0);
    return taskApi(() => query.groupByList === 'true'
      ? { groups: api.groupedTasks(filter).map(group => ({ ...group, tasks: group.tasks.map(task => wireTask(api.withLayoutRooms(task))) })), contribution_unread_total: unreadTotal() }
      : { tasks: api.listTasks(filter).map(task => wireTask(api.withLayoutRooms(task))), contribution_unread_total: unreadTotal() });
  };
  // Live agent activity comes from each managed session runtime, never from file observation.
  const runtimeActivity = services.observeRole ? new RuntimeActivity({ observeRole: (id, listener) => services.observeRole!(id, listener) }) : undefined;
  app.addHook('onClose', async () => runtimeActivity?.close());
  let activityAligned = false;
  const managedRoleIds = (rows: Array<{ role: { id: string; configured?: boolean; lifetime?: string; nativeParticipation?: unknown } }>) =>
    rows.filter(row => !row.role.nativeParticipation).map(row => row.role.id);
  const project = async (descriptor: ResourceDescriptor, signal: AbortSignal, owner = ''): Promise<unknown> => {
    signal.throwIfAborted(); services.invalidateResourceCaches?.();
    // Role projections load the configuration: fence this capture on its external inputs too.
    if(['directory','roles','previews'].includes(descriptor.resource))services.configuration?.observeValidationInputs();
    switch(descriptor.resource) {
      case 'task-layout':
        try {return {layout:await taskApi(()=>requireTaskRooms().taskLayout(descriptor.entityId!))};}
        catch(error) {if((error as any)?.code==='task_not_found' || (error as any)?.code==='resource_not_found')return {deleted:true,id:descriptor.entityId};throw error;}
      case 'creation-action': return services.creation.get(descriptor.entityId!) ?? {deleted:true,id:descriptor.entityId};
      case 'action': return services.commands.get(descriptor.entityId!) ?? {deleted:true,id:descriptor.entityId};
      case 'member-addition':
        try{return await taskApi(()=>requireTaskRooms().memberAddition(descriptor.entityId!,descriptor.receiptId!));}
        catch(error){if(['task_not_found','resource_not_found'].includes((error as any)?.code) || (error as Error)?.message==='Member request not found')return {deleted:true,id:descriptor.receiptId};throw error;}
      case 'login':
        // A foreign login must never be delivered, including its URL/device code.
        try{return subscriptions().login(descriptor.entityId!,owner).view();}
        catch(error){if((error as any)?.code==='resource_not_found')return {deleted:true,id:descriptor.entityId};throw error;}
      case 'subscriptions': return {providers:await subscriptions().list(true)};
      case 'onboarding-health': {
        const revision=services.configuration?.read().revision;
        if(onboardingObserved && onboardingObserved.revision!==revision)onboardingObserved=undefined;
        const observed=onboardingObserved?.owner===owner ? onboardingObserved : undefined;
        return {...observed?.payload,observationCurrent:!!observed,configured:onboardingConfigured(),providers:services.subscriptions?await services.subscriptions.list(true):[]};
      }

      case 'runtime-activity': {
        if (!runtimeActivity) throw new FleetError('capability_unavailable', 'runtime activity is unavailable');
        // Pure runtime state. The role set is aligned once at bootstrap and then by
        // structural directory/roles projections, never on an activity publication.
        if (!activityAligned) { runtimeActivity.sync(managedRoleIds((await services.repository.list(true)).map(role => ({ role })))); activityAligned = true; }
        const checks: Array<()=>boolean> = [];
        const roles = Object.fromEntries(Object.entries(runtimeActivity.snapshot()).map(([id,row])=>{
          if (!row.detail) return [id, publicActivity(row)];
          const allowed = transcriptAccess(id);
          if (!allowed()) return [id, publicActivity(row)];
          checks.push(allowed);
          return [id, publicActivity(row,true)];
        }));
        return guardResourcePayload({roles},()=>checks.every(allowed=>allowed()));
      }
      case 'roles': {
        const roles = await services.query.list(descriptor.includeTemporary ?? false, true);
        if (descriptor.includeTemporary && runtimeActivity) { runtimeActivity.sync(managedRoleIds(roles)); activityAligned = true; }
        return {roles:withChatModes(roles)};
      }
      case 'tasks': return projectTasks({state:descriptor.state,list:descriptor.list,groupByList:String(descriptor.groupByList??false),includeDeleting:String(descriptor.includeDeleting??false)});
      case 'task-lists': return {lists:requireTaskRooms().listTaskLists()};
      // The first feed page of one scope; every committed status, Progress or review change re-projects it.
      case 'assistant-chat':return chatSummary();
      case 'agent-chats':return agentChatSummaries();
      case 'channel-access':return channelAccess();
      case 'statuses': try {
        const scope=descriptor.scope??'global';
        return listFeed(feedScope({scope,...(scope==='agent'?{agent:descriptor.entityId}:scope==='mission'?{task:descriptor.entityId}:{})}));
      } catch(error){throw statusFleetError(error);}
      case 'configuration':
        if(!services.configuration)throw new FleetError('capability_unavailable','fleet configuration editing is unavailable');
        return {...services.configuration.read(descriptor.includeDefinitions??false), provenance:services.presetProvenance?.read() ?? null};
      case 'directory': {
        const [roles,tasks]=await Promise.all([services.query.list(true,true),projectTasks({})]);
        if (runtimeActivity) { runtimeActivity.sync(managedRoleIds(roles)); activityAligned = true; }
        const {tasks:rows,contribution_unread_total}=tasks as {tasks:unknown[];contribution_unread_total:number};
        return {roles:withChatModes(roles),tasks:rows,contribution_unread_total,lists:requireTaskRooms().listTaskLists()};
      }
      case 'previews': {
        const roles=await services.repository.list(true),selected=new Map(roles.map(role=>[role.id,role]));
        const previews:Record<string,unknown>={};
        const checks:Array<()=>boolean>=[];
        for(const id of descriptor.ids??[]) {
          signal.throwIfAborted(); const role=selected.get(id),dir=role && services.repository.stateDir(role);
          if(!role)continue;
          try {
            const personal=id==='Assistant'?chatConfig():undefined;
            if(personal){
              checks.push(()=>{try{return chatConfig()?.scope===personal.scope;}catch{return false;}});
              const preview=chatPreview();
              previews[id]=descriptor.activityOnly?{at:preview?.at??''}:preview;
              continue;
            }
            const allowed=transcriptAccess(id);
            if(!allowed()) {
              previews[id]=descriptor.activityOnly?{at:''}:{text:'',at:''};
              continue;
            }
            checks.push(allowed);
            previews[id]=descriptor.activityOnly ? (dir ? await conversationActivity(dir,signal) : {at:''})
              : dir ? await conversationPreview(dir,signal) : {text:'No recent agent output',at:''};
          } catch {
            signal.throwIfAborted();
            // A damaged/unreadable ledger is unavailable, not empty or removed.
            // Keep this selected row observable so a repair can refresh it,
            // without retiring previews for the other selected roles.
            previews[id]=descriptor.activityOnly ? {at:'',unavailable:true} : {text:'Preview unavailable',at:'',unavailable:true};
          }
        }
        return guardResourcePayload({previews},()=>checks.every(check=>check()));
      }
    }
  };
  const resources=new FleetResourceViews(services.resourceScope??{},project,()=>services.configuration?.resourceValidationInputs?.()??[],undefined,runtimeActivity);
  app.addHook('preClose',async()=>resources.close());
  app.get('/api/v1/resource-events', async (request,reply)=>{
    const browser=auth.authenticate(request);
    reply.hijack();
    // A hijacked reply bypasses Fastify headers: keep the exact-origin CORS and security headers.
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, Array.isArray(value) ? value : String(value));
    reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform',Connection:'keep-alive','X-Accel-Buffering':'no'});reply.raw.flushHeaders();
    const opened=resources.open(reply.raw,browser.id,()=>auth.sessionValid(browser));
    const binding=auth.bindTransport(browser,opened.close);
    reply.raw.once('close',()=>binding());
  });
  app.post('/api/v1/resource-subscriptions',async (request,reply)=>{
    const browser=auth.authenticate(request,true),body=request.body as any;
    const binding=resources.register(browser.id,String(body?.connectionId??''),String(body?.viewId??''),body?.subscriptionEpoch,body?.descriptor);
    const retire=()=>{
      if(reply.raw.writableFinished)return;
      try {resources.remove(browser.id,String(body.connectionId),String(body.viewId),body.subscriptionEpoch);} catch { /* Connection may already be closed. */ }
    };
    reply.raw.once('close',retire);
    reply.raw.once('finish',()=>reply.raw.off('close',retire));
    if(reply.raw.destroyed)retire();
    return binding;
  });
  app.delete('/api/v1/resource-subscriptions',async request=>{
    const browser=auth.authenticate(request,true),body=request.body as any;
    resources.remove(browser.id,String(body?.connectionId??''),String(body?.viewId??''),body?.subscriptionEpoch);return {removed:true};
  });
  // Bound reads return precisely the registered initial capture, never an unrelated GET.
  app.addHook('preHandler',async(request,reply)=>{
    if(request.method!=='GET' || !request.headers['x-resource-connection'])return;
    const browser=auth.authenticate(request),headers=request.headers;
    const baseline=await resources.bound(browser.id,String(headers['x-resource-connection']),String(headers['x-resource-view']),Number(headers['x-resource-epoch']),String(headers['x-resource-baseline']));
    const expected='/api/v1/'+baseline.descriptor.resource;
    if(request.url.split('?')[0]!==expected)throw new ResourceBindingError(409,'resource route mismatch');
    for(const name of ['Connection','View','Epoch','Baseline'])reply.header('X-Resource-'+name,String(headers['x-resource-'+name.toLowerCase()]));
    reply.header('X-Resource-Producer',baseline.producerGeneration).header('X-Resource-Revision',baseline.revision).header('X-Resource-Source-Generation',baseline.source.producerGeneration).header('X-Resource-Source-Position',baseline.source.position);
    if(!currentResourcePayload(baseline.payload))throw new ResourceBindingError(409,'resource access changed');
    return reply.send(baseline.payload);
  });
  for(const resource of ['task-layout','creation-action','action','member-addition','login','onboarding-health'] as const) app.get('/api/v1/'+resource,async()=>{throw new ResourceBindingError(409,'resource binding required');});
  app.get('/api/v1/channel-access',async request=>{auth.authenticate(request);return channelAccess()});
  app.get('/api/v1/assistant-chat',async request=>{auth.authenticate(request);return chatSummary()});
  app.get('/api/v1/runtime-activity',async request=>{auth.authenticate(request);const value=await project({viewId:'read',resource:'runtime-activity'},new AbortController().signal);if(!currentResourcePayload(value))throw new ResourceBindingError(409,'resource access changed');return value;});
  app.get('/api/v1/directory',async request=>{auth.authenticate(request);return project({viewId:'read',resource:'directory'},new AbortController().signal);});
  app.get('/api/v1/previews',async request=>{auth.authenticate(request);const query=request.query as any,ids=String(query.ids??'').split(',').filter(Boolean);return project(canonicalResourceDescriptor({viewId:'read',resource:'previews',ids,...(query.activityOnly==='true'?{activityOnly:true}:{})}),new AbortController().signal);});
  app.get('/api/v1/task-lists', async request => {
    auth.authenticate(request);
    return project({viewId:'read',resource:'task-lists'},new AbortController().signal);
  });
  app.post('/api/v1/task-lists', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as { name?: unknown; prefix?: unknown };
    const name = String(body?.name ?? '');
    if (body?.prefix !== undefined && typeof body.prefix !== 'string')
      throw new FleetError('invalid_request', 'prefix must be a string');
    const list = await taskApi(() => requireTaskRooms().createTaskList({ actor: { kind: 'local_control', surface: 'web' }, name,
      prefix: body?.prefix as string | undefined }));
    reply.code(201); return { list };
  });
  app.get('/api/v1/task-lists/prefix-suggestion', async request => {
    auth.authenticate(request);
    const name = String((request.query as { name?: unknown }).name ?? '');
    return { prefix: await taskApi(() => requireTaskRooms().suggestTaskListPrefix(name)) };
  });
  app.patch('/api/v1/task-lists/:name', async request => {
    auth.authenticate(request, true);
    const name = (request.params as { name: string }).name;
    const body = request.body as { name?: unknown; prefix?: unknown };
    if (body?.prefix !== undefined && typeof body.prefix !== 'string')
      throw new FleetError('invalid_request', 'prefix must be a string');
    if (body?.name === undefined && typeof body?.prefix === 'string')
      return { list: await taskApi(() => requireTaskRooms().setTaskListPrefix({ actor: { kind: 'local_control', surface: 'web' }, name, prefix: body.prefix as string })) };
    const newName = String(body?.name ?? '');
    return { list: await taskApi(() => requireTaskRooms().renameTaskList({ actor: { kind: 'local_control', surface: 'web' }, name, newName })) };
  });
  app.delete('/api/v1/task-lists/:name', async request => {
    auth.authenticate(request, true);
    const name = (request.params as { name: string }).name;
    const destination = (request.query as { destination?: string }).destination;
    return taskApi(() => requireTaskRooms().deleteTaskList({ actor: { kind: 'local_control', surface: 'web' }, name, destination }));
  });
  app.get('/api/v1/tasks', async request => {
    auth.authenticate(request);
    return projectTasks(request.query as Record<string,string>, false);
  });
  app.delete('/api/v1/tasks/:id', async (request, reply) => {
    auth.authenticate(request, true);
    const submitted = (request.params as { id: string }).id;
    const confirm = (request.query as { confirm?: string }).confirm;
    // Exact raw ref-twice confirmation is validated before existence or idempotency.
    if (confirm !== submitted)
      throw new FleetError('invalid_request', 'confirm must exactly repeat the task id or key');
    // A deleted key still maps to its canonical ID, so a repeated DELETE stays idempotent.
    const taskId = taskRef(request, { allowDeleted: true });
    const accepted = await taskApi(() => requireTaskRooms().requestTaskDeletion({
      actor: { kind: 'local_control', surface: 'web' }, taskId,
    }));
    if (accepted.status === 'already_absent')
      return { task_id: taskId, deleted: false, already_absent: true };
    // Cleanup runs in an external worker outside the request lifecycle; the
    // request waits boundedly and reports pending — never fabricated success.
    const outcome = await requireTaskRooms().launchTaskDeletionWorker({ taskId, waitMs: 5_000 });
    if (outcome.deleted) return { task_id: taskId, deleted: true };
    reply.code(202);
    return {
      task_id: taskId, accepted: true, deletion: 'pending',
      ...(outcome.error ? { error: outcome.error } : {}),
      recovery: `Repeat DELETE /api/v1/tasks/${submitted}?confirm=${submitted}.`,
    };
  });
  // Removes only the Done task's own working folder; the task, Progress, To review files and chat history stay.
  app.post('/api/v1/tasks/:id/working-files/remove', async request => {
    auth.authenticate(request, true);
    const result = await taskApi(() => requireTaskRooms().removeTaskWorkingFiles({
      actor: { kind: 'local_control', surface: 'web' }, taskId: taskRef(request),
    }));
    return { task: wireTask(result.task), result: result.result, mentions: result.mentions };
  });
  app.post('/api/v1/tasks', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as Record<string, unknown>;
    if (typeof body?.title !== 'string' || !body.title)
      throw new FleetError('invalid_request', 'title is required');
    // Omission selects a real built-in layout, never a legacy no-room task.
    if (body.layout !== undefined && (typeof body.layout !== 'string' || !body.layout))
      throw new FleetError('invalid_request', 'layout must be a non-empty room layout name, or omitted for the empty layout');
    if (body.template !== undefined || body.noRoom !== undefined)
      throw new FleetError('invalid_request', 'tasks use room layouts; template and noRoom are not accepted');
    const task = await taskApi(() => requireTaskRooms().createTask({
      actor: { kind: 'local_control', surface: 'web' }, title: body.title as string,
      brief: typeof body.brief === 'string' ? body.brief : undefined,
      backlog: body.backlog === true,
      list: typeof body.list === 'string' ? body.list : undefined,
      layout: body.layout === undefined ? EMPTY_TASK_LAYOUT : body.layout as string,
      deferLayoutStart: true,
      idempotencyKey: typeof request.headers['idempotency-key'] === 'string'
        ? request.headers['idempotency-key'] : undefined,
      origin: { type: 'web' },
    }));
    reply.code(201); return { task: wireTask(task) };
  });
  app.patch('/api/v1/tasks/:id/list', async request => {
    auth.authenticate(request, true);
    const taskId = taskRef(request);
    const list = String((request.body as { list?: unknown })?.list ?? '');
    return { task: wireTask(await taskApi(() => requireTaskRooms().moveTask({ actor: { kind: 'local_control', surface: 'web' }, taskId, list }))) };
  });

  app.patch('/api/v1/tasks/:id/description', async request => {
    auth.authenticate(request, true);
    const body = request.body as { brief?: unknown; expectedBrief?: unknown };
    if (typeof body?.brief !== 'string' || typeof body.expectedBrief !== 'string' || body.brief.length > 100_000)
      throw new FleetError('invalid_request', 'brief and expectedBrief must be strings; brief maximum is 100000 characters');
    return { task: wireTask(await taskApi(() => requireTaskRooms().editTaskDescription({
      actor: { kind: 'local_control', surface: 'web' }, taskId: taskRef(request),
      brief: body.brief as string, expectedBrief: body.expectedBrief as string,
    }))) };
  });

  app.get('/api/v1/tasks/:id', async request => {
    auth.authenticate(request);
    return wireTaskResult(await taskApi(() => requireTaskRooms().getTask(taskRef(request))));
  });
  app.get<{ Params: { id: string } }>('/api/v1/tasks/:id/progress', async request => {
    auth.authenticate(request);
    return { progress: await reviewApi(() => taskProgressSnapshot(taskRef(request))) };
  });
  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/progress', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as { text?: unknown; requestKey?: unknown };
    const header = request.headers['idempotency-key'];
    const requestKey = typeof body?.requestKey === 'string' ? body.requestKey : typeof header === 'string' ? header : undefined;
    if (typeof body?.text !== 'string' || (body.requestKey !== undefined && typeof body.requestKey !== 'string'))
      throw new FleetError('invalid_request', 'text must be a string; requestKey, when given, a string');
    const result = await reviewApi(() => appendTaskProgress(taskRef(request), {
      text: body.text as string, requestKey, author: { kind: 'local_control', surface: 'web' },
    }));
    if (!result.replayed) reply.code(201);
    return { entry: publicProgressEntry(result.entry), replayed: result.replayed };
  });
  /**
   * Progress and To review of every task, newest first, for the notification list. The first page
   * (no `before`) also carries the cutoff a bulk read may acknowledge up to: each task with unread
   * items as it was read, one task at a time (per task, not one atomic instant across tasks).
   */
  app.get('/api/v1/contributions', async request => {
    auth.authenticate(request);
    const query = request.query as Record<string, string | undefined>;
    if (query.unread !== undefined && !['true', 'false'].includes(query.unread))
      throw new FleetError('invalid_request', 'unread must be true or false');
    if (query.limit !== undefined && !/^\d{1,3}$/.test(query.limit))
      throw new FleetError('invalid_request', `limit must be 1-${CONTRIBUTION_PAGE_MAX}`);
    const page = await reviewApi(() => listTaskContributions({
      ...(query.before !== undefined ? { before: query.before } : {}),
      ...(query.limit !== undefined ? { limit: Number(query.limit) } : {}),
      unread: query.unread === 'true',
    }));
    const { cutoff, ...rest } = page;
    return query.before === undefined ? page : rest;
  });
  /** Bulk read up to a captured cutoff, at most `CONTRIBUTION_CUTOFF_MAX` tasks per request, with a result per task. */
  app.post('/api/v1/contributions/read', async request => {
    auth.authenticate(request, true);
    const cutoff = (request.body as { cutoff?: unknown })?.cutoff;
    const valid = (item: any) => !!item && typeof item === 'object' && Object.keys(item).length === 4
      && typeof item.task_id === 'string' && /^[0-9a-z]{9}[0-9a-f]{8}$/.test(item.task_id) && Number.isSafeInteger(item.progress) && item.progress >= 0
      && (item.progress_last === null || (typeof item.progress_last === 'string' && item.progress_last.length <= 64))
      && Number.isSafeInteger(item.review) && item.review >= 0;
    if (!Array.isArray(cutoff) || cutoff.length > CONTRIBUTION_CUTOFF_MAX || !cutoff.every(valid)
      || new Set(cutoff.map(item => item.task_id)).size !== cutoff.length)
      throw new FleetError('invalid_request', `cutoff must list at most ${CONTRIBUTION_CUTOFF_MAX} distinct tasks as captured`);
    return { results: await reviewApi(() => readTaskContributions(cutoff as ContributionCutoff[])) };
  });
  /** Acknowledge Progress entries the browser actually showed; returns the task's remaining unread. */
  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/progress/read', async request => {
    auth.authenticate(request, true);
    const ids = (request.body as { ids?: unknown })?.ids;
    if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== 'string' || id.length > 64))
      throw new FleetError('invalid_request', 'ids must be at most 200 progress entry IDs');
    return { unread: await reviewApi(() => acknowledgeTaskProgress(taskRef(request), ids as string[])) };
  });
  /** Acknowledge the To review revision the browser fetched and rendered. */
  app.post<{ Params: { id: string } }>('/api/v1/tasks/:id/review/read', async request => {
    auth.authenticate(request, true);
    const revision = (request.body as { revision?: unknown })?.revision;
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) throw new FleetError('invalid_request', 'revision must be a non-negative integer');
    return { unread: await reviewApi(() => acknowledgeTaskReview(taskRef(request), revision as number)) };
  });
  app.get<{ Params: { id: string } }>('/api/v1/tasks/:id/review', async request => {
    auth.authenticate(request);
    const review = await reviewApi(() => getTaskReview(taskRef(request)));
    return { review: review ? publicReview(review) : null };
  });
  app.put<{ Params: { id: string } }>('/api/v1/tasks/:id/review', async request => {
    auth.authenticate(request, true);
    const body = request.body as { markdown?: unknown; expectedMarkdown?: unknown };
    if (typeof body?.markdown !== 'string' || typeof body.expectedMarkdown !== 'string')
      throw new FleetError('invalid_request', 'markdown and expectedMarkdown must be strings');
    const review = await reviewApi(() => setTaskReviewMarkdown(taskRef(request), {
      markdown: body.markdown as string, expectedMarkdown: body.expectedMarkdown as string,
      author: { kind: 'local_control', surface: 'web' },
    }));
    return { review: publicReview(review) };
  });
  app.get<{ Params: { id: string; artifactId: string } }>('/api/v1/tasks/:id/review/artifacts/:artifactId', async (request, reply) => {
    auth.authenticate(request);
    const { artifact, bytes } = await reviewApi(() => readTaskReviewArtifact(taskRef(request), request.params.artifactId));
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name).replace(/'/g, '%27')}`);
    return reply.type('application/octet-stream').send(bytes);
  });
  app.post('/api/v1/tasks/:id/members', async (request, reply) => {
    auth.authenticate(request, true);
    const body=request.body as import('../rooms-tasks/add-member.js').AddMemberRequest;
    try {
      // A new manual harness/model/effort must be one the adapter supports; nothing is substituted.
      // A retry of an accepted request returns its receipt even if the account's models changed since.
      const result=await taskApi(()=>requireTaskRooms().addMember(taskRef(request),body,async member=>{
        if(typeof member.brain==='object')await checkBrainChoice(member.brain.inline);
      }));
      reply.code(result.state==='running'?202:200);return result;
    } catch(error) {
      if(error instanceof Error && 'memberNotAccepted' in error) return reply.code(409).send({error:{code:'member_not_accepted',message:error.message},accepted:false});
      throw error;
    }
  });
  app.get('/api/v1/tasks/:id/member-additions/:requestId', async request => {
    auth.authenticate(request);
    const {requestId}=request.params as {id:string;requestId:string};const id=taskRef(request);
    return taskApi(()=>requireTaskRooms().memberAddition(id,requestId));
  });
  // Attach/detach an existing session or agent to a mission, whatever started it. The same identity takes or leaves
  // the mission room's seat; nothing is recreated or restarted. A failed room operation answers with its error and
  // leaves the session where it was.
  const sessionMissions = () => requireTaskRooms().sessionMissions(sessionLookupFrom(() => services.query.list(true)));
  const associationResult = (receipt: Awaited<ReturnType<ReturnType<typeof sessionMissions>['attach']>>) => {
    publishFleetResourceCommit(stateRoot());
    if (receipt.state === 'failed') {
      const code = (receipt.error?.code ?? 'backend_failure') as ConstructorParameters<typeof FleetError>[0];
      throw new FleetError(code, receipt.error?.message ?? 'The room did not confirm the change.',
        { details: { requestId: receipt.requestId, status: 'failed', ...(receipt.compensation ? { compensation: receipt.compensation } : {}) } });
    }
    // Not confirmed either way: never answered as a success; Fleet checks the room again and settles the receipt.
    if (receipt.state === 'running') {
      reconcileSoon();
      throw new FleetError('backend_failure', receipt.error?.message ?? 'The room did not answer; Fleet will check this session again.',
        { details: { requestId: receipt.requestId, settling: true, status: 'checking' } });
    }
    return receipt;
  };
  // Interrupted or unanswered attach/detach requests settle from the room's own answer: at start, once more after 65 s,
  // every 60 s while anything is unsettled, and ~65 s after a request answered `settling`.
  let reconcileSoon: () => void = () => {};
  if (typeof services.taskRooms?.sessionMissions === 'function')
    reconcileSoon = scheduleAssociationReconcile(() => sessionMissions().reconcile()).soon;
  app.post('/api/v1/tasks/:id/sessions', async request => {
    auth.authenticate(request, true);
    const body = (request.body ?? {}) as { requestId?: unknown; roleId?: unknown };
    if (typeof body.requestId !== 'string' || typeof body.roleId !== 'string')
      throw new FleetError('invalid_request', 'requestId and roleId are required');
    const taskId = taskRef(request);
    return associationResult(await taskApi(() => sessionMissions().attach({ requestId: body.requestId as string, roleId: body.roleId as string, taskId })));
  });
  app.delete('/api/v1/tasks/:id/sessions/:roleId', async request => {
    auth.authenticate(request, true);
    const body = (request.body ?? {}) as { requestId?: unknown };
    if (typeof body.requestId !== 'string') throw new FleetError('invalid_request', 'requestId is required');
    const { roleId } = request.params as { roleId: string };
    const taskId = taskRef(request);
    return associationResult(await taskApi(() => sessionMissions().detach({ requestId: body.requestId as string, roleId, taskId })));
  });
  app.get('/api/v1/session-associations/:requestId', async request => {
    auth.authenticate(request);
    return sessionMissions().receipt((request.params as { requestId: string }).requestId);
  });
  app.patch('/api/v1/tasks/:id/layout', async request => {
    const session = auth.authenticate(request, true);
    const body = request.body as { layout?: unknown; expectedLayout?: unknown };
    const name = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
    if (!name(body?.layout) || !(body.expectedLayout === null || name(body.expectedLayout)))
      throw new FleetError('invalid_request', 'layout must be a layout name; expectedLayout a layout name or null');
    const task = await taskApi(() => requireTaskRooms().setTaskLayout({ actor: { kind: 'local_control', surface: 'web' },
      taskId: taskRef(request), layout: body.layout as string, expectedLayout: body.expectedLayout as string | null }));
    await audit.record({ requestId: request.id, browser: session.id, action: 'task.layout.set', result: 'succeeded' });
    return { task: wireTask(requireTaskRooms().withLayoutRooms(task)) };
  });
  app.get('/api/v1/tasks/:id/layout', async request => {
    auth.authenticate(request);
    return { layout: await taskApi(async () => requireTaskRooms().taskLayout(taskRef(request))) };
  });
  for (const operation of ['open', 'close'] as const) {
    app.post(`/api/v1/tasks/:id/layout/rooms/:room/${operation}`, async (request, reply) => {
      const session = auth.authenticate(request, true);
      const { room } = request.params as { id: string; room: string };
      const id = taskRef(request);
      const accepted = await taskApi(() => requireTaskRooms().launchTaskLayoutOperation({
        actor: { kind: 'local_control', surface: 'web' }, taskId: id, room,
        operation: operation === 'open' ? 'open' : 'close-room',
      }));
      await audit.record({ requestId: request.id, browser: session.id, action: `task.layout.${operation}`, result: 'succeeded' });
      reply.code(202); return { operation: accepted };
    });
  }
  app.post('/api/v1/tasks/:id/layout/cleanup', async (request, reply) => {
    auth.authenticate(request, true);
    const accepted = await taskApi(() => requireTaskRooms().retryTaskLayoutCleanup({
      actor: { kind: 'local_control', surface: 'web' }, taskId: taskRef(request),
    }));
    reply.code(202); return { operation: accepted };
  });
  app.get('/api/v1/task-templates', async request => {
    auth.authenticate(request); return { templates: requireTaskRooms().listTemplates() };
  });
  const layouts = (): RoomLayoutDefinitions => {
    if (!services.roomLayouts) throw new FleetError('capability_unavailable', 'room layout editing is unavailable');
    return services.roomLayouts;
  };
  app.get('/api/v1/room-layouts', async request => {
    auth.authenticate(request);
    const list = layouts().list(), defaultLayout = layouts().defaultLayout(list);
    return { layouts: list, ...(defaultLayout ? { default_layout: defaultLayout } : {}) };
  });
  app.post('/api/v1/room-layouts/validate', async request => {
    auth.authenticate(request, true);
    return layouts().validate((request.body as { definition?: unknown })?.definition);
  });
  app.put('/api/v1/room-layouts/:name', async request => {
    const session = auth.authenticate(request, true);
    const body = request.body as { revision?: unknown; definition?: unknown };
    if (typeof body?.revision !== 'string') throw new FleetError('invalid_request', 'revision is required');
    const result = await layouts().save((request.params as { name: string }).name, body.revision, body.definition);
    events.publish('room_layouts.changed', { name: result.name, revision: result.revision });
    await audit.record({ requestId: request.id, browser: session.id, action: 'room_layout.save', result: 'succeeded' });
    return result;
  });
  app.delete('/api/v1/room-layouts/:name', async request => {
    const session = auth.authenticate(request, true);
    const revision = (request.query as { revision?: string }).revision;
    if (typeof revision !== 'string' || !revision) throw new FleetError('invalid_request', 'revision is required');
    const result = await layouts().remove((request.params as { name: string }).name, revision);
    events.publish('room_layouts.changed', { name: result.name });
    await audit.record({ requestId: request.id, browser: session.id, action: 'room_layout.delete', result: 'succeeded' });
    return result;
  });
  for (const action of ['start', 'block', 'unblock', 'review', 'finish', 'cancel'] as const) {
    app.post(`/api/v1/tasks/:id/${action}`, async (request, reply) => {
      auth.authenticate(request, true);
      const taskId = taskRef(request);
      const body = (request.body ?? {}) as { reason?: string; template?: string };
      const input = { actor: { kind: 'local_control' as const, surface: 'web' as const }, taskId };
      const api = requireTaskRooms();
      return wireTaskResult(await taskApi(async () => {
        switch (action) {
          case 'start': {
            // A task's layout can be chosen or changed but never removed, so this check cannot go stale.
            if (!api.getTask(taskId).task.layout)
              throw new FleetError('conflict', 'choose a room layout for this task before starting it');
            const task = await api.startTask({ ...input, deferLayoutStart: true });
            const provisioning = await api.launchTaskProvisioning(taskId);
            if (provisioning.kind !== 'ready') reply.code(202);
            return { task, provisioning };
          }
          case 'block':
            if (typeof body.reason !== 'string' || !body.reason.trim()) throw new FleetError('invalid_request', 'reason is required');
            return { task: api.blockTask({ ...input, reason: body.reason }) };
          case 'unblock': return { task: api.unblockTask(input) };
          case 'review': return { task: api.reviewTask(input) };
          case 'finish':
          case 'cancel': {
            const plan = action === 'finish' ? await api.finishTask(input) : await api.cancelTask(input);
            const task = plan.settlementRequired ? await api.launchTaskSettlement(taskId) : plan.task;
            const pending = task.terminal_intent?.status === 'pending';
            if (pending) reply.code(202);
            return { task, pending };
          }
        }
      }));
    });
  }

  app.get('/api/v1/configuration/provenance', async request => {
    auth.authenticate(request);
    if (!services.presetProvenance) throw new FleetError('capability_unavailable', 'preset provenance is unavailable');
    return { provenance: services.presetProvenance.read() };
  });
  app.get('/api/v1/configuration', async request => {
    auth.authenticate(request);
    if (!services.configuration)
      throw new FleetError('capability_unavailable', 'fleet configuration editing is unavailable');
    return project({viewId:'read',resource:'configuration',includeDefinitions:(request.query as {includeDefinitions?:string}).includeDefinitions==='true'},new AbortController().signal);
  });

  app.post('/api/v1/configuration/preview', async request => {
    auth.authenticate(request, true);
    if (!services.configuration)
      throw new FleetError('capability_unavailable', 'fleet configuration editing is unavailable');
    const body = request.body as { revision?: unknown; model?: unknown };
    return services.configuration.preview(String(body?.revision ?? ''), body?.model);
  });

  app.post('/api/v1/configuration/save', async request => {
    const session = auth.authenticate(request, true);
    if (!services.configuration)
      throw new FleetError('capability_unavailable', 'fleet configuration editing is unavailable');
    const body = request.body as { revision?: unknown; model?: unknown };
    const result = await services.configuration.write(String(body?.revision ?? ''), body?.model);
    events.publish('configuration.changed', { revision: result.newRevision });
    await audit.record({
      requestId: request.id, browser: session.id, action: 'configuration.save', result: 'succeeded',
    });
    return result;
  });

  // Claude Code / Codex subscription profiles. Responses carry account metadata
  // only; token values never leave the CLI-owned credential files.
  const subscriptions = () => {
    if (!services.subscriptions)
      throw new FleetError('capability_unavailable', 'subscription management is unavailable');
    return services.subscriptions;
  };
  const provider = (raw: string): SubscriptionProvider => {
    if (!isProvider(raw)) throw new FleetError('invalid_request', 'unknown subscription provider');
    return raw;
  };
  const subscriptionsChanged = () => events.publish('subscription.changed', {});

  app.get('/api/v1/subscriptions', async request => {
    auth.authenticate(request);
    return { providers: await subscriptions().list() };
  });

  app.post<{ Params: { provider: string } }>('/api/v1/subscriptions/:provider/logins', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const login = await subscriptions().startLogin(provider(request.params.provider), session.id);
    await audit.record({ requestId: request.id, browser: session.id, action: `subscription.login.${request.params.provider}`, result: login.state });
    reply.code(201);
    return login;
  });

  app.get<{ Params: { provider: string; loginId: string } }>('/api/v1/subscriptions/:provider/logins/:loginId', async request => {
    const session = auth.authenticate(request);
    return subscriptions().login(request.params.loginId, session.id).view();
  });

  app.post<{ Params: { provider: string; loginId: string } }>('/api/v1/subscriptions/:provider/logins/:loginId/code', async request => {
    const session = auth.authenticate(request, true);
    const code = (request.body as { code?: unknown })?.code;
    if (typeof code !== 'string') throw new FleetError('invalid_request', 'code is required');
    const login = subscriptions().login(request.params.loginId, session.id);
    login.submitCode(code.trim());
    await audit.record({ requestId: request.id, browser: session.id, action: `subscription.login.code.${request.params.provider}`, result: 'submitted' });
    return login.view();
  });

  app.delete<{ Params: { provider: string; loginId: string } }>('/api/v1/subscriptions/:provider/logins/:loginId', async request => {
    const session = auth.authenticate(request, true);
    const login = subscriptions().login(request.params.loginId, session.id);
    login.cancel();
    return login.view();
  });

  app.post<{ Params: { provider: string } }>('/api/v1/subscriptions/:provider/active', async request => {
    const session = auth.authenticate(request, true);
    const profileId = (request.body as { profileId?: unknown })?.profileId;
    if (typeof profileId !== 'string') throw new FleetError('invalid_request', 'profileId is required');
    const view = await subscriptions().setActive(provider(request.params.provider), profileId);
    subscriptionsChanged();
    await audit.record({ requestId: request.id, browser: session.id, action: `subscription.activate.${request.params.provider}`, result: 'succeeded' });
    return view;
  });

  app.post<{ Params: { provider: string; profileId: string } }>('/api/v1/subscriptions/:provider/profiles/:profileId/check', async request => {
    auth.authenticate(request, true);
    return subscriptions().check(provider(request.params.provider), request.params.profileId);
  });

  app.post<{ Params: { profileId: string } }>('/api/v1/subscriptions/claude/profiles/:profileId/probe', async request => {
    const session = auth.authenticate(request, true);
    const usage = await subscriptions().probeClaudeUsage(request.params.profileId);
    await audit.record({ requestId: request.id, browser: session.id, action: 'subscription.usage.probe.claude', result: usage.source });
    return { usage };
  });

  app.patch<{ Params: { provider: string; profileId: string } }>('/api/v1/subscriptions/:provider/profiles/:profileId', async request => {
    auth.authenticate(request, true);
    const label = (request.body as { label?: unknown })?.label;
    if (typeof label !== 'string') throw new FleetError('invalid_request', 'label is required');
    await subscriptions().rename(provider(request.params.provider), request.params.profileId, label);
    subscriptionsChanged();
    return { ok: true };
  });

  app.delete<{ Params: { provider: string; profileId: string } }>('/api/v1/subscriptions/:provider/profiles/:profileId', async request => {
    const session = auth.authenticate(request, true);
    await subscriptions().remove(provider(request.params.provider), request.params.profileId);
    subscriptionsChanged();
    await audit.record({ requestId: request.id, browser: session.id, action: `subscription.remove.${request.params.provider}`, result: 'succeeded' });
    return { ok: true };
  });

  app.get('/api/v1/topology', async request => {
    auth.authenticate(request);
    if (!services.topology)
      throw new FleetError('capability_unavailable', 'fleet topology is unavailable');
    return services.topology();
  });

  const drafts = () => {
    if (!services.topologyDrafts)
      throw new FleetError('capability_unavailable', 'topology sketching is unavailable');
    return services.topologyDrafts;
  };

  app.get('/api/v1/topology/draft', async request => {
    auth.authenticate(request);
    return drafts().read();
  });

  app.put('/api/v1/topology/draft', async request => {
    const session = auth.authenticate(request, true);
    const body = request.body as { revision?: unknown; draft?: unknown };
    const result = await drafts().write(String(body?.revision ?? ''), body?.draft);
    events.publish('topology.draft.changed', { revision: result.revision });
    await audit.record({
      requestId: request.id, browser: session.id, action: 'topology.draft.save', result: 'succeeded',
    });
    return result;
  });

  const promotion = () => {
    if (!services.topologyPromote)
      throw new FleetError('capability_unavailable', 'adding sketches to the fleet is unavailable');
    return services.topologyPromote;
  };

  app.post('/api/v1/topology/promote/preview', async request => {
    auth.authenticate(request, true);
    return promotion().preview(promoteRequest(request.body));
  });

  // Writes configuration only. Nothing here starts a process: `Launch` is a
  // separate, explicit action, so adding to the fleet can never launch by surprise.
  app.post('/api/v1/topology/promote', async request => {
    const session = auth.authenticate(request, true);
    const result = await promotion().promote(promoteRequest(request.body));
    events.publish('configuration.changed', { revision: result.newRevision });
    events.publish('topology.draft.changed', { revision: result.draftRevision });
    await audit.record({
      requestId: request.id, browser: session.id, action: 'topology.promote', result: 'succeeded',
    });
    return result;
  });

  const oursTools = services.oursTools ?? new SupervisorOursTools();
  app.get<{Params:{id:string}}>('/api/v1/roles/:id/contacts',async request=>{
    auth.authenticate(request);const control=await services.session(request.params.id);
    if(!control.agentContacts)throw new FleetError('capability_unavailable','Supervisor contacts API is unavailable');
    return control.agentContacts();
  });
  app.get<{Params:{id:string};Querystring:{peer_cid:string;peer_identity?:string;limit?:string;before_seq?:string}}>('/api/v1/roles/:id/messages',async request=>{
    auth.authenticate(request);const control=await services.session(request.params.id);
    if(!control.agentHistory)throw new FleetError('capability_unavailable','Supervisor history API is unavailable');
    return control.agentHistory({peer_cid:request.query.peer_cid,...(request.query.peer_identity!==undefined?{peer_identity:request.query.peer_identity}:{}),...(request.query.limit!==undefined?{limit:Number(request.query.limit)}:{}),...(request.query.before_seq!==undefined?{before_seq:Number(request.query.before_seq)}:{})});
  });

  app.get<{ Params: { id: string } }>('/api/v1/roles/:id/ours/tools', async request => {
    auth.authenticate(request);
    return oursTools.list(request.params.id);
  });
  app.post<{ Params: { id: string }; Body: SupervisorToolRequest }>('/api/v1/roles/:id/ours/call', async request => {
    const session = auth.authenticate(request, true);
    const result = await oursTools.call(request.params.id, request.body);
    await audit.record({ requestId: request.id, browser: session.id,
      action: 'ours.call', result: result.result.isError === true ? 'tool_error' : 'succeeded' });
    return result;
  });

  app.get<{ Params: { id: string } }>('/api/v1/roles/:id', async request => {
    auth.authenticate(request);
    const detail=await services.query.detail(request.params.id);
    return {...detail, chatIdle: detail.role.lifetime==='temporary' ? readChatIdle(agentDir(request.params.id,true)) ?? null : null};
  });

  app.get<{ Params: { id: string } }>('/api/v1/roles/:id/voice-capabilities', async request => {
    auth.authenticate(request);
    const control=await services.session(request.params.id);
    const descriptor = await control.describe();
    const supported=['generation_bound_prompts', 'idle_bound_prompts', 'targeted_voice_interrupt'].every(f => descriptor.features.includes(f));
    const binding=livePersonalScope(request.params.id);
    if(!binding||!supported)return {supported:supported && !privateTranscriptBlocked(request.params.id)};
    const page=await control.conversationPage?.({limit:1});
    if(!page?.snapshot.sessionGeneration||livePersonalScope(request.params.id)?.scope!==binding.scope)return {supported:false};
    return {supported,scopeToken:binding.scope,sessionGeneration:page.snapshot.sessionGeneration};
  });

  app.get<{ Params: { id: string } }>('/api/v1/roles/:id/removal-preview', async request => {
    auth.authenticate(request);
    if (!ROLE_NAME_RE.test(request.params.id)) throw new FleetError('invalid_request', 'invalid role name');
    if (!services.removal) throw new FleetError('capability_unavailable', 'role removal is unavailable');
    return services.removal.previewWeb(request.params.id);
  });

  // A distinct reversible endpoint: an older host must never interpret this action as destructive role deletion.
  app.post<{ Params: { id: string } }>('/api/v1/sessions/roles/:id/remove', async request => {
    const session = auth.authenticate(request, true);
    if (!ROLE_NAME_RE.test(request.params.id)) throw new FleetError('invalid_request', 'invalid role name');
    if (!services.sessionRemoval) throw new FleetError('capability_unavailable', 'reversible session removal is unavailable');
    const requestedId = (request.body as { actionId?: unknown } | undefined)?.actionId;
    const actionId = typeof requestedId === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(requestedId) ? requestedId : undefined;
    const hidden = await services.sessionRemoval.removeRole(request.params.id, actionId);
    if (!hidden) throw new FleetError('capability_unavailable', 'This role is not a removable session.');
    publishFleetResourceCommit(stateRoot());
    events.publish('role.removed', { role: request.params.id }, request.params.id);
    await audit.record({ requestId: request.id, browser: session.id, roleId: request.params.id, action: 'session.remove', result: 'succeeded' });
    return hidden;
  });

  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/remove', async request => {
    const session = auth.authenticate(request, true);
    if (!ROLE_NAME_RE.test(request.params.id)) throw new FleetError('invalid_request', 'invalid role name');
    // A session (started in Ours, or a native Claude/Codex session): Finish if running, detach, then hide (Restore).
    if (services.sessionRemoval) {
      const actionId = typeof (request.body as { actionId?: unknown } | undefined)?.actionId === 'string'
        && /^[A-Za-z0-9_-]{8,200}$/.test((request.body as { actionId: string }).actionId) ? (request.body as { actionId: string }).actionId : undefined;
      const hidden = await services.sessionRemoval.removeRole(request.params.id, actionId);
      if (hidden) {
        publishFleetResourceCommit(stateRoot());
        events.publish('role.removed', { role: request.params.id }, request.params.id);
        await audit.record({ requestId: request.id, browser: session.id, roleId: request.params.id, action: 'session.remove', result: 'succeeded' });
        return hidden;
      }
    }
    if (!services.removal) throw new FleetError('capability_unavailable', 'role removal is unavailable');
    const body = request.body as { confirmation?: string; confirmed?: boolean; coordinatorAcknowledged?: boolean };
    const result = await services.removal.removeWeb({ role: request.params.id, ...body });
    events.publish('role.removed', { role: result.role }, result.role);
    await audit.record({ requestId: request.id, browser: session.id, roleId: result.role, action: 'role.remove', result: 'succeeded' });
    return result;
  });

  // Inactive native sessions (no role row): the same Remove, minus the Finish.
  for (const harness of ['claude', 'codex'] as const)
    app.post<{ Params: { id: string }; Body: { name?: unknown } }>(`/api/v1/native/${harness}/sessions/:id/remove`, async request => {
      const session = auth.authenticate(request, true);
      if (!services.sessionRemoval) throw new FleetError('capability_unavailable', 'session removal is unavailable');
      const name = typeof request.body?.name === 'string' ? request.body.name.slice(0, 300) : undefined;
      const result = await services.sessionRemoval.removeNative(harness, request.params.id, name);
      publishFleetResourceCommit(stateRoot());
      events.publish('subscription.changed', {});
      await audit.record({ requestId: request.id, browser: session.id, action: 'session.remove', result: 'succeeded' });
      return result;
    });
  app.get('/api/v1/sessions/removed', async request => {
    auth.authenticate(request);
    if (!services.sessionRemoval) throw new FleetError('capability_unavailable', 'session removal is unavailable');
    return { sessions: services.sessionRemoval.list() };
  });
  app.post<{ Params: { key: string } }>('/api/v1/sessions/removed/:key/restore', async request => {
    const session = auth.authenticate(request, true);
    if (!services.sessionRemoval) throw new FleetError('capability_unavailable', 'session removal is unavailable');
    if (!/^[a-f0-9]{64}$/.test(request.params.key)) throw new FleetError('invalid_request', 'invalid session key');
    const result = services.sessionRemoval.restore(request.params.key);
    publishFleetResourceCommit(stateRoot());
    events.publish('subscription.changed', {});
    await audit.record({ requestId: request.id, browser: session.id, ...(result.roleId ? { roleId: result.roleId } : {}), action: 'session.restore', result: 'succeeded' });
    return result;
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string; limit?: string } }>(
    '/api/v1/roles/:id/output', async request => {
      auth.authenticate(request);
      const control = await services.session(request.params.id);
      return control.recentOutput({
        since: request.query.since ? Number(request.query.since) : undefined,
        limit: request.query.limit ? Number(request.query.limit) : undefined,
      });
    });

  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string; latest?: string; limit?: string } }>(
    '/api/v1/roles/:id/conversation', async (request, reply) => {
      auth.authenticate(request);
      // Resolve the target once for both the control and attachment presentation.
      // No backend probe is needed: the page comes from the control itself.
      const role = await services.repository.get(request.params.id, { probeBackend: false });
      const control = await services.session(request.params.id, { role });
      if (!control.conversationPage)
        throw new FleetError('capability_unavailable', 'this role has no conversation ledger');
      const limit = request.query.limit ? Number(request.query.limit) : undefined;
      // `latest` / `before` page backwards from the newest event; `after` pages forward for live updates.
      const backward = request.query.latest === '1' || request.query.before !== undefined;
      if (backward && request.query.after !== undefined)
        throw new FleetError('invalid_request', 'after cannot be combined with latest or before');
      if (backward && !control.conversationTail)
        throw new FleetError('capability_unavailable', 'this role cannot page its conversation backwards');
      const stateDir = role ? services.repository.stateDir(role) : undefined;
      const present = (event: Parameters<typeof presentAttachmentEvent>[2]) => presentAttachmentEvent(stateDir, request.params.id, event);
      const deliver = async (result: unknown) => {
        const vary = reply.getHeader('Vary');
        reply.header('Vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
        const accepts = request.headers['accept-encoding']?.split(',').some(value =>
          /^gzip(?:\s*;\s*q=(?:1(?:\.0{0,3})?|0\.(?=\d*[1-9])\d{1,3}))?$/i.test(value.trim()));
        if (!accepts) return result;
        const json = JSON.stringify(result);
        reply.type('application/json; charset=utf-8');
        if (json.length < 4096) return json;
        const bytes = await gzipPage(json, { level: 1 });
        reply.header('Content-Encoding', 'gzip');
        return bytes;
      };
      if (backward) {
        const owner = new AbortController();
        const cancel = () => owner.abort();
        request.raw.once('aborted', cancel);
        reply.raw.once('close', cancel);
        if (request.raw.aborted || reply.raw.destroyed) cancel();
        try {
          const page = await control.conversationTail!({ before: request.query.before, limit, signal: owner.signal });
          owner.signal.throwIfAborted();
          return deliver({ ...page, events: page.events.map(present), context: page.context.map(present) });
        } finally {
          request.raw.off('aborted', cancel);
          reply.raw.off('close', cancel);
        }
      }
      const page = await control.conversationPage({ after: request.query.after, limit });
      return deliver({ ...page, events: page.events.map(present) });
    });

  app.get<{ Params: { id: string; artifactId: string } }>('/api/v1/roles/:id/artifacts/:artifactId', async (request, reply) => {
    auth.authenticate(request);
    const role = await services.repository.get(request.params.id);
    if (!role) throw new FleetError('role_not_found', 'Agent not found');
    const stateDir = services.repository.stateDir(role);
    if (!stateDir) throw new FleetError('resource_not_found', 'Agent file not found');
    try {
      const { record, bytes } = await readDeliveredFile(stateDir, request.params.artifactId);
      if (!await conversationHasAttachment(stateDir, record)) throw Error('ARTIFACT_NOT_PUBLISHED');
      reply.header('Cache-Control', 'private, no-store');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
      reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(record.name).replace(/'/g, '%27')}`);
      return reply.type('application/octet-stream').send(bytes);
    } catch { throw new FleetError('resource_not_found', 'Agent file unavailable'); }
  });

  app.get<{ Params: { id: string; attachmentId: string } }>('/api/v1/roles/:id/attachments/:attachmentId', async (request, reply) => {
    auth.authenticate(request);
    const role = await services.repository.get(request.params.id);
    if (!role) throw new FleetError('role_not_found', 'Agent not found');
    const stateDir = services.repository.stateDir(role);
    if (!stateDir) throw new FleetError('capability_unavailable', 'Agent file storage is unavailable');
    const { record, bytes } = readAgentAttachment(stateDir, request.params.attachmentId);
    const image = /^image\/(png|jpeg|gif|webp|avif)$/.test(record.mimeType);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Content-Disposition', `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(record.name).replace(/'/g, '%27')}`);
    return reply.type(image ? record.mimeType : 'application/octet-stream').send(bytes);
  });

  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/attachments', { bodyLimit: MAX_ATTACHMENT_BODY }, async (request) => {
    const browser = auth.authenticate(request, true);
    const role = await services.repository.get(request.params.id);
    if (!role) throw new FleetError('role_not_found', 'Agent not found');
    const stateDir = services.repository.stateDir(role);
    if (!stateDir) throw new FleetError('capability_unavailable', 'Agent file storage is unavailable');
    const body = request.body as { expectedSessionGeneration?: unknown };
    if (typeof body?.expectedSessionGeneration !== 'string' || !body.expectedSessionGeneration.trim())
      throw new FleetError('invalid_request', 'expectedSessionGeneration is required for attachments');
    const checkGeneration = async () => {
      const control = await services.session(request.params.id);
      if (!control.conversationPage || !control.submitPromptV2)
        throw new FleetError('capability_unavailable', 'Session-bound attachments are unavailable');
      const page = await control.conversationPage({ limit: 1 });
      if (page.snapshot.sessionGeneration !== body.expectedSessionGeneration)
        throw new FleetError('stale_state', 'Agent session changed. Select the files again.');
    };
    await checkGeneration();
    return storeUploadedAttachment(stateDir, body.expectedSessionGeneration, request.body, async () => {
      const current = await services.repository.get(request.params.id);
      if (!current || services.repository.stateDir(current) !== stateDir)
        throw new FleetError('stale_state', 'Agent changed. Select the files again.');
      await checkGeneration();
      // Keep the original credential's expiry and count this as one mutation.
      if (!auth.sessionValid(browser)) throw new FleetError('unauthorized', 'browser session expired');
    });
  });

  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/input', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as { text?: unknown; commandId?: unknown; expectedSessionGeneration?: unknown; requireIdle?: unknown; attachments?: unknown };
    if (body?.expectedSessionGeneration !== undefined && (typeof body.expectedSessionGeneration !== 'string' || !body.expectedSessionGeneration.trim()))
      throw new FleetError('invalid_request', 'expectedSessionGeneration must be a nonempty string');
    if (body?.requireIdle !== undefined && typeof body.requireIdle !== 'boolean') throw new FleetError('invalid_request', 'requireIdle must be boolean');
    let text = String(body?.text ?? '');
    if (body?.attachments !== undefined) {
      if (typeof body.commandId !== 'string' || !body.commandId.trim()) throw new FleetError('invalid_request', 'commandId is required for attachments');
      if (typeof body.expectedSessionGeneration !== 'string' || !body.expectedSessionGeneration.trim())
        throw new FleetError('invalid_request', 'expectedSessionGeneration is required for attachments');
      const role = await services.repository.get(request.params.id);
      if (!role) throw new FleetError('role_not_found', 'Agent not found');
      const stateDir = services.repository.stateDir(role);
      if (!stateDir) throw new FleetError('capability_unavailable', 'Agent file storage is unavailable');
      const originalText = text;
      text = attachmentPrompt(stateDir, body.expectedSessionGeneration, body.attachments, text);
      prepareAttachmentPresentation(stateDir, body.expectedSessionGeneration, body.commandId, body.attachments as string[], originalText, text);
    }
    const commandId = typeof body?.commandId === 'string' && body.commandId.trim()
      ? body.commandId : undefined;
    const control = await services.session(request.params.id);
    // The idempotent, durably admitted path — used whenever the caller sends a
    // command id and the role has a conversation ledger. The legacy path stays
    // for old clients.
    if (control.submitPromptV2) {
      const admittedCommandId = commandId ?? randomBytes(16).toString('hex');
      const receipt = await control.submitPromptV2({
        commandId: admittedCommandId, text, source: 'owner_admin_console',
        expectedSessionGeneration: body.expectedSessionGeneration as string | undefined, requireIdle: body.requireIdle === true,
        actorBrowserSession: createHmac('sha256', digestKey).update(session.id).digest('hex').slice(0, 24),
      }).catch(async error => {
        // A refused message leaves no trace in the conversation: this record is the only host evidence of it.
        await audit.record({
          requestId: request.id, browser: session.id, roleId: request.params.id,
          action: 'session.submit_prompt', result: 'failed', errorCode: normalizeError(error).code,
          bytes: Buffer.byteLength(text),
        });
        throw error;
      });
      await audit.record({
        requestId: request.id, browser: session.id, roleId: request.params.id,
        action: 'session.submit_prompt', result: receipt.state,
        bytes: Buffer.byteLength(text),
        digest: createHmac('sha256', digestKey).update(text).digest('hex').slice(0, 24),
      });
      reply.code(202);
      return receipt;
    }
    if (body.expectedSessionGeneration !== undefined || body.requireIdle)
      throw new FleetError('capability_unavailable', 'session-bound voice input is unavailable for this role');
    const receipt = await control.sendText(text);
    await audit.record({
      requestId: request.id, browser: session.id, roleId: request.params.id,
      action: 'session.send_text', result: receipt.accepted ? 'accepted' : 'failed',
      bytes: Buffer.byteLength(text),
      digest: createHmac('sha256', digestKey).update(text).digest('hex').slice(0, 24),
    });
    return receipt;
  });

  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/interrupt', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as { commandId?: unknown; expectedSessionGeneration?: unknown; promptId?: unknown } | undefined;
    const commandId = typeof body?.commandId === 'string' && body.commandId.trim()
      ? body.commandId : undefined;
    const control = await services.session(request.params.id);
    if (body?.expectedSessionGeneration !== undefined || body?.promptId !== undefined) {
      if (!commandId || typeof body.expectedSessionGeneration !== 'string' || !body.expectedSessionGeneration.trim() || typeof body.promptId !== 'string' || !body.promptId.trim())
        throw new FleetError('invalid_request', 'Targeted interrupt requires commandId, expectedSessionGeneration and promptId');
      if (!control.interruptPromptV2) throw new FleetError('capability_unavailable', 'Targeted voice interrupt is unavailable');
      const receipt = await control.interruptPromptV2({ commandId, expectedSessionGeneration: body.expectedSessionGeneration, promptId: body.promptId });
      await audit.record({ requestId: request.id, browser: session.id, roleId: request.params.id, action: 'session.interrupt_voice', result: 'accepted' });
      reply.code(202); return receipt;
    }
    if (commandId && control.interruptV2) {
      const receipt = await control.interruptV2(commandId);
      await audit.record({
        requestId: request.id, browser: session.id, roleId: request.params.id,
        action: 'session.interrupt', result: 'accepted',
      });
      reply.code(202);
      return receipt;
    }
    if (!control.interrupt) throw new FleetError('capability_unavailable', 'interrupt is unavailable');
    return control.interrupt();
  });

  app.post<{ Params: { id: string; permissionId: string } }>(
    '/api/v1/roles/:id/permissions/:permissionId', async request => {
      const session = auth.authenticate(request, true);
      const control = await services.session(request.params.id);
      const body = request.body as {
        optionId?: unknown; commandId?: unknown; sessionGeneration?: unknown; feedback?: unknown;
      };
      // The words that go with a refusal the native prompt takes a message for; never logged.
      const feedback = body?.feedback === undefined ? undefined : typeof body.feedback === 'string' && body.feedback.length <= 1000 ? body.feedback : null;
      if (feedback === null) throw new FleetError('invalid_request', 'feedback must be text of at most 1000 characters');
      const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : '';
      const sessionGeneration = typeof body?.sessionGeneration === 'string'
        ? body.sessionGeneration.trim() : '';
      const optionId = String(body?.optionId ?? '');
      if (control.respondPermissionV2) {
        if (!commandId || !sessionGeneration || !optionId)
          throw new FleetError('invalid_request',
            'commandId, sessionGeneration and optionId are required');
        const receipt = await control.respondPermissionV2({
          commandId, permissionId: request.params.permissionId, optionId, sessionGeneration,
          ...(feedback !== undefined ? { feedback } : {}),
        });
        await audit.record({
          requestId: request.id, browser: session.id, roleId: request.params.id,
          action: 'session.respond_permission', result: 'accepted',
        });
        return receipt;
      }
      if (!control.respondPermission)
        throw new FleetError('capability_unavailable', 'permission response is unavailable');
      return control.respondPermission({
        permissionId: request.params.permissionId,
        optionId,
      });
    });

  // The Owner's one fixed action for a native Claude session: reload its Ours plugin into the installed release.
  // Not a command endpoint: nothing from the request reaches Claude but the decision to apply this update.
  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/integration-update', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as { commandId?: unknown; sessionGeneration?: unknown };
    const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : '';
    const sessionGeneration = typeof body?.sessionGeneration === 'string' ? body.sessionGeneration.trim() : '';
    if (!commandId || commandId.length > 200 || !sessionGeneration)
      throw new FleetError('invalid_request', 'commandId and sessionGeneration are required');
    const control = await services.session(request.params.id);
    if (!control.applyIntegrationUpdate)
      throw new FleetError('capability_unavailable', 'This session cannot apply an Ours update.');
    const update = await control.applyIntegrationUpdate({ commandId, sessionGeneration });
    await audit.record({
      requestId: request.id, browser: session.id, roleId: request.params.id,
      action: 'session.apply_integration_update', result: update.state,
    });
    return reply.code(202).send(update);
  });

  // A native session's own model or effort, changed for this session only through its own settings path (Codex
  // `thread/settings/update`); applied only once the session reports it (`nativeSettingsChange`).
  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/native-settings', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as { commandId?: unknown; sessionGeneration?: unknown; model?: unknown; effort?: unknown; approvals?: unknown; sandbox?: unknown; profile?: unknown };
    const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : '';
    const sessionGeneration = typeof body?.sessionGeneration === 'string' ? body.sessionGeneration.trim() : '';
    const value = (v: unknown, max: number) => v === undefined ? undefined : typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;
    const model = value(body?.model, 200), effort = value(body?.effort, 32), approvals = value(body?.approvals, 64), sandbox = value(body?.sandbox, 64), profile = value(body?.profile, 200);
    const chosen = [model, effort, approvals, sandbox, profile];
    if (!commandId || commandId.length > 200 || !sessionGeneration || chosen.includes(null) || chosen.filter(v => v !== undefined).length !== 1)
      throw new FleetError('invalid_request', 'commandId, sessionGeneration and one setting are required');
    const control = await services.session(request.params.id);
    if (!control.changeNativeSettings)
      throw new FleetError('capability_unavailable', 'Change it in the terminal.');
    const change = await control.changeNativeSettings({ commandId, sessionGeneration, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      ...(approvals ? { approvals } : {}), ...(sandbox ? { sandbox } : {}), ...(profile ? { profile } : {}) });
    await audit.record({
      requestId: request.id, browser: session.id, roleId: request.params.id,
      action: 'session.native_settings', result: change.state,
    });
    return reply.code(202).send(change);
  });

  // One of a native session's own slash commands, run through the session's command path (Claude: `$.command.run`),
  // never sent as a prompt. Only commands the session lists as runnable from the App; the outcome follows in the
  // conversation state's `nativeCommandRuns`. Arguments are never logged.
  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/native-commands', async (request, reply) => {
    const session = auth.authenticate(request, true);
    const body = request.body as { commandId?: unknown; sessionGeneration?: unknown; command?: unknown; args?: unknown };
    const commandId = typeof body?.commandId === 'string' ? body.commandId.trim() : '';
    const sessionGeneration = typeof body?.sessionGeneration === 'string' ? body.sessionGeneration.trim() : '';
    const command = typeof body?.command === 'string' ? body.command.trim().replace(/^\//, '') : '';
    const args = body?.args === undefined ? '' : typeof body.args === 'string' ? body.args : null;
    if (!commandId || commandId.length > 200 || !sessionGeneration || !command || args === null || args.length > 2000)
      throw new FleetError('invalid_request', 'commandId, sessionGeneration and command are required');
    const control = await services.session(request.params.id);
    if (!control.runNativeCommand)
      throw new FleetError('capability_unavailable', `/${command} works only in the terminal.`);
    const run = await control.runNativeCommand({ commandId, sessionGeneration, command, args });
    await audit.record({
      requestId: request.id, browser: session.id, roleId: request.params.id,
      action: 'session.native_command', result: run.state,
    });
    return reply.code(202).send(run);
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string } }>(
    '/api/v1/roles/:id/logs', async request => {
      auth.authenticate(request);
      return services.logs.source(request.params.id)
        .tail(Number(request.query.limit ?? 200), request.query.cursor);
    });

  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/actions', async (request, reply) => {
    auth.authenticate(request, true);
    const body = request.body as { action?: LifecycleAction; actionId?: string; confirmation?: string };
    if (!body.action || !['start', 'stop', 'restart_resume', 'restart_fresh'].includes(body.action))
      throw new FleetError('invalid_request', 'invalid lifecycle action');
    // A native session: Finish through its own channel (the managed command service does not own it).
    if (services.nativeLifecycle && (body.action === 'stop' || body.action === 'start')) {
      const actionId = typeof body.actionId === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(body.actionId) ? body.actionId : cryptoRandomId();
      if (body.action === 'start') {
        const nativeRow = (await services.query.list(true)).find(row => row.role.id === request.params.id && row.role.nativeParticipation);
        if (nativeRow) throw new FleetError('conflict', 'This session is already running.');
      } else {
        const outcome = await services.nativeLifecycle.stop(request.params.id, actionId);
        if (outcome) return { actionId, roleId: request.params.id, action: 'stop', ...outcome };
      }
    }
    let receipt;
    try {
      receipt = await services.commands.execute({
        roleId: request.params.id, action: body.action!,
        actionId: body.actionId, confirmation: body.confirmation,
      });
    } catch (error) {
      // An existing receipt always wins: a conflicting/repeated action is not a
      // proof that the original operation was never admitted.
      if (typeof body.actionId === 'string' && !services.commands.get(body.actionId)) {
        const normalized = normalizeError(error);
        return reply.code(409).send({error:{code:'action_not_accepted',message:normalized.message},accepted:false});
      }
      throw error;
    }
    events.publish('action.changed', receipt, request.params.id);
    reply.code(202);
    return receipt;
  });

  app.get<{ Params: { actionId: string } }>('/api/v1/actions/:actionId', async request => {
    auth.authenticate(request);
    const receipt = services.commands.get(request.params.actionId);
    if (!receipt) throw new FleetError('role_not_found', 'action not found');
    return receipt;
  });

  app.get<{ Params: { actionId: string } }>('/api/v1/creation-actions/:actionId', async request => {
    auth.authenticate(request);
    const action = services.creation.get(request.params.actionId);
    if (!action) throw new FleetError('role_not_found', 'creation action not found');
    return action;
  });

  // A fetch stream works through the same authenticated workspace transport as
  // ordinary requests, and owns one ACP controller until its browser disconnects.
  app.post<{ Params: { id: string } }>('/api/v1/roles/:id/live-presence', async (request, reply) => {
    const browser = auth.authenticate(request, true);
    const scope=(request.body as {scopeToken?:unknown})?.scopeToken;
    const allowed=scope===undefined ? transcriptAccess(request.params.id)
      : ()=>typeof scope==='string' && livePersonalScope(request.params.id)?.scope===scope;
    if(!allowed()) throw new FleetError('forbidden','Conversation changed');
    const generation = (request.body as { expectedSessionGeneration?: unknown })?.expectedSessionGeneration;
    if (typeof generation !== 'string' || !generation.trim()) throw new FleetError('invalid_request', 'expectedSessionGeneration is required');
    const control = await services.session(request.params.id);
    if (!control.followConversation || !control.conversationPage) throw new FleetError('capability_unavailable', 'Live voice requires a conversation controller');
    const page = await control.conversationPage({ limit: 1 });
    if (page.snapshot.sessionGeneration !== generation) throw new FleetError('stale_state', 'Agent session changed. Start live voice again.');
    // Session/page discovery can await I/O; recheck revocation before attaching.
    auth.authenticate(request, true);
    if(!allowed()) throw new FleetError('forbidden','Conversation changed');
    if (reply.raw.destroyed) return;
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, Array.isArray(value) ? value : String(value));
    reply.raw.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    let ended = false;
    let follow: { close(): void } | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unbind: (() => void) | undefined;
    const close = () => { if (ended) return; ended = true; unbind?.(); if (heartbeat) clearInterval(heartbeat); follow?.close(); reply.raw.end(); };
    const write = (value: unknown) => { if (!ended && (!allowed() || !reply.raw.write(JSON.stringify(value) + '\n'))) close(); };
    reply.raw.once('close', close);
    // A voice session outlives one access credential; its page renews this stream by name.
    const renewal = browser.rotating ? randomBytes(32).toString('base64url') : undefined;
    unbind = auth.bindTransport(browser, close, renewal);
    try {
      follow = await control.followConversation({
        after: page.nextCursor,
        onPage: current => { if (current.snapshot.sessionGeneration !== generation) { write({ error: 'Agent session changed. Start live voice again.' }); close(); } else write({ ready: true, ...(renewal ? { renewal } : {}) }); },
        onEvent: event => { if (event.sessionGeneration !== generation) { write({ error: 'Agent session changed. Start live voice again.' }); close(); } },
        onClose: () => close(),
      });
      if (ended) follow.close();
      // A renewable stream is ended by its own deadline and by revocation, not by the first credential's expiry.
      else heartbeat = setInterval(() => { try { if (!renewal) auth.authenticate(request); write({ heartbeat: true }); } catch { close(); } }, 10_000);
    } catch { write({ error: 'Agent controller connection failed.' }); close(); }
  });

  app.post<{ Params: { id: string } }>('/api/v1/transports/:id/renew', async request => auth.renewTransport(request, request.params.id));

  app.post('/api/v1/ws-tickets', async request => {
    const body = request.body as {
      purpose?: 'events' | 'conversation'; roleId?: string;
    };
    if (!body?.purpose || !['events', 'conversation'].includes(body.purpose))
      throw new FleetError('invalid_request', 'ticket purpose is required');
    if (body.purpose === 'conversation' && !body.roleId)
      throw new FleetError('invalid_request', 'a conversation ticket must be bound to a role');
    return auth.mintTicket(request, body.purpose, body.roleId);
  });

  app.get('/api/v1/audit', async request => {
    auth.authenticate(request);
    return { records: audit.list() };
  });

  app.get('/api/v1/watchdogs', async request => {
    auth.authenticate(request);
    if (!services.watchdogs) throw new FleetError('capability_unavailable', 'watchdogs are unavailable');
    return services.watchdogs.list();
  });

  app.get<{ Params: { name: string }; Querystring: { limit?: string } }>(
    '/api/v1/watchdogs/:name/reports', async request => {
      auth.authenticate(request);
      if (!services.watchdogs) throw new FleetError('capability_unavailable', 'watchdogs are unavailable');
      return services.watchdogs.reports(
        request.params.name, request.query.limit ? Number(request.query.limit) : undefined);
    });

  app.get<{ Params: { name: string; runId: string } }>(
    '/api/v1/watchdogs/:name/reports/:runId', async request => {
      auth.authenticate(request);
      if (!services.watchdogs) throw new FleetError('capability_unavailable', 'watchdogs are unavailable');
      return services.watchdogs.report(request.params.name, request.params.runId);
    });

  app.get('/api/v1/events', { websocket: true }, (socket, request) => {
    requireSubprotocol(request, 'ours-fleet-events.v1');
    authorizeSocket(socket, request, async hello => {
      const session = auth.consumeTicket(request, String(hello.ticket ?? ''), 'events');
      auth.bindSocket(session, socket);
      const detach = events.attach(socket, typeof hello.lastEventId === 'string' ? hello.lastEventId : undefined);
      socket.on('close', detach);
      socket.send(JSON.stringify({ kind: 'ready', at: new Date().toISOString() }));
    });
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/roles/:id/conversation-stream', { websocket: true }, (socket, request) => {
      requireSubprotocol(request, 'ours-fleet-conversation.v1');
      authorizeSocket(socket, request, async hello => {
        const session = auth.consumeTicket(
          request, String(hello.ticket ?? ''), 'conversation', request.params.id);
        auth.bindSocket(session, socket);
        const allowed=transcriptAccess(request.params.id);
        if(!allowed())return socket.close(4403,'Conversation changed');
        const control = await services.session(request.params.id);
        if (!control.followConversation)
          throw new FleetError('capability_unavailable', 'this role has no conversation ledger');
        const after = typeof hello.after === 'string' && hello.after ? hello.after : undefined;

        // Backpressure discipline: a browser that cannot keep up
        // gets an explicit resync signal, then a close — durable events are
        // never dropped silently, the store remains the recovery source.
        let resyncSent = false;
        const guardedSend = (payload: unknown): void => {
          if (socket.readyState !== socket.OPEN) return;
          if (!allowed()) {
            socket.close(4403, 'Conversation changed');
            return;
          }
          if (socket.bufferedAmount > 4 * 1024 * 1024) {
            socket.close(4408, 'slow consumer');
            return;
          }
          if (socket.bufferedAmount > 1 * 1024 * 1024) {
            if (!resyncSent) {
              resyncSent = true;
              socket.send(JSON.stringify({ type: 'resync.required' }));
            }
            return;
          }
          socket.send(JSON.stringify(payload));
        };

        const role = await services.repository.get(request.params.id);
        const stateDir = role ? services.repository.stateDir(role) : undefined;
        const present = (event: any) => presentAttachmentEvent(stateDir, request.params.id, event);
        if(!allowed())return socket.close(4403,'Conversation changed');
        const follow = await control.followConversation({
          after,
          onPage: page => {
            guardedSend({
              type: 'ready',
              snapshot: page.snapshot,
              firstAvailableCursor: page.firstAvailableCursor,
              lastCursor: page.nextCursor ?? after,
            });
            if (page.events.length) guardedSend({ type: 'events', events: page.events.map(present) });
            if (page.hasMore) guardedSend({ type: 'resync.required' });
          },
          onEvent: event => guardedSend({ type: 'events', events: [present(event)] }),
          onClose: reason => {
            if (socket.readyState === socket.OPEN)
              socket.close(4409, (reason ?? 'conversation stream ended').slice(0, 120));
          },
        });
        const heartbeat = setInterval(() => {
          if (!allowed())socket.close(4403,'Conversation changed');
          else if (socket.readyState === socket.OPEN) socket.ping();
        }, 30_000);
        if(socket.readyState!==socket.OPEN){clearInterval(heartbeat); follow.close();return;}
        socket.on('close', () => { clearInterval(heartbeat); follow.close(); });
      });
    });

  // Fleet has no pages of its own; every screen belongs to the App.
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not found' }));

  return {
    app, auth, audit, events,
    async close() {
      auth.shutdown();
      events.close();
      await app.close();
    },
  };
}

function setAuthCookies(reply: { header(name: string, value: string | string[]): unknown }, session: string, device: string, secure = false): void {
  const suffix = secure ? '; Secure' : '';
  reply.header('Set-Cookie', [
    `ofs_session=${encodeURIComponent(session)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${suffix}`,
    `ofs_device=${encodeURIComponent(device)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${suffix}`,
  ]);
}

function setSessionCookie(reply: { header(name: string, value: string | string[]): unknown }, session: string, secure = false): void {
  reply.header('Set-Cookie', `ofs_session=${encodeURIComponent(session)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure ? '; Secure' : ''}`);
}

function clearAuthCookies(reply: { header(name: string, value: string | string[]): unknown }): void {
  reply.header('Set-Cookie', [
    'ofs_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
    'ofs_device=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
  ]);
}

function promoteRequest(body: unknown): { ids: string[]; configRevision: string; draftRevision?: string } {
  const value = (body ?? {}) as { ids?: unknown; configRevision?: unknown; draftRevision?: unknown };
  if (!Array.isArray(value.ids) || value.ids.some(id => typeof id !== 'string'))
    throw new FleetError('invalid_request', 'ids must be a list of sketch ids');
  return {
    ids: value.ids as string[],
    configRevision: String(value.configRevision ?? ''),
    draftRevision: typeof value.draftRevision === 'string' ? value.draftRevision : undefined,
  };
}

function cryptoRandomId(): string { return randomBytes(12).toString('hex'); }

function requireSubprotocol(request: FastifyRequest, expected: string): void {
  const protocols = String(request.headers['sec-websocket-protocol'] ?? '')
    .split(',').map(value => value.trim());
  if (!protocols.includes(expected)) throw new FleetError('forbidden', `required subprotocol ${expected}`);
}

function authorizeSocket(
  socket: WebSocket, request: FastifyRequest,
  authorize: (hello: Record<string, unknown>) => Promise<void>,
): void {
  const timer = setTimeout(() => socket.close(4401, 'authorization timeout'), 5_000);
  socket.once('message', data => {
    clearTimeout(timer);
    void (async () => {
      try {
        const hello = JSON.parse(data.toString()) as Record<string, unknown>;
        await authorize(hello);
      } catch (error) {
        socket.close(4403, normalizeError(error).message.slice(0, 120));
      }
    })();
  });
}
