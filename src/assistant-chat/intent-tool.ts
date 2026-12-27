import { existingMissionRoute } from './owner-help.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fenced, type ChatBinding } from './binding.js';
import { teamBrains, type TeamBrains } from '../application/team-model-schema.js';
import type { TeamInput } from '../application/team-plan.js';

import type { TelegramDeliveries } from '../application/telegram-deliveries.js';
const id = z.string().regex(/^(?:ap1_[a-f0-9]{32}|tg1_[a-f0-9]{64})$/);
const taskId = z.string().regex(/^[0-9a-z]{9}[0-9a-f]{8}$/);
const version = z.number().int().positive();
const brief = z.string().min(1).max(100000);
const seat = z
  .object({
    key: z.string(),
    purpose: z.enum(['development', 'critic', 'coordination']),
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
  z.object({ action: z.literal('reserve'), id }).strict(),
  z
    .object({
      action: z.literal('create'),
      id,
      original: id.optional(),
      drafts: z.array(z.object({ title: z.string().min(1), brief }).strict()).min(1),
    })
    .strict(),
  z.object({ action: z.literal('edit'), id, taskId, version, brief }).strict(),
  z.object({ action: z.literal('clarify'), id, taskId, text: z.string().min(1).max(400) }).strict(),
  z
    .object({
      action: z.literal('start'),
      id,
      taskId,
      version,
      team,
      brains: teamBrains.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('continue'),
      id,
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
) {
  server.registerTool(
    'fleet_assistant_task',
    {
      description:
        existingMissionRoute + ' Use only for explicit owner work in personal chat or verified Telegram inbound text. For Telegram pass telegramWireId from get_messages on every call. Launch only from original verified private Telegram text delivered in the current turn. An edit never authorizes launch. Ask for a new direct message after restart. Never move a task across App and Telegram. First acknowledge the request. sources lists eligible owner message IDs. reserve before asking for clarification. create records ALL distinct outcomes in order, without launching. For a reply, set original to the reserved ID. edit a backlog brief with its version. start with the minimum team and the returned taskId and version. continue resumes a saved request after a new owner reply. After an App edit read the saved brief, include it exactly as expectedBrief on continue, and retain the new version. clarify records a post-start clarification once in task progress without restarting. For start and continue, brains optionally maps development, critic and coordination to a named preset or a confirmed harness/session/model/effort choice. Keep the saved choice on continue. Confirm any new or expensive choice with the Owner in chat. Never substitute models or publish without authority.',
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
        const b = bind();
        if (!b) throw Error('forbidden');
        fenced(b, () => {});
        const r = request.parse(input.request);
        const { AssistantIntents } = await import('../application/assistant-intents.js');
        const wire = input.telegramWireId;
        const receipt = wire === undefined ? undefined : await deliveries?.resolve(wire, b.cid);
        if (wire !== undefined && !receipt?.current()) throw Error('forbidden');
        const intents = new AssistantIntents(b, undefined, receipt);
        const execute = async () => {
          switch (r.action) {
            case 'sources':
              return receipt
                ? { id: receipt.id, sourceId: receipt.sourceId, edited: receipt.edited }
                : intents.sources();
            case 'reserve':
              return intents.reserve(r.id);
            case 'create':
              return intents.create(r.id, r.drafts, r.original);
            case 'edit':
              return intents.edit(r.id, r.taskId, r.version, r.brief);
            case 'clarify':
              return intents.clarify(r.id, r.taskId, r.text);
            case 'start':
            case 'continue': {
              const assertCurrent = () => intents.assertLaunch(r.id);
              assertCurrent();
              const args = [
                r.id,
                r.taskId,
                r.version,
                r.team,
                await inputs(r.taskId, r.team, r.brains),
              ] as const;
              const plan =
                r.action === 'continue'
                  ? await intents.continuePlan(...args, r.expectedBrief)
                  : intents.plan(...args);
              assertCurrent();
              const { seal, ...publicPlan } = plan;
              const status = await start(plan.taskId, assertCurrent, seal);
              return { ...publicPlan, status };
            }
          }
        };
        const result = await execute();
        return fenced(b, () => ({
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        }));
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
        const text = reason === 'team_plan_review'
          ? reason + ' A new team needs development and independent review. ' + existingMissionRoute
          : reason;
        return { isError: true, content: [{ type: 'text' as const, text }] };
      } finally {
        release?.();
      }
    },
  );
}
