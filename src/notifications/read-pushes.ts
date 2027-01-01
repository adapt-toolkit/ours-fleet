import { postLocal } from './local-request.js';
import { localService, type ProducerConfig } from './outbox.js';

const MAX_TRACKED = 1000, MAX_BATCH = 64;
export const RETRY_MS = 5000;

/**
 * Push-only events the service accepted and the owner has not read yet. The service may hold a push while the owner
 * uses the App on another device, but only Fleet learns that a chat message or Progress entry was read. Kept in
 * memory: after a manager restart a held push can arrive although it was read, never the other way round.
 */
export class ReadPushes {
  private readonly events = new Set<string>();
  private after = 0;
  constructor(private readonly config: ProducerConfig, private readonly post: typeof fetch = (...args) => fetch(...args)) {}
  accepted(eventId: string): void {
    this.events.add(eventId);
    if (this.events.size > MAX_TRACKED) this.events.delete(this.events.values().next().value!);
  }
  /** Cancels what `read` reports as read among the tracked events. True when some of it is left for a later call. */
  async cancel(read: (eventIds: string[]) => string[], signal: AbortSignal): Promise<boolean> {
    if (!this.events.size) return false;
    const all = read([...this.events]), eventIds = all.slice(0, MAX_BATCH);
    if (!eventIds.length) return false;
    if (Date.now() < this.after) return true;
    this.after = Date.now() + RETRY_MS;
    try {
      const url = this.config.origin + '/api/v1/resolve', init = {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: { ...(this.config.gatewayCredential
          ? { 'X-Ours-Api-Token': this.config.gatewayCredential, 'X-Ours-Notifications-Producer': this.config.token }
          : { Authorization: `Bearer ${this.config.token}` }), 'Content-Type': 'application/json' } as Record<string, string>,
        body: JSON.stringify({ eventIds }) };
      // Like the messages themselves, what was read stays off any proxy configured for fetch, whoever passed `post`.
      const response = localService(this.config) ? await postLocal(url, init)
        : await this.post(url, { method: 'POST', redirect: 'error', ...init });
      await response.body?.cancel();
      // 400: an earlier service, which holds nothing and resolves only status events.
      if (!response.ok && response.status !== 400) return true;
      for (const id of eventIds) this.events.delete(id);
      this.after = 0;
      return all.length > eventIds.length;
    } catch { return true; }
  }
}
