import { createHash } from 'node:crypto';

/** A stable agent ID for a fixture agent. The name is only a seed; real IDs are random. */
export const agentId = (seed) => createHash('sha256').update(String(seed)).digest('hex').slice(0, 32);
