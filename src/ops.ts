import { PermissionPolicyError, requirePermissionPolicy } from './permissions.js';
import { requireManualLaunch } from './application/team-authority.js';
import { retireNotificationTarget } from './notifications/target-cleanup.js';
import { agentInstance } from './notifications/agent-instance.js';
import { withTaskFolderUseFence } from './rooms-tasks/workspace-removal.js';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { agentDir, watchdogsRoot } from './paths.js';
import type { FleetConfig, ResolvedRole } from './config.js';
import { findRole } from './config.js';
import type { ResolvedWatchdog } from './watchdog/config.js';
import { getAdapter } from './harness/registry.js';
import { startsNewConversation } from './harness/registry.js';
import { continuation, ContinuationError, launchBriefing } from './application/continuation.js';
import { requestFreshSession, instructionsPending, pendingReplacement } from './assistant-chat/session-binding.js';
import { resetRestartLedger, loadTempRole } from './runner.js';
import type { InstallOutcome as BackendInstallOutcome, SupervisorBackend } from './supervisor/types.js';
import {
  archiveTempState, stopTempSupervisor, tempSupervisorLiveness, readTempSupervisor,
} from './temp-lifecycle.js';
import { realExec, type Exec } from './exec.js';
import {
  daemonIdentityProvisioner, reconcilePermanentRoleIdentities,
  type IdentityProvisioner,
} from './creation.js';
import { provesGeneratedAgentSource } from './generated-agent-source.js';

/** An install outcome tagged with the role it belongs to. */
export interface InstallOutcome extends BackendInstallOutcome { role: string }

export interface OpsDeps {
  beforeInstall?():void;
  onReplacement?(token:string):void;
  backend: SupervisorBackend;
  binPath: string;
  log(line: string): void;
  /** Process/service inspection for exact temporary-supervisor lifecycle commands. */
  exec?: Exec;
  /** Test seam for exact detached-supervisor signaling/liveness. */
  kill?(pid: number, signal: NodeJS.Signals | 0): void;
  sleep?(ms: number): Promise<void>;
  /** Permanent identity reconciliation seam; temporary roles never use this lifecycle. */
  identityProvisioner?: IdentityProvisioner;
  /**
   * Called the INSTANT a registration is created, before anything else can
   * fail. A creation transaction that learns about registrations only from
   * `up()`'s return value learns nothing when `up()` throws — and the service
   * it just registered is then invisible to rollback. Optional: plain
   * `ours-fleet up` has no transaction to tell.
   */
  onInstalled?(outcome: InstallOutcome): void;
  /**
   * Optional: supervises the single watchdog-scheduler process.
   * Absent for callers that predate watchdogs — `up`/`down` must never throw
   * just because this hook is missing.
   */
  watchdogService?: {
    /** `changed` is true when the unit/plist content itself differs from what's on disk (or was absent). */
    install(binPath: string, configPath?: string): Promise<{ changed: boolean }>;
    start(): Promise<void>;
    stop(): Promise<void>;
    /** Bounces an already-running scheduler so a config change actually reaches it — `start()` is a no-op on an active unit. */
    restart(): Promise<void>;
    supervised(): boolean;
  };
}

// Launch staggering now lives at the harness-launch point (the runner's start
// gate, driven by `start_stagger_ms`), so it covers systemd host-boot too — not
// just the `up`/`restart` command loop below. The old in-loop FLEET_START_STAGGER
// sleep is retired; `up`/`restart` fire installs promptly and the gate spaces the
// resulting launches.

/** Materialize a role's state dir from config: briefing + markers. Returns the dir. */
export function applyRole(
  role: ResolvedRole,
  opts: {
    fresh?: boolean; temp?: boolean; configPath?: string; onReplacement?: OpsDeps["onReplacement"];
    identityGuarantee?: 'verified' | 'created' | 'unverified';
  } = {},
): string {
  // Agent state that names a task folder is created under that folder's use fence,
  // so a concurrent working-files removal either sees it or this launch refuses.
  return withTaskFolderUseFence(role.cwd, () => applyRoleUnfenced(role, opts));
}

function applyRoleUnfenced(
  role: ResolvedRole,
  opts: {
    fresh?: boolean; temp?: boolean; configPath?: string; onReplacement?: OpsDeps["onReplacement"];
    identityGuarantee?: 'verified' | 'created' | 'unverified';
  } = {},
): string {
  const adapter = getAdapter(role.harness);
  const errs = adapter.validateOptions(role.harness_options, role);
  if (errs.length)
    throw new Error(`role '${role.name}': ` + errs.map(e => `${e.path}: ${e.message}`).join('; '));
  const dir = agentDir(role.name, opts.temp === true);
  const resume=!opts.temp && !opts.fresh && continuation(role)==='resume';
  const briefing=resume ? undefined : launchBriefing(role,dir,opts);
  mkdirSync(dir, { recursive: true });
  // systemd's shared unit template invokes `_run <name>` on every restart with no
  // -c (see supervisor/systemd.ts) — record which config this permanent role was
  // brought up from so the supervised process can reload the SAME file instead of
  // silently falling back to the default ~/fleet.yaml. Temp roles snapshot their
  // whole resolved role into role.yaml instead and don't need this.
  if (!opts.temp || opts.configPath) writeFileSync(join(dir, '.config-path'), (opts.configPath ?? '') + '\n');
  writeFileSync(join(dir, '.identity'), role.identity + '\n');
  if (role.cwd) writeFileSync(join(dir, '.cwd'), role.cwd + '\n');
  if (!existsSync(join(dir, '.session-id'))) writeFileSync(join(dir, '.session-id'), randomUUID() + '\n');
  if (!existsSync(join(dir, 'WORKLOG.md'))) writeFileSync(join(dir, 'WORKLOG.md'), '');
  if (briefing!==undefined) writeFileSync(join(dir, 'briefing.md'), briefing);
  if (opts.fresh) {
    // A replacement may fail while negotiating permissions. Keep the existing
    // backend ID until a new conversation is confirmed.
    const token=requestFreshSession(dir,role);
    opts.onReplacement?.(token);
    for (const f of ['.booted', '.exit-status']) rmSync(join(dir,f),{force:true});
  }
  return dir;
}

function selectRoles(cfg: FleetConfig, names: string[]): ResolvedRole[] {
  return names.length ? names.map(n => findRole(cfg, n)) : cfg.roles;
}

/** Create/start roles declaratively. Idempotent; active roles keep their context. */
export async function up(
  cfg: FleetConfig, names: string[], deps: OpsDeps, configPath?: string,
  identityGuarantee?: 'verified' | 'created' | 'unverified',
): Promise<InstallOutcome[]> {
  requireManualLaunch();
  const outcomes: InstallOutcome[] = [];
  const refused:string[]=[];
  for (const role of selectRoles(cfg, names)) {
    try { requirePermissionPolicy(role); continuation(role); }
    catch (error) {
      if (names.length || !(error instanceof ContinuationError || error instanceof PermissionPolicyError)) throw error;
      refused.push(error.message);
      deps.log(error.message);
      continue;
    }
    deps.beforeInstall?.();
    const guarantee = await reconcilePermanentRoleIdentities(
      role, deps.identityProvisioner ?? daemonIdentityProvisioner(), deps.log, identityGuarantee, deps.beforeInstall);
    deps.beforeInstall?.();
    const dir = applyRole(role, { configPath, identityGuarantee: guarantee });
    // Stopping a process never authorizes a new conversation.
    // An explicit operator `up` is the sanctioned way to release a held-down
    // role: the still-alive runner polls this file and resumes.
    resetRestartLedger(dir);
    const live = await deps.backend.liveness(role.name)
      .catch(e => ({ state: 'unknown' as const, detail: e instanceof Error ? e.message : String(e) }));
    if (live.state === 'unknown')
      deps.log(`  ! ${role.name}: liveness unknown, keeping session context — ${live.detail}`);
    // Report what each install actually did, so a creation transaction can undo
    // only the registrations IT made. Announced immediately as well as
    // returned: a later role in this same loop can throw, and the registrations
    // already made must still be undoable.
    deps.beforeInstall?.();
    const outcome = { ...await deps.backend.install(role.name, deps.binPath), role: role.name };
    if (outcome.created) deps.onInstalled?.(outcome);
    outcomes.push(outcome);
    deps.log(`↑ up: ${role.name} (harness: ${role.harness}, identity: ${role.identity}${role.cwd ? `, cwd: ${role.cwd}` : ''})`);
  }
  await reconcileWatchdogScheduler(cfg, deps, configPath);
  if (refused.length) throw new Error(refused.join('\n'));
  return outcomes;
}

const WATCHDOG_FINGERPRINT_FILE = '.config-fingerprint';

/** Deterministic JSON: object keys sorted recursively, so key-insertion order never affects the hash. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v as Record<string, unknown>).sort()
        .reduce<Record<string, unknown>>((acc, k) => { acc[k] = (v as Record<string, unknown>)[k]; return acc; }, {});
    }
    return v;
  });
}

/** SHA-256 over the resolved enabled-watchdog set, stable regardless of config source order. */
function watchdogFingerprint(enabled: ResolvedWatchdog[]): string {
  const sorted = [...enabled].sort((a, b) => a.name.localeCompare(b.name));
  return createHash('sha256').update(stableStringify(sorted)).digest('hex');
}

function fingerprintPath(): string {
  return join(watchdogsRoot(), WATCHDOG_FINGERPRINT_FILE);
}

function readStoredFingerprint(): string | undefined {
  try { return readFileSync(fingerprintPath(), 'utf8').trim(); } catch { return undefined; }
}

function writeFingerprint(fingerprint: string): void {
  mkdirSync(watchdogsRoot(), { recursive: true, mode: 0o700 });
  writeFileSync(fingerprintPath(), fingerprint + '\n', { mode: 0o600 });
}

/**
 * Install/start (or stop) the single supervised watchdog-scheduler process
 * to match the config's enabled watchdogs. Runs on every `up`,
 * including a named `up <Role>` — cheap and idempotent, and the alternative
 * (only reconciling on a whole-fleet `up`) would leave a newly-enabled
 * watchdog unscheduled until the next bare `up`. Never throws: a scheduler
 * hiccup must not fail the role installs that already succeeded.
 *
 * Restarts ONLY when something the scheduler actually needs to pick up
 * changed: an unconditional `restart()` on every `up` —
 * including a named `up <SomeUnrelatedRole>` — interrupted whatever the
 * scheduler was mid-run (a 15s stop timeout can kill a long check without a
 * report). Two independent signals decide: `svc.install()`'s own `changed`
 * (the unit/plist content — binPath/configPath — differs), and a config
 * fingerprint over the resolved enabled-watchdog set (sha256, stored at
 * `<watchdogsRoot>/.config-fingerprint`) — needed because interval/watch/etc.
 * never appear in the unit content itself (the unit just re-execs `-c
 * <configPath>`), so `install()` alone can never see them change. Either
 * signal true -> restart(); neither -> the idempotent start() (a no-op if
 * already active, otherwise brings up a stopped unit).
 */
export async function reconcileWatchdogScheduler(cfg: FleetConfig, deps: OpsDeps, configPath?: string): Promise<void> {
  const svc = deps.watchdogService;
  if (!svc) return;
  const enabled = cfg.watchdogs.filter(w => w.enabled);
  try {
    // Check supervised() before any stop: on an
    // unsupervised platform/config, the scheduler was never installed, so
    // stopping it is not just a no-op — on Linux, stop() throws for a unit
    // that was never loaded. A watchdog-less fleet must not see that
    // failure surface as a spurious "! watchdogs scheduler: ..." warning.
    if (!enabled.length) {
      if (svc.supervised()) await svc.stop();
      return;
    }
    if (!svc.supervised()) {
      deps.log("! watchdogs configured but OURS_FLEET_SUPERVISOR=none — run 'ours-fleet _run-watchdogs' in the foreground");
      return;
    }
    const { changed: unitChanged } = await svc.install(deps.binPath, configPath);
    const fingerprint = watchdogFingerprint(enabled);
    const fingerprintChanged = readStoredFingerprint() !== fingerprint;
    if (unitChanged || fingerprintChanged) {
      // restart(), not start(): start() is a no-op on an already-active unit,
      // so a config change (new/changed watchdogs) would never reach a
      // scheduler that's already running.
      await svc.restart();
      deps.log(`↑ watchdogs scheduler (${enabled.map(w => w.name).join(', ')})`);
    } else {
      // Idempotent: a no-op on an already-active unit, but still brings up a
      // stopped one (e.g. the scheduler crashed and systemd gave up retrying).
      await svc.start();
    }
    writeFingerprint(fingerprint);
  } catch (e) {
    deps.log(`  ! watchdogs scheduler: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function down(cfg: FleetConfig, names: string[], deps: OpsDeps): Promise<void> {
  const roles = selectRoles(cfg, names);
  for (const role of roles) {
    // Never swallow the backend's reason. "maybe not running" hid real stop
    // failures — a wedged unit, an unreachable user bus — behind a guess.
    try { await deps.backend.stop(role.name); deps.log(`■ stopped ${role.name}`); }
    catch (e) {
      deps.log(`  ! could not stop ${role.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Only a whole-fleet `down` (no names) stops the scheduler — stopping one
  // named role is not a decision to stop watching the others (tolerate
  // absence/errors: a never-installed scheduler must not fail `down`).
  // supervised() gates the call itself: on an
  // unsupervised platform/config there is nothing installed to stop, and
  // Linux's stop() throws for a unit that was never loaded.
  if (!names.length) await stopWatchdogScheduler(deps);
}
export async function stopWatchdogScheduler(deps:OpsDeps) {
  if (deps.watchdogService?.supervised()) {
    try { await deps.watchdogService.stop(); }
    catch (e) {
      deps.log(`  ! could not stop watchdogs scheduler: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Re-sync from config + bounce. mode 'keep' follows the adapter policy; 'fresh' requests replacement. */
export async function restartRoles(
  cfg: FleetConfig, names: string[], deps: OpsDeps, mode: 'keep' | 'fresh', configPath?: string,
): Promise<void> {
  requireManualLaunch();
  for (const role of selectRoles(cfg,names)) requirePermissionPolicy(role);
  if (mode==='keep') for(const role of selectRoles(cfg,names)) {
    if(pendingReplacement(agentDir(role.name)))
      throw Error('A new conversation is pending. Cancel the request in App session settings before resuming.');
    continuation(role);
  }
  for (const role of selectRoles(cfg, names)) {
    deps.beforeInstall?.();
    const guarantee = await reconcilePermanentRoleIdentities(
      role, deps.identityProvisioner ?? daemonIdentityProvisioner(), deps.log, undefined, deps.beforeInstall);
    deps.beforeInstall?.();
    const dir = applyRole(role, {
      fresh: mode === 'fresh', configPath, identityGuarantee: guarantee, onReplacement:deps.onReplacement,
    });
    resetRestartLedger(dir);                    // explicit restart closes the circuit
    deps.beforeInstall?.();
    await deps.backend.restart(role.name);
    deps.log(mode === 'fresh' || startsNewConversation(role.harness)
      ? `↻ ${role.name} — new conversation requested. Check readiness before continuing.`
      : instructionsPending(dir,role)
        ? `↻ ${role.name} — restart requested. Instructions are still pending.`
        : `↻ ${role.name} — restart with resume requested.`);
  }
}

/** Read-only admission check shared by CLI removal and web preview, before any archive. */
export function assertStandaloneRoleRemoval(cfg: FleetConfig, name: string): void {
  if (cfg.roles.some(role => role.name === name) || !/^[A-Za-z0-9_-]+$/.test(name)) return;
  const dir = agentDir(name, true);
  if (!existsSync(dir)) return;
  const taskId = readTempSupervisor(dir)?.taskOwner?.taskId
    ?? (existsSync(join(dir, 'role.yaml')) ? loadTempRole(name).roomMemberStartup?.task_id : undefined);
  if (taskId) throw Error(`TASK_MEMBER_IS_TASK_OWNED: ${name} belongs to task ${taskId}; use the owning task lifecycle; if its record is missing or corrupt, preserve evidence and restore the original records before retrying task delete`);
}

/** Stop + forget a role: unit, state dir, and its fleet.d file when spawned. */
export async function rmRole(cfg: FleetConfig, name: string, deps: OpsDeps): Promise<void> {
  assertStandaloneRoleRemoval(cfg, name);
  const temporaryDir = /^[A-Za-z0-9_-]+$/.test(name) ? agentDir(name, true) : '';
  const configured = cfg.roles.find(role => role.name === name);
  if (!configured && temporaryDir && existsSync(temporaryDir)) {
    const lifecycleDeps = { exec: deps.exec ?? realExec, ...(deps.kill ? { kill: deps.kill } : {}) };
    const stopOutcome = await stopTempSupervisor(name, lifecycleDeps);
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    let liveness: Awaited<ReturnType<typeof tempSupervisorLiveness>> =
      stopOutcome === 'already-stopped' ? 'stopped' : 'unknown';
    // The supervisor normally archives itself. A detached fallback may keep
    // running after SIGTERM, so directory age or a fixed delay is never
    // cleanup authority: poll exact ownership and archive only after a proven
    // stop. Unknown and still-running both fail closed with evidence in place.
    for (let i = 0; i < 50 && existsSync(temporaryDir) && liveness !== 'stopped'; i++) {
      liveness = await tempSupervisorLiveness(temporaryDir, lifecycleDeps);
      if (liveness === 'stopped') break;
      if (i < 49) await sleep(100);
    }
    if (existsSync(temporaryDir) && liveness !== 'stopped')
      throw new Error(
        `temporary role '${name}' supervisor is ${liveness}; refusing to archive live or ambiguous state`);
    const archived = existsSync(temporaryDir)
      ? archiveTempState(name, 'operator-stop', 'retired',
          'operator removal completed after supervisor liveness was proven stopped; evidence preserved')
      : undefined;
    deps.log(`removed temporary role '${name}'`
      + `${archived ? `; evidence archived at ${archived}` : '; supervisor archived its evidence'}`);
    return;
  }
  const role = findRole(cfg, name);
  const generatedSource = provesGeneratedAgentSource(
    agentDir(name), cfg.files[0], role.sourceFile,
  );
  // Unregistering forgets the agent's unique ID; its notification state is retired by it.
  const instance = agentInstance(agentDir(name));
  await deps.backend.uninstall(name);
  rmSync(agentDir(name), { recursive: true, force: true });
  if (generatedSource && existsSync(role.sourceFile)) {
    unlinkSync(role.sourceFile);
    await retireNotificationTarget({kind: 'agent', agentId: name}, undefined, undefined, instance).catch(()=>{});
    deps.log(`removed ${role.sourceFile}`);
  }
  deps.log(`removed '${name}' (its ours identity is left intact)`);
}
