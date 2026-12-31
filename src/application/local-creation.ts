import { loadConfig } from '../config.js';
import type { CreationDeps } from '../creation.js';
import { verifiedFleetCaller } from '../fleet-caller.js';
import type { OpsDeps } from '../ops.js';
import {
  spawnDryRun,
  spawnPermanent as persist,
  spawnTemp as temporary,
  type SpawnOpts,
  type SupervisorLauncher,
} from '../spawn.js';
import { reviewCreation } from './creation-admission.js';
import type { SessionCatalog } from './session-catalog.js';
import { inManagedEnvironment, localLaunchGuard } from './team-authority.js';

interface Review {
  configPath?: string;
  catalog?: SessionCatalog;
}
type Target =
  | { temporary: true; binPath: string; launcher?: SupervisorLauncher }
  | { temporary: false; ops: OpsDeps };

export function directPlan(input: SpawnOpts, configPath?: string) {
  const options = {
    ...structuredClone(input),
    configPath: input.configPath ?? configPath,
    surface: input.surface ?? ('cli' as const),
  };
  return { origin: 'direct' as const, options, preview: spawnDryRun(options) };
}

export async function reviewDirectSpawn(input: SpawnOpts, service: Review, guard?: () => void) {
  const plan = directPlan(input, service.configPath);
  const warnings = new Set<string>();
  const direct =
    plan.options.surface === 'cli' && !verifiedFleetCaller() && !inManagedEnvironment();
  const { assertCurrent } = await reviewCreation(
    plan.options,
    plan.preview.resolvedRole,
    loadConfig(plan.options.configPath).files,
    {
      catalog: service.catalog,
      guard,
      directWarning: direct ? (message) => warnings.add(message) : undefined,
    },
  );
  assertCurrent();
  for (const warning of warnings) plan.preview.warning += '. ' + warning;
  return { plan, assertCurrent, warnings };
}

/** The same effects also serve pre-reviewed web requests, which have their own journal. */
export function launchReviewed(options: SpawnOpts, target: Target, creation?: CreationDeps) {
  return target.temporary
    ? temporary(options, target.binPath, target.launcher, creation)
    : persist(options, target.ops, creation);
}

export async function createLocalRole(
  input: SpawnOpts,
  target: Target,
  service: Review,
  log: (message: string) => void,
  creation: CreationDeps = {},
) {
  const options = { ...input, temp: target.temporary };
  const guard = localLaunchGuard(
    creation.guard,
    options.surface === 'agent' || !!options.callerRole,
  );
  guard();
  const { plan, assertCurrent, warnings } = await reviewDirectSpawn(options, service, guard);
  for (const warning of warnings) log('Warning: ' + warning);
  assertCurrent();
  const statePath = await launchReviewed(plan.options, target, {
    ...creation,
    guard: assertCurrent,
  });
  return { plan, statePath };
}

export const spawnTemp: typeof temporary = async (input, binPath, launcher, creation) => {
  const log = creation?.log ?? ((message: string) => process.emitWarning(message));
  return (await createLocalRole(input, { temporary: true, binPath, launcher }, {}, log, creation))
    .statePath;
};

export const spawnPermanent: typeof persist = async (input, ops, creation) =>
  (
    await createLocalRole(
      input,
      { temporary: false, ops },
      {},
      (message) => ops.log(message),
      creation,
    )
  ).statePath;
