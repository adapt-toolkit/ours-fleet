import { matchesCard, notificationBinding } from '../assistant-chat/notification-binding.js';
import { recipient } from './personal-recipient.js';
import { observeFleetResources } from '../application/resource-observer.js';
import { statusKind } from '../statuses/status-kinds.js';
import {
  bindPersonalEvent, acknowledgeResolves, acknowledgeStatusNotification, pendingStatusNotifications, resolveSeenNotifications, statusesDir,
  type StatusNotificationEvent, type StatusRecord,
} from '../statuses/status-store.js';
import type { ProducerConfig } from './outbox.js';

/** The notification service's own bounds, in UTF-16 code units (it checks `string.length`). Previews only: the card keeps the full text. */
export const PUSH_TITLE_MAX = 160, PUSH_BODY_MAX = 200;
/** Clip to `max` UTF-16 units, never splitting a code point; the ellipsis counts toward the limit. */
const clip = (text: string, max: number) => {
  if (text.length <= max) return text;
  let out = '';
  for (const point of text) { if (out.length + point.length > max - 1) break; out += point; }
  return out + '…';
};

/** Lines that have text, without Markdown heading, quote and list markers. */
const plainLines = (text: string) => text.split('\n')
  .map(line => line.replace(/^\s*(?:#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)*/, '').trim()).filter(Boolean);
/** The beginning of a chat message on one line; empty when nothing in it can be shown. */
export const messagePreview = (text: string) => clip(plainLines(text).join(' '), PUSH_BODY_MAX);

/** The mission a card belongs to: its author's, or the one a question of an agent outside the mission is about. */
const missionOf = (status: StatusRecord) => status.task_id ?? status.about?.task_id;

/** Push text from the kind's template: the agent's name and the status title; the body's first line as a preview. */
export function statusPush(status: StatusRecord): { title: string; body: string } {
  const agent = status.author.display_name ?? status.author.role;
  if(status.kind==='permission' && notificationBinding(status.author.role,true)?.cid===status.author.identity_cid)
    return {title:agent,body:'Permission requested'};
  const template = statusKind(status.kind)?.push ?? '<Agent>: <title>';
  const title = clip(template.replace('<Agent>', agent).replace('<title>', status.title).replace('<Mission>', missionOf(status) ?? ''), PUSH_TITLE_MAX);
  return { title, body: clip(plainLines(status.body)[0] ?? 'Open the feed', PUSH_BODY_MAX) };
}

/** The `/api/v1/send` or `/api/v1/resolve` request for one pending event. */
export function statusRequest(status: StatusRecord, event: StatusNotificationEvent): { path: string; body: Record<string, unknown> } {
  if (event.op === 'resolve') return { path: '/api/v1/resolve', body: { eventId: event.eventId } };
  const taskId = missionOf(status);
  return { path: '/api/v1/send', body: {
    eventId: event.eventId, ...(status.personal?.push ?? statusPush(status)),
    target: { kind: 'status', author: status.author.identity_cid, statusId: status.status_id },
    ...(taskId ? { taskId } : {}), delivery: event.delivery,
  } };
}

/**
 * A push opens the card's chat, so that chat must still be there. A resolve only marks the card's own notification as
 * read, by its event ID: it is due even when the chat is gone, or the row stays unread forever. Any other operation is
 * unknown to this release and stays where it is.
 */
const deliverable = (status: StatusRecord, event: StatusNotificationEvent) => event.op === 'resolve'
  || (event.op === 'send' && (!status.personal || matchesCard(status)));

/**
 * Sends the push and resolve events committed with each status change. Owned by the Fleet manager, so pushes do not
 * depend on the web console. Events stay durable in their status until the service accepts them; per status they go
 * strictly in order (a resolve never precedes its send, except that a personal card whose chat is gone is never sent:
 * its resolve goes alone and withdraws the send). A rejected event is retained and retried on the recovery
 * timer only; one status's failure does not block others.
 */
export class StatusNotificationProducer {
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private running?: Promise<void>;
  private stopped = false;
  private firstPass = true;
  /** The last status a pass attempted; the next pass starts after it, so rejected events never starve later statuses. */
  private cursor?: { created_at: string; status_id: string };
  private readonly shutdown = new AbortController();
  constructor(private readonly config: ProducerConfig, private readonly warn: (line: string) => void = () => {},
    private readonly request: typeof fetch = fetch, observe = true) {
    if (observe) observeFleetResources({ retryWatchFailures: true, paths: [statusesDir()], roots: [] }, state => {
      if (state.health !== 'healthy') this.warn('Status notification observation unavailable; committed events retained');
      else { this.dirty = true; void this.drain(); }
    }, this.shutdown.signal);
    // Rows of statuses seen before seeing read their notification: resolved once, by their own event IDs.
    try { resolveSeenNotifications(); } catch { this.warn('Seen status notifications not linked yet; they are linked at the next start'); }
    void this.drain();
  }
  drain(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) { this.dirty = true; return this.running; }
    this.dirty = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.running = this.drainOnce().catch(() => {
      this.warn('Status notification snapshot unavailable; committed events retained');
      this.retry();
    }).finally(() => {
      this.running = undefined;
      if (this.dirty && !this.stopped) { this.dirty = false; void this.drain(); }
    });
    return this.running;
  }
  private retry(delay = 3000) {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.drain(); }, delay);
    this.timer.unref();
  }
  private async post(path: string, body: Record<string, unknown>) {
    const response = await this.request(this.config.origin + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]),
      headers: { ...(this.config.gatewayCredential
        ? { 'X-Ours-Api-Token': this.config.gatewayCredential, 'X-Ours-Notifications-Producer': this.config.token }
        : { Authorization: `Bearer ${this.config.token}` }), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text().catch(() => '');
    return { response, text };
  }

  private async drainOnce(): Promise<void> {
    const key=recipient(this.config);
    const all = pendingStatusNotifications().filter(row=>{
      const p=row.personal;
      if(!row.notification_events!.some(event=>deliverable(row,event)))return false;
      if(!p)return true;
      if(p.blocked)return this.firstPass && bindPersonalEvent(row,key,null);
      return p.recipient?p.recipient===key:bindPersonalEvent(row,key);
    });
    this.firstPass=false;
    // Pending statuses come oldest first; continue after the last attempted one, wrapping around.
    const cursor = this.cursor, after = (status: StatusRecord) => !!cursor
      && (status.created_at.localeCompare(cursor.created_at) || status.status_id.localeCompare(cursor.status_id)) > 0;
    const start = cursor ? Math.max(0, all.findIndex(after)) : 0;
    const pending = [...all.slice(start), ...all.slice(0, start)].slice(0, 64);
    let retained = false;
    // Only independent resolves for previously admitted sends. Preserve the
    // original ordered path for any row with a send or multiple events.
    const batch = pending.filter(row => row.notification_events?.length === 1
      && row.notification_events[0]!.op === 'resolve');
    const eventIds = batch.map(row => row.notification_events![0]!.eventId);
    const handled = new Set<StatusRecord>();
    if (batch.length > 1 && Buffer.byteLength(JSON.stringify({ eventIds })) <= 16384) {
      try {
        const { response, text } = await this.post('/api/v1/resolve', { eventIds });
        if (response.ok && JSON.parse(text).processed === batch.length) {
          acknowledgeResolves(batch);
          for (const row of batch) handled.add(row);
        } else if (response.status !== 400 && response.status !== 404) {
          throw new Error('unconfirmed resolve batch');
        }
        // Older services reject the batch field. Fall through to the single-event API.
      } catch {
        this.warn('Status notification batch pending; committed events retained');
        retained = true;
        for (const row of batch) handled.add(row);
      }
    }
    for (const status of pending) {
      if (this.stopped) return;
      this.cursor = { created_at: status.created_at, status_id: status.status_id };
      if (handled.has(status)) continue;

      for (const event of status.notification_events!) {
        if (this.stopped) return;
        if(!deliverable(status,event))continue;
        const { path, body } = statusRequest(status, event);
        try {
          const { response, text } = await this.post(path, body);
          // A resolve for an event the service never admitted (dropped or deleted) has nothing left to end.
          const nothingToResolve = event.op === 'resolve' && response.status === 404 && /event not found/.test(text);
          if (!response.ok && !nothingToResolve) {
            if(status.personal && (response.status===409 || response.status===400)){
              bindPersonalEvent(status,key,response.status);
              this.warn('Personal status rejected by notification service. Event held for repair.');
              break;
            }
            this.warn(response.status === 400 || (response.status === 404 && event.op === 'resolve')
              ? 'Notification service does not support status events yet; committed status events retained'
              : `Status notification delivery pending (HTTP ${response.status}); committed event retained`);
            retained = true; break;
          }
          acknowledgeStatusNotification(status.status_id, event.eventId, event.op);
        } catch {
          this.warn('Status notification delivery pending; committed event retained');
          retained = true; break;
        }
      }
    }
    // Failures wait for the recovery timer; a full batch that went through continues at once.
    if (retained) this.retry();
    else if (all.length > pending.length && pendingStatusNotifications().length) this.dirty = true;
  }
  async close(): Promise<void> { this.stopped = true; clearTimeout(this.timer); this.shutdown.abort(); await this.running; }
}
