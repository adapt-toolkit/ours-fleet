import { MemberCheckExpired, memberSettings } from '../rooms-tasks/member-review.js';
import { PreLaunchRefusal, denyManagedLaunch, requireManualLaunch } from './team-authority.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import {
  ConfigError, loadConfig, NOTIFY_EVENT_TYPES, resolveMonitorConfig,
  resolvePermissions, ROLE_NAME_RE, validateMonitorConfig,
  type CommonPermissions, type MonitorConfig, type MonitorInterrupt, type NotifyEventType,
  type SessionBackendId,
} from '../config.js';
import {
  daemonIdentityProvisioner,
  type CreationCoreStage, type CreationDeps, type IdentityProvisioner,
} from '../creation.js';
import { replaceFileAtomically } from '../atomic-file.js';
import { stateRoot } from '../paths.js';
import {
  spawnDryRun, spawnPermanent, spawnTemp,
  type SpawnOpts, type SupervisorLauncher,
} from '../spawn.js';
import type { OpsDeps } from '../ops.js';
import type { ResolvedRole } from '../config.js';
import { FleetError, normalizeError } from './errors.js';
import { verifiedFleetCaller } from '../fleet-caller.js';
import { FLEET_PROXY_STATE_DIR_ENV, inheritCallerSpawnDefaults, type ManagedFleetSpawnResult } from '../fleet-proxy.js';
import { getAdapter } from '../harness/registry.js';
import { reviewCreation,type CreationAccess } from './creation-admission.js';
import type { SessionCatalog } from './session-catalog.js';

// The manual room action stays in the server process. A snapshot on disk
// does not contain this callback and cannot recreate the Owner's approval.
export async function createReviewedRoomMember(
  options: SpawnOpts,
  binPath: string,
  shown: import('../rooms-tasks/member-review.js').MemberReview['preview'],
  guard: () => void,
  refuse: (cause: Error) => never,
) {
  const veto = (cause: unknown): never => {
    if (cause instanceof PreLaunchRefusal) throw cause;
    return refuse(cause instanceof Error ? cause : Error('Member admission failed.'));
  };
  let check: () => void;
  try {
    requireManualLaunch(!!options.callerRole || !!process.env[FLEET_PROXY_STATE_DIR_ENV]);
    guard();
    const role = spawnDryRun(options).resolvedRole;
    const current = memberSettings(role);
    if (
      current.harness !== shown.harness ||
      current.session !== shown.session ||
      current.model !== shown.model ||
      JSON.stringify(current.fallbacks) !== JSON.stringify(shown.fallbacks) ||
      current.effort !== shown.effort ||
      (shown.permissions && (role.permissions.approval !== shown.permissions.approval ||
        role.permissions.filesystem !== shown.permissions.filesystem))
    )
      throw new FleetError('stale_state', 'The member settings changed before launch.');
    const since = Date.now();
    const { assertCurrent } = await reviewCreation(
      options,
      role,
      loadConfig(options.configPath).files,
      {
        guard() {
          guard();
          const elapsed = Date.now() - since;
          if (elapsed < 0 || elapsed >= 15_000)
            throw new MemberCheckExpired('The member check expired before launch.');
        },
      },
    );
    assertCurrent();
    check = assertCurrent;
  } catch (error) {
    return veto(error);
  }
  // Errors from the launcher itself must never be treated as a clean refusal.
  return spawnTemp(options, binPath, undefined, {
    guard() {
      try {
        check();
      } catch (error) {
        veto(error);
      }
    },
    refuseBeforeLaunch: refuse,
  });
}

export interface CreateRoleSessionRequest {
  name: string;
  brain: import('../config.js').AgentSelection;
  role: import('../config.js').AgentSelection;
  cwd?: string;
  lifetime: 'permanent' | 'temporary';
  coordinator?: string;
  permissions: CommonPermissions;
  monitor?: WebCreationMonitor;
  openAfterCreate: boolean;
  highRiskAcknowledged?: boolean;
  reuseExistingIdentityAcknowledged?: boolean;
  unverifiedIdentityAcknowledged?: boolean;
}

export type WebCreationMonitor =
  | { mode: 'native' }
  | {
    mode: 'fleet'; interrupt: MonitorInterrupt; wake_sources: NotifyEventType[];
    batch_ms: number; inject: 'notification';
  };

export interface CreationCapabilities {
  available: boolean;
  reasons: string[];
  lifetimes: Array<'permanent' | 'temporary'>;
  identityBootstrap: {
    mode: 'current-fleet-first-boot';
    existingIdentity: IdentityPreflight;
    bindingEvidence: 'not-structured';
    warnings: string[];
  };
  safePermissionSchemaVersion: 1;
  monitor: {
    modes: Array<'fleet' | 'native'>;
    wakeSources: NotifyEventType[];
    injectModes: ['notification'];
    defaults: MonitorConfig;
  };
}

export type IdentityPreflight = 'verified' | 'missing' | 'unknown';

export interface CreationPreview {
  request: CreateRoleSessionRequest;
  effective: {
    name: string; identity: string; harness: string; session: SessionBackendId;
    model?: string; reasoningEffort?: string; cwd?: string; lifetime: 'permanent' | 'temporary';
    permissions: CommonPermissions;
    monitor: MonitorConfig;
  };
  provenance: Record<string, 'request' | 'fleet-default' | 'built-in'>;
  warnings: string[];
  prerequisites: string[];
  identityBootstrap: {
    existingIdentity: IdentityPreflight;
    derivedIdentity: string;
    mode: 'current-fleet-first-boot';
    bindingEvidence: 'not-structured';
  };
  previewHash: string;
}

export type CreationStage =
  | 'validating' | 'reserving' | 'checking_identity' | 'writing_role'
  | 'registering_supervisor' | 'starting_temp' | 'launched'
  | 'identity_bootstrap_pending' | 'waiting_for_session'
  | 'session_reachable' | 'attention' | 'launched_unconfirmed'
  | 'failed' | 'rollback_incomplete';

export interface CreationAction {
  actionId: string;
  requestHash: string;
  roleId: string;
  session: SessionBackendId;
  lifetime: 'permanent' | 'temporary';
  state: CreationStage;
  stages: Array<{ stage: CreationStage; at: string; detail?: string }>;
  createdAt: string;
  updatedAt: string;
  error?: ReturnType<FleetError['toJSON']>;
  openPath?: string;
  identityCheck?: IdentityPreflight;
  identityBindingEvidence: 'not-structured';
  /** Hash only; the browser's raw idempotency key is never persisted. */
  idempotencyHash?: string;
}

export interface RoleCreationServiceOptions {
  catalog?:SessionCatalog;
  configPath?: string;
  ops: OpsDeps;
  binPath: string;
  /** Test seam for today's authenticated GET /identities existence check. */
  identityProvisioner?: IdentityProvisioner;
  tempLauncher?: SupervisorLauncher;
  allowedCwdRoots?: string[];
  journalDir?: string;
  probeReady?: (name: string, session: SessionBackendId) => Promise<'ready' | 'attention' | 'unknown'>;
  onProgress?: (action: CreationAction) => void;
  /** Direct/managed callers must not create or restore the web action journal. */
  journal?: boolean;
}

export type CreationPlan =
  | { origin: 'direct'; options: SpawnOpts; preview: ReturnType<typeof spawnDryRun> }
  | { origin: 'managed'; options: SpawnOpts; preview: ReturnType<typeof spawnDryRun>; caller: string; inherited: string[] };

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
};
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

function bounded(value: string | undefined, name: string, max: number): void {
  if (value === undefined) return;
  if (value.length > max || /[\0\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    throw new FleetError('invalid_request', `${name} is invalid or exceeds ${max} characters`);
}

export class RoleCreationService {
  private readonly actions = new Map<string, CreationAction>();
  private readonly idempotency = new Map<string, { requestHash: string; actionId: string }>();
  private readonly inFlight = new Set<string>();
  private readonly journalDir: string;
  private readonly identityProvisioner: IdentityProvisioner;

  constructor(private readonly options: RoleCreationServiceOptions) {
    this.journalDir = options.journalDir ?? `${stateRoot()}/web/creation-actions`;
    if (options.journal !== false) mkdirSync(this.journalDir, { recursive: true, mode: 0o700 });
    this.identityProvisioner = options.identityProvisioner ?? daemonIdentityProvisioner();
    if (options.journal !== false) this.restore();
  }

  previewSpawn(input: { origin: 'direct'; options: SpawnOpts }
    | { origin: 'managed'; caller: ResolvedRole; options: SpawnOpts }): CreationPlan {
    if (input.origin === 'direct') {
      const options = { ...input.options, configPath: input.options.configPath ?? this.options.configPath,
        surface: 'cli' as const };
      return { origin: 'direct', options, preview: spawnDryRun(options) };
    }
    const inherited = inheritCallerSpawnDefaults(
      input.caller, input.options, this.options.configPath,
    );
    const options = { ...inherited.options, surface: 'agent' as const,
      callerRole: input.caller.name };
    return { origin: 'managed', options, caller: input.caller.name,
      inherited: inherited.inherited, preview: spawnDryRun(options) };
  }

  async reviewSpawn(options:SpawnOpts){
    const plan=this.previewSpawn({origin:'direct',options:structuredClone(options)}) as Extract<CreationPlan,{origin:'direct'}>;
    const warnings = new Set<string>();
    const direct = (!options.surface || options.surface === 'cli') &&
      !verifiedFleetCaller() && !process.env[FLEET_PROXY_STATE_DIR_ENV];
    const {assertCurrent}=await reviewCreation(plan.options,plan.preview.resolvedRole,loadConfig(plan.options.configPath).files,{
      catalog:this.options.catalog,
      directWarning: direct ? message => warnings.add(message) : undefined,
    });
    assertCurrent();
    for (const warning of warnings) plan.preview.warning += '. ' + warning;
    return {plan,assertCurrent,warnings};
  }

  async createDirect(options: SpawnOpts): Promise<{
    plan: Extract<CreationPlan, { origin: 'direct' }>; statePath: string;
  }> {
    requireManualLaunch();
    const {plan,assertCurrent,warnings}=await this.reviewSpawn(options);
    for (const warning of warnings) this.options.ops.log('Warning: ' + warning);
    assertCurrent();
    return { plan, statePath: await this.launchSync(plan.options,{guard:assertCurrent}) };
  }

  async createManaged(_caller: ResolvedRole, _requested: SpawnOpts): Promise<ManagedFleetSpawnResult> {
    return denyManagedLaunch();
  }

  private launchSync(options: SpawnOpts, creation?: CreationDeps): Promise<string> {
    return options.temp
      ? spawnTemp(options, this.options.binPath, this.options.tempLauncher, creation)
      : spawnPermanent(options, this.options.ops, creation);
  }

  async capabilities(): Promise<CreationCapabilities> {
    const reasons: string[] = [];
    let defaults: Record<string, unknown> = {};
    try {
      const config = loadConfig(this.options.configPath);
      defaults = config.defaults;
    }
    catch (error) { reasons.push(`configuration is invalid: ${(error as Error).message}`); }
    return {
      available: reasons.length === 0,
      reasons,
      lifetimes: ['permanent', 'temporary'],
      identityBootstrap: {
        mode: 'current-fleet-first-boot',
        existingIdentity: 'unknown',
        bindingEvidence: 'not-structured',
        warnings: [
          'Identity binding is completed by the new harness from its generated first-boot briefing.',
        ],
      },
      safePermissionSchemaVersion: 1,
      monitor: {
        modes: ['fleet', 'native'], wakeSources: [...NOTIFY_EVENT_TYPES],
        injectModes: ['notification'],
        defaults: resolveMonitorConfig(defaults.monitor, undefined),
      },
    };
  }

  async preview(input: CreateRoleSessionRequest,access:CreationAccess={}): Promise<CreationPreview> {
    const {preview,assertCurrent}=await this.review(this.validate(input),access);
    assertCurrent();
    return preview;
  }

  private async review(request:CreateRoleSessionRequest,access:CreationAccess) {
    access.guard?.();
    const cfg = loadConfig(this.options.configPath);
    const defaults = cfg.defaults;
    const opts = this.spawnOptions(request);
    let resolved: ResolvedRole;
    try {
      resolved = spawnDryRun(opts).resolvedRole;
    } catch (error) {
      // The base configuration loaded successfully. A schema error while
      // adding this definition is an input error, not a server diagnostic.
      if (error instanceof ConfigError)
        throw new FleetError('invalid_request', 'Check the role, harness, model and effort settings.');
      throw error;
    }
    const cwd = request.cwd ? this.resolveCwd(request.cwd) : undefined;
    const effective = {
      name: request.name, identity: request.name,
      harness: resolved.harness, session: resolved.session, model: resolved.model,
      reasoningEffort: resolved.effort,
      cwd, lifetime: request.lifetime,
      permissions: resolvePermissions(defaults.permissions, request.permissions),
      monitor: resolveMonitorConfig(defaults.monitor, request.monitor, { harness: resolved.harness }),
    };
    const {assertCurrent,revision,version}=await reviewCreation(opts,resolved,cfg.files,{catalog:this.options.catalog,...access});
    assertCurrent();
    const warnings: string[] = [];
    const policy=getAdapter(effective.harness).creationWarnings?.(resolved);
    if (effective.permissions.approval === 'allow')
      warnings.push(policy?.elevated ?? 'approval=allow maps to an elevated native permission mode');
    if (effective.permissions.filesystem === 'unrestricted')
      warnings.push('filesystem=unrestricted grants access outside the workspace');
    if (effective.permissions.filesystem === 'read-only' && policy?.readOnly)
      warnings.push(policy.readOnly);
    const existingIdentity = await this.checkIdentity(request.name);
    assertCurrent();
    if (existingIdentity === 'verified')
      warnings.push(`local identity '${request.name}' already exists and will be reused`);
    else if (existingIdentity === 'missing')
      warnings.push(`identity '${request.name}' will be created and bound by the harness on first boot`);
    else
      warnings.push('identity existence could not be verified; first-boot creation may be required');
    if ((effective.permissions.approval==='allow'||effective.permissions.filesystem==='unrestricted') && !request.highRiskAcknowledged)
      throw new FleetError('invalid_request', 'high-risk permissions require explicit acknowledgment');
    const capabilities = await this.capabilities();
    const prerequisites = [...capabilities.reasons];
    if (existingIdentity === 'verified' && !request.reuseExistingIdentityAcknowledged)
      prerequisites.push('confirm reuse of the existing local identity');
    if (existingIdentity === 'unknown' && !request.unverifiedIdentityAcknowledged)
      prerequisites.push('confirm creation with an unverified identity preflight');
    const provenance = {
      brain: 'request', role: 'request', identity: 'built-in',
      cwd: request.cwd ? 'request' : 'built-in', permissions: 'request',
      monitor: request.monitor ? 'request' : defaults.monitor ? 'fleet-default' : 'built-in',
    } as const;
    assertCurrent();
    const identityBootstrap = {
      existingIdentity, derivedIdentity: request.name,
      mode: 'current-fleet-first-boot' as const,
      bindingEvidence: 'not-structured' as const,
    };
    const previewHash = hash({ request, effective, identityBootstrap, version, revision });
    return {assertCurrent,preview:{
      request, effective, provenance, warnings, prerequisites,
      identityBootstrap, previewHash,
    } satisfies CreationPreview};
  }

  async create(
    input: CreateRoleSessionRequest, previewHash: string, idempotencyKey: string, browserSession: string,
    /** Checks a new request only; a retry of an accepted request returns its action. */
    checkNewRequest?: CreationAccess | ((input: CreateRoleSessionRequest) => Promise<void>),
  ): Promise<CreationAction> {
    requireManualLaunch();
    if (!/^[A-Za-z0-9_-]{22,256}$/.test(idempotencyKey))
      throw new FleetError('invalid_request', 'Idempotency-Key must contain at least 128 bits');
    const access=typeof checkNewRequest==='function'?{}:checkNewRequest??{};
    const request=this.validate(input);
    const requestHash=hash(request);
    const key = hash(`${browserSession}\0${idempotencyKey}`);
    const replay=()=>{
      access.guard?.();
      const existing = this.idempotency.get(key);
      if(!existing)return;
      if (existing.requestHash !== requestHash)
        throw new FleetError('idempotency_conflict', 'Idempotency-Key was already used for another request');
      return this.actions.get(existing.actionId)!;
    };
    const previous=replay();
    if(previous)return previous;
    let reviewed;
    try {
      if(typeof checkNewRequest==='function')await checkNewRequest(structuredClone(request));
      reviewed=await this.review(request,access);
    } catch(error) {
      const accepted=replay();
      if(accepted)return accepted;
      throw error;
    }
    // A concurrent retry may have won while discovery or identity checks ran.
    const accepted=replay();
    if(accepted)return accepted;
    const {preview,assertCurrent}=reviewed;
    assertCurrent();
    if (preview.previewHash !== previewHash)
      throw new FleetError('stale_state', 'preview is stale; review the effective plan again');
    if (preview.prerequisites.length)
      throw new FleetError('prerequisite_unavailable', preview.prerequisites.join('; '));
    if (this.inFlight.has(preview.effective.name))
      throw new FleetError('conflict', `role '${preview.effective.name}' is already being created`);
    const now = new Date().toISOString();
    const action: CreationAction = {
      actionId: randomUUID(), requestHash, roleId: preview.effective.name,
      session: preview.effective.session, lifetime: preview.effective.lifetime,
      state: 'validating', stages: [{ stage: 'validating', at: now }],
      createdAt: now, updatedAt: now,
      idempotencyHash: key,
      identityBindingEvidence: 'not-structured',
    };
    this.persist(action);
    this.idempotency.set(key, { requestHash, actionId: action.actionId });
    this.actions.set(action.actionId, action);
    this.inFlight.add(action.roleId);
    void this.run(action, preview,assertCurrent).finally(() => this.inFlight.delete(action.roleId));
    return action;
  }

  /** A copy: progress advances the stored receipt in place, and a reader compares or serializes what it was given later. */
  get(actionId: string): CreationAction | undefined { return structuredClone(this.actions.get(actionId)); }

  private async run(action: CreationAction, preview: CreationPreview,guard:()=>void): Promise<void> {
    try {
      guard();
      const latestIdentity = await this.checkIdentity(action.roleId);
      guard();
      if (
        latestIdentity === 'verified'
        && preview.identityBootstrap.existingIdentity !== 'verified'
        && !preview.request.reuseExistingIdentityAcknowledged
      ) {
        throw new FleetError(
          'stale_state',
          `identity '${action.roleId}' appeared after preview; review and confirm reuse`,
        );
      }
      const creation: CreationDeps = {
        guard,
        // Permanent identity infrastructure is reconciled before launch. A
        // temporary identity must still be created by its eventual connector
        // session because that exact lease owns cleanup.
        identityProvisioner: preview.effective.lifetime === 'permanent'
          ? this.identityProvisioner
          : { exists: name => this.identityProvisioner.exists(name) },
        onStage: (stage, evidence) => this.coreStage(action, stage, evidence),
      };
      await this.launchSync(this.spawnOptions(preview.request, action.actionId), creation);
      this.stage(action, 'launched', 'launch accepted; readiness not yet confirmed');
      this.stage(
        action, 'identity_bootstrap_pending',
        preview.effective.lifetime === 'permanent'
          ? 'fleet established the permanent identity; the harness must bind it from the generated briefing'
          : 'the harness must choose or create and bind its session-owned temporary identity from the generated briefing',
      );
      this.stage(action, 'waiting_for_session');
      const ready = await this.waitForReady(action.roleId, action.session);
      if (ready === 'ready') {
        action.openPath = `/roles/${encodeURIComponent(action.roleId)}/activity`;
        this.stage(
          action, 'session_reachable',
          'session is reachable; identity binding has no structured evidence in this version',
        );
      } else if (ready === 'attention') {
        action.openPath = `/roles/${encodeURIComponent(action.roleId)}`;
        this.stage(
          action, 'attention',
          'session evidence needs attention; first-boot identity binding remains unconfirmed',
        );
      } else {
        action.openPath = `/roles/${encodeURIComponent(action.roleId)}`;
        this.stage(action, 'launched_unconfirmed', 'launch committed; session readiness timed out');
      }
    } catch (error) {
      const fleetError = normalizeError(error);
      const rollbackIncomplete = /rollback also failed/i.test(fleetError.message);
      action.error = new FleetError(
        rollbackIncomplete ? 'rollback_incomplete' : fleetError.code,
        fleetError.message, { retryable: fleetError.retryable, provesOffline: fleetError.provesOffline },
      ).toJSON();
      this.stage(action, rollbackIncomplete ? 'rollback_incomplete' : 'failed');
    }
  }

  private async waitForReady(
    role: string, session: SessionBackendId,
  ): Promise<'ready' | 'attention' | 'unknown'> {
    if (!this.options.probeReady) return 'unknown';
    for (let attempt = 0; attempt < 20; attempt++) {
      const state = await this.options.probeReady(role, session).catch(() => 'unknown' as const);
      if (state !== 'unknown') return state;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return 'unknown';
  }

  private validate(input: CreateRoleSessionRequest): CreateRoleSessionRequest {
    const allowed = new Set([
      'name', 'brain', 'role', 'cwd', 'lifetime',
      'coordinator', 'permissions', 'monitor', 'openAfterCreate',
      'highRiskAcknowledged', 'reuseExistingIdentityAcknowledged',
      'unverifiedIdentityAcknowledged',
    ]);
    const unsupported = Object.keys(input as unknown as Record<string, unknown>)
      .filter(key => !allowed.has(key));
    if (unsupported.length)
      throw new FleetError('invalid_request', `unsupported web creation field: ${unsupported[0]}`);
    if (!ROLE_NAME_RE.test(input.name)) throw new FleetError('invalid_request', 'invalid role name');
    if (!input.brain || !input.role)
      throw new FleetError('invalid_request', 'brain and role selections are required');
    if (!['permanent', 'temporary'].includes(input.lifetime))
      throw new FleetError('invalid_request', 'unsupported lifetime');
    bounded(input.coordinator, 'coordinator', 128);
    resolvePermissions(undefined, input.permissions);
    if (input.monitor) {
      const problems = validateMonitorConfig(input.monitor);
      if (problems.length) throw new FleetError('invalid_request', problems.join('; '));
      if ('inject' in input.monitor && input.monitor.inject !== 'notification')
        throw new FleetError('invalid_request', 'web creation supports monitor.inject=notification only');
    }
    return {
      ...input, permissions:structuredClone(input.permissions), brain: structuredClone(input.brain), role: structuredClone(input.role),
      coordinator: input.coordinator?.trim() || undefined,
      monitor: input.monitor ? structuredClone(input.monitor) : undefined,
    };
  }

  private resolveCwd(path: string): string {
    if (!isAbsolute(path)) throw new FleetError('invalid_request', 'cwd must be absolute');
    let canonicalPath: string;
    try {
      canonicalPath = realpathSync(path);
      if (!statSync(canonicalPath).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      throw new FleetError('invalid_request', `cwd must be an existing directory: ${(error as Error).message}`);
    }
    const roots = this.options.allowedCwdRoots ?? [realpathSync(process.env.OURS_FLEET_HOME ?? process.cwd())];
    if (!roots.some(root => {
      const rel = relative(realpathSync(root), canonicalPath);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    })) throw new FleetError('forbidden', 'cwd is outside configured roots');
    return canonicalPath;
  }

  private spawnOptions(request: CreateRoleSessionRequest, creationActionId?: string): SpawnOpts {
    return {
      name: request.name, temp: request.lifetime === 'temporary',
      identity: request.name, brain: request.brain, role: request.role, cwd: request.cwd,
      coordinator: request.coordinator,
      approval: request.permissions.approval, filesystem: request.permissions.filesystem,
      monitorConfig: request.monitor,
      configPath: this.options.configPath,
      surface: creationActionId ? 'web' : undefined, creationActionId,
    };
  }

  private async checkIdentity(name: string): Promise<IdentityPreflight> {
    try {
      const present = await this.identityProvisioner.exists(name);
      return present === true ? 'verified' : present === false ? 'missing' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private coreStage(
    action: CreationAction, stage: CreationCoreStage,
    evidence?: Record<string, string | boolean>,
  ): void {
    if (stage === 'checking_identity' && evidence?.result) {
      action.identityCheck = evidence.result as IdentityPreflight;
      this.stage(
        action, stage,
        `${evidence.result}; host guarantee ${String(evidence.guarantee ?? 'unverified')}`,
      );
      return;
    }
    this.stage(action, stage);
  }

  private stage(action: CreationAction, stage: CreationStage, detail?: string): void {
    action.state = stage;
    action.updatedAt = new Date().toISOString();
    const previous = action.stages.at(-1);
    if (previous?.stage === stage) {
      previous.at = action.updatedAt;
      previous.detail = detail ?? previous.detail;
    } else {
      action.stages.push({ stage, at: action.updatedAt, detail });
    }
    this.persist(action);
    this.options.onProgress?.(structuredClone(action));
  }

  private persist(action: CreationAction): void {
    replaceFileAtomically(
      `${this.journalDir}/${action.actionId}.json`,
      JSON.stringify(action, null, 2) + '\n', 0o600);
  }

  private restore(): void {
    try {
      for (const file of readdirSync(this.journalDir).filter(name => /^[0-9a-f-]+\.json$/.test(name))) {
        try {
          const action = JSON.parse(readFileSync(`${this.journalDir}/${file}`, 'utf8')) as CreationAction;
          action.identityBindingEvidence ??= 'not-structured';
          if (![
            'session_reachable', 'attention', 'launched_unconfirmed',
            'failed', 'rollback_incomplete',
          ].includes(action.state)) {
            action.state = 'launched_unconfirmed';
            action.updatedAt = new Date().toISOString();
            action.stages.push({
              stage: 'launched_unconfirmed', at: action.updatedAt,
              detail: 'server restarted; artifacts require reconciliation',
            });
          }
          this.actions.set(action.actionId, action);
          if (action.idempotencyHash)
            this.idempotency.set(action.idempotencyHash, {
              requestHash: action.requestHash, actionId: action.actionId,
            });
        } catch { /* isolate corrupt journal entry */ }
      }
    } catch { /* no journal yet */ }
  }
}
