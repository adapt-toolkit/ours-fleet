import { appendTaskProgress, setTaskReviewMarkdown } from '../rooms-tasks/task-review.js';
import { z } from 'zod';
import { FleetError } from '../application/errors.js';
import { SessionManagement } from '../application/session-management.js';
import { resolveTaskRef } from '../rooms-tasks/task-state.js';
import type { TaskRecord } from '../rooms-tasks/types.js';
import {
  MemberAdditionRejected,
  type AddMemberRequest,
  type MemberPreview,
} from '../rooms-tasks/add-member.js';
import type { Admission, Outcome } from '../application/owner-operations.js';
import type { WebServices } from './server.js';
import { SessionCatalog } from '../application/session-catalog.js';
import { createMission, transitionTask } from './owner-shared.js';
import { requireBoundOwner } from './owner-agents.js';
import { mentions } from '../application/owner-source.js';
import { memberSettingsMatch, sameMemberChoice } from '../application/owner-member-choice.js';
import { ConsentMissing, requireChoice, requireTarget } from './owner-consent.js';

const actor = { kind: 'local_control', surface: 'web' } as const;
const str = z.string().trim().min(1).max(256);
// For display only. Approval never depends on reproducing this sentence.
function brainSummary(choice: MemberPreview) {
  const models = [choice.model ?? 'default model', ...choice.fallbacks].join(' → ');
  return [choice.harness, choice.session, models, choice.effort ?? 'default effort'].join(' · ');
}

const done = { state: 'succeeded' };
const summary = ({
  task_id: taskId,
  key,
  title,
  state,
  list_name: list,
  member_roles,
}: TaskRecord) => ({ taskId, key, title, state, list, member_roles });

// Project only public receipt fields under the current Owner binding.
export function memberStatus(
  member: Awaited<ReturnType<NonNullable<WebServices['taskRooms']>['memberAddition']>>,
) {
  const { requestId, roleId, state, taskId, retryable, reason } = member;
  if (!['running', 'succeeded', 'attention', 'failed'].includes(state))
    return { state: 'uncertain', code: 'unconfirmed' };
  return {
    requestId,
    roleId,
    state,
    taskId,
    ...(state === 'failed' &&
    retryable === true &&
    (reason === 'check_expired' || reason === 'check_failed')
      ? { retryable, reason }
      : {}),
  };
}

export async function missionAction(
  s: WebServices,
  a: Admission,
  key: string,
  markChanged: () => void,
): Promise<Outcome> {
  const {
    input: { action, target, params: p },
  } = a;
  const api = s.taskRooms;
  if (!api) throw new FleetError('capability_unavailable', 'Missions unavailable');
  const associations = () => SessionManagement.associations(api, () => s.query.list(true), () => requireBoundOwner(a));
  switch (action) {
    case 'tasks':
      return { ...done, tasks: api.listTasks({ list: str.optional().parse(p.list) }).map(summary) };
    case 'lists':
      return { ...done, lists: api.listTaskLists() };
    case 'templates':
      return { ...done, templates: api.listTemplates().map((x) => x.name) };
    case 'layouts':
      return {
        ...done,
        layouts: s
          .roomLayouts!.list()
          .map((x) => ({ name: x.name, revision: x.revision, valid: 'definition' in x })),
      };
    case 'layout.validate': {
      const result = s.roomLayouts!.validate(p.definition);
      return {
        ...done,
        valid: !!result.definition && !result.issues.length,
        issues: result.issues.length,
      };
    }
    case 'layout.save': {
      const r = await s.roomLayouts!.save(target, str.parse(p.revision), p.definition);
      markChanged();
      s.events?.publish('room_layouts.changed', { name: target, revision: r.revision });
      return { ...done, revision: r.revision };
    }
    case 'layout.delete':
      requireTarget(a);
      await s.roomLayouts!.remove(target, str.parse(p.revision));
      markChanged();
      s.events?.publish('room_layouts.changed', { name: target });
      return done;
    case 'list.suggest':
      return { ...done, prefix: await api.suggestTaskListPrefix(target) };
    case 'list.create':
      await api.createTaskList({ actor, name: target, prefix: str.optional().parse(p.prefix) });
      return done;
    case 'list.prefix':
      await api.setTaskListPrefix({ actor, name: target, prefix: str.parse(p.prefix) });
      return done;
    case 'list.rename':
      await api.renameTaskList({ actor, name: target, newName: str.parse(p.newName) });
      return done;
    case 'list.delete':
      requireTarget(a);
      await api.deleteTaskList({
        actor,
        name: target,
        destination: str.optional().parse(p.destination),
      });
      return done;
    case 'task.create': {
      const args = z
        .object({
          brief: z.string().max(100000).optional(),
          list: str.optional(),
          layout: str.optional(),
        })
        .strict()
        .parse(p);
      const task = await createMission(api, { ...args, title: target, backlog: true }, key);
      return { ...done, taskId: task.task_id };
    }
    case 'session.linkStatus': {
      const { roleId, taskId, state } = associations().receipt(target);
      return { roleId, taskId, state };
    }
  }
  const taskId =
    a.canonicalTarget ?? resolveTaskRef(target, { allowDeleted: action === 'task.delete' });
  const input = { actor, taskId };
  const author = { kind: 'agent', role: 'Assistant', identity_cid: a.cid, surface: 'mcp' } as const;
  switch (action) {
    case 'task.get': {
      const { task } = api.getTask(taskId);
      return { ...done, task: { ...summary(task), brief: task.brief, layout: task.layout?.name } };
    }
    case 'task.progress':
      await appendTaskProgress(taskId, { author, requestKey: key, text: z.string().parse(p.text) });
      return { ...done, taskId };
    case 'task.report':
      await setTaskReviewMarkdown(taskId, {
        author,
        markdown: z.string().parse(p.markdown),
        expectedMarkdown: z.string().parse(p.expectedMarkdown),
      });
      return { ...done, taskId };
    case 'task.move':
      await api.moveTask({ ...input, list: str.parse(p.list) });
      return { ...done, taskId };
    case 'task.edit':
      await api.editTaskDescription({
        ...input,
        brief: z.string().max(100000).parse(p.brief),
        expectedBrief: z.string().parse(p.expectedBrief),
      });
      return { ...done, taskId };
    case 'task.start':
    case 'task.block':
    case 'task.unblock':
    case 'task.review':
    case 'task.finish':
    case 'task.cancel': {
      if (action === 'task.cancel' || action === 'task.finish') requireTarget(a);
      let pending = false;
      const transition = await transitionTask(
        api,
        taskId,
        action.slice(5) as Parameters<typeof transitionTask>[2],
        { reason: z.string().optional().parse(p.reason) },
        () => {
          pending = true;
        },
        markChanged,
      );
      if ('provisioning' in transition && transition.provisioning?.kind === 'failed')
        return { state: 'failed', taskId, code: 'provisioning_failed' };
      return { state: pending ? 'accepted' : 'succeeded', taskId, pending };
    }
    case 'task.files':
      requireTarget(a);
      await api.removeTaskWorkingFiles(input);
      return { ...done, taskId };
    case 'task.delete': {
      requireTarget(a);
      if ((await api.requestTaskDeletion(input)).status === 'already_absent')
        return { ...done, taskId, already_absent: true };
      markChanged();
      const outcome = await api.launchTaskDeletionWorker({ taskId, waitMs: 5000 });
      return {
        state: outcome.deleted ? 'succeeded' : 'accepted',
        deleted: outcome.deleted,
        taskId,
      };
    }
    case 'task.layout': {
      await api.setTaskLayout({
        ...input,
        layout: str.parse(p.layout),
        expectedLayout: str.nullable().parse(p.expectedLayout),
      });
      return { ...done, taskId };
    }
    case 'task.rooms': {
      const { name, created, closed, rooms, participants } = await api.taskLayout(taskId);
      return {
        ...done,
        name,
        created,
        closed,
        rooms: rooms.map(({ key, state, members }) => ({ key, state, members })),
        participants: participants.map(({ key, agent, owned, retired }) => ({
          key,
          agent,
          owned,
          retired,
        })),
      };
    }
    case 'room.open':
    case 'room.close':
      if (action === 'room.close') {
        requireTarget(a);
        requireChoice(a, str.parse(p.room));
      }
      await api.launchTaskLayoutOperation({
        ...input,
        operation: action === 'room.open' ? 'open' : 'close-room',
        room: str.parse(p.room),
      });
      return { state: 'accepted', taskId };
    case 'room.cleanup':
      await api.retryTaskLayoutCleanup(input);
      return { state: 'accepted', taskId };
    case 'member.get': {
      const member = await api.memberAddition(taskId, str.parse(p.requestId));
      requireBoundOwner(a);
      if (member.taskId !== taskId || member.requestId !== p.requestId)
        return {state:'uncertain',code:'unconfirmed'};
      return memberStatus(member);
    }
    case 'member.preview':
    case 'member.add': {
      const request = {
        requestId: key,
        ...(p.previewHash === undefined ? {} : { previewHash: str.parse(p.previewHash) }),
        slot: str.parse(p.slot),
        role: str.parse(p.role),
        agentTemplate: str.parse(p.agentTemplate),
        ...(p.configurationRevision === undefined
          ? {}
          : { configurationRevision: str.parse(p.configurationRevision) }),
        brain: p.brain as AddMemberRequest['brain'],
      };
      const guard = () => requireBoundOwner(a);
      try {
        if (action === 'member.preview') {
          const preview = await api.previewMember(taskId, request, guard);
          guard();
          const changed = !sameMemberChoice(a, taskId, request, preview);
          return { ...done, taskId, ...preview, brainSummary: brainSummary(preview), changed };
        }
        const { state, roleId } = await api.addMember(
          taskId,
          request,
          async (member) => {
            if (typeof member.brain === 'object')
              await new SessionCatalog(s).inline(member.brain.inline);
          },
          guard,
          (choice) => {
            requireChoice(
              a,
              target,
              request.slot,
              request.role,
              request.agentTemplate,
              ...(typeof request.brain === 'string' ? [request.brain] : []),
            );
            if (request.brain && typeof request.brain !== 'string') {
              const { harness, model, effort } = request.brain.inline;
              if (!mentions(a.words, harness.replaceAll('-', ' '))) requireChoice(a, harness);
              requireChoice(a, ...(model ? [model] : []), ...(effort ? [effort] : []));
            }
            if (
              !sameMemberChoice(a, taskId, request, choice) ||
              !memberSettingsMatch(a, request, choice)
            )
              throw new ConsentMissing('choice');
          },
        );
        return { state, taskId, roleId, requestId: key };
      } catch (error) {
        // Only a definitive refusal before receipt publication permits correction.
        if (error instanceof MemberAdditionRejected)
          throw new FleetError(error.reason, error.message, {
            details: error.problem ? { reason: error.problem } : undefined,
          });
        throw error;
      }
    }
    case 'session.attach':
    case 'session.detach': {
      const request = { taskId, roleId: str.parse(p.roleId), requestId: key };
      const result =
        await associations()[action === 'session.attach' ? 'attach' : 'detach'](request);
      return { state: result.state, ...request };
    }
    default:
      throw new FleetError('capability_unavailable', 'Unknown mission operation');
  }
}
