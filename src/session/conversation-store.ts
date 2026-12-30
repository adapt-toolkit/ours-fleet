import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { fsyncDirectory } from '../atomic-file.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { replayLines, ReplayCoverageError, type ConversationReplayRequest, type ConversationReplayPage } from './conversation-replay.js';

import type {
  ConversationEventV1, ConversationSource, FeedReplyOrigin, PromptReceipt,
} from './conversation-types.js';

/**
 * Durable, append-only, single-writer conversation ledger for one role
 * The per-role runner is the only writer; readers page by seq.
 *
 * Unlike `SessionEvents` (a bounded diagnostic projection that may drop
 * writes silently), this store is the transcript of record: an acknowledged
 * browser prompt exists here before the browser hears "accepted", so
 * `append` THROWS on failure. Agent-stream normalization uses `appendSafe`,
 * which degrades visibly instead of killing role work already in progress.
 */

const MANIFEST = 'manifest.json';
const INPUT_CLAIMS = 'input-claims.log';
const DEFAULT_SEGMENT_BYTES = 4 * 1024 * 1024;
/** In-memory tail kept for fast paging and follow backfill. */
const TAIL_EVENTS = 1_000;

interface Manifest {
  ledgerId?: string;
  schemaVersion: 1;
  nextSeq: number;
  segments: string[];
  failedGenerations?: string[];
}

// Only this historical spelling was a paired-browser admission. A command ID
// alone proves nothing about who submitted the prompt.
function admissionSource(source?: ConversationSource | 'browser') {
  return source === 'browser' ? 'owner_admin_console' : source;
}

interface CommandRecord {
  source?: ConversationSource;
  senderDigest?: string;
  receipt: PromptReceipt;
  bodyDigest: string;
  feedReply?: FeedReplyOrigin;
}

export interface ConversationStoreOptions {
  roleId: string;
  segmentBytes?: number;
  log?(line: string): void;
}

export interface OpenPrompt {
  personalApp?: true;
  recipientDigest?: string;
  source?: ConversationSource;
  promptId: string;
  state: 'admitted' | 'started';
  uncertain?: true;
  /** The prompt body, when it was persisted (browser/local sources). */
  text?: string;
  commandId?: string;
  feedReply?: FeedReplyOrigin;
  sessionGeneration: string;
}

export interface ConversationPageRequest {
  after?: string;
  limit?: number;
}

export interface ConversationStorePage {
  events: ConversationEventV1[];
  firstAvailableCursor?: string;
  nextCursor?: string;
  hasMore: boolean;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super('idempotency key reused with different text or origin');
    this.name = 'IdempotencyConflictError';
  }
}

type EventDraft = Omit<ConversationEventV1, 'schemaVersion' | 'roleId' | 'eventId' | 'seq' | 'at'>;

export class ConversationEventStore {
  private nextSeq = 1;
  private ledgerId: string = randomUUID();
  private contiguous = true;
  private lastDurableSeq = 0;
  private readonly segmentRanges = new Map<string, { first?: number; last?: number; damaged: boolean }>();
  private readonly generationFloors = new Map<string, number>();
  private readonly failedGenerations = new Set<string>();
  private readonly failedAtOpen = new Set<string>();
  private readonly failureListeners = new Set<(generation: string) => void>();
  private unavailable = false;
  private rotateBeforeAppend = false;
  private firstAvailableSeq?: number;
  private segments: string[] = [];
  private tail: ConversationEventV1[] = [];
  private readonly listeners = new Set<(event: ConversationEventV1) => void>();
  private readonly commands = new Map<string, CommandRecord>();
  private readonly promptStates = new Map<string, OpenPrompt>();
  private activeFd?: number;
  private activeBytes = 0;
  private _degraded = false;
  private degradedReason?: string;
  private readonly segmentBytes: number;
  private readonly roleId: string;
  private readonly log: (line: string) => void;

  constructor(private readonly dir: string, options: ConversationStoreOptions) {
    this.roleId = options.roleId;
    this.segmentBytes = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
    this.log = options.log ?? (() => {});
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.recover();
      for (const generation of this.failedGenerations) this.failedAtOpen.add(generation);
    } catch (error) {
      this.unavailable = true;
      this.markDegraded(`store unavailable: ${(error as Error).message}`);
    }
  }

  /** First 24 hex chars of sha-256; the idempotency body-digest convention. */
  static bodyDigest(body: string): string {
    return createHash('sha256').update(body).digest('hex').slice(0, 24);
  }

  /** Current delivery eligibility only; requested historical ranges still need replay verification. */
  generationDurable(generation: string): boolean {
    return Boolean(generation) && !this.unavailable && !this.failedGenerations.has(generation);
  }

  get degraded(): boolean { return this._degraded; }
  get degradedDetail(): string | undefined { return this.degradedReason; }

  /**
   * Durably append one event. Throws when the record cannot be persisted —
   * the caller must fail its command rather than acknowledge a lost prompt.
   */
  append(draft: EventDraft): ConversationEventV1 {
    return this.appendGroup([draft], 0);
  }

  /** Import one native transcript, syncing each segment before reporting any of its rows. */
  appendTranscript(drafts: (EventDraft & { at?: string })[], committed: (event: ConversationEventV1, index: number) => void): void {
    let index = 0;
    while (index < drafts.length) {
      this.appendGroup(drafts, index, event => committed(event, index++));
    }
  }

  private appendGroup(drafts: (EventDraft & { at?: string })[], from: number,
    committed?: (event: ConversationEventV1) => void): ConversationEventV1 {
    const generation = drafts[from]!.sessionGeneration;
    const events: ConversationEventV1[] = [];
    let length = 0;
    try {
      const lines: string[] = [];
      let capacity = this.rotateBeforeAppend ? this.segmentBytes : this.segmentBytes - this.activeBytes;
      for (let i = from; i < drafts.length; i++) {
        const draft = drafts[i]!;
        if (draft.sessionGeneration !== generation) break;
        const seq = this.nextSeq + events.length;
        const event = { schemaVersion: 1 as const, roleId: this.roleId, eventId: `e${seq}`, seq,
          at: new Date().toISOString(), ...draft };
        const line = JSON.stringify(event) + '\n';
        const size = Buffer.byteLength(line);
        if (!events.length && size > capacity) capacity = this.segmentBytes;
        if (events.length && length + size > capacity) break;
        events.push(event);
        lines.push(line);
        length += size;
      }
      for (const event of events) this.reserveInput(event);
      const fd = this.segmentFd(length);
      // A partial write may already have reached disk. Never reuse its sequences.
      this.nextSeq += events.length;
      const bytes = Buffer.from(lines.join(''));
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset);
        if (!written) throw new Error('short ledger write');
        offset += written;
      }
      fsyncSync(fd);
    } catch (error) {
      const firstFailure = !this.failedGenerations.has(generation);
      this.failedGenerations.add(generation);
      this.rotateBeforeAppend = true;
      this.writeManifest();
      this.markDegraded(`event append failed: ${(error as Error).message}`);
      if (firstFailure) for (const listener of this.failureListeners) {
        try { listener(generation); } catch { /* observers cannot interrupt owner failure handling */ }
      }
      throw error;
    }
    this.activeBytes += length;
    for (const event of events) {
      this.trackDurable(event);
      committed?.(event);
    }
    for (const event of events) for (const listener of this.listeners) listener(event);
    return events[0]!;
  }

  private trackDurable(event: ConversationEventV1): void {
    if (!this.generationFloors.has(event.sessionGeneration)) this.generationFloors.set(event.sessionGeneration, event.seq - 1);
    const segment = this.segments.at(-1)!;
    const range = this.segmentRanges.get(segment) ?? { damaged: false };
    range.first ??= event.seq; range.last = event.seq;
    this.segmentRanges.set(segment, range);
    this.firstAvailableSeq ??= event.seq;
    this.lastDurableSeq = event.seq;
    this.tail.push(event);
    if (this.tail.length > TAIL_EVENTS) this.tail.shift();
    this.trackPromptState(event);
    this.rebuildCommandIndex(event);
  }

  /**
   * Append an agent-stream event; on failure record degradation and keep the
   * role alive. Conversation durability may degrade, active work must not die.
   */
  appendSafe(draft: EventDraft): ConversationEventV1 | undefined {
    try {
      return this.append(draft);
    } catch (error) {
      this.markDegraded(`event append failed: ${(error as Error).message}`);
      return undefined;
    }
  }

  page(request: ConversationPageRequest = {}): ConversationStorePage {
    const after = cursorSeq(request.after);
    const limit = Math.min(Math.max(request.limit ?? 200, 1), 1_000);
    const events = this.eventsAfter(after, limit + 1);
    const hasMore = events.length > limit;
    const pageEvents = hasMore ? events.slice(0, limit) : events;
    // This single-writer store never removes retained segments. Recovery and
    // append already know the first readable sequence; paging the memory tail
    // must not parse the first segment again, especially while skipping replay.
    const firstStored = this.firstAvailableSeq;
    return {
      events: pageEvents,
      ...(firstStored !== undefined ? { firstAvailableCursor: String(firstStored) } : {}),
      ...(pageEvents.length ? { nextCursor: String(pageEvents.at(-1)!.seq) } : {}),
      hasMore,
    };
  }

  subscribe(listener: (event: ConversationEventV1) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A current-generation failed append invalidates even a follow already past ready. */
  subscribeFailure(listener: (generation: string) => void): () => void {
    this.failureListeners.add(listener);
    return () => this.failureListeners.delete(listener);
  }

  /** Store the receipt a repeated command must get back. */
  recordReceipt(commandId: string, receipt: PromptReceipt, bodyDigest: string, feedReply?: FeedReplyOrigin): void {
    const previous = this.commands.get(commandId);
    this.commands.set(commandId, { receipt, bodyDigest, feedReply,
      source: previous ? previous.source : 'owner_admin_console', senderDigest: previous?.senderDigest });
  }

  /**
   * The receipt for a previously accepted command, or undefined for a new one.
   * A reused ID with a different body or Feed origin is a conflict.
   */
  receiptFor(commandId: string, bodyDigest: string, feedReply?: FeedReplyOrigin,
    source: ConversationSource = 'owner_admin_console', senderDigest?: string): PromptReceipt | undefined {
    const record = this.commands.get(commandId);
    if (!record) return undefined;
    if (record.source !== source || record.senderDigest !== senderDigest ||
        record.bodyDigest !== bodyDigest || record.feedReply?.statusId !== feedReply?.statusId) throw new IdempotencyConflictError();
    return record.receipt;
  }

  /**
   * Prompts with no terminal event, classified for restart recovery:
   * `admitted` must pass canRestore before re-entering the FIFO;
   * `started` may already have had side effects and must not be replayed.
   */
  openPrompts(): OpenPrompt[] {
    return [...this.promptStates.values()];
  }

  /** A missing transcript row cannot erase an admission or dispatch. Keep
   * only digests in this independent, single-writer index. Every marker is
   * flushed before its corresponding event can reach an adapter. */
  private readonly inputClaims = new Set<string>();
  private claimDirectorySynced = false;

  private claimKey(kind: 'admit' | 'start', id: string) {
    return createHash('sha256').update(kind + ':' + id).digest('hex');
  }

  private reserveInput(event: ConversationEventV1) {
    const key = event.kind === 'prompt.admitted' && event.commandId
      ? this.claimKey('admit', event.commandId)
      : event.kind === 'prompt.started' && event.promptId && this.promptStates.get(event.promptId)?.commandId
        ? this.claimKey('start', event.promptId) : undefined;
    if (!key) return;
    if (this.unavailable || this.inputClaims.has(key)) throw Error('Input already reserved or history unavailable.');
    this.inputClaims.add(key);
    // The leading newline separates any partial marker left by an interrupted
    // write. No event can have been issued for a partial marker.
    writeFileSync(join(this.dir, INPUT_CLAIMS), '\n' + key, { flag: 'a', mode: 0o600, flush: true });
    if (!this.claimDirectorySynced) {
      fsyncDirectory(this.dir);
      this.claimDirectorySynced = true;
    }
  }

  /**
   * The harness answered that a started prompt never entered the turn, so it
   * may be started again by this process. The durable claim stays: after a
   * restart the prompt reads as started, which is never replayed.
   */
  withdrawStart(promptId: string): void {
    this.inputClaims.delete(this.claimKey('start', promptId));
  }

  canAdmit(commandId: string, generation: string) {
    // A live write failure invalidates replay coverage, but this writer still
    // knows every attempted ID. A new ID must pass the usual durable append.
    // Never extend that guarantee to a failed generation recovered from disk.
    return Boolean(generation) && !this.unavailable && !this.failedAtOpen.has(generation)
      && !this.inputClaims.has(this.claimKey('admit', commandId));
  }

  canRestore(open: OpenPrompt) {
    return open.state === 'admitted' && !open.uncertain && this.generationDurable(open.sessionGeneration)
      && !this.inputClaims.has(this.claimKey('start', open.promptId));
  }

  private markOpenUncertain() {
    for (const open of this.promptStates.values()) open.uncertain = true;
  }

  private readonly restoredWires = new Set<string>();
  claimOwnerRecovery(receipt: PromptReceipt, generation: string): boolean {
    const open = this.promptStates.get(receipt.promptId);
    if (!open || !this.canRestore(open) || open.sessionGeneration === generation
        || open.source !== 'owner_channel' || this.restoredWires.has(open.promptId)) return false;
    this.restoredWires.add(open.promptId);
    return true;
  }

  lastCursor(): string | undefined {
    return this.lastDurableSeq > 0 ? String(this.lastDurableSeq) : undefined;
  }

  close(): void {
    if (this.activeFd !== undefined) {
      try { closeSync(this.activeFd); } catch { /* already closed */ }
      this.activeFd = undefined;
    }
    this.listeners.clear();
    this.failureListeners.clear();
  }

  // ── recovery ───────────────────────────────────────────────────────────────

  private recover(): void {
    try {
      for (const key of readFileSync(join(this.dir, INPUT_CLAIMS), 'utf8').split('\n'))
        if (key) this.inputClaims.add(key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const manifest = this.readManifest();
    if (typeof manifest?.ledgerId === 'string' && manifest.ledgerId) this.ledgerId = manifest.ledgerId;
    for (const generation of manifest?.failedGenerations ?? []) this.failedGenerations.add(generation);
    // Preserve missing manifest entries: filtering them would erase proof of a gap on reopen.
    this.segments = [...new Set([...(manifest?.segments ?? []), ...this.discoverSegments()])].sort();
    let maxSeq = 0;
    for (const segment of this.segments) {
      const gaps = new Set<number>();
      const events = this.readSegment(segment, gaps);
      for (const [index, event] of events.entries()) {
        this.firstAvailableSeq ??= event.seq;
        if (event.seq !== maxSeq + 1 || gaps.has(index)) {
          this.contiguous = false;
          this.markOpenUncertain();
        }
        if (event.seq <= maxSeq) {
          // Pre-fix or corrupt ledgers may already contain colliding identities.
          // A cached generation floor must never certify the later duplicate.
          this.failedGenerations.add(event.sessionGeneration);
          this.markDegraded(`segment ${segment} has non-monotonic sequence ${event.seq}`);
        }
        if (!this.generationFloors.has(event.sessionGeneration)) this.generationFloors.set(event.sessionGeneration, maxSeq);
        maxSeq = Math.max(maxSeq, event.seq);
        this.tail.push(event);
        if (this.tail.length > TAIL_EVENTS) this.tail.shift();
        this.trackPromptState(event);
        this.rebuildCommandIndex(event);
      }
      if (gaps.has(events.length)) this.markOpenUncertain();
    }
    this.nextSeq = Math.max(maxSeq + 1, manifest?.nextSeq ?? 1);
    if (this.nextSeq > maxSeq + 1) this.markOpenUncertain();
    this.lastDurableSeq = maxSeq;
    if (this.nextSeq > maxSeq + 1 || [...this.segmentRanges.values()].some(range => range.damaged)) this.contiguous = false;
    if (this.segments.length) {
      const active = join(this.dir, this.segments.at(-1)!);
      this.activeBytes = existsSync(active) ? statSync(active).size : 0;
      this.rotateBeforeAppend = this.segmentRanges.get(this.segments.at(-1)!)?.damaged ?? true;
    }
    this.writeManifest();
  }

  private readManifest(): Manifest | undefined {
    try {
      const parsed = JSON.parse(readFileSync(join(this.dir, MANIFEST), 'utf8')) as Manifest;
      if (parsed.schemaVersion === 1 && Array.isArray(parsed.segments)) return parsed;
    } catch { /* recover from segments instead */ }
    return undefined;
  }

  private discoverSegments(): string[] {
    try {
      return readdirSync(this.dir)
        .filter(name => /^events-\d{6}\.jsonl$/.test(name))
        .sort();
    } catch { return []; }
  }

  private readSegment(name: string, gaps?: Set<number>): ConversationEventV1[] {
    const events: ConversationEventV1[] = [];
    const range: { first?: number; last?: number; damaged: boolean } = { damaged: false };
    this.segmentRanges.set(name, range);
    let raw: string;
    try { raw = readFileSync(join(this.dir, name), 'utf8'); }
    catch (error) {
      range.damaged = true;
      gaps?.add(0);
      this.markDegraded(`segment ${name} unreadable: ${(error as Error).message}`);
      return events;
    }
    if (raw.length && !raw.endsWith('\n')) range.damaged = true;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as ConversationEventV1;
        if (event.schemaVersion === 1 && Number.isSafeInteger(event.seq) && event.seq > 0) {
          events.push(event); range.first ??= event.seq; range.last = event.seq;
        } else { range.damaged = true; gaps?.add(events.length); this.markDegraded(`segment ${name} holds a record of an unknown schema`); }
      } catch {
        range.damaged = true;
        gaps?.add(events.length);
        // Pre-index admissions put the command ID before the payload. A
        // surviving ID can forbid reuse but cannot prove a receipt or body.
        const header = line.slice(0, 8192).split('"payload"', 1)[0];
        if (gaps && /"kind"\s*:\s*"prompt\.admitted"/.test(header)) {
          const id = /"commandId"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(header)?.[1];
          if (id) {
            try { this.inputClaims.add(this.claimKey('admit', JSON.parse(id))); }
            catch { /* an incomplete ID does not identify a command */ }
          }
        }
        // A torn final line after a crash: everything before it stays readable.
        this.markDegraded(`segment ${name} ends in a torn or corrupt line`);
      }
    }
    if (raw.length && !raw.endsWith('\n')) gaps?.add(events.length);
    return events;
  }

  private rebuildCommandIndex(event: ConversationEventV1): void {
    if (event.kind !== 'prompt.admitted' || !event.commandId || !event.promptId) return;
    const payload = event.payload as {
      text?: { text?: string }; external?: { digest?: string };
      queuedBehind?: number;
    };
    const bodyDigest = payload.text?.text !== undefined
      ? ConversationEventStore.bodyDigest(payload.text.text)
      : payload.external?.digest ?? '';
    this.commands.set(event.commandId, {
      bodyDigest, feedReply: event.feedReply, source: admissionSource(event.source),
      senderDigest: event.actor?.externalSenderDigest,
      receipt: {
        commandId: event.commandId,
        ...(typeof event.sessionGeneration === 'string' && event.sessionGeneration
          ? { sessionGeneration: event.sessionGeneration } : {}),
        promptId: event.promptId,
        state: payload.queuedBehind ? 'queued' : 'starting',
        queuedBehind: payload.queuedBehind ?? 0,
        acceptedAt: event.at,
        eventCursor: String(event.seq),
      },
    });
  }

  private readonly personal = new Map<string,{promptId:string;delivery:string;turnId?:string}>();
  /** A missing admission proves non-delivery only in this same, gap-free ledger. */
  personalLedger() {
    if (this.degraded || this.failedGenerations.size || !this.contiguous) return;
    return { id: this.ledgerId, seq: this.lastDurableSeq };
  }
  personalProgress(commandId:string){return this.personal.get(commandId)}
  private trackPromptState(event: ConversationEventV1): void {
    if (!event.promptId) return;
    if (event.kind==='prompt.admitted'||event.kind==='prompt.started'||event.kind==='turn.completed') {
      const key=event.commandId??this.promptStates.get(event.promptId)?.commandId;
      const source = event.kind === 'prompt.admitted' ? admissionSource(event.source)
        : this.promptStates.get(event.promptId)?.source;
      if(source === 'owner_admin_console' && key?.startsWith('assistant:ap1_')){
        const outcome=(event.payload as {outcome?:string})?.outcome;
        const delivery=event.kind==='prompt.admitted'?'accepted':event.kind==='prompt.started'?'working':
          outcome==='unknown_after_restart'?'unknown':outcome==='completed'?'completed':
          outcome==='cancelled'?'interrupted':'failed';
        this.personal.set(key,{promptId:event.promptId,delivery,turnId:event.turnId});
      }
    }
    switch (event.kind) {
      case 'prompt.admitted': {
        const payload = event.payload as { text?: { text?: string } };
        this.promptStates.set(event.promptId, {
          promptId: event.promptId,
          state: 'admitted', source: admissionSource(event.source), recipientDigest: event.recipientDigest,
          ...(event.source === 'owner_admin_console' && event.actor?.browserSession === 'personal-chat' &&
            event.recipientDigest ? {personalApp:true as const} : {}),
          sessionGeneration: event.sessionGeneration,
          ...(payload.text?.text !== undefined ? { text: payload.text.text } : {}),
          ...(event.commandId ? { commandId: event.commandId } : {}),
          ...(admissionSource(event.source) === 'owner_admin_console' && event.feedReply
            ? { feedReply: event.feedReply } : {}),
        });
        return;
      }
      case 'prompt.started': {
        const open = this.promptStates.get(event.promptId);
        if (open) open.state = 'started';
        return;
      }
      case 'turn.completed':
        this.promptStates.delete(event.promptId);
        return;
      default:
    }
  }

  // ── segment management ─────────────────────────────────────────────────────

  private segmentFd(incomingBytes: number): number {
    if (this.activeFd !== undefined
        && (this.rotateBeforeAppend || this.activeBytes + incomingBytes > this.segmentBytes)) {
      try { closeSync(this.activeFd); } catch { /* rotating anyway */ }
      this.activeFd = undefined;
    }
    if (this.activeFd === undefined) {
      const needsNew = this.rotateBeforeAppend || !this.segments.length
        || this.activeBytes + incomingBytes > this.segmentBytes;
      if (needsNew) {
        const name = `events-${String(Number(this.segments.at(-1)?.match(/\d+/)?.[0] ?? 0) + 1).padStart(6, '0')}.jsonl`;
        this.segments.push(name);
        this.rotateBeforeAppend = false;
        this.activeBytes = 0;
        this.writeManifest();
      }
      const path = join(this.dir, this.segments.at(-1)!);
      this.activeFd = openSync(path, 'a', 0o600);
      if (!this.activeBytes) this.activeBytes = statSync(path).size;
    }
    return this.activeFd;
  }

  private writeManifest(): void {
    const manifest: Manifest = {
      schemaVersion: 1, ledgerId: this.ledgerId, nextSeq: this.nextSeq, segments: this.segments,
      ...(this.failedGenerations.size ? { failedGenerations: [...this.failedGenerations] } : {}),
    };
    const tmp = join(this.dir, MANIFEST + '.tmp');
    try {
      writeFileSync(tmp, JSON.stringify(manifest) + '\n', { mode: 0o600 });
      renameSync(tmp, join(this.dir, MANIFEST));
    } catch (error) {
      // Segments reconstruct durable records, but cannot reconstruct reserved
      // identities or failed-generation latches retained only in the manifest.
      this.log(`conversation manifest write failed: ${(error as Error).message}`);
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /** One forward iterator owns the scan; each segment is opened at most once. */
  async *replay(request: ConversationReplayRequest): AsyncGenerator<ConversationReplayPage> {
    const { expectedGeneration, after, through, signal } = request;
    const available = Number(this.lastCursor() ?? 0);
    if (!expectedGeneration || !Number.isSafeInteger(after) || after < 0 ||
        !Number.isSafeInteger(through) || through < after || through > available)
      throw new ReplayCoverageError('invalid cursor or barrier');
    const check = () => {
      signal?.throwIfAborted();
      if (this.unavailable || this.failedGenerations.has(expectedGeneration))
        throw new ReplayCoverageError('generation has non-durable events');
    };
    check();
    const floor = this.generationFloors.get(expectedGeneration);
    if (floor === undefined && through > after) throw new ReplayCoverageError('generation is not retained');
    let coveredThrough = Math.max(after, Math.min(floor ?? after, through));
    let events: ConversationEventV1[] = [];
    let count = 0; let bytes = 0;
    const pageSize = Math.min(1000, Math.max(1, request.pageSize ?? 128));
    const segments = this.segments.map(name => ({ name, ...this.segmentRanges.get(name) }));
    const nextFirst: Array<number | undefined> = new Array(segments.length);
    let following: number | undefined;
    for (let i = segments.length - 1; i >= 0; i--) { nextFirst[i] = following; following = segments[i].first ?? following; }
    let corruptPrefix = false;
    for (let index = 0; index < segments.length && coveredThrough < through; index++) {
      check();
      const segment = segments[index];
      const followingFirst = nextFirst[index];
      // A verified later old record localizes earlier damage outside the requested range.
      if ((segment.last !== undefined && segment.last <= coveredThrough && !segment.damaged) ||
          (followingFirst !== undefined && followingFirst <= coveredThrough)) continue;
      try {
        for await (const line of replayLines(join(this.dir, segment.name), signal)) {
          check();
          if (!line.trim()) continue;
          let event: ConversationEventV1;
          try { event = JSON.parse(line); } catch { corruptPrefix = true; continue; }
          if (event.schemaVersion !== 1 || !Number.isSafeInteger(event.seq) || event.seq < 1) {
            corruptPrefix = true; continue;
          }
          if (event.seq <= Math.max(after, floor ?? after)) { corruptPrefix = false; continue; }
          if (corruptPrefix) throw new ReplayCoverageError('corrupt record in requested range');
          if (event.seq <= coveredThrough) throw new ReplayCoverageError('non-monotonic sequence');
          if (event.seq !== coveredThrough + 1) throw new ReplayCoverageError('missing sequence');
          const visible = event.sessionGeneration === expectedGeneration && event.source !== 'agent_replay';
          const eventBytes = visible ? Buffer.byteLength(line) : 0;
          if (count && bytes + eventBytes > 256 * 1024) {
            yield { events, coveredThrough };
            events = []; count = 0; bytes = 0;
            await yieldTurn(); check();
          }
          coveredThrough = event.seq;
          count++;
          if (visible) {
            events.push(event); bytes += eventBytes;
          }
          if (count >= pageSize || bytes >= 256 * 1024 || coveredThrough === through) {
            yield { events, coveredThrough };
            events = []; count = 0; bytes = 0;
            await yieldTurn();
          }
          if (coveredThrough === through) break;
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new ReplayCoverageError((error as Error).message);
      }
    }
    check();
    if (coveredThrough !== through) throw new ReplayCoverageError('barrier is not retained');
    if (count || (through > after && floor !== undefined && floor >= through)) yield { events, coveredThrough };
  }

  private eventsAfter(after: number, limit: number): ConversationEventV1[] {
    // Serve from the in-memory tail whenever the range allows it.
    if (this.tail.length && after >= this.tail[0].seq - 1)
      return this.tail.filter(event => event.seq > after).slice(0, limit);
    const events: ConversationEventV1[] = [];
    for (const segment of this.segments) {
      // Recovery/append already indexed these single-writer segments. A page
      // after a resumed generation's floor must not reread every older segment
      // merely because the requested cursor is outside the memory tail.
      // Degraded/unknown ranges retain the conservative recovery read path.
      const range = this.segmentRanges.get(segment);
      if (!this._degraded && range && !range.damaged && range.last !== undefined && range.last <= after) continue;
      for (const event of this.readSegment(segment)) {
        if (event.seq <= after) continue;
        events.push(event);
        if (events.length >= limit) return events;
      }
    }
    return events;
  }

  private markDegraded(reason: string): void {
    if (!this._degraded) this.log(`conversation store degraded: ${reason}`);
    this._degraded = true;
    this.degradedReason = reason;
  }
}

function cursorSeq(cursor: string | undefined): number {
  const value = Number(cursor);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
