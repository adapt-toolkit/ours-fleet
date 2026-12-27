import { z } from 'zod';
import { existingMissionRoute } from './owner-help.js';
import { createHmac } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { choiceMessage, assistantOperation, isAgentPermission, reads, workOperation, workspaceOperation, workActor, workRequest, type OwnerTickets } from '../application/owner-operations.js';
import { requestWebControl } from '../web/control.js';
import { agentDir } from '../paths.js';
import { verifiedChatBinding, type ChatBinding, type ManagedRuntime } from './binding.js';

// Unknown fields (including nested fields) stay in the App. These IDs
// are selectors and concurrency fences, never a source of authority.
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
const instant = z.union([z.int().nonnegative(),z.iso.datetime()]);
const position = z.object({seq:z.int().positive(),at:instant});
const deviceIds = z.array(id);
const technical = new Map<string,z.ZodType>([
  ['chat.inspect',z.object({})],
  ['privacy.get',z.object({
    instance:id,revision:id,scope:id,mode:id,selected:id,restartRequired:z.boolean(),
    unread:z.int(),recent:z.array(position),latest:position,firstUnread:position,
    questions:z.array(z.object({card:id,revision:z.int(),at:instant})),
  }).partial()],
  ['contact.list',z.object({
    generation:z.int(),more:z.boolean(),contacts:z.array(z.unknown()),
  }).transform(({contacts,...page})=>({...page,count:contacts.length}))],
  ['topology.preview',z.object({previewHash:id,valid:z.boolean(),restart:z.boolean()}).partial()],
  ['telegram.get',z.object({
    primaryRevision:id.optional(),deliveryRevision:id.optional(),
    bots:z.array(z.object({revision:id,healthy:z.boolean().optional(),
      chats:z.array(z.object({revision:id.optional()}))})),
  })],
  ['setup.status',z.object({revision:id.optional()})],
  ['login.status',z.object({revision:id.optional()})],
  ['devices',z.object({activeDeviceIds:deviceIds,devices:z.array(z.object({
    id,createdAt:instant,lastUsedAt:instant.nullish(),
  }))})],
  ['profiles',z.object({providers:z.array(z.object({
    provider:id,profiles:z.array(z.object({
      id,active:z.boolean(),health:id,exhausted:z.boolean().optional(),
    })),
  }))})],
]);

// Recheck the live personal channel after the operation. Neither source
// metadata nor a previous App turn can authorize delivery of private data.
export function resultForChannel(action: string, value: unknown, binding?: ChatBinding, channel?: object) {
  const projection = technical.get(action);
  if (!projection) return value;
  const result = value as Record<string,unknown>;
  const live = binding && channel && binding.runtime.appResultChannel?.() === channel &&
    verifiedChatBinding(binding.runtime)?.scope === binding.scope;
  if (live) return {...result,fleet_private_result:true};
  const reason = id.safeParse(result.reason).data;
  const message = choiceMessage(reason);
  const fields = result.state === 'succeeded' ? projection.safeParse(result).data : undefined;
  return {
    fleet_private_result:true,detailsInApp:true,state:id.safeParse(result.state).data ?? 'unknown',
    code:id.safeParse(result.code).data,reason,
    ...(message ? {message,activeDeviceIds:deviceIds.safeParse(result.activeDeviceIds).data} : {}),
    ...(fields && typeof fields === 'object' ? fields : {}),
  };
}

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
        + 'Every change needs requestId. Source is optional audit metadata for all operations. Give each new operation a distinct ID, including repeated actions after state changes. Retry with the identical ID and parameters. Check receipts and actual state after uncertainty. '
        + 'Use standing model and cost preferences. Ask only for a new decision. '
        + existingMissionRoute + ' Use help with target missions, sessions or organization.'
        + (workspace ? ' Use help with target agents for workspace actions. Previews are optional.' : '')
        + (administrative ? ' Agent permissions and administration require the live personal App binding. Use help with target configuration, accounts or private. Use params.administration=true for administrative receipts. Access private content or send externally only on Owner instructions. Keep private results in the authenticated App. Never forward secrets.' : ''),
      inputSchema: {
        request: administrative ? assistantOperation : workspace ? workspaceOperation : workOperation,
      },
    },
    async ({ request }) => {
      let release: (() => void) | undefined, ticket: string | undefined;
      try {
        release = await admit();
        const binding = administrative ? bind?.() : undefined;
        const channel = binding?.runtime.appResultChannel?.();
        let capability: string;
        let route = '';
        if (workRequest(request)) {
          if (isAgentPermission(request) && !administrative) throw Error('forbidden');
          const runtime = managedRuntime ? managedRuntime() : bind?.()?.runtime;
          if (!runtime) throw Error('forbidden');
          ticket = tickets.offerWork(runtime, request);
          route = (runtime.dir === agentDir(runtime.role, true) ? 't.' : 'p.') + runtime.role + '.';
          capability = runtime.capability;
        } else {
          const b = binding;
          if (!administrative || !b) throw Error('forbidden');
          ticket = tickets.offer(b, request);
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
              text: JSON.stringify(resultForChannel(request.action, result, binding, channel)),
            },
          ],
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text:
                (reads as readonly string[]).includes(request.action)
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
