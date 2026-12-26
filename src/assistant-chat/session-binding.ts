import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';

type Backend = { harness: string; session: string };
const file = (dir: string) => join(dir, '.assistant-session-harness.json');
export const tracksSession = (dir: string) => existsSync(file(dir));
function identity(dir: string, backend: Backend) {
  const path = join(dir, backend.session === 'acp' ? '.acp-session-id' : '.session-id');
  return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
}

// A backend's session id is opaque. Never pass it to another harness, including
// on an automatic retry after a failed first launch of the replacement.
export function needsFreshSession(dir: string, backend: Backend): boolean {
  if (!existsSync(file(dir))) {
    // A previous installation can leave a conversation without recording its
    // backend. Its current configuration is not proof of where the ID came from.
    return existsSync(join(dir,'.booted')) || existsSync(join(dir,'.acp-session-id'));
  }
  try {
    const saved = JSON.parse(readFileSync(file(dir), 'utf8'));
    return saved.state !== 'ready' || saved.harness !== backend.harness ||
      saved.session !== backend.session || !saved.id || saved.id !== identity(dir, backend);
  } catch { return true; }
}
export function bindAssistantSession(dir: string, backend: Backend, state: 'starting' | 'ready') {
  const {harness, session} = backend;
  const id = state === 'ready' ? identity(dir, backend) : null;
  withSynchronousFileLock(file(dir)+'.lock', () => {
    replaceFileAtomically(file(dir), JSON.stringify({state,harness,session,id}), 0o600, {}, {durable:true});
  });
}

// An installation predating this marker may still have a resumable session.
// Record the old backend before publishing the first edited configuration.
export function rememberAssistantSession(dir: string, backend: Backend) {
  withSynchronousFileLock(file(dir)+'.lock', () => {
    if (existsSync(file(dir))) return;
    const {harness, session} = backend;
    const id = identity(dir, backend);
    replaceFileAtomically(file(dir), JSON.stringify({state:'ready',harness,session,id}), 0o600, {}, {durable:true});
  });
}

export function clearSessionBinding(dir:string) {
  withSynchronousFileLock(file(dir)+'.lock',()=>rmSync(file(dir),{force:true}));
}
