import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuditEvent, ReadStage } from './audit.js';

const SLOW_READ_MS = 1_000;
const TICK_MS = 100;
type Timing = Pick<AuditEvent, 'stage' | 'stageMs' | 'latencyMs' | 'loopDelayMs'>;

/**
 * Where a slow or failed page read spent its time. Only stage names and durations
 * are kept: never a role name, a cursor, chat text or an exception message.
 */
export class ReadTimings {
  private readonly reads = new WeakMap<FastifyRequest, (ended: 'answered' | 'interrupted') => Timing>();
  private readonly abandoned = new WeakSet<FastifyRequest>();
  constructor(private readonly record: (event: AuditEvent) => Promise<void>) {}

  /** Start timing an authenticated read; the returned function names each following stage. */
  begin(request: FastifyRequest, reply: FastifyReply, first: ReadStage): (next: ReadStage) => void {
    const startedAt = performance.now();
    const spent = new Map<ReadStage, number>();
    let stage = first, stageAt = startedAt, tickAt = startedAt, loopDelay = 0;
    const tick = () => {
      const now = performance.now();
      // An estimate: a timer fires late when busy work in this process, or a busy machine, held it up.
      loopDelay = Math.max(loopDelay, now - tickAt - TICK_MS);
      tickAt = now;
    };
    const timer = setInterval(tick, TICK_MS).unref();
    const enter = (next: ReadStage) => {
      const now = performance.now();
      spent.set(stage, (spent.get(stage) ?? 0) + now - stageAt);
      stage = next; stageAt = now;
    };
    // The audit row names this request ID, so a slow read can be matched with the browser's own timing.
    reply.header('X-Ours-Request-Id', request.id);
    const disconnected = () => {
      if (reply.raw.writableFinished) return;
      this.abandoned.add(request);
      const timing = this.end(request, 'interrupted');
      if (timing) void this.slow(request, 'aborted', timing);
    };
    reply.raw.once('close', disconnected);
    this.reads.set(request, ended => {
      clearInterval(timer);
      reply.raw.off('close', disconnected);
      tick(); enter(stage);
      // An answered read is explained by its longest stage, an interrupted one by the stage it was in.
      const named = ended === 'answered' ? [...spent].reduce((a, b) => b[1] > a[1] ? b : a)[0] : stage;
      return { stage: named, stageMs: Math.round(spent.get(named)!),
        latencyMs: Math.round(performance.now() - startedAt), loopDelayMs: Math.round(loopDelay) };
    });
    return enter;
  }

  /** The browser is gone: what the read does now is not another outcome. */
  gaveUp(request: FastifyRequest): boolean { return this.abandoned.has(request); }

  /** The timing of a read that failed, for the audit row of its error. */
  failed(request: FastifyRequest): Timing | undefined { return this.end(request, 'interrupted'); }

  async answered(request: FastifyRequest): Promise<void> {
    const timing = this.end(request, 'answered');
    if (timing) await this.slow(request, 'slow', timing);
  }

  private end(request: FastifyRequest, ended: 'answered' | 'interrupted'): Timing | undefined {
    const finish = this.reads.get(request);
    this.reads.delete(request);
    return finish?.(ended);
  }

  private async slow(request: FastifyRequest, result: string, timing: Timing): Promise<void> {
    if (timing.latencyMs! < SLOW_READ_MS) return;
    await this.record({ requestId: request.id, action: `${request.method} ${request.routeOptions.url}`, result, ...timing });
  }
}
