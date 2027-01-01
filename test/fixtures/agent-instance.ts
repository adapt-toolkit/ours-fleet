import { createHash } from 'node:crypto';
import { basename } from 'node:path';

/** Unique IDs for fixture directories that have no catalog record: one agent per name, for the whole test. */
export function fixtureInstance(roleDir: string): string {
  const hex = createHash('sha256').update(basename(roleDir)).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join('-');
}
