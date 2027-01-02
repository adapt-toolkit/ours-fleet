import {codexOwnership} from '../codex-desktop.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import {admitNativeResume,nativeReceiptPath,readNativeReceipt} from '../application/native-resume-store.js';
import type { NativeParticipation } from '../native-participation.js';
import { sharedCodexAccess, finishCodexThread, holdCodexThread, unarchiveCodexThread } from '../native-codex-wake.js';
import { clearCodexArchived, codexArchived } from '../session-hidden.js';
import { CodexSessionCatalogue,withdrawn } from './codex-session-catalogue.js';
import { FleetError } from '../application/errors.js';

export type CodexResumeReceipt = { id: string; requestId: string; state: 'starting' | 'ready' | 'failed'; settled: boolean; roleId?: string; error?: string };
type StoredReceipt = CodexResumeReceipt & { hash: string; pid: number };


const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,200}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const exactThread = (id: string) => { if (!THREAD_ID.test(id)) throw new FleetError('invalid_request', 'Invalid Codex session id'); return id; };

/** What the hosted runtime tells the App's native listing (its Finish stops the hold Fleet keeps). */
export interface CodexHostedRuntimes { runtime(roleId: string, on: boolean, beforeInput?: () => Promise<void>): void }

/**
 * Resume a saved native Codex thread from Ours. Native Codex threads are served by the standard Codex App Server
 * (the daemon behind the authorized control socket, `participation enable --codex`); Fleet loads the saved thread
 * there (`thread/resume`) and holds that subscription, so the existing native participation (serve-codex) joins it
 * like a terminal thread: input, interrupt and approvals go through the same native paths. Finish ends Fleet's hold
 * and unloads the thread (archive, then unarchive); the thread, its history and its Ours identity stay saved.
 */
export class CodexSessionResume {
  private readonly jobs = new Map<string, { abort: AbortController; work: Promise<void>; roleId?: string }>();
  private closing = false;
  constructor(private readonly directory: string, private readonly participation: () => Promise<NativeParticipation>,
    private readonly runtimes?: CodexHostedRuntimes, private readonly limits: { readyMs: number; pollMs: number } = { readyMs: 60_000, pollMs: 500 },
    private readonly ownership: typeof codexOwnership = codexOwnership) {}

  private async checkOwner(registry: NativeParticipation, id: string, confirmUnknownOwner: boolean) {
    const state = await this.ownership(registry, id);
    if (state === 'elsewhere')
      throw new FleetError('conflict', 'This conversation is open elsewhere.', { details: { reason: 'active_session' } });
    if (state !== 'free' && !confirmUnknownOwner)
      throw new FleetError('capability_unavailable', 'Ours cannot check whether this conversation is open in another window.',
        { details: { reason: 'ownership_unknown' } });
  }

  private receiptPath(id: string, requestId: string) { return nativeReceiptPath({directory:this.directory,id,requestId}); }
  private view(receipt: StoredReceipt): CodexResumeReceipt {
    const { hash: _hash, pid: _pid, ...view } = receipt;
    return view;
  }
  private async socket(): Promise<{ registry: NativeParticipation; socket: string; grant: string }> {
    const registry = await this.participation();
    const grant = registry.authorization();
    if (!grant?.codexSocket) throw new FleetError('capability_unavailable', 'Enable native Codex participation for this workspace to resume Codex sessions');
    return { registry, socket: grant.codexSocket, grant: grant.grant };
  }

  private async catalogue() {
    const { registry, socket, grant } = await this.socket();
    return new CodexSessionCatalogue(registry, socket, grant, this.ownership);
  }
  async inactive(limit = 50, cursor?: string) {
    return (await this.catalogue()).list(false, limit, cursor);
  }
  async active(limit = 50, cursor?: string) {
    return (await this.catalogue()).list(true, limit, cursor);
  }
  async session(id: string) {
    return (await this.catalogue()).session(exactThread(id));
  }
  async transcript(id: string, limit: number) {
    return (await this.catalogue()).transcript(exactThread(id), limit);
  }

  receipt(id: string, requestId: string): CodexResumeReceipt {
    exactThread(id);
    if (!REQUEST_ID.test(requestId)) throw new FleetError('invalid_request', 'Invalid requestId');
    const stored = readNativeReceipt<StoredReceipt>({directory:this.directory,id,requestId});
    if (!stored) throw new FleetError('resource_not_found', 'No such Codex resume request');
    if (!stored.settled && !(stored.pid === process.pid && this.jobs.has(id)))
      return this.view({ ...stored, state: 'failed', settled: true, error: 'Fleet stopped while this resume was in progress.' });
    return this.view(stored);
  }

  async start(id: string, requestIdValue: unknown,guard?:()=>void,confirmUnknownOwner=false): Promise<CodexResumeReceipt> {
    exactThread(id);
    if (typeof requestIdValue !== 'string' || !REQUEST_ID.test(requestIdValue)) throw new FleetError('invalid_request', 'requestId is required');
    const requestId = requestIdValue;
    return admitNativeResume<StoredReceipt,CodexResumeReceipt>({
      harness:'codex',directory:this.directory,id,requestId,guard,lock:join(this.directory, `${id}.lock`),
      closing:()=>this.closing,replay:()=>this.receipt(id,requestId),
    },async verify=>{
      const { registry, socket, grant } = await this.socket();
      const verifyAccess = () => {
        verify();
        const current = registry.authorization();
        if (!grant || current?.grant !== grant || current.codexSocket !== socket)
          throw new FleetError('forbidden', 'Native session authorization changed.');
        if(!registry.desktopAllowed(id))
          throw new FleetError('capability_unavailable',withdrawn.message,{details:{reason:withdrawn.code}});
      };
      verifyAccess();
      const participant = () => registry.list().find(row => row.harness === 'codex' && row.nativeId === id);
      let joined = participant();
      if (!joined) {
        const access = await sharedCodexAccess(socket, id);
        await this.checkOwner(registry, id, confirmUnknownOwner);
        verifyAccess();
        joined = participant();
        // Nothing can join while this stands, so opening the thread in Codex would only wait for the timeout.
        if (!joined && registry.unfinishedCleanup(id) === 'unresolved')
          throw new FleetError('capability_unavailable', 'Fleet did not finish closing this session earlier. To let it connect again, '
            + `run: ours-fleet participation reset codex ${id}. To keep it out of Fleet, run: ours-fleet participation leave codex ${id}`,
            { details: { reason: 'registration_cleanup_pending' } });
        if (access === 'unavailable' && !joined)
          throw new FleetError('capability_unavailable', 'The session is loaded but its Ours integration is not connected.',
            { retryable: true, details: { reason: 'integration_unavailable' } });
      }
      verifyAccess();
      const base = { id, requestId, hash: hash(requestId), pid: process.pid };
      if (joined) {
        // Already running and joined (its terminal, or a hold this Fleet keeps): nothing to start.
        const receipt: StoredReceipt = { ...base, state: 'ready', settled: true, roleId: joined.name };
        atomicPrivateWrite(this.receiptPath(id, requestId), receipt);
        return this.view(receipt);
      }
      if (this.jobs.has(id)) throw new FleetError('conflict', 'A resume is already in progress for this Codex session', { details: { reason: 'resume_in_progress' } });
      const receipt: StoredReceipt = { ...base, state: 'starting', settled: false };
      atomicPrivateWrite(this.receiptPath(id, requestId), receipt);
      const abort = new AbortController();
      const job: { abort: AbortController; work: Promise<void>; roleId?: string } = { abort, work: Promise.resolve() };
      job.work = this.run(id, receipt, registry, socket, abort.signal, job, verifyAccess, confirmUnknownOwner).catch(() => {}).finally(() => {
        if (this.jobs.get(id) === job) this.jobs.delete(id);
      });
      this.jobs.set(id, job);
      return this.view(receipt);
    });
  }

  private async run(id: string, receipt: StoredReceipt, registry: NativeParticipation, socket: string, signal: AbortSignal,
    job: { roleId?: string }, verifyAccess: () => void, confirmUnknownOwner: boolean) {
    let current = receipt;
    const update = (patch: Partial<StoredReceipt>) => { current = { ...current, ...patch }; atomicPrivateWrite(this.receiptPath(id, receipt.requestId), current); };
    // A thread a failed Finish left archived is unarchived first (its marker cleared), then resumed.
    if (codexArchived(id)) {
      try { await unarchiveCodexThread(socket, id); clearCodexArchived(id); }
      catch (error) {
        update({ state: 'failed', settled: true, error: `Codex could not unarchive this session: ${(error as Error)?.message ?? error}` });
        return;
      }
    }
    const hold = new AbortController();
    signal.addEventListener('abort', () => hold.abort(), { once: true });
    let loadError: unknown;
    let checked = false;
    const holding = holdCodexThread(socket, id, hold.signal, async () => {
      await this.checkOwner(registry, id, confirmUnknownOwner);
      verifyAccess();
      checked = true;
    }, async () => {
      await this.checkOwner(registry, id, confirmUnknownOwner);
      verifyAccess();
    }).catch(error => { loadError = error; });
    try {
      let roleId: string | undefined;
      for (const until = Date.now() + this.limits.readyMs; !roleId && Date.now() < until && !signal.aborted && loadError === undefined;) {
        if (checked) roleId = registry.list().find(row => row.harness === 'codex' && row.nativeId === id)?.name;
        if (!roleId) await sleep(this.limits.pollMs);
      }
      if (!roleId) {
        hold.abort();
        if (loadError instanceof FleetError) throw loadError;
        throw new FleetError('capability_unavailable', loadError
          ? `Codex could not open this session: ${(loadError as Error)?.message ?? loadError}`
          : registry.unfinishedCleanup(id)
          ? 'Codex opened this session, but Fleet is still closing its earlier connection. Try again in a minute.'
          : 'Codex opened this session, but its Ours integration did not connect. Update Ours and try again.');
      }
      verifyAccess();
      job.roleId = roleId;
      this.runtimes?.runtime(roleId, true, () => this.checkOwner(registry, id, true));
      update({ state: 'ready', settled: true, roleId });
      await holding;
    } catch (error) {
      if (!current.settled) update({ state: 'failed', settled: true, error: error instanceof FleetError ? error.message : 'Codex could not open this session.' });
    } finally {
      hold.abort();
      await holding;
      if (job.roleId) this.runtimes?.runtime(job.roleId, false);
    }
  }

  /** Whether this Fleet holds the thread open now (its Finish ends that hold). */
  hosts(id: string): boolean { return this.jobs.has(id); }

  /**
   * Finish a thread this Fleet holds: end the hold, then unload the thread the supported way (`thread/archive` and at
   * once `thread/unarchive`; an unsubscribe alone leaves it loaded). Confirmed only when the App Server no longer lists
   * it as loaded.
   */
  async finish(id: string): Promise<{ state: 'succeeded' | 'failed' | 'uncertain'; reason?: string } | 'not_hosted'> {
    exactThread(id);
    const job = this.jobs.get(id);
    if (!job) return 'not_hosted';
    job.abort.abort();
    await job.work;
    try {
      const { socket } = await this.socket();
      return await finishCodexThread(socket, id);
    } catch { return { state: 'uncertain' }; } // the App Server's answer is unknown
  }

  async close() {
    this.closing = true;
    for (const { abort } of this.jobs.values()) abort.abort();
    await Promise.all([...this.jobs.values()].map(({ work }) => work));
  }
}
