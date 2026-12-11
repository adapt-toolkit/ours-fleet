import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { withFileLock } from '../atomic-file.js';
import { incarnationEnded, processIncarnation, type ProcessIncarnation } from '../process-incarnation.js';
import type { NativeParticipation } from '../native-participation.js';
import type { ClaudeLiveSession, ClaudeResumeTurn, NativeClaudeTransport } from '../harness/native-claude-sdk.js';
import { exactClaudeId, type ClaudeSessionCatalogue } from './claude-session-catalogue.js';
import { FleetError } from './errors.js';

type ResumeState = 'starting' | 'submitted' | 'failed' | 'delivery_unknown';
type ProcessMarker = ProcessIncarnation & { pid: number };
type Receipt = { id: string; requestId: string; state: ResumeState; settled: boolean; error?: string };
type StoredReceipt = Receipt & { inputHash: string; activation: string; phase: 'preparing' | 'dispatching' };
type Active = ClaudeLiveSession & {
  activation: ClaudeResumeTurn['activation']; requestId: string; fleet: ProcessMarker; child?: ProcessMarker;
};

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

/** Durable request receipt plus a short-lived activation reservation; neither stores message text or an Ours identity. */
export class ClaudeSessionResume {
  private readonly jobs = new Map<string, { abort: AbortController; work: Promise<void> }>();
  private closing = false;
  constructor(private readonly directory: string, private readonly transport: NativeClaudeTransport,
    private readonly catalogue: Pick<ClaudeSessionCatalogue, 'archived' | 'rememberNativeOrigin'>,
    private readonly participation: () => Promise<NativeParticipation>) {}

  private activePath(id: string) { return join(this.directory, 'active', `${id}.json`); }
  private receiptPath(id: string, requestId: string) { return join(this.directory, 'receipts', `${id}-${hash(requestId)}.json`); }

  private view(receipt: StoredReceipt): Receipt {
    const { id, requestId, state, settled, error } = receipt;
    return { id, requestId, state, settled, ...(error ? { error } : {}) };
  }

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
        return [{ id: record.id, title: record.title, cwd: record.cwd, timestamp: record.timestamp }];
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  receipt(id: string, requestId: string): Receipt {
    exactClaudeId(id);
    requestIdentifier(requestId);
    const result = read<StoredReceipt>(this.receiptPath(id, requestId));
    if (!result) throw new FleetError('resource_not_found', 'No such Claude resume request');
    const active = read<Active>(this.activePath(id));
    if (!result.settled && (!active || active.activation !== result.activation || !this.live(active))) {
      const state = result.state === 'submitted' ? 'submitted' : result.phase === 'dispatching' ? 'delivery_unknown' : 'failed';
      return this.view({ ...result, state, settled: true,
        error: 'Fleet stopped while this resume was in progress. This request will not be sent again.' });
    }
    return this.view(result);
  }

  private async inactive(id: string, ownPid?: number) {
    const rows = await this.transport.live();
    return !rows.some(row => row.id === id && (ownPid === undefined || row.pid !== ownPid));
  }

  async start(id: string, requestIdValue: unknown, textValue: unknown): Promise<Receipt> {
    exactClaudeId(id);
    const requestId = requestIdentifier(requestIdValue);
    if (typeof textValue !== 'string' || !textValue.trim() || Buffer.byteLength(textValue) > 64 * 1024)
      throw new FleetError('invalid_request', 'Resume text must be nonempty and no longer than 64 KiB');
    const text = textValue, inputHash = hash(text);
    const receiptPath = this.receiptPath(id, requestId), activePath = this.activePath(id);
    mkdirSync(join(this.directory, 'active'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.directory, 'receipts'), { recursive: true, mode: 0o700 });
    return withFileLock(`${activePath}.lock`, async () => {
      const prior = read<StoredReceipt>(receiptPath);
      if (prior) {
        if (prior.inputHash !== inputHash) throw new FleetError('idempotency_conflict', 'This resume requestId was already used with different text');
        return this.receipt(id, requestId);
      }
      if (this.closing) throw new FleetError('capability_unavailable', 'Fleet is shutting down');
      const active = read<Active>(activePath);
      if (active && this.live(active)) throw conflict('resume_in_progress');
      if (!await this.inactive(id)) throw conflict('active_session');
      const saved = await this.catalogue.archived(id);
      if (!saved) throw new FleetError('resource_not_found', 'No such saved Claude session');
      if (!saved.cwd || !isAbsolute(saved.cwd) || !statSync(saved.cwd, { throwIfNoEntry: false })?.isDirectory())
        throw new FleetError('capability_unavailable', 'The original Claude working directory is unavailable');
      const registry = await this.participation();
      const grant = registry.authorization();
      if (!grant) throw new FleetError('capability_unavailable', 'Enable native participation for this workspace to resume Claude sessions');
      await this.catalogue.rememberNativeOrigin(id);
      const activation = randomUUID();
      const owner: Active = { id, title: saved.title, cwd: saved.cwd, timestamp: Date.now(),
        activation, requestId, fleet: { pid: process.pid, ...processIncarnation(process.pid) } };
      const receipt: StoredReceipt = { id, requestId, activation, inputHash, state: 'starting', phase: 'preparing', settled: false };
      atomicPrivateWrite(activePath, owner);
      atomicPrivateWrite(receiptPath, receipt);
      // The response can be lost after this point. Only this elected worker
      // has the text, and a replay can only observe the stored receipt.
      const abort = new AbortController();
      const work = this.run(owner, receipt, saved.cwd, text, registry, grant.grant, abort.signal)
        .catch(() => {}).finally(() => { this.jobs.delete(activation); });
      this.jobs.set(activation, { abort, work });
      return this.view(receipt);
    });
  }

  async close() {
    this.closing = true;
    for (const { abort } of this.jobs.values()) abort.abort();
    await Promise.all([...this.jobs.values()].map(({ work }) => work));
  }

  private async run(owner: Active, receipt: StoredReceipt, cwd: string, text: string,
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
    try {
      guard();
      await registry.prepareClaudeResume(id, () => { guard(); return this.inactive(id); });
      if (!await registry.start('claude', id, undefined, activation))
        throw new FleetError('conflict', 'Claude native participation could not start');
      registry.setMetadata('claude', id, { cwd, title: owner.title }, activation);
      generation = registry.runtimeGeneration('claude', id);
      const result = await this.transport.resume({
        id, cwd, text, activation, signal,
        beforeDispatch: async pid => {
          guard();
          if (pid) {
            owner.child = { pid, ...processIncarnation(pid) };
            atomicPrivateWrite(activePath, owner);
          }
          if (!await this.inactive(id, pid)) throw conflict('active_session');
          await registry.withVerifiedSession('claude', id, self => {
            guard();
            if (self.generation !== generation) throw new FleetError('conflict', 'Claude activation changed before dispatch');
            update({ phase: 'dispatching' });
          }, { activation });
        },
        submitted: () => {
          if (current.phase === 'dispatching' && current.state !== 'submitted') update({ state: 'submitted' });
        },
      });
      failure = result.blocked ?? result.failed;
    } catch (error) {
      failure = error instanceof FleetError ? error.message : 'Claude could not complete the resume. Open Claude Code for details.';
    } finally {
      const state = current.state === 'submitted' ? 'submitted'
        : current.phase === 'dispatching' ? 'delivery_unknown' : 'failed';
      update({ state, settled: true, error: failure ?? (state === 'delivery_unknown'
        ? 'Claude did not confirm the initiating message. This request will not be sent again.' : undefined) });
      await registry.leave('claude', id, false, grant, activation, generation).catch(() => {});
      // The child may survive for a moment after the SDK closes its transport.
      // Leave its marker until it is no longer live so another resume cannot overlap.
      if (!processAlive(owner.child) && read<Active>(activePath)?.activation === activation)
        rmSync(activePath, { force: true });
    }
  }
}
