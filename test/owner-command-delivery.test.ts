import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { CommandDelivery } from '../src/owner-channel/command-delivery.js';

// Only this disposable child and a file-backed fake transport participate.
it.each(['queued', 'intent', 'sent', 'confirmed'])(
  'recovers local command after process death at %s',
  (phase) => {
    const root = mkdtempSync(join(tmpdir(), 'owner-command-'));
    const calls = join(root, 'effects');
    try {
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import {CommandDelivery} from './dist/owner-channel/command-delivery.js';
      import {appendFileSync} from 'node:fs';
      const [root, phase, calls]=process.argv.slice(1);
      const delivery=new CommandDelivery(root,'same-wire','role','owner','/clear');
      const stop=()=>process.kill(process.pid,'SIGKILL');
      if(phase==='queued')stop();
      if(!delivery.release('first',()=>'send'))throw Error('missing release');
      if(phase==='intent')stop();
      appendFileSync(calls,'sent');
      if(phase==='sent')stop();
      delivery.settle('completed');
      stop();
    `,
          root,
          phase,
          calls,
        ],
        { encoding: 'utf8', timeout: 5000 },
      );
      expect(child.signal, child.stderr).toBe('SIGKILL');
      const recovered = new CommandDelivery(root, 'same-wire', 'role', 'owner', '/clear');
      expect(recovered.previous()).toBe(
        phase === 'queued' ? undefined : phase === 'confirmed' ? 'completed' : 'inconclusive',
      );
      expect(recovered.release('second', () => 'send')).toBe(phase === 'queued');
      expect(existsSync(calls) ? readFileSync(calls, 'utf8') : '').toBe(
        ['sent', 'confirmed'].includes(phase) ? 'sent' : '',
      );
      expect(() =>
        new CommandDelivery(root, 'same-wire', 'role', 'other', '/clear').previous(),
      ).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
