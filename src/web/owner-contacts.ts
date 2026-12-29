import { requireBoundOwner } from './owner-agents.js';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { SupervisorOursTools } from '../application/supervisor-ours-tools.js';
import { type Admission, type Outcome } from '../application/owner-operations.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { checkTarget } from './owner-consent.js';
import type { WebServices } from './server.js';

const address = z.string().regex(OURS_ADDRESS).transform(canonicalAddress);
const revision = z.int().positive();
const label = z.string().min(1).max(256);
const schema = z.object({
  identity: z.object({ address, generation: revision }),
  contacts: z.array(
    z.object({
      name: label,
      address,
      type: label,
    }),
  ),
});
const stale = (): never => {
  throw new FleetError('stale_state', 'Check the latest agent contacts');
};
const deny = (): never => {
  throw new FleetError('forbidden', 'A named agent and exact contact are required');
};

export async function contacts(
  s: WebServices,
  a: Admission,
  changed: () => void,
): Promise<Outcome> {
  const { action, target, params } = a.input;
  if (a.actor) return deny();
  const read = async () => {
    const controller = await s.session(target);
    requireBoundOwner(a);
    if (!controller.agentContacts) return stale();
    const { identity, contacts } = schema.parse(await controller.agentContacts());
    return { identity, contacts };
  };
  const { identity, contacts } = await read();
  if (action === 'contact.list') {
    const { offset = 0 } = z
      .strictObject({ offset: z.int().nonnegative().optional() })
      .parse(params);
    const items = contacts.slice(offset, offset + 50);
    return {
      state: 'succeeded',
      sender: identity.address,
      generation: identity.generation,
      contacts: items.map(({ address, name, type }) => ({ address, name, type })),
      more: offset + items.length < contacts.length,
    };
  }
  if (action !== 'contact.send' && action !== 'contact.remove') return deny();
  checkTarget(a);
  const proof = {
    confirmation: z.literal(target).optional(),
    generation: revision,
    sender: address.optional(),
    contact: address.optional(),
    peer: label.optional(),
  };
  const p = z
    .strictObject(
      action === 'contact.send'
        ? {
            ...proof,
            text: z.string().refine((text) => !!text.trim() && Buffer.byteLength(text) <= 32768),
          }
        : proof,
    )
    .parse(params);
  if ((p.sender !== undefined && p.sender !== identity.address) || p.generation !== identity.generation)
    return stale();
  // Resolve once against the pinned sender. A peer is always a name and a contact always an
  // address; with both, the address cannot settle a duplicate name or contradict the chosen peer.
  const matches = contacts.filter(c => p.peer
    ? c.name === p.peer
    : c.address === p.contact);
  if (matches.length !== 1) return stale();
  const contact = matches[0]!.address;
  if (p.contact !== undefined && p.contact !== contact) return stale();
  requireBoundOwner(a);
  const api = s.oursTools ?? new SupervisorOursTools();
  // Fix both the MCP tool and the sender before any external effect.
  const request =
    action === 'contact.send'
      ? { tool: 'send_message', arguments: { address: contact, text: params.text } }
      : { tool: 'remove_contact', arguments: { address: contact } };
  const result = await api.call(target, request, identity);
  changed();
  if (
    result.result.isError ||
    result.agent !== target ||
    canonicalAddress(result.identity.address) !== identity.address ||
    result.identity.generation !== identity.generation
  )
    return stale();
  if (action === 'contact.send') return { state: 'accepted', roleId: target };
  const after = await read();
  if (
    after.identity.address !== identity.address ||
    after.identity.generation !== identity.generation ||
    after.contacts.some((c) => c.address === contact)
  )
    return stale();
  return { state: 'succeeded', roleId: target };
}
