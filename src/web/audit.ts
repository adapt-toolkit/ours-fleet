import { mkdirSync, statSync } from 'node:fs';
import { appendFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { safeLine } from '../application/errors.js';

/** The part of a directory or conversation read that was running. */
export type ReadStage = 'directory' | 'role' | 'session' | 'tail' | 'page' | 'response';

export interface AuditEvent {
  at?: string;
  requestId?: string;
  browser?: string;
  roleId?: string;
  actorRole?: string;
  action: string;
  result: string;
  errorCode?: string;
  latencyMs?: number;
  stage?: ReadStage;
  stageMs?: number;
  /** Estimate of the longest time this process could do nothing else. It hints at busy work but does not name a cause. */
  loopDelayMs?: number;
  bytes?: number;
  digest?: string;
}

export class AuditSink {
  readonly dir: string;
  private readonly file: string;
  private readonly memory: AuditEvent[] = [];
  degraded?: string;
  constructor(dir = join(stateRoot(), 'web', 'audit')) {
    this.dir = dir;
    this.file = join(dir, 'audit.jsonl');
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); }
    catch (error) { this.degraded = (error as Error).message; }
  }
  async record(event: AuditEvent): Promise<void> {
    const safe: AuditEvent = {
      at: event.at ?? new Date().toISOString(),
      requestId: event.requestId, browser: event.browser?.slice(0, 12),
      roleId: event.roleId, actorRole: event.actorRole, action: safeLine(event.action, 128),
      result: safeLine(event.result, 128), errorCode: event.errorCode,
      stage: event.stage, stageMs: event.stageMs, loopDelayMs: event.loopDelayMs,
      latencyMs: event.latencyMs, bytes: event.bytes, digest: event.digest,
    };
    this.memory.push(safe);
    if (this.memory.length > 1_000) this.memory.shift();
    if (this.degraded) return;
    try {
      try {
        if (statSync(this.file).size > 2 * 1024 * 1024)
          await rename(this.file, join(this.dir, `audit-${Date.now()}.jsonl`));
      } catch { /* first write */ }
      await appendFile(this.file, JSON.stringify(safe) + '\n', { mode: 0o600 });
      await this.prune();
    } catch (error) { this.degraded = (error as Error).message; }
  }
  list(limit = 200): AuditEvent[] { return this.memory.slice(-Math.min(limit, 1_000)).reverse(); }
  private async prune(): Promise<void> {
    const files = (await readdir(this.dir)).filter(file => /^audit-\d+\.jsonl$/.test(file)).sort();
    for (const file of files.slice(0, -10)) await unlink(join(this.dir, file)).catch(() => undefined);
  }
}
