import {createNativeRuntime} from '../harness/native-runtime.js';
import {nativeMembershipMonitor} from '../application/native-membership.js';
import { isSessionBackend } from '../session/backends.js';
import { telegramTargetResolver } from './telegram-target.js';
import { NativeConversations } from '../application/native-conversations.js';
import { SupervisorOursTools, type SupervisorToolRequest, type SupervisorToolIdentity } from '../application/supervisor-ours-tools.js';
import { nativeParticipationRoot } from '../native-participation.js';
import { ConversationRoleObserver, type ConversationRoleState } from '../application/conversation-role-observer.js';
import { replaceFileAtomically } from '../atomic-file.js';
import {validateAccountBasePath,validateAccountOrigin} from '../account-origin.js';
import { startWorkspaceTunnel, type WorkspaceTunnel } from './workspace-tunnel.js';
import {createPrefixGateway,type ServiceTarget} from './prefix-gateway.js';
import { createWorkspaceEndpoint } from './workspace-endpoint.js';
import { createHostKey, createSealedEndpoint, hostPublicKey, type SealedEndpoint, type SealedPeer } from '../sealed/index.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {readClientProfile} from '../client-profile.js';
import {readPrivateFile} from '@ours.network/sdk/connector';
import { LayoutBindingGrants } from '../rooms-tasks/layout-binding-grants.js';
import { RoomLayoutService } from '../rooms-tasks/layout-service.js';
import { FleetNotificationProducer } from '../notifications/fleet-producer.js';
import { producerConfig } from '../notifications/outbox.js';
import { SubscriptionService } from '../subscriptions/service.js';
import { createCodexModelDiscovery } from '../harness/codex-models.js';
import { createClaudeModelDiscovery } from '../harness/claude-models.js';
import { SessionCatalog } from '../application/session-catalog.js';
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
import { sessionRemovalFor } from '../application/local-lifecycle.js';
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
      async call(roleId: string, request: SupervisorToolRequest, expected?: SupervisorToolIdentity) {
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
  const devices = new WorkspaceDeviceStore(webDir);
  const auth = new WebAuth(
    publicOrigin?.origin ?? `http://127.0.0.1:${requestedPort}`,
    publicOrigin?.host ?? `127.0.0.1:${requestedPort}`,
    Date.now, new TrustedDeviceStore(webDir),
    access, devices,appOrigin,accountBasePath,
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
          if (response.ok && isSessionBackend(snapshot?.backend)) backend = snapshot.backend;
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
  const runtime=createNativeRuntime(native);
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
  const claudeModels=createClaudeModelDiscovery();
  const commands = new RoleCommandService({
    resolveNative:async id=>existsSync(nativeParticipationRoot())?runtime.resolveNative(id):undefined,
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
  const codexModels = createCodexModelDiscovery();
  const configuration = new FleetConfigService({
    catalog: new SessionCatalog({codexModels,claudeModels}),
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
  // Remove (hide) and Restore for sessions, whatever started them; configured agents keep RoleRemovalService.
  const sessionRemoval = sessionRemovalFor(query, commands, taskRooms, {
    forgetNative: async (harness, nativeId, expected) => { if (existsSync(nativeParticipationRoot())) await (await native.participation()).forget(harness, nativeId, expected); },
    managedStateExists: roleId => existsSync(join(tmpRoot(), roleId)) || existsSync(join(agentsRoot(), roleId)),
  });
  const removal = new RoleRemovalService({
    configPath: options.configPath, ops, sessions: sessionRemoval,
    currentControlRole: process.env.OURS_FLEET_PROXY_CALLER,
  });
  // In a workspace the tunnel's far side is not trusted, and it may point the tunnel at any port here.
  // So Fleet's own listener takes requests only from this process's gateway, which names them with
  // this value, and the gateway serves only the inside of sealed channels.
  const passage = randomBytes(32).toString('base64url'), fleetHeaders = { 'x-ours-gateway': passage };
  const admitted = (value: unknown) => typeof value === 'string' && value.length === passage.length && timingSafeEqual(Buffer.from(value), Buffer.from(passage));
  const hostKey = workspaceGateway ? devices.hostKey(createHostKey) : undefined;
  const linkCode = (issuer: string | null = null) => {
    if (!hostKey) throw new FleetError('capability_unavailable', 'connect this computer to a workspace first: ours-fleet setup-tunnel');
    return { version: 2, origin: auth.origin, hostKey: hostPublicKey(hostKey), ...auth.workspaceEnrollment(issuer) };
  };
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
    onboardingSetup: async (answers, assertCurrent) => {
      await executeInitAnswers(answers, configuration.path, {
        async hostSetup() {
          for (const directory of [agentsRoot(), tmpRoot(), logsRoot()]) mkdirSync(directory, { recursive: true });
          await pickBackend().init(options.binPath);
        },
        publish: (path, setup) => publishSetup(path, setup, { beforeStage: assertCurrent, beforePublish: assertCurrent }),
      });
    },
    codexModels,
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
    nativeSessions: runtime.saved,
    sessionRemoval,
    // A target is resolved to the identity it really has on this host now; nothing is taken from the request.
    telegram: { resolveTarget: telegramTargetResolver(native) },
    async session(roleId, resolved) {
      const role = resolved ? resolved.role : await repository.get(roleId);
      if (!role) { await native.initialize(); const participant = await native.session(roleId); if (participant) return participant; }
      if (!role) throw new FleetError('role_not_found', `no such role '${roleId}'`);
      if (isSessionBackend(role.configuredBackend)) {
        const dir = repository.stateDir(role);
        if (!dir) throw new FleetError('control_unavailable', 'role state directory is unavailable');
        return new RoleSessionControlAdapter(dir, undefined, undefined, listener => observeRole(roleId, listener));
      }
      throw new FleetError('capability_unavailable', 'role session backend is unavailable');
    },
    };
    server = await buildWebServer(services, { origin: `http://127.0.0.1:${requestedPort}`, host: `127.0.0.1:${requestedPort}` }, { auth, linkCode, ...(workspaceGateway ? { admit: request => admitted(request.headers['x-ours-gateway']) } : {}) });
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
  let gateway:ReturnType<typeof createPrefixGateway>|undefined,sealed:SealedEndpoint|undefined,endpoint:ReturnType<typeof createWorkspaceEndpoint>|undefined;
  // Everything a tunnel can reach goes first, then the channels in it, then what served them.
  const closeGateway=async()=>{await endpoint?.close();await sealed?.close();await gateway?.close();};
  if(workspaceGateway)try{
    const profile=readClientProfile(),provider=new URL(profile.serverUrl),credential=readPrivateFile(profile.credentialPath,4096).toString('utf8').trim();
    const basePath=provider.pathname.replace(/\/$/,'');
    const services:ServiceTarget[]=['daemon','cowork','messenger','notifications'].map(name=>({prefix:'/'+name,origin:provider.origin,upstreamPrefix:basePath+'/'+name,headers:{'X-Ours-Api-Token':credential,...(name==='messenger'?{Origin:provider.origin,'X-Ours-Messenger-CSRF':'1'}:name==='cowork'?{Origin:provider.origin}:{})}}));
    gateway=createPrefixGateway({auth:server.auth,fleetOrigin:address,services,audit,fleetHeaders,peer:request=>(request.socket as Partial<{sealed:SealedPeer}>).sealed});
    sealed=await createSealedEndpoint({
      hostKey:hostKey!,server:gateway.server,
      // A key without a link gets a connection that can only ask for one.
      authorize:publicKey=>{const device=auth.identifyWorkspaceDevice(publicKey);return device?{deviceId:device.id}:'pairing';},
    });
    auth.onDeviceEnded(id=>sealed!.closeDevice(id));
    endpoint=createWorkspaceEndpoint({auth:server.auth,fleetOrigin:address,fleetHeaders,upgrade:(request,socket,head)=>sealed!.handleUpgrade(request,socket,head)});
    const listen = (port:number) => new Promise<void>((resolve,reject)=>{endpoint!.server.once('error',reject);endpoint!.server.listen(port,bind,()=>{endpoint!.server.off('error',reject);resolve();});});
    try { await listen(requestedPort); }
    catch(error) {
      const selection=resolve(webDir,'port-selection.json');
      if((error as NodeJS.ErrnoException).code!=='EADDRINUSE' || !existsSync(selection) || JSON.parse(readPrivateFile(selection,4096).toString()).expiresAt<=Date.now())throw error;
      await listen(0);
    }
    const bound=endpoint.server.address();if(!bound || typeof bound==='string')throw Error('Workspace listener did not bind');
    requestedPort=bound.port;
    replaceFileAtomically(resolve(webDir,'workspace-port.json'),JSON.stringify({port:requestedPort})+'\n',0o600);
  }catch(error){await closeGateway().catch(()=>{});await server.close();lock.release();throw error;}
  server.auth.setBoundary(browserOrigin, browserHost, publicOrigin ? {
    // nginx's safe default uses the loopback upstream as Host. The declared
    // browser Origin remains mandatory for auth/mutations and WebSocket hello,
    // so operators do not need a fragile Host-rewrite incantation.
    hosts: [localHost, `localhost:${actual.port}`,...(workspaceGateway?[`127.0.0.1:${requestedPort}`,`localhost:${requestedPort}`]:[])],
  } : {
    hosts: [`localhost:${actual.port}`], origins: [`http://localhost:${actual.port}`],
  });
  let control: WebControlServer | undefined, tunnel: WorkspaceTunnel | undefined;
  try {
    if (options.control !== false) control = await startWebControlServer({
      dir: webDir,
      async onOwnerTicket(ticket,proof,read){
        return (await import('./owner-runner.js')).ownerTicket(services,ticket,proof,read,auth);
      },
      onLinkDevice() { return linkCode(); },
      onListDevices() { return { devices: server.auth.listWorkspaceDevices() }; },
      onRemoveDevice(id) { return { removed: server.auth.revokeWorkspaceDevice(id) }; },
      onReopenTunnel() { tunnel?.reopen(); },
      onRevokeAll() { server.auth.revokeAllTrustedDevices(); },
    });
  } catch (error) {
    await closeGateway();
    await server.close();
    lock.release();
    throw error;
  }
  try { tunnel=await startWorkspaceTunnel(browserOrigin,requestedPort); }
  catch(error) {
    try { await control?.close(); await closeGateway(); await server.close(); }
    finally { lock.release(); }
    throw error;
  }
  const notifications = notificationConfig ? new FleetNotificationProducer(
    [agentsRoot(), tmpRoot()], resolve(webDir, 'notification-outboxes'), notificationConfig, options.log) : undefined;
  // Lease expiry is a state change even when a crashed discovery process writes no file.
  const checkMembership=nativeMembershipMonitor(native,runtime.adoptLegacy,()=>events.publish('role.changed',{}));
  const nativeExpiry = setInterval(async () => {
    if(!existsSync(nativeParticipationRoot()))return;
    try{await checkMembership();}catch{/* Reads report unavailable grants. Retry on the next pass. */}
  },5_000);
  nativeExpiry.unref();
  return {
    ...server, address: browserOrigin,
    async close() {
      clearInterval(nativeExpiry);
      native.close();
      try { await runtime.close(); await tunnel?.close(); await notifications?.close(); await control?.close(); await closeGateway(); await server.close(); }
      finally { lock.release(); }
    },
  };
}

function isLoopback(host: string): boolean {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}
