import { isDeepStrictEqual } from 'node:util';
import { findRole, loadConfig, type FleetConfig } from '../config.js';
import type { InstallOutcome, OpsDeps } from '../ops.js';
import { defaultConfigPath } from '../paths.js';
import { localLaunchGuard } from './team-authority.js';
import { FleetError } from './errors.js';
import { FleetQueryService } from './fleet-query-service.js';
import {
  RoleCommandService,
  type LifecycleAction,
  type RoleCommandOptions,
} from './role-command-service.js';
import { verifiedFleetCaller } from '../fleet-caller.js';
import { SessionRemovalService, type SessionRemovalDeps } from './session-removal.js';
import { SessionManagement } from './session-management.js';
import { TaskRoomApplicationService } from './task-room-service.js';
import { RoleRemovalService, type LocalRemovalOptions } from './role-removal-service.js';
import { RoleRepository } from './role-repository.js';

/** CLI and SDK have the same local operator and observe the same supervisor. */
export function localLifecycle(
  configPath: string | undefined,
  ops: OpsDeps,
  options: Pick<RoleCommandOptions, 'identityGuarantee' | 'onInstallation'> = {},
) {
  const repository = new RoleRepository({ configPath });
  const query = new FleetQueryService({ repository, supervisor: ops.backend });
  return new RoleCommandService({
    ...options,
    repository,
    ops,
    configPath,
    status: async (roleId) => (await query.detail(roleId)).status,
  });
}

// Preserve the SDK's explicit config argument. A later manifest must not
// silently select new roles for an empty batch, or retarget a named role.
function select(config: FleetConfig, names: string[], path = config.files[0]) {
  if (!path) throw new FleetError('invalid_request', 'A loaded Fleet configuration is required.');
  const selected = (cfg: FleetConfig) =>
    names.length ? names.map((name) => cfg.roles.find((role) => role.name === name)) : cfg.roles;
  const original = config.files[0];
  const expected = structuredClone(selected(config));
  const guard = () => {
    const current = loadConfig(path);
    if (current.files[0] !== original || !isDeepStrictEqual(selected(current), expected))
      throw new FleetError(
        'stale_state',
        'The selected configuration changed. Reload it before continuing.',
      );
  };
  guard();
  return { path, guard };
}

async function run(
  config: FleetConfig,
  names: string[],
  ops: OpsDeps,
  action: Extract<LifecycleAction, 'start' | 'stop' | 'restart_resume' | 'restart_fresh'>,
  configPath?: string,
  identityGuarantee?: RoleCommandOptions['identityGuarantee'],
) {
  const targets = [...names];
  // The legacy SDK batch accepts only configured roles. In particular a
  // missing name cannot implicitly select a temporary worker with that ID.
  for (const name of targets) findRole(config, name);
  const admission = action === 'stop' ? undefined : localLaunchGuard();
  admission?.();
  const selected = select(config, targets, configPath);
  const path = selected.path === defaultConfigPath() ? undefined : selected.path;
  const guard = () => {
    admission?.();
    if ((path ?? defaultConfigPath()) !== selected.path)
      throw new FleetError(
        'stale_state',
        'The default configuration changed. Reload it before continuing.',
      );
    selected.guard();
  };
  const outcomes: InstallOutcome[] = [];
  const commands = localLifecycle(path, ops, {
    identityGuarantee,
    onInstallation: (outcome) => outcomes.push(outcome),
  });
  const receipts = await commands.executeBatch({
    roleIds: targets,
    action,
    guard,
    onReceipt: (receipt) => {
      if (receipt.alreadyRunning)
        outcomes.push({ role: receipt.roleId, created: false, detail: 'Already running.' });
      ops.log([receipt.roleId, receipt.action, receipt.actionId, receipt.state].join(' '));
    },
  });
  const incomplete = receipts.filter((item) => item.state !== 'succeeded');
  if (incomplete.length)
    throw new FleetError('backend_failure', 'Check the reported action IDs before retrying.', {
      details: { actionId: incomplete[0].actionId, count: incomplete.length },
    });
  return outcomes;
}

export const up: typeof import('../ops.js').up = (
  config,
  names,
  ops,
  configPath,
  identityGuarantee,
) => run(config, names, ops, 'start', configPath, identityGuarantee);

export const down: typeof import('../ops.js').down = async (config, names, ops) => {
  await run(config, names, ops, 'stop');
};

export const restartRoles: typeof import('../ops.js').restartRoles = async (
  config,
  names,
  ops,
  mode,
  configPath,
) => {
  await run(config, names, ops, mode === 'fresh' ? 'restart_fresh' : 'restart_resume', configPath);
};

export function sessionRemovalFor(
  query: FleetQueryService,
  commands: RoleCommandService,
  taskRooms: TaskRoomApplicationService,
  options: Pick<SessionRemovalDeps, 'forgetNative' | 'managedStateExists'> = {},
) {
  const rows = () => query.list(true);
  return new SessionRemovalService({
    ...options,
    rows,
    finish: commands.finishForRemoval.bind(commands),
    observeFinish: commands.observeRemovalFinish.bind(commands),
    detach: (input, guard) => SessionManagement.associations(taskRooms, rows, guard).detach(input),
  });
}

export function localRemoval(configPath: string | undefined, ops: OpsDeps) {
  const repository = new RoleRepository({ configPath });
  const query = new FleetQueryService({ repository, supervisor: ops.backend });
  const commands = localLifecycle(configPath, ops);
  const rooms = new TaskRoomApplicationService(configPath, { binPath: () => ops.binPath });
  return new RoleRemovalService({
    configPath, ops,
    currentControlRole: verifiedFleetCaller()?.caller,
    sessions: sessionRemovalFor(query, commands, rooms),
  });
}

export async function rmRole(config: FleetConfig, role: string, ops: OpsDeps, options: LocalRemovalOptions = {}) {
  const { path, guard } = select(config, [role]);
  return localRemoval(path, ops).removeDirect({
    actor: { kind: 'local_control', surface: 'sdk' },
    role, guard, actionId: options.actionId, coordinatorAcknowledged: options.coordinatorAcknowledged,
  });
}
