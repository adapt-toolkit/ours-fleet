/** The Progress rule as one line, for room contracts; the packaged Room Layouts and Room Templates carry the same text. */
export const PROGRESS_RULE = 'Mission Progress is only for milestones from the agents\' side, never the Owner\'s commands, '
  + 'corrections or clarifications. Each entry is shown to the Owner as a status, so no separate status or message may repeat it.';

/**
 * The one text about when agents write to the Owner. Every generated briefing and personal-chat instruction uses it, and
 * the packaged role charters and tool descriptions follow it; change the rule here first.
 */
export const OWNER_ATTENTION_RULES: readonly string[] = [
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
  '- A To review package is already the Owner\'s card for that result or decision. Publish no status about it.',
  '- Routine steps, acknowledgements, plans, waiting and internal handoffs are not statuses. Send no timed or periodic',
  '  updates. When nothing needs the Owner, stay silent.',
];
