import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { SupervisorOursTools } from '../application/supervisor-ours-tools.js';
import { type Admission, type Outcome } from '../application/owner-operations.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { mentions } from '../application/owner-source.js';
import { requireTarget } from './owner-consent.js';
import type { WebServices } from './server.js';

const address = z.string().regex(OURS_ADDRESS).transform(canonicalAddress);
const revision = z.int().positive();
const label = z.string().min(1).max(256);
const schema = z.object({
  identity: z.object({ address, generation: revision }),
  contacts: z.array(
    z.object({
      name: label,
      remote: label,
      address,
      type: label,
      principalCid: z.string().regex(/^[a-f0-9]{64}$/i),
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
  const { source, action, target, params } = a.input;
  if (!source.startsWith('ap1_')) return deny();
  const read = async () => {
    const controller = await s.session(target);
    if (!controller.agentContacts) return stale();
    const { identity, contacts } = schema.parse(await controller.agentContacts());
    if (contacts.some((c) => c.address !== canonicalAddress(c.remote + '@' + c.principalCid)))
      return stale();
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
  requireTarget(a);
  const proof = {
    confirmation: z.literal(target),
    generation: revision,
    sender: address,
    contact: address,
    peer: label,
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
  if (p.sender !== identity.address || p.generation !== identity.generation) return stale();
  const matches = contacts.filter((c) => c.address === p.peer || c.name === p.peer);
  if (matches.length !== 1 || matches[0]!.address !== p.contact) return stale();
  if (p.peer !== p.contact && contacts.some(c => c.address !== p.contact &&
    c.name.length > p.peer.length && c.name.toLowerCase().includes(p.peer.toLowerCase()) &&
    mentions(a.words, c.name))) return deny();
  const api = s.oursTools ?? new SupervisorOursTools();
  // Fix both the MCP tool and the sender before any external effect.
  const request =
    action === 'contact.send'
      ? { tool: 'send_message', arguments: { contact: p.contact, text: params.text } }
      : { tool: 'remove_contact', arguments: { contact: p.contact } };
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
    after.contacts.some((c) => c.address === p.contact)
  )
    return stale();
  return { state: 'succeeded', roleId: target };
}
