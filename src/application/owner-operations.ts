import { isMemberProblem, memberProblems } from './member-choice.js';
import { commandArguments, commandName } from '../session/command-arguments.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { verifiedTaskAuthor } from '../rooms-tasks/task-tools.js';
import { agentActor } from './agent-actor.js';
import { agentDir, stateRoot } from '../paths.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { digest, openChat } from '../assistant-chat/store.js';
import { priorAssistantWorkScope, type ChatBinding, type ManagedRuntime } from '../assistant-chat/binding.js';
import { AssistantIntents } from './assistant-intents.js';
import type { TelegramDelivery } from './telegram-deliveries.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';
import { ConfigurationPolicyError } from './configuration-policy.js';
import { FleetError, LaunchPrerequisiteError } from './errors.js';

import { checkPrivateRequest, isPrivate, privateActions } from './owner-private.js';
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
    source: z.string().max(256).default(''),
    requestId: requestId.optional(),
    action: z.enum([...reads, ...writes]),
    confirmedProposal: z.enum([...writes, 'privacy.get', 'login.status','contact.list','setup.status', 'telegram.get']).optional(),
    target: z.string().trim().min(1).max(256),
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type Operation = z.infer<typeof request>;
// The runtime supplies the actor. A work request cannot grant itself access
// to device, account, private chat or host administration operations.
export const workActions = [
  'help', 'receipt', 'choices', 'tasks', 'task.get', 'task.rooms', 'lists', 'list.suggest',
  'templates', 'layouts', 'layout.validate', 'member.get', 'member.preview', 'session.linkStatus',
  'task.create', 'task.edit', 'task.move', 'task.start', 'task.block', 'task.unblock',
  'task.review', 'task.finish', 'task.cancel', 'task.delete', 'task.files', 'task.progress',
  'task.report', 'task.layout', 'room.open', 'room.close', 'room.cleanup', 'member.add',
  'session.attach', 'session.detach',
] as const satisfies readonly Operation['action'][];
export function isWorkAction(action: string) {
  return (workActions as readonly string[]).includes(action);
}

// These are ordinary workspace operations for the verified permanent
// Assistant. Mission membership never confers workspace-wide powers.
const workspaceActions = new Set<Operation['action']>([
  'agents', 'agent.preview', 'agent.removal', 'agent.settings', 'live.settings',
  'agent.create', 'agent.start', 'agent.stop', 'agent.restart', 'agent.fresh',
  'agent.cancelFresh', 'agent.delete', 'agent.save', 'agent.apply', 'live.change',
  'session.interrupt', 'session.command', 'session.update', 'session.resume', 'session.native',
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

export function workRequest({action, params}: Operation) {
  if (action === 'receipt') return params.administration !== true;
  if (isWorkAction(action)) return true;
  if (!workspaceActions.has(action)) return false;
  if (action === 'live.change' && params.kind === 'permission') return false;
  if (action === 'session.native') return params.field === 'model' || params.field === 'effort';
  if (action === 'agent.create') {
    // The creation service validates the full request and rechecks the
    // effective policy. Acknowledging a new risk needs the protected path.
    const creation = params.request as Partial<import('./role-creation-service.js').CreateRoleSessionRequest> | undefined;
    if (creation?.permissions?.approval === 'allow' || creation?.permissions?.filesystem === 'unrestricted'
        || creation?.highRiskAcknowledged || creation?.reuseExistingIdentityAcknowledged
        || creation?.unverifiedIdentityAcknowledged) return false;
  }
  return true;
}

export function canPerformWork(input: Operation, workspaceOwner: boolean) {
  return workRequest(input) && (workspaceOwner || isWorkAction(input.action));
}

const readOnly = (action: Operation['action']) => (reads as readonly string[]).includes(action);
const hasOperationId = (input: Operation) => readOnly(input.action) || !workRequest(input) || !!input.requestId;
const missingId = { path: ['requestId'], message: 'A new requestId is required for each work change. Reuse it only for the same retry.' };
export const operation = request.refine(hasOperationId, missingId);
// JSON Schema consumers must see the required ID as well. Two operations
// have both ordinary and protected variants. Their params decide the path.
const ordinaryWrite = (action: typeof writes[number]) =>
  isWorkAction(action) || (workspaceActions.has(action) && action !== 'agent.create' && action !== 'session.native');
export const assistantOperation = z.union([
  request.extend({ action: z.enum(writes.filter(ordinaryWrite)), requestId }),
  request.extend({ action: z.enum([...reads, ...writes.filter(action => !ordinaryWrite(action))]) })
    .refine(hasOperationId, missingId),
]);
const agentRequest = request.omit({ confirmedProposal: true });
export const workspaceOperation = z.union([
  agentRequest.extend({ action: z.enum(reads.filter(isWorkspaceAction)) }),
  agentRequest.extend({ action: z.enum(writes.filter(isWorkspaceAction)), requestId }),
]).refine(workRequest, 'Protected operation');
export const workOperation = z.union([
  agentRequest.extend({ action: z.enum(workActions.filter(readOnly)) }),
  agentRequest.extend({ action: z.enum(workActions.filter(action => !readOnly(action))), requestId }),
]);

export type Admission = {
  actor?: { role: string; temporary: boolean; task: boolean; assignedTaskId?: string; workspaceOwner?: boolean };
  input: Operation;
  scope: string;
  generation: number;
  cid: string;
  owner: string;
  words: string[];
  canonicalTarget?: string;
};
const deny = (): never => {
  throw Error('forbidden');
};
import { directWords } from './owner-source.js';
// Understanding the answer belongs to Assistant. The supervisor can prove
// adjacency, identity and freshness but cannot infer intent from vocabulary.
function evidence(input: Operation, words: string[], proposal?: string[]) {
  if (!input.confirmedProposal) return words;
  if (input.confirmedProposal !== input.action || !proposal?.length)
    throw new FleetError('forbidden', 'missing_proposal');
  return proposal;
}
function verify(b: ChatBinding, input: Operation, telegram?: TelegramDelivery) {
  if (
    !/^(ap1_[a-f0-9]{32}|tg1_[a-f0-9]{64})$/.test(input.source) ||
    b.agentFence ||
    b.runtime.role !== 'Assistant' ||
    b.runtime.task ||
    !!telegram !== input.source.startsWith('tg1_')
  )
    deny();
  new AssistantIntents(b, undefined, telegram).assertLaunch(input.source);
  if (telegram) {
    if (
      isPrivate(input.action) ||
      input.action === 'privacy.get' ||
      input.action === 'telegram.get' ||
      input.action === 'login.status' ||
      input.action === 'setup.status' ||
      input.action === 'contact.list'
    )
      return deny();
    if (!telegram.direct?.length) return deny();
    const words = evidence(input, telegram.direct, telegram.proposal);
    return words;
  } else {
    const chat = openChat(stateRoot());
    try {
      const row = chat.db
        .prepare("select text,seq,promptId from entries where scope=? and id=? and side='owner'")
        .get(b.scope, input.source);
      const words = directWords(row?.text);
      if (!words.length) deny();
      const previous =
        row && input.confirmedProposal
          ? chat.db
              .prepare(
                'select side,text,at,seq from entries where scope=? and seq<? order by seq desc limit 1',
              )
              .get(b.scope, row.seq)
          : undefined;
      const proposal =
        previous?.side === 'assistant' &&
        Number(previous.at) <= Date.now() &&
        Date.now() - Number(previous.at) < 30 * 60_000 &&
        typeof previous.text === 'string'
          ? directWords(previous.text)
          : undefined;
      const granted = evidence(input, words, proposal);
      checkPrivateRequest(input, input.confirmedProposal ? previous?.text : row?.text);
      return granted;
    } finally {
      chat.close();
    }
  }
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
    const actor = { role, temporary, task: runtime.task, ...(workspaceOwner ? { workspaceOwner: true } : {}) };
    return this.reserve(input, () => {
      const current = workActor(runtime);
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
      return { input, actor, generation, cid, words: [], ...workScope(role, temporary, cid, workspaceOwner) };
    });
  }
  offer(b: ChatBinding, raw: z.input<typeof operation>, telegram?: TelegramDelivery) {
    const input = operation.parse(structuredClone(raw));
    if (b.agentFence) return deny();
    if (workRequest(input)) return this.offerWork(b.runtime, input);
    verify(b, input, telegram);
    return this.reserve(input, () => {
      const words = verify(b, input, telegram);
      const devices = new WorkspaceDeviceStore();
      try {
        return {
          input, words, scope: b.scope, generation: b.runtime.generation, cid: b.cid,
          owner: digest([devices.workspaceId, b.cid, telegram?.routeVersion ?? 'app']),
        };
      } finally { devices.close(); }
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
    return row as { hash: string; memberAddition?: boolean; result: Outcome; viewHash?: string; effect?: string };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
export function lookupStoredOperation(key: string, admission: Admission) {
  const row = read(key, admission.owner, previousWorkOwners(admission));
  return row && { result: row.result, memberAddition: row.memberAddition === true };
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
  if (a.actor && !input.requestId) throw new FleetError('invalid_request', missingId.message);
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
  const family = ['agent.restart', 'agent.fresh', 'agent.apply'].includes(input.action)
    ? 'restart'
    : input.action;
  const secondary =
    input.action === 'session.permission'
      ? input.params.permissionId
      : input.action === 'session.command'
        ? [input.params.command, input.params.args ?? null]
        : input.action === 'task.progress'
          ? input.params.text
          : input.action === 'member.add'
            // A technical slot can change after a lost reply. Separate only
            // different templates requested in the same mission and message.
            ? ['template', typeof input.params.agentTemplate === 'string'
                ? input.params.agentTemplate.trim().normalize('NFKC').toLowerCase()
                : null]
            : input.action === 'live.change'
              ? input.params.kind
              : input.action === 'session.native'
                ? input.params.field
                : ['session.attach', 'session.detach'].includes(input.action)
                  ? input.params.roleId
                  : ['room.open', 'room.close'].includes(input.action)
                    ? input.params.room
                    : undefined;
  const scoped = isPrivate(input.action);
  const target = scoped ? input.target : (a.canonicalTarget ?? (a.actor ? input.target : input.target.toLowerCase()));
  // For work, a message reference is optional audit metadata. A retry across
  // a new conversation or worker generation must find the same receipt.
  const hash = digest({
    ...(a.actor ? { action: input.action } : input),
    target,
    params: {
      ...input.params,
      ...(input.params.confirmation === input.target ? { confirmation: target } : {}),
    },
  });

  const key = a.actor
    ? digest([owner, 'work', input.requestId])
    : scoped
      ? digest([owner, input.source, 'private-operation'])
      : digest([owner, input.source, family, target, secondary ?? null]);

  // A definite refusal allows a generation correction. Keep the scope,
  // card revision and full payload fixed.
  const effect = scoped
    ? digest({
        ...input,
        params: {
          ...input.params,
          ...(input.action === 'session.send' ? { generation: null } : {}),
        },
      })
    : undefined;
  const write = (result: Outcome, viewHash?: string) =>
    replaceFileAtomically(
      file(key),
      JSON.stringify({ owner, hash, result, viewHash, effect, memberAddition: input.action === 'member.add' || undefined }),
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
    if (!a.actor && input.action === 'member.add' && (!existing || existing.result.state === 'rejected')) {
      // Read only. Before template-based receipts the slot was part of the key.
      const legacy = read(digest([owner, input.source, family, target, input.params.slot ?? null]), owner);
      if (legacy && legacy.result.state !== 'rejected') existing = legacy;
    }
    if (existing && a.actor && existing.hash !== hash)
      throw new FleetError('idempotency_conflict', 'conflict');
    if (existing && scoped && existing.result.state === 'rejected' && existing.effect !== effect)
      throw new FleetError('idempotency_conflict', 'conflict');
    if (existing && existing.result.state !== 'rejected') {
      if (existing.hash !== hash) {
        if (input.action === 'member.add')
          throw new FleetError('idempotency_conflict', 'Member request conflict', {
            details: { reason: 'member_already_requested', receipt: String(existing.result.receipt) },
          });
        throw new FleetError('idempotency_conflict', 'conflict');
      }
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
    if (input.action === 'chat.inspect') privateView = value;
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
    ])
      if (['string', 'number', 'boolean'].includes(typeof value[field]))
        result[field] = value[field];
  } catch (e) {
    const failure = ownerFailure(changed ? undefined : e);
    result = { receipt: key, ...failure };
  }
  write(result, privateView && digest(privateView));
  return privateView ? { ...result, ...privateView } : result;
}

// Emit only known reason codes, never a provider diagnostic, role document,
// prompt text, login code, private pathname or transport error.
export function ownerFailure(error: unknown, read = false): Outcome {
  if (error instanceof LaunchPrerequisiteError)
    return {state: 'rejected', code: 'prerequisite_unavailable', reason: error.reason, message: error.message};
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
    error instanceof FleetError &&
    'field' in error &&
    ['request', 'consequence', 'target', 'choice'].includes(String(error.field))
      ? 'confirm_' + error.field
      : error instanceof FleetError && error.details?.reason === 'catalog_unavailable'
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
