import type { FleetConfig, ResolvedRole } from '../config.js';
import { knownAdapters } from '../harness/registry.js';
import { analyzeRolePermissions } from '../permissions.js';
import { resolveTemplate } from '../rooms-tasks/templates.js';
import { FleetError } from './errors.js';

type Reason = 'default_template' | 'unsupported_permissions' | 'proxy_credentials';
type Issue = { reason: Reason; message: string; key: string };

export class ConfigurationPolicyError extends FleetError {
  constructor(issue: Issue) {
    super('invalid_request', issue.message, { details: { reason: issue.reason } });
  }
}

export function proxyCredentialKeys(role: ResolvedRole) {
  return Object.keys(role.env ?? {}).filter(key =>
    /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/i.test(key) || /authorization/i.test(key));
}

export function defaultRoomTemplate(config: Pick<FleetConfig, 'rooms' | 'tasks' | 'roomTemplates'>) {
  const name = config.rooms?.defaults?.template ?? config.tasks?.default_room_template;
  return name ? { name, resolved: resolveTemplate(name, config.roomTemplates ?? {}) } : undefined;
}

// Strict loading already checks schema and isolation mounts for both versions.
// Only explicit policy violations can block a save. Doctor also checks live
// processes, installations and account health, which can require a save to fix.
function violations(config: FleetConfig) {
  const issues: Issue[] = [];
  function add(reason: Reason, message: string, subject: unknown) {
    issues.push({ reason, message, key: JSON.stringify([reason, subject]) });
  }
  const template = defaultRoomTemplate(config);
  if (template && !template.resolved)
    add('default_template', 'The default room template does not exist.', template.name);
  const adapters = new Set(knownAdapters());
  for (const role of config.roles) {
    if (adapters.has(role.harness) && !analyzeRolePermissions(role).supported)
      add('unsupported_permissions', `The harness cannot apply the permissions for ${role.name}.`,
        [role.name, role.harness, role.permissions]);
    if (role.auth_proxy) for (const key of proxyCredentialKeys(role))
      add('proxy_credentials', `Remove credential variables from the environment of ${role.name} when using an auth proxy.`,
        [role.name, key]);
  }
  return issues;
}

/** Compare resolved settings so an unrelated edit or a partial repair remains possible. */
export function newConfigurationIssues(before: FleetConfig, after: FleetConfig) {
  const proposed = violations(after);
  if (!proposed.length) return [];
  const existing = new Set(violations(before).map(issue => issue.key));
  return proposed.filter(issue => !existing.has(issue.key));
}
