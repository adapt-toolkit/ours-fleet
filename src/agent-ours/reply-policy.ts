import { replyTool } from '../harness/codex-app-server-proxy.js';
const claudeName = 'mcp__ours__' + replyTool;
type Settings = Record<string, unknown>;
export function record(value: unknown): Settings {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Settings) : {};
}
export function claudeReplyGrant(options: Settings, settings: Settings) {
  const { allowedTools, disallowedTools, permissionMode } = options;
  const permissions = record(settings.permissions);
  const blocks = (rules: unknown) =>
    rules !== undefined &&
    (!Array.isArray(rules) ||
      rules.some(
        (rule) =>
          typeof rule !== 'string' ||
          rule === '*' ||
          rule === 'mcp__ours' ||
          (rule.startsWith('mcp__ours__') && (rule.includes('*') || rule.startsWith(claudeName))) ||
          rule === 'mcp__*',
      ));
  if (
    [permissionMode, permissions.defaultMode].some(
      (mode) => mode === 'plan' || mode === 'dontAsk',
    ) ||
    [disallowedTools, permissions.ask, permissions.deny].some(blocks) ||
    (allowedTools !== undefined && !Array.isArray(allowedTools))
  )
    return {};
  const current = allowedTools ?? [];
  return current.includes(claudeName) ? {} : { allowedTools: [...current, claudeName] };
}
