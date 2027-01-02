import { createHash } from 'node:crypto';
import { getTask, reviewRevision } from '../rooms-tasks/task-state.js';
import { canonicalJson } from '../canonical-json.js';
import type { HarnessInputRequest } from '../session/types.js';
import {
  listAllStatuses, openMissionQuestions, publishStatus, statusAwaitsOwner, StatusError, STATUS_OPTIONS_MAX, STATUS_OPTIONS_MIN, STATUS_TITLE_MAX, validatePublish,
  type QuestionAbout, type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

/**
 * Where an agent's step leaves the Owner with something to decide, Fleet publishes the question itself, in that agent's
 * name: the Owner answers on the card and the answer goes to the agent. So a decision is never only in a To review
 * package or in the reason of a block.
 */

/** `asked`: published now. `open`: it still waits. `answered`: the Owner already answered it and nothing changed since. */
export interface Asked { status: StatusRecord; outcome: 'asked' | 'open' | 'answered' }

const clip = (text: string, max: number) => { const points = [...text]; return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`; };
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
const PACKAGE_MAX = 6_000;

/** An agent without a verified identity cannot ask, and must not get past this as if it were the Owner. */
export function askingAgent(author: { role: string; identity_cid?: string | undefined }, taskId: string): StatusAuthorBinding {
  if (!author.identity_cid) throw new StatusError('forbidden', `agent ${author.role} has no verified identity yet, so the Owner cannot be asked in its name. Nothing was changed; try again once it is connected.`);
  const member = getTask(taskId).member_roles.some(item => item.name === author.role && item.identity_cid === author.identity_cid);
  return { role: author.role, identityCid: author.identity_cid, ...(member ? { taskId } : {}) };
}

const latest = (about: QuestionAbout) => listAllStatuses().filter(status => status.kind === 'question' && status.about?.task_id === about.task_id
  && status.about.what === about.what && status.about.reason === about.reason).at(-1);

const label = (task: { key?: string; title: string }) => `${task.key ? `${task.key} ` : ''}"${oneLine(task.title)}"`;

/** For a mission in Review: does the Owner accept the result? `question` replaces the standard title. */
export function askReview(agent: StatusAuthorBinding, taskId: string, question?: string): Asked {
  const task = getTask(taskId), about: QuestionAbout = { task_id: taskId, what: 'review' };
  const earlier = latest(about), changed = task.review?.updated_at;
  if (earlier && statusAwaitsOwner(earlier)) return { status: earlier, outcome: 'open' };
  // Answered, and the package is still the one the Owner answered about: asking again would only repeat it.
  if (earlier?.answer && !(changed && changed > earlier.answer.answered_at)) return { status: earlier, outcome: 'answered' };
  const markdown = task.review?.markdown.trim() ?? '', files = task.review?.artifacts.length ?? 0;
  const rest = [[...markdown].length > PACKAGE_MAX ? 'The text above is shortened.' : '', files ? `${files} file${files === 1 ? '' : 's'} attached there.` : ''].filter(Boolean).join(' ');
  const { status } = publishStatus({ ...agent, about }, {
    kind: 'question', title: clip(oneLine(question ?? '') || `Accept the result of ${label(task)}?`, STATUS_TITLE_MAX),
    body: [`Mission ${label(task)} is finished and waits for your decision.`, markdown ? clip(markdown, PACKAGE_MAX) : 'The team left no written summary.',
      ...(markdown || files ? [`Full package: open the mission, then **To review**.${rest ? ` ${rest}` : ''}`] : [])].join('\n\n'),
    interaction: { mode: 'single', allowOther: true, placeholder: 'What should change?', options: [
      { id: 'accept', label: 'Accept', description: 'The mission can be completed.' },
      { id: 'changes', label: 'Needs changes', description: 'It stays open. Use the text field instead to say what is missing.' },
    ] },
  });
  return { status, outcome: 'asked' };
}

/**
 * For a mission that is blocked until the Owner says something: the reason is the question. `repeated`: it was blocked
 * for this reason before, so an answer already given still counts.
 */
export function askBlock(agent: StatusAuthorBinding, taskId: string, reason: string, repeated = false): Asked {
  const task = getTask(taskId), about: QuestionAbout = { task_id: taskId, what: 'block', reason };
  const earlier = latest(about);
  if (earlier && statusAwaitsOwner(earlier)) return { status: earlier, outcome: 'open' };
  if (repeated && earlier?.answer) return { status: earlier, outcome: 'answered' };
  return { outcome: 'asked', status: publishStatus({ ...agent, about }, {
    kind: 'question', title: clip(`${label(task)} is blocked: ${oneLine(reason)}`, STATUS_TITLE_MAX),
    body: `Mission ${label(task)} cannot go on without you:\n\n${clip(reason, 20_000)}`,
    interaction: { mode: 'text', placeholder: 'Your answer' },
  }).status };
}

export interface DecisionQuestion { title: string; body: string; interaction: unknown; supersedes?: string | undefined }
/** Refuses an unusable question before the package is written. */
export const checkDecision = (question: DecisionQuestion): void => { validatePublish({ kind: 'question', ...question }); };
/** A decision whose long material is in the To review package. Repeating the call for the same package asks once. */
export function askDecision(agent: StatusAuthorBinding, taskId: string, question: DecisionQuestion): StatusRecord {
  const key = createHash('sha256').update(canonicalJson([question.title, question.body, question.interaction, question.supersedes ?? null])).digest('hex').slice(0, 32);
  return publishStatus({ ...agent, about: { task_id: taskId, what: 'decision' } },
    { kind: 'question', ...question, request_key: `decision:${taskId}:${reviewRevision(getTask(taskId).review)}:${key}` }).status;
}

/** Questions a harness asked its user inside a session, one status each. A secret is never asked for as text. */
export function publishInputRequest(agent: StatusAuthorBinding, request: HarnessInputRequest): StatusRecord[] {
  return request.questions.map((item, index) => {
    const key = `input:${createHash('sha256').update(`${request.key}\0${index}\0${item.id}`).digest('hex').slice(0, 40)}`;
    const title = clip(oneLine(item.question) || oneLine(item.header ?? '') || 'Question', STATUS_TITLE_MAX);
    if (item.secret) return publishStatus(agent, { kind: 'alert', request_key: key, title: clip(`A secret is needed: ${title}`, STATUS_TITLE_MAX),
      body: `${item.question}\n\nThe agent asked for this inside its session, where it cannot be answered. Do not write the secret in a message. Tell the agent to send a secret request.` }).status;
    const options = item.options.slice(0, STATUS_OPTIONS_MAX).filter(option => oneLine(option.label))
      .map((option, at) => ({ id: `o${at + 1}`, label: clip(oneLine(option.label), 200), ...(oneLine(option.description ?? '') ? { description: clip(oneLine(option.description!), 500) } : {}) }));
    return publishStatus(agent, { kind: 'question', request_key: key, title, body: item.question,
      interaction: options.length >= STATUS_OPTIONS_MIN ? { mode: 'single', options, allowOther: true } : { mode: 'text' } }).status;
  });
}

/** Whether a block waits for the Owner. An agent has to say it: a block alone asks nobody. */
export function blockAsksOwner(waitsFor: string | undefined, agent: boolean): boolean {
  if (waitsFor === undefined && !agent) return false;
  if (waitsFor !== 'owner' && waitsFor !== 'other')
    throw new StatusError('invalid_request', 'say who the block waits for. owner: Fleet publishes the reason as a question status, so write it as the question the Owner has to answer. other: nobody is asked. Nothing was changed.');
  return waitsFor === 'owner';
}

export const askedSummary = ({ status, outcome }: Asked) => ({ status_id: status.status_id, outcome, title: status.title });
export const askedText = ({ status, outcome }: Asked): string => outcome === 'asked' ? `published as ${status.status_id}; the answer arrives in your session`
  : outcome === 'open' ? `${status.status_id} is already open; nothing was published again` : `already answered (${status.status_id}); nothing was published again`;

/** What a writer of a To review package is told: the package itself asks nobody. */
export function openQuestionNote(taskId: string): string {
  const open = openMissionQuestions(taskId);
  return open.length ? `Open question${open.length === 1 ? '' : 's'} to the Owner about this mission: ${open.map(status => `${status.status_id} "${status.title}"`).join('; ')}.`
    : 'This package asks the Owner nothing: no question about this mission is open. If it contains a decision, write it with fleet_task_review_set and decision. Accepting the result is asked when the mission moves to Review.';
}
