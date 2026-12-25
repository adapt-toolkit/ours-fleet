import { teamBrains, type TeamBrains } from '../application/team-model-schema.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { fenced, type ChatBinding } from './binding.js';

export function registerTeamTools(
  server: McpServer,
  bind: () => ChatBinding | undefined,
  admit: () => Promise<() => void>,
  read: (brains?: TeamBrains) => Promise<unknown>,
) {
  server.registerTool(
    'fleet_assistant_team_readiness',
    {
      description:
        'Check template or proposed team models against active subscriptions. Ask the Owner in chat before changing the choice. Read only. Results describe availability, never permission to start an agent.',
      inputSchema: { brains: teamBrains.optional() },
    },
    async (args) => {
      let release: (() => void) | undefined;
      try {
        release = await admit();
        const binding = bind();
        if (!binding) throw Error();
        fenced(binding, () => {});
        const result = await read(args?.brains);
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
