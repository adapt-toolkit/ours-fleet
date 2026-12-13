import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { stateRoot } from './paths.js';

/**
 * Fleet-side markers every listing and registration path reads without the registry (this module imports neither):
 * a session removed from Ours (hidden, restorable) and a Codex thread a failed Finish left archived.
 *
 * Remove hides a session; it never retires anything. The session's identity, keys, history and saved record stay
 * where they are, and Restore takes the marker away again.
 */
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const KEY = /^[a-f0-9]{64}$/;
const CODEX_THREAD = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;

/** Same key as the session's mission history (`session-missions.ts`): one key per session, whatever started it. */
export const nativeSessionKey = (harness: 'claude' | 'codex', id: string) => sha(`native:${harness}:${id}`);
export const roleSessionKey = (roleId: string) => sha(`role:${roleId}`);

export interface HiddenSession {
  version: 1;
  key: string;
  /** `ours`: a session started in Ours (a durable session role); `native`: a Claude or Codex session that joined. */
  origin: 'ours' | 'native';
  harness: string;
  name: string;
  removedAt: string;
  roleId?: string;
  nativeId?: string;
  cid?: string;
}

const removedRoot = () => join(stateRoot(), 'removed');
const hiddenPath = (key: string) => {
  if (!KEY.test(key)) throw new Error('Invalid session key');
  return join(removedRoot(), `${key}.json`);
};
export function hiddenSession(key: string): HiddenSession | undefined {
  if (!KEY.test(key)) return undefined;
  try {
    const value = JSON.parse(readFileSync(hiddenPath(key), 'utf8')) as HiddenSession;
    return value?.version === 1 && value.key === key ? value : undefined;
  } catch { return undefined; }
}
export function hideSession(record: Omit<HiddenSession, 'version' | 'removedAt'>): HiddenSession {
  mkdirSync(removedRoot(), { recursive: true, mode: 0o700 });
  const value: HiddenSession = { version: 1, ...record, removedAt: new Date().toISOString() };
  atomicPrivateWrite(hiddenPath(record.key), value);
  return value;
}
export function unhideSession(key: string): void { rmSync(hiddenPath(key), { force: true }); }
export function listHiddenSessions(): HiddenSession[] {
  let files: string[] = [];
  try { files = readdirSync(removedRoot()).filter(file => file.endsWith('.json')); } catch { return []; }
  return files.flatMap(file => { const value = hiddenSession(file.slice(0, -5)); return value ? [value] : []; })
    .sort((a, b) => b.removedAt.localeCompare(a.removedAt));
}
/** Removed from Ours: never listed (active or inactive) and never registered by hooks or serve-codex until Restore. */
export const isNativeHidden = (harness: 'claude' | 'codex', id: string) => hiddenSession(nativeSessionKey(harness, id)) !== undefined;
export const isRoleHidden = (roleId: string) => hiddenSession(roleSessionKey(roleId)) !== undefined;

const archivedDirectory = () => join(stateRoot(), 'native-participation', 'native-codex', 'archived');
const archivedPath = (id: string) => {
  if (!CODEX_THREAD.test(id)) throw new Error('Invalid Codex thread id');
  return join(archivedDirectory(), `${id}.json`);
};
/** A Finish archived this thread and could not unarchive it: it stays listed (`reopenFailed`) and Start unarchives it. */
export function markCodexArchived(id: string, reason: string): void {
  mkdirSync(archivedDirectory(), { recursive: true, mode: 0o700 });
  atomicPrivateWrite(archivedPath(id), { id, reason: reason.slice(0, 300), at: new Date().toISOString() });
}
export function codexArchived(id: string): boolean {
  try { readFileSync(archivedPath(id)); return true; } catch { return false; }
}
export function codexArchivedIds(): string[] {
  try {
    return readdirSync(archivedDirectory()).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5))
      .filter(id => CODEX_THREAD.test(id));
  } catch { return []; }
}
export function clearCodexArchived(id: string): void {
  try { rmSync(archivedPath(id), { force: true }); } catch { /* invalid id: nothing recorded */ }
}
