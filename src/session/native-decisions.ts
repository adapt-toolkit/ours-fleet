import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { FleetError } from '../application/errors.js';

export const TOOL_USE_ID = /^[A-Za-z0-9_.-]{1,200}$/;
export const MAX_SUGGESTIONS = 8;
export const MAX_OFFERED = 12;
export const MAX_FEEDBACK = 1000;
/** One decision for one held request: allow or deny, or `native` (hand it back to Claude's own prompt). */
/**
 * `suggestion`: allow and apply that one received suggestion (by its index); `message`: a deny's words for Claude;
 * `stop`: deny and stop the turn. Codex: `offered` answers with that one offered decision (by index), exactly as Codex
 * offered it; `scope: 'session'` grants requested permissions for the session instead of the turn.
 */
export type NativePermissionDecision = {
  toolUseId: string;
  decision: 'allow' | 'deny' | 'native';
  by: 'app' | 'terminal' | 'timeout' | 'ended';
  at: number;
  suggestion?: number;
  message?: string;
  stop?: true;
  offered?: number;
  scope?: 'session';
};
export function nativeDecisionPath(directory: string, toolUseId: string) {
  return join(
    directory,
    'decision-' + createHash('sha256').update(toolUseId).digest('hex') + '.json',
  );
}
/**
 * Create the one decision file for an exact request; false when a decision already exists (the first one stands).
 * Linked into place from a private temporary file, so it is never seen half-written and never replaced.
 */
export function claimNativeDecision(
  directory: string,
  row: Omit<NativePermissionDecision, 'at'>,
): boolean {
  if (!TOOL_USE_ID.test(row.toolUseId))
    throw new FleetError('invalid_request', 'Invalid permission request id');
  const path = nativeDecisionPath(directory, row.toolUseId),
    temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify({ ...row, at: Date.now() }), { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}
export function readNativeDecision(
  directory: string,
  toolUseId: string,
): NativePermissionDecision | undefined {
  try {
    const row = JSON.parse(
      readFileSync(nativeDecisionPath(directory, toolUseId), 'utf8'),
    ) as NativePermissionDecision;
    return row.toolUseId === toolUseId &&
      ['allow', 'deny', 'native'].includes(row.decision) &&
      (row.suggestion === undefined ||
        (row.decision === 'allow' &&
          Number.isInteger(row.suggestion) &&
          row.suggestion >= 0 &&
          row.suggestion < MAX_SUGGESTIONS)) &&
      (row.message === undefined ||
        (row.decision === 'deny' &&
          typeof row.message === 'string' &&
          row.message.length > 0 &&
          row.message.length <= MAX_FEEDBACK)) &&
      (row.stop === undefined || (row.decision === 'deny' && row.stop === true)) &&
      (row.offered === undefined ||
        (row.decision !== 'native' &&
          Number.isInteger(row.offered) &&
          row.offered >= 0 &&
          row.offered < MAX_OFFERED)) &&
      (row.scope === undefined || (row.decision === 'allow' && row.scope === 'session'))
      ? row
      : undefined;
  } catch {
    return undefined;
  }
}
