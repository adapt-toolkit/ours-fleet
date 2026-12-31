import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import {admitNativeResume,nativeReceiptPath,readNativeReceipt} from '../application/native-resume-store.js';
import { incarnationEnded, processIncarnation, type ProcessIncarnation } from '../process-incarnation.js';
import type { NativeParticipation } from '../native-participation.js';
import type { ClaudeHostRequest, ClaudeHostedRuntime, ClaudeLiveSession, NativeClaudeTransport } from './native-claude-sdk.js';
import { exactClaudeId, type ClaudeSessionCatalogue } from './claude-session-catalogue.js';
import { NativeClaudeConversation } from '../application/native-claude-conversation.js';
import { FleetError } from '../application/errors.js';

/**
 * activate: open the exact session for App chat without any model turn; settles `ready` with the verified roleId.
 * send (compatibility): activate, then queue one App message through the same plugin bridge; settles `submitted`
 * once the session's plugin claimed it, or `delivery_unknown` when that cannot be confirmed.
 */
type Mode = 'activate' | 'send';
type ResumeState = 'starting' | 'ready' | 'submitted' | 'failed' | 'delivery_unknown';
type ProcessMarker = ProcessIncarnation & { pid: number };
type Receipt = { id: string; requestId: string; state: ResumeState; settled: boolean; roleId?: string; error?: string };
/**
 * owner: 'runtime' receipts start (or start and then use) a Fleet-hosted runtime and are live with its Active record;
 * 'delivery' receipts only queue a compatibility message to an already chat-ready session and are live while the
 * Fleet process that holds that delivery job runs.
 */
type StoredReceipt = Receipt & { mode: Mode; inputHash: string; activation: string; phase: 'preparing' | 'ready' | 'dispatching';
  owner?: 'runtime' | 'delivery'; fleet?: ProcessMarker };
type Active = ClaudeLiveSession & { activation: string; requestId: string; fleet: ProcessMarker; child?: ProcessMarker };
type Limits = { startupMs: number; readyMs: number; claimMs: number };
/** Where a hosted runtime's tool approvals go: the role's conversation, which puts them to the App. */
export interface NativeHostedPermissions {
  ask(roleId: string, ask: Parameters<NonNullable<ClaudeHostRequest['permission']>>[0]): Promise<'allow' | 'deny'>;
  /** The role's runtime is hosted (App approvals available) or no longer is. */
  hosted(roleId: string, on: boolean): void;
  /** Marks a participant whose runtime this Fleet hosts (its Finish stops that runtime). */
  runtime?(roleId: string, on: boolean, beforeInput?: () => Promise<void>): void;
}

// The SDK may launch the terminal process through a wrapper. Check only
// ancestry of a matching roster entry; no command lines or environment.
function inHostedTree(candidate: number | undefined, root: number | undefined) {
  if (!candidate || !root) return false;
  let pid = candidate;
  for (let depth = 0; depth < 64 && Number.isSafeInteger(pid) && pid > 1; depth++) {
    if (pid === root) return true;
    if (process.platform !== 'linux') return false;
    try {
      const row = readFileSync('/proc/' + pid + '/stat', 'utf8');
      pid = Number(row.slice(row.lastIndexOf(')') + 2).split(/\s+/)[1]);
    } catch { return false; }
  }
  return false;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function requestIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9._:-]{1,128}$/i.test(value))
    throw new FleetError('invalid_request', 'A valid resume requestId is required');
  return value;
}

function read<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function processAlive(marker: ProcessMarker | undefined): boolean {
  if (!marker || !Number.isSafeInteger(marker.pid) || marker.pid <= 1 || incarnationEnded(marker.pid, marker)) return false;
  try { process.kill(marker.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

const conflict = (reason: 'active_session' | 'resume_in_progress') => new FleetError('conflict',
  reason === 'active_session' ? 'This Claude session is already active' : 'A resume is already in progress for this Claude session',
  { details: { reason } });

/**
 * Durable request receipts plus the Fleet-hosted runtime of each resumed session. A resumed session stays open and
 * chat-ready through its plugin bridge until Fleet stops, its Claude process exits, or participation is disabled.
 * Receipts store neither message text nor an Ours identity; roleId is the participant the registry verified.
 */
export class ClaudeSessionResume {
  private readonly jobs = new Map<string, { abort: AbortController; work: Promise<void> }>();
  private closing = false;
  private async checkInput(id: string, pid?: number) {
    // A failed observation is not positive evidence of a conflicting owner.
    const rows = await this.transport.live().catch(() => undefined);
    if (rows?.some(row => row.id === id && row.pid !== undefined && !inHostedTree(row.pid, pid)))
      throw new FleetError('conflict', 'This conversation is also open in another window.', { details: { reason: 'active_session' } });
  }
  private readonly limits: Limits;
  constructor(private readonly directory: string, private readonly transport: NativeClaudeTransport,
    private readonly catalogue: Pick<ClaudeSessionCatalogue, 'archived' | 'rememberNativeOrigin'>,
    private readonly participation: () => Promise<NativeParticipation>, limits: Partial<Limits> = {},
    private readonly permissions?: NativeHostedPermissions) {
    this.limits = { startupMs: 60_000, readyMs: 60_000, claimMs: 60_000, ...limits };
  }

  private activePath(id: string) { return join(this.directory, 'active', `${id}.json`); }
  private receiptPath(id: string, requestId: string) { return nativeReceiptPath({directory:this.directory,id,requestId}); }

  private view(receipt: StoredReceipt): Receipt {
    const { id, requestId, state, settled, roleId, error } = receipt;
    return { id, requestId, state, settled, ...(roleId ? { roleId } : {}), ...(error ? { error } : {}) };
  }

  /** A runtime is live while its Claude process runs, or while this Fleet is still starting it. */
  private live(record: Active): boolean {
    const receipt = read<StoredReceipt>(this.receiptPath(record.id, record.requestId));
    if (!receipt || receipt.activation !== record.activation) return false;
    return processAlive(record.child) || (!receipt.settled && processAlive(record.fleet));
  }

  active(): ClaudeLiveSession[] {
    try {
      return readdirSync(join(this.directory, 'active')).flatMap(file => {
        if (!/^[a-f0-9-]{36}\.json$/i.test(file)) return [];
        const record = read<Active>(join(this.directory, 'active', file));
        if (!record || !this.live(record)) return [];
        const receipt = readNativeReceipt<StoredReceipt>({ directory: this.directory, id: record.id, requestId: record.requestId });
        const starting = receipt?.activation === record.activation && receipt.phase === 'preparing';
        return [{ id: record.id, title: record.title, cwd: record.cwd, timestamp: record.timestamp, starting }];
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  receipt(id: string, requestId: string): Receipt {
    exactClaudeId(id);
    requestIdentifier(requestId);
    const result = readNativeReceipt<StoredReceipt>({directory:this.directory,id,requestId});
    if (!result) throw new FleetError('resource_not_found', 'No such Claude resume request');
    const active = read<Active>(this.activePath(id));
    const working = result.owner === 'delivery' ? processAlive(result.fleet)
      : !!active && active.activation === result.activation && this.live(active);
    if (!result.settled && !working) {
      const state = result.state === 'submitted' ? 'submitted' : result.phase === 'dispatching' ? 'delivery_unknown' : 'failed';
      return this.view({ ...result, state, settled: true,
        error: 'Fleet stopped while this resume was in progress. This request will not be sent again.' });
    }
    return this.view(result);
  }

  private async inactive(id: string, ownPid?: number) {
    const rows = await this.transport.live();
    return !rows.some(row => row.id === id && !inHostedTree(row.pid, ownPid));
  }

  async start(id: string, requestIdValue: unknown, textValue?: unknown,guard?:()=>void): Promise<Receipt> {
    exactClaudeId(id);
    const requestId = requestIdentifier(requestIdValue);
    const mode: Mode = textValue === undefined ? 'activate' : 'send';
    if (mode === 'send' && (typeof textValue !== 'string' || !textValue.trim() || Buffer.byteLength(textValue) > 64 * 1024))
      throw new FleetError('invalid_request', 'Resume text must be nonempty and no longer than 64 KiB');
    const text = mode === 'send' ? textValue as string : undefined;
    const inputHash = hash(`${mode}:${text ?? ''}`);
    const receiptPath = this.receiptPath(id, requestId), activePath = this.activePath(id);
    mkdirSync(join(this.directory, 'active'), { recursive: true, mode: 0o700 });
    return admitNativeResume<StoredReceipt,Receipt>({
      harness:'claude',directory:this.directory,id,requestId,guard,lock:`${activePath}.lock`,
      closing:()=>this.closing,
      replay:prior=>{
        // Receipts written before activation requests existed hashed the text alone.
        if (prior.inputHash !== inputHash && !(prior.mode === undefined && mode === 'send' && prior.inputHash === hash(text!)))
          throw new FleetError('idempotency_conflict', 'This resume requestId was already used with a different request');
        return this.receipt(id, requestId);
      },
    },async verify=>{
      const registry = await this.participation();
      const grant = registry.authorization();
      if (!grant) throw new FleetError('capability_unavailable', 'Enable native participation for this workspace to resume Claude sessions');

      // Already chat-ready (its terminal plugin, or a runtime this Fleet hosts): nothing to start.
      const ready = await registry.chatReadyClaudeRole(id);
      const verifyGrant=()=>{
        verify();
        if(registry.authorization()?.grant!==grant.grant)
          throw new FleetError('forbidden','Native session authorization changed.');
      };
      if (ready) {
        const owner = read<Active>(activePath);
        if (owner && this.live(owner)) await this.checkInput(id, owner.child?.pid);
        verifyGrant();
        const bridge = registry.claudeBridge(id)!;
        const receipt: StoredReceipt = { id, requestId, mode, inputHash, activation: bridge.activation!, roleId: ready,
          state: mode === 'activate' ? 'ready' : 'starting', phase: 'ready', settled: mode === 'activate',
          owner: 'delivery', fleet: { pid: process.pid, ...processIncarnation(process.pid) } };
        atomicPrivateWrite(receiptPath, receipt);
        // Delivery is tracked per request; the runtime's own entry (keyed by its activation) is never replaced.
        if (mode === 'send') this.track(`delivery:${id}:${requestId}`, signal => this.deliverOnly(id, requestId, text!, registry, grant.grant, signal));
        return this.view(receipt);
      }
      const active = read<Active>(activePath);
      if (active && this.live(active)) throw conflict('resume_in_progress');
      // Running in its own terminal but not chat-ready: Fleet never starts a second process for the same session and
      // never substitutes an identity. A session that has joined Ours (a participant row) becomes ready once its
      // plugin bridge verifies; one that has not joins on its own at its next turn end if its hooks are installed,
      // and otherwise only when it is restarted. Each case says so, with a typed reason.
      if (!await this.inactive(id)) {
        const joined = registry.list().some(row => row.harness === 'claude' && row.nativeId === id);
        throw new FleetError('conflict', joined
          ? 'This session is still joining Ours. Try again in a moment.'
          : 'Ours can’t join this running session. When it ends in its terminal, open it here and choose Resume.',
        { details: { reason: 'active_session', joined }, retryable: joined });
      }
      const saved = await this.catalogue.archived(id);
      if (!saved) throw new FleetError('resource_not_found', 'No such saved Claude session');
      if (!saved.cwd || !isAbsolute(saved.cwd) || !statSync(saved.cwd, { throwIfNoEntry: false })?.isDirectory())
        throw new FleetError('capability_unavailable', 'The original Claude working directory is unavailable');
      verifyGrant();
      await this.catalogue.rememberNativeOrigin(id);
      verifyGrant();
      const activation = randomUUID();
      const owner: Active = { id, title: saved.title, cwd: saved.cwd, timestamp: Date.now(),
        activation, requestId, fleet: { pid: process.pid, ...processIncarnation(process.pid) } };
      const receipt: StoredReceipt = { id, requestId, mode, activation, inputHash, state: 'starting', phase: 'preparing', settled: false, owner: 'runtime' };
      atomicPrivateWrite(activePath, owner);
      atomicPrivateWrite(receiptPath, receipt);
      // Only this elected worker holds the text; a replay can only observe the stored receipt.
      this.track(`runtime:${activation}`, (abort) => this.run(owner, receipt, saved.cwd!, text, registry, grant.grant, abort));
      return this.view(receipt);
    });
  }

  private track(key: string, work: Promise<void> | ((signal: AbortSignal) => Promise<void>)) {
    const abort = new AbortController();
    const job = (typeof work === 'function' ? work(abort.signal) : work).catch(() => {}).finally(() => {
      if (this.jobs.get(key)?.work === job) this.jobs.delete(key);
    });
    this.jobs.set(key, { abort, work: job });
  }

  /**
   * Finish the runtime this Fleet hosts for the session: its Claude process ends, its registration leaves, and the
   * session stays saved (inactive, resumable). False when this Fleet hosts no runtime for it.
   */
  async finish(id: string): Promise<boolean> {
    exactClaudeId(id);
    const active = read<Active>(this.activePath(id));
    const job = active && this.jobs.get(`runtime:${active.activation}`);
    if (!active || !job) return false;
    job.abort.abort();
    await job.work;
    return true;
  }

  /** Stop every runtime this Fleet hosts; their sessions return to inactive and can be resumed again. */
  async close() {
    this.closing = true;
    for (const { abort } of this.jobs.values()) abort.abort();
    await Promise.all([...this.jobs.values()].map(({ work }) => work));
  }

  /** Queue one compatibility message through the live bridge and settle on the plugin's claim. */
  /**
   * `live` is checked throughout the claim wait: a revoked grant, a withdrawn or replaced registration, or Fleet
   * shutdown ends the wait at once. A message already queued then settles delivery_unknown and is never re-sent.
   */
  private async deliver(id: string, text: string, requestId: string, registry: NativeParticipation, grant: string,
    update: (patch: Partial<StoredReceipt>) => void, live: () => boolean) {
    const bridge = registry.claudeBridge(id);
    if (!bridge || bridge.grant !== grant) throw new FleetError('conflict', 'Claude participation changed before delivery');
    const guard = () => {
      if (registry.claudeBridge(id)?.directory !== bridge.directory) throw new FleetError('conflict', 'Claude participation changed before delivery');
    };
    const clientId = 'resume-' + hash(requestId).slice(0, 40);
    update({ phase: 'dispatching' });
    await new NativeClaudeConversation(bridge.directory, id, guard).submit(text, clientId);
    const input = join(bridge.directory, 'input-' + hash(clientId) + '.json');
    const until = Date.now() + this.limits.claimMs;
    while (Date.now() < until && live()) {
      if (read<{ claimed?: boolean }>(input)?.claimed) { update({ state: 'submitted', settled: true }); return; }
      await sleep(250);
    }
    if (read<{ claimed?: boolean }>(input)?.claimed) { update({ state: 'submitted', settled: true }); return; }
    update({ state: 'delivery_unknown', settled: true,
      error: 'Claude did not confirm the message in time. It stays queued for this session and will not be sent twice.' });
  }

  private async deliverOnly(id: string, requestId: string, text: string, registry: NativeParticipation, grant: string, signal: AbortSignal) {
    const path = this.receiptPath(id, requestId);
    let current = read<StoredReceipt>(path)!;
    const update = (patch: Partial<StoredReceipt>) => { current = { ...current, ...patch }; atomicPrivateWrite(path, current); };
    const directory = registry.claudeBridge(id)?.directory;
    const live = () => !signal.aborted && registry.authorization()?.grant === grant && registry.claudeBridge(id)?.directory === directory;
    try { await this.deliver(id, text, requestId, registry, grant, update, live); }
    catch (error) {
      update({ state: current.phase === 'dispatching' ? 'delivery_unknown' : 'failed', settled: true,
        error: error instanceof FleetError ? error.message : 'Claude could not accept the message.' });
    }
  }

  private async run(owner: Active, receipt: StoredReceipt, cwd: string, text: string | undefined,
    registry: NativeParticipation, grant: string, signal: AbortSignal) {
    const { id, activation } = owner;
    const activePath = this.activePath(id), receiptPath = this.receiptPath(id, owner.requestId);
    let current = receipt;
    let generation: string | undefined;
    const update = (patch: Partial<StoredReceipt>) => {
      current = { ...current, ...patch };
      atomicPrivateWrite(receiptPath, current);
    };
    const guard = () => {
      signal.throwIfAborted();
      if (read<Active>(activePath)?.activation !== activation || registry.authorization()?.grant !== grant)
        throw new FleetError('conflict', 'Claude resume authorization or activation changed');
    };
    let failure: string | undefined;
    let runtime: ClaudeHostedRuntime | undefined;
    try {
      guard();
      await registry.prepareClaudeResume(id, () => { guard(); return this.inactive(id); });
      if (!await registry.start('claude', id, undefined, activation))
        throw new FleetError('conflict', 'Claude native participation could not start');
      registry.setMetadata('claude', id, { cwd, title: owner.title }, activation);
      generation = registry.runtimeGeneration('claude', id);
      // The verified role, once ready; asks before it (none are expected) and after ownership is lost are denied.
      let askRole: string | undefined;
      runtime = await this.transport.host({
        id, cwd, activation, signal, startupMs: this.limits.startupMs,
        ...(this.permissions ? { permission: async (ask: Parameters<NonNullable<ClaudeHostRequest['permission']>>[0]) =>
          askRole && !signal.aborted && registry.runtimeGeneration('claude', id) === generation ? this.permissions!.ask(askRole, ask) : 'deny' } : {}),
        started: async pid => {
          guard();
          if (pid) {
            owner.child = { pid, ...processIncarnation(pid) };
            atomicPrivateWrite(activePath, owner);
          }
          if (!await this.inactive(id, pid)) throw conflict('active_session');
        },
      });
      // Ready only once the session's own plugin bridge is live under this activation and identity.
      let roleId: string | undefined;
      for (const until = Date.now() + this.limits.readyMs; !roleId && Date.now() < until;) {
        guard();
        roleId = await registry.chatReadyClaudeRole(id, { activation, generation });
        if (!roleId) await Promise.race([sleep(250), runtime.ended]);
        if (!roleId && !processAlive(owner.child) && owner.child) break;
      }
      if (!roleId)
        throw new FleetError('capability_unavailable', 'The ours-fleet-native plugin did not start in the resumed Claude session. Update Ours and try again.');
      // The runtime is Fleet's only while this exact registration stands under this grant: participation disable,
      // withdrawal or a replaced activation stops it, as do Fleet shutdown and the Claude process exiting.
      const owned = () => registry.authorization()?.grant === grant && registry.runtimeGeneration('claude', id) === generation
        && read<Active>(activePath)?.activation === activation;
      const beforeInput = () => this.checkInput(id, owner.child?.pid);
      await beforeInput();
      guard();
      askRole = roleId;
      this.permissions?.hosted(roleId, true);
      this.permissions?.runtime?.(roleId, true, beforeInput);
      if (text === undefined) update({ state: 'ready', phase: 'ready', roleId, settled: true });
      else {
        update({ phase: 'ready', roleId });
        await this.deliver(id, text, owner.requestId, registry, grant, update, () => !signal.aborted && owned());
      }
      let outcome: { failed?: string } | undefined;
      while (!(outcome = await Promise.race([runtime.ended, sleep(1000).then(() => undefined)]))) {
        if (!owned()) runtime.stop();
      }
      failure = outcome.failed;
    } catch (error) {
      failure = error instanceof FleetError ? error.message : 'Claude could not open this session. Open Claude Code for details.';
    } finally {
      // Whatever ended this activation, its hosted Claude process never outlives it.
      if (runtime) { runtime.stop(); await runtime.ended.catch(() => ({})); }
      if (current.roleId) { this.permissions?.hosted(current.roleId, false); this.permissions?.runtime?.(current.roleId, false); }
      if (!current.settled) {
        const state = current.state === 'submitted' ? 'submitted' : current.phase === 'dispatching' ? 'delivery_unknown' : 'failed';
        update({ state, settled: true, error: failure ?? (state === 'delivery_unknown'
          ? 'Claude did not confirm the message. This request will not be sent again.' : undefined) });
      }
      await registry.leave('claude', id, false, grant, activation, generation).catch(() => {});
      // The child may survive for a moment after the SDK closes its transport.
      // Leave its marker until it is no longer live so another resume cannot overlap.
      for (let wait = 0; wait < 20 && processAlive(owner.child); wait++) await sleep(250);
      if (!processAlive(owner.child) && read<Active>(activePath)?.activation === activation)
        rmSync(activePath, { force: true });
    }
  }
}
