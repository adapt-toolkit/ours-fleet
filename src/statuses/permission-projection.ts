import type { ConversationEventV1, PermissionRequestedPayload, PermissionResolvedPayload } from '../session/conversation-types.js';
import type { AgentSession } from '../session/types.js';
import {
  pendingPermissionsOutside, recordPermissionRequest, recordPermissionResolution, type StatusAuthorBinding,
} from './status-store.js';

/** The reason recorded for a request whose session generation is no longer the live one. */
export const SESSION_ENDED_REASON = 'the session ended while this request was pending';

type ProjectionSession = Pick<AgentSession, 'conversationSnapshot' | 'conversationPage' | 'subscribeConversation'>;

/**
 * Mirrors this role's harness permission requests as `permission` statuses (feed card + one push until resolved).
 * Runs in the role's runner and reads only its own conversation's permission records: a request becomes a pending
 * status with the author and mission binding as they are when it arrives; the harness's own resolution ends it.
 * It never decides, expires or answers anything. Answers use the existing permission route.
 *
 * At start, requests still pending from an earlier session generation are ended: a generation is one runner's
 * in-memory session (a new UUID per start), so its pending requests ended with that process and the existing route
 * refuses any other generation. Requests of the live generation are never ended here.
 */
export function startPermissionProjection(session: ProjectionSession, binding: () => StatusAuthorBinding | undefined,
  log: (line: string) => void): { stop(): void } {
  const live = session.conversationSnapshot?.().sessionGeneration;
  if (!live || !session.subscribeConversation) return { stop() {} };
  // Changes the store could not take yet; retried, in order, with the next permission record.
  const retained: Array<() => void> = [];
  let warned = false;
  const apply = (change: () => void) => {
    retained.push(change);
    while (retained.length) {
      try { retained[0]!(); retained.shift(); warned = false; }
      catch (error) {
        if (!warned) log(`permission status not recorded yet: ${(error as Error)?.message ?? String(error)}`);
        warned = true;
        return;
      }
    }
  };
  const handle = (event: ConversationEventV1) => {
    if (event.sessionGeneration !== live || !event.permissionId) return;
    const permissionId = event.permissionId;
    if (event.kind === 'permission.requested') {
      // The author and mission as they are now, when the request arrives.
      const author = binding();
      if (!author) { log('permission status skipped: the session has no bound identity'); return; }
      const payload = event.payload as PermissionRequestedPayload;
      apply(() => recordPermissionRequest(author, {
        sessionGeneration: live, permissionId, ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        ...(payload.title ? { title: payload.title } : {}), options: payload.options ?? [], requestedAt: event.at,
      }));
    } else if (event.kind === 'permission.resolved') {
      const author = binding();
      if (!author) return;
      const payload = event.payload as PermissionResolvedPayload;
      apply(() => recordPermissionResolution(author.identityCid, {
        sessionGeneration: live, permissionId, decision: payload.decision, decisionSource: payload.decisionSource,
        ...(payload.optionId ? { optionId: payload.optionId } : {}), ...(payload.reason ? { reason: payload.reason } : {}), at: event.at,
      }));
    }
  };
  // A listener of the session's own conversation must never throw into the adapter.
  const safely = (event: ConversationEventV1) => {
    try { handle(event); } catch (error) { log(`permission status not recorded: ${(error as Error)?.message ?? String(error)}`); }
  };
  const unsubscribe = session.subscribeConversation(safely);
  // Records written before the subscription (the live generation only), then earlier generations' leftovers.
  let after: string | undefined;
  for (let pages = 0; session.conversationPage && pages < 10_000; pages++) {
    const page = session.conversationPage({ ...(after ? { after } : {}), limit: 1000 });
    for (const event of page.events) if (event.kind === 'permission.requested' || event.kind === 'permission.resolved') safely(event);
    if (!page.hasMore || !page.nextCursor || page.nextCursor === after) break;
    after = page.nextCursor;
  }
  const author = binding();
  if (author) for (const status of pendingPermissionsOutside(author.identityCid, live)) {
    apply(() => recordPermissionResolution(author.identityCid, {
      sessionGeneration: status.permission!.session_generation, permissionId: status.permission!.permission_id,
      decision: 'cancelled', decisionSource: 'automatic', reason: SESSION_ENDED_REASON, at: new Date().toISOString(),
    }));
  }
  return { stop: unsubscribe };
}
