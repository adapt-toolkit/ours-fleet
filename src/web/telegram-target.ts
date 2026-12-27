import { nativeTraits } from '../harness/native-traits.js';
import { managedAgentContact } from '../application/agent-contact.js';
import { FleetError } from '../application/errors.js';
import type { NativeConversations } from '../application/native-conversations.js';
import type { ResolvedTelegramTarget, TelegramTarget } from './telegram-routes.js';

const SAVED_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves a Telegram target to the identity it really has on this host now; nothing is taken from the request.
 * An agent is its managed contact's address; a session is its participation identity, verified against its live
 * binding (its identity name, and the Principal CID of its registered address `name@principalCid`).
 */
export function telegramTargetResolver(native: Pick<NativeConversations, 'initialize' | 'list' | 'verifiedIdentity'>,
  agentContact: (name: string) => { cid: string } = managedAgentContact) {
  return async (target: TelegramTarget): Promise<ResolvedTelegramTarget> => {
    if (target.kind === 'agent') {
      const address = agentContact(target.id).cid;
      return { ...target, peerName: address.slice(0, address.lastIndexOf('@')),
        peerCid: address.slice(address.lastIndexOf('@') + 1).toUpperCase(), label: target.id };
    }
    await native.initialize();
    const row = native.list().find(candidate => candidate.name === target.id);
    // A saved session that is not running has no live identity: the supported way in is resuming it in Ours
    // (it then joins with its own participation identity). Nothing is guessed or put in its place.
    if (!row) throw SAVED_SESSION_ID.test(target.id)
      ? new FleetError('prerequisite_unavailable', 'This session isn’t running. Resume it in Ours first; Telegram talks to running sessions.')
      : new FleetError('role_not_found', 'No such session is taking part in Ours.');
    const self = await native.verifiedIdentity(row.name);
    // Listed but not verifiably bound right now (joining, or rebinding): retryable, never a placeholder.
    if (!self || !/^[A-Fa-f0-9]{64}$/.test(self.principalCid)) throw new FleetError('capability_unavailable',
      'This session is still joining Ours with its own identity. Try again in a moment.');
    return { ...target, peerName: self.name, peerCid: self.principalCid.toUpperCase(),
      label: row.title || nativeTraits[row.harness].label };
  };
}
