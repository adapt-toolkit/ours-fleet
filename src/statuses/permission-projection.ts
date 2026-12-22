import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { observeFleetResources } from '../application/resource-observer.js';
import { replaceFileAtomically } from '../atomic-file.js';
import type { ConversationEventV1, PermissionRequestedPayload, PermissionResolvedPayload } from '../session/conversation-types.js';
import type { AgentSession } from '../session/types.js';
import {
  listAllStatuses, recordPermissionRequest, recordPermissionResolution, SESSION_ENDED_REASON, statusesDir,
  type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

export { SESSION_ENDED_REASON } from './status-store.js';

type ProjectionSession = Pick<AgentSession, 'conversationSnapshot' | 'subscribeConversation'>;
type PermissionEvent = ConversationEventV1 & { permissionId: string };

/**
 * Each session generation's author and mission, recorded when it starts (one runner = one generation). An entry is
 * kept while any permission request of its generation may still need it, and dropped only after a complete
 * reconciliation shows none does.
 */
const BINDINGS_FILE = '.permission-bindings.json';
type Bindings = Record<string, StatusAuthorBinding & { at: string }>;
/** Missing file: no bindings yet. Unreadable or corrupt: an error, never "empty" (it must not be overwritten). */
export function readBindings(stateDir: string): Bindings {
  let text: string;
  try { text = readFileSync(join(stateDir, BINDINGS_FILE), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${BINDINGS_FILE} is not a binding map`);
  return value as Bindings;
}
function writeBindings(stateDir: string, bindings: Bindings): void {
  replaceFileAtomically(join(stateDir, BINDINGS_FILE), JSON.stringify(bindings, null, 2) + '\n', 0o600, {}, { durable: true });
}

/** What the ledger's permission records cover: complete, or which generations may be missing records. */
export interface PermissionHistory {
  events: PermissionEvent[];
  /** Generations whose records may be incomplete; `all` when the gap cannot be attributed. */
  uncertain: Set<string> | 'all';
  /** Why coverage is incomplete, for the log. */
  gaps: string[];
}

/**
 * Every permission record in the role's conversation ledger, all generations, in order. Read-only. Coverage follows
 * the store's own manifest: a generation it lists as failed (an append did not complete) is uncertain; a declared
 * segment that is missing or unreadable, or a malformed record inside a segment, leaves every generation uncertain; a torn or malformed final record (a crash mid-append, or an append in progress)
 * leaves uncertain the generation that wrote the segment's last complete record. Nothing may be inferred from the
 * absence of a record in an uncertain generation.
 */
export function permissionHistory(stateDir: string): PermissionHistory {
  const dir = join(stateDir, '.conversation');
  const result: PermissionHistory = { events: [], uncertain: new Set(), gaps: [] };
  if (!existsSync(dir)) return result;
  const everything = (gap: string) => { result.uncertain = 'all'; result.gaps.push(gap); };
  let declared: string[] = [];
  const manifestPath = join(dir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { schemaVersion?: unknown; segments?: unknown; failedGenerations?: unknown };
      if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.segments)) everything('the conversation manifest is not readable');
      else {
        declared = manifest.segments.filter((name): name is string => typeof name === 'string');
        // The store's own record that a generation's ledger coverage is unreliable (an append failed).
        const failedGenerations = Array.isArray(manifest.failedGenerations) ? manifest.failedGenerations : [];
        for (const generation of failedGenerations) {
          if (typeof generation !== 'string') { everything('the conversation manifest lists an unreadable failed generation'); continue; }
          if (result.uncertain !== 'all') result.uncertain.add(generation);
          result.gaps.push(`generation ${generation} has failed ledger appends`);
        }
      }
    } catch { everything('the conversation manifest is not readable'); }
  }
  const segments = [...new Set([...declared, ...readdirSync(dir).filter(file => /^events-\d{6}\.jsonl$/.test(file))])].sort();
  for (const name of segments) {
    let text: string;
    try { text = readFileSync(join(dir, name), 'utf8'); }
    catch (error) { everything(`segment ${name} is ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'}`); continue; }
    const lines = text.split('\n');
    // A complete segment ends with a newline, so its last element is empty.
    const last = lines.length - 1;
    let lastGeneration: string | undefined;
    lines.forEach((line, at) => {
      if (!line && at === last) return;
      let event: ConversationEventV1 | undefined;
      try { event = JSON.parse(line) as ConversationEventV1; } catch { event = undefined; }
      const complete = at < last && event && typeof event.sessionGeneration === 'string';
      if (!complete) {
        if (at === last || at === last - 1 && !lines[last]) {
          if (lastGeneration && result.uncertain !== 'all') result.uncertain.add(lastGeneration);
          else if (!lastGeneration) result.uncertain = 'all';
          result.gaps.push(`segment ${name} ends in a torn record`);
        } else everything(`segment ${name} has an unreadable record at line ${at + 1}`);
        return;
      }
      lastGeneration = event!.sessionGeneration;
      if ((event!.kind === 'permission.requested' || event!.kind === 'permission.resolved') && typeof event!.permissionId === 'string')
        result.events.push(event as PermissionEvent);
    });
  }
  return result;
}

const keyOf = (generation: string, permissionId: string) => `${generation}\u0000${permissionId}`;
const requestInput = (event: PermissionEvent) => {
  const payload = event.payload as PermissionRequestedPayload;
  return { sessionGeneration: event.sessionGeneration, permissionId: event.permissionId,
    ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}), ...(payload.title ? { title: payload.title } : {}),
    options: payload.options ?? [], ...(payload.more === true ? { more: true as const } : {}), requestedAt: event.at };
};
const resolutionInput = (event: PermissionEvent) => {
  const payload = event.payload as PermissionResolvedPayload;
  return { sessionGeneration: event.sessionGeneration, permissionId: event.permissionId, decision: payload.decision,
    decisionSource: payload.decisionSource, ...(payload.optionId ? { optionId: payload.optionId } : {}),
    ...(payload.reason ? { reason: payload.reason } : {}), at: event.at };
};

/**
 * Mirrors this role's harness permission requests as `permission` statuses (feed card + one push until resolved).
 * Runs in the role's runner and reads only its own conversation's permission records; it never decides, expires or
 * answers anything (answers use the existing permission route).
 *
 * The role's conversation ledger is the source of truth. Reconciliation reads the whole ledger: every request gets its
 * status with the author and mission bound for its generation; a recorded native resolution is applied as recorded; a
 * request with no resolution from an earlier generation (one runner's session, a new UUID per start, so its in-memory
 * request ended with that process and the route refuses it) is ended — but only from a complete history. Live
 * requests are never ended here.
 *
 * Reconciliation runs at start, and again whenever work is outstanding (a store write failed, or the history or
 * bindings could not be read) and the status store, the conversation ledger or the bindings change — the existing
 * resource observer,
 * no timer — so a request the harness is blocked on still reaches the feed once storage is usable again.
 */
export function startPermissionProjection(session: ProjectionSession,
  options: { stateDir: string; binding: () => StatusAuthorBinding | undefined; observe?: boolean },
  log: (line: string) => void): { reconcile(): boolean; stop(): void } {
  const live = session.conversationSnapshot?.().sessionGeneration;
  if (!live || !session.subscribeConversation) return { reconcile: () => true, stop() {} };
  const current = options.binding();
  let warned = false, outstanding = false;
  const failed = (what: string, error: unknown) => {
    outstanding = true;
    if (!warned) log(`permission status not recorded yet (${what}): ${(error as Error)?.message ?? String(error)}`);
    warned = true;
  };

  /** Make sure the live generation's binding is durable; false while it is not. */
  const bindingRecorded = (): boolean => {
    if (!current) return true;
    try {
      const all = readBindings(options.stateDir);
      if (!all[live]) writeBindings(options.stateDir, { ...all, [live]: { ...current, at: new Date().toISOString() } });
      return true;
    } catch (error) { failed('binding', error); return false; }
  };

  /** Reconcile from the ledger; true when everything is consistent. Idempotent; first records win. */
  const reconcile = (): boolean => {
    let history: PermissionHistory, bindings: Bindings, known: Map<string, StatusRecord>;
    try {
      history = permissionHistory(options.stateDir);
      bindings = readBindings(options.stateDir);
      known = new Map(listAllStatuses().filter(status => status.kind === 'permission' && status.permission)
        .map(status => [keyOf(status.permission!.session_generation, status.permission!.permission_id), status]));
    } catch (error) { failed('history', error); return false; }
    const bindingFor = (generation: string): StatusAuthorBinding | undefined => {
      if (generation === live && current) return current;
      const stored = bindings[generation];
      return stored ? { identityCid: stored.identityCid, role: stored.role,
        ...(stored.displayName ? { displayName: stored.displayName } : {}), ...(stored.taskId ? { taskId: stored.taskId } : {}) } : undefined;
    };
    const requests = new Map<string, PermissionEvent>(), resolutions = new Map<string, PermissionEvent>();
    const uncertain = (generation: string) => history.uncertain === 'all' || history.uncertain.has(generation);
    let complete = history.uncertain === 'all' ? false : history.uncertain.size === 0;
    if (history.gaps.length) failed('history', new Error(`incomplete conversation history: ${history.gaps.join('; ')}`));
    for (const event of history.events) {
      const key = keyOf(event.sessionGeneration, event.permissionId);
      if (event.kind === 'permission.requested') { if (!requests.has(key)) requests.set(key, event); }
      else if (!resolutions.has(key)) resolutions.set(key, event);
    }
    const needed = new Set<string>([live]);
    if (history.uncertain !== 'all') for (const generation of history.uncertain) needed.add(generation);
    for (const [key, request] of requests) {
      const generation = request.sessionGeneration;
      try {
        let status = known.get(key);
        if (!status) {
          const author = bindingFor(generation);
          if (!author) { complete = false; log(`permission ${request.permissionId}: no recorded author for its session generation; not shown`); continue; }
          status = recordPermissionRequest(author, requestInput(request), {
            suppressTelegram: generation !== live || resolutions.has(key),
          });
        }
        const resolved = resolutions.get(key);
        const cid = status.author.identity_cid;
        // A recorded native resolution always applies (it also corrects an earlier synthetic ending).
        if (resolved) { recordPermissionResolution(cid, resolutionInput(resolved)); continue; }
        if (status.state === 'closed') continue;
        // An ending is inferred only from complete history of an earlier generation.
        if (generation !== live && !uncertain(generation)) recordPermissionResolution(cid, { sessionGeneration: generation, permissionId: request.permissionId,
          decision: 'cancelled', decisionSource: 'automatic', reason: SESSION_ENDED_REASON, at: new Date().toISOString() });
      } catch (error) { complete = false; needed.add(generation); failed('reconcile', error); }
    }
    // Only a complete pass may drop provenance: keep the live generation and any generation with unfinished work.
    if (complete && history.uncertain !== 'all') {
      const kept = Object.fromEntries(Object.entries(bindings).filter(([generation]) => needed.has(generation)));
      if (Object.keys(kept).length !== Object.keys(bindings).length) {
        try { writeBindings(options.stateDir, kept); } catch (error) { complete = false; failed('bindings', error); }
      }
    }
    outstanding = !complete;
    if (complete) warned = false;
    return complete;
  };

  // Changes the store could not take yet, retried in order.
  const retained: PermissionEvent[] = [];
  const flush = () => {
    if (!current) return;
    while (retained.length) {
      const event = retained[0]!;
      try {
        if (event.kind === 'permission.requested') {
          const resolved = retained.some(next => next.kind === 'permission.resolved' && next.permissionId === event.permissionId);
          recordPermissionRequest(current, requestInput(event), { suppressTelegram: resolved });
        } else recordPermissionResolution(current.identityCid, resolutionInput(event));
        retained.shift();
      } catch (error) { failed('live', error); return; }
    }
  };
  const handle = (event: ConversationEventV1) => {
    if (event.sessionGeneration === live && event.permissionId && current &&
        (event.kind === 'permission.requested' || event.kind === 'permission.resolved')) {
      retained.push(event as PermissionEvent);
    }
    flush();
  };
  const recover = () => {
    if (!retained.length && !outstanding) return;
    flush();
    if (!retained.length && bindingRecorded()) reconcile();
  };
  // A listener of the session's own conversation must never throw into the adapter.
  const unsubscribe = session.subscribeConversation(event => {
    try { handle(event); } catch (error) { failed('live', error); }
  });
  const shutdown = new AbortController();
  if (options.observe !== false) observeFleetResources({ retryWatchFailures: true, paths: [statusesDir(), options.stateDir], roots: [] }, state => {
    if (state.health === 'healthy') { try { recover(); } catch (error) { failed('recover', error); } }
  }, shutdown.signal);
  if (!current) log('permission statuses unavailable: the session has no bound identity');
  if (bindingRecorded()) reconcile();
  return { reconcile: () => { flush(); return bindingRecorded() && reconcile(); }, stop: () => { unsubscribe(); shutdown.abort(); } };
}
