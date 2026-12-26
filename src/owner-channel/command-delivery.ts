import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import type { TurnOutcome } from '../session/types.js';

type Phase = 'dispatching' | 'revoked' | TurnOutcome;
interface Entry {
  version: 1;
  binding: string;
  generation: string;
  phase: Phase;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * MessageRecoveryState already owns the durable queue. At the final release
 * boundary keep a separate receipt so a lost completion or an evicted inbox
 * dedupe entry can never send the same destructive command again. No message,
 * model identifier or command output is stored.
 */
export class CommandDelivery {
  private readonly path: string;
  private readonly lock: string;
  private readonly binding: string;
  private started = false;

  constructor(directory: string, wireId: string, role: string, owner: string, text: string) {
    const root = join(directory, '.owner-command-receipts');
    this.path = join(root, digest(wireId) + '.json');
    this.lock = join(root, 'lock');
    this.binding = digest(JSON.stringify([role, owner, text]));
  }

  private read(): Entry | undefined {
    let entry: Entry;
    try {
      entry = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (
      entry?.version !== 1 ||
      entry.binding !== this.binding ||
      !entry.generation ||
      ![
        'dispatching',
        'revoked',
        'completed',
        'cancelled',
        'failed',
        'refused',
        'inconclusive',
      ].includes(entry.phase)
    )
      throw Error('Invalid Owner command receipt');
    return entry;
  }

  private save(entry: Entry) {
    replaceFileAtomically(this.path, JSON.stringify(entry), 0o600, {}, { durable: true });
  }

  previous() {
    const phase = this.read()?.phase;
    return phase === 'dispatching' ? 'inconclusive' : phase;
  }

  release(generation: string, admission: () => 'send' | 'hold' | 'revoked') {
    return withSynchronousFileLock(this.lock, () => {
      if (this.read()) return false;
      const decision = admission();
      if (decision === 'hold') return false;
      if (!generation) throw Error('Missing Owner command generation');
      this.save({
        version: 1,
        generation,
        binding: this.binding,
        phase: decision === 'send' ? 'dispatching' : 'revoked',
      });
      this.started = decision === 'send';
      return this.started;
    });
  }

  settle(outcome: TurnOutcome | 'revoked') {
    if (!this.started) return;
    withSynchronousFileLock(this.lock, () => {
      const current = this.read();
      if (current?.phase === 'dispatching') this.save({ ...current, phase: outcome });
    });
  }
}
