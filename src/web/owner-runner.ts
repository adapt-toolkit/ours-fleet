import { ownerHelp } from '../assistant-chat/owner-help.js';
import {
  type Admission,
  type Outcome,
  reads,
  runOnce,
  lookupReceipt,
} from '../application/owner-operations.js';

import { stateRoot } from '../paths.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import type { WebServices } from './server.js';
import { agentAction } from './owner-agents.js';
import { missionAction } from './owner-missions.js';
import { redeem } from './owner-bridge.js';

export async function executeOwner(s: WebServices, a: Admission): Promise<Outcome> {
  const { action, target } = a.input;
  if (action === 'help') return { state: 'succeeded', ...ownerHelp(target) };
  if (action === 'receipt') {
    const previous = lookupReceipt(target, a.owner);
    if (!previous) return { state: 'unknown' };
    if (typeof previous.actionId === 'string') {
      const receipt = s.commands.get(previous.actionId) ?? s.creation.get(previous.actionId);
      if (receipt) return { ...previous, state: receipt.state };
    }
    return previous;
  }
  const perform = async (key: string) => {
    if (/^(agent|live\.|choices$|session\.(?!attach$|detach$|linkStatus$))/.test(action))
      return agentAction(s, a, key);
    return missionAction(s, a, key);
  };
  if ((reads as readonly string[]).includes(action)) return perform('');
  const result = await runOnce(a, perform);
  await s.audit?.record({
    requestId: String(result.receipt),
    action: 'assistant.' + action,
    result: result.state,
  });
  s.invalidateResourceCaches?.();
  publishFleetResourceCommit(stateRoot());
  if (s.configuration) publishFleetResourceCommit(s.configuration.path);
  return result;
}
export async function ownerTicket(s: WebServices, ticket: string, proof: string) {
  const claim = await redeem(ticket, proof);
  return executeOwner(s, claim);
}
