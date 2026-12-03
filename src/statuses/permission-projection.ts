import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { replaceFileAtomically } from '../atomic-file.js';
import type { ConversationEventV1, PermissionRequestedPayload, PermissionResolvedPayload } from '../session/conversation-types.js';
import type { AgentSession } from '../session/types.js';
import {
  listAllStatuses, recordPermissionRequest, recordPermissionResolution, type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

/** The reason recorded for a request whose session generation ended without any native resolution. */
export const SESSION_ENDED_REASON = 'the session ended while this request was pending';

type ProjectionSession = Pick<AgentSession, 'conversationSnapshot' | 'subscribeConversation'>;
type PermissionEvent = ConversationEventV1 & { permissionId: string };

/** Each session generation's author and mission, recorded when it starts (one runner = one generation). */
const BINDINGS_FILE = '.permission-bindings.json';
const BINDINGS_KEPT = 64;
type Bindings = Record<string, StatusAuthorBinding & { at: string }>;
function readBindings(stateDir: string): Bindings {
  try {
    const value = JSON.parse(readFileSync(join(stateDir, BINDINGS_FILE), 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Bindings : {};
  } catch { return {}; }
}
function recordBinding(stateDir: string, generation: string, binding: StatusAuthorBinding): void {
  const all = readBindings(stateDir);
  if (all[generation]) return;
  all[generation] = { ...binding, at: new Date().toISOString() };
  const kept = Object.entries(all).sort(([, a], [, b]) => a.at.localeCompare(b.at)).slice(-BINDINGS_KEPT);
  replaceFileAtomically(join(stateDir, BINDINGS_FILE), JSON.stringify(Object.fromEntries(kept), null, 2) + '\n', 0o600, {}, { durable: true });
}

/** Every permission record in the role's conversation ledger, all generations, in order. Read-only. */
export function permissionHistory(stateDir: string): PermissionEvent[] {
  const dir = join(stateDir, '.conversation');
  if (!existsSync(dir)) return [];
  const events: PermissionEvent[] = [];
  for (const name of readdirSync(dir).filter(file => /^events-\d{6}\.jsonl$/.test(file)).sort()) {
    let text: string;
    try { text = readFileSync(join(dir, name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.includes('"permission.')) continue;
      try {
        const event = JSON.parse(line) as ConversationEventV1;
        if ((event.kind === 'permission.requested' || event.kind === 'permission.resolved') && typeof event.permissionId === 'string'
          && typeof event.sessionGeneration === 'string') events.push(event as PermissionEvent);
      } catch { /* a torn final line is still being written */ }
    }
  }
  return events;
}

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
 * The role's conversation ledger is the source of truth. At start the whole ledger is reconciled: every request gets
 * its status with the author and mission bound for its generation; a recorded native resolution is applied as recorded;
 * a request with no resolution from an earlier generation (one runner's session, a new UUID per start, so its
 * in-memory request ended with that process and the route refuses it) is ended. Live-generation requests are never
 * ended here. While running, records follow live; a store failure is retried with the next conversation record of
 * any kind, and at the latest by the next start's reconciliation.
 */
export function startPermissionProjection(session: ProjectionSession,
  options: { stateDir: string; binding: () => StatusAuthorBinding | undefined }, log: (line: string) => void): { reconcile(): void; stop(): void } {
  const live = session.conversationSnapshot?.().sessionGeneration;
  if (!live || !session.subscribeConversation) return { reconcile() {}, stop() {} };
  const current = options.binding();
  let warned = false;
  const failed = (what: string, error: unknown) => {
    if (!warned) log(`permission status not recorded yet (${what}): ${(error as Error)?.message ?? String(error)}`);
    warned = true;
  };
  if (current) {
    try { recordBinding(options.stateDir, live, current); } catch (error) { failed('binding', error); }
  }
  const bindingFor = (generation: string): StatusAuthorBinding | undefined => {
    if (generation === live) return current;
    const stored = readBindings(options.stateDir)[generation];
    return stored ? { identityCid: stored.identityCid, role: stored.role,
      ...(stored.displayName ? { displayName: stored.displayName } : {}), ...(stored.taskId ? { taskId: stored.taskId } : {}) } : undefined;
  };
  /** Permission statuses by native identity, whoever authored them (an earlier generation may have another CID). */
  const permissionStatuses = (): Map<string, StatusRecord> => new Map(listAllStatuses().filter(status => status.kind === 'permission' && status.permission)
    .map(status => [`${status.permission!.session_generation}\u0000${status.permission!.permission_id}`, status]));

  /** Reconcile from the ledger. Idempotent; the first record of a request and of its resolution win. */
  const reconcile = (): void => {
    let history: PermissionEvent[];
    try { history = permissionHistory(options.stateDir); } catch (error) { failed('history', error); return; }
    const requests = new Map<string, PermissionEvent>(), resolutions = new Map<string, PermissionEvent>();
    for (const event of history) {
      const key = `${event.sessionGeneration}\u0000${event.permissionId}`;
      if (event.kind === 'permission.requested') { if (!requests.has(key)) requests.set(key, event); }
      else if (!resolutions.has(key)) resolutions.set(key, event);
    }
    let complete = true, known: Map<string, StatusRecord>;
    try { known = permissionStatuses(); } catch (error) { failed('statuses', error); return; }
    for (const [key, request] of requests) {
      const generation = request.sessionGeneration;
      try {
        const author = bindingFor(generation);
        let status = known.get(key);
        if (!status && author) status = recordPermissionRequest(author, requestInput(request));
        if (!status) { log(`permission ${request.permissionId}: no recorded author for its session generation; not shown`); continue; }
        if (status.state === 'closed') continue;
        const resolved = resolutions.get(key);
        const cid = status.author.identity_cid;
        if (resolved) recordPermissionResolution(cid, resolutionInput(resolved));
        else if (generation !== live) recordPermissionResolution(cid, { sessionGeneration: generation, permissionId: request.permissionId,
          decision: 'cancelled', decisionSource: 'automatic', reason: SESSION_ENDED_REASON, at: new Date().toISOString() });
      } catch (error) { complete = false; failed('reconcile', error); }
    }
    if (complete) warned = false;
  };

  // Changes the store could not take yet, retried in order with the next conversation record.
  const retained: Array<() => void> = [];
  const flush = () => {
    while (retained.length) {
      try { retained[0]!(); retained.shift(); warned = false; }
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
  // A listener of the session's own conversation must never throw into the adapter.
  const unsubscribe = session.subscribeConversation(event => {
    try { handle(event); } catch (error) { failed('live', error); }
  });
  if (!current) log('permission statuses unavailable: the session has no bound identity');
  reconcile();
  return { reconcile, stop: unsubscribe };
}
