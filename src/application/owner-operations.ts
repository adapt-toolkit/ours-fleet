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
import { FleetError } from './errors.js';

export const reads = [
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
  'session.linkStatus',
  'task.rooms',
  'list.suggest',
  'templates',
  'layouts',
  'layout.validate',
] as const;
export const writes = [
  'agent.create',
  'agent.start',
  'agent.stop',
  'agent.restart',
  'agent.fresh',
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
};
const deny = (): never => {
  throw Error('forbidden');
};
import { directWords } from './owner-source.js';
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
    if (self && !telegram.acknowledged?.()) return deny();
    if (!telegram.direct?.length) return deny();
    return telegram.direct;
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
      return words;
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
      const words = verify(b, input, telegram);
      const devices = new WorkspaceDeviceStore();
      try {
        return {
          input,
          words,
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
    return row as { hash: string; result: Outcome };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
export function lookupReceipt(key: string, owner: string) {
  return read(key, owner)?.result;
}
// Keep only identifiers and status. Never serialize input, exception, preview,
// private conversation or provider data in the journal.
export async function runOnce(
  a: Admission,
  work: (key: string) => Promise<Outcome>,
): Promise<Outcome> {
  const { input, owner } = a;
  const family = ['agent.restart', 'agent.fresh', 'agent.apply'].includes(input.action)
    ? 'restart'
    : input.action;
  const secondary =
    input.action === 'member.add'
      ? input.params.slot
      : input.action === 'live.change'
        ? input.params.kind
        : input.action === 'session.native'
          ? input.params.field
          : ['session.attach', 'session.detach'].includes(input.action)
            ? input.params.roleId
            : ['room.open', 'room.close'].includes(input.action)
              ? input.params.room
              : undefined;
  const key = digest([owner, input.source, family, input.target.toLowerCase(), secondary ?? null]);
  const hash = digest(input);
  const write = (result: Outcome) =>
    replaceFileAtomically(
      file(key),
      JSON.stringify({ owner, hash, result }),
      0o600,
      {},
      { durable: true },
    );
  const prior = withSynchronousFileLock(file(key) + '.lock', () => {
    const existing = read(key, owner);
    if (existing) {
      if (existing.hash !== hash) throw Error('conflict');
      return existing.result;
    }
    write({ receipt: key, state: 'uncertain' });
  });
  if (prior) return prior;
  let result: Outcome;
  try {
    const value = await work(key);
    result = { receipt: key, state: value.state };
    for (const field of [
      'actionId',
      'taskId',
      'requestId',
      'version',
      'code',
      'revision',
      'roleId',
      'pending',
      'deleted',
      'already_absent',
    ])
      if (['string', 'number', 'boolean'].includes(typeof value[field]))
        result[field] = value[field];
  } catch (e) {
    const rejected =
      e instanceof z.ZodError ||
      (e instanceof FleetError &&
        [
          'invalid_request',
          'forbidden',
          'stale_state',
          'capability_unavailable',
          'prerequisite_unavailable',
        ].includes(e.code));
    result = {
      receipt: key,
      state: rejected ? 'rejected' : 'uncertain',
      ...(e instanceof FleetError
        ? { code: e.code }
        : e instanceof z.ZodError
          ? { code: 'invalid_request' }
          : {}),
    };
  }
  write(result);
  return result;
}
