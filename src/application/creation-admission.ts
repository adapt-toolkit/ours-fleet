import { createHash } from 'node:crypto';
import { readFileSync, statSync, realpathSync } from 'node:fs';
import type { SpawnOpts } from '../spawn.js';
import type { ResolvedRole } from '../config.js';
import { FleetError } from './errors.js';
import { pinSelection, SessionCatalog } from './session-catalog.js';

export interface CreationAccess {
  catalog?: SessionCatalog;
  guard?: () => void;
  checkAccount?: boolean;
  directWarning?: (message: string) => void;
}

export function configurationFingerprint(files: string[]) {
  const hash = createHash('sha256');
  for (const file of files) {
    const stat = statSync(file);
    hash.update(JSON.stringify([file, stat.mtimeMs, stat.size])).update(readFileSync(file));
  }
  return hash.digest('hex');
}

// Capture before the first asynchronous check. The new role's own document
// isn't among the reviewed inputs and publication must not invalidate itself.
export async function reviewCreation(
  options: SpawnOpts,
  role: ResolvedRole,
  files: string[],
  access: CreationAccess,
) {
  const { catalog = new SessionCatalog({}), guard } = access;
  guard?.();
  const { revision, assertSelected } = pinSelection([role.harness]);
  const sources = [
    ...files,
    ...[options.loopsFile, options.isolationFile].filter((f): f is string => !!f),
  ];
  const version = configurationFingerprint(sources);
  const cwd = options.cwd && realpathSync(options.cwd);
  const assertCurrent = () => {
    guard?.();
    assertSelected();
    try {
      if (version === configurationFingerprint(sources) && (!options.cwd || cwd === realpathSync(options.cwd)))
        return;
    } catch {
      /* Missing inputs invalidate approval too. */
    }
    throw new FleetError('stale_state', 'Launch inputs changed. Review the plan again.');
  };
  const brain = options.agentDefinition?.brain ?? options.brain;
  if (brain && 'inline' in brain) {
    const direct =
      options.surface === 'cli' &&
      !options.agentDefinition &&
      !options.callerRole &&
      !options.roomMemberStartup &&
      !options.taskOwner &&
      typeof brain.inline.effort === 'string';
    await catalog.inline(
      role,
      direct && access.directWarning
        ? { kind: 'direct-cli', warn: access.directWarning }
        : 'resolved',
    );
    assertCurrent();
  }
  if (access.checkAccount) {
    const { harness, session, model, effort } = role;
    await catalog.verify({ harness, session, model, effort }, true, assertCurrent);
    assertCurrent();
  }
  return { assertCurrent, revision, version };
}
