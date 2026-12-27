import type { PermissionRequestedPayload } from '../session/conversation-types.js';
import type { AskChoices, NativePermissionPolicy } from '../session/native-requests.js';
type Suggestion = NonNullable<AskChoices['suggestions']>[number];
/** Where Claude keeps a suggested change, from the entry's own destination (a session or run change is not saved). */
const CLAUDE_WHERE: Record<string, string> = {
  session: 'for this session',
  localSettings: 'in this project, just you',
  projectSettings: 'in this project, shared',
  userSettings: 'in all your projects',
  cliArg: 'for this run',
};
const CLAUDE_MODES: Record<string, string> = {
  default: 'default mode',
  acceptEdits: 'Accept edits',
  plan: 'Plan mode',
  dontAsk: "Don't ask",
  auto: 'Auto mode',
};
const first = (items: string[]) =>
  `${items[0]}${items.length > 1 ? ` +${items.length - 1} more` : ''}`;
/**
 * One choice per suggestion Claude sent with the request, labelled from the entry's own effect and destination (Claude's
 * button text, order and grouping are not exposed, so nothing claims to be Claude's own label): `name` the effect, `scope`
 * every item and where it applies.
 */
function suggestionOption(
  s: Suggestion,
  index: number,
): PermissionRequestedPayload['options'][number] {
  const where = CLAUDE_WHERE[s.destination] ?? s.destination,
    all = s.items.join(', ');
  const option = (name: string, scope: string) => ({
    optionId: `suggest_${index}`,
    kind: 'allow_always',
    name: name.slice(0, 200),
    scope: scope.slice(0, 300),
  });
  if (s.type === 'addRules')
    return option(
      `${s.destination === 'session' ? 'Allow for this session' : s.destination === 'cliArg' ? 'Allow for this run' : 'Always allow'} · ${first(s.items)}`,
      `${all} · ${where}`,
    );
  if (s.type === 'setMode')
    return option(`Allow and switch to ${CLAUDE_MODES[s.items[0]] ?? s.items[0]}`, where);
  if (s.type === 'addDirectories')
    return option(`Allow access to ${first(s.items)}`, `${all} · ${where}`);
  const what =
    s.change === 'removeDirectories'
      ? 'Remove folders'
      : `${s.change === 'removeRules' ? 'Remove' : 'Replace'} ${s.behavior} rules`;
  return option('Update permissions', `${what}: ${all} · ${where}`);
}
/**
 * The choices Claude's request offers the App: Allow once; each suggested change Claude sent (exactly that entry);
 * Deny, with an optional note where Claude takes one; Deny and stop (Claude's interrupt).
 */
export function claudeOptions(ask: AskChoices): PermissionRequestedPayload['options'] {
  return [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    ...(ask.suggestions ?? []).map(suggestionOption),
    {
      optionId: 'reject_once',
      name: 'Deny',
      kind: 'reject_once',
      ...(ask.feedback ? { input: true as const } : {}),
    },
    ...(ask.stop ? [{ optionId: 'reject_stop', name: 'Deny and stop', kind: 'reject_once' }] : []),
  ];
}
/** Where a chosen suggestion's destination file is, in the person's terms. */
const SAVED_FILE: Record<string, string> = {
  userSettings: 'your user settings',
  projectSettings: "this project's shared settings",
  localSettings: "this project's local settings",
};
/**
 * The settled card's words for an App-chosen suggestion, from the plugin's read of its destination file after the call
 * (never from the request having been sent).
 */
function savedReason(outcome: { saved?: string; where?: string }): string | undefined {
  const file = SAVED_FILE[outcome.where ?? ''];
  switch (outcome.saved) {
    case 'confirmed':
      return `saved in ${file}`;
    case 'unchanged':
      return `couldn't confirm the rule was saved (it isn't in ${file})`;
    case 'unconfirmed':
      return `couldn't confirm the rule was saved`;
    case 'session':
      return outcome.where === 'cliArg' ? 'for this run only' : 'for this session only';
    default:
      return undefined;
  }
}

export const claudePermissions: NativePermissionPolicy = {
  name: 'Claude',
  direct: true,
  reconnecting: 'reconnecting',
  ended:
    'the request ended in the Claude terminal without running (refused there, interrupted, or the session closed)',
  options: claudeOptions,
  savedReason,
  choice(optionId, kind, _ask, note) {
    const decision = kind.startsWith('allow') ? ('allow' as const) : ('deny' as const);
    const suggest = /^suggest_(\d+)$/.exec(optionId);
    if (suggest) return { decision, choice: { suggestion: Number(suggest[1]) } };
    if (optionId === 'reject_stop') return { decision, choice: { stop: true } };
    return { decision, choice: note ? { message: note } : {} };
  },
};
