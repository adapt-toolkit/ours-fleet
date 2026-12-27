import { existingMissionRoute } from './owner-help.js';
import { FleetError } from '../application/errors.js';
import { createHmac } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { assistantOperation, reads, workOperation, workspaceOperation, workActor, workRequest, type OwnerTickets } from '../application/owner-operations.js';
import type { TelegramDeliveries } from '../application/telegram-deliveries.js';
import { requestWebControl } from '../web/control.js';
import { agentDir } from '../paths.js';
import type { ChatBinding, ManagedRuntime } from './binding.js';

export function proof(capability: string, ticket: string) {
  return createHmac('sha256', capability)
    .update('fleet-owner-ticket-v1:' + ticket)
    .digest('hex');
}
export function registerOwnerTool(
  server: McpServer,
  bind: (() => ChatBinding | undefined) | undefined,
  admit: () => Promise<() => void>,
  tickets: OwnerTickets,
  deliveries?: TelegramDeliveries,
  managedRuntime?: () => ManagedRuntime | undefined,
) {
  const administrative = bind?.()?.runtime.role === 'Assistant';
  let workspace = administrative;
  if (!administrative && managedRuntime) {
    // Older supervisors can authenticate the connection without a complete
    // actor descriptor. Keep discovery available with the limited schema.
    // Every operation still verifies the live actor at ticket admission.
    try {
      const current = managedRuntime();
      workspace = current?.role === 'Assistant' && workActor(current).workspaceOwner;
    } catch {
      workspace = false;
    }
  }
  server.registerTool(
    'fleet_owner',
    {
      description: 'Authenticated Fleet work. Use request {action,target,params,requestId}. '
        + 'A requestId is required for every work change. Give each new operation a distinct ID, including repeated actions after state changes. Retry with the identical ID and parameters. Check receipts and actual state after uncertainty. '
        + 'For missions, rooms and participants no Owner message, proposal, Telegram ID or preview is required. '
        + 'Use standing model and cost preferences. Ask only for a new decision. '
        + existingMissionRoute + ' Use help with target missions, sessions or organization.'
        + (workspace ? ' Routine agent, session, model, list and layout operations need no source or proposal. Repeat the exact target in params.confirmation for deletion or fresh context.' : '')
        + (administrative ? ' For private, elevated and protected administrative actions follow the source and consent instructions in help. For a protected receipt set params.administration=true. Never send secrets.' : ''),
      inputSchema: {
        request: administrative ? assistantOperation : workspace ? workspaceOperation : workOperation,
        telegramWireId: z
          .string()
          .regex(/^[A-Fa-f0-9]{64}$/)
          .optional(),
      },
    },
    async ({ request, telegramWireId }) => {
      let release: (() => void) | undefined, ticket: string | undefined;
      try {
        release = await admit();
        let capability: string;
        let route = '';
        if (workRequest(request)) {
          const runtime = managedRuntime ? managedRuntime() : bind?.()?.runtime;
          if (!runtime) throw Error('forbidden');
          ticket = tickets.offerWork(runtime, request);
          route = (runtime.dir === agentDir(runtime.role, true) ? 't.' : 'p.') + runtime.role + '.';
          capability = runtime.capability;
        } else {
          const b = bind?.();
          if (!administrative || !b) throw Error('forbidden');
          const receipt = telegramWireId ? await deliveries?.resolve(telegramWireId, b.cid) : undefined;
          if (telegramWireId && !receipt) throw Error('forbidden');
          ticket = tickets.offer(b, request, receipt);
          capability = b.runtime.capability;
        }
        const routed = route + ticket;
        const result = await requestWebControl(
          {
            command: 'owner-ticket',
            ticket: routed,
            read: (reads as readonly string[]).includes(request.action),
            proof: proof(capability, routed),
          },
          undefined,
          59000,
        );
        if (!result) throw Error('unknown');
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                ['chat.inspect', 'contact.list', 'privacy.get', 'topology.preview', 'telegram.get', 'setup.status'].includes(request.action)
                  ? { fleet_private_result: true, ...result }
                  : result,
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text:
                error instanceof FleetError && error.message === 'missing_proposal'
                  ? 'No matching recent proposal. Ask one question with the exact target, action and consequences.'
                  : (reads as readonly string[]).includes(request.action)
                    ? 'Read unavailable. Check the Fleet connection and current access.'
                    : ticket
                      ? 'Unconfirmed. Check actual state. Do not repeat.'
                      : 'Not authorized for this request.',
            },
          ],
        };
      } finally {
        if (ticket) tickets.cancel(ticket);
        release?.();
      }
    },
  );
}
