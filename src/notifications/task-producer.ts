import { observeFleetResources } from '../application/resource-observer.js';
import { tasksDir } from '../rooms-tasks/task-state.js';
import { acknowledgeTaskNotification, contributionEventRead, convertRetiredTaskNotifications, pendingTaskNotifications } from '../rooms-tasks/task-state.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { bootstrapMissionRooms, drainMissionCleanup } from './mission-ownership.js';
import type { ProducerConfig } from './outbox.js';
import { ReadPushes, RETRY_MS } from './read-pushes.js';

/** The Fleet manager owns this sender even when the web console is stopped.
 * Events are already durable in their owning task commit, so no second outbox
 * admission/crash window is needed. A failed task does not block other tasks. */
export class TaskNotificationProducer {
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private running?: Promise<void>;
  private offset = 0;
  private stopped = false;
  private readonly shutdown = new AbortController();
  private bootstrapAttempted = false;
  private readonly read: ReadPushes;
  private readonly request: typeof fetch;
  constructor(private readonly config: ProducerConfig, private readonly warn: (line: string) => void = () => {},
    request?: typeof fetch,
    /** Existing tasks and their layout room CIDs, registered once per start before own-room OFF can be chosen. */
    private readonly missions?: { tasks: () => TaskRecord[]; layoutRooms: (task: TaskRecord) => string[] }) {
    this.request = request ?? fetch;
    this.read = new ReadPushes(config, request);
    // Subscribe before startup replay: a commit while fetch is pending needs a second pass.
    observeFleetResources({ retryWatchFailures: true, paths: [tasksDir()], roots: [] }, state => {
      if (state.health !== 'healthy') this.warn('Task notification observation unavailable; committed events retained');
      else { this.dirty = true; void this.drain(); }
    }, this.shutdown.signal);
    void this.drain();
  }
  drain(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.dirty = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.running = this.drainOnce().catch(() => {
      this.warn('Task notification snapshot unavailable; committed events retained');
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
  private async drainOnce(): Promise<void> {
    if (this.stopped) return;
    // Deletion first: a retired task's notifications go before any other delivery work in this pass.
    if (convertRetiredTaskNotifications() || await drainMissionCleanup(this.config, this.warn, this.request)) this.retry();
    if (this.missions && !this.bootstrapAttempted && !this.stopped) {
      // One startup attempt. Association failure neither blocks task events nor schedules another registration.
      this.bootstrapAttempted = true;
      try { await bootstrapMissionRooms(this.config, this.missions.tasks, this.missions.layoutRooms, this.request); }
      catch { this.warn('Mission room registration failed; own-room message preference may be unavailable'); }
    }
    if (await this.read.cancel(ids => ids.filter(contributionEventRead), this.shutdown.signal)) this.retry(RETRY_MS);
    const pending = pendingTaskNotifications(this.warn);
    if (!pending.length) return;
    const start = this.offset % pending.length;
    const batch = [...pending.slice(start), ...pending.slice(0, start)].slice(0, 32);
    this.offset = start + batch.length;
    // Retry only outstanding work; never run an idle discovery timer.
    this.retry();
    for (let index = 0; index < batch.length; index += 4) {
      if (this.stopped) break;
      await Promise.all(batch.slice(index, index + 4).map(async task => {
        for (const event of task.events.slice(0, 32)) {
          if (this.stopped) break;
          try {
            const response = await this.request(this.config.origin + '/api/v1/send', {
              method: 'POST', redirect: 'error', signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(10_000)]),
              headers: { ...(this.config.gatewayCredential
                ? { 'X-Ours-Api-Token': this.config.gatewayCredential, 'X-Ours-Notifications-Producer': this.config.token }
                : { Authorization: `Bearer ${this.config.token}` }), 'Content-Type': 'application/json' },
              body: JSON.stringify(event),
            });
            await response.body?.cancel();
            if (!response.ok) {
              this.warn(response.status === 400 && event.delivery
                ? 'Notification service does not support push-only task events; committed events retained'
                : `Task notification delivery pending (HTTP ${response.status}); committed event retained`);
              break;
            }
            acknowledgeTaskNotification(task.taskId, event.eventId);
            if (/^task:[^:]+:(?:progress|review):/.test(event.eventId)) this.read.accepted(event.eventId);
          } catch {
            this.warn('Task notification delivery pending; committed event retained');
            break;
          }
        }
      }));
    }
  }
  async close(): Promise<void> { this.stopped = true; clearTimeout(this.timer); this.shutdown.abort(); await this.running; }
}
