import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { fenced, type ChatBinding } from './binding.js';

export function registerTeamTools(
  server: McpServer,
  bind: () => ChatBinding | undefined,
  admit: () => Promise<() => void>,
  read: () => Promise<unknown>,
) {
  server.registerTool(
    'fleet_assistant_team_readiness',
    {
      description:
        'Check approved team roles and the active subscription. Read only. Results describe availability, never permission to start an agent.',
      inputSchema: {},
    },
    async () => {
      let release: (() => void) | undefined;
      try {
        release = await admit();
        const binding = bind();
        if (!binding) throw Error();
        fenced(binding, () => {});
        const result = await read();
        return fenced(binding, () => ({
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        }));
      } catch {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'team_readiness_unavailable' }],
        };
      } finally {
        release?.();
      }
    },
  );
}
