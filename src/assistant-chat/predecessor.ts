import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import type { RuntimeState } from '../agent-ours/state.js';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function record(path: string) {
  if (!lstatSync(path).isFile()) throw Error('invalid ownership record');
  return JSON.parse(readFileSync(path, 'utf8'));
}

// The catalog already authenticated the incarnation. Only the exact chain of
// released permanent instances can carry its conversation across a handoff.
export function continuesChat(
  vault: string,
  role: string,
  current: Pick<RuntimeState, 'instance' | 'name' | 'daemon'>,
  previous: { instance: string; cid: string; generation: number },
): boolean {
  try {
    let dir = vault;
    let id = current.instance;
    const visited = new Set<string>();
    for (;;) {
      if (!uuid.test(id) || visited.has(id) || !lstatSync(dir).isDirectory()) return false;
      visited.add(id);
      const owner = record(join(dir, 'instance.json'));
      if (owner.instance !== id || owner.role !== role || owner.temporary !== false) return false;
      if (dir !== vault) {
        const s: RuntimeState = record(join(dir, 'state.json'));
        if (
          s.version !== 1 ||
          s.instance !== id ||
          s.phase !== 'RELEASED' ||
          s.lifetime !== 'permanent' ||
          s.room ||
          s.admissionIntent ||
          s.daemon !== current.daemon ||
          s.name !== current.name ||
          !s.cid ||
          !OURS_ADDRESS.test(s.cid) ||
          canonicalAddress(s.cid) !== previous.cid ||
          !Number.isSafeInteger(s.generation) ||
          s.generation < 1
        )
          return false;
        if (id === previous.instance) return s.generation >= previous.generation;
      }
      if (typeof owner.predecessor !== 'string' || !uuid.test(owner.predecessor)) return false;
      id = owner.predecessor;
      dir = join(vault, 'retired-' + id);
    }
  } catch {
    return false;
  }
}
