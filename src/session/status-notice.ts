import type { ConversationEventStore } from './conversation-store.js';

export type StatusLedgerKind = 'status.published' | 'status.updated' | 'status.answered' | 'status.closed';
export const STATUS_LEDGER_KINDS: readonly StatusLedgerKind[] = ['status.published', 'status.updated', 'status.answered', 'status.closed'];

/** One status change as recorded in its author's conversation. `status` is the status as it was at that change. */
export interface StatusLedgerNotice {
  /** Stable per change (`<statusId>:published`, `<statusId>:answered:<submissionId>`, ...): appended at most once. */
  key: string;
  statusId: string;
  revision: number;
  status: Record<string, unknown>;
}
export interface StatusLedgerEntry { kind: StatusLedgerKind; notice: StatusLedgerNotice }
export interface StatusLedgerBinding { sessionGeneration: string; acpSessionId?: string }

/** Keys already in each store; filled by one full scan, then kept current by this module's own appends (single writer). */
const recorded = new WeakMap<ConversationEventStore, Set<string>>();
function recordedKeys(store: ConversationEventStore): Set<string> {
  let keys = recorded.get(store);
  if (keys) return keys;
  keys = new Set();
  let after: string | undefined;
  do {
    const page = store.page({ after, limit: 1000 });
    for (const event of page.events)
      if ((STATUS_LEDGER_KINDS as readonly string[]).includes(event.kind)) keys.add((event.payload as unknown as StatusLedgerNotice).key);
    if (!page.hasMore) break;
    after = page.nextCursor;
  } while (after);
  recorded.set(store, keys);
  return keys;
}

/**
 * Appends the status changes this conversation does not have yet, in order. Only the role's runner calls this, from
 * the committed status store, never from model output. Returns how many were appended.
 */
export function appendStatusNotices(store: ConversationEventStore, binding: StatusLedgerBinding, entries: StatusLedgerEntry[]): number {
  const keys = recordedKeys(store);
  let appended = 0;
  for (const { kind, notice } of entries) {
    if (keys.has(notice.key)) continue;
    store.append({ kind, source: 'fleet_lifecycle', sessionGeneration: binding.sessionGeneration,
      ...(binding.acpSessionId ? { acpSessionId: binding.acpSessionId } : {}), payload: notice });
    keys.add(notice.key);
    appended++;
  }
  return appended;
}
