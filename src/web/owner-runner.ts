import { resolveTaskRef } from '../rooms-tasks/task-state.js';
import { ownerFailure } from '../application/owner-operations.js';
import { chatConfig, chatEnabled } from '../assistant-chat/binding.js';
import { ownerHelp } from '../assistant-chat/owner-help.js';
import {
  type Admission,
  type Outcome,
  isWorkAction, isWorkspaceAction,
  canPerformWork, workRequest,
  isAgentPermission,
  reads,
  runOnce,
  lookupStoredOperation,
} from '../application/owner-operations.js';

import { stateRoot } from '../paths.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import type { WebServices } from './server.js';
import { privateAction } from './owner-private.js';
import { isPrivate } from '../application/owner-private.js';
import { management } from './owner-management.js';
import { beginSetup } from './owner-handoff.js';
import { ownerTelegram } from './owner-telegram.js';
import { browserAction } from './owner-browser.js';
import { contacts } from './owner-contacts.js';
import { accounts } from './owner-accounts.js';
import type { WebAuth } from './auth.js';
import {restartSummary} from '../application/lifecycle-summary.js';
import { agentAction, boundOwner } from './owner-agents.js';
import { memberStatus, missionAction } from './owner-missions.js';
import { creationReceipt } from './owner-creation-receipt.js';
import { redeem } from './owner-bridge.js';

// The generic journal is not proof of access to the member's original room.
// A revoked or replaced binding must not disclose its stored role or retry it.
// The member's own receipt, not the journal, says how far the request got.
async function memberOutcome(s: WebServices, a: Admission, result: Outcome): Promise<Outcome> {
  const unknown = { state: 'uncertain', code: 'unconfirmed' };
  if (!boundOwner(a)) return unknown;
  if (result.state === 'rejected' || result.requestId === undefined) return result;
  if (!s.taskRooms || typeof result.taskId !== 'string' || typeof result.requestId !== 'string'
      || result.requestId !== result.receipt) return unknown;
  try {
    const member = await s.taskRooms.memberRequest(result.taskId, result.requestId);
    if (!boundOwner(a) || !member || member.roleId !== result.roleId || member.taskId !== result.taskId ||
        member.requestId !== result.requestId) return unknown;
    const status = memberStatus(member);
    return status.state === 'uncertain' ? unknown : { receipt: result.receipt, ...status };
  } catch {
    return unknown;
  }
}

export async function executeOwner(s: WebServices, a: Admission, auth?: WebAuth): Promise<Outcome> {
  const { action, target } = a.input;
  if ((a.actor ? !canPerformWork(a.input, !!a.actor.workspaceOwner) : workRequest(a.input)) || !boundOwner(a))
    return { state: 'rejected', code: 'forbidden' };
  if (action === 'help') {
    const personal = a.actor?.workspaceOwner && chatEnabled() && chatConfig()?.cid === a.cid;
    const allowed = !a.actor || personal ? undefined : a.actor.workspaceOwner ? isWorkspaceAction : isWorkAction;
    return { state: 'succeeded', ...ownerHelp(target, allowed) };
  }
  if (action === 'receipt') {
    const stored = lookupStoredOperation(target, a);
    if (stored?.member) return memberOutcome(s, a, stored.result);
    const previous = stored?.result;
    if (!previous) return { state: 'unknown' };
    if (!previous.application && typeof previous.actionId === 'string') {
      const command=s.commands.get(previous.actionId);
      if(command)return {...previous,...restartSummary(previous.actionId,command)};
      const receipt = s.creation.get(previous.actionId);
      if (receipt) return creationReceipt(s, a, previous, receipt);
    }
    return previous;
  }
  if (/^(task\.(?!create$)|room\.|member\.|session\.(attach|detach)$)/.test(action)) {
    try {
      a = {
        ...a,
        canonicalTarget: resolveTaskRef(target, { allowDeleted: action === 'task.delete' }),
      };
    } catch {
      return { state: 'rejected', code: 'task_not_found' };
    }
  }
  const perform = async (key: string, markChanged = () => {}) => {
    if (action.startsWith('config.') || action.startsWith('topology.'))
      return management(s, a, markChanged);
    if(action.startsWith('login.')||action==='device.logout')return browserAction(s,a,auth,markChanged);
    if (action.startsWith('setup.') || ['bot.edit','contact.invite','contact.accept'].includes(action)) return beginSetup(s,a,auth,markChanged);
    if (/^(telegram|route|channel|bot)\./.test(action)) return ownerTelegram(s,a,auth,markChanged);
    if (action.startsWith('contact.')) return contacts(s, a, markChanged);
    if (isPrivate(action) || action === 'privacy.get') return privateAction(s, a, key, markChanged);
    if (
      action === 'profiles' ||
      action.startsWith('profile.') ||
      action === 'devices' ||
      action === 'device.revoke'
    )
      return accounts(s, a, auth);
    if (/^(agent|live\.|choices$|session\.(?!attach$|detach$|linkStatus$))/.test(action))
      return agentAction(s, a, key, markChanged);
    return missionAction(s, a, key, markChanged);
  };
  if ((reads as readonly string[]).includes(action)) {
    try {
      const response = await perform('');
      if (!a.actor && !boundOwner(a)) return {state:'rejected',code:'forbidden'};
      return response;
    } catch (error) {
      if (!a.actor && !boundOwner(a)) return {state:'rejected',code:'forbidden'};
      return ownerFailure(error, true);
    }
  }
  const result = await runOnce(a, perform);
  await s.audit?.record({
    requestId: String(result.receipt),
    ...(action === 'agent.create' || action === 'privacy.change' ? {
      actorRole: a.actor?.role,
      roleId: action === 'privacy.change' ? target : typeof result.roleId === 'string' ? result.roleId : undefined,
    } : {}),
    action: (a.actor ? 'agent.' : 'assistant.') + action,
    result: result.state,
  });
  s.invalidateResourceCaches?.();
  publishFleetResourceCommit(stateRoot());
  if (s.configuration) publishFleetResourceCommit(s.configuration.path);
  // The receipt outlives this chat binding. Expose no revision or receipt
  // to a revoked chat, and never turn a dispatched action into a refusal.
  if (action === 'member.add' || action === 'member.remove') return memberOutcome(s, a, result);
  if (result.activeDeviceIds && !boundOwner(a)) return {state:'rejected',code:'forbidden'};
  if ((!a.actor || isAgentPermission(a.input) || ['agent.create', 'live.change', 'session.command', 'session.native'].includes(action)) &&
      result.state !== 'rejected' && !boundOwner(a))
    return { state: 'uncertain', code: 'unconfirmed' };
  return result;
}
export async function ownerTicket(
  s: WebServices,
  ticket: string,
  proof: string,
  read = false,
  auth?: WebAuth,
) {
  const claim = await redeem(ticket, proof);
  if (read !== (reads as readonly string[]).includes(claim.input.action)) throw Error('forbidden');
  try {
    const work = () => executeOwner(s, claim, auth);
    return await (claim.runAsAgent ? claim.runAsAgent(work) : work());
  } catch (error) {
    return ownerFailure(error, (reads as readonly string[]).includes(claim.input.action));
  }
}
