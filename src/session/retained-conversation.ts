import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionBackendId } from '../config.js';
import { readManagedRecovery, type ManagedRecovery } from '../managed-recovery.js';

/** The ACP conversation ID is independent of the runner's logical ID.
 * Older role snapshots omitted the transport and used ACP. */
const conversationFiles: Record<SessionBackendId, string> = {
  acp: '.acp-session-id',
  'codex-app-server': '.session-id',
};

export function conversationFile(session: string = 'acp') {
  if (typeof session !== 'string' || !Object.hasOwn(conversationFiles, session))
    throw Error('UNKNOWN_SESSION_TRANSPORT');
  return conversationFiles[session as SessionBackendId];
}

export function sharesRunnerId(session: string) {
  return conversationFile(session) === '.session-id';
}

function readMarker(path: string, marker = false) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error('TASK_SUPERVISOR_UNSAFE_PROOF');
  if (marker) return 'present';
  const id = readFileSync(path, 'utf8').replace(/\r?\n$/u, '');
  if (!id || id.trim() !== id || /[\0\r\n]/u.test(id))
    throw Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
  return id;
}

/** One decision for both supervisor admission and the temporary runner.
 * A missing marker cannot turn an established conversation into a first
 * launch. Only the pre-delivery cursor permits retrying a first launch. */
export function retainedConversation(
  dir: string,
  session: SessionBackendId,
  boundary: 'admitted' | 'runner',
) {
  const proof: ManagedRecovery | undefined = readManagedRecovery(dir);
  const booted = !!readMarker(join(dir, '.booted'), true);
  const runner = readMarker(join(dir, '.session-id'));
  const name = conversationFile(session);
  const shared = name === '.session-id';
  const backend = shared ? runner : readMarker(join(dir, name));
  const pending = proof?.session === 'pending';
  if (pending && (proof.readiness || proof.active || proof.initial !== 'pending'))
    throw Error('MANAGED_RECOVERY_INVALID_PROOF');
  if (!booted) {
    if (boundary === 'admitted' || proof?.session === 'established' || (!shared && backend))
      throw Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
    return { mode: 'fresh' as const, proof, runner, conversation: undefined };
  }
  if (!runner) throw Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
  // A transport sharing the runner ID already has a placeholder before
  // creating a thread. ACP may have written its own ID before the cursor.
  if (pending && (shared || !backend))
    return { mode: 'fresh' as const, proof, runner, conversation: undefined };
  if (!backend) throw Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
  return { mode: 'resume' as const, proof, runner, conversation: backend };
}

/** Adoption and explicit restart require an existing conversation.
 * Retrying a failed first launch is reserved for its current supervisor. */
export function establishedConversation(dir: string, session: SessionBackendId) {
  const saved = retainedConversation(dir, session, 'admitted');
  if (saved.mode !== 'resume' || saved.proof?.session === 'pending')
    throw Error('TASK_CONTEXT_RESUME_UNAVAILABLE');
  return saved;
}
