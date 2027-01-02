import { ROLE_NAME_RE } from '../config.js';
import { isMemberProblem, memberProblems, MemberRequestRejected } from './member-choice.js';
import { commandArguments, commandName } from '../session/command-arguments.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { verifiedTaskAuthor } from '../rooms-tasks/task-tools.js';
import { agentActor } from './agent-actor.js';
import { agentDir, stateRoot } from '../paths.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { digest } from '../assistant-chat/store.js';
import { verifiedChatBinding, priorAssistantWorkScope, type ChatBinding, type ManagedRuntime } from '../assistant-chat/binding.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';
import { ConfigurationPolicyError } from './configuration-policy.js';
import { FleetError, LaunchPrerequisiteError } from './errors.js';

import { privateActions } from './owner-private.js';
export const reads = [
  'setup.status',
  'config.get',
  'config.preview',
  'topology.get',
  'topology.preview',
  'telegram.get',
  'login.status',
  'contact.list',
  'privacy.get',
  'profiles',
  'devices',
  'help',
  'receipt',
  'agents',
  'choices',
  'agent.preview',
  'agent.removal',
  'agent.settings',
  'session.removed',
  'live.settings',
  'tasks',
  'task.get',
  'lists',
  'member.get',
  'member.preview',
  'session.linkStatus',
  'task.rooms',
  'list.suggest',
  'templates',
  'layouts',
  'layout.validate',
] as const;
export const writes = [
  'config.save',
  'topology.draft',
  'topology.promote',
  ...privateActions,
  'profile.check',
  'profile.probe',
  'profile.use',
  'profile.rename',
  'profile.delete',
  'device.revoke',
  'agent.create',
  'agent.start',
  'agent.stop',
  'agent.restart',
  'agent.fresh',
  'agent.cancelFresh',
  'agent.delete',
  'agent.save',
  'agent.rename',
  'agent.apply',
  'session.hide',
  'session.hideNative',
  'session.restore',
  'session.resume',
  'session.interrupt',
  'session.permission',
  'session.update',
  'session.command',
  'session.native',
  'live.change',
  'task.create',
  'task.edit',
  'task.move',
  'task.start',
  'task.block',
  'task.unblock',
  'task.review',
  'task.finish',
  'task.cancel',
  'task.delete',
  'task.files',
  'task.progress',
  'task.report',
  'member.add',
  'member.remove',
  'session.attach',
  'session.detach',
  'task.layout',
  'room.open',
  'room.close',
  'room.cleanup',
  'list.create',
  'list.prefix',
  'list.rename',
  'list.delete',
  'layout.save',
  'layout.delete',
] as const;
const requestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
  .describe('Required for every work change. Use a new ID for a new operation. Reuse an ID only for the identical retry.');
const request = z
  .object({
    source: z.string().max(256).optional().describe('Optional audit context only.'),
    requestId: requestId.optional(),
    action: z.enum([...reads, ...writes]),
    target: z.string().trim().min(1).max(256),
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type Operation = z.infer<typeof request>;
// The runtime supplies the actor. A work request cannot grant itself access
// to device, account, private chat or host administration operations.
export const workActions = [
  'help', 'receipt', 'privacy.get', 'privacy.change', 'choices', 'agent.preview', 'agent.create', 'tasks', 'task.get', 'task.rooms', 'lists', 'list.suggest',
  'templates', 'layouts', 'layout.validate', 'member.get', 'member.preview', 'session.linkStatus',
  'task.create', 'task.edit', 'task.move', 'task.start', 'task.block', 'task.unblock',
  'task.review', 'task.finish', 'task.cancel', 'task.delete', 'task.files', 'task.progress',
  'task.report', 'task.layout', 'room.open', 'room.close', 'room.cleanup', 'member.add', 'member.remove',
  'session.attach', 'session.detach',
] as const satisfies readonly Operation['action'][];
export function isWorkAction(action: string) {
  return (workActions as readonly string[]).includes(action);
}

// These are ordinary workspace operations for the verified permanent
// Assistant. Mission membership never confers workspace-wide powers.
const workspaceActions = new Set<Operation['action']>([
  'agents', 'agent.removal', 'agent.settings', 'live.settings',
  'agent.start', 'agent.stop', 'agent.restart', 'agent.fresh',
  'agent.cancelFresh', 'agent.delete', 'agent.save', 'agent.rename', 'agent.apply', 'live.change',
  'session.interrupt', 'session.command', 'session.update', 'session.resume', 'session.native',
  'session.removed', 'session.restore', 'session.hide', 'session.hideNative',
  'list.create', 'list.prefix', 'list.rename', 'list.delete', 'layout.save', 'layout.delete',
]);

export function isWorkspaceAction(action: string) {
  return isWorkAction(action) || workspaceActions.has(action as Operation['action']);
}

// Call only after authenticating the runtime or its supervisor's ticket.
export function workspaceAssistant(actor: {role: string; temporary: boolean; task: boolean}) {
  return actor.role === 'Assistant' && !actor.temporary && actor.task === false;
}

export function workActor(runtime: ManagedRuntime) {
  const { role, cid, generation } = agentActor(runtime);
  const temporary = runtime.dir === agentDir(role, true);
  if (runtime.assignment && !runtime.task) throw Error('forbidden');
  const workspaceOwner = workspaceAssistant({ role, temporary, task: runtime.task });
  return { role, cid, generation, temporary, workspaceOwner };
}

function creationRequest(params: Operation['params']) {
  return params.request as Partial<import('./role-creation-service.js').CreateRoleSessionRequest> | undefined;
}

// Selecting initial permissions belongs to creation. Changing an existing agent
// still requires the permanent, personally bound Assistant.
// Identity reuse and mixed configuration edits retain protected admission.
export function isAgentPermission({action, target, params}: Operation) {
  switch (action) {
    case 'agent.save': return Object.hasOwn(params, 'permissions');
    case 'live.settings': return params.pendingPermissions === true;
    case 'session.permission': return true;
    case 'live.change': return params.kind === 'permission';
    case 'session.native':
      return params.field === 'access';
    case 'config.preview':
    case 'config.save': {
      const changes = params.changes;
      return target !== 'tasks' && !!changes && typeof changes === 'object' &&
        Object.keys(changes).length === 1 && Object.hasOwn(changes, 'permissions');
    }
    default: return false;
  }
}

export function workRequest(input: Operation) {
  const { action, params } = input;
  // Recovery creates a new history and remains a private administrative operation.
  if (action === 'privacy.change' && params.action === 'recover') return false;
  if (action === 'receipt') return params.administration !== true;
  if (action === 'agent.create') {
    const r = creationRequest(params);
    return !r?.reuseExistingIdentityAcknowledged && !r?.unverifiedIdentityAcknowledged;
  }
  if (isWorkAction(action) || isAgentPermission(input)) return true;
  if (!workspaceActions.has(action)) return false;
  if (action === 'session.native') return params.field === 'model' || params.field === 'effort';
  return true;
}

export function canPerformWork(input: Operation, workspaceOwner: boolean) {
  return workRequest(input) && (workspaceOwner || isWorkAction(input.action));
}

const readOnly = (action: Operation['action']) => (reads as readonly string[]).includes(action);
const hasOperationId = (input: Operation) => readOnly(input.action) || !!input.requestId;
const missingId = { path: ['requestId'], message: 'A new requestId is required for each work change. Reuse it only for the same retry.' };
export const operation = request.refine(hasOperationId, { ...missingId });
// Publish the write ID requirement to JSON Schema clients as well.
export const assistantOperation = z.union([
  request.extend({ action: z.enum(writes), requestId }),
  request.extend({ action: z.enum(reads) }),
]);
export const workspaceOperation = z.union([
  request.extend({ action: z.enum(reads.filter(isWorkspaceAction)) }),
  request.extend({ action: z.enum(writes.filter(isWorkspaceAction)), requestId }),
]).refine(input => workRequest(input) && !isAgentPermission(input), 'Protected operation');
export const workOperation = z.union([
  request.extend({ action: z.enum(workActions.filter(readOnly)) }),
  request.extend({ action: z.enum(workActions.filter(action => !readOnly(action))), requestId }),
]).refine(workRequest, 'Protected operation');

export type Admission = {
  actor?: { role: string; temporary: boolean; task: boolean; assignedTaskId?: string; workspaceOwner?: boolean; personalScope?: string };
  input: Operation;
  scope: string;
  generation: number;
  cid: string;
  owner: string;
  canonicalTarget?: string;
};
const deny = (): never => {
  throw Error('forbidden');
};
// The supervisor proves the live App binding, independently of message delivery.
// Retain the administrative owner key so a prior receipt remains readable by ID.
export function appOwner(cid: string) {
  const devices = new WorkspaceDeviceStore();
  try { return digest([devices.workspaceId, cid, 'app']); }
  finally { devices.close(); }
}

function personalActor(b: ChatBinding) {
  const current = verifiedChatBinding(b.runtime);
  const actor = workActor(b.runtime);
  if (!actor.workspaceOwner || b.agentFence || !current || current.scope !== b.scope ||
      current.cid !== b.cid || actor.cid !== b.cid) return deny();
  return actor;
}

function workIdentity(workspaceId: string, role: string, temporary: boolean, cid: string, scope: string) {
  return { scope, owner: digest(['fleet-agent', workspaceId, scope, role, temporary, cid]) };
}

export function workScope(role: string, temporary: boolean, cid: string, workspaceOwner = false) {
  const devices = new WorkspaceDeviceStore();
  try {
    // Separate the workspace-wide role from the same identity assigned to a task.
    const scope = digest([workspaceOwner ? 'workspace-assistant' : 'workspace', devices.workspaceId]);
    return workIdentity(devices.workspaceId, role, temporary, cid, scope);
  } finally { devices.close(); }
}

// Older versions keyed work by chat scope when enabled, or ordinary workspace
// scope otherwise. Never use a caller-supplied scope or a private operation key.
function previousWorkOwners(a: Admission): string[] {
  if (!a.actor?.workspaceOwner || !workspaceAssistant(a.actor)) return [];
  const devices = new WorkspaceDeviceStore();
  try {
    const id = devices.workspaceId;
    const personal = priorAssistantWorkScope(a.cid);
    const scopes = [digest(['workspace', id]), ...(personal ? [personal] : [])];
    return scopes.map(scope => workIdentity(id, 'Assistant', false, a.cid, scope).owner);
  } finally { devices.close(); }
}

// Only the authenticated supervisor can mint a ticket. Redeem its nonce
// once over the current runtime's bridge, without forwarding credentials.
export class OwnerTickets {
  private readonly pending = new Map<string, () => Admission>();
  private reserve(input: Operation, verifyClaim: () => Admission) {
    if (Buffer.byteLength(JSON.stringify(input)) > 131072 || this.pending.size >= 8) deny();
    const nonce = randomBytes(32).toString('hex');
    const until = Date.now() + 5000;
    this.pending.set(nonce, () => {
      if (Date.now() > until) deny();
      return verifyClaim();
    });
    return nonce;
  }
  offerWork(runtime: ManagedRuntime, raw: z.input<typeof operation>) {
    const input = operation.parse(structuredClone(raw));
    const { role, cid, generation, temporary, workspaceOwner } = workActor(runtime);
    if (!canPerformWork(input, workspaceOwner)) return deny();
    const personal = isAgentPermission(input);
    const personalScope = personal || (workspaceOwner && input.action==='privacy.get')
      ? verifiedChatBinding(runtime)?.scope : undefined;
    if (personal && (!workspaceOwner || !personalScope)) return deny();
    const actor = { role, temporary, task: runtime.task, ...(workspaceOwner ? { workspaceOwner: true } : {}),
      ...(personalScope ? { personalScope } : {}) };
    return this.reserve(input, () => {
      const current = workActor(runtime);
      if (personal && verifiedChatBinding(runtime)?.scope !== personalScope) return deny();
      if (current.cid !== cid || current.generation !== generation || current.role !== role ||
          current.temporary !== temporary || runtime.task !== actor.task || current.workspaceOwner !== workspaceOwner)
        return deny();
      // A stale parent assignment must not prevent unrelated work. Grant
      // access only when the supervisor and task record still agree.
      const assignment = runtime.assignment;
      if (runtime.task && assignment?.role === role && assignment.identityCid === runtime.cid) {
        try {
          verifiedTaskAuthor(assignment);
          Object.assign(actor, { assignedTaskId: assignment.taskId });
        } catch { /* no current parent access */ }
      }
      return { input, actor, generation, cid, ...workScope(role, temporary, cid, workspaceOwner) };
    });
  }
  offer(b: ChatBinding, raw: z.input<typeof operation>) {
    const input = operation.parse(structuredClone(raw));
    const {cid,generation} = personalActor(b);
    if (workRequest(input)) return this.offerWork(b.runtime, input);
    const scope = b.scope, owner = appOwner(cid);
    return this.reserve(input, () => {
      const current = personalActor(b);
      if (current.cid !== cid || current.generation !== generation || scope !== b.scope || appOwner(cid) !== owner)
        return deny();
      return { input, scope, generation, cid, owner };
    });
  }
  take(nonce: string) {
    const claim = this.pending.get(nonce);
    this.pending.delete(nonce);
    return claim?.();
  }
  cancel(nonce: string) {
    this.pending.delete(nonce);
  }
}

export type Outcome = Record<string, unknown> & { state: string };
const file = (key: string) => join(stateRoot(), 'assistant-chat', 'operations', key + '.json');
function read(key: string, owner: string, previous: string[] = []) {
  if (!/^[a-f0-9]{64}$/.test(key)) return deny();
  try {
    const row = JSON.parse(readFileSync(file(key), 'utf8'));
    if ((row.owner !== owner && !previous.includes(row.owner)) || !row.result?.state) deny();
    return row as { hash: string; member?: { taskId: string }; result: Outcome; viewHash?: string };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
export function lookupStoredOperation(key: string, admission: Admission) {
  const row = read(key, admission.owner, previousWorkOwners(admission));
  return row && { result: row.result, member: row.member };
}
const workKey = (owner: string, a: Admission, requestId: string) =>
  digest([owner, a.actor ? 'work' : 'administration', requestId]);
/** Find the caller's own operation by the request ID it chose, or by the receipt it was given. */
export function findStoredOperation(id: string, admission: Admission) {
  for (const owner of [admission.owner, ...previousWorkOwners(admission)]) {
    const key = workKey(owner, admission, id);
    const row = read(key, owner);
    if (row) return { key, result: row.result, member: row.member };
  }
  const row = /^[a-f0-9]{64}$/.test(id) ? lookupStoredOperation(id, admission) : undefined;
  return row && { key: id, ...row };
}
export function lookupReceipt(key: string, owner: string) {
  return read(key, owner)?.result;
}
// Keep only identifiers and status. Never serialize input, exception, preview,
// private conversation or provider data in the journal.
export async function runOnce(
  a: Admission,
  work: (key: string, markChanged: () => void) => Promise<Outcome>,
): Promise<Outcome> {
  const { owner } = a;
  let input = a.input;
  if (!input.requestId) throw new FleetError('invalid_request', missingId.message);
  if (input.action === 'session.command' && typeof input.params.command === 'string') {
    const command = commandName(input.params.command);
    const { args } = input.params;
    const params: Operation['params'] = { ...input.params, command };
    if (typeof args === 'string' && args.length <= 2000) {
      const value = commandArguments(command, args);
      if (value) params.args = value;
      else delete params.args;
    }
    input = { ...input, params };
  }
  const target = a.canonicalTarget ?? input.target;
  // Source is audit metadata. Across turns and generations the exact action,
  // target and structured arguments must still match the original request.
  const hash = digest({
    action: input.action,
    target,
    params: {
      ...input.params,
      ...(input.params.confirmation === input.target ? { confirmation: target } : {}),
    },
  });

  const key = workKey(owner, a, input.requestId!);
  const member = ['member.add', 'member.remove'].includes(input.action) ? { taskId: target } : undefined;
  const write = (result: Outcome, viewHash?: string) =>
    replaceFileAtomically(
      file(key),
      JSON.stringify({ owner, hash, result, viewHash, member }),
      0o600,
      {},
      { durable: true },
    );
  const prior = withSynchronousFileLock(file(key) + '.lock', () => {
    let existing = read(key, owner);
    for (const previous of previousWorkOwners(a)) {
      const row = read(digest([previous, 'work', input.requestId]), previous);
      if (!row) continue;
      if (row.hash !== hash || (existing && existing.result.state !== 'rejected' && row.result.state !== 'rejected'))
        throw new FleetError('idempotency_conflict', 'conflict');
      if (!existing || existing.result.state === 'rejected') existing = row;
    }
    if (existing && existing.hash !== hash)
      throw new FleetError('idempotency_conflict', 'conflict');
    if (existing && existing.result.state !== 'rejected') {
      return existing;
    }
    write({ receipt: key, state: 'uncertain' });
  });
  if (prior) {
    // Revalidate the live scope on replay. A prior receipt can never be
    // used to read changed content or to repeat a mutation.
    if (input.action !== 'chat.inspect' || !prior.viewHash) return prior.result;
    const current = await work(key, deny);
    if (digest(current) !== prior.viewHash)
      throw new FleetError('stale_state', 'The inspected range has changed');
    return { ...prior.result, ...current };
  }
  let result: Outcome;
  let changed = false;
  let privateView: Outcome | undefined;
  try {
    const value = await work(key, () => {
      changed = true;
    });
    result = { receipt: key, state: value.state };
    // Keep only the normalized timing, never the permission value or menu.
    if (input.action === 'live.change' && value.state === 'succeeded' &&
        (value.effect === 'immediate' || value.effect === 'next_turn'))
      result.effect = value.effect;
    if (input.action === 'chat.inspect') privateView = value;
    if (input.action === 'privacy.change') {
      if (value.application) result.application = value.application;
      if (value.conversation) result.conversation = value.conversation;
    }
    if (input.action === 'agent.delete' && Array.isArray(value.dependents) &&
        value.dependents.every(id => typeof id === 'string' && ROLE_NAME_RE.test(id)))
      result.dependents = value.dependents;
    for (const field of [
      'actionId',
      'taskId',
      'requestId',
      'version',
      'code',
      'reason',
      'revision',
      'roleId',
      'pending',
      'deleted',
      'already_absent',
      'restorable',
      'ownerQuestion',
      'ownerQuestionOutcome',
    ])
      if (['string', 'number', 'boolean'].includes(typeof value[field]))
        result[field] = value[field];
  } catch (e) {
    const failure = ownerFailure(changed ? undefined : e);
    result = { receipt: key, ...failure };
  }
  // Browser choices are live, not part of a replayable receipt.
  const { activeDeviceIds: _devices, ...receipt } = result;
  write(receipt, privateView && digest(privateView));
  return privateView ? { ...result, ...privateView } : result;
}

// Emit only known reason codes, never a provider diagnostic, role document,
// prompt text, login code, private pathname or transport error.
const choices = {
  name_taken: 'An identity already exists with this name. Choose a different name.',
  identity_check_unavailable: 'Identity verification is unavailable. Retry when the service recovers.',
  identity_exists: 'Local identity exists. To reuse it set params.request.reuseExistingIdentityAcknowledged=true.',
  identity_unverified: 'Local identity could not be verified. To proceed set params.request.unverifiedIdentityAcknowledged=true.',
  app_not_open: 'Open the personal App on a device.',
  device_required: 'Several App devices are active. Select params.deviceId from activeDeviceIds.',
  device_unavailable: 'Device unavailable. Select a current deviceId from activeDeviceIds.',
  workspace_unavailable: 'Open the personal App in the intended workspace.',
} as const;
export function choiceMessage(reason: unknown) {
  if (typeof reason === 'string' && Object.hasOwn(choices,reason))
    return choices[reason as keyof typeof choices];
}
export class OwnerChoiceError extends FleetError {
  constructor(readonly reason:keyof typeof choices, readonly activeDeviceIds?:string[]) {
    super('forbidden', choices[reason]);
  }
}

export function ownerFailure(error: unknown, read = false): Outcome {
  if (error instanceof OwnerChoiceError)
    return {state:'rejected',code:error.code,reason:error.reason,message:choiceMessage(error.reason),
      ...(error.activeDeviceIds ? {activeDeviceIds:error.activeDeviceIds} : {})};
  if (error instanceof LaunchPrerequisiteError)
    return {state: 'rejected', code: 'prerequisite_unavailable', reason: error.reason, message: error.message};
  // Names the caller's own field with a static explanation, never its value.
  if (error instanceof MemberRequestRejected && error.field)
    return { state: 'rejected', code: error.code, reason: error.problem ?? 'invalid_field', field: error.field,
      message: error.problem ? memberProblems[error.problem] : error.message };
  const code =
    error instanceof FleetError
      ? error.code
      : error instanceof z.ZodError
        ? 'invalid_request'
        : 'unconfirmed';
  if (error instanceof FleetError && code === 'idempotency_conflict' &&
      error.details?.reason === 'member_already_requested') {
    return {
      state: 'rejected', code, reason: 'member_already_requested',
      previousReceipt: error.details.receipt,
      message: 'A member request already exists for this template and mission. Check its receipt. Use a different requestId only for a separate participant.',
    };
  }
  const reason =
    error instanceof ConfigurationPolicyError ? String(error.details?.reason) :
    error instanceof FleetError && error.details?.reason === 'catalog_unavailable'
        ? 'catalog_unavailable'
        : error instanceof FleetError && isMemberProblem(error.details?.reason)
          ? error.details.reason
          : code;
  const rejected =
    read ||
    (code === 'rejected' && error instanceof FleetError &&
      ['rejected','not_sent'].includes(String(error.details?.delivery))) ||
    error instanceof z.ZodError ||
    (error instanceof FleetError &&
      [
        'invalid_request',
        'idempotency_conflict',
        'forbidden',
        'stale_state',
        'role_not_found',
        'resource_not_found',
        'conflict',
        'capability_unavailable',
        'prerequisite_unavailable',
      ].includes(code));
  return {
    state: rejected ? 'rejected' : 'uncertain', code, reason,
    ...(isMemberProblem(reason) ? { message: memberProblems[reason] } : {}),
  };
}
