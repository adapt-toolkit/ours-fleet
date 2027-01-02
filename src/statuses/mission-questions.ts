import { createHash } from 'node:crypto';
import { getTask, reviewEmpty, reviewRequest, reviewRevision, updateTaskContribution } from '../rooms-tasks/task-state.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import { canonicalJson } from '../canonical-json.js';
import type { HarnessInputRequest } from '../session/types.js';
import {
  closeMissionQuestions, listAllStatuses, openMissionQuestions, publishStatus, statusAwaitsOwner, StatusError, STATUS_OPTIONS_MAX, STATUS_OPTIONS_MIN,
  STATUS_TITLE_MAX, validatePublish, type QuestionAbout, type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

/**
 * Where an agent's step leaves the Owner with something to decide, Fleet publishes the question itself, in that agent's
 * name: the Owner answers on the card and the answer goes to the agent. So a decision is never only in a To review
 * package or in the reason of a block.
 */

/** `asked`: published now. `open`: it still waits. `answered`: the Owner already answered exactly this. */
export interface Asked { status: StatusRecord; outcome: 'asked' | 'open' | 'answered' }

const clip = (text: string, max: number) => { const points = [...text]; return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`; };
/** A status body is limited in bytes, and one character can take four of them. */
const BODY_TEXT_MAX = 12_000;
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
const PACKAGE_MAX = 6_000;

/** An agent without a verified identity cannot ask, and must not get past this as if it were the Owner. */
export function askingAgent(author: { role: string; identity_cid?: string | undefined }, taskId: string): StatusAuthorBinding {
  if (!author.identity_cid) throw new StatusError('forbidden', `agent ${author.role} has no verified identity yet, so the Owner cannot be asked in its name. Nothing was changed; try again once it is connected.`);
  const member = getTask(taskId).member_roles.some(item => item.name === author.role && item.identity_cid === author.identity_cid);
  return { role: author.role, identityCid: author.identity_cid, ...(member ? { taskId } : {}) };
}

/** Looks and publishes under the task lock: two calls at once ask once, and the mission cannot change in between. */
const locked = <T>(taskId: string, ask: (task: TaskRecord) => T): T => updateTaskContribution(taskId, task => ({ value: ask(task), changed: false }));
const latest = (about: QuestionAbout) => listAllStatuses().filter(status => status.kind === 'question' && status.about?.task_id === about.task_id
  && status.about.what === about.what && status.about.of === about.of).at(-1);

const label = (task: { key?: string; title: string }) => `${task.key ? `${task.key} ` : ''}"${oneLine(task.title)}"`;
const reviewAbout = (taskId: string, revision: number): QuestionAbout => ({ task_id: taskId, what: 'review', of: String(revision) });

/** Whether the Owner was asked to accept exactly this revision of the package and the question is not lost. */
export const reviewAsked = (taskId: string, revision: number): boolean => {
  const asked = latest(reviewAbout(taskId, revision));
  return !!asked && (statusAwaitsOwner(asked) || !!asked.answer);
};

/** For a mission in Review: does the Owner accept this package? `question` replaces the standard title. */
export function askReview(agent: StatusAuthorBinding, taskId: string, question?: string): Asked {
  return locked(taskId, task => {
    if (task.state !== 'review') throw new StatusError('conflict', `the mission is ${task.state}, not in Review; the Owner was not asked`);
    const about = reviewAbout(taskId, reviewRevision(task.review)), earlier = latest(about);
    if (earlier && statusAwaitsOwner(earlier)) return { status: earlier, outcome: 'open' };
    if (earlier?.answer) return { status: earlier, outcome: 'answered' };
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
  });
}

/**
 * For a mission that is blocked until the Owner says something: the reason is the question. `repeated`: it was blocked
 * for this reason before, so an answer already given still counts.
 */
export function askBlock(agent: StatusAuthorBinding, taskId: string, reason: string, repeated = false): Asked {
  return locked(taskId, task => {
    if (task.blocked?.reason !== reason) throw new StatusError('conflict', 'the mission is no longer blocked for this reason; the Owner was not asked');
    const about: QuestionAbout = { task_id: taskId, what: 'block', of: reason }, earlier = latest(about);
    if (earlier && statusAwaitsOwner(earlier)) return { status: earlier, outcome: 'open' };
    if (repeated && earlier?.answer) return { status: earlier, outcome: 'answered' };
    return { outcome: 'asked', status: publishStatus({ ...agent, about }, {
      kind: 'question', title: clip(`${label(task)} is blocked: ${oneLine(reason)}`, STATUS_TITLE_MAX),
      body: `Mission ${label(task)} cannot go on without you:\n\n${clip(reason, BODY_TEXT_MAX)}`,
      interaction: { mode: 'text', placeholder: 'Your answer' },
    }).status };
  });
}

export const NO_MATERIAL = 'a decision needs the material it is about in the package. Without any it is an ordinary question: pass it to the agent that speaks to the Owner, or publish it with fleet_status_publish if that is you. Nothing was asked';
export interface DecisionQuestion { title: string; body: string; interaction: unknown }
const asPublished = (question: DecisionQuestion) => { const { title, body, interaction } = validatePublish({ kind: 'question', ...question }); return canonicalJson([title, body, interaction]); };
/** Refuses an unusable question before the package is written. */
export const checkDecision = (question: DecisionQuestion): void => { asPublished(question); };
/**
 * The one decision of the current To review package. The same question about the same request is asked once; another
 * question replaces the open one. `request` is the one its writer wrote: if somebody replaced it meanwhile, asking now
 * would put the question to the wrong material, so it is refused.
 */
export function askDecision(agent: StatusAuthorBinding, taskId: string, question: DecisionQuestion, request: number): Asked {
  const content = asPublished(question);
  return locked(taskId, task => {
    if (reviewRequest(task.review) !== request) throw new StatusError('conflict', 'the package was changed elsewhere before the question was published. Read it again and write it with the decision');
    if (reviewEmpty(task.review)) throw new StatusError('invalid_request', NO_MATERIAL);
    const about: QuestionAbout = { task_id: taskId, what: 'decision', of: String(request) };
    const same = listAllStatuses().filter(status => status.about?.task_id === taskId && status.about.what === 'decision' && status.about.of === about.of
      && canonicalJson([status.title, status.body, status.interaction]) === content).at(-1);
    if (same && statusAwaitsOwner(same)) return { status: same, outcome: 'open' };
    if (same?.answer) return { status: same, outcome: 'answered' };
    const { status } = publishStatus({ ...agent, about }, { kind: 'question', ...question });
    closeMissionQuestions(taskId, item => item.about?.what === 'decision' && item.status_id !== status.status_id, `replaced by ${status.status_id}`);
    return { status, outcome: 'asked' };
  });
}

/**
 * Questions a harness asked its user inside a session, one status each. A secret is never asked for as text. One that
 * cannot be published is reported and does not hold back the others.
 */
export function publishInputRequest(agent: StatusAuthorBinding, request: HarnessInputRequest, failed: (error: unknown) => void = () => {}): StatusRecord[] {
  return request.questions.flatMap((item, index) => {
    const key = `input:${createHash('sha256').update(`${request.key}\0${index}\0${item.id}`).digest('hex').slice(0, 40)}`;
    try {
      const title = clip(oneLine(item.question) || oneLine(item.header ?? '') || 'Question', STATUS_TITLE_MAX), text = clip(item.question, BODY_TEXT_MAX);
      if (item.secret) return [publishStatus(agent, { kind: 'alert', request_key: key, title: clip(`A secret is needed: ${title}`, STATUS_TITLE_MAX),
        body: `${text}\n\nThe agent asked for this inside its session, where it cannot be answered. Do not write the secret in a message. Tell the agent to send a secret request.` }).status];
      const options = item.options.slice(0, STATUS_OPTIONS_MAX).filter(option => oneLine(option.label))
        .map((option, at) => ({ id: `o${at + 1}`, label: clip(oneLine(option.label), 200), ...(oneLine(option.description ?? '') ? { description: clip(oneLine(option.description!), 500) } : {}) }));
      return [publishStatus(agent, { kind: 'question', request_key: key, title, body: text,
        interaction: options.length >= STATUS_OPTIONS_MIN ? { mode: 'single', options, allowOther: true } : { mode: 'text' } }).status];
    } catch (error) { failed(error); return []; }
  });
}

/** Whether a block waits for the Owner. An agent has to say it: a block alone asks nobody. `flag`: how the caller spells it. */
export function blockAsksOwner(waitsFor: string | undefined, agent: boolean, flag = '--waits-for owner|other'): boolean {
  if (waitsFor === undefined && !agent) return false;
  if (waitsFor !== 'owner' && waitsFor !== 'other')
    throw new StatusError('invalid_request', `say who the block waits for with ${flag}. owner: Fleet publishes the reason as a question status, so write it as the question the Owner has to answer. other: nobody is asked. Nothing was changed.`);
  return waitsFor === 'owner';
}

export const askedSummary = ({ status, outcome }: Asked) => ({ status_id: status.status_id, outcome, title: status.title });
export const askedText = ({ status, outcome }: Asked): string => outcome === 'asked' ? `published as ${status.status_id}; the answer arrives in your session`
  : outcome === 'open' ? `${status.status_id} is already open; nothing was published again` : `already answered (${status.status_id}); nothing was published again`;

/** What a writer of a To review package is told: the package itself asks nobody. */
export function openQuestionNote(taskId: string): string {
  const open = openMissionQuestions(taskId), task = getTask(taskId);
  if (task.state === 'review' && !reviewAsked(taskId, reviewRevision(task.review)))
    return 'The Owner is not asked to accept this version of the package; a question about an earlier one was closed. When it is complete, the agent that moves the mission runs task review again, and Fleet asks.';
  return open.length ? `Open question${open.length === 1 ? '' : 's'} to the Owner about this mission: ${open.map(status => `${status.status_id} "${status.title}"`).join('; ')}.`
    : 'This package asks the Owner nothing: no question about this mission is open. If it contains a decision, write it with fleet_task_review_set and decision. Accepting the result is asked when the mission moves to Review.';
}
