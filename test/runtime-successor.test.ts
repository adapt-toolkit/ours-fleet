import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { RuntimeController } from '../src/agent-ours/controller.js';
import { atomicPrivateWrite } from '../src/agent-ours/state.js';

for (const temporary of [false, true]) {
  for (const step of [
    'intent',
    'archive',
    'instance',
    'owner',
    'state',
    'pin',
    'activate',
    'complete',
  ]) {
    it(
      'resumes ' + (temporary ? 'temporary' : 'permanent') + ' handoff after ' + step,
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'handoff-'));
        const instance = randomUUID();
        const acquire = (id: string) => RuntimeController.acquire(root, 'daemon', 'Agent', id);
        let c = await acquire(instance);
        const dir = c.privateDir;
        const retired = 'retired-' + instance + '/';
        const read = (name: string) => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
        try {
          const before = { instance, role: 'Agent', temporary };
          atomicPrivateWrite(join(dir, 'instance.json'), before);
          atomicPrivateWrite(join(dir, 'owner.json'), { instance, token: 'private' });
          atomicPrivateWrite(join(dir, 'identity-pin.json'), { cid: 'previous' });
          atomicPrivateWrite(join(dir, 'state.json'), {
            version: 1,
            instance,
            daemon: 'daemon',
            name: 'Agent',
            action: 'old',
            phase: 'RELEASED',
            generation: 3,
            revision: 7,
            lifetime: temporary ? 'temporary' : 'permanent',
          });
          expect(() =>
            c.successor((point) => {
              if (point === step) throw Error('interrupted');
            }),
          ).toThrow('interrupted');
          c.unlock();
          const active = read('instance');
          c = await acquire(active.instance);
          const next = c.hasPendingSuccessor() ? c.successor() : active.instance;
          expect(next).not.toBe(instance);
          expect(read('instance')).toEqual({
            role: 'Agent',
            temporary,
            instance: next,
            ...(temporary ? {} : { predecessor: instance }),
          });
          expect(read(retired + 'instance')).toEqual(before);
          expect(read(retired + 'owner')).toEqual({ instance, token: 'private' });
          expect(read(retired + 'state').instance).toBe(instance);
          expect(c.hasPendingSuccessor()).toBe(false);
          expect(c.journal.read()).toBeUndefined();
          expect(existsSync(join(dir, 'owner.json'))).toBe(false);
          expect(existsSync(join(dir, 'identity-pin.json'))).toBe(!temporary);
        } finally {
          c.unlock();
          rmSync(root, { recursive: true, force: true });
        }
      },
    );
  }
}
