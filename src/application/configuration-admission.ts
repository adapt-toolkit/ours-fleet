import { resolveModelChain, type FleetConfig, type RoleConfig } from '../config.js';
import type { BrainChoice } from './harness-capabilities.js';
import type { SessionCatalog } from './session-catalog.js';
import type { selectionSnapshot } from './account-selection.js';

// Compare resolved settings. Changes via a reference, a variable or a default
// count even when the Agent document itself is byte-for-byte identical.
function choices(config: FleetConfig) {
  const values = new Map<string, BrainChoice & { model_chain?: string[] }>();
  function add(id: string, role: RoleConfig) {
    if (!role.harness) return;
    const { harness, session, model, effort, model_chain } = role;
    values.set(id, { harness, session, model, effort, model_chain });
  }
  for (const role of config.roles) add('agent:' + role.name, role);
  for (const watchdog of config.watchdogs) add('watchdog:' + watchdog.name, watchdog.resolvedAgent);
  for (const [id, brain] of Object.entries(config.brainPresets ?? {})) add('brain:' + id, brain);
  for (const [id, template] of Object.entries(config.agentTemplates ?? {})) {
    if ('inline' in template.brain) add('template:' + id, template.brain.inline);
  }
  return values;
}

export async function configurationAdmission(
  catalog: SessionCatalog,
  before: FleetConfig,
  after: FleetConfig,
  selection: ReturnType<typeof selectionSnapshot>,
) {
  const original = choices(before);
  const changed = new Map<string, BrainChoice>();
  for (const [id, next] of choices(after)) {
    if (JSON.stringify(original.get(id)) === JSON.stringify(next)) continue;
    const { model_chain, ...primary } = next;
    const ids = resolveModelChain(primary.model ?? undefined, model_chain) ?? [primary.model];
    for (const model of ids) {
      const choice = { ...primary, model };
      changed.set(JSON.stringify(choice), choice);
    }
  }
  return catalog.validateChanges([...changed.values()], selection);
}
