import { agentChatSettings, changeChatSettings, profileContext, resolveAgentChat } from '../assistant-chat/agent-scope.js';
import { startsNewConversation } from '../harness/registry.js';
import { publishStatus } from '../statuses/status-store.js';
import { memberKey, readMember } from '../supervisor/catalog.js';
import type { RoleCommandService } from './role-command-service.js';
import { conversationOutcome } from './lifecycle-summary.js';
import { FleetError } from './errors.js';

type Caller = { guard: () => void; role?: string; cid?: string };

// A mode change owns just its own continuation. Never issue a fresh start,
// revive a stopped member, or report application from a saved policy alone.
export async function applyChatMode(commands: RoleCommandService, target: string, input: unknown,
  actionId: string, caller: Caller, changed: () => void) {
  caller.guard();
  const saved = changeChatSettings(target, input);
  changed();
  const settings = { code: saved.selected, revision: saved.revision, roleId: target };
  const recover = (reason: string) => ({
    ...settings, state: 'uncertain', application: 'needs_recovery', reason,
  });
  const member = readMember(memberKey(target, 'permanent'));
  if (!member) return recover('member_unavailable');
  if (!member.generation || member.desired !== 'running')
    return { ...settings, state: 'succeeded', application: 'saved' };
  try {
    const current = profileContext(target);
    if (!current.online) return recover('session_unavailable');
    const active = () => resolveAgentChat(target, true).mode === saved.selected;
    if (!saved.restartRequired)
      return active() ? { ...settings, state: 'succeeded', application: 'applied' } : recover('mode_unconfirmed');
    if (startsNewConversation(current.role.harness)) return recover('resume_unavailable');
    const guard = () => {
      caller.guard();
      const next = agentChatSettings(target);
      if (next.revision !== saved.revision || next.instance !== saved.instance ||
          profileContext(target).revision !== current.revision)
        throw new FleetError('stale_state', 'Chat mode or target changed before restart.');
    };
    guard();
    if (caller.role === target && caller.cid) {
      publishStatus({ role: target, identityCid: caller.cid }, {
        kind: 'update', request_key: 'chat-mode-' + actionId,
        title: 'Resuming my session to apply the chat setting',
        body: 'The setting is saved. I will check the running session after restart.',
      });
    }
    const [receipt] = await commands.executeBatch({
      roleIds: [target], action: 'restart_resume', actionId, guard,
    });
    if (!receipt || receipt.actionId !== actionId || receipt.roleId !== target ||
        conversationOutcome(receipt) !== 'resumed') return recover('resume_unconfirmed');
    const next = profileContext(target);
    const actual = agentChatSettings(target);
    if (!next.online || next.member.incarnation !== current.member.incarnation ||
        next.member.generation === member.generation || next.owner.cid !== current.owner.cid ||
        actual.revision !== saved.revision || actual.restartRequired || !active())
      return recover('mode_unconfirmed');
    return { ...settings, state: 'succeeded', application: 'applied', conversation: 'resumed' };
  } catch {
    return recover('resume_unconfirmed');
  }
}
