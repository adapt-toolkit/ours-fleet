import { existingMissionRoute } from './owner-help.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ChatBinding, ManagedRuntime } from './binding.js';
import { withAgentLaunch } from '../application/team-authority.js';
import { teamBrains, type TeamBrains } from '../application/team-model-schema.js';
import type { TeamInput } from '../application/team-plan.js';

import type { TelegramDeliveries } from '../application/telegram-deliveries.js';
const operation = {
  requestId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  source: z.string().max(256).optional().describe('Optional audit reference only.'),
};
const taskId = z.string().regex(/^[0-9a-z]{9}[0-9a-f]{8}$/);
const version = z.number().int().positive();
const brief = z.string().min(1).max(100000);
const seat = z
  .object({
    key: z.string(),
    purpose: z.enum(['development', 'critic', 'coordination', 'research']),
    work: z.string(),
    after: z.array(z.string()),
  })
  .strict();
const team = z.union([
  z.object({ kind: z.enum(['single', 'pair', 'team']) }).strict(),
  z.object({ kind: z.literal('custom'), seats: z.array(seat) }).strict(),
]);
const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sources') }).strict(),
  z
    .object({
      action: z.literal('create'),
      ...operation,
      drafts: z.array(z.object({ title: z.string().min(1), brief }).strict()).min(1),
    })
    .strict(),
  z.object({ action: z.literal('edit'), ...operation, taskId, version, brief }).strict(),
  z.object({ action: z.literal('clarify'), ...operation, taskId, text: z.string().min(1).max(400) }).strict(),
  z
    .object({
      action: z.literal('start'),
      ...operation,
      taskId,
      version,
      team,
      brains: teamBrains.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('continue'),
      ...operation,
      taskId,
      version,
      team,
      brains: teamBrains.optional(),
      expectedBrief: z.string().max(100000).optional(),
    })
    .strict(),
]);
export function registerIntentTool(
  server: McpServer,
  bind: () => ChatBinding | undefined,
  admit: () => Promise<() => void>,
  inputs: (id: string, team: unknown, brains?: TeamBrains) => Promise<TeamInput> | TeamInput,
  start: (
    taskId: string,
    assertCurrent: () => void,
    expectedAssistantSeal: string,
  ) => Promise<string>,
  deliveries?: Pick<TelegramDeliveries, 'resolve'>,
  managed?: () => ManagedRuntime | undefined,
) {
  server.registerTool(
    'fleet_assistant_task',
    {
      description:
        existingMissionRoute + ' Plan assigned work as your own Fleet agent. Use a stable requestId per operation and reuse it on retries. Source is optional audit context. No chat, reservation or fresh Owner message is required. Create all distinct tasks in drafts. Use the returned taskId and version to edit, start or continue a task. Single, pair and team are presets. Custom teams can include one or more independent seats with optional dependencies, including just a coordinator or researcher. Use agreed Brain presets or explicit harness, session, model and effort. Ask only about a new decision or spending change. Clarify adds progress after startup. Sources is optional context for private Owner operations.',
      inputSchema: {
        request,
        telegramWireId: z
          .string()
          .regex(/^[A-Fa-f0-9]{64}$/)
          .optional(),
      },
    },
    async (input) => {
      let release: (() => void) | undefined;
      try {
        release = await admit();
        const runtime = managed ? managed() : bind()?.runtime;
        if (!runtime) throw Error('forbidden');
        const r = request.parse(input.request);
        const { AssistantIntents } = await import('../application/assistant-intents.js');
        const result = await withAgentLaunch(runtime, async () => {
          if (r.action === 'sources') {
            const b = bind();
            if (!b || b.runtime.role !== 'Assistant') return [];
            const receipt = input.telegramWireId && await deliveries?.resolve(input.telegramWireId, b.cid);
            return receipt && receipt.current()
              ? { id: receipt.id, sourceId: receipt.sourceId, edited: receipt.edited }
              : new AssistantIntents(b).sources();
          }
          const intents = new AssistantIntents(runtime);
          const { requestId, source, ...payload } = r;
          return intents.operation(r.action, requestId, payload, async (id, check) => {
            switch (r.action) {
              case 'create': return intents.create(id, r.drafts);
              case 'edit': return intents.edit(id, r.taskId, r.version, r.brief);
              case 'clarify': return intents.clarify(id, r.taskId, r.text);
              case 'start':
              case 'continue': {
                intents.assertTarget(id, r.taskId);
                const selected = await inputs(r.taskId, r.team, r.brains);
                check();
                const { seal, ...plan } = await intents.continuePlan(
                  id, r.taskId, r.version, r.team, selected,
                  r.action === 'continue' ? r.expectedBrief : undefined,
                );
                check();
                const status = await start(plan.taskId, check, seal);
                return { ...plan, status };
              }
            }
          }, source);
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
      } catch (e) {
        const message = e instanceof Error ? e.message : '';
        const reason =
          /^(?:forbidden|intent_(?:conflict|stale_version|manual_change|grant_changed|team_locked)|team_(?:plan|launch)_[a-z_:]{1,60})$/.test(
            message,
          )
            ? message
            : e instanceof z.ZodError
              ? 'invalid_request'
              : 'task_unavailable';
        return { isError: true, content: [{ type: 'text' as const, text: reason }] };
      } finally {
        release?.();
      }
    },
  );
}
