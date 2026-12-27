import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The identity CID the role's session is bound to, from its own bridge descriptor. */
export function sessionIdentityCid(stateDir: string): string | undefined {
  try {
    const cid = (JSON.parse(readFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), 'utf8')) as { cid?: unknown }).cid;
    return typeof cid === 'string' && OURS_ADDRESS.test(cid) ? canonicalAddress(cid) : undefined;
  } catch { return undefined; }
}
