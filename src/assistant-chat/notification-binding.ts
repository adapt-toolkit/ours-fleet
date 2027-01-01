import { resolveAgentChat } from './agent-scope.js';
import { chatConfig, chatEnabled } from './binding.js';
import { listMemberKeys, memberKey, readMember } from '../supervisor/catalog.js';

// A published event survives a worker restart. It belongs to the identity and
// conversation that published it, never to a replacement with the same name.
export function notificationBinding(role: string, allowPaused = false) {
  try {
    if (role === 'Assistant') return allowPaused || chatEnabled() ? chatConfig() : undefined;
    const state = resolveAgentChat(role);
    if (state.mode === 'personal' || (allowPaused && state.mode === 'paused')) return state.binding;
  } catch {
    /* A broken profile must not prevent delivery for the other agents. */
  }
  return;
}

/** The name the agent with this unique ID has now; undefined once it is deleted. */
function agentName(id: string, published: string): string | undefined {
  const named = (key: string) => {
    try {
      const member = readMember(key);
      return member?.kind === 'permanent' && member.incarnation === id ? member.name : undefined;
    } catch { return undefined; /* A damaged record proves nothing about this card. */ }
  };
  let key = '';
  try { key = memberKey(published, 'permanent'); } catch { /* not a registered name */ }
  for (const candidate of [...(key ? [key] : []), ...listMemberKeys()]) {
    const name = named(candidate);
    if (name) return name;
  }
  return undefined;
}

/** The card's own agent and conversation, by their IDs, still have a chat that accepts it. */
export function matchesCard(
  status: { author: { role: string; identity_cid: string }; personal?: { scope: string; agent?: string } },
  allowPaused = false,
) {
  if (!status.personal) return false;
  const { agent } = status.personal, role = agent ? agentName(agent, status.author.role) : status.author.role;
  if (!role) return false;
  const binding = notificationBinding(role, allowPaused);
  return binding?.scope === status.personal.scope && binding.cid === status.author.identity_cid;
}
