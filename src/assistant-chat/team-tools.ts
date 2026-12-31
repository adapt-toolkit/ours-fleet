import { teamBrains, type TeamBrains } from '../application/team-model-schema.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { agentActor } from '../application/agent-actor.js';
import { fenced, type ChatBinding, type ManagedRuntime } from './binding.js';

export function registerTeamTools(
  server: McpServer,
  bind: () => ChatBinding | undefined,
  admit: () => Promise<() => void>,
  read: (brains?: TeamBrains) => Promise<unknown>,
  managed?: () => ManagedRuntime | undefined,
) {
  server.registerTool(
    'fleet_assistant_team_readiness',
    {
      description:
        'Inspect configured team models and active subscription availability. This optional diagnostic does not authorize or start a mission.',
      inputSchema: { brains: teamBrains.optional() },
    },
    async (args) => {
      let release: (() => void) | undefined;
      try {
        release = await admit();
        const check = () => {
          if (managed) {
            const runtime = managed();
            if (!runtime) throw Error('forbidden');
            agentActor(runtime);
          } else {
            const binding = bind();
            if (!binding) throw Error('forbidden');
            fenced(binding, () => {});
          }
        };
        check();
        const result = await read(args?.brains);
        check();
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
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
