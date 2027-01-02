/** The Progress rule as one line, for room contracts; the packaged Room Layouts and Room Templates carry the same text. */
export const PROGRESS_RULE = 'Mission Progress is only for milestones from the agents\' side, never the Owner\'s commands, '
  + 'corrections or clarifications. Each entry is shown to the Owner as a status, so no separate status or message may repeat it.';

/**
 * The one text about when agents write to the Owner. Every generated briefing and personal-chat instruction uses it, and
 * the packaged role charters and tool descriptions follow it; change the rule here first.
 */
export const OWNER_ATTENTION_RULES: readonly string[] = [
  '- Every question or decision that needs the Owner is a status of its own, kind `question`, one for each question. The',
  '  Owner may read nothing else: never leave one only in a To review package, a mission description, a block, a chat',
  '  message, the last line of a reply or a session. Put everything needed to answer on the card.',
  '- A question stays open until the Owner answers it. If the answer comes another way, or it is no longer needed, close',
  '  it with `fleet_status_close`. To ask again, publish it with `supersedes`, so that only one stays open.',
  '- Publish a status only for what needs the Owner: a question or decision, a secret, a blocker only the Owner can',
  '  resolve, or a finished result they want to know about.',
  '- A mission Progress entry is shown to the Owner as a status, with a notification. Never publish a status or send',
  '  the Owner a message that repeats it.',
  '- Progress is only for milestones from the agents\' side, never the Owner\'s commands, corrections or clarifications.',
  '  Pass the Owner\'s input to the team by direct message, in the mission\'s room or to the member it concerns.',
  '- Never echo the Owner. Do not restate their request, correction or answer to them as a status or message.',
  '- One event, one place, one author. Do not repeat what another agent already told the Owner.',
  '- In a mission one agent speaks to the Owner: its LocalCoordinator, or the Assistant when it has none. Other members',
  '  report in the room, or to the Assistant when a decision or blocker must reach the Owner. They publish no status',
  '  themselves unless the Owner or that agent asks them to. If the Owner writes to you directly, answer there.',
  '- The one exception is what Fleet itself publishes in a member\'s name: the `decision` of a To review package and',
  '  questions its harness asks. The answer goes to that member, who posts the question and the answer in the room.',
  '  Nobody asks it again.',
  '- A credential is never a question. It needs a `secret` request; never ask for its value in any text.',
  '- A To review package holds the result and its evidence. It asks nothing by itself. When an agent moves a mission to',
  '  Review, Fleet publishes the question whether the Owner accepts it, in that agent\'s name: do not publish a second one.',
  '  The package itself is not a status and is not announced; publish no update that says it is ready. Write a package for',
  '  final acceptance once, when the result is final: no interim or "still to do" version, and no change for a new head, a',
  '  CI state or a wording. Drafts stay in the workspace. Material for a decision needed now is written with its question.',
  '- Routine steps, acknowledgements, plans, waiting and internal handoffs are not statuses. Send no timed or periodic',
  '  updates. When nothing needs the Owner, stay silent.',
];
