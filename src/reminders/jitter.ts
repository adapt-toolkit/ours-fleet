import { createHash } from 'node:crypto';

export function deterministicJitter(
  role: string, loop: string, nominalMs: number, maximumMs: number,
): number {
  if (maximumMs <= 0) return 0;
  const digest = createHash('sha256').update(`${role}\0${loop}\0${nominalMs}`).digest();
  const value = digest.readUIntBE(0, 6);
  return value % (maximumMs + 1);
}
