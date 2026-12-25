import { resolveAgentChat } from './agent-scope.js';
import { chatConfig, chatEnabled } from './binding.js';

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

export function matchesCard(
  status: { author: { role: string; identity_cid: string }; personal?: { scope: string } },
  allowPaused = false,
) {
  if (!status.personal) return false;
  const binding = notificationBinding(status.author.role, allowPaused);
  return binding?.scope === status.personal.scope && binding.cid === status.author.identity_cid;
}
