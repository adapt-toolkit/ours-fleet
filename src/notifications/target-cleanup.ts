import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically } from '../atomic-file.js';
import { stateRoot } from '../paths.js';
import { producerConfig } from './outbox.js';
import { validAgentInstance } from './agent-instance.js';
export const cleanupDir = () => join(stateRoot(), 'notifications', 'removed-targets');
export type AgentTarget = { kind: 'agent'; agentId: string };
/** Only a closed agent identity authorizes this producer's role-target cleanup. */
export function notificationAgentId(target: unknown): string | null {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null;
  const value = target as Record<string, unknown>;
  return Object.keys(value).every(key => ['kind', 'agentId'].includes(key)) && value.kind === 'agent'
    && typeof value.agentId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(value.agentId) ? value.agentId : null;
}
/** `{target}`, with the removed agent's ID when it had one. */
type Marker = { target: AgentTarget; instance?: string };
const isMarker = (value: unknown): value is Marker => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => ['target', 'instance'].includes(key)) && !!notificationAgentId((value as Marker).target)
  && (!Object.hasOwn(value, 'instance') || validAgentInstance((value as Marker).instance));
export function hasPendingNotificationTargetCleanup(dir = cleanupDir()): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir).filter(file => /^[a-f0-9]{64}\.json$/.test(file)).some(file => {
    try { return isMarker(JSON.parse(readFileSync(join(dir, file), 'utf8'))); }
    catch (error) { return !(error instanceof SyntaxError); }
  });
}
/** Queue only after the owning lifecycle has established deletion, never on a failed inventory read. */
export async function retireNotificationTarget(target: AgentTarget, config = producerConfig(), dir = cleanupDir(), instance?: string): Promise<void> {
  if (!config) return;
  if (!notificationAgentId(target)) throw new Error('Invalid notification target');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  replaceFileAtomically(join(dir, createHash('sha256').update(JSON.stringify({kind: 'agent', agentId: target.agentId, ...(instance ? {instance} : {})})).digest('hex') + '.json'), JSON.stringify({target, ...(instance ? {instance} : {})}) + '\n', 0o600);
}
// Old markers requested remote deletion. They now retire only the local outbox,
// including on restart. The inbox and its read state belong to the user.
export async function drainNotificationTargetCleanup(
  retire: (target: AgentTarget, instance?: string) => Promise<void>, dir = cleanupDir(),
): Promise<void> {
  if (!existsSync(dir)) return;
  let attempts = 0;
  for (const file of readdirSync(dir).filter(file => /^[a-f0-9]{64}\.json$/.test(file))) {
    if (attempts >= 32) break;
    const path = join(dir, file);
    let value: unknown;
    try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
    if (!isMarker(value)) continue;
    try {
      attempts++;
      await (value.instance ? retire(value.target, value.instance) : retire(value.target));
      rmSync(path, {force: true});
    } catch { break; /* Retry when the outbox can be safely retired. */ }
  }
}
