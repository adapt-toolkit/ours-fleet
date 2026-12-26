import { captureChatPopulation } from '../assistant-chat/population.js';
import { initializePersonalChat } from '../assistant-chat/mode.js';
import { telegramTargetResolver } from './telegram-target.js';
import { NativeConversations } from '../application/native-conversations.js';
import { SupervisorOursTools, type SupervisorToolRequest } from '../application/supervisor-ours-tools.js';
import { NativeParticipation, managedSessionIds, nativeHostProfile, nativeParticipationRoot } from '../native-participation.js';
import { claudeChatActivityAt } from '../application/native-claude-conversation.js';
import { ClaudeSessionCatalogue } from '../application/claude-session-catalogue.js';
import { ClaudeSessionResume } from '../application/claude-session-resume.js';
import { CodexSessionResume } from '../application/codex-session-resume.js';
import { finishCodexThread } from '../native-codex-wake.js';
import { InstalledNativeClaude, nativeClaudeProfileDirectory } from '../harness/native-claude-sdk.js';
import { createHash } from 'node:crypto';
import { ConversationRoleObserver, type ConversationRoleState } from '../application/conversation-role-observer.js';
import { replaceFileAtomically } from '../atomic-file.js';
import {validateAccountBasePath,validateAccountOrigin} from '../account-origin.js';
import { startWorkspaceTunnel } from './workspace-tunnel.js';
import {createPrefixGateway,type ServiceTarget} from './prefix-gateway.js';
import {readClientProfile} from '../client-profile.js';
import {readPrivateFile} from '@ours.network/sdk/connector';
import { LayoutBindingGrants } from '../rooms-tasks/layout-binding-grants.js';
import { RoomLayoutService } from '../rooms-tasks/layout-service.js';
import { FleetNotificationProducer } from '../notifications/fleet-producer.js';
import { producerConfig } from '../notifications/outbox.js';
import { SubscriptionService } from '../subscriptions/service.js';
import { createCodexModelDiscovery } from '../harness/codex-models.js';
import { createClaudeModelDiscovery } from '../harness/claude-models.js';
import { harnessCapabilities } from '../application/harness-capabilities.js';
import { existsSync, mkdirSync, realpathSync,readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, type FleetConfig } from '../config.js';
import { RoleRepository } from '../application/role-repository.js';
import { FleetQueryService } from '../application/fleet-query-service.js';
import { RoleSessionControlAdapter } from '../application/session-control.js';
import { StructuredLogService } from '../application/log-service.js';
import { RoleCommandService } from '../application/role-command-service.js';
import { RoleCreationService } from '../application/role-creation-service.js';
import { RoleRemovalService } from '../application/role-removal-service.js';
import { SessionRemovalService } from '../application/session-removal.js';
import { sessionLookupFrom } from '../application/session-missions.js';
import { FleetError } from '../application/errors.js';
import { controlRequest, controlSocketPath } from '../session/control.js';
import { pickBackend } from '../supervisor/index.js';
import { realExec } from '../exec.js';
import { home, stateRoot, agentsRoot, tmpRoot, logsRoot } from '../paths.js';
import { executeInitAnswers, publishSetup } from '../init-wizard.js';
import { AuditSink } from './audit.js';
import { FleetEventBus } from './events.js';
import { buildWebServer, type WebServer, type WebServices } from './server.js';
import { FleetConfigService } from './fleet-config-service.js';
import { mergeTopology } from './topology-model.js';
import { TopologyDraftStore } from './topology-draft-store.js';
import { TopologyPromoteService } from './topology-promote.js';
import { RoomLayoutDefinitions } from '../application/room-layout-definitions.js';
import { PresetProvenance } from '../application/preset-provenance.js';
import { doctor } from '../doctor.js';
import { acquireWebServerLock } from './lock.js';
import { WorkspaceDeviceStore } from './workspace-devices.js';
import { TrustedDeviceStore } from './device-store.js';
import { WebAuth } from './auth.js';
import { startWebControlServer, type WebControlServer } from './control.js';
import { WebAccessStore, validatePublicOrigin, type WebAccessConfig } from './access.js';
import { buildWatchdogFindings, cachedWatchdogFindingsProvider, WatchdogQueryService } from '../watchdog/query.js';
import { latestReport } from '../watchdog/store.js';
import { TaskRoomApplicationService } from '../application/task-room-service.js';

const CONFIG_CACHE_TTL_MS = 5_000;

/**
 * loadConfig re-parses YAML from disk on every call; the watchdog list/reports
 * routes get polled by the console UI, so cache the resolved config for a
 * short TTL rather than re-parsing per request. Runtime-only concern (not the
 * scheduler's), so a plain Date.now() clock is fine.
 */
function cachedConfigProvider(configPath: string | undefined) {
  let cached: { at: number; cfg: FleetConfig } | undefined;
  const read = () => {
    const now = Date.now();
    if (!cached || now - cached.at >= CONFIG_CACHE_TTL_MS) cached = { at: now, cfg: loadConfig(configPath) };
    return cached.cfg;
  };
  return Object.assign(read,{invalidate:()=>{cached=undefined;}});
}

export interface StartWebOptions {
  configPath?: string;
  /** Separate console state for an independently launched gateway. */
  webStateDir?: string;
  control?: boolean;
  port?: number;
  binPath: string;
  log?(line: string): void;
  bind?: string;
  publicOrigin?: string;
  access?: WebAccessConfig;
}

export interface RunningWebConsole extends WebServer {
  address: string;
}

export function runtimeOursTools(
  repository: Pick<RoleRepository,'get'>,
  native: Pick<NativeConversations,'oursTools'>,
  supervisorTools: Pick<SupervisorOursTools,'list'|'call'>,
) {
  return {
      async list(roleId: string) {
        if (!await repository.get(roleId)) { const registry = await native.oursTools(roleId); if (registry) return registry.listOursTools(roleId); }
        return supervisorTools.list(roleId);
      },
      async call(roleId: string, request: SupervisorToolRequest, expected?: {address:string;generation:number}) {
        if (!await repository.get(roleId)) {
          if (expected) throw new FleetError('forbidden','Native dispatch cannot verify the requested sender');
          const registry = await native.oursTools(roleId);
          if (registry) return registry.callOursTool(roleId, request);
        }
        return supervisorTools.call(roleId, request, expected);
      },
  };
}

export async function startWebConsole(options: StartWebOptions): Promise<RunningWebConsole> {
  captureChatPopulation(options.configPath);
  const notificationConfig = producerConfig(process.env, undefined, options.log);
  let requestedPort = options.port ?? 49_271;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535)
    throw new FleetError('invalid_request', 'port must be between 0 and 65535');
  const webDir = options.webStateDir ?? resolve(stateRoot(), 'web');
  const lock = acquireWebServerLock(webDir);
  const bind = options.bind ?? '127.0.0.1';
  const publicOrigin = options.publicOrigin ? validatePublicOrigin(options.publicOrigin) : undefined;
  const workspaceGateway=Boolean(publicOrigin && existsSync(resolve(stateRoot(),'workspace','binding.json')));
  if (!isLoopback(bind) && !publicOrigin) {
    lock.release();
    throw new FleetError('forbidden', 'a non-loopback bind requires an explicit --public-origin');
  }
  const access = options.access ?? new WebAccessStore(webDir).read();
  const bindingFile=resolve(stateRoot(),'workspace','binding.json');
  let appOrigin:string|undefined,accountBasePath:'/nightly'|undefined;
  try {if(existsSync(bindingFile)){const binding=JSON.parse(readFileSync(bindingFile,'utf8'));appOrigin=validateAccountOrigin(binding.appOrigin);accountBasePath=validateAccountBasePath(binding.accountBasePath)||undefined;}}catch(error){lock.release();throw error;}
  const auth = new WebAuth(
    publicOrigin?.origin ?? `http://127.0.0.1:${requestedPort}`,
    publicOrigin?.host ?? `127.0.0.1:${requestedPort}`,
    Date.now, new TrustedDeviceStore(webDir),
    access, new WorkspaceDeviceStore(webDir),appOrigin,accountBasePath,
  );
  const backend = pickBackend();
  const repository = new RoleRepository({
    configPath: options.configPath,
    probeBackend: async name => {
      let backend: import('../config.js').SessionBackendId | undefined;
      const permanent = resolve(home(), '.ours-fleet', 'agents', name);
      const temporary = resolve(home(), '.ours-fleet', 'tmp', name);
      for (const dir of [permanent, temporary]) {
        if (!existsSync(controlSocketPath(dir))) continue;
        try {
          const response = await controlRequest(dir, { command: 'snapshot' }, 500);
          const snapshot = response.result as { backend?: unknown } | undefined;
          if (response.ok && (snapshot?.backend === 'acp'
              || snapshot?.backend === 'codex-app-server')) backend = snapshot.backend;
        }
        catch { /* stale socket is evidence, not reachability */ }
      }
      return { backend };
    },
  });
  const events = new FleetEventBus();
  const roleMutations = new Set<() => void>();
  const signalRoleMutation = () => { for (const listener of roleMutations) listener(); };
  const native = new NativeConversations();
  const nativeClaudeTransport = new InstalledNativeClaude();
  const nativeClaudeRoot = join(nativeParticipationRoot(), 'claude-archive',
    createHash('sha256').update(nativeClaudeProfileDirectory()).digest('hex'));
  const catalogue: ClaudeSessionCatalogue = new ClaudeSessionCatalogue({
    transport: nativeClaudeTransport, managed: managedSessionIds, resuming: () => resume.active(),
    originDirectory: join(nativeClaudeRoot, 'native-origins'),
    chatActivityAt: claudeChatActivityAt,
    resumeEnabled: async () => {
      try { return !!(await native.participation()).authorization(); } catch { return false; }
    },
    bridged: async () => {
      if (!existsSync(nativeParticipationRoot())) return [];
      const participation = await native.participation();
      const verified = await Promise.all(participation.list().filter(row => row.harness === 'claude').map(async row => {
        const roleId = await participation.chatReadyClaudeRole(row.nativeId);
        return roleId === row.name ? { id: row.nativeId, roleId, title: row.title, cwd: row.cwd, timestamp: row.lastSeen,
          activity: participation.claudeActivity(row.nativeId) } : undefined;
      }));
      return verified.flatMap(row => row ?? []);
    },
  });
  const resume = new ClaudeSessionResume(join(nativeClaudeRoot, 'resumes'), nativeClaudeTransport,
    catalogue, () => native.participation(), {}, native);
  const codexResume = new CodexSessionResume(join(nativeParticipationRoot(), 'codex-resumes'), () => native.participation(), native);
  const supervisorTools = new SupervisorOursTools();
  try { if (existsSync(nativeParticipationRoot())) { await native.initialize(); await native.refreshDesktop(); } }
  catch (error) { lock.release(); throw error; }
  const observeRole = (roleId: string, listener: (state: ConversationRoleState) => void) => native.list().some(row => row.name === roleId) ? native.observe(roleId, listener) : new ConversationRoleObserver({
    roleId, configPath: options.configPath,
    subscribeMutations: changed => { roleMutations.add(changed); return () => { roleMutations.delete(changed); }; },
  }, listener);
  const audit = new AuditSink();
  const watchdogConfigProvider = cachedConfigProvider(options.configPath);
  const log = options.log ?? (() => {});
  let loggedWatchdogFindingsError = false;
  // Needs-attention integration: worst per-role watchdog finding,
  // rebuilt from stored reports. A store hiccup (corrupt state, unreadable
  // report) must never break the fleet list, so it degrades to an empty map
  // and logs once rather than repeating on every poll. status() calls this
  // once per role, so list()'s O(roles) sweep would otherwise cost
  // O(roles x watchdogs) disk reads every 1-3s of console polling —
  // cachedWatchdogFindingsProvider memoizes the whole build behind the same
  // TTL as the config cache above.
  const watchdogFindings = cachedWatchdogFindingsProvider(() => {
    try {
      return buildWatchdogFindings(watchdogConfigProvider(), latestReport);
    } catch (error) {
      if (!loggedWatchdogFindingsError) {
        loggedWatchdogFindingsError = true;
        log(`watchdog findings unavailable: ${(error as Error).message}`);
      }
      return new Map();
    }
  }, CONFIG_CACHE_TTL_MS);
  const query = new FleetQueryService({
    repository, supervisor: backend,
    capabilityContext: {},
    watchdogFindings,
    nativeParticipants: async () => {
      if (!existsSync(nativeParticipationRoot())) return [];
      await native.initialize();
      return native.list();
    },
  });
  const ops = { backend, binPath: options.binPath, log };
  const creation = new RoleCreationService({
    configPath: options.configPath, ops, binPath: options.binPath,
    allowedCwdRoots: [realpathSync(home()), realpathSync(process.cwd())],
    probeReady: async name => {
      const detail = await query.detail(name).catch(() => undefined);
      return detail?.status.overall === 'ready' || detail?.status.overall === 'busy'
        ? 'ready' : detail?.status.overall === 'attention' ? 'attention' : 'unknown';
    },
    onProgress: action => {
      signalRoleMutation();
      events.publish('creation.changed', action, action.roleId);
      void audit.record({
        roleId: action.roleId, action: `creation.${action.state}`,
        result: action.error?.code ?? action.state,
      });
    },
  });
  const removal = new RoleRemovalService({
    configPath: options.configPath, ops,
    currentControlRole: process.env.OURS_FLEET_PROXY_CALLER,
  });
  const claudeModels=createClaudeModelDiscovery();
  const commands = new RoleCommandService({
    modelMatchers:{'claude-code':claudeModels.matchesRole},
    repository, ops, configPath: options.configPath,
    status: async roleId => (await query.detail(roleId)).status,
    onProgress: receipt => {
      signalRoleMutation();
      events.publish('action.changed', receipt, receipt.roleId);
      void audit.record({
        roleId: receipt.roleId, action: `lifecycle.${receipt.action}`,
        result: receipt.state, errorCode: receipt.error?.code,
      });
    },
  });
  const logs = new StructuredLogService(backend, realExec);
  const watchdogs = new WatchdogQueryService(watchdogConfigProvider);
  const configuration = new FleetConfigService({
    configPath: options.configPath,
    preflight: path => doctor({ configPath: path, yamlMode: 'strict' }),
  });
  const topologyDrafts = new TopologyDraftStore({ dir: webDir });
  const readTopology = async () => mergeTopology(
    loadConfig(options.configPath), await query.list(), topologyDrafts.read());
  const topologyPromote = new TopologyPromoteService({
    drafts: topologyDrafts, configuration, topology: readTopology,
  });
  const taskRooms = new TaskRoomApplicationService(options.configPath, { binPath: () => options.binPath });
  // One-time, lock-guarded mission key migration before serving; failure leaves it to the next mutation.
  await taskRooms.prepareMissionKeys().catch(error => console.warn(`mission key migration deferred: ${(error as Error).message}`));
  // Finish of a native session (Start of an inactive one is its resume route). A runtime Fleet hosts is stopped and
  // the session stays saved; a Claude terminal/app session ends itself through its plugin (built-in /exit), confirmed
  // only by the session ending; a Codex thread is unloaded through the App Server's thread lifecycle.
  const nativeLifecycle = {
    async stop(roleId: string, actionId: string) {
      if (!existsSync(nativeParticipationRoot())) return undefined;
      await native.initialize();
      const row = native.list().find(item => item.name === roleId);
      if (!row) return undefined;
      if ('path' in row) throw new FleetError('capability_unavailable','Close this session in Codex Desktop');
      const name = row.title?.trim() || roleId;
      if (row.harness === 'claude' && row.nativeId && await resume.finish(row.nativeId)) return { state: 'succeeded' as const };
      if (row.harness === 'codex' && row.nativeId) {
        // A thread Fleet holds ends that hold first; either way Codex unloads it (archive, then unarchive).
        const hosted = await codexResume.finish(row.nativeId);
        const socket = (await native.participation()).authorization()?.codexSocket;
        if (hosted === 'not_hosted' && !socket) throw new FleetError('capability_unavailable', `${name} runs in your terminal; finish it there.`);
        const outcome = hosted !== 'not_hosted' ? hosted : await finishCodexThread(socket!, row.nativeId).catch(() => ({ state: 'uncertain' as const, reason: undefined }));
        return outcome.state === 'uncertain'
          ? { state: 'uncertain' as const, reason: `Couldn't confirm ${name} finished. It may still be running in your terminal.` } : outcome;
      }
      if (row.harness === 'claude') {
        const session = await native.session(roleId);
        if (!session) throw new FleetError('role_not_found', 'Native participant is disconnected');
        const outcome = await session.finishNative(actionId);
        return outcome.state === 'uncertain'
          ? { ...outcome, reason: `Couldn't confirm ${name} finished. It may still be running in your terminal.` } : outcome;
      }
      return undefined;
    },
  };
  // Remove (hide) and Restore for sessions, whatever started them; configured agents keep RoleRemovalService.
  const sessionRemoval = new SessionRemovalService({
    rows: () => query.list(true),
    finishNative: (roleId, actionId) => nativeLifecycle.stop(roleId, actionId),
    finishManaged: async (roleId, actionId) => {
      let receipt = await commands.execute({ roleId, action: 'stop', actionId });
      for (const until = Date.now() + 30_000; !['succeeded', 'failed', 'uncertain'].includes(receipt.state) && Date.now() < until;) {
        await new Promise(resolve => setTimeout(resolve, 250));
        receipt = commands.get(receipt.actionId) ?? receipt;
      }
      return receipt.state === 'succeeded' ? { state: 'succeeded' as const }
        : receipt.state === 'failed' ? { state: 'failed' as const, reason: receipt.error?.message } : { state: 'uncertain' as const };
    },
    detach: input => taskRooms.sessionMissions(sessionLookupFrom(() => query.list(true))).detach(input),
    forgetNative: async (harness, nativeId) => { if (existsSync(nativeParticipationRoot())) await (await native.participation()).forget(harness, nativeId); },
    managedStateExists: roleId => existsSync(join(tmpRoot(), roleId)) || existsSync(join(agentsRoot(), roleId)),
  });
  let server: WebServer;
  let services: WebServices;
  try {
    services = {
    query, repository, logs, commands, creation, removal, audit, events, watchdogs, configuration, observeRole,
    resourceScope:{configPath:configuration.path,roots:[agentsRoot(),tmpRoot(),nativeParticipationRoot()],subscribeMutations:listener=>events.subscribeResources(listener)},
    invalidateResourceCaches:()=>{watchdogConfigProvider.invalidate();watchdogFindings.invalidate();},
    taskRooms,
    roomLayouts: new RoomLayoutDefinitions(options.configPath),
    layoutBindings: new LayoutBindingGrants(new RoomLayoutService(options.configPath).supervisor()),
    presetProvenance: new PresetProvenance(options.configPath),
    topology: readTopology, topologyDrafts, topologyPromote,
    // Same boundary as `ours-fleet init --settings`: existing files are preserved, missing defaults are added.
    onboardingSetup: async (answers, personalChat) => {
      await executeInitAnswers(answers, configuration.path, {
        async hostSetup() {
          for (const directory of [agentsRoot(), tmpRoot(), logsRoot()]) mkdirSync(directory, { recursive: true });
          await pickBackend().init(options.binPath);
        },
        publish: (path, setup) => publishSetup(path, setup, { onFirstProfile: personalChat ? initializePersonalChat : undefined }),
      });
    },
    codexModels: createCodexModelDiscovery(),
    claudeModels,
    harnessMissing: async harness => (await harnessCapabilities({ harnesses: [harness] })).unavailable?.[0]?.reason,
    subscriptions: new SubscriptionService({
      agents: async () => (await query.list(true)).filter(({role}) => !role.nativeParticipation).map(({ role, status }) => ({
        roleId: role.id, stateDir: repository.stateDir(role), running: status.supervisor.liveness === 'running',
      })),
      onChange: () => events.publish('subscription.changed', {}),
    }),
    // Native terminal participants have no supervisor; their tools run over the session's own attachment.
    oursTools: runtimeOursTools(repository, native, supervisorTools),
    // Verified against the session's live Ours binding, not only the registry's recorded CID.
    nativeParticipantCid: (name: string) => native.verifiedCid(name),
    nativeClaude: { catalogue, resume },
    nativeCodex: { resume: codexResume },
    nativeLifecycle, sessionRemoval,
    // A target is resolved to the identity it really has on this host now; nothing is taken from the request.
    telegram: { resolveTarget: telegramTargetResolver(native) },
    async session(roleId, resolved) {
      const role = resolved ? resolved.role : await repository.get(roleId);
      if (!role) { await native.initialize(); const participant = await native.session(roleId); if (participant) return participant; }
      if (!role) throw new FleetError('role_not_found', `no such role '${roleId}'`);
      if (role.configuredBackend === 'acp'
          || role.configuredBackend === 'codex-app-server') {
        const dir = repository.stateDir(role);
        if (!dir) throw new FleetError('control_unavailable', 'role state directory is unavailable');
        return new RoleSessionControlAdapter(dir, undefined, undefined, listener => observeRole(roleId, listener));
      }
      throw new FleetError('capability_unavailable', 'role session backend is unavailable');
    },
    };
    server = await buildWebServer(services, { origin: `http://127.0.0.1:${requestedPort}`, host: `127.0.0.1:${requestedPort}` }, { auth });
  } catch (error) {
    lock.release();
    throw error;
  }
  let address: string;
  try { address = await server.app.listen({ host: workspaceGateway?'127.0.0.1':bind, port: workspaceGateway?0:requestedPort }); }
  catch (error) { await server.close(); lock.release(); throw error; }
  const actual = new URL(address);
  const localHost = `127.0.0.1:${actual.port}`;
  const browserOrigin = publicOrigin?.origin ?? `http://${localHost}`;
  const browserHost = publicOrigin?.host ?? localHost;
  let gateway:ReturnType<typeof createPrefixGateway>|undefined;
  if(workspaceGateway)try{
    const profile=readClientProfile(),provider=new URL(profile.serverUrl),credential=readPrivateFile(profile.credentialPath,4096).toString('utf8').trim();
    const basePath=provider.pathname.replace(/\/$/,'');
    const services:ServiceTarget[]=['daemon','cowork','messenger','notifications'].map(name=>({prefix:'/'+name,origin:provider.origin,upstreamPrefix:basePath+'/'+name,stripBrowserContext:true,headers:{'X-Ours-Api-Token':credential,...(name==='messenger'?{Origin:provider.origin,'X-Ours-Messenger-CSRF':'1'}:name==='cowork'?{Origin:provider.origin}:{})},
      // The App reports a visible page to the notification service, so an open app is not sent a push.
      ...(name==='notifications'?{deviceSocketPaths:['/api/v1/presence']}:{})}));
    gateway=createPrefixGateway({auth:server.auth,fleetOrigin:address,services,audit});
    const listen = (port:number) => new Promise<void>((resolve,reject)=>{gateway!.server.once('error',reject);gateway!.server.listen(port,bind,()=>{gateway!.server.off('error',reject);resolve();});});
    try { await listen(requestedPort); }
    catch(error) {
      const selection=resolve(webDir,'port-selection.json');
      if((error as NodeJS.ErrnoException).code!=='EADDRINUSE' || !existsSync(selection) || JSON.parse(readPrivateFile(selection,4096).toString()).expiresAt<=Date.now())throw error;
      await listen(0);
    }
    const bound=gateway.server.address();if(!bound || typeof bound==='string')throw Error('Workspace listener did not bind');
    requestedPort=bound.port;
    replaceFileAtomically(resolve(webDir,'workspace-port.json'),JSON.stringify({port:requestedPort})+'\n',0o600);
  }catch(error){await gateway?.close().catch(()=>{});await server.close();lock.release();throw error;}
  server.auth.setBoundary(browserOrigin, browserHost, publicOrigin ? {
    // nginx's safe default uses the loopback upstream as Host. The declared
    // browser Origin remains mandatory for auth/mutations and WebSocket hello,
    // so operators do not need a fragile Host-rewrite incantation.
    hosts: [localHost, `localhost:${actual.port}`,...(workspaceGateway?[`127.0.0.1:${requestedPort}`,`localhost:${requestedPort}`]:[])],
  } : {
    hosts: [`localhost:${actual.port}`], origins: [`http://localhost:${actual.port}`],
  });
  let control: WebControlServer | undefined;
  try {
    if (options.control !== false) control = await startWebControlServer({
      dir: webDir,
      async onOwnerTicket(ticket,proof,read){
        return (await import('./owner-runner.js')).ownerTicket(services,ticket,proof,read,auth);
      },
      onLinkDevice() { return {version:1,origin:browserOrigin,...server.auth.workspaceEnrollment()}; },
      onRevokeAll() { server.auth.revokeAllTrustedDevices(); },
    });
  } catch (error) {
    await gateway?.close();
    await server.close();
    lock.release();
    throw error;
  }
  let stopTunnel:()=>Promise<void>;
  try { stopTunnel=await startWorkspaceTunnel(browserOrigin); }
  catch(error) {
    try { await control?.close(); await gateway?.close(); await server.close(); }
    finally { lock.release(); }
    throw error;
  }
  const notifications = notificationConfig ? new FleetNotificationProducer(
    [agentsRoot(), tmpRoot()], resolve(webDir, 'notification-outboxes'), notificationConfig, options.log) : undefined;
  // Lease expiry is a state change even when a crashed discovery process writes no file.
  let nativeMembership = '';
  let nativeGenerations = '';
  let checkingNative = false;
  let nextLegacyAdoption = 0;
  const nativeExpiry = setInterval(async () => {
    if (checkingNative || !existsSync(nativeParticipationRoot())) return;
    checkingNative = true;
    try {
      const registry = new NativeParticipation(await nativeHostProfile());
      // Sessions that joined before activation proofs: adopt each with the process Claude's own roster names for it.
      const legacy = registry.legacyClaudeSessions();
      if (legacy.length > 0 && Date.now() >= nextLegacyAdoption) {
        nextLegacyAdoption = Date.now() + 30_000;
        const roster = await nativeClaudeTransport.live().catch(() => []);
        for (const id of legacy) {
          const pid = roster.find(row => row.id === id)?.pid;
          if (pid) await registry.adoptLegacyClaude(id, pid).catch(() => false);
        }
      }
      const rows = registry.list();
      await native.refreshDesktop();
      const desktop = native.list().filter(row=>'path' in row);
      const active = new Map(rows.map(row => [row.name, row.generation]));
      for(const row of desktop) active.set(row.name,undefined);
      native.retireDisconnected(active);
      await native.refreshPermissions();
      // Activity is part of the signature, so a native turn starting or finishing reaches live role views.
      const membership = JSON.stringify(desktop.map(r=>[r.name,r.activity,r.title])) + JSON.stringify(rows.map(row => [row.name, row.cid, row.generation,
        row.harness === 'claude' ? registry.claudeActivity(row.nativeId) : row.activity ?? 'unknown',
        // Whether App approvals are available (a Fleet-hosted runtime) is a role capability too.
        native.list().find(view => view.name === row.name)?.permissions ?? false,
        native.list().find(view => view.name === row.name)?.permissionsObserved ?? false]).sort());
      if (membership !== nativeMembership) { nativeMembership = membership; events.publish('role.changed', {}); }
      // Cards of ended generations: checked at startup and whenever a participant or its generation changes.
      const generations = JSON.stringify(rows.map(row => [row.name, row.cid, row.generation]).sort());
      if (generations !== nativeGenerations) {
        await native.initialize();
        try { native.retireEndedPermissions(); nativeGenerations = generations; } catch { /* retried on the next pass */ }
      }
    } catch { /* Reads report the error; do not turn an unavailable grant into an empty snapshot. */ }
    finally { checkingNative = false; }
  }, 5_000);
  nativeExpiry.unref();
  return {
    ...server, address: browserOrigin,
    async close() {
      clearInterval(nativeExpiry);
      native.close();
      try { await resume.close(); await codexResume.close(); await stopTunnel(); await notifications?.close(); await control?.close(); await gateway?.close(); await server.close(); }
      finally { lock.release(); }
    },
  };
}

function isLoopback(host: string): boolean {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}
