import { agentId } from './fixtures/agent-id.mjs';
import {bindAssistantSession} from '../src/assistant-chat/session-binding.js';
import {applyRole} from '../src/ops.js';
import {loadConfig} from '../src/config.js';
import { createHash, randomUUID } from 'node:crypto';
import * as sdkClient from '@ours.network/sdk/client';
import { acquireSelectedDaemonHealth } from '../src/daemon-recovery.js';
import { writeManagedRecovery, readManagedRecovery } from '../src/managed-recovery.js';
import { gatewayFixture } from './gateway-fixture.js';
import { controlRequest } from '../src/session/control.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import {
  runOnce, runTemp, runSupervised, reserveLaunchSlot, readExitRecord,
  readRestartLedger, resetRestartLedger, writeRestartLedger, backoffFor, loadTempRole,
  RESTART_FAIL_THRESHOLD, RUN_MARKER_FILE,
  TEMP_IDENTITY_CLOSE_DEBOUNCE_MS, TEMP_IDENTITY_POLL_MS,
  isRecoverableTempStartupCancellation, managedFleetProxyEnv, harnessChildEnv,
  SUPERVISOR_RECYCLE_REQUIRED, SupervisorRecycleRequiredError,
  type AttemptResult, type RunnerDeps,
} from '../src/runner.js';
import {
  ACP_CANCEL_DEADLINE_EXCEEDED, classifyChildExit, classifyShellStatus, turnResult,
  type ExitRecord, type SessionHandle, type TurnResult,
} from '../src/session/types.js';
import { registerAdapter, getAdapter } from '../src/harness/registry.js';
import { agentDir, stateRoot } from '../src/paths.js';
import { fakeAdapter } from './registry.test.js';
import type { Exec } from '../src/exec.js';
import type { HarnessAdapter } from '../src/harness/types.js';
import { formatNotificationLine, type MonitorOpts } from '../src/monitor.js';
import {
  OwnerBinderConflictError, OwnerBinderHandoffTimeoutError,
} from '../src/owner-channel/binder.js';
import { DURABLE_SESSION_FILE, TEMP_STOP_REQUEST_FILE, prepareTempSupervisor } from '../src/temp-lifecycle.js';
import type { ResolvedRole } from '../src/config.js';
import { AcpSession } from '../src/session/acp.js';
import { ReminderStore } from '../src/reminders/store.js';
import { AntsManager } from '../src/ants/manager.js';
import type { ReminderToolBackend } from '../src/reminders/tools.js';
import { writeV2Fixture } from './v2-fixture.js';
import { findStatus, publishStatus } from '../src/statuses/status-store.js';

vi.mock('@ours.network/sdk/client', async importOriginal => {
  const actual = await importOriginal<typeof import('@ours.network/sdk/client')>();
  return { ...actual, attachOursClient: vi.fn(actual.attachOursClient) };
});

vi.mock('../src/agent-ours/service.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/agent-ours/service.js')>(),
  prepareManagedAgent: async () => ({
    descriptor: '/test/managed-descriptor.json', privatePaths: [],
    runtime: { snapshot: { cid: agentId('T') + '@' + 'a'.repeat(64) }, agentName: 'T', startHarness: async (start: () => Promise<unknown>) => start(), admit: async () => () => {} },
    close: async () => {},
  }),
  releaseManagedAgent: async () => {},
  preparePermanentAssignment: async () => 'verified',
}));

const ownerAddress = `${agentId('owner')}@${'a'.repeat(64)}`;

let dir: string;
let savedProfile: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ours-fleet-run-'));
  process.env.OURS_FLEET_HOME = dir;
  savedProfile = process.env.OURS_CONFIG;
  process.env.OURS_CONFIG = gatewayFixture(dir).env.OURS_CONFIG;
  registerAdapter(fakeAdapter);
});
afterEach(() => {
  delete process.env.OURS_FLEET_HOME;
  if (savedProfile === undefined) delete process.env.OURS_CONFIG;
  else process.env.OURS_CONFIG = savedProfile;
  rmSync(dir, { recursive: true, force: true });
});

/** Records the monitor lifecycle the runner drives, and proves prime happens
 *  before the agent session is created. */
function monitorRecorder(sessionCreated: () => boolean) {
  const rec = {
    constructed: 0,
    primedBeforeSession: null as boolean | null,
    resetCursor: null as boolean | null,
    ranPid: null as number | null,
    stopped: false,
    env: null as NodeJS.ProcessEnv | null,
  };
  const createMonitor = (opts: MonitorOpts) => {
    rec.constructed++;
    rec.env = opts.deps.env;
    return {
      prime: async options => {
        rec.primedBeforeSession = !sessionCreated();
        rec.resetCursor = options?.resetCursor ?? false;
      },
      run: async (pid: number) => { rec.ranPid = pid; },
      stop: () => { rec.stopped = true; },
    };
  };
  return { rec, createMonitor };
}

/** Fake agent session that dies after `lifeChecks` liveness polls and writes
 * `.exit-status` at the moment of death. */
function seedBoundSession(d:string) {
  writeFileSync(join(d,'.acp-session-id'),'existing-acp-session');
  bindAssistantSession(d,{harness:'fake',session:'acp'},'ready');
}

function fakeWorld(opts: { exitCode?: string; lifeChecks?: number; exitDelayMs?: number; exitFile?: string; rawExitRecord?: string; exitResult?: ExitRecord | null; bwrap?: 'ok' | 'missing'; cpuDelegated?: boolean; legacyExitFile?: boolean; sessionGone?: boolean; recoveryGate?: Promise<void> } = {}) {
  const paneCommands: string[] = [];
  const recoveryPrompts: string[] = [];
  const submittedPrompts: string[] = [];
  const managedRecoveries: string[] = [];
  const starts: Array<{ mode: 'fresh' | 'resume'; argv: string[]; env: Record<string, string> }> = [];
  let clock = 0;
  let checks = 0;
  let sessionCreated = false;
  const exec: Exec = async (cmd, args) => {
    if (cmd === 'bwrap') return { stdout: 'bubblewrap 0.11.1\n', stderr: '', code: opts.bwrap === 'missing' ? 127 : 0 };
    return { stdout: '', stderr: '', code: 0 };
  };
  const { rec, createMonitor } = monitorRecorder(() => sessionCreated);
  const deps = {
    identityProbeDeps: { attachClient: async () => ({
      identities: async () => (await (await deps.fetch('http://fixture/identities')).json()).identities,
      close: async () => {},
    }) },
    prepareAgentOurs: async () => ({
      descriptor: '/test/managed-descriptor.json', privatePaths: [],
      runtime: { snapshot: { cid: agentId('T') + '@' + 'a'.repeat(64) }, agentName: 'T', startHarness: async (start: () => Promise<unknown>) => start(), admit: async () => { managedRecoveries.push('verify'); await opts.recoveryGate; return () => {}; } },
      close: async () => {},
    }) as unknown as Awaited<ReturnType<RunnerDeps['prepareAgentOurs']>>,
    releaseAgentOurs: async () => {},
    exec,
    cpuDelegated: () => opts.cpuDelegated ?? true,
    probeGeneration: async () => ({ state: 'ready' as const, generation: {
      bootId: 'test-boot', pid: 1, startedAt: 1, stateDir: dir,
    } }),
    isAlive: () => {
      checks++;
      if (checks >= (opts.lifeChecks ?? 2)) {
        if (opts.exitFile) writeFileSync(opts.exitFile, opts.rawExitRecord ?? (opts.legacyExitFile
          ? (opts.exitCode ?? '0') + '\n'                       // pre-upgrade `echo $?`
          : JSON.stringify({ version: 1, backend: 'acp', status: Number(opts.exitCode ?? '0') })));
        return false;
      }
      return true;
    },
    sleep: async (ms: number) => { clock += opts.exitDelayMs ?? ms; },
    now: () => clock,
    log: () => {},
    fetch: async () => ({ status: 200, ok: true, json: async () => ({ cursor: 0, events: [] }) }),
    createMonitor,
    startAgentSession: async (_adapter: unknown, options: { mode: 'fresh' | 'resume'; launch: { argv: string[]; env: Record<string, string> } }) => {
      sessionCreated = true;
      const state=(options as {stateDir?:string}).stateDir;
      if(state && options.mode==='fresh')writeFileSync(join(state,'.acp-session-id'),randomUUID());
      paneCommands.push(options.launch.argv.join(' '));
      starts.push({ mode: options.mode, argv: options.launch.argv, env: options.launch.env });
      let closed = false;
      let seq = 0;
      const conversationListeners = new Set<(event: any) => void>();
      const emit = (event: any) => conversationListeners.forEach(listener => listener({
        schemaVersion: 1, roleId: 'A', eventId: `event-${++seq}`, seq,
        at: '2026-08-30T00:00:00Z', sessionGeneration: 'fake-generation', ...event,
      }));
      return {
        backend: 'acp' as const,
        pid: 4242,
        isAlive: () => {
          if (closed) return false;
          checks++;
          return checks < (opts.lifeChecks ?? 2);
        },
        snapshot: () => ({ backend: 'acp' as const, alive: !closed, readiness: 'idle' as const }),
        queuePrompt: async (text: string) => {
          submittedPrompts.push(text);
          const promptId = text.includes('[fleet-recovery]') ? `recovery-${seq}` : 'fake-prompt';
          if (text.includes('[fleet-recovery]')) {
            recoveryPrompts.push(text);
            await opts.recoveryGate;
            emit({ kind: 'prompt.admitted', promptId, payload: { queuedBehind: 0 } });
            for (const [toolCallId, title, rawInput] of [
              ['choose', 'choose_identity', { name: 'A', force: false }],
              ['current', 'current_identity', {}],
              ['messages', 'get_messages', {}],
            ] as const) emit({
              kind: 'tool.upsert', promptId, toolCallId,
              payload: { toolCallId, snapshot: true, title, status: 'completed',
                rawInput: { json: rawInput, bytes: 2 } },
            });
            emit({ kind: 'turn.completed', promptId, payload: { outcome: 'completed' } });
          }
          return {
            promptId, queuedBehind: 0,
            completion: Promise.resolve(turnResult(true, 'completed')),
          };
        },
        submitPrompt: async (text: string) => { submittedPrompts.push(text); return turnResult(true, 'completed'); },
        interrupt: async () => ({ state: 'settled' as const }),
        respondPermission: () => true,
        eventsSince: () => [],
        subscribe: () => () => {},
        subscribeConversation: (listener: (event: any) => void) => {
          conversationListeners.add(listener); return () => conversationListeners.delete(listener);
        },
        setControllerAttached: () => {},
        exitResult: () => Object.prototype.hasOwnProperty.call(opts, 'exitResult')
          ? opts.exitResult!
          : opts.sessionGone
            ? { version: 1 as const, class: 'session-destroyed' as const,
                detail: 'session no longer exists' }
            : opts.rawExitRecord === ACP_CANCEL_DEADLINE_EXCEEDED
              ? { version: 1 as const, class: 'cancelled' as const,
                  detail: ACP_CANCEL_DEADLINE_EXCEEDED }
              : classifyShellStatus(Number(opts.exitCode ?? 0)),
        close: async () => { closed = true; },
      };
    },
  };
  return { deps, paneCommands, starts, monitor: rec, recoveryPrompts, managedRecoveries, submittedPrompts };
}

const writeCfg = (roles: Record<string, object>) =>
  writeV2Fixture(join(dir, 'fleet.yaml'), { roles });

describe('runner model chain', () => {
  it.each(['primary', 'manual', 'no-chain'])('honours the configured chain across resume (%s)', async selected => {
    const model_chain = selected === 'no-chain' ? undefined : ['primary', 'backup'];
    writeCfg({ A: { harness: 'fake', model: 'primary', model_chain, monitor: { turn_fail_threshold: 1 } } });
    const state = agentDir('A');
    mkdirSync(state, { recursive: true });
    const first = fakeWorld();
    const start = first.deps.startAgentSession;
    first.deps.startAgentSession = async (...args) => {
      const session = await start(...args);
      const snapshot = session.snapshot;
      session.snapshot = () => ({ ...snapshot(), runtimeModel: { value: selected === 'manual' ? selected : 'primary' } });
      let failure: (event: unknown) => void = () => {};
      session.subscribe = listener => { failure = listener; return () => {}; };
      const queue = session.queuePrompt;
      session.queuePrompt = async text => {
        failure({ kind: 'error', text: 'HTTP 429 quota exceeded' });
        return queue(text);
      };
      return session;
    };
    const result = await runOnce('A', {}, first.deps);
    expect(result.modelRecovery).toBe(selected === 'primary' ? 'advance' : undefined);
    const second = fakeWorld();
    const resumed = vi.fn(second.deps.startAgentSession);
    await runOnce('A', {}, { ...second.deps, startAgentSession: resumed });
    expect(resumed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      mode: 'resume', requireResume: true,
      role: expect.objectContaining({ model: selected === 'primary' ? 'backup' : 'primary' }),
    }));
  });
});

describe('managed fleet child environment', () => {
  it('retires a layout worker through one terminal runtime close', async () => {
    const name = 'LayoutWorker', d = agentDir(name, true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, harness: 'fake', session: 'acp', identity: name, sourceFile: '(temp)' }));
    const { deps } = fakeWorld({ lifeChecks: 100 });
    const prepare = deps.prepareAgentOurs, start = deps.startAgentSession, sleep = deps.sleep;
    const closed: boolean[] = [];
    let handler: any;
    deps.prepareAgentOurs = async () => {
      const service = await prepare();
      Object.assign(service.runtime, { snapshot: { instance: 'launch', cid: agentId('T') + '@' + 'a'.repeat(64) } });
      service.close = async terminal => { closed.push(terminal); if (closed.length > 1) throw Error('double close'); };
      return service;
    };
    deps.startAgentSession = async (...args) => {
      const session = await start(...args), snapshot = session.snapshot;
      session.snapshot = () => ({ ...snapshot(), sessionId: 'layout-session' });
      return session;
    };
    let retired = false;
    deps.sleep = async ms => {
      await sleep(ms);
      if (handler && !retired) {
        retired = true;
        const instance = await handler({ action: 'inspect' });
        await handler({ action: 'retire', instance });
      }
    };
    const result = await runOnce(name, { temp: true }, { ...deps, createControlServer: () => ({
      start: async () => {}, close: async () => {}, setFleetSpawner: () => {}, setFleetAuditor: () => {},
      setOwnerChannel: () => {}, setConfigReloader: () => {}, setLoopManager: () => {},
      setLayoutControl: value => { handler = value; },
    }) });
    expect(retired).toBe(true); expect(closed).toEqual([true]);
    expect(result.retirementReason).toBe('operator-stop');
  });
  it('does not register fleet lifecycle spawning for a room member', async () => {
    const name = 'RoomMember';
    const d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name, harness: 'fake', session: 'acp', identity: name, sourceFile: '(temp)',
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' },
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64), identity_name: name,
        invite_id: 'invite-1', invite: 'secret', role: 'LocalCoordinator',
        task: 'Coordinate.', owner_seat_cid: null,
      },
    }));
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const registered: unknown[] = [];
    await runOnce(name, { temp: true }, { ...deps, createControlServer: () => ({
      start: async () => {}, close: async () => {},
      setFleetSpawner: value => { registered.push(value); }, setFleetAuditor: () => {},
      setOwnerChannel: () => {}, setConfigReloader: () => {}, setLoopManager: () => {},
    }) });
    expect(registered).toEqual([]);
  });

  it('directs legacy Coordinator spawn RPC callers to authenticated mission tools', async () => {
    writeCfg({ Coordinator: { harness: 'fake', session: 'acp' } });
    const d = agentDir('Coordinator'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const registered: unknown[] = [];
    await runOnce('Coordinator', {}, { ...deps, createControlServer: () => ({
      start: async () => {}, close: async () => {},
      setFleetSpawner: value => { registered.push(value); }, setFleetAuditor: () => {},
      setOwnerChannel: () => {}, setConfigReloader: () => {}, setLoopManager: () => {},
    }) });
    expect(registered).toHaveLength(1); expect(registered[0]).toBeTypeOf('function');
    const spawn=registered[0] as (input:unknown)=>Promise<unknown>;
    await expect(spawn({name:'Other',surface:'cli'})).rejects.toThrow('authenticated Fleet mission tools');
  });

  it('installs a durable local auditor before control startup for a no-owner temporary watchdog role', async () => {
    const name = 'Watchdog-fleet-health';
    const d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name, harness: 'fake', session: 'acp', identity: name, sourceFile: '(temp)',
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' },
    }));
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    let auditor: any;
    await runOnce(name, { temp: true }, { ...deps, createControlServer: () => ({
      start: async () => {
        expect(auditor).toBeDefined();
        const begun = await auditor.begin('11111111-1111-4111-8111-111111111111',
          ['status', '--token', 'private']);
        await auditor.finish({ correlationId: begun.correlationId,
          class: 'success', effect: 'completed', exitCode: 0 });
      },
      close: async () => {}, setFleetSpawner: () => {},
      setFleetAuditor: value => { auditor = value; }, setOwnerChannel: () => {},
      setConfigReloader: () => {}, setLoopManager: () => {},
    }) });
    const ledger = JSON.parse(readFileSync(join(d, '.fleet-command-audit.json'), 'utf8'));
    expect(ledger.attempts).toHaveLength(1);
    expect(ledger.attempts[0]).toMatchObject({ caller: name, invocation: 'delivered',
      classification: { route: 'supervisor-proxy/read-only', decision: 'allow' },
      argv: ['status', '--token', '[REDACTED:value]'],
      outcome: { class: 'success', effect: 'completed', delivery: 'delivered' } });
  });

  it('closes the child and never starts control when the local audit ledger is invalid', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.fleet-command-audit.json'), '{"version":2,"attempts":[]}\n');
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const startSession = deps.startAgentSession;
    const closed = vi.fn();
    deps.startAgentSession = async (...args: Parameters<typeof startSession>) => {
      const session = await startSession(...args);
      const close = session.close.bind(session);
      session.close = async () => { closed(); await close(); };
      return session;
    };
    const controlStarted = vi.fn();
    await expect(runOnce('A', {}, { ...deps, createControlServer: () => ({
      start: async () => { controlStarted(); }, close: async () => {}, setFleetSpawner: () => {},
      setFleetAuditor: () => {}, setOwnerChannel: () => {}, setConfigReloader: () => {},
      setLoopManager: () => {},
    }) })).rejects.toThrow(/invalid fleet command audit ledger/);
    expect(closed).toHaveBeenCalledOnce();
    expect(controlStarted).not.toHaveBeenCalled();
  });

  it('starts recovered prompts only after the control socket, auditor and spawner are live', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const order: string[] = [];
    const startSession = deps.startAgentSession;
    deps.startAgentSession = async (...args: Parameters<typeof startSession>) => {
      expect(args[1]).toMatchObject({ deferRecoveredPrompts: true });
      const session = await startSession(...args);
      const queue = session.queuePrompt!.bind(session);
      session.activateRecoveredPrompts = () => { order.push('activate'); };
      session.queuePrompt = async (...prompt: Parameters<typeof queue>) => {
        order.push(`prompt:${prompt[1]?.origin?.kind ?? 'none'}`);
        return queue(...prompt);
      };
      return session;
    };
    await runOnce('A', {}, { ...deps, createControlServer: () => ({
      start: async () => { order.push('control-start'); }, close: async () => {},
      setFleetSpawner: () => { order.push('spawner'); },
      setFleetAuditor: () => { order.push('auditor'); }, setOwnerChannel: () => {},
      setConfigReloader: () => {}, setLoopManager: () => {},
    }) });
    expect(order.slice(0, 5)).toEqual(['auditor', 'control-start', 'spawner', 'activate', 'prompt:startup']);
    expect(order.filter(step => step === 'activate')).toHaveLength(1);
  });

  it('records the statuses its bound identity authored in its own conversation, and only those', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp' } });
    const d = agentDir('A'); mkdirSync(join(d, '.ours-bridge'), { recursive: true });
    const CID = `${agentId('A')}@${'c'.repeat(64)}`;
    writeFileSync(join(d, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
    const own = publishStatus({ identityCid: CID, role: 'A' }, { kind: 'update', title: 'Mine', body: '' }).status;
    publishStatus({ identityCid: `${agentId('B')}@${'e'.repeat(64)}`, role: 'B' }, { kind: 'update', title: 'Not mine', body: '' });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const recorded: Array<[string, string]> = [];
    const startSession = deps.startAgentSession;
    deps.startAgentSession = async (...args: Parameters<typeof startSession>) => {
      const session: any = await startSession(...args);
      session.recordStatusNotices = (entries: Array<{ kind: string; notice: { statusId: string } }>) => {
        for (const entry of entries) recorded.push([entry.kind, entry.notice.statusId]);
        return entries.length;
      };
      return session;
    };
    await runOnce('A', {}, deps);
    expect(recorded[0]).toEqual(['status.published', own.status_id]);
    expect(new Set(recorded.map(([, id]) => id))).toEqual(new Set([own.status_id]));
  });

  it('projects its own harness permission requests, with its task binding, into permission statuses', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp' } });
    const d = agentDir('A'); mkdirSync(join(d, '.ours-bridge'), { recursive: true });
    const CID = `${agentId('A')}@${'c'.repeat(64)}`;
    writeFileSync(join(d, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: CID }));
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const generation = '2b5f0c7e-1d1a-4e8b-9f3c-6a7d8e9f0a1b', permissionId = '9c1e4f2a-3b5d-4c6e-8f7a-1b2c3d4e5f60';
    const startSession = deps.startAgentSession;
    deps.startAgentSession = async (...args: Parameters<typeof startSession>) => {
      const session: any = await startSession(...args);
      const listeners = new Set<(event: any) => void>();
      session.conversationSnapshot = () => ({ sessionGeneration: generation });
      session.subscribeConversation = (listener: (event: any) => void) => {
        listeners.add(listener);
        if (listeners.size === 1) queueMicrotask(() => { for (const fn of listeners) fn({ schemaVersion: 1, roleId: 'A', eventId: 'e1', seq: 1,
          at: '2026-12-03T10:00:00.000Z', sessionGeneration: generation, kind: 'permission.requested', permissionId,
          payload: { title: 'Run npm test', options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }] } }); });
        return () => listeners.delete(listener);
      };
      return session;
    };
    await runOnce('A', {}, deps);
    expect(findStatus(`permission:${CID}:${generation}:${permissionId}`)).toMatchObject({
      kind: 'permission', title: 'Run npm test', author: { identity_cid: CID, role: 'A' }, state: 'active',
      permission: { options: [{ option_id: 'allow_once', name: 'Allow once' }] } });
  });

  it('leaves recovered prompts unstarted when a stop arrives while control is starting', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const activated = vi.fn();
    let stopping = false;
    const startSession = deps.startAgentSession;
    deps.startAgentSession = async (...args: Parameters<typeof startSession>) => {
      const session = await startSession(...args);
      session.activateRecoveredPrompts = activated;
      return session;
    };
    await runOnce('A', {}, { ...deps, shouldStop: () => stopping, createControlServer: () => ({
      start: async () => { stopping = true; }, close: async () => {},
      setFleetSpawner: () => {}, setFleetAuditor: () => {}, setOwnerChannel: () => {},
      setConfigReloader: () => {}, setLoopManager: () => {},
    }) });
    expect(activated).not.toHaveBeenCalled();
  });

  it('never activates recovered prompts when the control socket fails to listen', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const activated = vi.fn();
    const closed = vi.fn();
    const startSession = deps.startAgentSession;
    deps.startAgentSession = async (...args: Parameters<typeof startSession>) => {
      const session = await startSession(...args);
      const close = session.close.bind(session);
      session.activateRecoveredPrompts = activated;
      session.close = async () => { closed(); await close(); };
      return session;
    };
    await expect(runOnce('A', {}, { ...deps, createControlServer: () => ({
      start: async () => { throw new Error('listen EADDRINUSE'); }, close: async () => {},
      setFleetSpawner: () => {}, setFleetAuditor: () => {}, setOwnerChannel: () => {},
      setConfigReloader: () => {}, setLoopManager: () => {},
    }) })).rejects.toThrow(/EADDRINUSE/);
    expect(activated).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledOnce();
  });

  it('installs the owner-backed auditor before control startup and never swaps it', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp',
      owner_channel: { identity: 'A-owner', owners: [ownerAddress] } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    let ownerStarted = false;
    const begin = vi.fn(async () => {
      expect(ownerStarted).toBe(false);
      return { correlationId: 'owner-correlation', invocation: 'delivered' } as any;
    });
    deps.createOwnerChannel = () => ({
      start: async () => { ownerStarted = true; }, drain: async () => {}, close: async () => {},
      manage: async () => { throw new Error('not used'); }, beginFleetCommandAudit: begin,
      finishFleetCommandAudit: async () => ({}) as any,
    });
    let auditor: any;
    let registrations = 0;
    await runOnce('A', {}, { ...deps, createControlServer: () => ({
      start: async () => {
        expect(auditor).toBeDefined();
        await auditor.begin('22222222-2222-4222-8222-222222222222', ['status']);
      },
      close: async () => {}, setFleetSpawner: () => {},
      setFleetAuditor: value => { auditor = value; registrations++; },
      setOwnerChannel: () => {}, setConfigReloader: () => {}, setLoopManager: () => {},
    }) });
    expect(begin).toHaveBeenCalledOnce();
    expect(ownerStarted).toBe(true);
    expect(registrations).toBe(1);
  });

  it('lets a registered session adapter protect runtime paths without taking over Fleet routing or model selection', () => {
    const harness = 'additional-runtime';
    const role = { name: 'Worker', harness, session: 'acp', model: 'selected',
      env: { EXE: '/requested/binary', EXTRA: 'role' } } as ResolvedRole;
    const launch = { EXE: '/adapter/proxy', EXTRA: 'launch', MODEL: 'selected' };
    registerAdapter({
      ...fakeAdapter, id: harness,
      agentSession: {
        ...fakeAdapter.agentSession,
        modelEnvironmentVariable: () => 'MODEL',
        protectedLaunchEnvironment(resolved, prepared) {
          return { EXE: prepared.EXE, REAL: resolved.env!.EXE, OURS_AUTOSTART: '0',
            OURS_FLEET_PROXY_STATE_DIR: 'wrong', OURS_FLEET_PROXY_CALLER: 'wrong' };
        },
      },
    });
    const child = harnessChildEnv(role, launch, '/worker');
    expect(child).toMatchObject({ EXE: '/adapter/proxy', REAL: '/requested/binary',
      EXTRA: 'role', MODEL: 'selected', OURS_FLEET_PROXY_STATE_DIR: '/worker', OURS_FLEET_PROXY_CALLER: 'Worker' });
    expect(child).not.toHaveProperty('OURS_AUTOSTART');
    expect(() => harnessChildEnv(role, { ...launch, MODEL: 'stale' }, '/worker')).toThrow(/refusing to launch/);
    expect(launch.EXTRA).toEqual('launch');
    expect(role.env!.EXE).toEqual('/requested/binary');
  });

  it.each(['', '0', '1'])
  ('actively omits supervised ACP OURS_AUTOSTART=%j and preserves sibling env', value => {
    const role = {
      name: 'A', harness: 'fake', session: 'acp', identity: 'A', sourceFile: 'x',
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' },
      permissionsDeclared: false,
      monitor: {
        mode: 'fleet', enabled: true, wake_sources: [], batch_ms: 2_000,
        inject: 'notification', interrupt: false, turn_fail_threshold: 3,
      },
      env: { OURS_AUTOSTART: value, FLEET_SIBLING_ENV: 'kept' },
    } satisfies ResolvedRole;
    const env = managedFleetProxyEnv(role, '/state');
    expect(env).not.toHaveProperty('OURS_AUTOSTART');
    expect(env.FLEET_SIBLING_ENV).toBe('kept');
  });
});

describe('runOnce isolation', () => {
  it('preserves resume state when a permanent session is stopped soon after startup', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), 'previous run\n');
    writeFileSync(join(d, '.session-id'), 'existing-session\n');
    const { deps } = fakeWorld({ lifeChecks: 10, exitResult: null });
    const result = await runOnce('A', {}, { ...deps, shouldStop: () => true });
    expect(result.mode).toBe('resume');
    expect(result.rotated).toBe(false);
    expect(readFileSync(join(d, '.session-id'), 'utf8')).toBe('existing-session\n');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('stops a permanent session and closes its owner channel when shutdown is requested', async () => {
    writeCfg({ A: { harness: 'fake', session: 'acp',
      owner_channel: { identity: 'A-owner', owners: [ownerAddress] } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ lifeChecks: 10 });
    let closedAt: number | undefined;
    const result = await runOnce('A', {}, {
      ...deps,
      shouldStop: () => true,
      createOwnerChannel: () => ({
        start: async () => {}, drain: async () => {},
        close: async () => { closedAt = deps.now(); },
      }),
    });
    expect(result.elapsedSecs).toBeLessThan(4);
    expect(closedAt).toBeDefined();
    expect(existsSync(join(d, '.control.sock'))).toBe(false);
  });

  it('wraps the agent command under bwrap when the role declares isolation', async () => {
    writeCfg({ A: { harness: 'fake', isolation: {} } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(paneCommands[0]).toContain('bwrap');
    expect(paneCommands[0]).toMatch(/--.*fakebin/);      // original argv after --
  });

  it('resolves and read-only binds a home-scoped agent launcher', async () => {
    const binDir = join(dir, '.local', 'bin');
    const launcher = join(binDir, 'home-launcher');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(launcher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    registerAdapter({
      ...fakeAdapter,
      id: 'home-runtime',
      agentSession: {
        ...fakeAdapter.agentSession,
        prepareLaunch: (_role, prep) => ({ argv: ['home-launcher'], env: prep.env }),
      },
    });
    writeCfg({ A: { harness: 'home-runtime', isolation: {} } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    const oldPath = process.env.PATH;
    process.env.PATH = `${binDir}:${oldPath ?? ''}`;
    try { await runOnce('A', {}, deps); }
    finally { process.env.PATH = oldPath; }
    expect(paneCommands[0]).toContain(`--ro-bind-try ${launcher} ${launcher}`);
    expect(paneCommands[0]).toMatch(new RegExp(`--.*${launcher}`));
  });

  it('does not wrap when the role has no isolation block', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(paneCommands[0]).not.toContain('bwrap');
    expect(paneCommands[0]).toContain('fakebin');
  });

  it('still captures the exit code from a wrapped role', async () => {
    writeCfg({ A: { harness: 'fake', isolation: {} } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'OLD\n');
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(JSON.parse(readFileSync(join(d,'.exit-status'),'utf8')).class).toBe('clean');
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('OLD');
  });

  it('degrades to un-isolated (no bwrap) when the backend is unavailable under warn', async () => {
    writeCfg({ A: { harness: 'fake', isolation: { on_unavailable: 'warn' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status'), bwrap: 'missing' });
    await runOnce('A', {}, deps);
    expect(paneCommands[0]).not.toContain('bwrap');
    expect(paneCommands[0]).toContain('fakebin');
  });

  it('strict + unavailable backend refuses to launch', async () => {
    writeCfg({ A: { harness: 'fake', isolation: { on_unavailable: 'strict' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status'), bwrap: 'missing' });
    await expect(runOnce('A', {}, deps)).rejects.toThrow(/strict|unavailable|refus/i);
  });

  it('composes a systemd-run resource scope OUTSIDE the sandbox when resources are set', async () => {
    writeCfg({ A: { harness: 'fake', isolation: { resources: { mem: '256M', cpu: '1', pids: 128 } } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status'), cpuDelegated: true });
    await runOnce('A', {}, deps);
    const cmd = paneCommands[0];
    expect(cmd).toContain('systemd-run');
    expect(cmd).toContain('MemoryMax=256M');
    expect(cmd).toContain('CPUQuota=100%');
    expect(cmd).toContain('TasksMax=128');
    expect(cmd.indexOf('systemd-run')).toBeLessThan(cmd.indexOf('bwrap')); // resource scope is outermost
  });

  it('degrades cpu cap to a warning when the cpu controller is not delegated', async () => {
    writeCfg({ A: { harness: 'fake', isolation: { resources: { mem: '256M', cpu: '2' } } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status'), cpuDelegated: false });
    await runOnce('A', {}, deps);
    const cmd = paneCommands[0];
    expect(cmd).toContain('MemoryMax=256M');   // mem still enforced
    expect(cmd).not.toContain('CPUQuota');       // cpu dropped
  });

  it('applies resource caps even when the sandbox degrades to none', async () => {
    writeCfg({ A: { harness: 'fake', isolation: { on_unavailable: 'warn', resources: { mem: '128M' } } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status'), bwrap: 'missing' });
    await runOnce('A', {}, deps);
    const cmd = paneCommands[0];
    expect(cmd).not.toContain('bwrap');          // sandbox degraded
    expect(cmd).toContain('systemd-run');        // but resources still capped
    expect(cmd).toContain('MemoryMax=128M');
  });

  it('writes a .isolation-degraded marker when isolation degrades under warn', async () => {
    writeCfg({ A: { harness: 'fake', isolation: { on_unavailable: 'warn' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status'), bwrap: 'missing' });
    await runOnce('A', {}, deps);
    const marker = join(d, '.isolation-degraded');
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, 'utf8')).toMatch(/bubblewrap|bwrap|unavailable/i);
  });

  it('clears a stale .isolation-degraded marker when isolation succeeds', async () => {
    writeCfg({ A: { harness: 'fake', isolation: {} } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.isolation-degraded'), 'stale\n');
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(existsSync(join(d, '.isolation-degraded'))).toBe(false);
  });
});

describe('daemon generation recovery integration', () => {
  it('routes production health through one shared probe and releases its final consumer', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'native' } } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    const world = fakeWorld({ lifeChecks: 4, exitFile: join(d, '.exit-status') });
    let reads = 0;
    const attached = vi.spyOn(sdkClient, 'attachOursClient').mockImplementation(async () => ({
      version: async () => { reads++; return { name: 'ours', pid: 1, stateDir: dir, startup: {
        version: 1, pid: 1, bootId: 'shared', phase: 'ready', startedAt: 1, updatedAt: 1,
      } }; },
      identities: async () => [{ id: agentId('A'), name: 'A' }], close: async () => {},
    }) as never);
    // Remove the legacy fixture probes: exercise default runOnce wiring exactly
    // as a real supervisor does, retaining only the fake agent/session boundary.
    const { probeGeneration: _generation, identityProbeDeps: _identity, ...productionHealth } = world.deps;
    try {
      await runOnce('A', {}, productionHealth);
      expect(reads).toBe(1);
      const replacement = acquireSelectedDaemonHealth(process.env);
      try {
        await replacement.sample();
        expect(reads).toBe(2); // Exit released the old owner instead of retaining its cached answer.
      } finally { replacement.release(); }
    } finally { attached.mockRestore(); }
  });
  it('does not report active recovery after an ordinary clean persistent shutdown', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'native' } } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    const world = fakeWorld({ lifeChecks: 4, exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, world.deps);
    expect(existsSync(join(d, '.daemon-recovery.json'))).toBe(false);
  });

  it('observes baseline before session, collapses loss/change, and proves one exact recovery turn', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'native' } } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    const world = fakeWorld({ lifeChecks: 10, exitFile: join(d, '.exit-status') });
    const generations = [
      { state: 'ready' as const, generation: { bootId: 'boot-1', pid: 1, startedAt: 1, stateDir: dir } },
      { state: 'unavailable' as const, reason: 'DAEMON_INFO_UNREACHABLE' },
      { state: 'ready' as const, generation: { bootId: 'boot-2', pid: 2, startedAt: 2, stateDir: dir } },
    ];
    let probes = 0;
    world.deps.probeGeneration = async () => generations[Math.min(probes++, generations.length - 1)];
    await runOnce('A', {}, world.deps);
    expect(world.recoveryPrompts).toHaveLength(0);
    expect(world.managedRecoveries).toHaveLength(1);
    const statusPath = join(d, '.daemon-recovery.json');
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(statusPath, 'utf8'))).toMatchObject({
      identity: 'A', state: 'recovered',
      paths: { agent: { state: 'recovered', attempts: 1 }, owner: { state: 'recovered', attempts: 1 } },
    });
    expect(readFileSync(join(d, '.session-id'), 'utf8')).toBeTruthy();
  });
});

describe('runOnce', () => {
  it('applies default lossless worklog rotation before launching the role', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    const original = 'HISTORICAL-START\n' + 'old line\n'.repeat(140_000)
      + 'RESTART-CONTINUITY ž 🧪\n';
    writeFileSync(join(d, 'WORKLOG.md'), original);
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });

    await runOnce('A', {}, deps);

    const active = readFileSync(join(d, 'WORKLOG.md'), 'utf8');
    expect(Buffer.byteLength(active)).toBeLessThanOrEqual(256 * 1024);
    expect(active).toContain('RESTART-CONTINUITY ž 🧪');
    const archive = readdirSync(d).find(name => /^WORKLOG\..+\.md$/.test(name));
    expect(archive).toBeDefined();
    expect(readFileSync(join(d, archive!), 'utf8')).toBe(original);
    const provenance = JSON.parse(readFileSync(join(d, '.worklog-rotation.json'), 'utf8'));
    expect(provenance).toMatchObject({
      archive, archiveContainsFullSnapshot: true,
      olderArchives: 'WORKLOG.archives', recentArchiveLimit: 12,
    });
  });

  it('upgrades legacy temp snapshots to explicit monitor ownership', () => {
    const d = agentDir('OldTemp', true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name: 'OldTemp',
      harness: 'fake',
      session: 'acp',
      identity: 'OldTemp',
      sourceFile: '(temp)',
      monitor: {
        enabled: true,
        wake_sources: ['message_received'],
        batch_ms: 2000,
        inject: 'notification',
      },
    }));

    expect(loadTempRole('OldTemp').monitor)
      .toMatchObject({ mode: 'fleet', enabled: true, interrupt: false });
  });

  it('fresh boot writes markers and launches with fresh args', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    const { deps, paneCommands, starts } = fakeWorld({ exitCode: '1', lifeChecks: 30, exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(existsSync(join(d, '.session-id'))).toBe(true);
    expect(starts[0].mode).toBe('fresh');
    expect(paneCommands[0]).toContain('--fake-prep');
    expect(starts[0].env).toMatchObject({ FAKE: '1' });
    // crash (code 1, slow) keeps .booted → next run resumes
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('clean exit keeps session-id and .booted', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'OLD\n');
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('OLD');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it.each(['0', '1'])('retains a durable task conversation after exit %s', async exitCode => {
    const name = 'TaskMember', d = agentDir(name, true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session: 'acp' }));
    prepareTempSupervisor(d, name, { taskId: 'task', roomId: 'room', roomIdentityCid: 'cid', creationActionId: 'action' });
    writeFileSync(join(d, '.session-id'), 'stable-runner-id\n');
    writeFileSync(join(d, '.acp-session-id'), 'stable-acp-id\n');
    writeFileSync(join(d, '.booted'), 'previous-start');
    writeManagedRecovery(d, { version: 1, session: 'established', readiness: true, initial: 'completed', active: false });
    const { deps, starts, submittedPrompts } = fakeWorld({ exitCode, exitFile: join(d, '.exit-status') });
    const result = await runOnce(name, { temp: true }, deps);
    expect(result).toMatchObject({ mode: 'resume', rotated: false });
    expect(starts[0].mode).toBe('resume');
    expect(submittedPrompts).toEqual([]);
    expect(readFileSync(join(d, '.session-id'), 'utf8')).toBe('stable-runner-id\n');
    expect(readFileSync(join(d, '.acp-session-id'), 'utf8')).toBe('stable-acp-id\n');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it.each([
    ['pending', false, 'Read and follow'],
    ['dispatching', true, 'Fleet supervisor restarted.'],
    ['completed', true, 'Fleet supervisor restarted.'],
    ['completed', false, undefined],
  ] as const)('recovers %s task work (active=%s) without replaying a delivered assignment', async (initial, active, expected) => {
    const name = 'ResumeWork', d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session: 'acp', mission: 'Do the work' }));
    prepareTempSupervisor(d, name, { taskId: 'task', creationActionId: 'action' });
    writeFileSync(join(d, '.session-id'), 'runner'); writeFileSync(join(d, '.acp-session-id'), 'backend'); writeFileSync(join(d, '.booted'), 'previous');
    writeManagedRecovery(d, { version: 1, session: 'established', readiness: true, initial, active });
    const { deps, starts, submittedPrompts } = fakeWorld({ exitFile: join(d, '.exit-status') });
    await runOnce(name, { temp: true }, deps);
    expect(starts[0].mode).toBe('resume');
    expect(submittedPrompts.length).toBe(expected ? 1 : 0);
    if (expected) expect(submittedPrompts[0]).toContain(expected);
    if (initial === 'dispatching') expect(submittedPrompts[0]).toContain(join(d, 'briefing.md'));
    if (active || initial === 'dispatching') expect(submittedPrompts[0]).toContain('do not redo completed steps');
    expect(submittedPrompts.every(prompt => !prompt.includes('Fleet readiness check.'))).toBe(true);
    expect(readManagedRecovery(d)).toMatchObject({ initial: 'completed', active: false });
    const successor = fakeWorld({ exitFile: join(d, '.exit-status') });
    await runOnce(name, { temp: true }, successor.deps);
    expect(successor.submittedPrompts).toEqual([]);
  });

  it.each(['acp', 'codex-app-server'] as const)('retries the first %s session before any task delivery, retaining its logical identity', async session => {
    const name = 'FirstSessionRetry', d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session, mission: 'Do the work' }));
    prepareTempSupervisor(d, name, { taskId: 'task', creationActionId: 'action' });
    writeFileSync(join(d, '.session-id'), 'unchanged-runner'); writeFileSync(join(d, '.booted'), 'failed-before-session');
    writeManagedRecovery(d, { version: 1, session: 'pending', readiness: false, initial: 'pending', active: false });
    const { deps, starts, submittedPrompts } = fakeWorld({ exitFile: join(d, '.exit-status') });
    await runOnce(name, { temp: true }, deps);
    expect(starts[0].mode).toBe('fresh');
    expect(submittedPrompts).toHaveLength(2);
    expect(submittedPrompts[0]).toContain('Fleet readiness check.');
    expect(submittedPrompts[1]).toContain('Read and follow');
    expect(readFileSync(join(d, '.session-id'), 'utf8')).toBe('unchanged-runner');
    expect(readManagedRecovery(d)).toMatchObject({ session: 'established', initial: 'completed' });
  });

  it.each(['missing-boot', 'empty-session', 'missing-runner', 'partial-first'] as const)(
    'never converts incomplete retained evidence into a fresh conversation (%s)', async failure => {
      const name = 'ContextLoss', d = agentDir(name, true);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session: 'acp', mission: 'original assignment' }));
      prepareTempSupervisor(d, name, { taskId: 'task', creationActionId: 'action' });
      if (failure !== 'missing-runner') writeFileSync(join(d, '.session-id'), 'original-runner');
      if (failure !== 'missing-boot') writeFileSync(join(d, '.booted'), 'previous');
      if (failure !== 'partial-first') writeFileSync(join(d, '.acp-session-id'), failure === 'empty-session' ? '  ' : 'real-session');
      writeManagedRecovery(d, { version: 1, session: failure === 'partial-first' ? 'pending' : 'established',
        readiness: true, initial: 'dispatching', active: true });
      const { deps, starts, submittedPrompts } = fakeWorld({ exitFile: join(d, '.exit-status') });
      await expect(runOnce(name, { temp: true }, deps)).rejects.toThrow(/RECOVERY|RESUME/);
      expect(starts).toEqual([]);
      expect(submittedPrompts).toEqual([]);
      expect(existsSync(join(d, '.session-id'))).toBe(failure !== 'missing-runner');
      expect(readManagedRecovery(d)?.initial).toBe('dispatching');
    },
  );

  it('refuses a lost retained task backend id before starting a fresh harness', async () => {
    const name = 'TaskLostSession', d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session: 'acp' }));
    prepareTempSupervisor(d, name, { taskId: 'task', creationActionId: 'action' });
    writeFileSync(join(d, '.session-id'), 'unchanged-runner-id'); writeFileSync(join(d, '.booted'), 'retained');
    const { deps, starts, submittedPrompts } = fakeWorld();
    await expect(runOnce(name, { temp: true }, deps)).rejects.toThrow('TASK_CONTEXT_RESUME_UNAVAILABLE');
    expect(starts).toEqual([]); expect(submittedPrompts).toEqual([]);
    expect(readFileSync(join(d, '.session-id'), 'utf8')).toBe('unchanged-runner-id');
  });

  it.each(['Assistant','Analyst'])('requires a separate fresh action for an incompatible or interrupted %s session',async name=>{
    registerAdapter({...fakeAdapter,id:'alternate'});
    const d=agentDir(name);
    mkdirSync(d,{recursive:true});
    writeFileSync(join(d,'.session-id'),'existing');
    writeFileSync(join(d,'.booted'),'previous');
    writeFileSync(join(d,'.acp-session-id'),'private');
    writeCfg({[name]:{harness:'fake'}});
    const attempt=()=>fakeWorld({exitCode:'1',exitDelayMs:30000,exitFile:join(d,'.exit-status')});
    const unbound=attempt();
    await expect(runOnce(name,{},unbound.deps)).rejects.toThrow(/fresh/);
    expect(unbound.starts).toHaveLength(0);
    seedBoundSession(d);
    expect((await runOnce(name,{},attempt().deps)).mode).toBe('resume');
    writeCfg({[name]:{harness:'alternate'}});
    await expect(runOnce(name,{},attempt().deps)).rejects.toThrow(/fresh/);
    expect(readFileSync(join(d,'.session-id'),'utf8')).toBe('existing');
    applyRole(loadConfig().roles[0],{fresh:true});
    const interrupted=attempt();
    interrupted.deps.startAgentSession=async (_adapter,options)=>{
      expect(options.mode).toBe('fresh');
      throw Error('interrupted startup');
    };
    await expect(runOnce(name,{},interrupted.deps)).rejects.toThrow('interrupted startup');
    expect((await runOnce(name,{},attempt().deps)).mode).toBe('fresh');
    expect((await runOnce(name,{},attempt().deps)).mode).toBe('resume');
  });

  it('repairs confirmed transport proof before managed recovery even if the ID file was not yet written',async()=>{
    writeCfg({ A:{harness:'fake',session:'acp'} });
    const first=fakeWorld(),next=fakeWorld(),d=agentDir('A');
    first.deps.startAgentSession=async(_adapter,opts)=>{
      opts.evidence!.created('verified-before-exit');
      throw Error('interrupted after confirmation');
    };
    await expect(runOnce('A',{},{...first.deps,suspendOnStop:true})).rejects.toThrow('interrupted after confirmation');
    expect(existsSync(join(d,'.acp-session-id'))).toBe(false);
    expect((await runOnce('A',{},{...next.deps,suspendOnStop:true})).mode).toBe('resume');
    expect(readFileSync(join(d,'.acp-session-id'),'utf8').trim()).toBe('verified-before-exit');
  });

  it.each([false,true])('retries an interrupted first start only before conversation creation (created=%s)',async created=>{
    writeCfg({ A:{harness:'fake',session:'acp'} });
    const first=fakeWorld(),next=fakeWorld(),d=agentDir('A');
    first.deps.startAgentSession=async()=>{
      if(created)writeFileSync(join(d,'.acp-session-id'),'established');
      throw Error('network down');
    };
    await expect(runOnce('A',{},first.deps)).rejects.toThrow('network down');
    if(created) {
      await expect(runOnce('A',{},next.deps)).rejects.toThrow(/fresh/i);
      expect(next.starts).toHaveLength(0);
      expect(readFileSync(join(d,'.acp-session-id'),'utf8')).toBe('established');
    } else {
      expect((await runOnce('A',{},next.deps)).mode).toBe('fresh');
    }
  });
  it('continues a pre-upgrade binding despite changed Fleet wording, and retains the original instructions on recovery',async()=>{
    writeCfg({A:{harness:'fake',session:'acp',persona:'Original role'}});
    const d=agentDir('A');
    mkdirSync(d,{recursive:true});
    writeFileSync(join(d,'.booted'),'previous');
    writeFileSync(join(d,'.acp-session-id'),'original-session');
    writeFileSync(join(d,'.assistant-session-harness.json'),JSON.stringify({
      harness:'fake',session:'acp',state:'ready',id:'original-session',
    }));
    const previous='Previous Fleet boilerplate with Original role';
    writeFileSync(join(d,'briefing.md'),previous);
    expect((await runOnce('A',{},fakeWorld().deps)).mode).toBe('resume');
    writeCfg({A:{harness:'fake',session:'acp',persona:'Revised role',
      permissions:{approval:'ask',filesystem:'read-only'}}});
    const world=fakeWorld(),start=world.deps.startAgentSession;
    world.deps.startAgentSession=async(adapter,opts)=>{
      expect(opts.permissions).toMatchObject({approval:'ask',filesystem:'read-only'});
      expect(opts.requireResume).toBe(true);
      return start(adapter,opts);
    };
    expect((await runOnce('A',{},world.deps)).mode).toBe('resume');
    expect(readFileSync(join(d,'briefing.md'),'utf8')).toBe(previous);
    const {RoleRepository}=await import('../src/application/role-repository.js');
    const record=await new RoleRepository({}).get('A',{probeBackend:false});
    expect(record?.problems).toContainEqual(expect.objectContaining({code:'instructions_pending'}));
  });

  it('fast-failing resume retains the conversation through recovery', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'OLD\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');
    const { deps, starts } = fakeWorld(
      { exitCode: '1', exitDelayMs: 100, exitFile: join(d, '.exit-status') }); // dies ~0.2s < 20s
    await runOnce('A', {}, deps);
    expect(starts[0].mode).toBe('resume');
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('OLD');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('keeps resume state when a resumed cancellation recovery fails fast again', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'KEEP\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');
    const { deps } = fakeWorld({
      exitDelayMs: 100,
      exitFile: join(d, '.exit-status'),
      // AcpSession supplies this typed reason directly in its ExitRecord. The
      // malformed legacy record is only a deterministic seam for giving runOnce
      // the same detail without a real adapter or a cancellation timer.
      rawExitRecord: ACP_CANCEL_DEADLINE_EXCEEDED,
    });

    const result = await runOnce('A', {}, deps);

    expect(result).toMatchObject({ mode: 'resume', rotated: false });
    expect(result.exit.detail).toContain(ACP_CANCEL_DEADLINE_EXCEEDED);
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('KEEP');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('slow crash keeps resume state', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'KEEP\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');
    // 30 liveness checks × 2000ms simulated = 60s > fastFailSecs
    const { deps } = fakeWorld({ exitCode: '137', lifeChecks: 30, exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('KEEP');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  /**
   * FleetRetrospector's `.booted` still read 07:05:43 after its 07:35:57
   * restart, because `.booted` was only written on the fresh path. Any health
   * check reading it reported the original boot for a role that had restarted.
   */
  it('stamps .booted on a resume attempt, not just the first boot', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'KEEP\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');            // an earlier boot's marker
    const { deps } = fakeWorld({ exitCode: '137', lifeChecks: 30, exitFile: join(d, '.exit-status') });

    const result = await runOnce('A', {}, deps);

    expect(result.mode).toBe('resume');               // existence semantics preserved
    const stamped = readFileSync(join(d, '.booted'), 'utf8').trim();
    expect(stamped).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z resume$/);
  });
});

describe('creation-time isolation reaches the FIRST launch', () => {
  it("a role whose config carries `isolation` is sandbox-wrapped on its first start", async () => {
    // This is the property --isolation-file exists for: the very first process
    // is confined, not the one after the operator edits fleet.yaml.
    writeCfg({ Sec: { harness: 'fake', isolation: { network: 'deny' } } });
    const d = agentDir('Sec');
    mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('Sec', {}, deps);
    expect(paneCommands[0]).toContain('bwrap');
    expect(paneCommands[0]).toContain('--unshare-net');      // network: deny honoured
    expect(paneCommands[0]).toMatch(/--.*fakebin/);
  });
});

describe('exit classification', () => {
  const readRecord = (d: string) =>
    JSON.parse(readFileSync(join(d, '.exit-status'), 'utf8')) as { class: string; detail: string };

  it('classifies a shell wait status into clean, program-exit, or signal', () => {
    expect(classifyShellStatus(0)).toMatchObject({ class: 'clean', code: 0 });
    expect(classifyShellStatus(1)).toMatchObject({ class: 'program-exit', code: 1 });
    expect(classifyShellStatus(127)).toMatchObject({ class: 'program-exit', code: 127 });
    expect(classifyShellStatus(137)).toMatchObject({ class: 'signal', signal: 'SIG9' });
    expect(classifyShellStatus(143)).toMatchObject({ class: 'signal', signal: 'SIG15' });
  });

  it('classifies a child exit reported by node, keeping the real signal name', () => {
    expect(classifyChildExit(0, null)).toMatchObject({ class: 'clean', code: 0 });
    expect(classifyChildExit(3, null)).toMatchObject({ class: 'program-exit', code: 3 });
    expect(classifyChildExit(null, 'SIGKILL')).toMatchObject({ class: 'signal', signal: 'SIGKILL' });
    expect(classifyChildExit(null, null)).toMatchObject({ class: 'unknown' });
  });

  it('never calls an absent or unreadable record a crash', () => {
    const p = join(dir, 'nothing-here');
    expect(readExitRecord(p)).toBeNull();
    writeFileSync(p, '');
    expect(readExitRecord(p)).toMatchObject({ class: 'unknown' });
    writeFileSync(p, 'garbage not json');
    expect(readExitRecord(p)).toMatchObject({ class: 'unknown' });
    expect(JSON.stringify(readExitRecord(p))).not.toContain('crash');
  });

  it('still reads a bare number left by a pre-upgrade pane', () => {
    const p = join(dir, 'legacy');
    writeFileSync(p, '0\n');
    expect(readExitRecord(p)).toMatchObject({ class: 'clean', code: 0 });
    writeFileSync(p, '137\n');
    expect(readExitRecord(p)).toMatchObject({ class: 'signal', signal: 'SIG9' });
  });

  /** label, shell status, resulting class, does the next start resume? */
  const EXIT_CASES: Array<[string, string, string, boolean]> = [
    ['a clean exit', '0', 'clean', true],
    ['a non-zero program exit', '1', 'program-exit', true],
    ['a signal', '137', 'signal', true],
  ];

  for (const [label, status, cls, resumes] of EXIT_CASES) {
    it(`records ${label} and ${resumes ? 'resumes' : 'starts fresh'} next time`, async () => {
      writeCfg({ A: { harness: 'fake' } });
      const d = agentDir('A'); mkdirSync(d, { recursive: true });
      writeFileSync(join(d, '.session-id'), 'OLD\n');
      seedBoundSession(d);
      writeFileSync(join(d, '.booted'), '');
      // 30 liveness checks × 2000ms simulated keeps it out of the fast-fail window
      const { deps } = fakeWorld({ exitCode: status, lifeChecks: 30, exitFile: join(d, '.exit-status') });
      await runOnce('A', {}, deps);
      expect(readRecord(d).class).toBe(cls);
      expect(existsSync(join(d, '.booted'))).toBe(resumes);
    });
  }

  it('a missing record with the session still alive is unknown, and keeps context', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');
    const { deps } = fakeWorld({ lifeChecks: 30, exitResult: null });
    await runOnce('A', {}, deps);
    expect(readRecord(d).class).toBe('unknown');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('a destroyed session is its own class, not a program exit', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'KEEP\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');
    const { deps } = fakeWorld({ lifeChecks: 30, sessionGone: true });
    await runOnce('A', {}, deps);
    const record = readRecord(d);
    expect(record.class).toBe('session-destroyed');
    expect(record.detail).toContain('no longer exists');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('a session destroyed early is NOT treated as a fast-failing resume', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'KEEP\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');                   // resume mode
    // dies after ~0.2s simulated — well inside fastFailSecs (20)
    const { deps } = fakeWorld({ exitDelayMs: 100, sessionGone: true });
    await runOnce('A', {}, deps);
    expect(readRecord(d).class).toBe('session-destroyed');
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('KEEP');
    expect(existsSync(join(d, '.booted'))).toBe(true);
  });

  it('a program that exits fast during resume preserves context', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'OLD\n');
    seedBoundSession(d);
    writeFileSync(join(d, '.booted'), '');
    const { deps } = fakeWorld({ exitCode: '1', exitDelayMs: 100, exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(readRecord(d).class).toBe('program-exit');
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('OLD');
  });

  it('a legacy bare-number record drives the same decision', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.session-id'), 'OLD\n');
    const { deps } = fakeWorld({
      exitCode: '0', legacyExitFile: true, exitFile: join(d, '.exit-status'),
    });
    await runOnce('A', {}, deps);
    expect(readRecord(d).class).toBe('clean');
    expect(readFileSync(join(d, '.session-id'), 'utf8').trim()).toBe('OLD');
  });
});

describe('runOnce ACP startup outcome', () => {
  const acpFixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-agent.mjs');

  /** The fake adapter, taught to launch the ACP fixture as its agent process. */
  const acpAdapter: HarnessAdapter = {
    ...fakeAdapter,
    id: 'fake-acp',
    agentSession: {
      ...fakeAdapter.agentSession,
      prepareLaunch: () => ({ argv: [process.execPath, acpFixture], env: {} }),
      start: options => AcpSession.start({
        name: options.role.name, argv: options.launch.argv, cwd: options.cwd,
        env: options.launch.env, stateDir: options.stateDir, mode: options.mode,
        permissions: options.permissions, permissionMode: options.permissionMode,
        scrubObsoleteOursAutostart: true, log: options.log,
      }),
    },
    effectivePermissionMode: role => ({
      fleetMode: role.permissions.approval === 'allow' ? 'allow'
        : role.permissions.approval === 'auto' ? 'auto' : 'ask',
      nativeMode: role.permissions.approval === 'allow' ? 'fixture-allow' : 'fixture-ask',
    }),
  };

  /** Real-clock deps: an ACP session is a real child process, not a fake pane. */
  function acpDeps() {
    const logs: string[] = [];
    const exec: Exec = async () => ({ stdout: '', stderr: '', code: 0 });
    return {
      logs,
      deps: {
        exec,
        cpuDelegated: () => true,
        isAlive: () => true,
        sleep: (ms: number) => new Promise<void>(r => setTimeout(r, Math.min(ms, 25))),
        now: () => Date.now(),
        log: (l: string) => { logs.push(l); },
        fetch: async () => ({ status: 200, ok: true, json: async () => ({ cursor: 0, events: [] }) }),
        createMonitor: () => ({ prime: async () => {}, run: async () => {}, stop: () => {} }),
      },
    };
  }

  beforeEach(() => { registerAdapter(acpAdapter); });

  it('passes only provenance attached to the exact ACP launch into the session', async () => {
    registerAdapter({
      ...acpAdapter,
      id: 'fake-acp-provenance',
      agentSession: {
        ...acpAdapter.agentSession,
        prepareLaunch: () => ({
          argv: ['fixture-acp'], env: {},
          adapterState: { permissionMetadataSource: 'codex-acp' },
        }),
      },
    });
    writeCfg({ A: {
      harness: 'fake-acp-provenance', session: 'acp',
      permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'wait' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps } = acpDeps();
    let observedSource: string | undefined;
    let alive = true;
    const fakeAcp: SessionHandle = {
      backend: 'acp', pid: 4242,
      isAlive: () => alive,
      snapshot: () => ({ backend: 'acp', alive, readiness: 'idle' }),
      queuePrompt: async (_text, options) => {
        alive = false;
        return {
          promptId: 'startup', queuedBehind: 0, origin: options?.origin,
          completion: Promise.resolve(turnResult(true, 'completed', 'end_turn')),
        };
      },
      submitPrompt: async (text, options) =>
        (await fakeAcp.queuePrompt(text, options)).completion,
      interrupt: async () => ({ state: 'settled' }),
      respondPermission: () => false,
      eventsSince: () => [],
      subscribe: () => () => {},
      setControllerAttached: () => {},
      exitResult: () => ({ version: 1, class: 'clean', code: 0, detail: 'test complete' }),
      close: async () => { alive = false; },
    };
    const runnerDeps: Partial<RunnerDeps> = {
      ...deps,
      startAgentSession: async (_adapter, options) => {
        observedSource = (options.launch.adapterState as { permissionMetadataSource?: string })
          ?.permissionMetadataSource;
        return fakeAcp;
      },
      createControlServer: () => ({
        start: async () => {}, close: async () => {},
        setFleetSpawner: () => {}, setFleetAuditor: () => {}, setOwnerChannel: () => {},
        setConfigReloader: () => {}, setLoopManager: () => {},
      }),
    };

    await runOnce('A', {}, runnerDeps);
    expect(observedSource).toBe('codex-acp');
  });

  it.each(['normal', 'recovery-refused', 'cancel-error', 'cancel-refused'])('keeps the same ACP process through startup watchdog recovery (%s)', async mode => {
    writeCfg({ A: { harness: 'fake-acp', session: 'acp' } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();
    let session: AcpSession | undefined;
    let starts = 0;
    const running = runOnce('A', {}, { ...deps, startAgentSession: async (_adapter, options) => {
      starts++;
      session = await AcpSession.start({ name: 'A',
        argv: [process.execPath, join(dirname(acpFixture), 'stall-acp-agent.mjs')],
        stateDir: options.stateDir, cwd: options.cwd, mode: 'fresh',
        env: { STALL_FIXTURE_MODE: mode }, permissions: options.permissions,
        permissionMetadataSource: 'codex-acp',
        stallRecovery: { timeoutMs: 500, tickMs: 60_000, cancelWaitMs: 1_000 }, log: deps.log,
      });
      return session;
    } });
    try {
      await vi.waitFor(() => expect(session?.conversationPage({ limit: 100 }).events
        .some(e => JSON.stringify(e).includes('willRetry'))).toBe(true));
      const live = session as unknown as { activeTurn: { lastProgressAt: number }; stallWatchdog: { tick(): Promise<void> } };
      live.activeTurn.lastProgressAt -= 2_000;
      await live.stallWatchdog.tick();
      await vi.waitFor(() => expect(logs.some(line => line.includes('[A] up;'))).toBe(true));
      expect(starts).toBe(1); expect(session!.isAlive()).toBe(true);
      if (mode !== 'normal') expect(logs.some(line => line.includes('requires operator attention; keeping supervisor alive'))).toBe(true);
    } finally { await session?.close(); }
    await running;
  });

  it('a refused startup prompt fails the role instead of logging it up', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      env: { ACP_FIXTURE_STOP_REASON: 'refusal' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();

    await expect(runOnce('A', {}, deps)).rejects.toThrow(/startup prompt refused/);
    expect(logs.some(l => l.includes('[A] up;'))).toBe(false);
  });

  it('closes the already-started owner channel when the first prompt is refused', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      owner_channel: { identity: 'A-owner', owners: [ownerAddress] },
      env: { ACP_FIXTURE_STOP_REASON: 'refusal' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();
    const start = vi.fn(async () => {}), close = vi.fn(async () => {});
    deps.createOwnerChannel = () => ({ start, close, drain: async () => {}, manage: async () => { throw Error('unused'); } });
    await expect(runOnce('A', {}, deps)).rejects.toThrow(/startup prompt refused/);
    expect(start).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(existsSync(join(agentDir('A'), '.control.sock'))).toBe(false);
    expect(logs.some(line => line.includes('[A] up;'))).toBe(false);
  });

  it('a cancelled startup prompt fails the role too', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      env: { ACP_FIXTURE_STOP_REASON: 'cancelled' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();

    await expect(runOnce('A', {}, deps)).rejects.toThrow(/startup prompt cancelled/);
    expect(logs.some(l => l.includes('[A] up;'))).toBe(false);
  });

  it('keeps only typed temp wake cancellations nonterminal at startup', () => {
    const cancelled = (source?: Parameters<typeof turnResult>[4]) =>
      turnResult(true, 'cancelled', 'cancelled', undefined, source);
    expect(isRecoverableTempStartupCancellation(true, cancelled('local-console'))).toBe(true);
    expect(isRecoverableTempStartupCancellation(true, cancelled('fleet-monitor'))).toBe(true);
    expect(isRecoverableTempStartupCancellation(false, cancelled('local-console'))).toBe(false);
    expect(isRecoverableTempStartupCancellation(true, cancelled())).toBe(false);
    expect(isRecoverableTempStartupCancellation(true, cancelled('owner'))).toBe(false);
    expect(isRecoverableTempStartupCancellation(true, cancelled('shutdown'))).toBe(false);
    expect(isRecoverableTempStartupCancellation(
      true, turnResult(true, 'refused', 'refusal'))).toBe(false);
    expect(isRecoverableTempStartupCancellation(
      true, turnResult(false, 'failed', 'adapter failed'))).toBe(false);
  });

  it('keeps a temp supervisor alive when a manual interrupt cancels startup for a queued wake', async () => {
    const d = agentDir('T', true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name: 'T', harness: 'fake-acp', session: 'acp', identity: 'T',
      monitor: { mode: 'fleet', interrupt: true },
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' },
      sourceFile: '(temp)',
    }));
    writeFileSync(join(d, 'identity-contact-state'), 'must survive the interrupted turn\n');
    prepareTempSupervisor(d, 'T');
    const { deps, logs } = acpDeps();
    const runnerDeps: Partial<RunnerDeps> = deps;
    let stopSupervisor = false;
    let wakeSucceeded = false;
    let controlSession: SessionHandle | undefined;
    let alive = true;
    let startupQueued = false;
    const completedListeners = new Set<(event: any) => void>();
    let settleStartup!: (result: TurnResult) => void;
    const queuePrompt: SessionHandle['queuePrompt'] = async (text, options = {}) => {
      if (!startupQueued) {
        startupQueued = true;
        setImmediate(async () => {
          await controlSession!.interrupt('local-console');
          await controlSession!.submitPrompt('control recovery');
        });
        return {
          promptId: 'startup', queuedBehind: 0, origin: options.origin,
          completion: new Promise<TurnResult>(resolve => { settleStartup = resolve; }),
        };
      }
      if (text === 'control recovery') {
        return {promptId:'control-recovery', queuedBehind:0, completion:Promise.resolve().then(() => {
          for (const listener of completedListeners) listener({kind:'turn.completed',payload:{outcome:'completed'}});
          return turnResult(true, 'completed');
        })};
      }
      expect(text).toBe('queued wake after interrupt');
      return {
        promptId: 'wake', queuedBehind: 0, origin: options.origin,
        completion: Promise.resolve(turnResult(true, 'completed', 'end_turn')),
      };
    };
    const fakeAcp: SessionHandle = {
      backend: 'acp', pid: 4242,
      isAlive: () => alive,
      snapshot: () => ({ backend: 'acp', alive, readiness: startupQueued ? 'running' : 'idle' }),
      queuePrompt,
      submitPrompt: async (text, options) => (await queuePrompt(text, options)).completion,
      interrupt: async (source = 'local-console') => {
        settleStartup(turnResult(true, 'cancelled', 'cancelled', undefined, source));
        return { state: 'settled' };
      },
      respondPermission: () => false,
      eventsSince: () => [],
      subscribe: () => () => {},
      subscribeConversation: listener => { completedListeners.add(listener); return () => {completedListeners.delete(listener);}; },
      setControllerAttached: () => {},
      exitResult: () => ({ version: 1, class: 'clean', code: 0, detail: 'test stop' }),
      close: async () => { alive = false; },
    };
    runnerDeps.startAgentSession = async () => fakeAcp;
    runnerDeps.createControlServer = (_stateDir, session) => {
      controlSession = session;
      return {
        start: async () => {}, close: async () => {},
        setFleetSpawner: () => {}, setFleetAuditor: () => {}, setOwnerChannel: () => {},
        setConfigReloader: () => {}, setLoopManager: () => {},
      };
    };
    runnerDeps.shouldStop = () => stopSupervisor;
    runnerDeps.fetch = async () => ({
      status: 200, ok: true,
      json: async () => ({ identities: [{ id: agentId('T'), name: 'T', temporary: true }] }),
    });
    runnerDeps.createMonitor = opts => ({
      prime: async () => {},
      run: async () => {
        // Independent control recovery has completed before monitor delivery.
        for (let i = 0; i < 100; i++) {
          if (logs.some(line => line.includes('keeping temporary supervisor alive'))) break;
          await new Promise<void>(resolve => setTimeout(resolve, 5));
        }
        const delivered = await opts.deps.delivery!.submit(
          'queued wake after interrupt', { interrupt: true });
        wakeSucceeded = delivered.succeeded;
        expect(delivered).toMatchObject({ succeeded: true, outcome: 'completed' });
        expect(readFileSync(join(d, 'identity-contact-state'), 'utf8'))
          .toBe('must survive the interrupted turn\n');
        stopSupervisor = true;
      },
      stop: () => {},
    });

    await expect(runTemp('T', runnerDeps)).resolves.toBeUndefined();

    expect(wakeSucceeded).toBe(true);
    expect(logs).toContain('[T] ACP startup prompt cancelled by local-console; keeping temporary supervisor alive');
    const recovery = join(stateRoot(), 'recovery', 'temporary');
    const archived = readdirSync(recovery).find(name => name.includes('-T-'))!;
    expect(readFileSync(join(recovery, archived, 'identity-contact-state'), 'utf8'))
      .toBe('must survive the interrupted turn\n');
    expect(readFileSync(join(recovery, archived, 'termination.jsonl'), 'utf8'))
      .toContain('"reason":"supervisor-signal"');
  }, 20_000);

  it('delivers the adapter-computed permission mode to the ACP session', async () => {
    registerAdapter({
      ...acpAdapter, id: 'fake-acp-mode',
      agentSession: {
        ...acpAdapter.agentSession,
        start: options => AcpSession.start({
          name: options.role.name, argv: options.launch.argv, cwd: options.cwd,
          env: options.launch.env, stateDir: options.stateDir, mode: options.mode,
          permissions: options.permissions, permissionMode: options.permissionMode,
          modeId: 'acceptEdits', scrubObsoleteOursAutostart: true, log: options.log,
        }),
      },
    });
    writeCfg({ A: {
      harness: 'fake-acp-mode', session: 'acp',
      env: { ACP_FIXTURE_EXIT_AFTER: '1' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps } = acpDeps();

    await runOnce('A', {}, deps);
    const events = readFileSync(join(agentDir('A'), '.session-events.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line) as { kind: string; text?: string });
    expect(events.some(e => e.kind === 'agent_text' && e.text === 'mode:acceptEdits')).toBe(true);
  });

  it.each(['deny', 'wait'])('warns once that the retired unattended=%s key is ignored, and never auto-denies', async legacy => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: legacy },
      env: { ACP_FIXTURE_EXIT_AFTER: '1' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();

    await runOnce('A', {}, deps);
    const warnings = logs.filter(l => l.includes('permissions.unattended is retired and ignored'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("waits for the Owner's answer");
    expect(logs.some(l => l.includes('permission policy: unattended=deny') || l.includes('reject_once'))).toBe(false);
  });

  it('says nothing about a retired key when the role does not set it', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      permissions: { approval: 'ask', filesystem: 'workspace' },
      env: { ACP_FIXTURE_EXIT_AFTER: '1' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();

    await runOnce('A', {}, deps);
    expect(logs.some(l => l.includes('is retired and ignored') || l.includes('permission policy'))).toBe(false);
  });

  it('records the ACP child\'s real exit, per class', async () => {
    for (const [code, cls, fresh] of [['0', 'clean', false], ['4', 'program-exit', false]] as const) {
      writeCfg({ A: {
        harness: 'fake-acp', session: 'acp',
        env: { ACP_FIXTURE_EXIT_AFTER: '1', ACP_FIXTURE_EXIT_CODE: code },
      } });
      const d = agentDir('A');
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, '.session-id'), 'OLD\n');
      const { deps } = acpDeps();

      await runOnce('A', {}, deps);
      const record = JSON.parse(readFileSync(join(d, '.exit-status'), 'utf8'));
      expect(record.class, `exit code ${code}`).toBe(cls);
      if (cls === 'program-exit') expect(record.code).toBe(4);
      // An exit never grants permission to replace a conversation.
      expect(readFileSync(join(d, '.session-id'), 'utf8').trim() !== 'OLD').toBe(fresh);
    }
  }, 20_000);

  it('a completed startup prompt does log the role up', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      env: { ACP_FIXTURE_EXIT_AFTER: '1' },      // agent leaves once startup is answered
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps, logs } = acpDeps();

    await runOnce('A', {}, deps);
    expect(logs.some(l => l.includes('[A] up;') && l.includes('session=acp'))).toBe(true);
  });

  it('starts and stops the owner channel with the live ACP session', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      owner_channel: { identity: 'A-owner', owners: [ownerAddress] },
      env: { ACP_FIXTURE_EXIT_AFTER: '1', ACP_FIXTURE_PROMPT_DELAY_MS: '100' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps } = acpDeps();
    let started = 0;
    let closed = 0;
    deps.createOwnerChannel = options => {
      expect(options.role).toBe('A');
      expect(options.config.identity).toBe('A-owner');
      expect(options.session.backend).toBe('acp');
      return {
        start: async () => {
          const events = readFileSync(join(agentDir('A'), '.session-events.jsonl'), 'utf8');
          expect(events).not.toContain('"kind":"turn_stop"');
          started++;
        },
        drain: async () => {},
        close: async () => {
          expect(existsSync(join(agentDir('A'), '.control.sock'))).toBe(false);
          closed++;
        },
        manage: async () => { throw new Error('not used'); },
      };
    };

    await runOnce('A', {}, deps);
    expect(started).toBe(1);
    expect(closed).toBe(1);
  });

  it('asks only an owned predecessor control route to report a bounded handoff timeout', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      owner_channel: { identity: 'A-owner', owners: [ownerAddress] },
      env: { ACP_FIXTURE_EXIT_AFTER: '1' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    writeFileSync(join(agentDir('A'), '.control.sock'), 'predecessor-route');
    const { deps, logs } = acpDeps();
    const report = vi.fn(async () => {
      expect(readFileSync(join(agentDir('A'), '.control.sock'), 'utf8')).toBe('predecessor-route');
      return 'delivered' as const;
    });
    deps.reportOwnerStartupFailure = report;
    deps.acquireOwnerBinder = async () => {
      throw new OwnerBinderHandoffTimeoutError('owned overlap');
    };

    await expect(runOnce('A', {}, deps)).rejects.toThrow(/owner channel failed to start.*owned overlap/);
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(agentDir('A'));
    expect(logs).toContain('[A] owner channel startup recovery notice delivered by authenticated predecessor');
  });

  it('does not guess a recovery route for a foreign owner-channel bind failure', async () => {
    writeCfg({ A: {
      harness: 'fake-acp', session: 'acp',
      owner_channel: { identity: 'A-owner', owners: [ownerAddress] },
      env: { ACP_FIXTURE_EXIT_AFTER: '1' },
    } });
    mkdirSync(agentDir('A'), { recursive: true });
    const { deps } = acpDeps();
    const report = vi.fn(async () => 'delivered' as const);
    deps.reportOwnerStartupFailure = report;
    deps.acquireOwnerBinder = async () => {
      throw new OwnerBinderConflictError('identity is held by a foreign live session');
    };

    await expect(runOnce('A', {}, deps)).rejects.toThrow(/foreign live session/);
    expect(report).not.toHaveBeenCalled();
  });

  function scheduleService(lifetime:'temporary'|'permanent'){
    return async()=>({
      descriptor:'/test/managed-descriptor.json',privatePaths:[],
      runtime:{snapshot:{lifetime,instance:'stable',action:'a',cid:agentId('Fixture') + '@'+'A'.repeat(64)},
        startHarness:async(start:()=>Promise<unknown>)=>start(),admit:async()=>()=>{}},
      setReminders:()=>{},close:async()=>{},
    }) as unknown as Awaited<ReturnType<RunnerDeps['prepareAgentOurs']>>;
  }

  it('starts scheduled loops only after ACP startup and stops them before teardown', async () => {
    writeV2Fixture(join(dir, 'fleet.yaml'), {
      roles: { A: {
        harness: 'fake-acp', session: 'acp',
        env: { ACP_FIXTURE_EXIT_AFTER: '2' },
      } },
      loops: { health: {
        roles: ['A'], interval: '1m', initial_delay: '0s', prompt: 'bounded health pass',
      } },
    });
    const stateDir = agentDir('A');
    mkdirSync(stateDir, { recursive: true });
    const { deps, logs } = acpDeps();
    await runOnce('A', {}, {...deps,prepareAgentOurs:scheduleService('permanent')});
    const state=JSON.parse(readFileSync(join(stateDir,'.schedules.json'),'utf8'));
    expect(Object.values(state.reminders)).toMatchObject([{title:'health',state:'active'}]);
    expect(Object.values(state.events)).toMatchObject([{state:'dispatched',count:1,turnOutcome:'completed'}]);
    expect(logs.join()).not.toContain('bounded health pass');
  }, 20_000);

  it('installs sealed temporary loops without registering mutable config reload', async () => {
    const name = 'TempLoop';
    const stateDir = agentDir(name, true);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'role.yaml'), stringify({
      name, harness: 'fake', session: 'acp', identity: name, sourceFile: '(temp)',
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' },
      temporaryLoopSource: 'agent-template',
      loops: [{
        name: 'progress', role: name, intervalMs: 60_000, initialDelayMs: 60_000,
        jitterMs: 0, enabled: true, prompt: 'sealed progress pass', promptBytes: 20,
        promptHash: 'a'.repeat(64), definitionHash: 'b'.repeat(64), sourceFile: '(sealed)',
      }],
    }));
    const world = fakeWorld({ exitCode: '0', exitFile: join(stateDir, '.exit-status') });
    const installed: unknown[] = [];
    const reloaders: unknown[] = [];
    await runOnce(name, { temp: true }, { ...world.deps,prepareAgentOurs:scheduleService('temporary'), createControlServer: () => ({
      start: async () => {}, close: async () => {}, setFleetSpawner: () => {},
      setFleetAuditor: () => {}, setOwnerChannel: () => {},
      setConfigReloader: value => { reloaders.push(value); },
      setLoopManager: value => { installed.push(value); },
    }) });
    expect(installed).toHaveLength(2);
    expect(installed[0]).toBeDefined();
    expect(installed[1]).toBeUndefined();
    expect(reloaders).toEqual([undefined]);
    const state=JSON.parse(readFileSync(join(stateDir,'.schedules.json'),'utf8'));
    expect(Object.values(state.reminders)).toMatchObject([{template:{key:'progress',hash:createHash('sha256').update(JSON.stringify(['b'.repeat(64),'a'.repeat(64)])).digest('hex')},note:'sealed progress pass'}]);
  });

  it('fails closed on temporary loop-manager startup while preserving persistent fallback', async () => {
    const tempName = 'TempFailedLoop';
    const tempDir = agentDir(tempName, true);
    mkdirSync(tempDir, { recursive: true });
    const loop = {
      name: 'progress', role: tempName, intervalMs: 60_000, initialDelayMs: 60_000,
      jitterMs: 0, enabled: true, prompt: 'sealed', promptBytes: 6,
      promptHash: 'c'.repeat(64), definitionHash: 'd'.repeat(64), sourceFile: '(sealed)',
    };
    writeFileSync(join(tempDir, 'role.yaml'), stringify({
      name: tempName, harness: 'fake', session: 'acp', identity: tempName, sourceFile: '(temp)',
      permissions: { approval: 'ask', filesystem: 'workspace', unattended: 'deny' },
      loops: [loop], temporaryLoopSource: 'agent-template',
    }));
    const tempWorld = fakeWorld({ exitCode: '0', exitFile: join(tempDir, '.exit-status') });
    await expect(runOnce(tempName, { temp: true }, {
      ...tempWorld.deps,
    }))
      .rejects.toThrow('configured temporary loop manager failed to start');

    writeV2Fixture(join(dir, 'fleet.yaml'), {
      roles: { PersistentLoop: { harness: 'fake', session: 'acp' } },
      loops: { progress: { roles: ['PersistentLoop'], interval: '1m', prompt: 'persistent' } },
    });
    const persistentDir = agentDir('PersistentLoop');
    mkdirSync(persistentDir, { recursive: true });
    const logs: string[] = [];
    const persistentWorld = fakeWorld({ exitCode: '0', exitFile: join(persistentDir, '.exit-status') });
    await expect(runOnce('PersistentLoop', {}, {
      ...persistentWorld.deps, log: line => logs.push(line),
    }))
      .resolves.toBeDefined();
    expect(logs.some(line => line.includes('scheduled loop manager unavailable'))).toBe(true);
  });


});

describe('runOnce monitor integration', () => {
  it.each([
    [false, false], [true, false], [true, true],
  ])('starts configured work after readiness without waiting for task completion (prior boot=%s, recorded work=%s)', async (priorBoot, priorWork) => {
    writeCfg({ A: { harness: 'fake', mission: 'Inspect the assigned fixture patch.' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    if (priorBoot) { seedBoundSession(d); writeFileSync(join(d, '.booted'), 'earlier run\n'); }
    // A restart alone is not continuity: only a worklog with entries is read back.
    writeFileSync(join(d, 'WORKLOG.md'), priorWork ? '- earlier milestone\n' : '');
    const world = fakeWorld();
    const prompts: string[] = [], logs: string[] = [];
    let completeReady!: (value: TurnResult) => void;
    const ready = new Promise<TurnResult>(resolve => { completeReady = resolve; });
    let admitted!: () => void;
    const admission = new Promise<void>(resolve => { admitted = resolve; });
    const start = world.deps.startAgentSession;
    world.deps.startAgentSession = async (...args) => {
      const session = await start(...args);
      session.queuePrompt = async text => {
        prompts.push(text);
        if (prompts.length === 1) {
          admitted(); return { promptId: 'ready', queuedBehind: 0, completion: ready };
        }
        return { promptId: 'work', queuedBehind: 0, completion: new Promise<TurnResult>(() => {}) };
      };
      return session;
    };
    const running = runOnce('A', {}, { ...world.deps, log: line => logs.push(line) });
    await admission;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Fleet readiness check');
    expect(world.monitor.ranPid).toBeNull();
    completeReady(turnResult(true, 'completed'));
    await running; // Task turn remains unsettled; supervisor still ran the monitor.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Readiness has already been announced');
    expect(prompts[0].includes('WORKLOG.md')).toBe(priorWork);
    expect(prompts[1].includes('WORKLOG.md')).toBe(priorWork);
    // The fake harness resumes: a restored conversation keeps the briefing it already read.
    expect(prompts[1]).toContain(priorBoot ? 'Your conversation was restored and already holds'
      : 'This is the one briefing read of this session');
    expect(world.monitor.ranPid).toBe(4242);
    expect(logs.some(line => line.includes('stage=readiness_turn_completed'))).toBe(true);
    expect(logs.some(line => line.includes('] up;'))).toBe(true);
  });

  it('reads the briefing in the session startup turns only: repeated mail wakes and a restart add no reread', async () => {
    writeCfg({ A: { harness: 'fake', mission: 'Inspect the assigned fixture patch.' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'WORKLOG.md'), '');
    const wake = (id: number) => formatNotificationLine([{ event: 'message_received', from: 'Peer', msg_id: id }]);
    const userTurn = 'Please also update the changelog.';
    const session = async (wakes: string[], exitCode = '1') => {
      // A clean exit and a non-zero exit both keep the conversation.
      const world = fakeWorld({ exitCode, exitFile: join(d, '.exit-status') }), prompts: string[] = [];
      const start = world.deps.startAgentSession, alive = world.deps.isAlive;
      // The session outlives its deliveries, so the control socket is still serving the user turn.
      let delivered = false;
      world.deps.isAlive = () => !delivered || alive();
      // The fake clock never yields; socket I/O needs the event loop while the session is held open.
      const sleep = world.deps.sleep;
      world.deps.sleep = async ms => { if (!delivered) await new Promise(r => setImmediate(r)); return sleep(ms); };
      world.deps.startAgentSession = async (...args) => {
        const live = await start(...args), queue = live.queuePrompt, liveAlive = live.isAlive;
        live.isAlive = () => !delivered || liveAlive();
        live.queuePrompt = async text => { prompts.push(text); return queue(text); };
        live.submitPrompt = async text => (await live.queuePrompt(text)).completion;
        return live;
      };
      world.deps.createMonitor = opts => ({
        prime: async () => {},
        run: async () => {
          for (const text of wakes) await opts.deps.delivery!.submit(text, { interrupt: false });
          // An ordinary user turn through the production control socket.
          const sent = await controlRequest(d, { command: 'submit_prompt', text: userTurn });
          expect(sent.ok).toBe(true);
          delivered = true;
        },
        stop: () => {},
      });
      const result = await runOnce('A', {}, world.deps);
      return { prompts, mode: result.mode };
    };
    const reads = (text: string) => /briefing\.md|WORKLOG\.md|ROUTINES\.md|routines|worklog/i.test(text);

    // Initial session: readiness, then the one task turn that reads the briefing.
    const first = await session([wake(1), wake(2), wake(3)]);
    expect(first.mode).toBe('fresh');
    expect(first.prompts).toHaveLength(6);
    expect(first.prompts[0]).toContain('Fleet readiness check');
    expect(first.prompts[1]).toContain(`Read and follow ${join(d, 'briefing.md')}`);
    expect(first.prompts[1]).not.toContain('WORKLOG.md');
    // Every later arrival is delivered verbatim, with no instruction-file read attached.
    expect(first.prompts.slice(2)).toEqual([wake(1), wake(2), wake(3), userTurn]);
    expect(first.prompts.slice(2).some(reads)).toBe(false);

    // Restart with recorded work: the restored conversation keeps its briefing.
    writeFileSync(join(d, 'WORKLOG.md'), '- opened the PR\n');
    expect(existsSync(join(d, '.booted'))).toBe(true);
    const restarted = await session([wake(4)], '0');
    expect(restarted.mode).toBe('resume');
    expect(restarted.prompts).toHaveLength(4);
    expect(restarted.prompts[0]).toContain('Fleet readiness check');
    for (const prompt of restarted.prompts.slice(0, 2)) {
      expect(prompt).toContain(`already holds ${join(d, 'briefing.md')}`);
      expect(prompt).not.toContain('Read and follow');
      expect(prompt).toContain(`${join(d, 'WORKLOG.md')} only as needed to recover your next action`);
    }
    expect(restarted.prompts.slice(2)).toEqual([wake(4), userTurn]);
    expect(restarted.prompts.slice(2).some(reads)).toBe(false);

    // Only an explicit fresh action replaces the previous conversation.
    expect(existsSync(join(d,'.booted'))).toBe(true);
    const prior=readFileSync(join(d,'.acp-session-id'),'utf8');
    applyRole(loadConfig().roles[0],{fresh:true});
    expect(existsSync(join(d, '.booted'))).toBe(false);
    const rotated = await session([wake(5)]);
    expect(readFileSync(join(d,'.acp-session-id'),'utf8')).not.toBe(prior);
    expect(rotated.mode).toBe('fresh');
    expect(rotated.prompts).toHaveLength(4);
    expect(rotated.prompts[0]).toContain(`read ${join(d, 'WORKLOG.md')} once for continuity`);
    expect(rotated.prompts[1]).toContain(`Read and follow ${join(d, 'briefing.md')}`);
    expect(rotated.prompts[1]).toContain(`read ${join(d, 'WORKLOG.md')} once for continuity`);
    expect(rotated.prompts.slice(2)).toEqual([wake(5), userTurn]);
  });

  it('restores continuity in a fresh conversation that has a retained worklog but no configured task', async () => {
    writeCfg({ A: { harness: 'fake', bio: 'Public charter only' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'WORKLOG.md'), '- earlier milestone\n');
    const world = fakeWorld(), prompts: string[] = [];
    const start = world.deps.startAgentSession;
    world.deps.startAgentSession = async (...args) => {
      const session = await start(...args), queue = session.queuePrompt;
      session.queuePrompt = async text => { prompts.push(text); return queue(text); };
      return session;
    };
    const result = await runOnce('A', {}, world.deps);
    expect(result.mode).toBe('fresh');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(`read ${join(d, 'WORKLOG.md')} once for continuity`);
  });

  it('leaves a fresh agent with no configured task idle after readiness', async () => {
    writeCfg({ A: { harness: 'fake', bio: 'Public charter only', persona: 'Preserve the custom charter.' } });
    mkdirSync(agentDir('A'), { recursive: true });
    const world = fakeWorld(), prompts: string[] = [];
    const start = world.deps.startAgentSession;
    world.deps.startAgentSession = async (...args) => {
      const session = await start(...args), queue = session.queuePrompt;
      session.queuePrompt = async text => { prompts.push(text); return queue(text); };
      return session;
    };
    await runOnce('A', {}, world.deps);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Fleet readiness check');
    expect(world.monitor.ranPid).toBe(4242);
  });

  it.each([false, true, 'after_tool'] as const)('defers %s wakes until startup success while keeping the early baseline', async policy => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'fleet', interrupt: policy } } });
    mkdirSync(agentDir('A'), { recursive: true });
    const world = fakeWorld();
    let finish!: (value: TurnResult) => void;
    const terminal = new Promise<TurnResult>(r => { finish = r; });
    let admitted!: () => void;
    const admission = new Promise<void>(r => { admitted = r; });
    let startupComplete = false, primed = 0, deliveries = 0;
    const arrivals: string[] = [];
    const startSession = world.deps.startAgentSession;
    world.deps.startAgentSession = async (...args) => {
      const session = await startSession(...args);
      const queue = session.queuePrompt;
      session.queuePrompt = async text => {
        if (text.startsWith('Fleet readiness check')) {
          arrivals.push('arrived after baseline during startup'); admitted();
          return { promptId:'startup', queuedBehind:0, completion:terminal };
        }
        expect(startupComplete).toBe(true); deliveries++; return queue(text);
      };
      session.submitPrompt = async text => (await session.queuePrompt(text)).completion;
      return session;
    };
    world.deps.createMonitor = opts => ({
      prime: async () => { primed++; },
      run: async () => {
        expect(startupComplete).toBe(true);
        for (const text of arrivals) await opts.deps.delivery!.submit(text, { interrupt:policy });
      },
      stop: () => {},
    });
    const running = runOnce('A', {}, world.deps);
    await admission;
    expect(primed).toBe(1); expect(deliveries).toBe(0);
    startupComplete = true; finish(turnResult(true, 'completed'));
    await running;
    expect(primed).toBe(1); expect(deliveries).toBe(1);
  });

  it.each(['failed', 'refused', 'cancelled'] as const)('never starts monitor delivery after %s startup', async outcome => {
    writeCfg({ A: { harness:'fake' } }); mkdirSync(agentDir('A'), { recursive:true });
    const world = fakeWorld(); const startSession = world.deps.startAgentSession;
    world.deps.startAgentSession = async (...args) => {
      const session = await startSession(...args);
      session.queuePrompt = async () => ({promptId:'startup', queuedBehind:0, completion:Promise.resolve(turnResult(false,outcome))});
      return session;
    };
    await expect(runOnce('A', {}, world.deps)).rejects.toThrow(`startup prompt ${outcome}`);
    expect(world.monitor.ranPid).toBeNull(); expect(world.monitor.stopped).toBe(true);
  });

  it('does not start monitor delivery when shutdown was requested during startup', async () => {
    writeCfg({ A: { harness:'fake' } }); mkdirSync(agentDir('A'), {recursive:true});
    const world = fakeWorld();
    await runOnce('A', {}, {...world.deps, shouldStop:()=>true});
    expect(world.monitor.ranPid).toBeNull(); expect(world.monitor.stopped).toBe(true);
  });

  it('primes the monitor before creating the session and stops it after pid death', async () => {
    writeCfg({ A: { harness: 'fake' } });   // monitor.mode defaults to fleet
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, monitor } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(monitor.constructed).toBe(1);
    expect(monitor.primedBeforeSession).toBe(true);   // cursor primed before adapter start
    expect(monitor.ranPid).toBe(4242);
    expect(monitor.stopped).toBe(true);               // stopped when the pane pid died
  });

  it('uses supervisor wake delivery even for a legacy native monitor setting', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'native' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, monitor } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(monitor.constructed).toBe(1);
  });

  it('retains the cursor when a legacy native setting is changed to fleet', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'native' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    await runOnce('A', {}, fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') }).deps);

    writeCfg({ A: { harness: 'fake', monitor: { mode: 'fleet' } } });
    const { deps, monitor } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(monitor.resetCursor).toBe(false);
  });

  it('does not request a cursor reset across fleet-to-fleet restarts', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'fleet' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });

    const first = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, first.deps);
    expect(first.monitor.resetCursor).toBe(false);

    const second = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, second.deps);
    expect(second.monitor.resetCursor).toBe(false);
  });

  it('passes service env plus role daemon-profile overrides to the monitor', async () => {
    const savedPort = process.env.OURS_PORT;
    const savedToken = process.env.OURS_API_TOKEN;
    process.env.OURS_PORT = '3001';
    process.env.OURS_API_TOKEN = 'service-token';
    try {
      writeCfg({
        A: {
          harness: 'fake',
          env: {
            OURS_PORT: '4555',
            OURS_API_TOKEN: 'role-token',
            OURS_CONFIG: '/role/ours.json',
            OURS_STATE_DIR: '/role/state',
          },
        },
      });
      const d = agentDir('A'); mkdirSync(d, { recursive: true });
      const { deps, monitor } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
      await runOnce('A', {}, deps);
      expect(monitor.env?.OURS_PORT).toBe('4555');
      expect(monitor.env?.OURS_API_TOKEN).toBe('role-token');
      expect(monitor.env?.OURS_CONFIG).toBe('/role/ours.json');
      expect(monitor.env?.OURS_STATE_DIR).toBe('/role/state');
      expect(monitor.env?.PATH).toBe(process.env.PATH); // inherited service env remains present
    } finally {
      if (savedPort === undefined) delete process.env.OURS_PORT;
      else process.env.OURS_PORT = savedPort;
      if (savedToken === undefined) delete process.env.OURS_API_TOKEN;
      else process.env.OURS_API_TOKEN = savedToken;
    }
  });
});

describe('temporary identity retirement', () => {
  const writeTemp = (name: string) => {
    const d = agentDir(name, true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name, harness: 'fake', session: 'acp', identity: name,
      monitor: { mode: 'native' }, sourceFile: '(temp)',
    }));
    return d;
  };

  it('closes a live temp session only after a sustained absence of its observed identity', async () => {
    const d = writeTemp('T');
    const world = fakeWorld({ lifeChecks: 100, exitFile: join(d, '.exit-status') });
    let probes = 0;
    world.deps.fetch = async url => {
      expect(url).toContain('/identities');
      const identities = probes++ === 0
        ? [{ id: agentId('T'), name: 'T', temporary: true }] : [{ id: agentId('Other'), name: 'Other' }];
      return { status: 200, ok: true, json: async () => ({ identities }) };
    };

    const result = await runOnce('T', { temp: true }, world.deps);

    expect(result.retirementReason).toBe('identity-closed');
    expect(result.elapsedSecs).toBeGreaterThanOrEqual(TEMP_IDENTITY_CLOSE_DEBOUNCE_MS / 1000);
    expect(probes).toBeGreaterThan(2);
    expect(world.paneCommands).toHaveLength(1);
  });

  it('starts the five-second absence debounce when the authoritative response completes', async () => {
    const d = writeTemp('T');
    const world = fakeWorld({ lifeChecks: 100, exitFile: join(d, '.exit-status') });
    let reads = 0;
    let absentAt = 0;
    world.deps.fetch = async () => {
      const read = reads++;
      if (read === 1) { await world.deps.sleep(6000); absentAt = world.deps.now(); }
      return { status: 200, ok: true, json: async () => ({
        identities: [{ id: agentId(read === 0 ? 'T' : 'Other') }],
      }) };
    };
    const result = await runOnce('T', { temp: true }, world.deps);
    expect(result.retirementReason).toBe('identity-closed');
    expect(world.deps.now() - absentAt).toBeGreaterThanOrEqual(TEMP_IDENTITY_CLOSE_DEBOUNCE_MS);
  });

  it('cancels in-flight generation recovery on temp stop and fences late completion', async () => {
    const d = writeTemp('T');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const world = fakeWorld({ lifeChecks: 100, exitFile: join(d, '.exit-status'), recoveryGate: gate });
    let probes = 0;
    world.deps.probeGeneration = async () => ({ state: 'ready' as const, generation: {
      bootId: probes++ === 0 ? 'boot-1' : 'boot-2', pid: probes, startedAt: probes, stateDir: dir,
    } });
    world.deps.shouldStop = () => true;
    const result = await runOnce('T', { temp: true }, world.deps);
    expect(result.retirementReason).toBe('supervisor-signal');
    expect(world.managedRecoveries).toHaveLength(1);
    const statusPath = join(d, '.daemon-recovery.json');
    const before = readFileSync(statusPath, 'utf8');
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(readFileSync(statusPath, 'utf8')).toBe(before);
    expect(JSON.parse(before).state).toBe('cancelled');
  });

  it('uses first observed presence as readiness even when a cold bind exceeds the former 30s grace', async () => {
    const d = writeTemp('T');
    const world = fakeWorld({ lifeChecks: 200, exitCode: '0', exitFile: join(d, '.exit-status') });
    let probes = 0;
    world.deps.fetch = async () => {
      const probe = probes++;
      const identities = probe < 20
        ? [{ id: agentId('Other'), name: 'Other' }]
        : probe === 20 ? [{ id: agentId('T'), name: 'T', temporary: true }] : [{ id: agentId('Other'), name: 'Other' }];
      return { status: 200, ok: true, json: async () => ({ identities }) };
    };

    const result = await runOnce('T', { temp: true }, world.deps);

    expect(result.retirementReason).toBe('identity-closed');
    expect(result.elapsedSecs).toBeGreaterThan(40);
    expect(probes).toBeGreaterThan(20);
    expect(world.paneCommands).toHaveLength(1);
  });

  it('does not retire before the identity readiness gate is reached', async () => {
    const d = writeTemp('T');
    const world = fakeWorld({ lifeChecks: 100, exitCode: '0', exitFile: join(d, '.exit-status') });
    let probes = 0;
    world.deps.fetch = async () => {
      probes++;
      return { status: 200, ok: true, json: async () => ({ identities: [{ id: agentId('Other'), name: 'Other' }] }) };
    };

    const result = await runOnce('T', { temp: true }, world.deps);

    expect(result.retirementReason).toBeUndefined();
    expect(result.elapsedSecs).toBeGreaterThan(30);
    expect(probes).toBeLessThan(result.elapsedSecs * 2); // no former 2 requests/second hot loop
  });

  it('does not false-retire from a valid-but-empty daemon index after readiness', async () => {
    const d = writeTemp('T');
    const world = fakeWorld({ lifeChecks: 40, exitCode: '0', exitFile: join(d, '.exit-status') });
    let probes = 0;
    world.deps.fetch = async () => {
      const identities = probes++ === 0 ? [{ id: agentId('T'), name: 'T', temporary: true }] : [];
      return { status: 200, ok: true, json: async () => ({ identities }) };
    };

    const result = await runOnce('T', { temp: true }, world.deps);

    expect(result.retirementReason).toBeUndefined();
    expect(result.elapsedSecs).toBeGreaterThan(TEMP_IDENTITY_CLOSE_DEBOUNCE_MS / 1000);
    expect(probes).toBeLessThanOrEqual(Math.ceil(result.elapsedSecs * 1000 / TEMP_IDENTITY_POLL_MS) + 1);
  });

  it('never probes or changes a permanent role lifecycle', async () => {
    writeCfg({ A: { harness: 'fake', monitor: { mode: 'native' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const world = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    let probes = 0;
    world.deps.fetch = async () => {
      probes++;
      return { status: 200, ok: true, json: async () => ({ identities: [] }) };
    };

    await runOnce('A', {}, world.deps);

    expect(probes).toBe(0);
  });
});

describe('reserveLaunchSlot (start gate)', () => {
  const gateDeps = (clock: { t: number }) => ({
    now: () => clock.t,
    sleep: async (ms: number) => { clock.t += ms; },
    log: () => {},
  });

  it('returns now for a lone start and records the timestamp', async () => {
    const clock = { t: 1000 };
    const t = await reserveLaunchSlot(dir, 5000, gateDeps(clock));
    expect(t).toBe(1000);                                   // zero wait for a lone launch
    expect(readFileSync(join(dir, '.last-launch'), 'utf8').trim()).toBe('1000');
  });

  it('spaces successive launches by staggerMs (concurrent boot burst)', async () => {
    const clock = { t: 1000 };                              // clock held: all "arrive" together
    const deps = gateDeps(clock);
    const t1 = await reserveLaunchSlot(dir, 5000, deps);
    const t2 = await reserveLaunchSlot(dir, 5000, deps);
    const t3 = await reserveLaunchSlot(dir, 5000, deps);
    expect([t1, t2, t3]).toEqual([1000, 6000, 11000]);      // spread out by 5000ms each
  });

  it('does not delay a lone start that follows a long idle gap', async () => {
    writeFileSync(join(dir, '.last-launch'), '500');        // ancient prior launch
    const clock = { t: 100000 };
    const t = await reserveLaunchSlot(dir, 5000, gateDeps(clock));
    expect(t).toBe(100000);                                 // max(now, 500+5000) = now
  });

  it('breaks a stale lock left by a crashed launcher instead of deadlocking', async () => {
    mkdirSync(join(dir, '.launch-gate.lock'), { recursive: true });
    writeFileSync(join(dir, '.launch-gate.lock', 'ts'), '0');  // lock stamped far in the past
    const clock = { t: 100000 };                               // now ≫ staleMs ⇒ steal it
    const t = await reserveLaunchSlot(dir, 1000, gateDeps(clock));
    expect(t).toBe(100000);
    expect(existsSync(join(dir, '.launch-gate.lock'))).toBe(false);  // released
  });
});

describe('runOnce start-stagger', () => {
  it('runs the launch through the gate when start_stagger_ms is set (lone = no real wait)', async () => {
    writeV2Fixture(join(dir, 'fleet.yaml'), { start_stagger_ms: 5000, roles: { A: { harness: 'fake' } } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps, paneCommands } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(paneCommands).toHaveLength(1);                                  // launched
    expect(existsSync(join(stateRoot(), '.last-launch'))).toBe(true);      // gate engaged
  });

  it('touches no launch gate when start_stagger_ms is unset (default behavior)', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A'); mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runOnce('A', {}, deps);
    expect(existsSync(join(stateRoot(), '.last-launch'))).toBe(false);
  });
});

describe('runOnce config-path fallback', () => {
  it('falls back to the .config-path marker when no -c is given (systemd restart path)', async () => {
    // Default ~/fleet.yaml has no role A at all — only the custom file does.
    writeCfg({});
    const customCfg = join(dir, 'custom.yaml');
    writeV2Fixture(customCfg, { roles: { A: { harness: 'fake' } } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.config-path'), customCfg + '\n');
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    // No opts.configPath passed — this is exactly what systemd's `_run A` does.
    await expect(runOnce('A', {}, deps)).resolves.not.toThrow();
  });

  it('an explicit configPath still wins over the marker', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const staleCfg = join(dir, 'stale.yaml');
    writeFileSync(staleCfg, stringify({ roles: {} }));   // no A here
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, '.config-path'), staleCfg + '\n');
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await expect(runOnce('A', { configPath: join(dir, 'fleet.yaml') }, deps)).resolves.not.toThrow();
  });

  it('no marker + no explicit path falls back to the default config, unchanged', async () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await expect(runOnce('A', {}, deps)).resolves.not.toThrow();
  });
});

describe('runTemp', () => {
  it('starts a non-resumable Hermes session fresh and keeps it (identity, history) when its worker ends', async () => {
    const original = getAdapter('fake');
    registerAdapter({ ...original, id: 'hermes-finite-fixture', supportsResume: false });
    const name = 'HermesFinite', d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'hermes-finite-fixture', session: 'acp' }));
    prepareTempSupervisor(d, name);
    let stop = false;
    const world = fakeWorld({ lifeChecks: 30, exitFile: join(d, '.exit-status') });
    const attempt = async (...args: Parameters<typeof runOnce>) => {
      const result = await runOnce(...args); stop = true; return result;
    };
    const release = vi.fn();
    await runTemp(name, { ...world.deps, shouldStop: () => stop, suspendOnStop: true, releaseAgentOurs: release }, attempt);
    expect(world.starts[0].mode).toBe('fresh');
    expect(world.submittedPrompts[0]).toContain('Fleet readiness check.');
    // LC #1086: a finite worker never deletes the session; only its conversation cannot be continued.
    expect(release).not.toHaveBeenCalled(); expect(existsSync(join(d, 'role.yaml'))).toBe(true);
    expect(existsSync(join(d, DURABLE_SESSION_FILE))).toBe(true);
  });

  it('runs from the tmp snapshot and archives evidence outside the live roster afterwards', async () => {
    const d = agentDir('T', true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'),
      stringify({ name: 'T', harness: 'fake', identity: 'T', sourceFile: 'tmp' }));
    const { deps } = fakeWorld({ exitCode: '0', exitFile: join(d, '.exit-status') });
    await runTemp('T', deps);
    expect(existsSync(d)).toBe(false);
    const archiveRoot = join(stateRoot(), 'recovery', 'temporary');
    const archived = readdirSync(archiveRoot).find(name => name.includes('-T-'))!;
    expect(readFileSync(join(archiveRoot, archived, 'termination.jsonl'), 'utf8'))
      .toContain('"reason":"session-ended"');
    expect(readFileSync(join(archiveRoot, 'terminations.jsonl'), 'utf8'))
      .toContain('"role":"T"');
  });

  it('settles the supervisor and archives an explicit closed-identity retirement', async () => {
    const d = agentDir('Closed', true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name: 'Closed', harness: 'fake', identity: 'Closed', monitor: { mode: 'native' },
      sourceFile: 'tmp',
    }));
    const { deps } = fakeWorld({ lifeChecks: 100, exitFile: join(d, '.exit-status') });
    let probes = 0;
    deps.fetch = async () => ({
      status: 200, ok: true,
      json: async () => ({ identities: probes++ === 0
        ? [{ id: agentId('T'), name: 'Closed', temporary: true }] : [{ id: agentId('Other'), name: 'Other' }] }),
    });

    await runTemp('Closed', deps);

    expect(existsSync(d)).toBe(false);
    const archiveRoot = join(stateRoot(), 'recovery', 'temporary');
    const archived = readdirSync(archiveRoot).find(name => name.includes('-Closed-'))!;
    expect(readFileSync(join(archiveRoot, archived, 'termination.jsonl'), 'utf8'))
      .toContain('"reason":"identity-closed"');
  });

  it('retains a resumable standalone session when its worker ends: no archive, no identity release, resumable context', async () => {
    const name = 'Durable', d = agentDir(name, true); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session: 'acp', sourceFile: 'tmp' }));
    prepareTempSupervisor(d, name);
    writeFileSync(join(d, TEMP_STOP_REQUEST_FILE), JSON.stringify({ version: 1, reason: 'operator-stop' }));
    let stop = false;
    const world = fakeWorld({ lifeChecks: 30, exitFile: join(d, '.exit-status') });
    const attempt = async (...args: Parameters<typeof runOnce>) => {
      const result = await runOnce(...args); stop = true; return result;
    };
    const release = vi.fn();
    const logs: string[] = [];
    await runTemp(name, { ...world.deps, log: line => logs.push(line), shouldStop: () => stop, suspendOnStop: true, releaseAgentOurs: release }, attempt);
    expect(release).not.toHaveBeenCalled();
    expect(existsSync(join(d, 'role.yaml'))).toBe(true);
    expect(existsSync(join(d, DURABLE_SESSION_FILE))).toBe(true);
    expect(existsSync(join(d, TEMP_STOP_REQUEST_FILE))).toBe(false);
    expect(existsSync(join(stateRoot(), 'recovery', 'temporary'))).toBe(false);
    expect(logs.some(line => line.includes('session retained'))).toBe(true);
  });

  it('retains the logical agent on supervisor recycle', async () => {
    const d = agentDir('Recycle', true);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'role.yaml'), stringify({
      name: 'Recycle', harness: 'fake', identity: 'Recycle', sourceFile: 'tmp',
    }));
    const logs: string[] = [];
    await expect(runTemp('Recycle', { log: line => logs.push(line) }, async () => {
      throw new SupervisorRecycleRequiredError();
    })).rejects.toBeInstanceOf(SupervisorRecycleRequiredError);
    expect(existsSync(d)).toBe(true);
    expect(existsSync(join(stateRoot(), 'recovery', 'temporary'))).toBe(false);
  });
});

describe('restart-loop containment', () => {
  /** A fake clock and a fake child, so the policy is tested, not the sessions. */
  function supervisorWorld(stateDir: string, opts: {
    /** Seconds each attempt "lasts", by attempt index. Last value repeats. */
    durations?: number[];
    /** Attempts after which the loop stops (default: 20, a runaway guard). */
    stopAfter?: number;
    /** Attempt indices whose session rotated its resume state. */
    rotatesAt?: number[];
    throwAt?: number[];
  } = {}) {
    const durations = opts.durations ?? [0];
    const sleeps: number[] = [];
    const attempts: Array<{ allowResumeRotation?: boolean }> = [];
    const logs: string[] = [];
    let clock = 0;
    const deps: Partial<RunnerDeps> = {
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
      now: () => clock,
      log: (l: string) => { logs.push(l); },
      // Stop once the breaker has opened: the real loop then holds down forever
      // on purpose, which against a fake clock is an infinite spin.
      shouldStop: () => attempts.length >= (opts.stopAfter ?? 20)
        || readRestartLedger(stateDir).circuit === 'open',
    };
    const attempt = async (
      _n: string, o: { allowResumeRotation?: boolean },
    ): Promise<AttemptResult> => {
      const i = attempts.length;
      attempts.push({ allowResumeRotation: o.allowResumeRotation });
      if (opts.throwAt?.includes(i)) throw new Error('could not start the session');
      const secs = durations[Math.min(i, durations.length - 1)];
      clock += secs * 1000;
      return {
        elapsedSecs: secs,
        exit: { version: 1, class: 'program-exit', code: 1, detail: 'exited with code 1' },
        rotated: opts.rotatesAt?.includes(i) ?? false,
        mode: 'resume',
      };
    };
    return { deps, attempt, sleeps, attempts, logs };
  }

  const setup = () => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    return d;
  };

  it.each(['SIGTERM', 'SIGINT'] as const)
  ('finishes the current attempt without restarting after %s', async signal => {
    const d = setup();
    const before = process.listeners(signal);
    let attempts = 0;
    let shutdownObserved = false;
    const sleeps: number[] = [];
    await runSupervised('A', {}, {
      shouldStop: () => attempts >= 2,
      sleep: async ms => { sleeps.push(ms); },
      log: () => {},
    }, async (_name, _opts, deps) => {
      attempts++;
      process.emit(signal);
      shutdownObserved = deps.shouldStop?.() ?? false;
      return { elapsedSecs: 0, rotated: false, mode: 'resume',
        exit: { version: 1, class: 'program-exit', code: 0, detail: 'stopped' } };
    });
    expect(shutdownObserved).toBe(true);
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(0);
    expect(existsSync(join(d, RUN_MARKER_FILE))).toBe(false);
    expect(process.listeners(signal)).toEqual(before);
  });

  it('grows the delay exponentially, bounded', () => {
    expect(backoffFor(0)).toBe(0);
    expect(backoffFor(1)).toBe(2_000);
    expect(backoffFor(2)).toBe(4_000);
    expect(backoffFor(3)).toBe(8_000);
    expect(backoffFor(4)).toBe(16_000);
    expect(backoffFor(5)).toBe(32_000);
    expect(backoffFor(99)).toBe(60_000);          // bounded
  });

  it('escapes the in-process loop for supervisor recycle without touching the restart circuit', async () => {
    const d = setup();
    const logs: string[] = [];
    let attempts = 0;
    const attempt = async (): Promise<AttemptResult> => {
      attempts++;
      throw new SupervisorRecycleRequiredError();
    };
    await expect(runSupervised('A', {}, {
      now: () => 1_000,
      sleep: async () => { throw new Error('must not back off or hold down'); },
      shouldStop: () => false,
      log: line => logs.push(line),
    }, attempt)).rejects.toBeInstanceOf(SupervisorRecycleRequiredError);
    expect(attempts).toBe(1);
    expect(readRestartLedger(d)).toMatchObject({
      consecutiveImmediateFailures: 0,
      circuit: 'closed',
      nextDelayMs: 0,
      lastReason: SUPERVISOR_RECYCLE_REQUIRED,
    });
    expect(logs).toContainEqual(expect.stringContaining(SUPERVISOR_RECYCLE_REQUIRED));
    expect(existsSync(join(d, RUN_MARKER_FILE))).toBe(false);
  });

  it('an immediate-exit program reaches exactly N attempts, then holds down', async () => {
    const d = setup();
    const w = supervisorWorld(d, { durations: [0.1] });
    const ledger = await runSupervised('A', {}, w.deps, w.attempt);

    expect(w.attempts).toHaveLength(RESTART_FAIL_THRESHOLD);   // exactly N child attempts
    expect(ledger.circuit).toBe('open');
    expect(ledger.consecutiveImmediateFailures).toBe(RESTART_FAIL_THRESHOLD);
    expect(ledger.lastReason).toContain('exited with code 1');
    expect(Number.isNaN(Date.parse(ledger.openedAt!))).toBe(false);   // dated reason
    // Backoff was applied between attempts, growing, and never after the open.
    expect(w.sleeps).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(w.logs.some(l => l.includes('HELD DOWN'))).toBe(true);
  });

  it('stays held down without starting another child', async () => {
    const d = setup();
    const boot = supervisorWorld(d, { durations: [0.1] });
    await runSupervised('A', {}, boot.deps, boot.attempt);
    expect(readRestartLedger(d).circuit).toBe('open');

    // A fresh runner process (e.g. the host rebooted) must honour the ledger.
    const w = supervisorWorld(d, { stopAfter: 1 });
    let polls = 0;
    w.deps.shouldStop = () => ++polls > 3;
    await runSupervised('A', {}, w.deps, w.attempt);
    expect(w.attempts).toHaveLength(0);            // no child was started at all
  });

  it('the ledger survives a runner restart and keeps counting', async () => {
    const d = setup();
    // Two separate runner "processes", two attempts each.
    for (let i = 0; i < 2; i++) {
      const w = supervisorWorld(d, { durations: [0.1], stopAfter: 2 });
      await runSupervised('A', {}, w.deps, w.attempt);
    }
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(4);
    expect(readRestartLedger(d).circuit).toBe('closed');       // one short of N

    const w = supervisorWorld(d, { durations: [0.1], stopAfter: 1 });
    await runSupervised('A', {}, w.deps, w.attempt);
    expect(readRestartLedger(d).circuit).toBe('open');         // the 5th opens it
  });

  it('an explicit reset closes the circuit and releases a held-down runner', async () => {
    const d = setup();
    const first = supervisorWorld(d, { durations: [0.1] });
    await runSupervised('A', {}, first.deps, first.attempt);
    expect(readRestartLedger(d).circuit).toBe('open');

    resetRestartLedger(d);
    expect(readRestartLedger(d).circuit).toBe('closed');
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(0);

    const w = supervisorWorld(d, { durations: [0.1], stopAfter: 1 });
    await runSupervised('A', {}, w.deps, w.attempt);
    expect(w.attempts).toHaveLength(1);            // it starts children again
  });

  it('a session that runs for a while clears the streak', async () => {
    const d = setup();
    // Four instant failures, then one long session, then instant failures again.
    const w = supervisorWorld(d, { durations: [0.1, 0.1, 0.1, 0.1, 999, 0.1], stopAfter: 7 });
    await runSupervised('A', {}, w.deps, w.attempt);
    // Without the reset, 7 instant failures would have opened the circuit.
    expect(readRestartLedger(d).circuit).toBe('closed');
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(2);
  });

  it('does not let near-threshold failures reset an active restart streak', async () => {
    const d = setup();
    // FleetCoordinator's 2026-08-16 loop crossed the adapter's 20s immediate
    // boundary by small amounts between faster deaths. Each crossing used to
    // erase the durable count, so this sequence could repeat forever at 1/5 or
    // 2/5 despite never sustaining a useful session.
    const w = supervisorWorld(d, {
      durations: [17.3, 19.5, 20.3, 40.7, 32.3],
      stopAfter: RESTART_FAIL_THRESHOLD,
    });

    const ledger = await runSupervised('A', {}, w.deps, w.attempt);

    expect(w.attempts).toHaveLength(RESTART_FAIL_THRESHOLD);
    expect(ledger.circuit).toBe('open');
    expect(ledger.consecutiveImmediateFailures).toBe(RESTART_FAIL_THRESHOLD);
    expect(w.sleeps).toEqual([2_000, 4_000, 8_000, 16_000]);
  });

  /**
   * FleetRetrospector was OOM-killed at 07:35:49 on 2026-08-17 and restarted by
   * systemd at 07:35:57. `.booted` still read 07:05:43 and the ledger still read
   * `consecutiveImmediateFailures: 0, updatedAt: 07:05:40` — both indicators
   * described the run that had died, because both are only written at attempt
   * boundaries inside a living supervisor process.
   */
  it('records an abrupt termination the previous supervisor never survived to write', async () => {
    const d = setup();
    // A supervisor that was killed: its run marker is still on disk, owned by a
    // pid that is not ours.
    writeFileSync(join(d, RUN_MARKER_FILE), JSON.stringify({
      version: 1, pid: process.pid + 1, startedAt: '2026-08-17T07:05:40.000Z',
    }) + '\n');
    writeRestartLedger(d, {
      version: 1, consecutiveImmediateFailures: 0, lastReason: '', nextDelayMs: 0,
      resumeDiscarded: false, circuit: 'closed', updatedAt: '2026-08-17T07:05:40.293Z',
    });

    const w = supervisorWorld(d, { durations: [100], stopAfter: 1 });
    await runSupervised('A', {}, w.deps, w.attempt);

    const ledger = readRestartLedger(d);
    expect(ledger.lastTermination?.class).toBe('abrupt');
    expect(ledger.lastTermination?.runStartedAt).toBe('2026-08-17T07:05:40.000Z');
    expect(ledger.abruptTerminations).toBe(1);
    expect(ledger.updatedAt).not.toBe('2026-08-17T07:05:40.293Z');
    expect(w.logs.some(l => l.includes('ended abruptly'))).toBe(true);
    // A long, healthy attempt clears the failure streak — and must not erase
    // the fact that the role died and came back.
    expect(ledger.consecutiveImmediateFailures).toBe(0);
    expect(existsSync(join(d, RUN_MARKER_FILE))).toBe(false);   // orderly exit released it
  });

  it('reports a clean previous run when no marker was left behind', async () => {
    const d = setup();
    const w = supervisorWorld(d, { durations: [100], stopAfter: 1 });
    await runSupervised('A', {}, w.deps, w.attempt);

    const ledger = readRestartLedger(d);
    expect(ledger.lastTermination?.class).toBe('clean');
    expect(ledger.abruptTerminations ?? 0).toBe(0);
  });

  it('keeps the abrupt-termination record across an operator ledger reset', () => {
    const d = setup();
    writeRestartLedger(d, {
      version: 1, consecutiveImmediateFailures: 3, lastReason: 'boom', nextDelayMs: 8_000,
      resumeDiscarded: false, circuit: 'open', updatedAt: '2026-08-17T07:35:57.000Z',
      abruptTerminations: 2,
      lastTermination: {
        class: 'abrupt', detail: 'killed', observedAt: '2026-08-17T07:35:57.000Z',
      },
    });

    resetRestartLedger(d);

    const ledger = readRestartLedger(d);
    expect(ledger.circuit).toBe('closed');
    expect(ledger.consecutiveImmediateFailures).toBe(0);
    expect(ledger.abruptTerminations).toBe(2);
    expect(ledger.lastTermination?.class).toBe('abrupt');
  });

  it('closes an active streak after the full recovery window', async () => {
    const d = setup();
    // fake's 20s fast-fail threshold × five tolerated attempts = 100s.
    const w = supervisorWorld(d, {
      durations: [17, 100, 17], rotatesAt: [0], stopAfter: 3,
    });

    await runSupervised('A', {}, w.deps, w.attempt);

    expect(readRestartLedger(d)).toMatchObject({
      circuit: 'closed', consecutiveImmediateFailures: 1, resumeDiscarded: false,
    });
    expect(w.attempts.map(a => a.allowResumeRotation)).toEqual([true, false, true]);
  });

  it('discards resume state at most once in a failure sequence', async () => {
    const d = setup();
    const w = supervisorWorld(d, { durations: [0.1], rotatesAt: [0] });
    await runSupervised('A', {}, w.deps, w.attempt);
    // The first attempt was allowed to rotate; every later one was not.
    expect(w.attempts[0].allowResumeRotation).toBe(true);
    expect(w.attempts.slice(1).every(a => a.allowResumeRotation === false)).toBe(true);
  });

  it('allows rotation again once the streak is broken', async () => {
    const d = setup();
    const w = supervisorWorld(d, { durations: [0.1, 999, 0.1], rotatesAt: [0], stopAfter: 3 });
    await runSupervised('A', {}, w.deps, w.attempt);
    expect(w.attempts[0].allowResumeRotation).toBe(true);
    expect(w.attempts[1].allowResumeRotation).toBe(false);   // still inside the streak
    expect(w.attempts[2].allowResumeRotation).toBe(true);    // long session reset it
  });

  it('a session that cannot even start counts as an immediate failure', async () => {
    const d = setup();
    const w = supervisorWorld(d, { durations: [0.1], throwAt: [0, 1, 2, 3, 4] });
    await runSupervised('A', {}, w.deps, w.attempt);
    const ledger = readRestartLedger(d);
    expect(ledger.circuit).toBe('open');
    expect(ledger.startupFailure).toBe('adapter');
    expect(ledger.lastReason).toContain('could not start the session');
  });

  it('a corrupt ledger starts clean instead of taking the role down', () => {
    const d = setup();
    writeFileSync(join(d, '.restart-ledger.json'), '{not json');
    expect(readRestartLedger(d)).toMatchObject({ circuit: 'closed', consecutiveImmediateFailures: 0 });
  });
});

describe('built-in self-reminders in the runner', () => {
  const runtime = { lifetime: 'temporary' as const, instance: 'reminder-instance', cid: `${agentId('Reminder')}@${'d'.repeat(64)}`, action: 'reminder-action' };

  /** A temp role with one reminder already due when the runner starts. */
  function reminderWorld(name: string, opts: { startup?: TurnResult; permanent?: { instance: string; seed: boolean } } = {}) {
    const d = agentDir(name, !opts.permanent); mkdirSync(d, { recursive: true });
    const owner = opts.permanent
      ? { role: name, ...runtime, lifetime: 'permanent' as const, instance: opts.permanent.instance }
      : { role: name, ...runtime };
    if (opts.permanent) writeCfg({ [name]: { harness: 'fake', session: 'acp' } });
    else {
      writeFileSync(join(d, 'role.yaml'), stringify({ name, identity: name, harness: 'fake', session: 'acp' }));
      prepareTempSupervisor(d, name, { taskId: 'task', creationActionId: 'action' });
    }
    let reminder: ReturnType<ReminderStore['create']>['reminder'] | undefined;
    if (!opts.permanent || opts.permanent.seed) {
      const store = new ReminderStore(d, owner, () => -60_000);
      reminder = store.create('due-at-start', { title: 'T', local_time: '1970-01-01T00:00', time_zone: 'UTC' }).reminder;
    }
    const world = fakeWorld({ lifeChecks: 40, exitFile: join(d, '.exit-status') });
    const bound: Array<ReminderToolBackend | undefined> = [];
    const prepare = world.deps.prepareAgentOurs;
    world.deps.prepareAgentOurs = (async (...args: Parameters<typeof prepare>) => {
      const service = await prepare(...args);
      Object.assign(service.runtime, { snapshot: owner });
      service.setReminders = backend => { bound.push(backend); };
      return service;
    }) as typeof prepare;
    const order: string[] = [];
    const start = world.deps.startAgentSession;
    world.deps.startAgentSession = (async (...args: Parameters<typeof start>) => {
      const session = await start(...args) as SessionHandle & { queuePrompt: any };
      const queue = session.queuePrompt;
      session.queuePrompt = async (text: string, options: { releaseGuard?: () => boolean; origin?: { kind: string } } = {}) => {
        if (options.origin?.kind === 'startup') {
          order.push('startup');
          if (opts.startup) return { promptId: 'startup', queuedBehind: 0, completion: Promise.resolve(opts.startup) };
          return queue(text, options);
        }
        // Emulate the session's release: the guard decides whether it is sent.
        if (options.releaseGuard && !options.releaseGuard()) order.push('refused');
        else order.push(text.startsWith('[fleet-reminder]') ? 'reminder' : 'prompt');
        return queue(text, options);
      };
      return session;
    }) as typeof start;
    const sleep = world.deps.sleep;
    world.deps.sleep = async (ms: number) => { await sleep(ms); await new Promise(resolve => setTimeout(resolve, 1)); };
    return { d, reminder: reminder!, world, bound, order, owner };
  }

  it('hosts the experimental background checks in a permanent agent only, after its startup turn, until it ends', async () => {
    const calls: string[] = [];
    const start = vi.spyOn(AntsManager.prototype, 'start').mockImplementation(() => { calls.push('start'); });
    const stop = vi.spyOn(AntsManager.prototype, 'stop').mockImplementation(() => { calls.push('stop'); });
    try {
      const permanent = reminderWorld('Checked', { permanent: { instance: 'fresh', seed: false } });
      await runOnce('Checked', {}, permanent.world.deps).catch(() => undefined);
      expect(permanent.order[0]).toBe('startup');
      expect(calls[0]).toBe('start');
      expect(calls.at(-1)).toBe('stop');
      calls.length = 0;
      const failed = reminderWorld('Unstarted', { permanent: { instance: 'fresh', seed: false }, startup: turnResult(true, 'refused') });
      await runOnce('Unstarted', {}, failed.world.deps).catch(() => undefined);
      expect(calls).not.toContain('start');
      calls.length = 0;
      const temporary = reminderWorld('Temporary');
      await runOnce('Temporary', { temp: true }, temporary.world.deps).catch(() => undefined);
      expect(calls).toEqual([]);
    } finally { start.mockRestore(); stop.mockRestore(); }
  });

  it.each(['completed','failed'] as const)('handles an ask-mode creation turn without MCP approval (%s)',async outcome=>{
    const name='Intro';
    const {world}=reminderWorld(name,{permanent:{instance:'fresh',seed:false}});
    const {deps}=world;
    const key='hello:12345678-1234-1234-1234-123456789012';
    const wire=JSON.stringify({public_greeting:'Hello from Intro',request_key:key});
    const finish=vi.fn();
    const prepare=deps.prepareAgentOurs, start=deps.startAgentSession;
    deps.prepareAgentOurs=async()=>{
      const service=await prepare();
      service.beginGreeting=()=>key;
      service.endGreeting=finish;
      return service;
    };
    const prompts:string[]=[];
    deps.startAgentSession=async(...args)=>{
      const session=await start(...args);
      const queue=session.queuePrompt;
      session.queuePrompt=async(text,options)=>{
        if(options?.origin?.kind!=='startup')return queue(text,options);
        prompts.push(text);
        // An ask-mode harness cannot perform a requested MCP write without approval.
        if(text.includes('fleet_assistant_publish'))throw Error('MCP approval required');
        return {promptId:'startup',queuedBehind:0,completion:Promise.resolve(turnResult(true,outcome,undefined,wire))};
      };
      return session;
    };
    if(outcome==='completed')await runOnce(name,{},deps);
    else await expect(runOnce(name,{},deps)).rejects.toThrow(/startup prompt failed/);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(key);
    expect(finish).toHaveBeenCalledTimes(1);expect(finish).toHaveBeenCalledWith(outcome==='completed'?wire:undefined);
  });

  it('wakes only after the startup turn succeeds, exactly once, then unbinds and retains state', async () => {
    const { d, reminder, world, bound, order } = reminderWorld('ReminderRole');
    await runOnce('ReminderRole', { temp: true }, world.deps);
    expect(order.filter(item => item !== 'prompt')).toEqual(['startup', 'reminder']);
    expect(order.indexOf('startup')).toBeLessThan(order.indexOf('reminder'));
    expect(bound[0]).toBeDefined();
    expect(bound.at(-1)).toBeUndefined();               // unbound before the runtime is released
    // Ordinary stop keeps the store for the same runtime instance.
    const reopened = new ReminderStore(d, { role: 'ReminderRole', ...runtime }, () => 0);
    expect(reopened.list({ state: 'all' }).reminders.map(item => [item.id, item.state])).toEqual([[reminder.id, 'delivered']]);
    expect(reopened.list().reminders[0]?.event?.state).toBe('dispatched'); // the terminal result is durable despite the missing acknowledgement
  });

  it('keeps a permanent agent\'s reminders across an orderly restart that re-provisions its runtime', async () => {
    // First start: the agent schedules (seeded here) and the runner stops before it is due.
    const first = reminderWorld('ReminderPerm', { permanent: { instance: 'instance-before', seed: true } });
    // Second start after release: same identity and state directory, new runtime instance.
    const second = reminderWorld('ReminderPerm', { permanent: { instance: 'instance-after', seed: false } });
    await runOnce('ReminderPerm', {}, second.world.deps);
    expect(second.order.filter(item => item !== 'prompt')).toEqual(['startup', 'reminder']);
    const reopened = new ReminderStore(second.d, second.owner, () => 0);
    expect(reopened.list({ state: 'all' }).reminders.map(item => [item.id, item.state]))
      .toEqual([[first.reminder.id, 'delivered']]);
    expect(readdirSync(second.d).filter(name => name.includes('.schedules.json.'))).toEqual([]);
  });

  it('never wakes a role whose startup turn failed', async () => {
    const { world, bound, order } = reminderWorld('ReminderFails', { startup: turnResult(true, 'failed', 'boom') });
    await expect(runOnce('ReminderFails', { temp: true }, world.deps)).rejects.toThrow(/startup prompt failed/);
    expect(order).toEqual(['startup']);
    expect(bound.at(-1)).toBeUndefined();
  });

  it('does not offer reminders when the runtime identity is not established', async () => {
    const { world, bound, order } = reminderWorld('ReminderNoCid');
    const prepare = world.deps.prepareAgentOurs;
    world.deps.prepareAgentOurs = (async (...args: Parameters<typeof prepare>) => {
      const service = await prepare(...args);
      Object.assign(service.runtime, { snapshot: { ...runtime, cid: undefined } });
      return service;
    }) as typeof prepare;
    await runOnce('ReminderNoCid', { temp: true }, world.deps);
    expect(order).not.toContain('reminder');
    expect(bound.filter(Boolean)).toEqual([]);
  });
});

describe('sustained-health failure budget', () => {
  // 0mv53mqa/0mv5bb6m, 2026-10-15/16: each host boot hit one or two transient
  // Cowork failures before a resumed session came up and ran for hours. A host
  // reset ended those sessions without the attempt ever returning, so the
  // streak only grew across boots until a single transient failure held the
  // role down.
  const stableMs = 20 * RESTART_FAIL_THRESHOLD * 1000;   // fake adapter: 20s × N
  const exit = { version: 1, class: 'program-exit', code: 1, detail: 'exited with code 1' } as const;
  const seed = (d: string, failures: number) => writeRestartLedger(d, {
    version: 1, consecutiveImmediateFailures: failures, lastReason: 'cowork room.show: transient',
    nextDelayMs: backoffFor(failures), resumeDiscarded: false, circuit: 'closed',
    updatedAt: '2026-10-15T21:53:54.181Z',
  });
  function world(d: string) {
    let clock = 0, stop = false, sleeps = 0;
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const logs: string[] = [];
    const deps: Partial<RunnerDeps> = {
      sleep: async ms => { clock += ms; sleeps++; },
      now: () => clock,
      log: l => { logs.push(l); },
      // Runaway guard: a broken policy must fail the assertions, not spin.
      shouldStop: () => stop || sleeps > 20 || readRestartLedger(d).circuit === 'open',
      setTimer: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return () => { t.cancelled = true; };
      },
    };
    return {
      deps, timers, logs,
      advance: (secs: number) => { clock += secs * 1000; },
      requestStop: () => { stop = true; },
    };
  }
  const setup = (failures: number) => {
    writeCfg({ A: { harness: 'fake' } });
    const d = agentDir('A');
    mkdirSync(d, { recursive: true });
    seed(d, failures);
    return d;
  };

  it('clears a stale streak while the healthy session is still running, so a host reset cannot keep it', async () => {
    const d = setup(4);
    const w = world(d);
    let observedDuringSession: number | undefined;
    await runSupervised('A', {}, w.deps, async (_n, o) => {
      o.onHealthy?.();
      expect(w.timers).toHaveLength(1);
      expect(w.timers[0].ms).toBe(stableMs);
      w.advance(stableMs / 1000);
      w.timers[0].fn();
      // Read while the attempt is still in flight: this is what survives a kill.
      observedDuringSession = readRestartLedger(d).consecutiveImmediateFailures;
      w.requestStop();
      return { elapsedSecs: stableMs / 1000, healthySecs: stableMs / 1000, exit, rotated: false, mode: 'resume' };
    });
    expect(observedDuringSession).toBe(0);
    expect(readRestartLedger(d)).toMatchObject({ circuit: 'closed', consecutiveImmediateFailures: 0 });
    expect(w.logs.some(l => l.includes('cleared 4 earlier immediate failure'))).toBe(true);
  });

  it('a transient boot failure after the reset starts a fresh streak instead of holding down', async () => {
    const d = setup(4);
    // Boot N: healthy long enough, then the host resets (attempt never returns normally).
    const boot = world(d);
    await runSupervised('A', {}, boot.deps, async (_n, o) => {
      o.onHealthy?.(); boot.timers[0].fn(); boot.requestStop();
      return { elapsedSecs: 500, healthySecs: 500, exit, rotated: false, mode: 'resume' };
    });
    // Boot N+1: one transient failure, then the stop guard ends the fake loop.
    const next = world(d);
    let n = 0;
    await runSupervised('A', {}, next.deps, async () => {
      if (++n > 1) next.requestStop();
      return { elapsedSecs: 0, exit: { version: 1, class: 'unknown', detail: 'cowork room.show: transient' }, rotated: false, mode: 'resume' };
    });
    expect(readRestartLedger(d)).toMatchObject({ circuit: 'closed', consecutiveImmediateFailures: 2 });
  });

  it('an orderly SIGTERM stop after sustained healthy runtime clears stale failures', async () => {
    const d = setup(4);
    const w = world(d);
    await runSupervised('A', {}, w.deps, async () => {
      process.emit('SIGTERM');
      return { elapsedSecs: 999, healthySecs: 999, exit, rotated: false, mode: 'resume' };
    });
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(0);
  });

  it('does not reset during a startup stall or a short healthy run, and cancels the timer on exit', async () => {
    const d = setup(4);
    const w = world(d);
    await runSupervised('A', {}, w.deps, async () => {
      // A long startup stall that never came up: no healthy signal, no timer.
      process.emit('SIGTERM');
      return { elapsedSecs: 999, exit, rotated: false, mode: 'resume' };
    });
    expect(w.timers).toHaveLength(0);
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(4);

    const short = world(d);
    await runSupervised('A', {}, short.deps, async (_n, o) => {
      o.onHealthy?.();
      process.emit('SIGTERM');
      return { elapsedSecs: 60, healthySecs: 50, exit, rotated: false, mode: 'resume' };
    });
    expect(short.timers[0].cancelled).toBe(true);
    expect(readRestartLedger(d).consecutiveImmediateFailures).toBe(4);
  });

  it('a near-threshold crash after coming up still counts and opens the circuit', async () => {
    const d = setup(4);
    const w = world(d);
    await runSupervised('A', {}, w.deps, async (_n, o) => {
      o.onHealthy?.();
      return { elapsedSecs: 40, healthySecs: 30, exit, rotated: false, mode: 'resume' };
    });
    expect(w.timers[0].cancelled).toBe(true);
    expect(readRestartLedger(d)).toMatchObject({ circuit: 'open', consecutiveImmediateFailures: 5 });
  });

  it('the timer never overwrites an operator reset, an open circuit or a successor supervisor', async () => {
    for (const interfere of ['open', 'reset', 'successor'] as const) {
      const d = setup(4);
      const w = world(d);
      await runSupervised('A', {}, w.deps, async (_n, o) => {
        o.onHealthy?.();
        if (interfere === 'open') writeRestartLedger(d, {
          ...readRestartLedger(d), circuit: 'open', updatedAt: '2026-10-16T06:41:35.998Z',
        });
        else if (interfere === 'reset') resetRestartLedger(d);
        else writeFileSync(join(d, RUN_MARKER_FILE), JSON.stringify({
          version: 1, pid: process.pid + 1, startedAt: '2099-01-01T00:00:00.000Z',
        }) + '\n');
        const before = readFileSync(join(d, '.restart-ledger.json'), 'utf8');
        w.timers[0].fn();
        expect(readFileSync(join(d, '.restart-ledger.json'), 'utf8')).toBe(before);
        w.requestStop();
        return { elapsedSecs: 1, healthySecs: 1, exit, rotated: false, mode: 'resume' };
      });
    }
  });

  it('a clean ledger arms no timer', async () => {
    const d = setup(0);
    const w = world(d);
    await runSupervised('A', {}, w.deps, async (_n, o) => {
      o.onHealthy?.(); w.requestStop();
      return { elapsedSecs: 1, healthySecs: 1, exit, rotated: false, mode: 'resume' };
    });
    expect(w.timers).toHaveLength(0);
  });
});
