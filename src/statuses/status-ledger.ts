import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { observeFleetResources } from '../application/resource-observer.js';
import type { StatusLedgerEntry } from '../session/status-notice.js';
import { listAuthorStatuses, statusesDir, type StatusRecord } from './status-store.js';

/** The identity CID the role's session is bound to, from its own bridge descriptor. */
export function sessionIdentityCid(stateDir: string): string | undefined {
  try {
    const cid = (JSON.parse(readFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), 'utf8')) as { cid?: unknown }).cid;
    return typeof cid === 'string' && OURS_ADDRESS.test(cid) ? canonicalAddress(cid) : undefined;
  } catch { return undefined; }
}

/** The status as an agent's conversation shows it: what any surface shows, without Owner-private or internal fields. */
export function ledgerStatus(status: StatusRecord): Record<string, unknown> {
  const { personal: _personal, version: _version, request_key: _key, seen_revision: _seen, seen_notified: _notified, notification_events: _events, ...visible } = status;
  if (!visible.answer) return visible;
  const { feed_reply: _feedReply, ...answer } = visible.answer;
  return { ...visible, answer };
}

/**
 * The conversation entries one committed status implies: published, each later revision (updated), the accepted
 * answer (answered), each answer delivery outcome (updated) and the close. Keys are stable, so a runner can reconcile
 * from the store at any time and append only what its ledger lacks. Each entry carries the status as committed now.
 */
export function statusLedgerEntries(status: StatusRecord): StatusLedgerEntry[] {
  // A permission request is already in the conversation as the harness's own permission records.
  if (status.personal || status.kind === 'permission') return [];
  const id = status.status_id, snapshot = ledgerStatus(status);
  const entry = (kind: StatusLedgerEntry['kind'], key: string): StatusLedgerEntry =>
    ({ kind, notice: { key: `${id}:${key}`, statusId: id, revision: status.revision, status: snapshot } });
  const entries = [entry('status.published', 'published')];
  for (let revision = 2; revision <= status.revision; revision++) entries.push(entry('status.updated', `revision:${revision}`));
  const answer = status.answer;
  if (answer) {
    entries.push(entry('status.answered', `answered:${answer.submission_id}`));
    if (answer.delivery.state !== 'pending')
      entries.push(entry('status.updated', `delivery:${answer.submission_id}:${answer.delivery.state}:${answer.delivery.at}`));
  }
  if (status.state === 'closed') entries.push(entry('status.closed', 'closed'));
  return entries;
}

/**
 * Keeps one role's conversation in step with the statuses its bound identity authored. Runs in the role's runner,
 * the ledger's only writer: on start and on every committed status change it appends what the ledger lacks. Statuses
 * are written by the agent's tools, the web answer routes and delivery, so the ledger follows the store, not callers.
 */
export function startStatusLedger(stateDir: string, record: (entries: StatusLedgerEntry[]) => number,
  log: (line: string) => void, observe = true): { reconcile(): number; stop(): void } {
  const shutdown = new AbortController();
  let warned = false;
  const reconcile = (): number => {
    if (shutdown.signal.aborted) return 0;
    const cid = sessionIdentityCid(stateDir);
    if (!cid) return 0;
    try {
      const appended = record(listAuthorStatuses(cid).flatMap(statusLedgerEntries));
      warned = false;
      return appended;
    } catch (error) {
      // The store keeps every change; the next committed change or restart appends what is missing.
      if (!warned) log(`status conversation events not recorded yet: ${(error as Error)?.message ?? String(error)}`);
      warned = true;
      return 0;
    }
  };
  if (observe) observeFleetResources({ retryWatchFailures: true, paths: [statusesDir(), join(stateDir, '.ours-bridge')], roots: [] }, state => {
    if (state.health === 'healthy') reconcile();
    else log('status observation unavailable; status conversation events resume when it recovers');
  }, shutdown.signal);
  reconcile();
  return { reconcile, stop: () => shutdown.abort() };
}
