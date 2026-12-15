import {desktopOpen} from '../codex-desktop.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { withFileLock } from '../atomic-file.js';
import type { NativeParticipation } from '../native-participation.js';
import { finishCodexThread, holdCodexThread, listSavedCodexThreads, unarchiveCodexThread, type SavedCodexThread } from '../native-codex-wake.js';
import { clearCodexArchived, codexArchived, codexArchivedIds, isNativeHidden } from '../session-hidden.js';
import { lastMissionForNative } from './session-missions.js';
import { FleetError } from './errors.js';

export type CodexResumeReceipt = { id: string; requestId: string; state: 'starting' | 'ready' | 'failed'; settled: boolean; roleId?: string; error?: string };
type StoredReceipt = CodexResumeReceipt & { hash: string; pid: number };
export type CodexCatalogueRow = SavedCodexThread & { state: 'inactive'; lastMissionId?: string };

const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,200}$/;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const read = <T>(path: string): T | undefined => { try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return undefined; } };
const exactThread = (id: string) => { if (!THREAD_ID.test(id)) throw new FleetError('invalid_request', 'Invalid Codex session id'); return id; };

/** What the hosted runtime tells the App's native listing (its Finish stops the hold Fleet keeps). */
export interface CodexHostedRuntimes { runtime(roleId: string, on: boolean): void }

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
    private readonly runtimes?: CodexHostedRuntimes, private readonly limits: { readyMs: number; pollMs: number } = { readyMs: 60_000, pollMs: 500 }) {}

  private receiptPath(id: string, requestId: string) { return join(this.directory, 'receipts', `${id}-${hash(requestId)}.json`); }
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

  /**
   * Saved Codex sessions not running now, with the mission each was last in. Includes a thread a failed Finish left
   * archived (`reopenFailed: true`; Start/Resume retries the unarchive first); never a session removed from Ours (hidden).
   */
  async inactive(limit = 50): Promise<{ sessions: CodexCatalogueRow[] }> {
    const { socket,registry } = await this.socket();
    const open=await desktopOpen(registry);
    let threads: SavedCodexThread[];
    const marked = codexArchivedIds();
    try { threads = await listSavedCodexThreads(socket, limit, marked); }
    catch { throw new FleetError('capability_unavailable', 'Codex is not running on this computer. Open Codex once to list its saved sessions.'); }
    // A marked thread listed as not archived was unarchived elsewhere: its marker is done.
    for (const thread of threads) if (!thread.reopenFailed && marked.includes(thread.id)) clearCodexArchived(thread.id);
    return { sessions: threads.filter(thread => !open.has(thread.id) && !isNativeHidden('codex', thread.id)).map(thread => {
      const lastMissionId = lastMissionForNative('codex', thread.id);
      return { ...thread, state: 'inactive' as const, ...(lastMissionId ? { lastMissionId } : {}) };
    }) };
  }

  receipt(id: string, requestId: string): CodexResumeReceipt {
    exactThread(id);
    if (!REQUEST_ID.test(requestId)) throw new FleetError('invalid_request', 'Invalid requestId');
    const stored = read<StoredReceipt>(this.receiptPath(id, requestId));
    if (!stored) throw new FleetError('resource_not_found', 'No such Codex resume request');
    if (!stored.settled && !(stored.pid === process.pid && this.jobs.has(id)))
      return this.view({ ...stored, state: 'failed', settled: true, error: 'Fleet stopped while this resume was in progress.' });
    return this.view(stored);
  }

  async start(id: string, requestIdValue: unknown): Promise<CodexResumeReceipt> {
    exactThread(id);
    if (typeof requestIdValue !== 'string' || !REQUEST_ID.test(requestIdValue)) throw new FleetError('invalid_request', 'requestId is required');
    if (isNativeHidden('codex', id)) throw new FleetError('resource_not_found', 'This session was removed from Ours. Restore it first.');
    const requestId = requestIdValue;
    mkdirSync(join(this.directory, 'receipts'), { recursive: true, mode: 0o700 });
    return withFileLock(join(this.directory, `${id}.lock`), async () => {
      const prior = read<StoredReceipt>(this.receiptPath(id, requestId));
      if (prior) return this.receipt(id, requestId);
      if (this.closing) throw new FleetError('capability_unavailable', 'Fleet is shutting down');
      const { registry, socket } = await this.socket();
      if((await desktopOpen(registry)).has(id))throw new FleetError('conflict','This session is open in Codex Desktop');
      const joined = registry.list().find(row => row.harness === 'codex' && row.nativeId === id);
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
      job.work = this.run(id, receipt, registry, socket, abort.signal, job).catch(() => {}).finally(() => {
        if (this.jobs.get(id) === job) this.jobs.delete(id);
      });
      this.jobs.set(id, job);
      return this.view(receipt);
    });
  }

  private async run(id: string, receipt: StoredReceipt, registry: NativeParticipation, socket: string, signal: AbortSignal,
    job: { roleId?: string }) {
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
    const holding = holdCodexThread(socket, id, hold.signal).catch(error => { loadError = error; });
    try {
      let roleId: string | undefined;
      for (const until = Date.now() + this.limits.readyMs; !roleId && Date.now() < until && !signal.aborted && loadError === undefined;) {
        roleId = registry.list().find(row => row.harness === 'codex' && row.nativeId === id)?.name;
        if (!roleId) await sleep(this.limits.pollMs);
      }
      if (!roleId) {
        hold.abort();
        throw new FleetError('capability_unavailable', loadError
          ? `Codex could not open this session: ${(loadError as Error)?.message ?? loadError}`
          : 'Codex opened this session, but its Ours integration did not connect. Update Ours and try again.');
      }
      job.roleId = roleId;
      this.runtimes?.runtime(roleId, true);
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
