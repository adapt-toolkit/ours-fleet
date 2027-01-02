import { createHash } from 'node:crypto';
import { getTask, updateTaskContribution } from '../rooms-tasks/task-state.js';
import { TASK_TERMINAL_STATES, type TaskRecord } from '../rooms-tasks/types.js';
import type { HarnessInputRequest } from '../session/types.js';
import {
  listAllStatuses, publishStatus, requestedStatus, statusAwaitsOwner, StatusError, STATUS_OPTIONS_MAX, STATUS_OPTIONS_MIN,
  STATUS_TITLE_MAX, type QuestionAbout, type StatusAuthorBinding, type StatusRecord,
} from './status-store.js';

/**
 * Where an agent's step leaves the Owner with something to decide, Fleet publishes the question itself, in that agent's
 * name: the Owner answers on the card and the answer goes to the agent. So a decision is never only in the
 * reason of a block.
 */

/** `asked`: published now. `open`: it still waits. `answered`: the Owner already answered exactly this. `closed`: it was closed without an answer. */
export interface Asked { status: StatusRecord; outcome: 'asked' | 'open' | 'answered' | 'closed' }

const clip = (text: string, max: number) => { const points = [...text]; return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`; };
/** A status body is limited in bytes, and one character can take four of them. */
const BODY_TEXT_MAX = 12_000;
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();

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

/** An ended mission has closed its questions, and a new one would wait for nothing. */
const ended = (task: TaskRecord) => TASK_TERMINAL_STATES.includes(task.state);

const label = (task: { key?: string; title: string }) => `${task.key ? `${task.key} ` : ''}"${oneLine(task.title)}"`;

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

/**
 * One question to the Owner about a mission, asked by an agent that may act on it without being its member (the
 * Assistant). Fleet sets the mission after checking that access; a publish request can never name one. The answer goes
 * to the agent that asked. Repeating `requestKey` with the same question returns the first one, also after the mission
 * ended; a new question about an ended mission is refused.
 */
export function askAboutMission(agent: StatusAuthorBinding, taskId: string, question: { title: string; body: string; interaction: unknown }, requestKey: string): Asked {
  return locked(taskId, task => {
    const key = `ask:${createHash('sha256').update(`${taskId}\0${requestKey}`).digest('hex').slice(0, 40)}`;
    if (ended(task) && !requestedStatus(agent.identityCid, key))
      throw new StatusError('conflict', `mission ${label(task)} has ended (${task.state}), so a question about it would wait for nothing; the Owner was not asked. Ask it as a question status of your own if it still matters.`);
    const { status, replayed } = publishStatus({ ...agent, about: { task_id: taskId, what: 'question', of: '' } },
      { kind: 'question', title: question.title, body: question.body, interaction: question.interaction, request_key: key });
    return { status, outcome: !replayed ? 'asked' : status.answer ? 'answered' : statusAwaitsOwner(status) ? 'open' : 'closed' };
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
  : outcome === 'closed' ? `${status.status_id} was closed without an answer; nothing was published again`
  : outcome === 'open' ? `${status.status_id} is already open; nothing was published again` : `already answered (${status.status_id}); nothing was published again`;
