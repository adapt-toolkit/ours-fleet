import { RoomChoiceRequired } from './primary-room-review.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import type { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadConfig, type FleetConfig, ConfigError, findRole } from '../config.js';
import { provisionMembers, getBinPath } from './provision.js';
import {
  acceptManagedRoomClose, deleteLegacyClosedRooms, deleteManagedRoom,
  recordManagedRoomCloseError,
} from './close.js';
import { launchFleetWorker, presentFleetWorkerLifecycle } from './external-worker.js';
import {
  resolveTemplate, listTemplates, snapshotTemplate, hashTemplate,
} from './templates.js';
import { parseGroupedMemberArgs, readMembersFile, type MemberOverrides } from './member-overrides.js';

const MEMBER_ARG_FLAGS = new Set([
  '--member', '--agent-template', '--brain', '--role', '--approval', '--filesystem',
  '--cwd', '--model', '--effort', '--loops-file', '--no-loops',
]);

export function cliMemberOverrides(membersFile?: string, argv = process.argv.slice(2)): MemberOverrides | undefined {
  const grouped: string[] = [];
  for (let i = 0; i < argv.length; i++) if (MEMBER_ARG_FLAGS.has(argv[i])) {
    grouped.push(argv[i]);
    if (argv[i] !== '--no-loops') { grouped.push(argv[i + 1]); i += 1; }
  }
  if (membersFile && grouped.length) throw new Error('--members-file cannot be combined with grouped --member options');
  if (membersFile) return readMembersFile(membersFile);
  return grouped.length ? parseGroupedMemberArgs(grouped) : undefined;
}
function commandArgv(command: Command): string[] {
  let root = command;
  while (root.parent) root = root.parent;
  return (root as Command & { rawArgs?: string[] }).rawArgs ?? process.argv.slice(2);
}
function cliAnonymousOverride(argv: readonly string[]): boolean | undefined {
  const enabled = argv.includes('--anonymous');
  const disabled = argv.includes('--no-anonymous');
  if (enabled && disabled) throw new Error('--anonymous and --no-anonymous are mutually exclusive');
  return enabled ? true : disabled ? false : undefined;
}
import {
  createTask, getTask, getDeletingTask, listTasks, startTask, activateTask, resolveTaskRef,
  blockTask, unblockTask, reviewTask,
  updateTaskRoom, updateTaskTemplate, updateTaskMembers, failTask, TaskStateError, reviewRevision,
} from './task-state.js';
import {
  getRoomRecord, listRoomRecords, updateMemberSeats, RoomStateError,
} from './room-state.js';
import { createCoworkAdapter, CoworkUnavailableError } from './cowork-adapter.js';
import { TASK_CANCELLABLE_STATES, TASK_TERMINAL_STATES } from './types.js';
import type { RoomOrchestrationRecord, TaskOrigin, TemplateDefinition, TemplateSnapshot } from './types.js';
import {
  markdownCode, markdownProse, renderMarkdownFailure, renderMarkdownList,
  renderMarkdownResult, roomStatus, taskStatus,
} from './markdown.js';
import {
  recordTaskProvisioningOutcome, TaskRoomApplicationError, TaskRoomApplicationService,
  type TaskProvisioningOutcome,
} from '../application/task-room-service.js';
import { TaskListError } from './task-lists.js';
import {
  appendTaskProgress, attachTaskReviewArtifact, clearTaskReview, detachTaskReviewArtifact, getTaskReview, listTaskProgress,
  openTaskWorkspaceFile, publicProgressEntry, publicReview, setTaskReviewMarkdown, TaskReviewError,
} from './task-review.js';
import type { TaskContributionAuthor } from './types.js';
import { AgentLaunchDenied } from '../application/team-authority.js';
import { verifiedFleetCaller } from '../fleet-command-audit.js';
import {
  beginFleetAuditCollection, consumeFleetAuditCollection, recordFleetAuditFailure,
  recordFleetAuditPresentation, recordFleetAuditResource,
} from '../fleet-command-audit.js';
import { renderAgentConfiguration, type AgentLaunchConfiguration } from '../lifecycle-summary.js';
import { withFileLock } from '../atomic-file.js';
import { stateRoot } from '../paths.js';
import { SessionManagement } from '../application/session-management.js';
import { readAssociation, type AssociationReceipt } from '../application/session-missions.js';

type TaskRoomPublicErrorCode =
  | 'task_confirmation_mismatch' | 'room_confirmation_mismatch'
  | 'task_terminal' | 'task_terminal_already' | 'task_non_resumable' | 'task_not_ready'
  | 'template_not_found' | 'template_mismatch' | 'task_template_drift'
  | 'room_filter' | 'room_not_found' | 'room_record_not_found';

class TaskRoomPublicError extends Error {
  constructor(
    readonly code: TaskRoomPublicErrorCode,
    readonly fields: Readonly<Record<string, string>> = {},
  ) {
    super(code);
    this.name = 'TaskRoomPublicError';
  }
}

const PUBLIC_ERROR_FIELD = /^[A-Za-z0-9._:@-]{1,160}$/u;

function taskRoomPublicError(
  code: TaskRoomPublicErrorCode, fields: Record<string, unknown> = {},
): TaskRoomPublicError {
  const validated = Object.fromEntries(Object.entries(fields).flatMap(([key, value]) => {
    const text = String(value ?? '');
    return PUBLIC_ERROR_FIELD.test(text) ? [[key, text]] : [];
  }));
  return new TaskRoomPublicError(code, validated);
}

async function presentDetachedProvisioningOutcome(outcome: TaskProvisioningOutcome): Promise<void> {
  beginFleetAuditCollection();
  recordTaskProvisioningOutcome(outcome);
  await presentFleetWorkerLifecycle(consumeFleetAuditCollection().presentations ?? []);
}

function taskRoomPublicFailure(error: TaskRoomPublicError): {
  legacy: string; kind: 'usage' | 'not_found' | 'state'; detail: string; action: string;
} {
  const f = error.fields;
  switch (error.code) {
    case 'task_not_ready': return {
      legacy: `task readiness ${f.readiness}: ${f.reason}`, kind: 'state',
      detail: `Task ${f.task} readiness is ${f.readiness}: ${f.reason}${f.member ? ` (${f.member})` : ''}.`,
      action: 'Ask the Assistant to inspect room and member status and choose supported recovery. Do not blindly relaunch agents or reuse invites.',
    };
    case 'task_confirmation_mismatch': return {
      legacy: 'confirmation ID must match task ID', kind: 'usage',
      detail: 'The two task IDs must match.', action: 'Repeat the same task ID twice.',
    };
    case 'room_confirmation_mismatch': return {
      legacy: 'confirmation ID must match room ID', kind: 'usage',
      detail: 'The two room IDs must match.', action: 'Repeat the same room ID twice.',
    };
    case 'template_not_found': return {
      legacy: `template not found: ${f.template ?? 'requested-template'}`, kind: 'not_found',
      detail: `The requested template ${f.template ?? ''}`.trim() + ' was not found.',
      action: 'Run interactive ours-fleet init to review and create a complete default setup, then run ours-fleet template list.',
    };
    case 'template_mismatch': return {
      legacy: `template ${f.requested ?? 'requested-template'} does not match room ${f.room ?? 'requested-room'}'s provisioned template ${f.provisioned ?? 'recorded-template'}`,
      kind: 'state', detail: 'The requested template does not match the room’s provisioned template.',
      action: 'Use the room’s recorded template or create a new room.',
    };
    case 'task_template_drift': return {
      legacy: `task template snapshot no longer matches ${f.template ?? 'the recorded template'}`,
      kind: 'state', detail: 'The task template snapshot no longer matches the recorded template.',
      action: 'Inspect the matching Task and Room, then retry the originating start command.',
    };
    case 'task_terminal': return {
      legacy: `task ${f.task ?? 'requested-task'} is in terminal state '${f.state ?? 'terminal'}'`,
      kind: 'state', detail: 'The task is already in a terminal state.',
      action: 'Run ours-fleet task show to inspect the completed task.',
    };
    case 'task_terminal_already': return {
      legacy: `task ${f.task ?? 'requested-task'} is already in terminal state '${f.state ?? 'terminal'}'`,
      kind: 'state', detail: 'The task is already in a terminal state.',
      action: 'Run ours-fleet task show to inspect the completed task.',
    };
    case 'task_non_resumable': return {
      legacy: `task ${f.task ?? 'requested-task'} has room ${f.room ?? 'requested-room'} in a non-resumable state`,
      kind: 'state', detail: 'The task’s room is in a non-resumable state.',
      action: `Inspect the Task and Room, then retry ours-fleet task start ${f.task ?? '<id>'}.`,
    };
    case 'room_filter': return {
      legacy: 'room state filter must be active, provisioning, or all', kind: 'usage',
      detail: 'The room state filter must be active, provisioning, or all.',
      action: 'Choose one of the supported room state filters.',
    };
    case 'room_not_found': return {
      legacy: `room not found: ${f.room ?? 'requested-room'}`, kind: 'not_found',
      detail: `Room ${f.room ?? ''}`.trim() + ' was not found.',
      action: 'Run ours-fleet room list to find a live room ID.',
    };
    case 'room_record_not_found': return {
      legacy: `room not found in Fleet orchestration: ${f.room ?? 'requested-room'}`, kind: 'not_found',
      detail: `Room ${f.room ?? ''}`.trim() + ' was not found in Fleet orchestration.',
      action: 'Run ours-fleet room list to find a live room ID.',
    };
  }
}

/** A supervisor-verified managed agent is attributed as itself; otherwise the local operator. */
function cliContributionAuthor(taskId: string): TaskContributionAuthor {
  const verified = verifiedFleetCaller();
  if (!verified) return { kind: 'local_control', surface: 'cli' };
  // The same identity CID the agent's MCP tools use, so retries match across both surfaces.
  const cid = getTask(taskId).member_roles.find(item => item.name === verified.caller)?.identity_cid ?? bridgeIdentityCid(verified.stateDir);
  return { kind: 'agent', role: verified.caller, ...(cid ? { identity_cid: cid } : {}), surface: 'cli' };
}

/** The managed runtime CID its supervisor recorded for the agent's MCP bridge, when present. */
function bridgeIdentityCid(stateDir: string): string | undefined {
  try {
    const cid = (JSON.parse(readFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), 'utf8')) as { cid?: unknown }).cid;
    return typeof cid === 'string' && OURS_ADDRESS.test(cid) ? cid : undefined;
  } catch { return undefined; }
}

function contributionAuthorLabel(author: TaskContributionAuthor): string {
  return author.kind === 'agent' ? `${author.role} (agent, ${author.surface})` : `local ${author.surface}`;
}

function die(e: unknown): never {
  const msg = e instanceof TaskRoomPublicError
    ? taskRoomPublicFailure(e).legacy : e instanceof Error ? e.message : String(e);
  process.stderr.write(`error: ${msg}\n`);
  recordFleetAuditFailure(classifyTaskRoomFailure(e));
  process.exit(1);
}

function classifyTaskRoomFailure(e: unknown): {
  class: 'validation' | 'runtime'; effect: 'not_started' | 'unknown';
} {
  if (e instanceof TaskRoomApplicationError)
    e = taskRoomPublicError(e.code as TaskRoomPublicErrorCode, e.fields);
  if (e instanceof RoomChoiceRequired || e instanceof AgentLaunchDenied || e instanceof TaskRoomPublicError || e instanceof TaskListError || e instanceof ConfigError)
    return { class: 'validation', effect: 'not_started' };
  if (e instanceof TaskStateError) {
    const known = /^task not found: [A-Za-z0-9_-]{1,128}$/u.test(e.message)
      || e.message === 'invalid task ID: expected the canonical 17-character lowercase ID'
      || isKnownTaskStateMessage(e.message);
    return known ? { class: 'validation', effect: 'not_started' }
      : { class: 'runtime', effect: 'unknown' };
  }
  if (e instanceof RoomStateError) {
    const known = /^room not found: [A-Za-z0-9_-]{1,128}$/u.test(e.message)
      || isKnownRoomStateMessage(e.message);
    return known ? { class: 'validation', effect: 'not_started' }
      : { class: 'runtime', effect: 'unknown' };
  }
  return { class: 'runtime', effect: 'unknown' };
}

const TASK_STATE_WORD = '(?:backlog|provisioning|active|review|done|cancelled|failed)';
const SAFE_ID_WORD = '[A-Za-z0-9_-]{1,128}';

function isKnownTaskStateMessage(message: string): boolean {
  return [
    new RegExp(`^cannot transition from '${TASK_STATE_WORD}' to '${TASK_STATE_WORD}'$`, 'u'),
    new RegExp(`^task ${SAFE_ID_WORD} has a pending '(?:done|cancelled)' terminal intent$`, 'u'),
    new RegExp(`^cannot (?:block|cancel) a '${TASK_STATE_WORD}' task$`, 'u'),
    /^task is not blocked$/u,
    new RegExp(`^task ${SAFE_ID_WORD} already has a conflicting '(?:done|cancelled)' terminal intent$`, 'u'),
    new RegExp(`^task ${SAFE_ID_WORD} is already in terminal state '${TASK_STATE_WORD}'$`, 'u'),
    new RegExp(`^task ${SAFE_ID_WORD} is not tied to room ${SAFE_ID_WORD}$`, 'u'),
    new RegExp(`^task ${SAFE_ID_WORD} has no terminal intent$`, 'u'),
    new RegExp(`^task ${SAFE_ID_WORD} reached terminal state '${TASK_STATE_WORD}' outside its intent$`, 'u'),
    new RegExp(`^task ${SAFE_ID_WORD} is pending deletion; run 'ours-fleet task delete ${SAFE_ID_WORD} ${SAFE_ID_WORD}' to retry cleanup$`, 'u'),
  ].some(pattern => pattern.test(message));
}

function isKnownRoomStateMessage(message: string): boolean {
  return [
    new RegExp(`^room ${SAFE_ID_WORD} history cursor cannot move backward$`, 'u'),
    new RegExp(`^room ${SAFE_ID_WORD} is not closing$`, 'u'),
    new RegExp(`^room ${SAFE_ID_WORD} has no recorded member .{1,128}$`, 'u'),
    new RegExp(`^room ${SAFE_ID_WORD} member .{1,128} (?:launch|briefing|retirement) cannot move backward to [A-Za-z_]+$`, 'u'),
    new RegExp(`^room ${SAFE_ID_WORD} member .{1,128} launch changed from ${SAFE_ID_WORD} to ${SAFE_ID_WORD}$`, 'u'),
    new RegExp(`^room ${SAFE_ID_WORD} close cannot move backward to [A-Za-z_]+$`, 'u'),
  ].some(pattern => pattern.test(message));
}

/** Canonical ID for a CLI task argument holding an ID or a mission key. */
function cliTaskRef(ref: string, json?: boolean): string {
  try { return resolveTaskRef(ref); }
  catch (error) { if (json) die(error); dieTaskRoom(error); }
}

function dieTaskRoom(e: unknown): never {
  if (e instanceof RoomChoiceRequired || e instanceof AgentLaunchDenied) return die(e);
  if (e instanceof TaskRoomApplicationError)
    e = taskRoomPublicError(e.code as TaskRoomPublicErrorCode, e.fields);
  if (e instanceof TaskRoomPublicError) {
    const failure = taskRoomPublicFailure(e);
    const output = renderMarkdownFailure({
      kind: failure.kind, subject: 'ours-fleet task/room', detail: failure.detail,
      action: failure.action,
    });
    process.stderr.write(`${output}\n`);
    recordFleetAuditFailure({ class: 'validation', effect: 'not_started' });
    process.exit(1);
  }
  if (e instanceof TaskReviewError) {
    const output = renderMarkdownFailure({
      kind: e.code === 'not_found' ? 'not_found' : e.code === 'conflict' || e.code === 'idempotency_conflict' ? 'state' : 'usage',
      subject: 'ours-fleet task progress/review-package',
      detail: e.message,
      action: e.code === 'conflict' ? 'Show the current review package and retry against it.'
        : e.code === 'idempotency_conflict' ? 'Use a new --request-key for different content.'
          : 'Correct the request and retry.',
    });
    process.stderr.write(`${output}\n`);
    recordFleetAuditFailure({ class: 'validation', effect: 'not_started' });
    process.exit(1);
  }
  if (e instanceof TaskListError) {
    const notFound = e.code === 'list_not_found';
    const conflict = ['duplicate_name', 'reserved_name', 'default_immutable',
      'destination_required', 'same_destination'].includes(e.code);
    const output = renderMarkdownFailure({
      kind: notFound ? 'not_found' : conflict ? 'state' : 'usage',
      subject: 'ours-fleet task list',
      detail: e.message,
      action: notFound ? 'Run ours-fleet task lists to find a valid list.'
        : conflict ? 'Choose a different list name or an explicit valid destination.'
          : 'Use a valid NFC-normalized name of at most 64 Unicode code points.',
    });
    process.stderr.write(`${output}\n`);
    recordFleetAuditFailure({ class: 'validation', effect: 'not_started' });
    process.exit(1);
  }
  const taskMissing = e instanceof TaskStateError
    ? /^task not found: ([A-Za-z0-9_-]{1,128})$/u.exec(e.message) : null;
  const roomMissing = e instanceof RoomStateError
    ? /^room not found: ([A-Za-z0-9_-]{1,128})$/u.exec(e.message) : null;
  const notFoundId = taskMissing?.[1] ?? roomMissing?.[1];
  const state = e instanceof TaskStateError ? isKnownTaskStateMessage(e.message)
    : e instanceof RoomStateError ? isKnownRoomStateMessage(e.message) : false;
  const validation = e instanceof ConfigError
    || (e instanceof TaskStateError
      && e.message === 'invalid task ID: expected the canonical 17-character lowercase ID');
  const kind = notFoundId ? 'not_found' : state ? 'state' : validation ? 'usage' : 'unexpected';
  const output = renderMarkdownFailure({
    kind,
    subject: 'ours-fleet task/room',
    ...(notFoundId ? { detail: `${taskMissing ? 'Task' : 'Room'} ${notFoundId} was not found.` }
      : state ? { detail: 'The current task or room state does not allow that action.' }
        : validation ? { detail: 'Fleet configuration is invalid or incomplete.' } : {}),
    action: notFoundId ? 'Run the matching list command to find a valid ID.'
      : state ? 'Run the matching show command to inspect the current state.'
        : validation ? 'Check the command options and configuration, then retry.'
          : 'Retry once; if it repeats, run ours-fleet doctor and inspect the role logs.',
  });
  process.stderr.write(`${output}\n`);
  recordFleetAuditFailure(classifyTaskRoomFailure(e));
  process.exit(1);
}

const taskListMarkdown = (tasks: ReturnType<typeof listTasks>, title = 'Tasks'): string =>
  renderMarkdownList({
    icon: '📋', title, empty: 'No tasks found.',
    records: tasks.map(t =>
      `${taskStatus(t.state)} ${t.key ? `${markdownCode(t.key)} ` : ''}${markdownCode(t.task_id)} — ${markdownProse(t.title)}`
      + ` — List ${markdownCode(t.list_name ?? 'default')}`
      + (t.deletion?.status === 'pending' ? ' — Deletion pending'
        + (t.deletion.error ? `: ${markdownProse(t.deletion.error)}` : '') : '')
      + (t.blocked ? ` — 🚧 Blocked: ${markdownProse(t.blocked.reason)}` : '')),
  });

const taskActionMarkdown = (
  title: string, task: ReturnType<typeof getTask>,
  fields: Parameters<typeof renderMarkdownResult>[0]['fields'] = [],
): string => {
  recordFleetAuditResource('task', task.task_id);
  if (task.room_id) recordFleetAuditResource('room', task.room_id);
  return renderMarkdownResult({
  icon: '📋', title,
  fields: [
    ...(task.key ? [{ label: 'Key', value: task.key, kind: 'code' as const }] : []),
    { label: 'ID', value: task.task_id, kind: 'code' },
    { label: 'Status', value: taskStatus(task.state), kind: 'markdown' },
    { label: 'List', value: task.list_name ?? 'default', kind: 'code' },
    ...fields,
  ],
  });
};

function provisioningMarkdown(outcome: TaskProvisioningOutcome): string {
  const room = outcome.room;
  if (outcome.kind === 'failed') return renderMarkdownFailure({
    kind: 'state', subject: `task start ${outcome.task.task_id}`,
    detail: outcome.blocker ?? 'Provisioning reached a terminal failure.',
    action: outcome.next_action ?? `Run ours-fleet task start ${outcome.task.task_id}.`,
  });
  return renderMarkdownResult({
    icon: outcome.kind === 'ready' ? '✅' : outcome.next_action ? '⚠️' : '⏳',
    title: outcome.kind === 'ready' ? 'Room provisioning complete'
      : outcome.next_action ? 'Room provisioning needs attention' : 'Room provisioning continues',
    fields: [
      { label: 'Task', value: `${outcome.task.task_id} — ${outcome.task.title}` },
      ...(room ? [{ label: 'Room', value: `${room.room_id} — ${room.room_name}` }] : []),
      ...(outcome.launch.template ? [{ label: 'Template', value: outcome.launch.template, kind: 'code' as const }] : []),
      { label: 'Launch', value: `anonymous=${outcome.launch.anonymous ? 'yes' : 'no'}, owner=${outcome.launch.owner_attached ? 'attached' : 'not-attached'}` },
      { label: 'Lifecycle', value: outcome.kind },
      { label: 'Members', value: `${outcome.members.active}/${outcome.members.expected} active; ${outcome.members.launched}/${outcome.members.expected} launched` },
      ...(outcome.blocker ? [{ label: 'Blocker', value: outcome.blocker }] : []),
      ...(outcome.next_action ? [{ label: 'Next action', value: outcome.next_action }] : []),
    ],
  });
}

async function continueProvisioningInBackground(taskId: string, configPath?: string): Promise<void> {
  await launchFleetWorker(['task', '_provision', taskId], `task-provision-${taskId}`, configPath);
}

const taskProvisioningWorkerLockPath = (taskId: string): string =>
  join(stateRoot(), 'locks', 'task-provisioning-worker', encodeURIComponent(taskId));

/**
 * Shared launch-configuration line for CLI member listings. Pre-upgrade seats
 * without a captured presentation keep the minimal listing rather than
 * claiming resolved facts. Output is already escaped (markdownItems boundary).
 */
function seatConfigurationSuffix(presentation: AgentLaunchConfiguration | undefined): string {
  return presentation ? ` — ${renderAgentConfiguration(presentation)}` : '';
}

function safeSelectionSummary(definition: Record<string, unknown> | undefined, kind: 'brain' | 'role'): string {
  const selected = definition?.[kind];
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) return 'unresolved';
  const selection = selected as Record<string, unknown>;
  if (selection.kind === 'ref' && typeof selection.id === 'string')
    return `ref:${selection.id} (reference)`;
  if (selection.kind === 'inline' && typeof selection.fingerprint === 'string')
    return `inline:${selection.fingerprint} (inline)`;
  if (typeof selection.ref === 'string') return `ref:${selection.ref}`;
  if (!Object.hasOwn(selection, 'inline')) return 'unresolved';
  const canonical = (value: unknown): string => Array.isArray(value)
    ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object'
      ? `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(',')}}`
      : JSON.stringify(value);
  const fingerprint = createHash('sha256').update(canonical(selection.inline)).digest('hex').slice(0, 16);
  return `inline:sha256:${fingerprint}`;
}

function safePermissionsSummary(definition: Record<string, unknown> | undefined): string | undefined {
  const permissions = definition?.permissions;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return undefined;
  const policy = permissions as Record<string, unknown>;
  const fields = ['approval', 'filesystem'].flatMap(key =>
    typeof policy[key] === 'string' ? [`${key}=${policy[key]}`] : []);
  return fields.length ? fields.join(',') : undefined;
}

function auditTask(operation: string, task: ReturnType<typeof getTask>, previousState: string,
  newState: string = task.state, revision?: string): void {
  // Accepted terminal intent is internal progress. The Owner receives either
  // the final outcome or one truthful failure/pending notice, never both.
  if (operation === 'settling') return;
  const materialSameState = operation === 'block' || operation === 'unblock' || operation === 'settling';
  if (previousState === newState && !materialSameState) return;
  recordFleetAuditResource('task', task.task_id);
  if (task.room_id) recordFleetAuditResource('room', task.room_id);
  const room = task.room_id ? getRoomRecord(task.room_id) : undefined;
  const definitions = new Map(room?.member_seats.map(seat =>
    [seat.role_name, seat.launch?.agent_definition]) ?? []);
  const presentations = new Map(room?.member_seats.map(seat =>
    [seat.role_name, seat.launch?.presentation]) ?? []);
  const semanticOperation = operation === 'recover'
    ? newState === 'active' ? 'work' : newState === 'done' ? 'done'
      : newState === 'cancelled' ? 'cancel' : undefined
    : operation as 'create' | 'start' | 'work' | 'block' | 'unblock' | 'review'
      | 'done' | 'cancel' | 'finish' | 'delete' | 'settling';
  if (!semanticOperation) return;
  recordFleetAuditPresentation({ kind: 'task', operation: semanticOperation, id: task.task_id, title: task.title,
    previousState, newState,
    revision: revision ?? task.blocked?.at ?? task.ended_at ?? task.started_at ?? task.created_at,
    list: task.list_name ?? 'default',
    template: task.template ? `${task.template.name}@${task.template.version}` : undefined,
    roomId: task.room_id, roomName: room?.room_name,
    reason: operation === 'block' ? task.blocked?.reason : undefined,
    agents: [...task.member_roles].sort((a, b) => a.name.localeCompare(b.name)).map(member => ({ name: member.name,
      brain: safeSelectionSummary(definitions.get(member.name), 'brain'),
      role: safeSelectionSummary(definitions.get(member.name), 'role') === 'unresolved'
        ? member.cowork_role : safeSelectionSummary(definitions.get(member.name), 'role'),
      permissions: safePermissionsSummary(definitions.get(member.name)),
      configuration: presentations.get(member.name) })) });
}

function auditRoom(operation: 'create' | 'activate' | 'close' | 'delete', room: RoomOrchestrationRecord, previousState: string,
  newState: string = room.state): void {
  if (previousState === newState) return;
  recordFleetAuditResource('room', room.room_id);
  recordFleetAuditPresentation({ kind: 'room', operation, id: room.room_id, previousState, newState,
    revision: room.closed_at ?? room.activated_at ?? room.close?.accepted_at ?? room.created_at,
    name: room.room_name, taskId: room.task_id,
    template: room.template_snapshot ? `${room.template_snapshot.name}@${room.template_snapshot.version}` : undefined,
    participants: [...room.member_seats].sort((a, b) => a.role_name.localeCompare(b.role_name)).map(member => ({ name: member.role_name, id: member.identity_cid,
      brain: safeSelectionSummary(member.launch?.agent_definition, 'brain'),
      role: safeSelectionSummary(member.launch?.agent_definition, 'role') === 'unresolved'
        ? member.cowork_role : safeSelectionSummary(member.launch?.agent_definition, 'role'),
      permissions: safePermissionsSummary(member.launch?.agent_definition),
      configuration: member.launch?.presentation })) });
}


const roomActionMarkdown = (
  title: string, room: RoomOrchestrationRecord,
  fields: Parameters<typeof renderMarkdownResult>[0]['fields'] = [],
): string => {
  recordFleetAuditResource('room', room.room_id);
  return renderMarkdownResult({
  icon: '🏠', title,
  fields: [
    { label: 'ID', value: room.room_id, kind: 'code' },
    { label: 'Status', value: roomStatus(room.state), kind: 'markdown' },
    ...fields,
  ],
  });
};

const PUBLIC_SETTLE_WAIT_MS = 60_000;
const PUBLIC_SETTLE_POLL_MS = 100;

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => { setTimeout(resolve, ms); });

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function launchTaskSettleWorker(
  taskId: string, retryCommand: string, configPath?: string,
): Promise<{ task: ReturnType<typeof getTask>; timedOut: boolean }> {
  const previousErrorAt = getTask(taskId).terminal_intent?.error_at;
  try {
    await launchFleetWorker(['task', '_settle', taskId], `task-settle-${taskId}`, configPath);
  } catch (error) {
    await taskRoomService(configPath).recordSettlementError({
      actor: { kind: 'local_control', surface: 'cli' }, taskId, error: errorText(error),
      recoveryHint: `External settle worker failed to start. Retry ${retryCommand}.`,
    });
    const task = getTask(taskId);
    recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Task', id: taskId,
      label: task.title, state: task.state, category: 'settlement_failed',
      eventId: task.terminal_intent?.error_at ?? task.terminal_intent?.accepted_at ?? task.created_at });
    throw error;
  }
  const deadline = Date.now() + PUBLIC_SETTLE_WAIT_MS;
  while (Date.now() < deadline) {
    const task = getTask(taskId);
    if (task.terminal_intent?.status === 'settled') return { task, timedOut: false };
    if (task.terminal_intent?.error_at !== previousErrorAt && task.terminal_intent?.error) {
      throw new TaskStateError(task.terminal_intent.error);
    }
    await sleep(PUBLIC_SETTLE_POLL_MS);
  }
  const task = getTask(taskId);
  recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Task', id: taskId,
    label: task.title, state: task.state, category: 'settlement_pending',
    eventId: task.terminal_intent?.accepted_at ?? task.created_at });
  return { task, timedOut: true };
}

/** Launch the deletion settle worker and wait boundedly for physical absence. */
async function launchTaskDeleteWorker(
  taskId: string, configPath?: string,
): Promise<{ deleted: boolean; timedOut: boolean }> {
  const readDeletion = (): { present: boolean; title?: string; errorAt?: string; error?: string } => {
    try {
      const task = getDeletingTask(taskId);
      return { present: true, title: task.title,
        errorAt: task.deletion?.error_at, error: task.deletion?.error };
    } catch (error) {
      // Only proven physical absence counts as deleted; anything else propagates.
      if (error instanceof TaskStateError && /task not found/.test(error.message))
        return { present: false };
      throw error;
    }
  };
  const before = readDeletion();
  if (!before.present) return { deleted: true, timedOut: false };
  try {
    await launchFleetWorker(['task', '_settle_delete', taskId], `task-delete-${taskId}`, configPath);
  } catch (error) {
    await taskRoomService(configPath).recordDeletionError({
      actor: { kind: 'local_control', surface: 'cli' }, taskId, error: errorText(error),
      recoveryHint: `External delete worker failed to start. Retry task delete ${taskId} ${taskId}.`,
    }).catch(() => {});
    recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Task', id: taskId,
      label: before.title, state: 'deleting', category: 'settlement_failed', eventId: new Date().toISOString() });
    throw error;
  }
  const deadline = Date.now() + PUBLIC_SETTLE_WAIT_MS;
  while (Date.now() < deadline) {
    const current = readDeletion();
    if (!current.present) return { deleted: true, timedOut: false };
    if (current.errorAt !== before.errorAt && current.error) {
      throw new TaskStateError(current.error);
    }
    await sleep(PUBLIC_SETTLE_POLL_MS);
  }
  const remaining = readDeletion();
  recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Task', id: taskId,
    label: remaining.title ?? before.title, state: 'deleting', category: 'settlement_pending', eventId: new Date().toISOString() });
  return { deleted: false, timedOut: true };
}

async function launchRoomDeleteWorker(
  roomId: string, configPath?: string,
): Promise<{ deleted: boolean; timedOut: boolean }> {
  const previousErrorAt = getRoomRecord(roomId)?.close?.error_at;
  try {
    await launchFleetWorker(['room', '_delete', roomId], `room-delete-${roomId}`, configPath);
  } catch (error) {
    await taskRoomService(configPath).recordRoomSettlementError({
      actor: { kind: 'local_control', surface: 'cli' }, roomId, error: errorText(error),
      recoveryHint: `External delete worker failed to start. Retry room delete ${roomId} ${roomId}.`,
    });
    const room = getRoomRecord(roomId);
    if (room) recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Room', id: roomId,
      label: room.room_name, state: room.state, category: 'cleanup_failed',
      eventId: room.close?.error_at ?? room.close?.accepted_at ?? room.created_at });
    throw error;
  }
  const deadline = Date.now() + PUBLIC_SETTLE_WAIT_MS;
  while (Date.now() < deadline) {
    const room = getRoomRecord(roomId);
    if (!room) return { deleted: true, timedOut: false };
    if (room.close?.error_at !== previousErrorAt && room.close?.error) {
      throw new RoomStateError(room.close.error);
    }
    await sleep(PUBLIC_SETTLE_POLL_MS);
  }
  const remaining = getRoomRecord(roomId);
  if (remaining) recordFleetAuditPresentation({ kind: 'lifecycle_failure', resource: 'Room', id: roomId,
    label: remaining.room_name, state: remaining.state, category: 'cleanup_pending',
    eventId: remaining.close?.accepted_at ?? remaining.created_at });
  return { deleted: remaining === undefined, timedOut: true };
}

function loadCfg(opts: { configuration?: string }): FleetConfig {
  return loadConfig(opts.configuration);
}

function taskRoomService(configuration?: string): TaskRoomApplicationService {
  return new TaskRoomApplicationService(configuration, {
    loadConfiguration: loadConfig,
    cowork: coworkFor,
    binPath: getBinPath,
    provisionMembers,
  });
}

function allTemplates(cfg: FleetConfig): Record<string, TemplateDefinition> {
  return cfg.roomTemplates ?? {};
}

function coworkFor(cfg: FleetConfig, options?: { timeoutMs: number }) {
  if (!cfg.rooms)
    throw new ConfigError('rooms: configuration is required before creating or querying rooms');
  return createCoworkAdapter({ configPath: cfg.rooms.cowork?.config, ...options });
}

function resolveRoomTemplate(cfg: FleetConfig, name?: string): TemplateSnapshot | undefined {
  if (!name) return undefined;
  const template = resolveTemplate(name, allTemplates(cfg));
  if (!template) throw new Error(`template not found: ${name}`);
  return snapshotTemplate(template, cfg.agentTemplates);
}

function durableTaskRoomTemplate(
  task: ReturnType<typeof getTask>, room: RoomOrchestrationRecord,
): TemplateSnapshot {
  const snapshot = room.template_snapshot;
  if (!snapshot) throw new Error(`room ${room.room_id} has no durable template snapshot`);
  const ref = task.template;
  if (!ref || ref.name !== snapshot.name || ref.version !== snapshot.version
      || ref.content_hash !== snapshot.content_hash) {
    throw new Error(`task ${task.task_id} template reference does not match room ${room.room_id}'s durable snapshot`);
  }
  return snapshot;
}

function roomStartupSections(
  room: RoomOrchestrationRecord,
): NonNullable<Parameters<typeof renderMarkdownResult>[0]['sections']> {
  const sections: NonNullable<Parameters<typeof renderMarkdownResult>[0]['sections']> = [];
  const definitions = Object.values(room.role_briefings ?? {});
  if (definitions.length) {
    sections.push({
      heading: 'Role briefings',
      markdownItems: definitions.sort((a, b) => a.role.localeCompare(b.role)).map(definition =>
        `${markdownCode(definition.role)} — version ${markdownCode(definition.version ?? '?')} — ${markdownProse(definition.state)}`),
    });
  }
  if (room.member_seats.length) {
    sections.push({
      heading: 'Fleet startup evidence',
      markdownItems: room.member_seats.map(seat => {
        const launch = seat.launch?.state ?? 'unrecorded';
        return `${markdownCode(seat.role_name)} — ${markdownProse(seat.cowork_role)} — `
          + `seat ${markdownProse(seat.seat_state)}, launch ${markdownProse(launch)}`
          + (seat.launch?.error ? ' — launch failure recorded; inspect role logs' : '');
      }),
    });
  }
  return sections;
}

export function registerTemplateCommands(parent: Command, cOpt: (cmd: Command) => Command): void {
  const templateCmd = parent.command('template').description('room template operations');

  cOpt(templateCmd.command('list'))
    .description('list available room templates')
    .option('--json', 'JSON output')
    .action((opts: { configuration?: string; json?: boolean }) => {
      try {
        const templates = taskRoomService(opts.configuration).listTemplates();
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, templates }, null, 2));
          return;
        }
        if (!templates.length) {
          console.log('No templates configured. Run interactive ours-fleet init to review and create a complete default setup.');
          return;
        }
        for (const t of templates) {
          console.log(`${t.name}@${t.version}  ${t.description}  [file: ${t.sourceFile ?? 'manifest'}]`);
        }
      } catch (e) { die(e); }
    });

  cOpt(templateCmd.command('show <name>'))
    .description('show template details')
    .option('--json', 'JSON output')
    .action((name: string, opts: { configuration?: string; json?: boolean }) => {
      try {
        const t = taskRoomService(opts.configuration).getTemplate(name);
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, template: t }, null, 2));
          return;
        }
        console.log(`${t.name}@${t.version}  ${t.description}`);
        console.log(`Source: ${t.sourceFile ?? 'manifest'}`);
        if (t.contract) console.log(`\nContract:\n${t.contract}`);
        console.log(`\nMembers:`);
        for (const m of t.members)
          console.log(`  ${m.slot}: ${m.count}× ${m.role} (`
            + `agent template: ${m.agent_template})`);
        console.log(`\nContent hash: ${t.content_hash}`);
      } catch (e) { die(e); }
    });

  cOpt(templateCmd.command('validate'))
    .description('validate all room templates')
    .option('--json', 'JSON output')
    .action((opts: { configuration?: string; json?: boolean }) => {
      try {
        const problems = taskRoomService(opts.configuration).validateTemplates();
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, valid: !problems.length, problems }, null, 2));
          return;
        }
        if (!problems.length) { console.log('All templates valid.'); return; }
        for (const p of problems) {
          console.log(`${p.template}:`);
          for (const i of p.issues) console.log(`  - ${i}`);
        }
        process.exit(1);
      } catch (e) { die(e); }
    });
}

export function registerTaskCommands(parent: Command, cOpt: (cmd: Command) => Command): void {
  const taskCmd = parent.command('task').description('task lifecycle operations');

  cOpt(taskCmd.command('create'))
    .description('create a new task')
    .requiredOption('--title <title>', 'task title')
    .option('--template <name>', 'room template')
    .option('--brief <text>', 'task brief')
    .option('--brief-file <path>', 'task brief from file')
    .option('--backlog', 'create in backlog (do not start immediately)')
    .option('--no-room', 'create task without a room')
    .option('--anonymous', 'create an anonymous Cowork room')
    .option('--no-anonymous', 'explicitly disable template anonymous mode')
    .option('--idempotency-key <key>', 'idempotency key')
    .option('--list <name>', 'task list (default: default)')
    .option('--confirm-members <code>', 'accept the displayed room member selection')
    .option('--members-file <path>', 'typed YAML member overrides')
    .option('--member <slot>', 'begin a typed member override block')
    .option('--agent-template <id>', 'Agent Template for the current member block')
    .option('--brain <id>', 'Brain preset for the current member block')
    .option('--role <id>', 'Role preset for the current member block')
    .option('--approval <mode>', 'approval for the current member block')
    .option('--filesystem <mode>', 'filesystem for the current member block')
    .option('--cwd <path>', 'working directory for the current member block')
    .option('--model <id>', 'model for the current member block')
    .option('--effort <level>', 'reasoning effort for the current member block')
    .option('--loops-file <path>', 'owner-only loops: YAML for the current temporary member')
    .option('--no-loops', 'disable loops for the current temporary member')
    .option('--json', 'JSON output')
    .action(async (opts: {
      configuration?: string; title: string; template?: string;
      brief?: string; briefFile?: string; backlog?: boolean;
      room?: boolean; idempotencyKey?: string; list?: string; json?: boolean; membersFile?: string;
    }, command: Command) => {
      try {
        const members = cliMemberOverrides(opts.membersFile, commandArgv(command));
        const service = taskRoomService(opts.configuration);
        const record = await service.createTask({
          actor: { kind: 'local_control', surface: 'cli' }, title: opts.title,
          brief: opts.brief, briefFile: opts.briefFile, template: opts.template,
          backlog: opts.backlog, noRoom: opts.room === false,
          memberReview: { confirmation: command.opts().confirmMembers },
          anonymous: cliAnonymousOverride(commandArgv(command)),
          idempotencyKey: opts.idempotencyKey, origin: { type: 'cli' },
          list: opts.list,
          members,
        });

        const provisioning = !opts.backlog && opts.room !== false && record.room_id
          ? service.taskProvisioningOutcome(record.task_id) : undefined;
        if (provisioning?.kind === 'in_progress' && !provisioning.next_action)
          await continueProvisioningInBackground(record.task_id, opts.configuration);
        if (provisioning) recordTaskProvisioningOutcome(provisioning);
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, task: record,
            ...(provisioning ? { provisioning } : {}) }, null, 2));
          return;
        }
        if (provisioning) { console.log(provisioningMarkdown(provisioning)); return; }
        console.log(taskActionMarkdown('Task created', record, [
          { label: 'Title', value: record.title },
          ...(record.template ? [{ label: 'Template', value: `${record.template.name}@${record.template.version}`, kind: 'code' as const }] : []),
        ]));
      } catch (e) {
        if (e instanceof TaskRoomApplicationError && e.code === 'template_not_found')
          e = taskRoomPublicError('template_not_found', { template: opts.template });
        if (opts.json) die(e); dieTaskRoom(e);
      }
    });

  cOpt(taskCmd.command('list'))
    .description('list tasks')
    .option('--state <state>', 'filter by state (backlog|active|provisioning|review|done|cancelled|failed|all)')
    .option('--list <name>', 'filter by task list')
    .option('--group-by-list', 'group deterministic results by list (JSON)')
    .option('--include-deleting', 'include tasks whose accepted deletion is still pending')
    .option('--json', 'JSON output')
    .action(async (opts: { configuration?: string; state?: string; list?: string; groupByList?: boolean; includeDeleting?: boolean; json?: boolean }) => {
      try {
        let stateFilter: import('./types.js').TaskState | undefined;
        if (opts.state && opts.state !== 'all') {
          stateFilter = opts.state as import('./types.js').TaskState;
        }
        const service = taskRoomService(opts.configuration);
        const filter = { ...(stateFilter ? { state: stateFilter } : {}), ...(opts.list ? { list: opts.list } : {}),
          ...(opts.includeDeleting ? { includeDeleting: true } : {}) };
        const tasks = service.listTasks(filter);
        if (opts.json) {
          console.log(JSON.stringify(opts.groupByList
            ? { schema_version: 1, groups: service.groupedTasks(filter) }
            : { schema_version: 1, tasks }, null, 2));
          return;
        }
        console.log(taskListMarkdown(tasks));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('lists')
    .description('list named task lists')
    .option('--json', 'JSON output')
    .action(async (opts: { configuration?: string; json?: boolean }) => {
      try {
        const service = taskRoomService(opts.configuration);
        const lists = service.listTaskLists();
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, lists }, null, 2)); return; }
        console.log(renderMarkdownList({ icon: '📚', title: 'Task lists', empty: 'No task lists found.',
          records: lists.map(list => `${markdownCode(list.name)}${list.built_in ? ' — built-in' : ''}`) }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('list-create <name>')
    .description('create a named task list; its mission keys read <PREFIX>-1, <PREFIX>-2, ...')
    .option('--prefix <prefix>', 'mission key prefix: 1-6 Latin letters or digits starting with a letter (default: suggested from the name)')
    .option('--json', 'JSON output')
    .action(async (name: string, opts: { json?: boolean; prefix?: string }) => {
      try {
        const list = await taskRoomService().createTaskList({ actor: { kind: 'local_control', surface: 'cli' }, name, prefix: opts.prefix });
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, list }, null, 2)); return; }
        console.log(renderMarkdownResult({ icon: '📚', title: 'Task list created', fields: [{ label: 'Name', value: list.name },
          { label: 'Prefix', value: list.prefix ?? '', kind: 'code' }] }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('migrate-keys')
    .description('assign mission keys and frozen agent names to tasks created before mission keys (idempotent)')
    .option('--json', 'JSON output')
    .action(async (opts: { json?: boolean }) => {
      try {
        await taskRoomService().prepareMissionKeys();
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, migrated: true }, null, 2)); return; }
        console.log(renderMarkdownResult({ icon: '🔑', title: 'Mission keys are up to date', fields: [] }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('list-prefix <name> <prefix>')
    .description('change the prefix for new mission keys of a list; issued keys never change')
    .option('--json', 'JSON output')
    .action(async (name: string, prefix: string, opts: { json?: boolean }) => {
      try {
        const list = await taskRoomService().setTaskListPrefix({ actor: { kind: 'local_control', surface: 'cli' }, name, prefix });
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, list }, null, 2)); return; }
        console.log(renderMarkdownResult({ icon: '📚', title: 'Task list prefix changed', fields: [{ label: 'Name', value: list.name },
          { label: 'Prefix', value: list.prefix ?? '', kind: 'code' }] }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('list-rename <name> <new-name>')
    .description('rename a named task list')
    .option('--json', 'JSON output')
    .action(async (name: string, newName: string, opts: { json?: boolean }) => {
      try {
        const list = await taskRoomService().renameTaskList({ actor: { kind: 'local_control', surface: 'cli' }, name, newName });
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, list }, null, 2)); return; }
        console.log(renderMarkdownResult({ icon: '📚', title: 'Task list renamed', fields: [{ label: 'Name', value: list.name }] }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('list-delete <name>')
    .description('delete a task list; non-empty lists require --move-to')
    .option('--move-to <name>', 'destination for assigned tasks')
    .option('--json', 'JSON output')
    .action(async (name: string, opts: { moveTo?: string; json?: boolean }) => {
      try {
        const result = await taskRoomService().deleteTaskList({ actor: { kind: 'local_control', surface: 'cli' }, name, destination: opts.moveTo });
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, ...result }, null, 2)); return; }
        console.log(renderMarkdownResult({ icon: '🗑️', title: 'Task list deleted', fields: [{ label: 'Name', value: result.deleted.name }, { label: 'Tasks moved', value: String(result.moved) }] }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('move <id>')
    .description('move a task to another list without changing its lifecycle')
    .requiredOption('--list <name>', 'destination task list')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { list: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const task = await taskRoomService().moveTask({ actor: { kind: 'local_control', surface: 'cli' }, taskId: id, list: opts.list });
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task }, null, 2)); return; }
        console.log(taskActionMarkdown('Task moved', task));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('show <id>'))
    .description('show task details')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { json?: boolean; configuration?: string }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const service = taskRoomService(opts.configuration);
        const { task: t, orchestration: room } = service.getTask(id);
        const readiness = t.state === 'active' && t.deletion?.status !== 'pending'
          ? await service.observeTaskReadiness(id) : undefined;
        if (opts.json) {
          console.log(JSON.stringify({
            schema_version: 1, task: t, orchestration: room ?? null,
            ...(readiness ? { readiness } : {}),
          }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '📋', title: 'Task details',
          fields: [
            ...(t.key ? [{ label: 'Key', value: t.key, kind: 'code' as const }] : []),
            { label: 'ID', value: t.task_id, kind: 'code' },
            { label: 'Title', value: t.title },
            { label: 'Status', value: taskStatus(t.state), kind: 'markdown' },
            ...(t.deletion?.status === 'pending' ? [
              { label: 'Deletion', value: 'Pending — cleanup is not complete' },
              ...(t.deletion.error ? [{ label: 'Cleanup error', value: t.deletion.error }] : []),
              { label: 'Retry', value: `ours-fleet task delete ${t.task_id} ${t.task_id}`, kind: 'code' as const },
            ] : []),
            ...(readiness ? [{ label: 'Readiness', value: readiness.state },
              ...('reason' in readiness ? [{ label: 'Reason', value: readiness.reason }] : [])] : []),
            ...(t.blocked ? [{ label: 'Blocked', value: t.blocked.reason }] : []),
            ...(t.template ? [{ label: 'Template', value: `${t.template.name}@${t.template.version}`, kind: 'code' as const }] : []),
            ...(t.room_id ? [{ label: 'Room', value: t.room_id, kind: 'code' as const }] : []),
            ...(t.room_identity_cid ? [{ label: 'Room CID', value: t.room_identity_cid, kind: 'code' as const }] : []),
            { label: 'Origin', value: t.origin.type },
            { label: 'Created', value: t.created_at, kind: 'code' },
            ...(t.started_at ? [{ label: 'Started', value: t.started_at, kind: 'code' as const }] : []),
            ...(t.ended_at ? [{ label: 'Ended', value: t.ended_at, kind: 'code' as const }] : []),
            ...(t.outcome ? [{ label: 'Outcome', value: t.outcome.summary, multiline: true }] : []),
          ],
          sections: [
            ...(t.member_roles.length ? [{
              heading: 'Members', markdownItems: t.member_roles.map(m =>
                `${markdownCode(m.name)} — ${markdownProse(m.cowork_role)} — ${markdownCode(m.identity_cid)}`
                + seatConfigurationSuffix(room?.member_seats
                  .find(seat => seat.role_name === m.name)?.launch?.presentation)),
            }] : []),
            ...(room ? roomStartupSections(room) : []),
          ],
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('recover-members <id>'))
    .description('resume proven stopped task members in-place; never create identities or replay invites')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const { recoverTaskMembers } = await import('./recovery.js');
        const task = getTask(id), cfg = loadConfig(opts.configuration);
        const members = await recoverTaskMembers({ taskId: id, binPath: getBinPath(),
          cowork: task.layout ? undefined : createCoworkAdapter({ configPath: cfg.rooms?.cowork?.config }) });
        if (opts.json) console.log(JSON.stringify({ schema_version: 1, task_id: id, members }, null, 2));
        else for (const member of members) console.log(`${member.name}: ${member.status}`);
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('start <id>'))
    .description('idempotently select a plan, provision, and start a task')
    .option('--template <name>', 'room template')
    .option('--anonymous', 'create an anonymous Cowork room')
    .option('--no-anonymous', 'explicitly disable template anonymous mode')
    .option('--confirm-members <code>', 'accept the displayed room member selection')
    .option('--members-file <path>', 'typed YAML member overrides')
    .option('--member <slot>', 'begin a typed member override block')
    .option('--agent-template <id>', 'Agent Template for current member')
    .option('--brain <id>', 'Brain preset for current member')
    .option('--role <id>', 'Role preset for current member')
    .option('--approval <mode>', 'approval for current member')
    .option('--filesystem <mode>', 'filesystem for current member')
    .option('--cwd <path>', 'working directory for current member')
    .option('--model <id>', 'model for current member')
    .option('--effort <level>', 'reasoning effort for current member')
    .option('--loops-file <path>', 'owner-only loops: YAML for current member')
    .option('--no-loops', 'disable loops for current member')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean; template?: string; membersFile?: string }, command: Command) => {
      id = cliTaskRef(id, opts.json);
      try {
        const service = taskRoomService(opts.configuration);
        const t = await service.startTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id,
          template: opts.template, members: cliMemberOverrides(opts.membersFile, commandArgv(command)),
          memberReview: { confirmation: command.opts().confirmMembers },
          anonymous: cliAnonymousOverride(commandArgv(command)),
        });
        const provisioning = service.taskProvisioningOutcome(t.task_id);
        if (provisioning.kind === 'in_progress' && !provisioning.next_action)
          await continueProvisioningInBackground(t.task_id, opts.configuration);
        recordTaskProvisioningOutcome(provisioning);
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, task: t, provisioning }, null, 2)); return;
        }
        console.log(provisioningMarkdown(provisioning));
      } catch (e) {
        if (e instanceof TaskRoomApplicationError && e.code === 'task_template_drift')
          e = taskRoomPublicError('task_template_drift', {
            template: getTask(id).template
              ? `${getTask(id).template!.name}@${getTask(id).template!.version}` : undefined,
          });
        if (opts.json) die(e); dieTaskRoom(e);
      }
    });

  taskCmd.command('block <id>')
    .description('mark a task as blocked')
    .requiredOption('--reason <reason>', 'blocking reason')
    .option('--json', 'JSON output')
    .action((id: string, opts: { reason: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const previous = getTask(id).state;
        const t = taskRoomService().blockTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id, reason: opts.reason,
        });
        auditTask('block', t, previous);
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2)); return; }
        console.log(taskActionMarkdown('Task blocked', t, [{ label: 'Reason', value: opts.reason }]));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('unblock <id>')
    .description('unblock a task')
    .option('--json', 'JSON output')
    .action((id: string, opts: { json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const prior = getTask(id);
        const previous = prior.state;
        const t = taskRoomService().unblockTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id,
        });
        auditTask('unblock', t, previous, t.state, prior.blocked?.at);
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2)); return; }
        console.log(taskActionMarkdown('Task unblocked', t));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('review <id>')
    .description('move a task to review')
    .option('--json', 'JSON output')
    .action((id: string, opts: { json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const previous = getTask(id).state;
        const t = taskRoomService().reviewTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id,
        });
        auditTask('review', t, previous);
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2)); return; }
        console.log(taskActionMarkdown('Task ready for review', t));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('progress <id>')
    .description('read the task Progress log, or append one significant milestone with --text')
    .option('--text <text>', 'milestone text to append, kept exactly as written')
    .option('--text-file <path>', 'milestone text to append, from a file')
    .option('--request-key <key>', 'retry key: repeating the same key and text returns the original entry')
    .option('--json', 'JSON output')
    .action((id: string, opts: { text?: string; textFile?: string; requestKey?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        if (opts.text !== undefined && opts.textFile !== undefined) throw new Error('use --text or --text-file, not both');
        const text = opts.textFile !== undefined ? readFileSync(opts.textFile, 'utf8') : opts.text;
        if (text === undefined) {
          if (opts.requestKey !== undefined) throw new Error('--request-key applies only when appending');
          const progress = listTaskProgress(id).map(publicProgressEntry);
          if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task_id: id, progress }, null, 2)); return; }
          console.log(progress.length ? progress.map(entry => `- ${entry.at} — ${contributionAuthorLabel(entry.author)}\n\n${entry.text}\n`).join('\n')
            : `Task ${id} has no progress entries.`);
          return;
        }
        const result = appendTaskProgress(id, { text, requestKey: opts.requestKey, author: cliContributionAuthor(id) });
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task_id: id, entry: publicProgressEntry(result.entry), replayed: result.replayed }, null, 2)); return; }
        console.log(result.replayed ? `Progress entry ${result.entry.id} was already recorded.` : `Progress entry ${result.entry.id} added to task ${id}.`);
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  taskCmd.command('review-package <id>')
    .description('show or prepare the task To review package (Markdown and retained files)')
    .option('--markdown <text>', 'replace the review Markdown')
    .option('--markdown-file <path>', 'replace the review Markdown from a file')
    .option('--attach <path>', 'retain a file from the task workspace in the package (repeatable)', (value: string, all: string[]) => [...all, value], [] as string[])
    .option('--detach <artifact-id>', 'remove a file from the package (repeatable)', (value: string, all: string[]) => [...all, value], [] as string[])
    .option('--request-key <key>', 'retry key for a single --attach: repeating it with the same file returns the original artifact')
    .option('--clear', 'remove the resolved request: all Markdown and files, replaced by --markdown[-file] if given (needs --expected-revision)')
    .option('--expected-revision <n>', 'package revision you last read; --clear is refused if it changed since')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { markdown?: string; markdownFile?: string; attach: string[]; detach: string[]; requestKey?: string; clear?: boolean; expectedRevision?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        if (opts.markdown !== undefined && opts.markdownFile !== undefined) throw new Error('use --markdown or --markdown-file, not both');
        if (opts.requestKey !== undefined && opts.attach.length !== 1) throw new Error('--request-key needs exactly one --attach');
        if (!!opts.clear !== (opts.expectedRevision !== undefined)) throw new TaskReviewError('invalid_request', '--clear and --expected-revision go together');
        if (opts.clear && opts.detach.length) throw new TaskReviewError('invalid_request', '--clear already removes every file; drop --detach');
        if (opts.clear && opts.attach.length)
          throw new TaskReviewError('invalid_request', '--clear cannot attach in the same call; attach the next request\'s files after reading the package again');
        const expectedRevision = opts.expectedRevision !== undefined ? Number(opts.expectedRevision) : undefined;
        if (expectedRevision !== undefined && (!/^\d+$/.test(opts.expectedRevision!) || !Number.isSafeInteger(expectedRevision)))
          throw new TaskReviewError('invalid_request', '--expected-revision must be a non-negative integer');
        const markdown = opts.markdownFile !== undefined ? readFileSync(opts.markdownFile, 'utf8') : opts.markdown;
        const author = markdown !== undefined || opts.attach.length || opts.detach.length || opts.clear ? cliContributionAuthor(id) : undefined;
        const attached = [];
        // A clear with Markdown replaces the request in one fenced change; nothing can land in between.
        if (opts.clear) clearTaskReview(id, { expectedRevision: expectedRevision!, author: author!, markdown });
        else if (markdown !== undefined)
          setTaskReviewMarkdown(id, { markdown, expectedMarkdown: getTaskReview(id)?.markdown ?? '', author: author! });
        for (const artifactId of opts.detach) detachTaskReviewArtifact(id, artifactId, { author: author! });
        for (const path of opts.attach) {
          const source = await openTaskWorkspaceFile(getTask(id), path);
          attached.push(await attachTaskReviewArtifact(id, { name: source.name, source, author: author!, requestKey: opts.requestKey }));
        }
        const review = getTaskReview(id);
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task_id: id, review: review ? publicReview(review) : null }, null, 2)); return; }
        if (!review) { console.log(`Task ${id} has no To review package yet.`); return; }
        const files = review.artifacts.map(artifact => `- \`${artifact.id}\` ${artifact.name} (${artifact.mime}, ${artifact.size} bytes)`).join('\n');
        console.log(`## To review — task ${id} (revision ${reviewRevision(review)})\n\n${review.markdown || '_No review Markdown yet._'}\n\n### Files\n\n${files || '_No files._'}`
          + (attached.some(item => item.replayed) ? '\n\n(The attached file was already recorded.)' : ''));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('done <id>'))
    .description('complete a task')
    .option('--summary <text>', 'completion summary')
    .option('--summary-file <path>', 'completion summary from file')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; summary?: string; summaryFile?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const previous = getTask(id).state;
        let summary = opts.summary;
        if (opts.summaryFile) summary = readFileSync(opts.summaryFile, 'utf8');
        const outcome = summary ? { summary } : undefined;
        const plan = await taskRoomService(opts.configuration).completeTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id, outcome,
        });
        if (plan.task.terminal_intent?.status === 'pending') auditTask('settling', plan.task,
          previous, previous, plan.task.terminal_intent.accepted_at);
        const settled = plan.settlementRequired
          ? await launchTaskSettleWorker(id, `ours-fleet task done ${id}`, opts.configuration)
          : { task: plan.task, timedOut: false };
        const t = settled.task;
        auditTask('done', t, previous);
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2)); return; }
        if (settled.timedOut) {
          console.log(renderMarkdownFailure({
            kind: 'pending', subject: `task done ${id}`,
            detail: 'The completion request was accepted and is still being settled.',
            action: `Re-run ours-fleet task done ${id}.`,
          }));
          return;
        }
        console.log(taskActionMarkdown('Task completed', t,
          t.outcome ? [{ label: 'Summary', value: t.outcome.summary, multiline: true }] : []));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('cancel <id> <confirm-id>'))
    .description('cancel a task (requires ID twice for confirmation)')
    .option('--json', 'JSON output')
    .action(async (id: string, confirmId: string, opts: { configuration?: string; json?: boolean }) => {
      try {
        if (id !== confirmId)
          throw taskRoomPublicError('task_confirmation_mismatch');
        id = resolveTaskRef(id);
        const previous = getTask(id).state;
        const plan = await taskRoomService(opts.configuration).cancelTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id,
        });
        if (plan.task.terminal_intent?.status === 'pending') auditTask('settling', plan.task,
          previous, previous, plan.task.terminal_intent.accepted_at);
        const settled = plan.settlementRequired
          ? await launchTaskSettleWorker(id, `ours-fleet task cancel ${id} ${id}`, opts.configuration)
          : { task: plan.task, timedOut: false };
        const t = settled.task;
        auditTask('cancel', t, previous);
        if (opts.json) { console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2)); return; }
        if (settled.timedOut) {
          console.log(renderMarkdownFailure({
            kind: 'pending', subject: `task cancel ${id} ${id}`,
            detail: 'The cancellation request was accepted and is still being settled.',
            action: `Re-run ours-fleet task cancel ${id} ${id}.`,
          }));
          return;
        }
        console.log(taskActionMarkdown('Task cancelled', t));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('delete <id> <confirm-id>'))
    .description('permanently delete a task in any lifecycle state (requires ID twice for confirmation)')
    .option('--json', 'JSON output')
    .action(async (id: string, confirmId: string, opts: { configuration?: string; json?: boolean }) => {
      try {
        if (id !== confirmId) throw taskRoomPublicError('task_confirmation_mismatch');
        // A deleted key still maps to its canonical ID, so a repeated delete stays idempotent.
        id = resolveTaskRef(id, { allowDeleted: true });
        const accepted = await taskRoomService(opts.configuration).requestTaskDeletion({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id,
        });
        if (accepted.status === 'already_absent') {
          if (opts.json) {
            console.log(JSON.stringify({
              schema_version: 1, task_id: id, deleted: false, already_absent: true,
            }, null, 2));
            return;
          }
          console.log(renderMarkdownResult({
            icon: '🗑️', title: 'Task already absent',
            fields: [{ label: 'ID', value: id, kind: 'code' }],
          }));
          return;
        }
        const settled = await launchTaskDeleteWorker(id, opts.configuration);
        if (opts.json) {
          console.log(JSON.stringify({
            schema_version: 1, task_id: id, accepted: true,
            deleted: settled.deleted, pending: settled.timedOut,
          }, null, 2));
          return;
        }
        if (!settled.deleted) {
          console.log(renderMarkdownFailure({
            kind: 'pending', subject: `task delete ${id} ${id}`,
            detail: 'The deletion was accepted and cleanup is still settling.',
            action: `Re-run ours-fleet task delete ${id} ${id}.`,
          }));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🗑️', title: 'Task deleted',
          fields: [{ label: 'ID', value: id, kind: 'code' }],
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('remove-files <id>'))
    .description("remove a Done task's working folder; the task, Progress, To review files and chat history stay")
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const outcome = await taskRoomService(opts.configuration).removeTaskWorkingFiles({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id,
        });
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, task: outcome.task, result: outcome.result, mentions: outcome.mentions }, null, 2));
          return;
        }
        const title = outcome.result === 'removed' ? 'Working files removed'
          : outcome.result === 'already_missing' ? 'Working folder was already missing' : 'Working files already removed';
        console.log(taskActionMarkdown(title, outcome.task, outcome.mentions.length
          ? [{ label: 'Paths no longer resolve in', value: outcome.mentions.join(', ') }] : []));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('_settle <id>', { hidden: true }))
    .description('internal: settle a previously accepted task terminal intent')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const app = taskRoomService(opts.configuration);
        const t = await app.settleTask({
          actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id,
        });
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2));
          return;
        }
        console.log(taskActionMarkdown('Task terminal action settled', t));
      } catch (e) {
        await taskRoomService(opts.configuration).recordSettlementError({
          actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id,
          error: errorText(e), recoveryHint: `External settle worker failed. Retry the originating task terminal command.`,
        }).catch(() => {});
        if (opts.json) die(e);
        dieTaskRoom(e);
      }
    });

  cOpt(taskCmd.command('_provision <id>', { hidden: true }))
    .description('internal: continue an accepted room-provisioning operation')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        await withFileLock(taskProvisioningWorkerLockPath(id), async () => {
          const app = taskRoomService(opts.configuration);
          for (;;) {
            const before = app.taskProvisioningOutcome(id);
            if (before.kind !== 'in_progress' || before.next_action) {
              await presentDetachedProvisioningOutcome(before);
              return;
            }
            await app.continueTaskProvisioning({
              actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id,
            });
            const outcome = app.taskProvisioningOutcome(id);
            if (outcome.kind !== 'in_progress') {
              await presentDetachedProvisioningOutcome(outcome);
              return;
            }
            if (outcome.next_action) return;
            await sleep(1_000);
          }
        }, {}, 10 * 60_000);
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('_layout <id> <operation> [room]', { hidden: true }))
    .description('internal: run an accepted layout operation (start, open, close-room, close)')
    .option('--json', 'JSON output')
    .option('--operation-id <id>', 'accepted operation ID; status updates apply only while it is current')
    .action(async (id: string, operation: string, room: string | undefined, opts: { configuration?: string; json?: boolean; operationId?: string }) => {
      id = cliTaskRef(id, opts.json);
      try {
        if (!['start', 'open', 'close-room', 'close'].includes(operation)) throw new Error(`unknown layout operation: ${operation}`);
        const view = await taskRoomService(opts.configuration).runTaskLayoutOperation({
          actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id,
          operation: operation as 'start' | 'open' | 'close-room' | 'close', room, operationId: opts.operationId,
        });
        console.log(JSON.stringify({ schema_version: 1, layout: view }, null, 2));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(taskCmd.command('_settle_delete <id>', { hidden: true }))
    .description('internal: settle a previously accepted task deletion')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const app = taskRoomService(opts.configuration);
        const result = await app.settleTaskDeletion({
          actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id,
        });
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, ...result }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🗑️', title: result.deleted ? 'Task deletion settled' : 'Task already absent',
          fields: [{ label: 'ID', value: id, kind: 'code' }],
        }));
      } catch (e) {
        await taskRoomService(opts.configuration).recordDeletionError({
          actor: { kind: 'internal_worker', surface: 'cli' }, taskId: id,
          error: errorText(e),
          recoveryHint: `External delete worker failed. Retry task delete ${id} ${id}.`,
        }).catch(() => {});
        if (opts.json) die(e);
        dieTaskRoom(e);
      }
    });

  cOpt(taskCmd.command('work <id>'))
    .description('deprecated alias for task start')
    .option('--template <name>', 'room template')
    .option('--anonymous', 'create an anonymous Cowork room')
    .option('--no-anonymous', 'explicitly disable template anonymous mode')
    .option('--confirm-members <code>', 'accept the displayed room member selection')
    .option('--members-file <path>', 'typed YAML member overrides')
    .option('--member <slot>', 'begin a typed member override block')
    .option('--agent-template <id>', 'Agent Template for current member')
    .option('--brain <id>', 'Brain preset for current member')
    .option('--role <id>', 'Role preset for current member')
    .option('--approval <mode>', 'approval for current member')
    .option('--filesystem <mode>', 'filesystem for current member')
    .option('--cwd <path>', 'working directory for current member')
    .option('--model <id>', 'model for current member')
    .option('--effort <level>', 'reasoning effort for current member')
    .option('--loops-file <path>', 'owner-only loops: YAML for current member')
    .option('--no-loops', 'disable loops for current member')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; template?: string; json?: boolean; membersFile?: string }, command: Command) => {
      id = cliTaskRef(id, opts.json);
      try {
        const previous = getTask(id).state;
        console.error('warning: `fleet task work` is deprecated; use `fleet task start`');
        const result = await taskRoomService(opts.configuration).ensureTaskWork({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id, template: opts.template,
          members: cliMemberOverrides(opts.membersFile, commandArgv(command)),
          memberReview: { confirmation: command.opts().confirmMembers },
          anonymous: cliAnonymousOverride(commandArgv(command)),
        });
        const t = result.task;
        auditTask('work', t, previous);
        if (result.status === 'already_active') {
          if (opts.json) {
            console.log(JSON.stringify({ schema_version: 1, task: t, status: 'already_active' }, null, 2));
            return;
          }
          console.log(taskActionMarkdown('Task already active', t,
            t.room_id ? [{ label: 'Room', value: t.room_id, kind: 'code' }] : []));
          return;
        }
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🛠️', title: 'Task work ready',
          fields: [
            { label: 'ID', value: t.task_id, kind: 'code' },
            { label: 'Status', value: taskStatus(t.state), kind: 'markdown' },
            ...(t.template ? [{ label: 'Template', value: `${t.template.name}@${t.template.version}`, kind: 'code' as const }] : []),
            ...(t.room_id ? [{ label: 'Room', value: t.room_id, kind: 'code' as const }] : []),
          ],
          sections: t.member_roles.length ? [{ heading: 'Agents', markdownItems: t.member_roles.map(m =>
            `${markdownCode(m.name)} — ${markdownProse(m.cowork_role)}`) }] : [],
        }));
      } catch (e) {
        if (e instanceof TaskRoomApplicationError)
          e = taskRoomPublicError(e.code as TaskRoomPublicErrorCode, e.fields);
        if (opts.json) die(e); dieTaskRoom(e);
      }
    });

  cOpt(taskCmd.command('finish <id>'))
    .description('finish a task: transition to done and close its room')
    .option('--summary <text>', 'completion summary')
    .option('--summary-file <path>', 'completion summary from file')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; summary?: string; summaryFile?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const previous = getTask(id).state;
        let summary = opts.summary;
        if (opts.summaryFile) summary = readFileSync(opts.summaryFile, 'utf8');
        const outcome = summary ? { summary } : undefined;

        const plan = await taskRoomService(opts.configuration).finishTask({
          actor: { kind: 'local_control', surface: 'cli' }, taskId: id, outcome,
        });
        if (plan.task.terminal_intent?.status === 'pending') auditTask('settling', plan.task,
          previous, previous, plan.task.terminal_intent.accepted_at);
        const settled = plan.settlementRequired
          ? await launchTaskSettleWorker(id, `ours-fleet task finish ${id}`, opts.configuration)
          : { task: plan.task, timedOut: false };
        const t = settled.task;
        auditTask('finish', t, previous);

        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, task: t }, null, 2));
          return;
        }
        if (settled.timedOut) {
          console.log(renderMarkdownFailure({
            kind: 'pending', subject: `task finish ${id}`,
            detail: 'The finish request was accepted and is still being settled.',
            action: `Re-run ours-fleet task finish ${id}.`,
          }));
          return;
        }
        console.log(taskActionMarkdown('Task finished', t,
          t.outcome ? [{ label: 'Summary', value: t.outcome.summary, multiline: true }] : []));
      } catch (e) {
        if (e instanceof TaskRoomApplicationError)
          e = taskRoomPublicError(e.code as TaskRoomPublicErrorCode, e.fields);
        if (opts.json) die(e); dieTaskRoom(e);
      }
    });
}

export function registerRoomCommands(parent: Command, cOpt: (cmd: Command) => Command): void {
  const roomCmd = parent.command('room').description('room orchestration operations');

  cOpt(roomCmd.command('create'))
    .description('create a standalone room')
    .requiredOption('--name <name>', 'room name')
    .option('--template <name>', 'room template')
    .option('--anonymous', 'create an anonymous Cowork room')
    .option('--no-anonymous', 'explicitly disable template anonymous mode')
    .option('--goal <text>', 'room goal')
    .option('--brief <text>', 'room briefing')
    .option('--brief-file <path>', 'room briefing from file')
    .option('--confirm-members <code>', 'accept the displayed room member selection')
    .option('--members-file <path>', 'typed YAML member overrides')
    .option('--member <slot>', 'begin a typed member override block')
    .option('--agent-template <id>', 'Agent Template for current member')
    .option('--brain <id>', 'Brain preset for current member')
    .option('--role <id>', 'Role preset for current member')
    .option('--approval <mode>', 'approval for current member')
    .option('--filesystem <mode>', 'filesystem for current member')
    .option('--cwd <path>', 'working directory for current member')
    .option('--model <id>', 'model for current member')
    .option('--effort <level>', 'reasoning effort for current member')
    .option('--loops-file <path>', 'owner-only loops: YAML for current member')
    .option('--no-loops', 'disable loops for current member')
    .option('--json', 'JSON output')
    .action(async (opts: {
      configuration?: string; name: string; template?: string;
      goal?: string; brief?: string; briefFile?: string; json?: boolean; membersFile?: string;
    }, command: Command) => {
      try {
        const record = await taskRoomService(opts.configuration).createRoom({
          actor: { kind: 'local_control', surface: 'cli' }, name: opts.name,
          template: opts.template, goal: opts.goal, brief: opts.brief, briefFile: opts.briefFile,
          members: cliMemberOverrides(opts.membersFile, commandArgv(command)),
          memberReview: { confirmation: command.opts().confirmMembers },
          anonymous: cliAnonymousOverride(commandArgv(command)),
        });

        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, room: record }, null, 2));
          return;
        }
        console.log(roomActionMarkdown('Room created', record, [
          { label: 'Name', value: record.room_name },
          ...(record.template_snapshot ? [{ label: 'Template', value: `${record.template_snapshot.name}@${record.template_snapshot.version}`, kind: 'code' as const }] : []),
        ]));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(roomCmd.command('list'))
    .description('list rooms')
    .option('--state <state>', 'filter live rooms by state (active|provisioning|all)')
    .option('--json', 'JSON output')
    .action(async (opts: { configuration?: string; state?: string; json?: boolean }) => {
      try {
        if (opts.state && !['active', 'provisioning', 'all'].includes(opts.state))
          throw taskRoomPublicError('room_filter');
        const stateFilter = opts.state === 'active' || opts.state === 'provisioning'
          ? opts.state : undefined;
        const rooms = await taskRoomService(opts.configuration).listRooms(
          stateFilter ? { state: stateFilter } : undefined);
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, rooms }, null, 2));
          return;
        }
        console.log(renderMarkdownList({
          icon: '🏠', title: 'Rooms', empty: 'No rooms found.',
          records: rooms.map(r =>
            `${roomStatus(r.state)} ${markdownCode(r.room_id)} — ${markdownProse(r.room_name)}`
            + (r.orchestration?.task_id ? ` — Task ${markdownCode(r.orchestration.task_id)}` : '')),
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(roomCmd.command('show <id>'))
    .description('show room details')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const { room: cowork, orchestration: r } =
          await taskRoomService(opts.configuration).getRoomDetail(id);
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, room: cowork, orchestration: r ?? null }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🏠', title: 'Room details',
          fields: [
            { label: 'ID', value: cowork.room_id, kind: 'code' },
            { label: 'Name', value: cowork.room_name },
            { label: 'Status', value: roomStatus(cowork.state), kind: 'markdown' },
            { label: 'Identity CID', value: cowork.identity_cid, kind: 'code' },
            ...(r?.task_id ? [{ label: 'Task', value: r.task_id, kind: 'code' as const }] : []),
            ...(r ? [{ label: 'Saga', value: `${r.saga.phase} (step ${r.saga.step_index})` }] : []),
            ...(r?.provisioning_detail ? [{ label: 'Detail', value: r.provisioning_detail }] : []),
            ...(r?.saga.error ? [{ label: 'Last error', value: 'Provisioning failure recorded; inspect role logs.' }] : []),
            ...(r ? [{ label: 'Tracked since', value: r.created_at, kind: 'code' as const }] : []),
          ],
          sections: [
            ...(cowork.seats.length ? [{
              heading: 'Members', markdownItems: cowork.seats.map(s =>
                `${markdownCode(s.identity_cid)} — ${markdownProse(s.role)} — ${markdownProse(s.seat_state)}`
                + seatConfigurationSuffix(r?.member_seats
                  .find(seat => seat.identity_cid === s.identity_cid)?.launch?.presentation)),
            }] : []),
            ...(r ? roomStartupSections(r) : []),
          ],
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(roomCmd.command('open <id>'))
    .description('open room in Cowork local console')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const { room, orchestration } = await taskRoomService(opts.configuration).getRoomDetail(id);
        const url = `http://localhost:4460/room/${id}`;
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, room_id: id, url, room_name: room.room_name }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🏠', title: 'Room console',
          fields: [
            { label: 'Room', value: id, kind: 'code' },
            { label: 'Name', value: room.room_name },
            { label: 'Local console', value: url, kind: 'code' },
          ],
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  cOpt(roomCmd.command('members <id>'))
    .description('show room members')
    .option('--json', 'JSON output')
    .action(async (id: string, opts: { configuration?: string; json?: boolean }) => {
      id = cliTaskRef(id, opts.json);
      try {
        const { orchestration: r, members } =
          await taskRoomService(opts.configuration).getRoomMembers(id);
        if (opts.json) {
          console.log(JSON.stringify({
            schema_version: 1,
            room_id: id,
            members,
            owner_seat_cid: r?.owner_seat_cid ?? null,
          }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '👥', title: 'Room members',
          fields: [
            { label: 'Room', value: id, kind: 'code' },
            ...(r ? [{ label: 'Name', value: r.room_name }] : []),
            ...(r?.owner_seat_cid ? [{ label: 'Owner', value: r.owner_seat_cid, kind: 'code' as const }] : []),
          ],
          sections: [{
            heading: 'Members',
            ...(members.length ? { markdownItems: members.map(s =>
              `${markdownCode(s.identity_cid)} — ${markdownProse(s.role)} — ${markdownProse(s.seat_state)}`
              + seatConfigurationSuffix(r?.member_seats
                .find(seat => seat.identity_cid === s.identity_cid)?.launch?.presentation)) }
              : { items: ['No members found.'] }),
          }],
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    });

  const deleteAction = async (
    id: string, confirmId: string,
    opts: { configuration?: string; json?: boolean },
  ): Promise<void> => {
      try {
        if (id !== confirmId) throw taskRoomPublicError('room_confirmation_mismatch');
        const previous = getRoomRecord(id);
        await taskRoomService(opts.configuration).requestRoomDeletion({
          actor: { kind: 'local_control', surface: 'cli' }, roomId: id,
        });
        const closing = getRoomRecord(id);
        const settled = await launchRoomDeleteWorker(id, opts.configuration);
        if (closing) auditRoom('delete', closing, closing.state,
          settled.deleted ? 'deleted' : 'closing');
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, room_id: id, deleted: settled.deleted }, null, 2));
          return;
        }
        if (settled.timedOut) {
          console.log(renderMarkdownFailure({
            kind: 'pending', subject: `room delete ${id} ${id}`,
            detail: 'The deletion request was accepted and is still being settled.',
            action: `Run ours-fleet room delete ${id} ${id} again.`,
          }));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🗑️', title: 'Room deleted',
          fields: [{ label: 'ID', value: id, kind: 'code' }],
        }));
      } catch (e) { if (opts.json) die(e); dieTaskRoom(e); }
    };

  cOpt(roomCmd.command('delete <id> <confirm-id>'))
    .description('delete a room (requires ID twice for confirmation)')
    .option('--json', 'JSON output')
    .action(deleteAction);

  cOpt(roomCmd.command('close <id> <confirm-id>'))
    .description('deprecated alias for room delete (requires ID twice for confirmation)')
    .option('--json', 'JSON output')
    .action(deleteAction);

  const internalDeleteAction = async (
    id: string, opts: { configuration?: string; json?: boolean },
  ): Promise<void> => {
      try {
        const app = taskRoomService(opts.configuration);
        const result = await app.settleRoomDeletion({
          actor: { kind: 'internal_worker', surface: 'cli' }, roomId: id,
        });
        if (opts.json) {
          console.log(JSON.stringify({ schema_version: 1, ...result }, null, 2));
          return;
        }
        console.log(renderMarkdownResult({
          icon: '🗑️', title: 'Room deleted',
          fields: [{ label: 'ID', value: id, kind: 'code' }],
        }));
      } catch (e) {
        await taskRoomService(opts.configuration).recordRoomSettlementError({
          actor: { kind: 'internal_worker', surface: 'cli' }, roomId: id, error: errorText(e),
          recoveryHint: `External delete worker failed. Retry room delete ${id} ${id}.`,
        }).catch(() => {});
        if (opts.json) die(e);
        dieTaskRoom(e);
      }
    };

  cOpt(roomCmd.command('_delete <id>', { hidden: true }))
    .description('internal: settle an accepted room deletion')
    .option('--json', 'JSON output')
    .action(internalDeleteAction);

  cOpt(roomCmd.command('_close <id>', { hidden: true }))
    .description('deprecated internal alias for room _delete')
    .option('--json', 'JSON output')
    .action(internalDeleteAction);
}

type SessionRows = (configuration?: string) => Promise<Array<{ role: import('../application/types.js').RoleRecord; status: { identityCid?: string } }>>;

/**
 * `session attach|detach`: the same primitive the App's settings picker and the Assistant use. A terminal, Claude app
 * or Ours session keeps its identity and history; only its seat in the mission room changes.
 */
export function registerSessionCommands(parent: Command, cOpt: (cmd: Command) => Command, rows: SessionRows): void {
  const sessionCmd = parent.command('session').description('attach a session to a mission, or detach it');
  const service = (configuration?: string) =>
    SessionManagement.associations(taskRoomService(configuration), () => rows(configuration));
  const report = (receipt: Omit<AssociationReceipt, 'hash'>, json?: boolean) => {
    if (json) { console.log(JSON.stringify({ schema_version: 1, receipt }, null, 2)); }
    else if (receipt.state === 'succeeded') {
      console.log(receipt.operation === 'attach'
        ? `${receipt.roleId} joined ${receipt.taskId}.` : `${receipt.roleId} detached from ${receipt.taskId}.`);
    } else {
      console.error(receipt.error?.message ?? 'The room did not confirm the change.');
      if (receipt.compensation === 'failed') console.error('Its seat could not be taken back yet; Fleet retries when the server starts.');
    }
    if (receipt.state !== 'succeeded') process.exit(1);
  };
  cOpt(sessionCmd.command('attach <session>'))
    .description('add a session to an active mission room (same identity; nothing is restarted)')
    .requiredOption('--mission <task>', 'mission key or task id')
    .option('--request-id <id>', 'idempotency key (default: generated)')
    .option('--json', 'JSON output')
    .action(async (session: string, opts: { mission: string; requestId?: string; json?: boolean; configuration?: string }) => {
      const taskId = cliTaskRef(opts.mission, opts.json);
      try {
        report(await service(opts.configuration).attach({ requestId: opts.requestId ?? randomRequestId(), roleId: session, taskId }), opts.json);
      } catch (e) { die(e); }
    });
  cOpt(sessionCmd.command('detach <session>'))
    .description('return a session from its mission to Sessions (it leaves the room; its messages stay)')
    .option('--request-id <id>', 'idempotency key (default: generated)')
    .option('--json', 'JSON output')
    .action(async (session: string, opts: { requestId?: string; json?: boolean; configuration?: string }) => {
      try {
        const link = readAssociation(session);
        if (!link) throw new Error(`${session} is not attached to a mission.`);
        report(await service(opts.configuration).detach({ requestId: opts.requestId ?? randomRequestId(), roleId: session, taskId: link.taskId }), opts.json);
      } catch (e) { die(e); }
    });
}

const randomRequestId = () => `cli-${randomUUID()}`;
