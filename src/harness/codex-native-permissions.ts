import type { PermissionRequestedPayload } from '../session/conversation-types.js';
import type { AskChoices, NativePermissionPolicy } from '../session/native-requests.js';
/** Codex's offered decisions, in its order, each named for its own effect (a session approval is never "always"). */
export function codexOptions(ask: AskChoices): PermissionRequestedPayload['options'] {
  return (ask.choices ?? []).map((c, index) => {
    const id = `codex_${index}`;
    switch (c.kind) {
      case 'accept':
        return { optionId: id, kind: 'allow_once', name: 'Allow once' };
      case 'acceptForSession':
        return {
          optionId: id,
          kind: 'allow_always',
          name:
            ask.tool === 'Apply patch'
              ? 'Allow these files for this session'
              : 'Allow for this session',
        };
      case 'acceptWithExecpolicyAmendment':
        return {
          optionId: id,
          kind: 'allow_always',
          name: `Always allow · ${c.detail}`.slice(0, 200),
          scope: `Commands starting with ${c.detail} · saved in Codex rules`.slice(0, 300),
        };
      case 'applyNetworkPolicyAmendment':
        return c.allow === false
          ? {
              optionId: id,
              kind: 'reject_always',
              name: `Block network access · ${c.detail}`.slice(0, 200),
              scope: 'Saved in Codex network rules',
            }
          : {
              optionId: id,
              kind: 'allow_always',
              name: `Allow network access · ${c.detail}`.slice(0, 200),
              scope: 'Saved in Codex network rules',
            };
      case 'grantTurn':
        return { optionId: id, kind: 'allow_once', name: 'Allow for this turn' };
      case 'grantSession':
        return { optionId: id, kind: 'allow_always', name: 'Allow for this session' };
      // The native file menu's No stops the turn; what to do instead is the next normal message (the reply has none).
      case 'cancel':
        return ask.tool === 'Apply patch'
          ? {
              optionId: id,
              kind: 'reject_once',
              name: 'Stop and tell Codex instead',
              compose: 'Tell Codex what to do differently…',
            }
          : { optionId: id, kind: 'reject_once', name: 'Deny and stop' };
      default:
        return { optionId: id, kind: 'reject_once', name: 'Deny' };
    }
  });
}

export const codexPermissions: NativePermissionPolicy = {
  name: 'Codex',
  direct: false,
  reconnecting: 'unreachable',
  ended: 'the request was answered or ended in the Codex terminal (no verdict is claimed)',
  options: codexOptions,
  choice(optionId, kind, ask) {
    const decision = kind.startsWith('allow') ? ('allow' as const) : ('deny' as const);
    const index = Number(optionId.slice('codex_'.length)),
      c = ask?.choices?.[index];
    if (c?.kind === 'grantTurn') return { decision, choice: {} };
    if (c?.kind === 'grantSession') return { decision, choice: { scope: 'session' } };
    return { decision, choice: { offered: index } };
  },
};
