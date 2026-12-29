import { resolveModelChain, type FleetConfig, type RoleConfig } from '../config.js';
import type { WatchdogConfig } from '../watchdog/config.js';
import type { EditableFleetModel } from './profile-configuration.js';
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
    values.set(id, {
      harness,
      session: session ?? 'acp',
      model: model ?? null,
      effort: effort ?? null,
      model_chain,
    });
  }
  for (const role of config.roles) add('agent:' + role.name, role);
  for (const watchdog of config.watchdogs) add('watchdog:' + watchdog.name, watchdog.resolvedAgent);
  for (const [id, brain] of Object.entries(config.brainPresets ?? {})) add('brain:' + id, brain);
  for (const [id, template] of Object.entries(config.agentTemplates ?? {})) {
    if (template.brain && 'inline' in template.brain) add('template:' + id, template.brain.inline);
  }
  return values;
}

export async function configurationAdmission(
  catalog: SessionCatalog,
  before: FleetConfig,
  after: FleetConfig,
  selection: ReturnType<typeof selectionSnapshot>,
  previous: EditableFleetModel,
  documents: EditableFleetModel,
) {
  function reference(document: EditableFleetModel, target: string) {
    const [kind, name] = target.split(':');
    const watchdogs = document.manifest.watchdogs as Record<string, WatchdogConfig> | undefined;
    const agent = kind === 'watchdog' ? watchdogs?.[name]?.agent : undefined;
    if (agent && 'ref' in agent) return 'agent:' + agent.ref;
    const holder =
      kind === 'agent'
        ? document.agents[name]
        : kind === 'template'
          ? document.agent_templates[name]
          : agent;
    const ref = (holder?.brain as { ref?: unknown } | undefined)?.ref;
    if (typeof ref === 'string') return 'brain:' + ref;
  }
  const original = choices(before);
  const proposed = choices(after);
  // A move consumes one old entry of the same kind. A duplicate with a new
  // explicit inline choice must still be checked even if the original remains.
  const removed = new Map<string, number>();
  const key = (document: EditableFleetModel, target: string, choice: BrainChoice) =>
    JSON.stringify([target.split(':')[0], reference(document, target), choice]);
  for (const [target, choice] of original)
    if (!proposed.has(target)) {
      const k = key(previous, target, choice);
      removed.set(k, (removed.get(k) ?? 0) + 1);
    }
  const changed = new Map<string, BrainChoice & { target: string }>();
  for (const [id, next] of proposed) {
    const same = (other: string) => JSON.stringify(original.get(other)) === JSON.stringify(next);
    if (same(id) && reference(previous, id) === reference(documents, id)) continue;
    const k = key(documents, id, next);
    if (!original.has(id) && removed.get(k)) {
      removed.set(k, removed.get(k)! - 1);
      continue;
    }
    const ref = reference(documents, id);
    // The referenced object has its own admission, including move detection.
    // Inherited defaults may differ, so defer only an identical resolved choice.
    if (ref && JSON.stringify(proposed.get(ref)) === JSON.stringify(next)) continue;
    const { model_chain, ...primary } = next;
    const ids = resolveModelChain(primary.model ?? undefined, model_chain) ?? [primary.model];
    for (const model of ids) {
      const choice = { ...primary, model };
      changed.set(JSON.stringify(choice), { ...choice, target: id });
    }
  }
  return catalog.validateChanges([...changed.values()], selection);
}
