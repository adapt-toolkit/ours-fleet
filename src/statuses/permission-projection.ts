import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { observeFleetResources } from '../application/resource-observer.js';
import { replaceFileAtomically } from '../atomic-file.js';
import type { ConversationEventV1, PermissionRequestedPayload, PermissionResolvedPayload } from '../session/conversation-types.js';
import type { AgentSession } from '../session/types.js';
import {
  listAllStatuses, recordPermissionRequest, recordPermissionResolution, statusesDir, type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

/** The reason recorded for a request whose session generation ended without any native resolution. */
export const SESSION_ENDED_REASON = 'the session ended while this request was pending';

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

/**
 * Every permission record in the role's conversation ledger, all generations, in order. Read-only. Throws when the
 * history cannot be read completely (an unreadable segment, or a malformed record other than the final line of the
 * newest segment, which the writer may still be appending): callers must not infer anything from a partial history.
 */
export function permissionHistory(stateDir: string): PermissionEvent[] {
  const dir = join(stateDir, '.conversation');
  if (!existsSync(dir)) return [];
  const segments = readdirSync(dir).filter(file => /^events-\d{6}\.jsonl$/.test(file)).sort();
  const events: PermissionEvent[] = [];
  segments.forEach((name, index) => {
    const lines = readFileSync(join(dir, name), 'utf8').split('\n');
    lines.forEach((line, at) => {
      if (!line) return;
      let event: ConversationEventV1;
      try { event = JSON.parse(line) as ConversationEventV1; }
      catch (error) {
        if (index === segments.length - 1 && at === lines.length - 1) return;
        throw new Error(`conversation segment ${name} has an unreadable record at line ${at + 1}`);
      }
      if ((event.kind === 'permission.requested' || event.kind === 'permission.resolved') && typeof event.permissionId === 'string'
        && typeof event.sessionGeneration === 'string') events.push(event as PermissionEvent);
    });
  });
  return events;
}

const keyOf = (generation: string, permissionId: string) => `${generation}\u0000${permissionId}`;
const requestInput = (event: PermissionEvent) => {
  const payload = event.payload as PermissionRequestedPayload;
  return { sessionGeneration: event.sessionGeneration, permissionId: event.permissionId,
    ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}), ...(payload.title ? { title: payload.title } : {}),
    options: payload.options ?? [], requestedAt: event.at };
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
 * bindings could not be read) and the status store changes — the existing resource observer,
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
    let history: PermissionEvent[], bindings: Bindings, known: Map<string, StatusRecord>;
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
    for (const event of history) {
      const key = keyOf(event.sessionGeneration, event.permissionId);
      if (event.kind === 'permission.requested') { if (!requests.has(key)) requests.set(key, event); }
      else if (!resolutions.has(key)) resolutions.set(key, event);
    }
    let complete = true;
    const needed = new Set<string>([live]);
    for (const [key, request] of requests) {
      const generation = request.sessionGeneration;
      try {
        let status = known.get(key);
        if (!status) {
          const author = bindingFor(generation);
          if (!author) { complete = false; log(`permission ${request.permissionId}: no recorded author for its session generation; not shown`); continue; }
          status = recordPermissionRequest(author, requestInput(request));
        }
        if (status.state === 'closed') continue;
        const resolved = resolutions.get(key);
        const cid = status.author.identity_cid;
        if (resolved) recordPermissionResolution(cid, resolutionInput(resolved));
        else if (generation !== live) recordPermissionResolution(cid, { sessionGeneration: generation, permissionId: request.permissionId,
          decision: 'cancelled', decisionSource: 'automatic', reason: SESSION_ENDED_REASON, at: new Date().toISOString() });
      } catch (error) { complete = false; needed.add(generation); failed('reconcile', error); }
    }
    // Only a complete pass may drop provenance: keep the live generation and any generation with unfinished work.
    if (complete) {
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
  const retained: Array<() => void> = [];
  const flush = () => {
    while (retained.length) {
      try { retained[0]!(); retained.shift(); }
      catch (error) { failed('live', error); return; }
    }
  };
  const handle = (event: ConversationEventV1) => {
    if (event.sessionGeneration === live && event.permissionId && current) {
      const permissionEvent = event as PermissionEvent;
      if (event.kind === 'permission.requested') retained.push(() => recordPermissionRequest(current, requestInput(permissionEvent)));
      else if (event.kind === 'permission.resolved')
        retained.push(() => recordPermissionResolution(current.identityCid, resolutionInput(permissionEvent)));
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
  if (options.observe !== false) observeFleetResources({ retryWatchFailures: true, paths: [statusesDir()], roots: [] }, state => {
    if (state.health === 'healthy') { try { recover(); } catch (error) { failed('recover', error); } }
  }, shutdown.signal);
  if (!current) log('permission statuses unavailable: the session has no bound identity');
  if (bindingRecorded()) reconcile();
  return { reconcile: () => { flush(); return bindingRecorded() && reconcile(); }, stop: () => { unsubscribe(); shutdown.abort(); } };
}
