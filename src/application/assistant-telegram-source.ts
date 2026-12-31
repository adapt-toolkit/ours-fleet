import { canonicalAddress } from '../ours-address.js';
import { assistantAddress } from './agent-contact.js';
import { digest } from '../assistant-chat/store.js';
import {
  connectorEndpoint,
  ownerTelegramChannel,
  type OwnerTelegramChannel,
} from '../web/telegram-routes.js';

async function fetchEvidence(route: string, wireId: string): Promise<unknown> {
  const { base, credential } = connectorEndpoint();
  const token = credential?.();
  const response = await fetch(base + '/inbound-source', {
    method: 'POST',
    redirect: 'error',
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-ours-api-token': token } : {}),
    },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ route, wireId }),
  });
  if (!response.ok) return;
  const data = (await response.json()) as { ok?: boolean; source?: unknown };
  if (data?.ok === true) return data.source;
}

/** For the host's received wire record only. Neither message text nor a model-provided envelope
 * proves delivery, and this result alone never starts a task. */
export async function telegramOwnerSource(
  incoming: { sender: string; recipient: string; wireId: string },
  selected: () => OwnerTelegramChannel | undefined = ownerTelegramChannel,
  lookup: (route: string, wireId: string) => Promise<unknown> = fetchEvidence,
  assistant: () => string | undefined = assistantAddress,
) {
  try {
    const owner = selected();
    if (
      !owner?.revision ||
      canonicalAddress(owner.address) !== canonicalAddress(incoming.sender) ||
      canonicalAddress(incoming.recipient) !== assistant() ||
      !/^[a-f0-9]{64}$/i.test(incoming.wireId)
    )
      return;
    const before = digest(owner);
    const proof = (await lookup(owner.route, incoming.wireId)) as
      Record<string, unknown> | undefined;
    const after = selected();
    if (
      !after ||
      before !== digest(after) ||
      !proof ||
      proof.route !== owner.route ||
      proof.chatId !== owner.chatId ||
      proof.revision !== owner.revision ||
      proof.bot !== owner.bot ||
      typeof proof.peer !== 'string' ||
      canonicalAddress(proof.peer) !== canonicalAddress(incoming.recipient) ||
      typeof proof.edited !== 'boolean' ||
      typeof proof.messageId !== 'number' ||
      !Number.isSafeInteger(proof.messageId) ||
      proof.messageId <= 0 ||
      typeof proof.updateId !== 'number' ||
      !Number.isSafeInteger(proof.updateId) ||
      proof.updateId < 0 ||
      typeof proof.date !== 'number' ||
      !Number.isSafeInteger(proof.date) ||
      !(proof.date * 1000 >= Date.parse(owner.setAt))
    )
      return;
    const key = digest(['telegram', owner.bot, owner.chatId, proof.messageId]);
    return {
      key,
      deliveryKey: digest([key, proof.updateId]),
      edited: proof.edited,
      updateId: proof.updateId,
      routeVersion: before,
    };
  } catch {
    return;
  }
}
