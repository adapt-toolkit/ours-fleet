/**
 * The one text about when agents write to the Owner. Every generated briefing and personal-chat instruction uses it, and
 * the packaged role charters and tool descriptions follow it; change the rule here first.
 */
export const OWNER_ATTENTION_RULES: readonly string[] = [
  '- Publish a status only for what needs the Owner: a question or decision, a secret, a blocker only the Owner can',
  '  resolve, or a finished result they want to know about.',
  '- Never echo the Owner. Do not restate their request, correction or answer as a status, Progress entry or message.',
  '- One event, one place, one author. Never post the same news as Progress, a status and a chat message, and do not',
  '  repeat what another agent already told the Owner.',
  '- In a mission one agent speaks to the Owner: its LocalCoordinator, or the Assistant when it has none. Other members',
  '  report in the room, or to the Assistant when a decision or blocker must reach the Owner. They publish no status',
  '  themselves unless the Owner or that agent asks them to. If the Owner writes to you directly, answer there.',
  '- A To review package is already the Owner\'s card for that result or decision. Publish no status about it.',
  '- Routine steps, acknowledgements, plans, waiting and internal handoffs are not statuses. Send no timed or periodic',
  '  updates. When nothing needs the Owner, stay silent.',
];
