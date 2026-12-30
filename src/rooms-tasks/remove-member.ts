import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically } from '../atomic-file.js';
import { canonicalJson } from '../canonical-json.js';
import { stateRoot } from '../paths.js';
import { memberProblem, MemberRequestRejected } from '../application/member-choice.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import type { TaskLayouts } from '../application/task-layouts.js';
import { readAssociation } from '../application/session-missions.js';
import { memberReceiptPath, reserveMemberRequest } from './member-requests.js';
import { getTask, TaskStateError } from './task-state.js';
import { supportsMissionAdditions } from './template-layout.js';

export interface RemoveMemberRequest { requestId: string; member: string }
/** `retired`: the mission's own agent was stopped. `detached`: it left the mission and keeps running. */
export interface MemberRemovalView {
  operation: 'remove'; requestId: string; taskId: string; roleId: string;
  /** Present only once it is true. */
  outcome?: 'retired' | 'detached';
  state: 'running' | 'succeeded' | 'attention' | 'failed';
  reason?: keyof typeof removalProblems;
  error?: string;
}
/** `diagnostic` stays in this private file. Callers get only the static explanation. */
interface Receipt extends MemberRemovalView { owned: boolean; key: string; hash: string; diagnostic?: string }

/** Static explanations, safe for every caller. */
export const removalProblems = {
  interrupted: 'The server stopped observing this removal. Check the participants, then remove the agent again if it is still listed.',
  unfinished: 'The agent is off the mission, but its room seat or process could not be cleaned up yet. Remove it again to finish.',
  unchanged: 'The agent was not removed and is still a participant. Check the mission room, then try again.',
  not_detached: 'The room did not confirm that this session left. Check the attached sessions, then try again.',
} as const;
const running = new Map<string, Promise<void>>();

function pathFor(taskId: string, requestId: string) {
  if (!/^[a-z0-9]{10,40}$/.test(taskId) || typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId))
    throw new MemberRequestRejected('requestId must be 8-80 letters, digits, - or _.', 'invalid_request', undefined, 'requestId');
  return memberReceiptPath('removal', taskId, requestId);
}

/** The current participant named by its key or its agent, or an exact reason there is none. */
export function removableMember(taskId: string, member: string, layouts: TaskLayouts) {
  const task = getTask(taskId);
  if (!task.layout) throw memberProblem('legacy_mission');
  if (!supportsMissionAdditions(task)) throw memberProblem('fixed_membership');
  if (!['active', 'review'].includes(task.state) || task.terminal_intent || task.deletion)
    throw memberProblem('mission_inactive');
  const view = layouts.view(task);
  if (view?.uncertain) throw memberProblem('mission_unsettled');
  if (!view?.created || view.closed || view.closing) throw memberProblem('mission_inactive');
  // A key can look like another participant's agent or an attached session. Never guess, even when one is already removed.
  const [found, ...others] = view.participants.filter(p => p.key === member || p.agent === member);
  const attached = readAssociation(member)?.taskId === taskId;
  if (found && (others.length || attached)) throw memberProblem('member_ambiguous');
  if (attached) throw memberProblem('member_attached');
  if (!found) throw memberProblem('member_not_found');
  if (found.removed && !found.removing) throw memberProblem('member_already_removed');
  if (!found.agent) throw memberProblem('member_not_started');
  return { task, key: found.key, roleId: found.agent, owned: found.owned };
}

export function memberRemoval(taskId: string, requestId: string): MemberRemovalView | undefined {
  const path = pathFor(taskId, requestId);
  if (!existsSync(path)) return;
  const { hash: _hash, key: _key, owned: _owned, diagnostic: _diagnostic, ...view } = JSON.parse(readFileSync(path, 'utf8')) as Receipt;
  if (view.taskId !== taskId || view.requestId !== requestId) throw new TaskStateError('Member request target changed');
  return view.state === 'running' && !running.has(path) ? { ...view, state: 'attention', reason: 'interrupted', error: removalProblems.interrupted } : view;
}

/**
 * Accept one removal and wait briefly for it, so a normal removal answers with its final
 * state. A slower one keeps going and is read by its request ID.
 */
export async function requestMemberRemoval(input: {
  taskId: string; request: RemoveMemberRequest; layouts: TaskLayouts; guard?: () => void; waitMs?: number;
}): Promise<MemberRemovalView> {
  const { taskId, layouts, request: r } = input;
  const path = pathFor(taskId, r?.requestId);
  const hash = createHash('sha256').update(canonicalJson(r)).digest('hex');
  mkdirSync(join(stateRoot(), 'member-removals', taskId), { recursive: true, mode: 0o700 });
  await reserveMemberRequest('removal', taskId, r.requestId, () => {
    input.guard?.();
    if (existsSync(path)) {
      if ((JSON.parse(readFileSync(path, 'utf8')) as Receipt).hash !== hash)
        throw new TaskStateError('Request ID was already used with different settings');
      return;
    }
    if (typeof r.member !== 'string' || !r.member.trim())
      throw new MemberRequestRejected('member is required. Use a key or agent listed by task.rooms.', 'invalid_request', undefined, 'member');
    const { task, key, roleId, owned } = removableMember(taskId, r.member, layouts);
    const receipt: Receipt = { operation: 'remove', requestId: r.requestId, taskId, roleId, key, hash, owned, state: 'running' };
    const write = () => {
      replaceFileAtomically(path, JSON.stringify(receipt) + '\n', 0o600);
      publishFleetResourceCommit(path);
    };
    write();
    running.set(path, layouts.removeMember(task, key)
      .then(() => { receipt.state = 'succeeded'; receipt.outcome = owned ? 'retired' : 'detached'; })
      .catch(error => {
        // The saved run, not the error, says whether the removal had begun.
        const begun = layouts.view(task)?.participants.find(p => p.key === key)?.removed;
        receipt.state = begun ? 'attention' : 'failed';
        receipt.reason = begun ? 'unfinished' : 'unchanged';
        receipt.error = removalProblems[receipt.reason];
        receipt.diagnostic = String((error as Error)?.message ?? error).slice(0, 2000);
      })
      .then(write)
      .catch(() => {}) // an unwritten result is reported as interrupted
      .finally(() => running.delete(path)));
  });
  const work = running.get(path);
  if (work) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, input.waitMs ?? 20_000); })]);
    clearTimeout(timer);
  }
  return memberRemoval(taskId, r.requestId)!;
}
