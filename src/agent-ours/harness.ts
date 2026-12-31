import { mayGrantCodexReply } from './codex-reply-policy.js';
import { canAddCodexReply, replyTool } from '../harness/codex-app-server-proxy.js';
import { claudeReplyGrant, record } from './reply-policy.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AcpMcpServer } from '../harness/types.js';
import type { ResolvedRole } from '../config.js';

export interface ManagedHarnessOurs {
  server: AcpMcpServer;
  native: Record<string, unknown>;
  personalText?: boolean;
}
/** Do not pass the supervisor's ours connection credentials to harness children. */
export function managedChildEnvironment(input: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || (/^OURS_/i.test(key) && !key.startsWith('OURS_FLEET_'))) continue;
    out[key] = value;
  }
  out.FLEET_OURS_MANAGED = '1';
  return out;
}
/** Replace ours only; retain the user's ordinary harness configuration and plugins. */
export function prepareManagedHarness(
  role: ResolvedRole,
  stateDir: string,
  cwd: string,
  descriptor: string,
  env: Record<string, string>,
  enrolled = false,
): { ours: ManagedHarnessOurs; env: Record<string, string> } {
  const child = managedChildEnvironment({ ...process.env, ...env });
  const bridge = fileURLToPath(new URL('./bridge.js', import.meta.url));
  const server: AcpMcpServer = {
    name: 'ours',
    command: process.execPath,
    args: [bridge],
    env: [{ name: 'FLEET_OURS_BRIDGE_DESCRIPTOR', value: descriptor }],
  };
  // Portable allow covers bound identity messaging, not all tools on the server.
  const opts = record(role.harness_options);
  const personalText = enrolled && role.name !== 'Assistant' && !role.roomMemberStartup
    && ['ask','allow','auto'].includes(role.permissions?.approval)
    && !['plan','dontAsk','untrusted'].includes(String(opts.permission_mode ?? opts.approval))
    && !role.session_options?.acp?.command && !role.session_options?.codex_app_server?.command;
  const config = role.harness === 'codex' && child.CODEX_CONFIG ? JSON.parse(child.CODEX_CONFIG) : {};
  const previous = enrolled ? record(config.mcp_servers?.ours) : {};
  // Keep the user's restrictions, never inherit an alternate command or credentials.
  const restrictions = Object.fromEntries(Object.entries(previous).filter(([key]) =>
    ['enabled','disabled_tools','enabled_tools','default_tools_approval_mode'].includes(key)));
  const portable = role.harness === 'codex' && role.permissions?.approval === 'allow'
    ? Object.fromEntries([
      'current_identity', 'get_messages', 'list_history', 'list_contacts', 'send_message',
    ].map(name => [name, { approval_mode: 'approve' }]))
    : undefined;
  const tools:Record<string,unknown> = { ...portable };
  for (const [name,value] of Object.entries(record(previous.tools))) {
    // An approval for a different connector cannot grant rights on the bridge.
    const { approval_mode, ...rest } = record(value);
    if (approval_mode !== 'approve') tools[name] = value;
    else if (Object.keys(rest).length) tools[name] = { ...record(tools[name]), ...rest };
  }
  if (role.harness === 'codex' && personalText && canAddCodexReply(previous)
      && mayGrantCodexReply(child, cwd, opts.profile)) {
    tools[replyTool] = { ...record(tools[replyTool]), approval_mode: 'approve' };
  }
  const native = {
    mcp_servers: {
      ours: {
        command: process.execPath,
        args: [bridge],
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor },
        ...restrictions,
        ...(Object.keys(tools).length ? { tools } : {}),
      },
    },
    plugins: { 'ours@ours-codex-marketplace': { enabled: false } },
  };
  if (role.harness === 'codex') {
    child.CODEX_CONFIG = JSON.stringify({
      ...config,
      mcp_servers: { ...config.mcp_servers, ...native.mcp_servers },
      plugins: { ...config.plugins, ...native.plugins },
    });
    // codex-acp otherwise prefers a same-name connector from the user's config.
    child.DISABLE_MCP_CONFIG_FILTERING = 'true';
  }
  return { ours: { server, native, personalText }, env: child };
}
export function managedClaudeMeta(
  base: Record<string, unknown> | undefined,
  personalText = false,
): Record<string, unknown> {
  const meta = base ?? {},
    claude = (meta.claudeCode ?? {}) as Record<string, unknown>;
  const options = (claude.options ?? {}) as Record<string, unknown>;
  const settings =
    typeof options.settings === 'string'
      ? JSON.parse(readFileSync(options.settings, 'utf8'))
      : ((options.settings ?? {}) as Record<string, unknown>);
  return {
    ...meta,
    claudeCode: {
      ...claude,
      options: {
        ...options,
        ...(personalText ? claudeReplyGrant(options,settings) : {}),
        settings: {
          ...settings,
          enabledPlugins: { ...settings.enabledPlugins, 'ours@ours.network': false },
        },
      },
    },
  };
}
