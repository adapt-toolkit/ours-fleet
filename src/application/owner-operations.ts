import { isMemberProblem, memberProblems } from './member-choice.js';
import { commandArguments, commandName } from '../session/command-arguments.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { stateRoot } from '../paths.js';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { digest, openChat } from '../assistant-chat/store.js';
import type { ChatBinding } from '../assistant-chat/binding.js';
import { AssistantIntents } from './assistant-intents.js';
import type { TelegramDelivery } from './telegram-deliveries.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';
import { ConfigurationPolicyError } from './configuration-policy.js';
import { FleetError } from './errors.js';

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
export const operation = z
  .object({
    source: z.string().regex(/^(ap1_[a-f0-9]{32}|tg1_[a-f0-9]{64})$/),
    action: z.enum([...reads, ...writes]),
    confirmedProposal: z.enum([...writes, 'privacy.get', 'login.status','contact.list','setup.status', 'telegram.get']).optional(),
    target: z.string().trim().min(1).max(256),
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type Operation = z.infer<typeof operation>;
export type Admission = {
  input: Operation;
  scope: string;
  generation: number;
  cid: string;
  owner: string;
  words: string[];
  canonicalTarget?: string;
  // Issued by the host only, never read from operation parameters.
  proposalOrigin?: { source: string; at: number; seq?:number };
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
    b.agentFence ||
    b.runtime.role !== 'Assistant' ||
    b.runtime.task ||
    !!telegram !== input.source.startsWith('tg1_')
  )
    deny();
  new AssistantIntents(b, undefined, telegram).assertLaunch(input.source);
  const self =
    input.target === 'Assistant' &&
    ['agent.stop', 'agent.restart', 'agent.fresh', 'agent.apply'].includes(input.action);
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
    if (self && !telegram.acknowledged?.()) return deny();
    if (!telegram.direct?.length) return deny();
    const words = evidence(input, telegram.direct, telegram.proposal);
    return { words, proposalOrigin: telegram.proposalOrigin };
  } else {
    const chat = openChat(stateRoot());
    try {
      const row = chat.db
        .prepare("select text,seq,promptId from entries where scope=? and id=? and side='owner'")
        .get(b.scope, input.source);
      const words = directWords(row?.text);
      if (!words.length) deny();
      if (
        self &&
        (!row ||
          !chat.db
            .prepare(
              "select 1 from entries where scope=? and seq>? and side='assistant' and promptId=? and trim(text)<>''",
            )
            .get(b.scope, row.seq, row.promptId))
      )
        return deny();
      const previous =
        row && (input.confirmedProposal || input.action === 'member.preview')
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
      const origin = proposal && previous && (input.action === 'member.add' || input.action === 'member.preview')
        ? chat.db.prepare("select id from entries where scope=? and seq<? and side='owner' order by seq desc limit 1")
            .get(b.scope, previous.seq)
        : undefined;
      const proposalOrigin = origin && typeof origin.id === 'string'
        ? {source:origin.id,at:Number(previous!.at),seq:Number(previous!.seq)} : undefined;
      return { words: granted, proposalOrigin };
    } finally {
      chat.close();
    }
  }
}

// Only the authenticated supervisor can mint a ticket. The web control request
// carries just the nonce. Redeem it over the live Assistant bridge, once.
export class OwnerTickets {
  private readonly pending = new Map<string, () => Admission>();
  offer(b: ChatBinding, raw: Operation, telegram?: TelegramDelivery) {
    const input = operation.parse(structuredClone(raw));
    if (Buffer.byteLength(JSON.stringify(input)) > 131072 || this.pending.size >= 8) deny();
    verify(b, input, telegram);
    const nonce = randomBytes(32).toString('hex');
    const until = Date.now() + 5000;
    this.pending.set(nonce, () => {
      if (Date.now() > until) deny();
      const {words, proposalOrigin} = verify(b, input, telegram);
      const devices = new WorkspaceDeviceStore();
      try {
        return {
          input,
          words,
          ...(proposalOrigin ? {proposalOrigin} : {}),
          scope: b.scope,
          generation: b.runtime.generation,
          cid: b.cid,
          owner: digest([devices.workspaceId, b.cid, telegram?.routeVersion ?? 'app']),
        };
      } finally {
        devices.close();
      }
    });
    return nonce;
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
function read(key: string, owner: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) return deny();
  try {
    const row = JSON.parse(readFileSync(file(key), 'utf8'));
    if (row.owner !== owner || !row.result?.state) deny();
    return row as { hash: string; memberAddition?: boolean; result: Outcome; viewHash?: string; effect?: string };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
export function lookupStoredOperation(key: string, owner: string) {
  const row = read(key, owner);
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
  const target = scoped ? input.target : (a.canonicalTarget ?? input.target.toLowerCase());
  const key = scoped
    ? digest([owner, input.source, 'private-operation'])
    : digest([owner, input.source, family, target, secondary ?? null]);
  const hash = digest({
    ...input,
    target,
    params: {
      ...input.params,
      ...(input.params.confirmation === input.target ? { confirmation: target } : {}),
    },
  });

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
    if (input.action === 'member.add' && (!existing || existing.result.state === 'rejected')) {
      // Read only. Before template-based receipts the slot was part of the key.
      const legacy = read(digest([owner, input.source, family, target, input.params.slot ?? null]), owner);
      if (legacy && legacy.result.state !== 'rejected') existing = legacy;
    }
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
      message: 'A member request already exists for this template and mission. Check its receipt. A second copy requires another Owner request.',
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
