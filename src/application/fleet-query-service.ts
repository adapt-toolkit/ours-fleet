import { nativeTraits } from '../harness/native-traits.js';
import { tempSupervisorLiveness } from '../temp-lifecycle.js';
import { missionView, sessionTarget } from './session-missions.js';
import { getTask } from '../rooms-tasks/task-state.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SupervisorBackend } from '../supervisor/types.js';
import { classifyActivity } from '../session/activity.js';
import { controlRequest } from '../session/control.js';
import { SessionControlError, type SessionSnapshot } from '../session/types.js';
import { readExitRecord, readRestartLedger } from '../runner.js';
import { readDaemonRecoveryStatus } from '../daemon-recovery.js';
import { roleCapabilities, type CapabilityContext } from './capabilities.js';
import { sessionIdentityCid } from '../statuses/status-ledger.js';
import { FleetError, normalizeError } from './errors.js';
import { redactLogLine } from './log-service.js';
import { RoleRepository } from './role-repository.js';
import type { Problem, RoleCapabilities, RoleRecord, RoleStatus } from './types.js';
import { isNativeHidden, isRoleHidden } from '../session-hidden.js';

interface MonitorMarker {
  mode: 'fleet' | 'native' | 'unknown';
  health: 'armed' | 'degraded' | 'failed' | 'unknown';
  updatedAt?: string;
  detail?: string;
  stale: boolean;
}

const clean = (value: string, max = 512) =>
  value.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, max);

const diagnostic = (value: string) => typeof value === 'string' ? clean(redactLogLine(value).text) : '';

function boundedText(path: string, max = 16 * 1024): string | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > max) return undefined;
    return readFileSync(path, 'utf8');
  } catch { return undefined; }
}

function readMonitor(dir: string, now = Date.now()): MonitorMarker {
  const owner = clean(boundedText(join(dir, '.monitor-owner'), 64) ?? '');
  const raw = clean(boundedText(join(dir, '.monitor-status')) ?? '');
  const statAt = (() => {
    try { return lstatSync(join(dir, '.monitor-status')).mtime.toISOString(); } catch { return undefined; }
  })();
  const lower = raw.toLowerCase();
  const health = /fail|error/.test(lower) ? 'failed'
    : /degrad|api error/.test(lower) ? 'degraded'
    : raw ? 'armed' : 'unknown';
  const stale = statAt ? now - Date.parse(statAt) > 60_000 : true;
  return {
    mode: owner === 'fleet' || owner === 'native' ? owner : 'unknown',
    health, updatedAt: statAt, detail: diagnostic(raw) || undefined, stale,
  };
}

function readIsolation(dir: string): { degraded: boolean; detail?: string } {
  const text = boundedText(join(dir, '.isolation-degraded'));
  return text ? { degraded: true, detail: diagnostic(text) } : { degraded: false };
}

function sessionOverall(
  supervisor: RoleStatus['supervisor'], session: RoleStatus['session'],
  restart: RoleStatus['restart'], monitor: RoleStatus['monitor'],
  isolation: RoleStatus['isolation'], problems: Problem[],
): RoleStatus['overall'] {
  if (restart.circuit === 'open' || monitor.health === 'failed' || monitor.health === 'degraded'
      || isolation.degraded
      || problems.some(problem => problem.severity === 'error'
        || problem.source === 'watchdog' || problem.source === 'daemon-recovery')
      || session.readiness === 'failed') return 'attention';
  // A reachable agent session is the user's live interaction surface. Its
  // evidence remains authoritative even when a service manager no longer owns
  // the process (for example, a detached ACP session with an inactive unit).
  if (session.reachability === 'online'
      && (session.readiness === 'running' || session.readiness === 'awaiting_permission'))
    return 'busy';
  // `readiness: idle` alone never justifies `ready`. A steered wake turn is
  // invisible to readiness (FLEET-002), so observed activity outranks it.
  if (session.reachability === 'online' && session.activity.state === 'active') return 'busy';
  if (session.reachability === 'online' && session.readiness === 'idle') return 'ready';
  if (session.reachability === 'offline'
      && (session.evidence === 'authoritative' || supervisor.liveness === 'stopped'))
    return 'offline';
  return 'unknown';
}

export interface FleetQueryOptions {
  nativeParticipants?: () => Promise<Array<{harness: 'claude' | 'codex'; cid: string; name: string; nativeId?: string; generation?: string; lastSeen: number;title?:string;cwd?:string;inputAvailable?:boolean;activity?:'running'|'idle'|'waiting'|'unknown';permissions?:boolean;permissionsObserved?:boolean;interruptAvailable?:boolean;finishAvailable?:boolean;nativeRuntime?:'hosted'|'external';nativeClient?:'terminal'|'claude-app'|'codex-app'}>>;
  repository: RoleRepository;
  supervisor: SupervisorBackend;
  control?: typeof controlRequest;
  capabilityContext?: CapabilityContext;
  /**
   * Watchdog anomalies feeding into Needs Attention: roleId -> worst
   * current finding across all watchdogs. Optional and absent by default so
   * every pre-existing caller (and its tests) is unaffected; runtime.ts wires
   * the real provider, built from watchdog reports on disk.
   */
  watchdogFindings?: () => Map<string, { watchdog: string; status: string; reason: string }>;
}

export class FleetQueryService {
  private readonly control: typeof controlRequest;
  constructor(private readonly options: FleetQueryOptions) {
    this.control = options.control ?? controlRequest;
  }

  async list(includeTemporary = false, strict = false): Promise<Array<{ role: RoleRecord; status: RoleStatus; capabilities: RoleCapabilities }>> {
    // A session removed from Ours (hidden, restorable) is in no list until Restore.
    const roles = (await this.options.repository.list(strict))
      .filter(role => (role.configured && role.lifetime === 'permanent') || (includeTemporary && role.lifetime === 'temporary'))
      .filter(role => !(role.durableSession && isRoleHidden(role.id)));
    const managed = await Promise.all(roles.map(async role => {
      const status = await this.status(role);
      const linked=withMission({role, status}).role;
      return { role:linked, status, capabilities: roleCapabilities(linked, status, this.options.capabilityContext) };
    }));
    const native = includeTemporary ? await this.nativeRows() : [];
    return [...managed, ...native.filter(row => !roles.some(role => role.id === row.role.id)).map(withMission)];
  }

  private async nativeRows() {
    const rows=(await this.options.nativeParticipants?.() ?? []).filter(row=>!(row.nativeId&&isNativeHidden(row.harness,row.nativeId)));
    const labels=rows.map(nativeParticipantLabel);
    return rows.map((row,index)=>nativeParticipantView(row,labels.filter(label=>label===labels[index]).length>1 ? `${labels[index]} · ${row.name.slice(-6)}` : labels[index]));
  }

  async detail(id: string): Promise<{ role: RoleRecord; status: RoleStatus; capabilities: RoleCapabilities }> {
    const role = await this.options.repository.get(id);
    if (!role) {
      const native = (await this.nativeRows()).find(row => row.role.id === id);
      if (native) return withMission(native);
    }
    if (!role) throw new FleetError('role_not_found', `no such role '${id}'`, { provesOffline: false });
    const status = await this.status(role);
    const linked=withMission({role, status}).role;
    return {role:linked,status,capabilities:roleCapabilities(linked,status,this.options.capabilityContext)};
  }

  async status(role: RoleRecord): Promise<RoleStatus> {
    const observedAt = new Date().toISOString();
    const dir = this.options.repository.stateDir(role);
    // App sessions keep their identity but register a temporary worker. The permanent
    // backend would report it stopped, allowing Remove to hide a live session.
    const live = await (role.durableSession && dir
      ? tempSupervisorLiveness(dir).then(state => ({ state, detail: `session supervisor ${state}` }))
      : this.options.supervisor.liveness(role.id))
      .catch(error => ({ state: 'unknown' as const, detail: (error as Error).message }));
    const restart = dir ? readRestartLedger(dir) : {
      circuit: 'closed' as const, consecutiveImmediateFailures: 0, nextDelayMs: 0,
      lastReason: '', openedAt: undefined,
    };
    const monitor = dir ? readMonitor(dir) : {
      mode: 'unknown' as const, health: 'unknown' as const, stale: true,
    };
    const isolation = dir ? readIsolation(dir) : { degraded: false };
    const lastExit = dir ? readExitRecord(join(dir, '.exit-status')) ?? undefined : undefined;
    const session = await this.session(role, dir, live.state);
    const problems = [...role.problems];
    const recovery = dir ? readDaemonRecoveryStatus(dir) : undefined;
    if (recovery && recovery.state !== 'recovered') {
      const paths = (['agent', 'owner'] as const)
        .filter(name => recovery.paths[name].state !== 'recovered')
        .map(name => `${name}:${recovery.paths[name].state}`);
      problems.push({
        code: 'daemon_recovery', severity: 'warning', source: 'daemon-recovery',
        detail: `${recovery.state}; ${paths.join(', ') || 'no degraded path'}; epoch ${recovery.epoch || 'unavailable'}`,
      });
    }
    if (live.state === 'running' && session.reachability !== 'online')
      problems.push({
        code: 'supervisor_session_disagreement', severity: 'warning',
        detail: 'supervisor is live but the session is not reachable',
      });
    if (role.lifetime === 'permanent' && live.state === 'stopped'
        && session.reachability === 'online')
      problems.push({
        code: 'session_supervisor_disagreement', severity: 'warning',
        detail: 'session is live while its permanent supervisor service is inactive',
      });
    const watchdogFinding = this.options.watchdogFindings?.().get(role.id);
    if (watchdogFinding)
      problems.push({
        code: 'watchdog_finding', severity: 'warning',
        detail: `${watchdogFinding.watchdog}: ${watchdogFinding.status} — ${watchdogFinding.reason}`,
        source: 'watchdog',
      });
    const supervisor = {
      backend: this.options.supervisor.id, liveness: live.state,
      nativeState: diagnostic(live.detail).split(/\s/)[0], detail: diagnostic(live.detail),
    };
    // The agent's own identity: the author of its statuses, independent of any owner channel.
    const identityCid = dir ? sessionIdentityCid(dir) : undefined;
    return {
      roleId: role.id, observedAt, ...(identityCid ? { identityCid } : {}),
      overall: sessionOverall(supervisor, session, restart, monitor, isolation, problems),
      supervisor, session,
      restart: {
        circuit: restart.circuit,
        ...('startupFailure' in restart && restart.startupFailure ?
          {startupFailure:restart.startupFailure, updatedAt:restart.updatedAt}:{}),
        consecutiveImmediateFailures: restart.consecutiveImmediateFailures,
        nextDelayMs: restart.nextDelayMs,
        lastReason: restart.lastReason ? diagnostic(restart.lastReason) : undefined,
        openedAt: restart.openedAt,
      },
      monitor, isolation,
      lastExit: lastExit && { ...lastExit, detail: diagnostic(lastExit.detail) },
      problems: problems.map(problem => ({ ...problem, detail: diagnostic(problem.detail) })),
    };
  }

  private async session(
    role: RoleRecord, dir: string | undefined, supervisor: 'running' | 'stopped' | 'unknown',
  ): Promise<RoleStatus['session']> {
    const intended = role.configuredBackend;
    if (intended) return observeManagedSession(dir, intended, this.control);
    return {
      backend: 'unknown', reachability: supervisor === 'stopped' ? 'offline' : 'unknown',
      readiness: 'unknown', evidence: 'inferred',
      activity: { state: 'unobservable' },
    };
  }
}


// The CLI, App and administrative MCP view share one control snapshot
// projection. A transport failure cannot supply a turn readiness value.
export async function observeManagedSession(
  dir: string | undefined, intended: NonNullable<RoleRecord['configuredBackend']>, control = controlRequest,
): Promise<RoleStatus['session']> {
  try {
    if (!dir) throw new SessionControlError('control-unavailable', 'Missing control directory');
    const response = await control(dir, { command: 'snapshot' }, 2_000);
    if (!response.ok) throw new SessionControlError(response.kind ?? 'backend', response.error ?? 'snapshot failed');
    const snapshot = response.result as SessionSnapshot & {
      protocolVersion?: number; features?: string[];
      ownerChannelCid?: string;
    };
    if (!snapshot || typeof snapshot.alive !== 'boolean')
      throw new SessionControlError('backend', 'Malformed session snapshot');
    if (snapshot.backend !== intended)
      throw new SessionControlError('backend',
        `live session reports backend '${String(snapshot.backend)}', expected '${intended}'`);
    return {
      backend: intended, reachability: snapshot.alive ? 'online' : 'offline',
      readiness: snapshot.readiness, evidence: 'authoritative',
      alive: snapshot.alive, launchModel: snapshot.launchModel, activePromptSource: snapshot.activePromptSource,
      ...(typeof snapshot.ownerChannelCid === 'string' && OURS_ADDRESS.test(snapshot.ownerChannelCid)
        ? { ownerChannelCid: canonicalAddress(snapshot.ownerChannelCid) } : {}),
      sessionId: snapshot.sessionId, lastError: snapshot.lastError ? diagnostic(snapshot.lastError) : undefined,
      pendingPermissionId: snapshot.pendingPermissionId,
      protocolVersion: snapshot.protocolVersion, features: snapshot.features,
      generation:snapshot.generation,confirmed:snapshot.confirmed,runningHarness:snapshot.runningHarness,
      runtimeModel: snapshot.runtimeModel, reasoningEffort: snapshot.reasoningEffort,
      permissionMode: snapshot.permissionMode,
      activity: classifyActivity(snapshot.activity),
    };
  } catch (error) {
    const failure = error instanceof SessionControlError ? error.kind : 'backend';
    const offline = failure === 'offline';
    return {
      backend: intended,
      reachability: offline ? 'offline'
        : failure === 'control-unavailable' ? 'unavailable' : 'unknown',
      readiness: 'unknown',
      evidence: 'authoritative', errorCode: normalizeError(error).code,
      lastError: {
        offline: 'Session is offline.',
        'control-unavailable': 'Session control unavailable. Liveness is unknown.',
        timeout: 'Session did not answer in time. Liveness is unknown.',
        rejected: 'Session rejected the status request.',
        backend: 'Session transport or backend mismatch.',
      }[failure],
      activity: { state: 'unobservable' },
    };
  }
}

// The App shows the harness (Claude Code, Codex) from config.harness, so the name carries only the session.
function nativeParticipantLabel(row:{harness:string;title?:string;cwd?:string}) {
  return row.title?.trim()?clean(row.title,160):row.cwd?clean(basename(row.cwd),160):'Terminal session';
}
function nativeParticipantView(row: {harness: 'claude' | 'codex'; cid: string; name: string; nativeId?: string; generation?: string; lastSeen: number;title?:string;cwd?:string;inputAvailable?:boolean;activity?:'running'|'idle'|'waiting'|'unknown';permissions?:boolean;permissionsObserved?:boolean;interruptAvailable?:boolean;finishAvailable?:boolean;nativeRuntime?:'hosted'|'external';nativeClient?:'terminal'|'claude-app'|'codex-app'},label:string): {role: RoleRecord; status: RoleStatus; capabilities: RoleCapabilities} {
  return {
    role: {id: row.name, lifetime: 'temporary', configured: false, stateHealth: 'present',
      config:{name:label,harness:nativeTraits[row.harness].roleHarness,session:nativeTraits[row.harness].backend,identity:row.name,cwd:row.cwd,mission:'Independent terminal session; Ours correspondence'},
      detectedBackend: 'none', compatibility: {compatible: true}, problems: [],
      nativeParticipation: {harness: row.harness, cid: row.cid, ...(row.generation?{generation:row.generation}:{}), ...(row.nativeId ? {nativeId: row.nativeId} : {})},
      nativeRuntime: row.nativeRuntime ?? 'external', ...(row.nativeClient ? {nativeClient: row.nativeClient} : {})},
    // The App ties feed statuses, session badges and Ask agent to an agent by this CID (the statuses' author CID).
    status: {roleId: row.name, observedAt: new Date(row.lastSeen).toISOString(), ...(row.cid?{identityCid: row.cid}:{}),
      overall: row.activity === 'running' ? 'busy' : row.activity === 'waiting' ? 'attention' : row.activity === 'idle' ? 'ready' : 'unknown',
      supervisor: {backend: 'none', liveness: 'unknown', detail: 'Independently launched native session'},
      // Only the session plugin's own turn reports set readiness and activity; anything else stays unknown.
      session: {backend: 'unknown', reachability: 'online',
        readiness: row.activity === 'running' ? 'running' : row.activity === 'waiting' ? 'awaiting_permission' : row.activity === 'idle' ? 'idle' : 'unknown',
        evidence: 'authoritative', activity: {state: row.activity === 'running' || row.activity === 'waiting' ? 'active' : row.activity === 'idle' ? 'quiet' : 'unobservable'}},
      restart: {circuit: 'closed', consecutiveImmediateFailures: 0, nextDelayMs: 0},
      monitor: {mode: 'native', health: 'armed', stale: false}, isolation: {degraded: false}, problems: []},
    capabilities: {protocolVersion: 1, inventory: true, status: true,
      output: {recent: true, stream: true, structured: true, replayCursor: true},
      input: {text: row.inputAvailable ?? true, interrupt: row.interruptAvailable ?? false, steering: false}, permissions: {observe: !!(row.permissions || row.permissionsObserved), respond: !!row.permissions},
      // Finish keeps the session (identity, history); Start of an inactive session is its resume (catalogue rows).
      lifecycle: {start: false, stop: row.finishAvailable ?? false, restartResume: false, restartFresh: false, remove: false},
      logs: {tail: false, follow: false, cursor: false}},
  };
}

/**
 * A member its mission created keeps its fixed taskId. Any other session or agent is in a mission only through a
 * confirmed attachment; a failed or unsettled one never lists it there.
 */
function withMission<T extends { role: RoleRecord; status: RoleStatus }>(row: T): T {
  if (row.role.taskId) return { ...row, role: { ...row.role, missionOwned: true } };
  try {
    const view = missionView(row.role.id, taskId => { try { return getTask(taskId).state; } catch { return undefined; } }, sessionTarget(row));
    return Object.keys(view).length ? { ...row, role: { ...row.role, ...view } } : row;
  } catch { return row; } // an unreadable link cannot place a session in a mission
}
