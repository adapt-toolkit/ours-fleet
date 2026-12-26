import { resolveConfigPath } from './paths.js';
export { resolveConfigPath } from './paths.js';
import { bindAssistantSession, needsFreshSession, tracksSession } from './assistant-chat/session-binding.js';
import { readProvenance } from './creation.js';
import { startOwnerDelivery } from './assistant-chat/delivery.js';
import { sessionIdentityCid, startStatusLedger } from './statuses/status-ledger.js';
import { firstManagedSessionMayStart, managedRecoveryPath, readManagedRecovery, writeManagedRecovery, type ManagedRecovery } from './managed-recovery.js';
import { StartupTelemetry } from './startup-telemetry.js';
import { managedStartupPrompt, managedTaskPrompt, worklogRecordsPriorWork } from './startup-prompt.js';
import { createLayoutControl } from './rooms-tasks/layout-control.js';
import { TemporaryChatIdle } from './temp-idle.js';
import { taskSupervisorMayRun, taskMemberRetirementProof } from './task-supervision.js';
import { prepareManagedAgent, releaseManagedAgent, taskToolBinding } from './agent-ours/service.js';
import { startPermissionProjection } from './statuses/permission-projection.js';
import { prepareManagedHarness } from './agent-ours/harness.js';
import { prepareManagedCliLaunch } from './managed-cli.js';
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parse } from 'yaml';
import { agentDir, home, stateRoot } from './paths.js';
import {
  loadConfig, findRole, isolationContextFor, resolveSnapshotMonitor, resolvePermissions,
  type ResolvedRole,
} from './config.js';
import { getAdapter } from './harness/registry.js';
import {
  createMonitor, probeIdentityPresence,
  type MonitorDeps, type MonitorHandle, type MonitorOpts, type FetchLike,
} from './monitor.js';
import {
  DaemonGenerationObserver, RoleRecoveryController, probeDaemonGeneration, acquireSelectedDaemonHealth,
  type SelectedDaemonHealthLease,
  type DaemonGenerationProbe,
} from './daemon-recovery.js';
import { realExec, type Exec } from './exec.js';
import { resolveIsolation } from './isolation/policy.js';
import { pinSubscriptionForLaunch } from './subscriptions/launch.js';
import { selectIsolationBackend } from './isolation/registry.js';
import { resourceArgs, cpuControllerDelegated } from './isolation/resources.js';
import type { WrapContext } from './isolation/types.js';
import { resolveLaunchRuntime } from './isolation/runtime.js';
import { controlRequest, RoleControlServer } from './session/control.js';
import {
  ACP_CANCEL_DEADLINE_EXCEEDED, CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED,
  classifyShellStatus,
} from './session/types.js';
import { sessionBackendCapabilities, type AgentSession, type ExitRecord, type TurnResult } from './session/types.js';
import { loopOwnerKey } from './loops/state.js';
import { bindRoleReminders } from './reminders/runtime.js';
import type { ReminderManager } from './reminders/manager.js';
import type {
  AgentSessionAdapter, AgentSessionStartOptions,
} from './harness/agent-session.js';
import {
  effectiveModelForRole, modelRecoveryHeld, reconcileModelRecovery, recordModelFailure,
  classifyFailureText,
} from './model-recovery.js';
import { rotateWorklog } from './worklog.js';
import { reconcilePermanentRoleIdentities } from './creation.js';
import { OwnerChannel, type OwnerChannelHandle, type OwnerChannelOptions } from './owner-channel/channel.js';
import {
  acquireOwnerBinderLease, OwnerBinderHandoffTimeoutError, type OwnerBinderLease,
} from './owner-channel/binder.js';
import { RoleTurnArbiter } from './session/arbiter.js';
import {
  ScheduledLoopManager, type ScheduledLoopManagerHandle,
} from './loops/manager.js';
import {
  FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV,
  type ManagedFleetSpawnResult,
} from './fleet-proxy.js';
import type { SpawnOpts } from './spawn.js';
import { effectivePermissionMode } from './permissions.js';
import { assertModelPinReachesChild, effectiveRoleModel, repinModelEnv } from './model-env.js';
import {
  archiveTempState, markTempSupervisorActive, requestedTempStopReason, readTempSupervisor,
  markDurableSession, clearRequestedTempStop,
  type TempTerminationReason,
} from './temp-lifecycle.js';
import { FleetCommandAuditStore } from './fleet-command-audit.js';
import { assertFleetAdmission } from './external-worker-fence.js';
import { FLEET_ROLE_SKILLS, installDefaultRoleSkills } from './role-skills.js';
import { packagedPresetRoot } from './preset-bootstrap.js';

export interface RunnerDeps {
  prepareAgentOurs: typeof prepareManagedAgent;
  releaseAgentOurs: typeof releaseManagedAgent;
  exec: Exec;
  cpuDelegated(): boolean;
  isAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  /** HTTP transport for the monitor's daemon long-poll (injectable for tests). */
  fetch: FetchLike;
  identityProbeDeps?: Parameters<typeof probeIdentityPresence>[3];
  probeGeneration(env: NodeJS.ProcessEnv): Promise<DaemonGenerationProbe>;
  /** Construct the supervisor mail monitor (injectable so tests stub it out). */
  createMonitor(opts: MonitorOpts): MonitorHandle;
  /** Construct trusted owner ingress (injectable for lifecycle tests). */
  createOwnerChannel(opts: OwnerChannelOptions): OwnerChannelHandle;
  /** Start the ACP transport (injectable for deterministic runner lifecycle tests). */
  /** Neutral construction seam for deterministic runner lifecycle tests. */
  startAgentSession(
    adapter: AgentSessionAdapter, options: AgentSessionStartOptions,
  ): Promise<AgentSession>;
  /** Construct the authenticated role control route (injectable where sockets are unavailable). */
  createControlServer(
    stateDir: string, session: AgentSession, log: (line: string) => void,
  ): Pick<RoleControlServer,
    'start' | 'close' | 'setFleetSpawner' | 'setFleetAuditor' | 'setOwnerChannel' | 'setConfigReloader' | 'setLoopManager'> & Partial<Pick<RoleControlServer, 'setLayoutControl' | 'setCorrespondence' | 'setFileReferenceReader'>>;
  /** Construct scheduled-loop execution (injectable for fail-closed startup tests). */
  createLoopManager(
    ...args: ConstructorParameters<typeof ScheduledLoopManager>
  ): ScheduledLoopManagerHandle;
  /** Acquire the cross-process owner-channel binder lease before replacing the control socket. */
  acquireOwnerBinder(stateDir: string, role: string, identity: string): Promise<OwnerBinderLease>;
  /** Ask the still-authenticated predecessor to emit the fixed recovery notice. */
  reportOwnerStartupFailure(stateDir: string): Promise<'delivered' | 'duplicate'>;
  /** Lets a test (or a shutdown path) end the supervised restart loop. */
  shouldStop?(): boolean;
  /** Parent shutdown suspends a managed transient member; explicit stop still retires. */
  suspendOnStop?: boolean;
  /** One-shot timer for the sustained-health check; returns its cancel function. */
  setTimer?(fn: () => void, ms: number): () => void;
}

export const SUPERVISOR_RECYCLE_REQUIRED = 'OWNER_CHANNEL_SUPERVISOR_RECYCLE_REQUIRED';

export class SupervisorRecycleRequiredError extends Error {
  readonly code = SUPERVISOR_RECYCLE_REQUIRED;
  constructor() {
    super('owner channel requires a fresh supervisor process after unproven client quiescence');
    this.name = 'SupervisorRecycleRequiredError';
  }
}

const defaultProbeGeneration = (env: NodeJS.ProcessEnv) => probeDaemonGeneration(
  (url, init) => globalThis.fetch(url, init) as unknown as ReturnType<FetchLike>, env);

const defaultDeps = (): RunnerDeps => ({
  prepareAgentOurs: prepareManagedAgent,
  releaseAgentOurs: releaseManagedAgent,
  exec: realExec,
  cpuDelegated: () => cpuControllerDelegated(),
  isAlive: pid => { try { process.kill(pid, 0); return true; } catch { return false; } },
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  now: () => Date.now(),
  log: line => process.stderr.write(line + '\n'),
  fetch: (url, init) => globalThis.fetch(url, init) as unknown as ReturnType<FetchLike>,
  probeGeneration: defaultProbeGeneration,
  createMonitor: opts => createMonitor(opts),
  createOwnerChannel: opts => new OwnerChannel(opts),
  startAgentSession: (adapter, options) => adapter.start(options),
  createControlServer: (stateDir, session, log) => new RoleControlServer(stateDir, session, log),
  createLoopManager: (...args) => new ScheduledLoopManager(...args),
  acquireOwnerBinder: (stateDir, role, identity) => acquireOwnerBinderLease(
    stateDir, role, identity),
  reportOwnerStartupFailure: async stateDir => {
    const response = await controlRequest(stateDir, {
      command: 'owner_channel_manage', ownerChannel: { action: 'startup_failure' },
    }, 2_000);
    if (!response.ok) throw new Error(response.error ?? 'prior owner channel refused startup notice');
    const result = response.result as { action?: string; status?: string } | undefined;
    if (result?.action !== 'startup_failure'
        || (result.status !== 'delivered' && result.status !== 'duplicate'))
      throw new Error('prior owner channel returned an invalid startup notice result');
    return result.status;
  },
});

const MONITOR_OWNER_FILE = '.monitor-owner';
const OBSOLETE_OURS_AUTOSTART_ENV = 'OURS_AUTOSTART';

export function localFleetAuditor(stateDir: string, caller: string, log: (line: string) => void, session:AgentSession) {
  const bindings=new Map<string,NonNullable<ReturnType<NonNullable<AgentSession["taskNoticeBinding"]>>>>();
  const store = new FleetCommandAuditStore(join(stateDir, '.fleet-command-audit.json'));
  return {
    async begin(requestId: string, argv: string[]) {
      let attempt = store.begin(requestId, caller, argv);
      if (attempt.invocation === 'sending') {
        const binding=session.taskNoticeBinding?.();if(binding)bindings.set(attempt.correlationId,binding);
        log(`[${caller}] fleet proxy command ${attempt.correlationId} `
          + `route=${attempt.classification.route} decision=${attempt.classification.decision}`);
        attempt = store.invocation(attempt.correlationId, caller, 'delivered');
      }
      return attempt;
    },
    async finish(input: Parameters<NonNullable<OwnerChannelHandle['finishFleetCommandAudit']>>[0]) {
      let attempt = store.finish(input.correlationId, caller, {
        class: input.class, effect: input.effect,
        ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
        ...(input.resourceIds ? { resourceIds: input.resourceIds } : {}),
        ...(input.presentations ? { presentations: input.presentations } : {}),
      });
      const binding=bindings.get(attempt.correlationId);
      if(binding&&attempt.outcome?.class==='success'&&attempt.outcome.effect==='completed'){
        for(const p of attempt.outcome.presentations??[])if(p.kind==='task'&&p.operation==='create'){
          try { session.recordTaskCreated?.(binding,{operationId:p.eventId,taskId:p.id,title:p.title??p.id,state:p.newState}); }
          catch { log(`[${caller}] task-created conversation notice could not be persisted`); }
        }
        bindings.delete(attempt.correlationId);
      }
      if (attempt.outcome?.delivery === 'sending')
        attempt = store.outcome(attempt.correlationId, caller, 'delivered');
      return attempt;
    },
    async present() {},
  };
}

/** Environment injected only into the managed harness process. */
export function managedFleetProxyEnv(
  role: ResolvedRole, stateDir: string,
): Record<string, string> {
  const roleEnv = { ...(role.env ?? {}) };
  // ours-mcp 1.0 treats presence (even "0") as a fatal legacy lifecycle mode.
  // Managed children are daemon clients; the proxy itself never starts one.
  delete roleEnv[OBSOLETE_OURS_AUTOSTART_ENV];
  return {
    ...roleEnv,
    [FLEET_PROXY_STATE_DIR_ENV]: stateDir,
    [FLEET_PROXY_CALLER_ENV]: role.name,
  };
}

/**
 * The environment a managed harness child actually receives, checked at the one
 * point where it is composed. `role.env` deliberately wins over harness prep,
 * which is exactly how a stale fleet-wide model pin used to outrank the model
 * the role was spawned with — so the model pin is verified here rather than
 * trusted, and a disagreement stops the launch instead of being reported as a
 * success (see src/model-env.ts).
 */
export function harnessChildEnv(
  role: ResolvedRole, launchEnv: Record<string, string> | undefined, stateDir: string,
): Record<string, string> {
  const env = { ...(launchEnv ?? {}), ...managedFleetProxyEnv(role, stateDir) };
  // CODEX_PATH selects the underlying runtime, not a bypass around Fleet's proxy.
  if (role.harness === 'codex' && role.session === 'acp'
      && launchEnv?.OURS_FLEET_CODEX_ACP_MANIFEST && launchEnv.CODEX_PATH) {
    env.CODEX_PATH = launchEnv.CODEX_PATH;
    env.OURS_FLEET_REAL_CODEX_PATH = role.env?.CODEX_PATH
      ?? launchEnv.OURS_FLEET_REAL_CODEX_PATH ?? '';
  }
  assertModelPinReachesChild(role, env);
  return env;
}

/**
 * Execute a typed proxy request in the caller's supervisor. Dynamic imports
 * avoid a runner↔spawn initialization cycle (spawn imports runner constants).
 */
async function executeManagedSpawn(
  caller: ResolvedRole, configPath: string | undefined, requested: SpawnOpts,
  log: (line: string) => void,
): Promise<ManagedFleetSpawnResult> {
  const runtimeBinPath = (() => {
    try { return realpathSync(process.argv[1]); } catch { return process.argv[1]; }
  })();
  const [{ RoleCreationService }, { pickBackend }, { WatchdogServiceManager }] = await Promise.all([
    import('./application/role-creation-service.js'), import('./supervisor/index.js'),
    import('./watchdog/service.js'),
  ]);
  const service = new RoleCreationService({ configPath,
    ops: { backend: pickBackend(), binPath: runtimeBinPath, log,
      watchdogService: new WatchdogServiceManager() },
    binPath: runtimeBinPath, journal: false });
  const result = await service.createManaged(caller, requested);
  log(`[${caller.name}] managed fleet proxy spawned ${result.lifetime} role ${result.role} `
    + `harness=${result.harness} session=${result.session} `
    + `model=${result.model ?? '(harness default)'} `
    + `permission=${result.permissionMode!.fleetMode} `
    + `native=${result.permissionMode!.nativeMode}`);
  return result;
}

/**
 * Record who owns wake delivery for this run. Returning true means a fleet
 * monitor is taking ownership back from a native harness and must start at the
 * current stream tip rather than replay notifications the native owner was
 * responsible for.
 */
export function recordMonitorOwner(dir: string, owner: 'fleet' | 'native'): boolean {
  let previous: string | null = null;
  try {
    const path = join(dir, MONITOR_OWNER_FILE);
    if (existsSync(path)) previous = readFileSync(path, 'utf8').trim();
    writeFileSync(path, `${owner}\n`);
  } catch { /* ownership diagnostics must never take the role down */ }
  return owner === 'fleet' && previous === 'native';
}

/** Adapt runner deps and the role's daemon-profile overrides for the monitor. */
function monitorDeps(deps: RunnerDeps, roleEnv?: Record<string, string>): MonitorDeps {
  return {
    fetch: deps.fetch,
    isAlive: deps.isAlive,
    sleep: deps.sleep,
    now: deps.now,
    log: deps.log,
    // The agent pane receives role.env too. The supervisor monitor must select
    // the same ours daemon profile, with per-role values winning over service env.
    env: { ...process.env, ...(roleEnv ?? {}) },
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: t => clearTimeout(t) },
  };
}

/**
 * Read the pane's `.exit-status`. Three shapes are accepted: the structured
 * record written above, a bare number left by a pre-upgrade pane (so an
 * in-place upgrade does not misread a real exit), and anything else — which is
 * `unknown`, never an invented failure. A missing file returns null so the
 * caller can distinguish "no record" from "a record saying unknown".
 */
export function readExitRecord(path: string): ExitRecord | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) return { version: 1, class: 'unknown', detail: 'the pane left an empty exit record' };
  if (/^-?\d+$/.test(raw)) return classifyShellStatus(Number(raw));   // legacy `echo $?`
  try {
    const parsed = JSON.parse(raw) as { status?: unknown };
    if (typeof parsed.status === 'number') return classifyShellStatus(parsed.status);
  } catch { /* fall through to unknown */ }
  return { version: 1, class: 'unknown', detail: `unreadable exit record: ${raw.slice(0, 120)}` };
}

// ─── Restart-loop containment ──────────────────────────────────────────
//
// The child-session restart loop used to BE the service manager: systemd's
// `Restart=always RestartSec=2` and launchd's `KeepAlive`. Neither can count,
// so a program that dies instantly was relaunched every two seconds forever,
// and each relaunch was a fresh process with no memory of the previous one.
// The count now lives with the role, in its state directory, so it survives the
// runner being restarted and is consistent across both service managers.

export const RESTART_LEDGER_FILE = '.restart-ledger.json';

/** Consecutive immediate failures tolerated before the agent is held down. */
export const RESTART_FAIL_THRESHOLD = 5;
const RESTART_BACKOFF_BASE_MS = 2_000;
const RESTART_BACKOFF_MAX_MS = 60_000;
/** How often a held-down runner re-reads its ledger, so `up` can release it. */
const HELD_DOWN_POLL_MS = 5_000;

/**
 * How the previous supervisor process ended.
 *
 * `abrupt` is the case the ledger used to miss entirely: an OOM-kill or any
 * other external signal takes the supervisor down before it can write anything,
 * the service manager restarts the unit, and every durable indicator still
 * describes the run that died. A health check reading them reported "no
 * restarts" for a role that had died and come back.
 */
export interface TerminationRecord {
  class: 'clean' | 'abrupt' | 'unknown';
  detail: string;
  /** When the SURVIVING process observed it, not when it happened. */
  observedAt: string;
  /** Start time of the run that ended, when it was recorded. */
  runStartedAt?: string;
}

export interface RestartLedger {
  version: 1;
  consecutiveImmediateFailures: number;
  lastReason: string;
  nextDelayMs: number;
  /** Whether this failure sequence has already thrown away resume state. */
  resumeDiscarded: boolean;
  circuit: 'closed' | 'open';
  updatedAt: string;
  /** When the circuit opened, for the held-down status line. */
  openedAt?: string;
  /** How the previous supervisor process ended, including abnormal exits. */
  lastTermination?: TerminationRecord;
  /** Supervisor processes that died without closing their run marker. */
  abruptTerminations?: number;
  /** Start of the supervisor run that owns this state directory now. */
  supervisorStartedAt?: string;
}

const emptyLedger = (): RestartLedger => ({
  version: 1,
  consecutiveImmediateFailures: 0,
  lastReason: '',
  nextDelayMs: 0,
  resumeDiscarded: false,
  circuit: 'closed',
  updatedAt: new Date(0).toISOString(),
});

/**
 * Carried across a supervisor process's life so its successor can tell an
 * orderly exit from a kill. Present on disk == "a supervisor believed it was
 * running"; the next start finding one that is not its own is proof the
 * previous process died without getting to write anything.
 */
export const RUN_MARKER_FILE = '.supervisor-run.json';

interface RunMarker { version: 1; pid: number; startedAt: string; unit?: string }

function readRunMarker(dir: string): RunMarker | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, RUN_MARKER_FILE), 'utf8')) as Partial<RunMarker>;
    return raw.version === 1 && typeof raw.pid === 'number' && typeof raw.startedAt === 'string'
      ? raw as RunMarker : undefined;
  } catch { return undefined; }
}

/**
 * Claim this state directory for the current supervisor process and report how
 * the previous one ended. Runs BEFORE the first attempt, which is the whole
 * point: after an abrupt kill nothing else writes until an attempt finishes,
 * and an attempt can take minutes.
 */
export function claimSupervisorRun(
  dir: string, startedAt: string, pid = process.pid,
): TerminationRecord {
  const previous = readRunMarker(dir);
  const termination: TerminationRecord = previous && previous.pid !== pid
    ? {
      class: 'abrupt',
      detail: `supervisor pid ${previous.pid} left an open run marker; `
        + 'it was terminated without an orderly exit (signal, OOM-kill, or host reset)',
      observedAt: startedAt,
      runStartedAt: previous.startedAt,
    }
    : previous
      ? { class: 'unknown', detail: 'run marker belongs to this process', observedAt: startedAt }
      : { class: 'clean', detail: 'no previous run marker', observedAt: startedAt };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, RUN_MARKER_FILE),
      JSON.stringify({ version: 1, pid, startedAt } satisfies RunMarker, null, 2) + '\n');
  } catch { /* diagnostics must never take the role down */ }
  return termination;
}

/** Orderly exit: the successor must not read this run as a kill. */
export function releaseSupervisorRun(dir: string): void {
  try { rmSync(join(dir, RUN_MARKER_FILE), { force: true }); } catch { /* best effort */ }
}

/**
 * Fields that describe THIS process's history rather than the current failure
 * streak. Clearing the streak (recovery, an operator `up`, an approved model
 * transition) must not erase the record that the role died and came back.
 */
const carriedForward = (previous: RestartLedger): Partial<RestartLedger> => ({
  ...(previous.lastTermination ? { lastTermination: previous.lastTermination } : {}),
  ...(previous.abruptTerminations ? { abruptTerminations: previous.abruptTerminations } : {}),
  ...(previous.supervisorStartedAt ? { supervisorStartedAt: previous.supervisorStartedAt } : {}),
});

function unrefTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Bounded exponential backoff for the nth consecutive immediate failure. */
export function backoffFor(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  return Math.min(
    RESTART_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1), RESTART_BACKOFF_MAX_MS);
}

/** Read a role's restart ledger; a missing or corrupt one starts clean. */
export function readRestartLedger(dir: string): RestartLedger {
  try {
    const raw = JSON.parse(readFileSync(join(dir, RESTART_LEDGER_FILE), 'utf8')) as Partial<RestartLedger>;
    if (raw.version !== 1) return emptyLedger();
    return { ...emptyLedger(), ...raw, version: 1 };
  } catch { return emptyLedger(); }
}

export function writeRestartLedger(dir: string, ledger: RestartLedger): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, RESTART_LEDGER_FILE), JSON.stringify(ledger, null, 2) + '\n');
  } catch { /* diagnostics must never take the role down */ }
}

/**
 * Close the circuit and forget the failure streak. Called by an explicit
 * operator `up`/`restart`, which is the only thing that may release a held-down
 * role — a held-down runner polls this file, so a role can be released without
 * bouncing its unit.
 */
export function resetRestartLedger(dir: string): void {
  if (!existsSync(dir)) return;
  const previous = readRestartLedger(dir);
  writeRestartLedger(dir, {
    ...emptyLedger(), ...carriedForward(previous), updatedAt: new Date().toISOString(),
  });
}

/** Filename spawnTemp writes into a temp agent dir to carry the fleet start-stagger. */
export const START_STAGGER_FILE = '.start-stagger-ms';

/** Read the start-stagger a temp agent was spawned with (0 if none / unreadable). */
function readStartStagger(dir: string): number {
  try {
    const n = parseInt(readFileSync(join(dir, START_STAGGER_FILE), 'utf8').trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

/**
 * Reserve this process's launch slot on the host-wide start gate and return the
 * wall-clock time it may launch at. A tiny atomic mutex (mkdir is atomic across
 * processes) guards a single `.last-launch` timestamp: each launcher takes the
 * next slot = max(now, last + staggerMs), so concurrent boots serialize and spread
 * out by staggerMs while a lone/idle start returns `now` (zero wait). A crashed
 * launcher's stale lock is broken so the gate can never deadlock the fleet.
 */
export async function reserveLaunchSlot(
  root: string, staggerMs: number, deps: Pick<RunnerDeps, 'now' | 'sleep' | 'log'>,
): Promise<number> {
  mkdirSync(root, { recursive: true });
  const lockDir = join(root, '.launch-gate.lock');
  const lockTsFile = join(lockDir, 'ts');
  const tsFile = join(root, '.last-launch');
  const staleMs = Math.max(staggerMs * 4, 10_000);
  const POLL_MS = 50;

  const readTs = (p: string): number | null => {
    try { const n = parseInt(readFileSync(p, 'utf8').trim(), 10); return Number.isFinite(n) ? n : null; }
    catch { return null; }
  };

  for (let waited = 0; ;) {
    try { mkdirSync(lockDir); writeFileSync(lockTsFile, String(deps.now())); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const lockTs = readTs(lockTsFile);
      const stale = lockTs !== null && deps.now() - lockTs > staleMs;
      if (stale || waited > staleMs * 2) {   // break a crashed launcher's lock; never deadlock
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      await deps.sleep(POLL_MS);
      waited += POLL_MS;
    }
  }

  try {
    const now = deps.now();
    const last = readTs(tsFile);
    const target = last === null ? now : Math.max(now, last + staggerMs);
    writeFileSync(tsFile, String(target));
    return target;
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/** Read a temp role's config snapshot written by spawnTemp. */
export function loadTempRole(name: string): ResolvedRole {
  const p = join(agentDir(name, true), 'role.yaml');
  if (!existsSync(p)) throw new Error(`temp role '${name}' has no snapshot at ${p}`);
  const role = parse(readFileSync(p, 'utf8')) as ResolvedRole;
  // Upgrade snapshots written before monitor.mode/interrupt existed. A snapshot
  // with no monitor block keeps the historical native/no-supervisor behavior.
  if (role.monitor) role.monitor = resolveSnapshotMonitor(role.monitor);
  (role as ResolvedRole & { __temp?: boolean }).__temp = true;
  return role;
}

/** What one child session did, so the supervising loop can decide what follows. */
export interface AttemptResult {
  elapsedSecs: number;
  exit: ExitRecord;
  /** Whether this attempt threw away resume state to start fresh. */
  rotated: boolean;
  mode: 'fresh' | 'resume';
  modelRecovery?: 'advance' | 'hold';
  /** Present only when a temporary-role lifecycle signal ended the session. */
  retirementReason?: 'identity-closed' | 'operator-stop' | 'supervisor-signal' | 'idle-timeout';
  /** Seconds the session spent up after startup completed; absent if it never came up. */
  healthySecs?: number;
}

/** Continuous authoritative absence required after an identity was observed. */
export const TEMP_IDENTITY_CLOSE_DEBOUNCE_MS = 5_000;
/** Lifecycle polling is deliberately slower than the 500ms stop-signal loop. */
export const TEMP_IDENTITY_POLL_MS = 2_000;

/** Only authenticated wake interrupts may turn a temp startup cancellation into readiness. */
export function isRecoverableTempStartupCancellation(
  temp: boolean, result: TurnResult,
): boolean {
  return temp && result.accepted && result.outcome === 'cancelled'
    && (result.cancellationSource === 'local-console'
      || result.cancellationSource === 'fleet-monitor');
}

/** One session lifecycle. `runSupervised` (or a one-shot caller) drives it. */
export async function runOnce(
  name: string,
  opts: {
    temp?: boolean; configPath?: string; allowResumeRotation?: boolean;
    identityLifetime?: 'permanent' | 'temporary';
    /** Called once when the session is up, so the supervisor can time sustained health. */
    onHealthy?: () => void;
  } = {},
  partialDeps: Partial<RunnerDeps> = {},
): Promise<AttemptResult> {
  const deps = { ...defaultDeps(), ...partialDeps };
  const startupTelemetry = new StartupTelemetry(deps.now, line => deps.log(`[${name}] ${line}`));
  startupTelemetry.mark('supervisor_started');
  const temp = opts.temp === true;
  const dir = agentDir(name, temp);
  const configPath = temp ? opts.configPath : resolveConfigPath(dir, opts.configPath);
  // Resolve the role and the fleet-wide start-stagger. Permanent roles read the
  // live config; temp/detached agents read the value spawnTemp snapshotted into
  // their dir (they have no config path threaded through the detached supervisor).
  let role: ResolvedRole;
  let staggerMs: number;
  if (temp) {
    role = loadTempRole(name);
    staggerMs = readStartStagger(dir);
  } else {
    const cfg = loadConfig(configPath);
    role = findRole(cfg, name);
    staggerMs = cfg.startStaggerMs;
  }
  const effectiveModel = effectiveModelForRole(dir, role);
  if (effectiveModel !== role.model) {
    deps.log(`[${name}] model recovery drift: declared=${role.model ?? '(none)'} effective=${effectiveModel}`);
    // The env pin has to move with it. A down-shift that changed only
    // `role.model` was reported as a model change while the child kept running
    // the model that had just failed, because the pin is what the harness reads.
    role = { ...role, model: effectiveModel, env: repinModelEnv(role, effectiveModel) };
  }
  if (modelRecoveryHeld(dir))
    throw new Error(`[${name}] model chain exhausted — held down until config changes or recovery reset`);
  const adapter = getAdapter(role.harness);
  // Say the running model out loud, once, from the resolved environment. The
  // spawn banner is a claim made before the process exists; this is the log line
  // that can be checked against the session afterwards.
  deps.log(`[${name}] model: ${effectiveRoleModel(role) ?? '(harness default)'}`);
  mkdirSync(dir, { recursive: true });
  const rotation = rotateWorklog(join(dir, 'WORKLOG.md'), role.worklog);
  if (rotation.deferred)
    deps.log(`[${name}] worklog rotation deferred: concurrent modification detected`);
  else if (rotation.rotated)
    deps.log(`[${name}] worklog rotated: ${rotation.beforeBytes} -> ${rotation.afterBytes} bytes`);

  const durableTask = Boolean(readTempSupervisor(dir)?.taskOwner);
  const retainedManaged = durableTask || Boolean(deps.suspendOnStop && adapter.supportsResume);
  const sidFile = join(dir, '.session-id');
  const backendSidFile = join(dir, role.session === 'codex-app-server' ? '.session-id' : '.acp-session-id');
  let recovery = retainedManaged ? readManagedRecovery(dir) : undefined;
  // Native Codex shares .session-id with the runner's pre-launch UUID, so file
  // existence alone is not evidence that its first backend thread was created.
  const firstSessionRetry = retainedManaged && existsSync(join(dir, '.booted'))
    && (!existsSync(backendSidFile) || (role.session === 'codex-app-server' && recovery?.session === 'pending'))
    && firstManagedSessionMayStart(dir);
  if (retainedManaged && existsSync(join(dir, '.booted'))
      && (!existsSync(sidFile) || !existsSync(backendSidFile)) && !firstSessionRetry)
    throw Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
  const tracked = !temp && (name === 'Assistant' || tracksSession(dir));
  const changedBackend = tracked && needsFreshSession(dir, role);
  if (changedBackend) bindAssistantSession(dir, role, 'starting');
  if (changedBackend || !existsSync(sidFile)) writeFileSync(sidFile, randomUUID() + '\n');
  const sessionId = readFileSync(sidFile, 'utf8').trim();
  const bootedFile = join(dir, '.booted');
  const exitFile = join(dir, '.exit-status');
  const booted = existsSync(bootedFile);
  if (durableTask && !adapter.supportsResume) throw Error('TASK_HARNESS_RESUME_UNSUPPORTED');
  const mode: 'fresh' | 'resume' = booted && !changedBackend && adapter.supportsResume && !firstSessionRetry ? 'resume' : 'fresh';
  const requireResume = retainedManaged && mode === 'resume';
  if (retainedManaged && !recovery) {
    // Older admitted sessions have no cursor. Continue once, without replaying
    // their assignment; fresh sessions record intent before the first attempt.
    recovery = { version: 1, session: booted ? 'established' : 'pending', readiness: booted,
      initial: booted ? 'dispatching' : 'pending', active: booted };
    writeManagedRecovery(dir, recovery);
  }
  const recoveryBefore = recovery ? { ...recovery } : undefined;
  const saveRecovery = (update: Partial<ManagedRecovery>) => {
    if (!recovery) return;
    recovery = { ...recovery, ...update }; writeManagedRecovery(dir, recovery);
  };
  // Stamp EVERY attempt, not just the first. `.booted` used to be written only
  // on the fresh path, so after a restart — including one the supervisor never
  // saw, like an OOM-kill — its mtime still read the original boot and any
  // health check reading it reported "no restarts". The existence test above
  // already ran, so rewriting cannot change the fresh/resume decision.
  writeFileSync(bootedFile, `${new Date(deps.now()).toISOString()} ${mode}\n`);

  const runCwd = role.cwd && existsSync(role.cwd) ? role.cwd : dir;
  // A configured Agent's default skills (the Assistant's personal-assistant and self-reminders, and Fleet's own
  // ours-onboarding-tour guide), in its own directory where its harness discovers them; a failure is reported and does
  // not keep the Agent from starting.
  if (!temp) {
    const log = (line: string) => deps.log(`[${name}] ${line}`);
    try { installDefaultRoleSkills(role, runCwd, dir, log); }
    catch (error) { deps.log(`[${name}] default skills could not be installed: ${(error as Error)?.message ?? error}`); }
    try { installDefaultRoleSkills(role, runCwd, dir, log, join(packagedPresetRoot(), 'fleet-skills'), FLEET_ROLE_SKILLS); }
    catch (error) { deps.log(`[${name}] Fleet skills could not be installed: ${(error as Error)?.message ?? error}`); }
  }
  role = { ...role, monitor: { ...role.monitor, mode: 'fleet' } };
  // Native policy for Fleet commands run from the harness command sandbox. This
  // is the same step for configured, spawned and task-room agents alike.
  const prep = prepareManagedCliLaunch(role, {
    // A temporary agent has no config path threaded through its detached
    // supervisor; spawn records the one it was created from beside its snapshot.
    stateDir: dir, runCwd, configPath: configPath ?? resolveConfigPath(dir), temp,
    prep: await adapter.prepareSession(role, { stateDir: dir, runCwd }), log: deps.log,
  });
  const sessionBackend = role.session ?? 'acp';
  const sessionLabel = sessionBackend === 'acp' ? 'ACP' : 'Codex app-server';
  let launch = adapter.agentSession.prepareLaunch(role, prep);
  // Resolve the fleet-wide active subscription profile once, now: a later switch
  // never changes this session (the operator restarts agents to move them).
  const subscription = pinSubscriptionForLaunch(role, dir);
  if (subscription?.pin.home) deps.log(`[${name}] subscription: ${subscription.pin.provider} profile ${subscription.pin.profileId}`);

  // Preserve the role's existing isolation policy.
  let wrappedArgv = launch.argv;
  if (role.isolation) {
    // Start with the same durable context that config validation and doctor judged,
    // then add the selected launch's exact runtime closure. Those paths
    // still pass through resolveIsolation's canonical blocklist enforcement.
    const runtime = resolveLaunchRuntime(launch.argv);
    launch = { ...launch, argv: runtime.argv };
    const ctx: WrapContext = {
      ...isolationContextFor(role), stateDir: dir, runCwd,
      subscriptionHome: subscription?.writablePath,
      runtimeReadPaths: [...runtime.readPaths, ...resolveLaunchRuntime([process.execPath, fileURLToPath(new URL('./agent-ours/bridge.js', import.meta.url))]).readPaths],
    };
    const policy = resolveIsolation(role.isolation, ctx);
    const sel = await selectIsolationBackend(policy, deps.exec);  // throws on strict + unavailable
    const degradedMarker = join(dir, '.isolation-degraded');
    if (sel.degraded) {
      deps.log(`[${name}] WARNING isolation requested but unavailable -> running UN-ISOLATED: ${sel.detail}`);
      writeFileSync(degradedMarker, `${new Date().toISOString()} ${sel.detail}\n`);
    } else {
      deps.log(`[${name}] isolation: ${sel.backend.id} (net=${policy.network}) ${sel.detail}`);
      rmSync(degradedMarker, { force: true });
    }
    wrappedArgv = sel.backend.wrap(launch.argv, policy, ctx);

    // Resource caps wrap the sandbox from outside, at the pane's own cgroup scope.
    // This applies even when the sandbox degraded to none.
    const { argv: rprefix, warnings } = resourceArgs(policy.resources, deps.cpuDelegated());
    for (const w of warnings) deps.log(`[${name}] WARNING ${w}`);
    if (rprefix.length) wrappedArgv = [...rprefix, ...wrappedArgv];
  }

  startupTelemetry.mark('identity_prepare_started');
  const managedService = await deps.prepareAgentOurs(role, dir, opts.identityLifetime ? opts.identityLifetime === 'temporary' : temp, configPath);
  startupTelemetry.mark('identity_ready');
  let layoutRetiring = false;
  // Self-reminders live and die with this attempt's runtime binding: every exit
  // path below stops the dispatcher before that binding is released.
  let reminderManager: ReminderManager | undefined;
  let selectedHealth: SelectedDaemonHealthLease | undefined;
  try {
  const managedHarness = prepareManagedHarness(role, dir, runCwd, managedService.descriptor,
    { ...harnessChildEnv(role, launch.env, dir), ...subscription?.env }, !temp && managedService.personalText === true);
  // Start-stagger: space this launch at least start_stagger_ms after the previous
  // agent launch across the whole host, so a burst of boots (systemd starts every
  // user unit concurrently on boot; `ours-fleet up`/restart-all bulk-start) does not
  // hit the harness/API rate limit at once. Time-based via a shared launch gate, so
  // a lone start or a solo crash-restart waits zero. Applied right before the harness
  // agent-session start; the cheap monitor prime still runs immediately after.
  if (staggerMs > 0) {
    const slot = await reserveLaunchSlot(stateRoot(), staggerMs, deps);
    const wait = slot - deps.now();
    if (wait > 0) {
      deps.log(`[${name}] start-stagger: holding ${wait}ms before launch`);
      await deps.sleep(wait);
    }
  }

  // Prime the supervisor mail monitor's notification cursor at the
  // stream tip BEFORE the session launches so no arrival is missed during boot.
  // Monitor.run checks the body-free initial unread summary after readiness;
  // managed native hooks do not own backlog delivery.
  let sessionHandle: AgentSession | undefined;
  let modelRecovery: 'advance' | 'hold' | undefined;
  const resolvedMonitorDeps = monitorDeps(deps, role.env);
  resolvedMonitorDeps.onFailureEvidence = evidence => {
    if (!role.model_chain) return false;
    const action = recordModelFailure(
      dir,
      role,
      { ...evidence, model: evidence.model ?? role.model },
      role.monitor.turn_fail_threshold ?? 3,
    );
    if (action.kind === 'advance') {
      modelRecovery = 'advance';
      deps.log(`[${name}] MODEL DOWN-SHIFT ${action.from} -> ${action.to}; restarting with resume`);
      void sessionHandle?.close();
      return true;
    } else if (action.kind === 'hold') {
      modelRecovery = 'hold';
      deps.log(`[${name}] MODEL CHAIN EXHAUSTED at ${action.model}; held down`);
      void sessionHandle?.close();
      return true;
    }
    return false;
  };
  const monitorOwner = role.monitor?.mode === 'fleet' ? 'fleet' : 'native';
  const resetMonitorCursor = recordMonitorOwner(dir, monitorOwner);
  const monitor = monitorOwner === 'fleet' ? deps.createMonitor({
    name, identity: role.identity, agentDir: dir, cfg: role.monitor,
    deps: resolvedMonitorDeps,
  }) : null;
  // Injected legacy probes keep their test/embedding contract. Production uses
  // one retained owner for generation and identity health in this process.
  const retainHealth = deps.probeGeneration === defaultProbeGeneration
    && !deps.identityProbeDeps ? acquireSelectedDaemonHealth : undefined;
  selectedHealth = retainHealth?.(resolvedMonitorDeps.env);
  const daemonObserver = new DaemonGenerationObserver();
  const initialDaemon = daemonObserver.observe(selectedHealth
    ? (await selectedHealth.sample()).generation
    : await deps.probeGeneration(resolvedMonitorDeps.env));
  let sessionStartedWithoutDaemonBaseline = initialDaemon.kind !== 'baseline';
  if (monitor) await monitor.prime({ resetCursor: resetMonitorCursor });

  rmSync(exitFile, { force: true });
  let pid: number;
  let agentSession: AgentSession | undefined;
  let control: ReturnType<RunnerDeps['createControlServer']> | undefined;
  let unsubscribeRecovery: (() => void) | undefined;
  let monitorLoop: Promise<void> | undefined;
  let sessionStartupComplete = false;
  let startupRecoveryAllowed = false;
  let successfulTurnObserved = false;
  let monitorMayStart = false;
  let monitorStarted = false;
  const startMonitorAfterStartup = () => {
    if (!monitorStarted && monitorMayStart && sessionStartupComplete && !deps.shouldStop?.()) {
      monitorStarted = true;
      monitorLoop = monitor?.run(pid);
    }
    // Reminder wakes follow the same gate as mail wakes: never into a role
    // whose protected startup turn has not succeeded.
    if (monitorMayStart && sessionStartupComplete && !deps.shouldStop?.()) reminderManager?.start();
  };
  let sessionClosed = false;
  let ownerChannel: OwnerChannelHandle | undefined;
  let ownerBinder: OwnerBinderLease | undefined;
  let loopManager: ScheduledLoopManagerHandle | undefined;
  let arbiter: RoleTurnArbiter | undefined;
  let recoveryController: RoleRecoveryController | undefined;
  let reloadLoopConfig: (() => Promise<{ changed: boolean; loops: number }>) | undefined;
  let loopGeneration = JSON.stringify((role.loops ?? []).map(loop => [
    loop.name, loop.definitionHash, loop.promptHash,
  ]));
  {
    const perms = role.permissions ?? resolvePermissions(undefined, undefined);
    void perms;
    // A configuration may still carry the retired `unattended` key: it is ignored, said once at startup.
    for (const key of role.retiredPermissions ?? [])
      deps.log(`[${name}] warning: permissions.${key} is retired and ignored — every permission request `
        + `waits for the Owner's answer in the session or the feed`);
    const owner = temp ? readTempSupervisor(dir)?.taskOwner : undefined;
    if (owner?.layout) {
      await (await import('./application/team-launch.js')).checkTeamSession(
        owner, role, subscription?.pin, resolveConfigPath(dir, configPath));
      if (!taskSupervisorMayRun(name)) throw Error('TASK_SUPERVISOR_RETIRED');
    }
    startupTelemetry.mark('harness_starting');
    agentSession = await managedService.runtime.startHarness(() => deps.startAgentSession(adapter.agentSession, {
      managedOurs: managedHarness.ours,
      role, prep,
      launch: { ...launch, argv: wrappedArgv, env: managedHarness.env },
      cwd: runCwd, stateDir: dir, mode, requireResume, deferRecoveredPrompts: true, permissions: perms,
      permissionMode: effectivePermissionMode(role), log: deps.log,
    }));
    if (tracked) bindAssistantSession(dir, role, 'ready');
    managedService.setPersonalPrompt?.(agentSession.personalPromptIds?.bind(agentSession)??(()=>[]), agentSession.observeMessages?.bind(agentSession));
    managedService.setFileDelivery?.(agentSession.sendFileToChat?.bind(agentSession));
    startupTelemetry.mark('harness_ready');
    saveRecovery({ session: 'established' });
    pid = agentSession.pid;
    arbiter = new RoleTurnArbiter(agentSession);
    sessionHandle = arbiter;
    reminderManager = bindRoleReminders({
      role: name, stateDir: dir, runtime: managedService.setReminders ? managedService.runtime.snapshot : {},
      promptInput: sessionBackendCapabilities(sessionBackend, role.harness).promptInput,
      admitter: arbiter, service: managedService,
      deps: {
        now: deps.now, log: deps.log,
        setTimer: (callback, ms) => setTimeout(callback, ms),
        clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      },
    });
    const unsubscribeFailure = agentSession.subscribe(event => {
      if (event.kind !== 'error' || !event.text || event.origin?.kind === 'stall-watchdog') return;
      const evidence = classifyFailureText(
        event.text, sessionBackend, new Date(deps.now()).toISOString());
      if (evidence) resolvedMonitorDeps.onFailureEvidence?.(evidence);
    });
    const unsubscribeTelemetry = agentSession.subscribeConversation?.(event => startupTelemetry.observe(event));
    const unsubscribeStartup = agentSession.subscribeConversation?.(event => {
      if (event.kind !== 'turn.completed' || !('outcome' in event.payload) || event.payload.outcome !== 'completed') return;
      successfulTurnObserved = true;
      if (startupRecoveryAllowed) {
        sessionStartupComplete = true;
        startMonitorAfterStartup();
      }
    });
    const activePrompts = new Set<string>();
    const unsubscribeContinuity = agentSession.subscribeConversation?.(event => {
      if (!recovery?.readiness) return;
      if (event.kind === 'prompt.started') {
        if (event.promptId) activePrompts.add(event.promptId);
        saveRecovery({ active: true });
      } else if (event.kind === 'turn.completed' && 'outcome' in event.payload) {
        if (event.promptId) activePrompts.delete(event.promptId);
        // A shutdown/failed turn needs continuation; a successful terminal turn
        // proves it may stay idle. Never store prompt bodies in this cursor.
        if (event.payload.outcome === 'completed') saveRecovery({ active: activePrompts.size > 0 });
      }
    });
    // Pending harness permission requests appear in the feed and push until the harness resolves them.
    const permissions = startPermissionProjection(agentSession, { stateDir: dir, binding: () => {
      const cid = sessionIdentityCid(dir);
      if (!cid) return undefined;
      const task = taskToolBinding(role, dir, cid);
      return { identityCid: cid, role: role.name, ...(role.identity ? { displayName: role.identity } : {}), ...(task ? { taskId: task.taskId } : {}) };
    } }, line => deps.log(`[${name}] ${line}`));
    unsubscribeRecovery = () => { unsubscribeFailure(); unsubscribeStartup?.(); unsubscribeTelemetry?.(); unsubscribeContinuity?.(); permissions.stop(); };
    if (role.owner_channel) {
      try {
        ownerBinder = await deps.acquireOwnerBinder(
          dir, name, role.owner_channel.identity);
      } catch (error) {
        if (error instanceof OwnerBinderHandoffTimeoutError) {
          try {
            const status = await deps.reportOwnerStartupFailure(dir);
            deps.log(`[${name}] owner channel startup recovery notice ${status} by authenticated predecessor`);
          } catch (notifyError) {
            deps.log(`[${name}] owner channel startup recovery notice unavailable: `
              + `${(notifyError as Error)?.message ?? String(notifyError)}`);
          }
        }
        await agentSession.close();
        unsubscribeRecovery?.();
        throw new Error(`[${name}] owner channel failed to start: `
          + `${(error as Error)?.message ?? String(error)}`);
      }
    }
    try {
      if (role.owner_channel) ownerChannel = deps.createOwnerChannel({
        role: name,
        harness: role.harness,
        config: role.owner_channel,
        session: arbiter,
        startupPending: () => !sessionStartupComplete,
        stateDir: dir,
        env: role.env,
        log: deps.log,
        ...(ownerBinder ? { binderLease: ownerBinder } : {}),
        ...(configPath ? { configPath } : {}),
      });
      control = deps.createControlServer(dir, arbiter, deps.log);
      if (managedService.readFileReference) control.setFileReferenceReader?.(managedService.readFileReference);
      control.setCorrespondence?.({channelContacts:()=>managedService.runtime.readChannelContacts(),contacts:()=>managedService.runtime.readContacts(),history:query=>managedService.runtime.readHistory(query)});
      control.setFleetAuditor(ownerChannel ? {
        begin: (requestId, argv) => ownerChannel!.beginFleetCommandAudit!(requestId, argv),
        finish: input => ownerChannel!.finishFleetCommandAudit!(input),
        present: presentations => ownerChannel!.notifyFleetLifecycle!(presentations),
      } : localFleetAuditor(dir, name, deps.log, agentSession));
      control.setLayoutControl?.(createLayoutControl({
        agent: name, temporary: temp, standalone: !role.roomMemberStartup,
        runtime: managedService.runtime, session: arbiter,
        stopping: () => Boolean(deps.shouldStop?.()),
        retire: async () => { layoutRetiring = true; await arbiter!.close(); },
      }));
      await control.start();
      // The conversation follows the statuses this role's identity authored (published, answered, closed...).
      if (agentSession.recordStatusNotices) {
        const session = agentSession;
        const ledger = startStatusLedger(dir, entries => session.recordStatusNotices!(entries), line => deps.log(`[${name}] ${line}`));
        const previous = unsubscribeRecovery;
        unsubscribeRecovery = () => { ledger.stop(); previous?.(); };
      }
    }
    catch (error) {
      await ownerChannel?.close().catch(() => undefined);
      ownerBinder?.release();
      await agentSession.close();
      unsubscribeRecovery?.();
      throw error;
    }
    if (!role.roomMemberStartup) control.setFleetSpawner(async requested => {
      const event = await executeManagedSpawn(role, configPath, requested, deps.log);
      // Room-member launches are collected with their Task/Room transaction so
      // causal delivery is Task → Room → Agents → Room active → Task active.
      if (!requested.roomMemberStartup && role.owner_channel && ownerChannel?.notifyFleetSpawn) {
        try { await ownerChannel.notifyFleetSpawn(event); }
        catch (error) {
          deps.log(`[${name}] Agent lifecycle notice delivery failed: `
            + `${(error as Error)?.message ?? String(error)}`);
        }
      }
      return event;
    });
    // Recovered prompts may run the managed Fleet CLI immediately. Start them
    // only now that the control socket, audit and spawn handlers are live, and
    // never for a role being stopped: they stay durable for its next start.
    if (!deps.shouldStop?.()) agentSession.activateRecoveredPrompts?.();
    resolvedMonitorDeps.delivery = {
      // A wake is only delivered when its turn TERMINATES successfully. A
      // refusal or a cancellation reached the agent and was not acted on, so
      // the monitor must keep its cursor and try again.
      submit: async (text, options) => {
        // Delivery starts after the protected startup turn succeeds. Honor the
        // configured interrupt policy for subsequent turns.
        const policy = options?.interrupt;
        const interrupt = policy === true && sessionStartupComplete;
        const promptOptions = {
          interrupt, steer: true,
          ...(interrupt ? { interruptSource: 'fleet-monitor' as const } : {}),
          origin: { kind: 'fleet-monitor' as const },
        };
        // after_tool waits for a safe boundary in subsequent active turns.
        const result = policy === 'after_tool' && sessionStartupComplete
          ? await arbiter!.submitPromptAfterTool(text, promptOptions)
          : await arbiter!.submitPrompt(text, promptOptions);
        const steered = result.accepted
          && (result.detail === 'injected' || result.detail === 'startedNewTurn');
        const boundary = result.safeBoundary;
        const queuedAfterSteeringFailure = result.detail?.startsWith('steering rejected;') === true;
        const boundaryDetail = boundary && queuedAfterSteeringFailure
          ? boundary.state === 'timeout'
            ? `after_tool timed out after ${boundary.waitedMs}ms; steering rejected, queued without cancellation`
            : `after_tool ${boundary.state} boundary after ${boundary.waitedMs}ms; steering rejected, queued without cancellation`
          : boundary
          ? boundary.state === 'timeout'
            ? `after_tool timed out after ${boundary.waitedMs}ms; steered without cancellation`
            : boundary.state === 'unsupported'
              ? 'after_tool unsupported; used non-cancelling queued delivery'
              : `after_tool ${boundary.state} delivery after ${boundary.waitedMs}ms`
          : result.detail;
        return {
          succeeded: result.succeeded || steered,
          outcome: steered ? result.detail! : result.outcome,
          detail: result.succeeded || steered || !boundary
            ? boundaryDetail
            : [result.detail, boundaryDetail].filter(Boolean).join('; '),
          ...(boundary ? { safeBoundary: boundary.state } : {}),
        };
      },
    };
    // The worklog is continuity input only when it records work. It outlives `.booted`,
    // which a rotation to a fresh conversation clears, so the log itself is the evidence.
    const priorWork = worklogRecordsPriorWork(dir);

    // Wait for the first turn's TERMINAL result. An agent that accepts the
    // startup prompt and then refuses it has not started; logging the role as
    // up would hide a role that never completed its readiness turn.
    const retainedResume = retainedManaged && mode === 'resume' && recoveryBefore?.readiness === true;
    const greeting=retainedResume||temp?undefined:managedService.beginGreeting?.(readProvenance(dir));
    const firstPrompt=managedStartupPrompt(dir,mode,priorWork,greeting?{key:greeting,name}:undefined);
    if (!retainedResume) startupTelemetry.mark('startup_submitted');
    // The backend already verified the saved conversation. Resuming a managed
    // member admits new wakes/console input without replaying startup or work.
    const starting: Promise<TurnResult> = retainedResume
      ? Promise.resolve({ accepted: false, succeeded: true, outcome: 'completed', detail: 'retained backend resumed; no readiness prompt submitted' })
      : arbiter.submitPrompt(firstPrompt, { origin: { kind: 'startup' } })
          .then(result=>{
            if(greeting)managedService.endGreeting?.(result.succeeded&&result.outcome==='completed'?result.output:undefined);
            return result;
          },error=>{
            if(greeting)managedService.endGreeting?.();
            throw error;
          });
    // Keep the early cursor baseline; do not deliver wakes into the protected
    // first turn. Steering can pre-empt startup just like cancellation.
    // Owner traffic and agent replies must be observed during a long first
    // turn. Ordinary owner input steers until startup has proved successful.
    if (ownerChannel) {
      try {
        await ownerChannel.start();
        control.setOwnerChannel(ownerChannel);
      } catch (error) {
        monitor?.stop();
        if (monitorLoop) await monitorLoop;
        await control.close();
        await ownerChannel.close().catch(() => undefined);
        ownerBinder?.release();
        await agentSession.close();
        unsubscribeRecovery?.();
        throw new Error(`[${name}] owner channel failed to start: `
          + `${(error as Error)?.message ?? String(error)}`);
      }
    }
    const started = await starting;
    startupTelemetry.finish();
    // A temporary role's first turn can be the active turn when an ours wake
    // needs immediate attention. A typed console/monitor cancellation ends
    // only that turn: the already-live agent session and any queued wake remain
    // valid. Keep every unproven cancellation, refusal, shutdown, and genuine
    // failure terminal so a role that never accepted its briefing is not
    // silently reported as healthy.
    const interruptedForWake = isRecoverableTempStartupCancellation(temp, started)
      || (started.outcome === 'cancelled' && started.cancellationSource === 'stall-watchdog');
    if (!started.succeeded && !interruptedForWake) {
      monitor?.stop();
      await control.close();
      await ownerChannel?.close().catch(() => undefined);
      ownerBinder?.release();
      await agentSession.close();
      unsubscribeRecovery?.();
      if (modelRecovery) {
        if (monitorLoop) await monitorLoop;
        return {
          elapsedSecs: 0,
          exit: {
            version: 1,
            class: 'program-exit',
            detail: `${sessionLabel} startup triggered model recovery (${modelRecovery})`,
          },
          rotated: false,
          mode,
          modelRecovery,
        };
      }
      throw new Error(`[${name}] ${sessionLabel} startup prompt ${started.outcome}` +
        `${started.detail ? `: ${started.detail}` : ''}`);
    }
    if (started.cancellationSource === 'stall-watchdog')
      deps.log(`[${name}] ${sessionLabel} startup diagnostic recovery requires operator attention; keeping supervisor alive`);
    else if (interruptedForWake)
      deps.log(`[${name}] ${sessionLabel} startup prompt cancelled by ${started.cancellationSource}; `
        + 'keeping temporary supervisor alive');
    startupRecoveryAllowed = interruptedForWake;
    sessionStartupComplete = started.succeeded || (interruptedForWake && successfulTurnObserved);
    if (started.succeeded && !retainedResume) startupTelemetry.mark('readiness_turn_completed');
    if (started.succeeded) saveRecovery({ readiness: true });
    // Readiness is now complete. Configured work (or retained continuity) is
    // admitted as a distinct turn; its terminal result must not block console
    // readiness, mail delivery, or supervisor liveness. Empty fresh agents wait
    // for authenticated console input or the monitor's unread/arrival wake.
    const configuredWork = Boolean(role.mission?.trim() || role.roomMemberStartup?.task?.trim() || role.briefing_file?.trim());
    const initialPending = retainedManaged && recoveryBefore?.initial === 'pending';
    const interruptedWork = retainedManaged && (recoveryBefore?.active || recoveryBefore?.initial === 'dispatching');
    const workPrompt = retainedManaged
      ? initialPending && configuredWork ? managedTaskPrompt(dir, 'fresh', false)
        : interruptedWork ? 'Fleet supervisor restarted. Continue pending work in the restored conversation; do not redo completed steps. '
          + (recoveryBefore?.initial === 'dispatching' ? `If you have not yet received your assignment, read ${join(dir, 'briefing.md')} once before acting. ` : '')
          + 'Read the continuation log only as needed to recover your next action. If no work remains, end this turn and wait for a concrete task or supervisor wake.' : undefined
      : configuredWork || booted || priorWork ? managedTaskPrompt(dir, mode, priorWork) : undefined;
    if (started.succeeded && !deps.shouldStop?.() && workPrompt) {
      saveRecovery({ initial: 'dispatching', active: true });
      const queued = await arbiter.queuePrompt(workPrompt, {
        origin: { kind: 'startup' },
      });
      void queued.completion.then(result => {
        if (result.succeeded) saveRecovery({ initial: 'completed', active: activePrompts.size > 0 });
        deps.log(`[${name}] configured task turn ${result.outcome}`);
      }, () => deps.log(`[${name}] configured task turn failed`));
    } else if (started.succeeded && initialPending && !configuredWork) saveRecovery({ initial: 'completed' });
    if(sessionStartupComplete && !temp && dir===agentDir(name)){
      let stop:(()=>void)|undefined;
      try {
        if(name==='Assistant')stop=startOwnerDelivery(dir,agentSession,deps.log);
        else {
          const { managedChatMember,resolveAgentChat }=await import('./assistant-chat/agent-scope.js');
          const launch=managedChatMember.getStore();
          if(launch?.name===name){
            const b=resolveAgentChat(name).binding;
            if(b && b.generation===managedService.runtime.snapshot.generation && b.cid===managedService.runtime.snapshot.cid)
              stop=startOwnerDelivery(dir,agentSession,deps.log,b,(text,releaseGuard)=>
                arbiter!.queuePrompt(text,{origin:{kind:'startup'},interrupt:false,steer:false,releaseGuard}));
          }
        }
      }catch{deps.log('Personal chat unavailable. Check storage before sending.');}
      if(stop){const previous=unsubscribeRecovery;unsubscribeRecovery=()=>{stop?.();previous?.()}}
    }
    reloadLoopConfig = async (): Promise<{ changed: boolean; loops: number }> => {
      const nextRole = findRole(loadConfig(configPath), name);
      const definitions = nextRole.loops ?? [];
      const generation = JSON.stringify(definitions.map(loop => [
        loop.name, loop.definitionHash, loop.promptHash,
      ]));
      if (generation === loopGeneration && (loopManager || !definitions.length))
        return { changed: false, loops: definitions.length };
      if (!loopManager && definitions.length) {
        loopManager = deps.createLoopManager(name, definitions, dir, arbiter!, {
          ownerKey:loopOwnerKey(managedService.runtime?.snapshot),
          now: deps.now,
          setTimer: (callback, ms) => setTimeout(callback, ms),
          clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
          log: deps.log,
        });
        control!.setLoopManager(loopManager);
        loopManager.start();
      } else {
        loopManager?.reconcile(definitions);
      }
      loopGeneration = generation;
      deps.log(`[${name}] scheduled loops reloaded (${definitions.length} definitions)`);
      return { changed: true, loops: definitions.length };
    };
    // Temporary agents are immutable launch snapshots: never re-resolve mutable Fleet YAML.
    if (!temp) control.setConfigReloader(reloadLoopConfig);
    if (role.loops?.length) {
      try {
        loopManager = deps.createLoopManager(name, role.loops, dir, arbiter, {
          ownerKey:loopOwnerKey(managedService.runtime?.snapshot),
          now: deps.now,
          setTimer: (callback, ms) => setTimeout(callback, ms),
          clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
          log: deps.log,
        });
        control.setLoopManager(loopManager);
        loopManager.start();
      } catch (error) {
        if (temp) {
          monitor?.stop();
          if (monitorLoop) await monitorLoop;
          await control.close();
          ownerBinder?.release();
          await agentSession.close();
          unsubscribeRecovery?.();
          throw new Error(`[${name}] configured temporary loop manager failed to start: `
            + `${(error as Error)?.message ?? String(error)}`);
        }
        deps.log(`[${name}] scheduled loop manager unavailable: ${(error as Error)?.name ?? 'Error'}`);
      }
    }
  }
  deps.log(
    `[${name}] up; pid=${pid} cwd=${runCwd} harness=${role.harness} session=${sessionBackend} mode=${mode}`);
  const healthyAt = deps.now();
  opts.onHealthy?.();

  // Keep arrivals behind the early prime() cursor; never re-prime at startup.
  // Recoverable cancellation preserves the supervisor, not monitor readiness.
  monitorMayStart = true;
  startMonitorAfterStartup();

  recoveryController = new RoleRecoveryController({
    role: name, identity: role.identity, stateDir: dir, now: deps.now, sleep: deps.sleep,
    log: deps.log,
    recoverAgent: async () => {
      try { const release = await managedService.runtime.admit(); release(); return { ok: true }; }
      catch { return { ok: false, reason: 'SUPERVISOR_IDENTITY_NOT_READY' }; }
    },
    recoverOwner: async epoch => {
      if (!ownerChannel?.recover) return { ok: true };
      try { await ownerChannel.recover(epoch); return { ok: true }; }
      catch (error) {
        return { ok: false, reason: error instanceof Error
          ? `OWNER_${error.name.toUpperCase()}` : 'OWNER_UNKNOWN_ERROR' };
      }
    },
  });

  let chatIdle: TemporaryChatIdle | undefined;
  try { if(temp && !role.roomMemberStartup && !readTempSupervisor(dir)?.taskOwner) chatIdle=new TemporaryChatIdle(dir,deps.now()); }
  catch { deps.log(`[${name}] automatic idle closure disabled: activity state is unreadable`); }
  const start = deps.now();
  let nextLoopReloadAt = deps.now() + 30_000;
  let nextIdentityPollAt = deps.now();
  let nextDaemonProbeAt = deps.now();
  let lastReloadError = '';
  let identityObserved = false;
  let identityAbsentSince: number | undefined;
  let retirementReason: AttemptResult['retirementReason'];
  let supervisorRecycleRequired = false;
  while (sessionHandle.isAlive()) {
    await deps.sleep(temp ? 500 : 2000);
    const now = deps.now();
    if (now >= nextDaemonProbeAt) {
      nextDaemonProbeAt = now + 2_000;
      const observation = daemonObserver.observe(selectedHealth
        ? (await selectedHealth.sample()).generation
        : await deps.probeGeneration(resolvedMonitorDeps.env));
      if (observation.kind === 'lost') recoveryController.noteLoss(observation.reason);
      if (observation.kind === 'changed' || observation.kind === 'available'
          || (observation.kind === 'baseline' && sessionStartedWithoutDaemonBaseline)) {
        sessionStartedWithoutDaemonBaseline = false;
        void recoveryController.recover(observation.generation).catch(error =>
          deps.log(`[${name}] daemon recovery controller failed: ${(error as Error)?.name ?? 'Error'}`));
      }
    }
    let idleExpired=false;
    try { idleExpired=chatIdle?.observe(sessionHandle.snapshot(),sessionHandle.conversationSnapshot?.().queueDepth ?? -1,now) ?? false; }
    catch { chatIdle=undefined; deps.log(`[${name}] automatic idle closure disabled: activity state could not be saved`); }
    if (idleExpired && await arbiter!.retireIfIdle((snapshot,queue)=>chatIdle!.observe(snapshot,queue,deps.now()))) {
      retirementReason = 'idle-timeout';
      sessionClosed = true;
      break;
    }
    if (deps.shouldStop?.()) {
      reminderManager?.stop();
      if (temp) {
        retirementReason = requestedTempStopReason(dir) ?? 'supervisor-signal';
        deps.log(`[${name}] temporary supervisor retirement requested (${retirementReason})`);
      }
      await sessionHandle.close();
      sessionClosed = true;
      break;
    }
    if (temp && now >= nextIdentityPollAt) {
      nextIdentityPollAt = now + TEMP_IDENTITY_POLL_MS;
      const presence = selectedHealth
        ? selectedHealth.presence(role.identity, await selectedHealth.sample())
        : await probeIdentityPresence(
          role.identity, deps.fetch, resolvedMonitorDeps.env, deps.identityProbeDeps);
      const identityObservedAt = deps.now();
      if (presence.state === 'present') {
        identityObserved = true;
        identityAbsentSince = undefined;
      } else if (presence.state === 'absent' && identityObserved) {
        identityAbsentSince ??= identityObservedAt;
        // Require a continuous, time-bounded run of authoritative absence.
        // The first positive observation is the readiness gate: cold harness
        // starts may spend minutes loading the harness and briefing before the
        // agent creates/binds its identity, and absence before then is not a
        // close event. After readiness, debounce a real disappearance.
        if (identityObservedAt - identityAbsentSince >= TEMP_IDENTITY_CLOSE_DEBOUNCE_MS) {
          retirementReason = 'identity-closed';
          deps.log(`[${name}] temporary identity '${role.identity}' closed; retiring session and supervisor`);
          reminderManager?.stop();
          await sessionHandle.close();
          sessionClosed = true;
          break;
        }
      } else if (presence.state === 'unknown') identityAbsentSince = undefined;
    }
    if (reloadLoopConfig && now >= nextLoopReloadAt) {
      nextLoopReloadAt = now + 30_000;
      try {
        await reloadLoopConfig();
        lastReloadError = '';
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        if (message !== lastReloadError)
          deps.log(`[${name}] scheduled loop config reload rejected: ${message}`);
        lastReloadError = message;
      }
    }
  }
  monitorMayStart = false;
  reminderManager?.stop();
  if (loopManager) {
    control?.setLoopManager(undefined);
    await loopManager.stop();
  }
  // Let already-settled path operations publish their aggregate result before
  // the shutdown fence invalidates the epoch. This never waits on I/O.
  await Promise.resolve();
  await Promise.resolve();
  recoveryController?.cancel();
  control?.setConfigReloader(undefined);
  // Close the authenticated control route before releasing the binder lease;
  // otherwise the predecessor can unlink the replacement's new socket.
  if (control) {
    control.setOwnerChannel(undefined);
    await control.close();
    control = undefined;
  }
  if (ownerChannel) await ownerChannel.close();
  if (ownerChannel?.binderReleaseSafe?.() === false) {
    deps.log(`[${name}] owner binder retained because client quiescence was not proven at shutdown`);
    supervisorRecycleRequired = true;
  } else ownerBinder?.release();
  if (monitor) { monitor.stop(); await monitorLoop; }
  unsubscribeRecovery?.();
  if (agentSession && !sessionClosed) await agentSession.close();
  const elapsed = (deps.now() - start) / 1000;
  // Establish what actually happened before deciding anything. Absence of a
  // record is `unknown` — except when the console itself is gone, which is a
  // different event with a different consequence.
  const exitRecord: ExitRecord = agentSession.exitResult()
    ?? { version: 1, class: 'unknown', detail: 'the agent session stopped without reporting an exit' };
  writeFileSync(exitFile, JSON.stringify({
    ...exitRecord, at: new Date(deps.now()).toISOString(), elapsedSecs: Number(elapsed.toFixed(1)),
  }) + '\n');

  let rotated = false;
  const rotate = (why: string) => {
    writeFileSync(sidFile, randomUUID() + '\n');
    rmSync(bootedFile, { force: true });
    rmSync(managedRecoveryPath(dir), { force: true });
    rotated = true;
    deps.log(`[${name}] ${why} -> rotated session-id; next start is FRESH`);
  };
  // A standalone session is durable: whenever its worker ends (idle, a clean end, Finish or a Fleet stop) its context
  // is kept so the next start resumes the same conversation.
  const durableSession = temp && Boolean(deps.suspendOnStop) && adapter.supportsResume && !role.roomMemberStartup && !readTempSupervisor(dir)?.taskOwner;
  if (readTempSupervisor(dir)?.taskOwner || durableSession || ((!temp || deps.suspendOnStop) && deps.shouldStop?.()))
    deps.log(`[${name}] supervisor/context retained -> next start RESUMES context`);
  else if (exitRecord.detail.includes(ACP_CANCEL_DEADLINE_EXCEEDED)
      || exitRecord.detail.includes(CODEX_APP_SERVER_CANCEL_DEADLINE_EXCEEDED))
    // This is a deliberate adapter reclamation, not evidence that resume state
    // is poisoned. Preserve the context even when the resumed generation hits
    // the same bound immediately; runSupervised still counts the fast exit and
    // opens its circuit after the configured number of consecutive failures.
    deps.log(`[${name}] forced cancellation recovery (${elapsed.toFixed(0)}s, ${exitRecord.detail}) ` +
      `-> next start RESUMES context`);
  else if (exitRecord.class === 'clean' && adapter.exitPolicy.cleanExitIsFresh)
    rotate(`clean exit (code 0)`);
  else if (exitRecord.class === 'session-destroyed')
    // Someone tore the console down; the agent did not fail. Rotating here
    // would discard a live conversation for an operator action.
    deps.log(`[${name}] ${exitRecord.detail} (${elapsed.toFixed(0)}s) -> next start RESUMES context`);
  else if (mode === 'resume' && elapsed < adapter.exitPolicy.fastFailSecs) {
    // Self-heal a poisoned resume — but only once per failure sequence. Rotating
    // on every attempt would discard the conversation again and again while the
    // real cause (a broken command, a missing binary) went unaddressed.
    if (opts.allowResumeRotation === false)
      deps.log(`[${name}] resume failed fast again (${elapsed.toFixed(0)}s, ${exitRecord.detail}) ` +
        `-> resume state was already discarded once; keeping it`);
    else rotate(`resume failed fast (${elapsed.toFixed(0)}s, ${exitRecord.detail})`);
  } else deps.log(
    `[${name}] ${exitRecord.detail} (${elapsed.toFixed(0)}s) -> next start RESUMES context`);

  if (supervisorRecycleRequired) throw new SupervisorRecycleRequiredError();
  return {
    elapsedSecs: elapsed, exit: exitRecord, rotated, mode, modelRecovery,
    healthySecs: (deps.now() - healthyAt) / 1000,
    ...(layoutRetiring ? { retirementReason: 'operator-stop' as const } : retirementReason ? { retirementReason } : {}),
  };
  } finally {
    selectedHealth?.release();
    reminderManager?.stop();
    managedService.setReminders?.(undefined);
    await managedService.close(layoutRetiring);
  }
}

/**
 * The persistent supervisor for one permanent role: run child sessions in a
 * loop, count consecutive immediate failures across them, back off between
 * attempts, and after `RESTART_FAIL_THRESHOLD` hold the agent down while
 * staying alive — so the service manager has nothing to restart and cannot
 * resume the two-second loop behind our back.
 *
 * `attempt` is injectable so the policy can be tested against a fake clock and
 * fake child instead of real sessions.
 */
export async function runSupervised(
  name: string,
  opts: { configPath?: string; temp?: boolean } = {},
  partialDeps: Partial<RunnerDeps> = {},
  attempt: (
    n: string,
    o: { configPath?: string; allowResumeRotation?: boolean; temp?: boolean; onHealthy?: () => void },
    d: Partial<RunnerDeps>,
  ) => Promise<AttemptResult> = runOnce,
): Promise<RestartLedger> {
  assertFleetAdmission(`Agent ${name}`);
  const deps = { ...defaultDeps(), ...partialDeps };
  const taskMember = opts.temp === true;
  const dir = agentDir(name, taskMember);
  mkdirSync(dir, { recursive: true });
  let stopping = false;
  const requestStop = () => { stopping = true; };
  const shouldStop = () => stopping || (partialDeps.shouldStop?.() ?? false)
    || (taskMember && requestedTempStopReason(dir) === 'operator-stop');
  deps.shouldStop = shouldStop;
  const stamp = () => new Date(deps.now()).toISOString();

  // Record how the PREVIOUS supervisor process ended before doing anything
  // else. An external kill writes nothing itself, and the next ledger write is
  // an attempt away — which is why an OOM-kill used to leave every durable
  // indicator describing the run that died.
  const startedAt = stamp();
  const termination = claimSupervisorRun(dir, startedAt);
  {
    const previous = readRestartLedger(dir);
    const abrupt = (previous.abruptTerminations ?? 0) + (termination.class === 'abrupt' ? 1 : 0);
    writeRestartLedger(dir, {
      ...previous,
      lastTermination: termination,
      abruptTerminations: abrupt,
      supervisorStartedAt: startedAt,
      updatedAt: startedAt,
    });
    if (termination.class === 'abrupt')
      deps.log(`[${name}] previous supervisor run (started ${termination.runStartedAt}) `
        + `ended abruptly: ${termination.detail}; abrupt terminations recorded: ${abrupt}`);
  }

  // Service-manager stops must run the same cleanup as a completed session.
  process.on('SIGTERM', requestStop);
  process.on('SIGINT', requestStop);
  try {
  while (!shouldStop()) {
    if (taskMember && !taskSupervisorMayRun(name)) break;
    let ledger = readRestartLedger(dir);
    try {
      const configPath = resolveConfigPath(dir, opts.configPath);
      const role = taskMember ? loadTempRole(name) : findRole(loadConfig(configPath), name);
      reconcileModelRecovery(dir, role, stamp());
      if (modelRecoveryHeld(dir)) {
        await deps.sleep(HELD_DOWN_POLL_MS);
        continue;
      }
    } catch {
      // Normal attempt path reports config errors through the restart circuit.
    }

    if (ledger.circuit === 'open') {
      // Held down. Stay alive — exiting would hand the role straight back to
      // the service manager — and watch for an operator reset.
      await deps.sleep(HELD_DOWN_POLL_MS);
      continue;
    }

    if (attempt === runOnce && taskMember) {
      // Boot-time daemon unavailability must not consume the harness crash budget.
      const { waitForRoleDaemon } = await import('./startup-readiness.js');
      await waitForRoleDaemon(name, undefined, {}, true);
    }
    if (taskMember && (shouldStop() || !taskSupervisorMayRun(name))) break;
    if (attempt === runOnce && taskMember) {
      // Cowork can come up after the daemon on boot. Wait read-only so a
      // gateway still starting its upstream does not spend the failure budget.
      const { waitForTaskRoomManagement } = await import('./startup-readiness.js');
      await waitForTaskRoomManagement(name, { shouldStop });
    }
    if (taskMember && (shouldStop() || !taskSupervisorMayRun(name))) break;
    const fastFailSecs = taskMember ? tempFastFailSecs(name) : fastFailSecsFor(name, opts.configPath);
    // The fast-fail boundary starts a recovery episode; it must not also be
    // the boundary that declares recovery successful. Otherwise alternating
    // 19s and 20s deaths erase one another forever. Require the configured
    // number of fast-fail windows to survive before closing an active streak.
    // This hysteresis stays adapter-relative (100s for the current 20s/5-attempt
    // policy) and still lets a genuinely sustained session reset the breaker.
    const stableRecoverySecs = fastFailSecs * RESTART_FAIL_THRESHOLD;
    // A session that stays up that long has recovered, even if it never
    // returns: a host reset or OOM-kill ends it without reaching the
    // post-attempt reset below, and a stale streak would then hold the role
    // down after a few transient boot failures spread over days.
    const streakAtStart = ledger;
    const clearSustainedStreak = () => {
      if (streakAtStart.consecutiveImmediateFailures === 0) return;
      const current = readRestartLedger(dir);
      // Never overwrite an operator reset, an open circuit or a successor's state.
      if (current.circuit === 'open' || current.updatedAt !== streakAtStart.updatedAt
          || current.consecutiveImmediateFailures !== streakAtStart.consecutiveImmediateFailures
          || readRunMarker(dir)?.startedAt !== startedAt) return;
      writeRestartLedger(dir, {
        ...emptyLedger(),
        ...carriedForward(current),
        lastReason: `sustained healthy session (${stableRecoverySecs}s)`,
        updatedAt: stamp(),
      });
      deps.log(`[${name}] healthy for ${stableRecoverySecs}s; cleared `
        + `${current.consecutiveImmediateFailures} earlier immediate failure(s)`);
    };
    let cancelStabilityTimer: (() => void) | undefined;
    const onHealthy = () => {
      if (cancelStabilityTimer || streakAtStart.consecutiveImmediateFailures === 0) return;
      cancelStabilityTimer = (deps.setTimer ?? unrefTimer)(clearSustainedStreak, stableRecoverySecs * 1000);
    };
    let result: AttemptResult;
    try {
      // Service-manager boot and automatic retry bypass the operator-facing
      // up/restart commands. Reconcile again immediately before every real
      // permanent harness attempt; the operation is idempotent and releases its
      // provisioning lease before the agent or owner channel binds.
      if (attempt === runOnce && !taskMember) {
        const configPath = resolveConfigPath(dir, opts.configPath);
        const role = findRole(loadConfig(configPath), name);
        await reconcilePermanentRoleIdentities(role, undefined, deps.log);
      }
      result = await attempt(
        name, { configPath: opts.configPath, ...(taskMember ? { temp: true } : {}),
          allowResumeRotation: taskMember ? false : !ledger.resumeDiscarded, onHealthy }, deps);
    } catch (e) {
      cancelStabilityTimer?.();
      if (e instanceof SupervisorRecycleRequiredError) {
        writeRestartLedger(dir, {
          ...ledger,
          lastReason: SUPERVISOR_RECYCLE_REQUIRED,
          nextDelayMs: 0,
          updatedAt: stamp(),
        });
        deps.log(`[${name}] supervisor recycle required: ${SUPERVISOR_RECYCLE_REQUIRED}`);
        throw e;
      }
      // A session that could not even start is an immediate failure like any
      // other; it must count, or an unstartable role loops forever.
      result = {
        elapsedSecs: 0,
        exit: { version: 1, class: 'unknown', detail: e instanceof Error ? e.message : String(e) },
        rotated: false,
        mode: 'fresh',
      };
    }
    cancelStabilityTimer?.();

    if (stopping || (taskMember && (shouldStop() || result.retirementReason))) {
      // An orderly stop of a session that was healthy long enough is a
      // recovery too; only the timer's race with the stop is decided here.
      if ((result.healthySecs ?? 0) >= stableRecoverySecs) clearSustainedStreak();
      break;
    }

    // Re-read: the attempt itself may have taken minutes, and an operator may
    // have reset the ledger meanwhile.
    ledger = readRestartLedger(dir);
    if (result.modelRecovery === 'advance') {
      writeRestartLedger(dir, {
        ...emptyLedger(),
        ...carriedForward(ledger),
        lastReason: 'approved model-chain transition',
        updatedAt: stamp(),
      });
      continue;
    }
    if (result.modelRecovery === 'hold') {
      await deps.sleep(HELD_DOWN_POLL_MS);
      continue;
    }
    const recoveryFailed = result.elapsedSecs < fastFailSecs
      || (ledger.consecutiveImmediateFailures > 0 && result.elapsedSecs < stableRecoverySecs);

    if (!recoveryFailed) {
      // A session that ran for a while is not a restart loop, whatever ended it.
      writeRestartLedger(dir, {
        ...emptyLedger(),
        ...carriedForward(ledger),
        lastReason: result.exit.detail,
        updatedAt: stamp(),
      });
      continue;
    }

    const failures = ledger.consecutiveImmediateFailures + 1;
    const reason = `${result.exit.detail} after ${result.elapsedSecs.toFixed(1)}s`;
    const next: RestartLedger = {
      version: 1,
      ...carriedForward(ledger),
      consecutiveImmediateFailures: failures,
      lastReason: reason,
      nextDelayMs: backoffFor(failures),
      resumeDiscarded: ledger.resumeDiscarded || result.rotated,
      circuit: failures >= RESTART_FAIL_THRESHOLD ? 'open' : 'closed',
      updatedAt: stamp(),
    };
    if (next.circuit === 'open') {
      next.openedAt = stamp();
      next.nextDelayMs = 0;
      writeRestartLedger(dir, next);
      deps.log(`[${name}] HELD DOWN after ${failures} immediate failures at ${next.openedAt} — ` +
        `${reason}; recover with: ${taskMember ? `ours-fleet task recover-members ${readTempSupervisor(dir)!.taskOwner!.taskId}` : `ours-fleet restart ${name}`}`);
      continue;
    }
    writeRestartLedger(dir, next);
    deps.log(`[${name}] immediate failure ${failures}/${RESTART_FAIL_THRESHOLD} (${reason}) ` +
      `-> backing off ${next.nextDelayMs}ms`);
    await deps.sleep(next.nextDelayMs);
  }
  return readRestartLedger(dir);
  } finally {
    process.off('SIGTERM', requestStop);
    process.off('SIGINT', requestStop);
    // An orderly shutdown clears the marker; an unhandled signal or OOM-kill
    // leaves it so the successor can identify an abrupt termination.
    if (!taskMember && shouldStop()) await deps.releaseAgentOurs(findRole(loadConfig(opts.configPath), name));
    releaseSupervisorRun(dir);
  }
}

/**
 * How short an attempt has to be to count as immediate. The role's harness
 * decides; an unreadable config falls back to the common 20s so a broken config
 * cannot disable the breaker.
 */
function fastFailSecsFor(name: string, configPath?: string): number {
  try {
    const role = findRole(loadConfig(configPath), name);
    return getAdapter(role.harness).exitPolicy.fastFailSecs;
  } catch { return 20; }
}

function tempFastFailSecs(name: string): number {
  try { return getAdapter(loadTempRole(name).harness).exitPolicy.fastFailSecs; } catch { return 20; }
}

/** Temp-agent entrypoint: run once, journal why it ended, then archive its evidence. */
/** The parent uses the same adapter-relative sustained-uptime reset boundary. */
export function stableSupervisorWindow(name: string, temp: boolean, configPath?: string): number {
  try {
    const role = temp ? loadTempRole(name) : findRole(loadConfig(configPath), name);
    return getAdapter(role.harness).exitPolicy.fastFailSecs * RESTART_FAIL_THRESHOLD;
  } catch { return 20 * RESTART_FAIL_THRESHOLD; }
}

export async function runTemp(
  name: string, deps: Partial<RunnerDeps> = {},
  attempt: typeof runOnce = runOnce,
): Promise<void> {
  const dir = agentDir(name, true);
  const metadata = readTempSupervisor(dir);
  // Non-resumable standalone temporaries retain their prior finite lifecycle:
  // a parent stop retires them rather than promising retained conversation.
  // A standalone session is kept whenever its worker ends, on every harness. A harness that cannot resume (Hermes)
  // still runs its worker as before (a parent stop ends it rather than suspending it) and starts a new conversation
  // next time; its identity, history and catalog entry stay until an explicit Delete.
  const keepSession = !metadata?.taskOwner && Boolean(deps.suspendOnStop);
  if (!metadata?.taskOwner && deps.suspendOnStop && !getAdapter(loadTempRole(name).harness).supportsResume)
    deps = { ...deps, suspendOnStop: false };
  if (!metadata?.taskOwner) {
    const role = loadTempRole(name);
    const provenance = readProvenance(dir);
    if (role.roomMemberStartup?.task_id
        || (name.startsWith('layout-') && provenance?.creationActionId?.startsWith('task-')))
      throw Error('TASK_SUPERVISOR_OWNER_MISSING');
    // Marked before the first attempt, so stale-state reclaim never archives a session between workers.
    if (keepSession && !role.roomMemberStartup) markDurableSession(dir);
  }
  if (metadata?.taskOwner) {
    // Serialize the entire process lifetime before metadata/session writes.
    const lease = await acquireOwnerBinderLease(join(dir, '.task-supervisor'), 'task-supervisor', name);
    let ownershipVerified = false;
    try {
      const mayRun = taskSupervisorMayRun(name);
      ownershipVerified = true;
      if (!mayRun) return;
      await markTempSupervisorActive(dir);
      await runSupervised(name, { temp: true }, deps, attempt);
    } finally {
      try {
        if (ownershipVerified && requestedTempStopReason(dir)) {
          // Parent shutdown suspends; an explicit stop retires the exact saved
          // owner even when no harness attempt ran (for example held circuits).
          await (deps.releaseAgentOurs ?? releaseManagedAgent)(loadTempRole(name), taskMemberRetirementProof(name));
          const archived = archiveTempState(name, 'operator-stop', 'retired', 'explicit task member retirement');
          deps.log?.(`[${name}] task member retired: operator-stop${archived ? `; evidence archived at ${archived}` : ''}`);
        }
      } finally { lease.release(); }
    }
    return;
  }
  await markTempSupervisorActive(dir);
  let signal: NodeJS.Signals | undefined;
  const onTerm = () => { signal = 'SIGTERM'; };
  const onInt = () => { signal = 'SIGINT'; };
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  let result: AttemptResult | undefined;
  let failure: unknown;
  try {
    for(let recoveryAttempt=0;;recoveryAttempt++) {
      result = await attempt(name, { temp: true }, {
        ...deps,
        shouldStop: () => Boolean(signal) || (deps.shouldStop?.() ?? false),
      });
      if(result.exit.class==='clean'||result.retirementReason||signal||deps.shouldStop?.()||recoveryAttempt>=2)break;
      await (deps.sleep??(ms=>new Promise(resolve=>setTimeout(resolve,ms))))(Math.min(5000,1000*(recoveryAttempt+1)));
    }
  } catch (error) {
    failure = error;
  } finally {
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
    // A standalone session is durable: when its worker ends for any reason (idle, a
    // clean end, Finish, a Fleet stop or a failed start) it is kept with its identity, context and history, and an
    // explicit start resumes it. No worker stays resident for it meanwhile.
    // A closed identity cannot resume as the same session, so that one still retires.
    const durable = keepSession && !loadTempRole(name).roomMemberStartup
      && result?.retirementReason !== 'identity-closed';
    if (durable) {
      markDurableSession(dir);
      deps.log?.(`[${name}] session retained (${requestedTempStopReason(dir) ?? result?.retirementReason ?? (signal ? 'supervisor-signal' : failure ? 'startup-failure' : 'session-ended')}); its identity, context and history stay`);
      clearRequestedTempStop(dir);
    }
    // A recycle replaces the supervisor process, not the logical temporary agent.
    else if (!((signal || deps.shouldStop?.()) && deps.suspendOnStop && !requestedTempStopReason(dir))
        && (!(failure instanceof SupervisorRecycleRequiredError) || signal || deps.shouldStop?.())) {
    const requested = requestedTempStopReason(dir);
    const reason: TempTerminationReason = requested
      ?? result?.retirementReason
      ?? (failure instanceof SupervisorRecycleRequiredError ? 'supervisor-recycle' : undefined)
      ?? (signal ? 'supervisor-signal' : failure ? 'startup-failure' : 'session-ended');
    // A service-manager stop can make the child connection close before the
    // runner reaches its normal loop. That is still a successful requested
    // retirement, not a startup failure.
    const outcome = failure && !requested && !signal ? 'failed' : 'retired';
    const detail = failure
      ? (failure instanceof Error ? failure.message : String(failure))
      : result
        ? `${result.exit.detail}; elapsed=${result.elapsedSecs.toFixed(1)}s`
        : 'temporary supervisor ended without an attempt result';
    await (deps.releaseAgentOurs ?? releaseManagedAgent)(loadTempRole(name));
    const archived = archiveTempState(name, reason, outcome, detail);
    deps.log?.(`[${name}] temporary lifecycle ${outcome}: ${reason}`
      + `${archived ? `; evidence archived at ${archived}` : '; state already archived'}`);
    }
  }
  if (failure) throw failure;
}
