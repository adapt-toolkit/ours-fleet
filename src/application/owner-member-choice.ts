import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { digest, openChat } from '../assistant-chat/store.js';
import { getAdapter, knownAdapters } from '../harness/registry.js';
import { stateRoot } from '../paths.js';
import type { AddMemberRequest, MemberPreview } from '../rooms-tasks/add-member.js';
import type { Admission } from './owner-operations.js';
import { mentionPosition, mentions } from './owner-source.js';

// Preserve the first effective choice for this Owner command, even across a
// stale revision, a failed admission or a restart. No prompt or role is stored.
// A matching fingerprint is a freshness check only. It never grants access.
export function sameMemberChoice(
  a: Admission,
  taskId: string,
  request: AddMemberRequest,
  choice: MemberPreview,
) {
  const brain =
    typeof request.brain === 'string'
      ? ['saved', request.brain]
      : request.brain
        ? ['inline', request.brain.inline.harness]
        : ['template'];
  const identity = [
    a.owner,
    a.scope,
    taskId,
    request.slot,
    request.role,
    request.agentTemplate,
    brain,
  ];
  const proof = digest([
    identity,
    choice.harness,
    choice.session,
    choice.model,
    choice.fallbacks,
    choice.effort,
  ]);
  const pathFor = (source: string) =>
    join(stateRoot(), 'assistant-chat', 'member-choices', digest([identity, source]));
  type Stamp = { proof: string; at: number; seq?: number };
  type Selection = Stamp & { previews?: Stamp[] };
  const valid = (value: Stamp | undefined): value is Stamp =>
    !!value && typeof value.proof === 'string' && Number.isSafeInteger(value.at);
  const stamp = (): Stamp => {
    if (!a.input.source.startsWith('ap1_')) return { proof, at: Date.now() };
    const chat = openChat(stateRoot());
    try {
      const current = chat.db
        .prepare('select max(seq) as seq from entries where scope=?')
        .get(a.scope);
      return { proof, at: Date.now(), seq: Number(current?.seq) };
    } finally {
      chat.close();
    }
  };
  // The direct request keeps its original choice. A later proposal is bound to
  // the last completed preview of that same selection before the message.
  const matches = (source: string, proposal?: NonNullable<Admission['proposalOrigin']>) => {
    const path = pathFor(source);
    return withSynchronousFileLock(path + '.lock', () => {
      let saved: Selection | undefined;
      try {
        saved = JSON.parse(readFileSync(path, 'utf8'));
        if (!valid(saved)) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      if (proposal) {
        // A preview in the same millisecond can still follow the proposal.
        // Chat entries are ordered. Telegram only has a delivery timestamp.
        const previews = saved?.previews;
        if (!Array.isArray(previews) || !previews.every(valid)) return false;
        for (let i = previews.length - 1; i >= 0; i--) {
          const prior = previews[i];
          if (proposal.seq !== undefined) {
            if (!Number.isSafeInteger(prior.seq) || prior.seq! <= 0) return false;
            if (prior.seq! >= proposal.seq) continue;
          } else {
            if (prior.at === proposal.at) return false;
            if (prior.at > proposal.at) continue;
          }
          return prior.at <= proposal.at && prior.proof === proof;
        }
        return false;
      }
      if (saved && a.input.action !== 'member.preview') return saved.proof === proof;
      const next = stamp();
      const record: Selection = saved ?? { ...next };
      if (a.input.action === 'member.preview') {
        const previews = record.previews ?? [];
        if (!Array.isArray(previews) || !previews.every(valid)) return false;
        if (next.seq !== undefined && previews.at(-1)?.seq === next.seq) previews.pop();
        // Keep only recent fingerprints. A missing proof requires a fresh proposal.
        record.previews = [...previews.slice(-31), next];
      }
      replaceFileAtomically(path, JSON.stringify(record), 0o600, {}, { durable: true });
      return record.proof === proof;
    });
  };
  const origin = a.proposalOrigin;
  if (a.input.confirmedProposal === 'member.add')
    return !!origin && origin.source !== a.input.source && matches(origin.source, origin);
  const current = matches(a.input.source);
  if (a.input.action === 'member.preview' && origin && !mentions(a.words, a.input.target))
    return current && matches(origin.source, origin);
  return current;
}

// The Assistant interprets the Owner's message and supplies any explicit
// constraints, including custom IDs unknown to the packaged catalog. Check the
// identifiers in the authenticated source too, without requiring technical prose.
export function memberSettingsMatch(
  a: Admission,
  request: AddMemberRequest,
  choice: MemberPreview,
) {
  const { model, effort, fallbacks } = choice;
  const chain = model === null ? [] : [model, ...fallbacks];
  const { params } = a.input;
  if (params.model !== undefined && params.model !== model) return false;
  if (params.effort !== undefined && params.effort !== effort) return false;
  if (params.models !== undefined && JSON.stringify(params.models) !== JSON.stringify(chain))
    return false;

  const names = [a.input.target, request.slot, request.role, request.agentTemplate, request.brain]
    .filter((name): name is string => typeof name === 'string')
    .map((name) => name.toLowerCase());
  const position = (name: string) =>
    names.includes(name.toLowerCase()) ? -1 : mentionPosition(a.words, name);
  const models = new Set(chain);
  const efforts = new Set<string>();
  for (const id of knownAdapters()) {
    const caps = getAdapter(id).modelCapabilities?.();
    for (const level of caps?.defaultEfforts ?? []) efforts.add(level);
    for (const entry of caps?.models ?? []) {
      models.add(entry.id);
      for (const level of entry.efforts) efforts.add(level);
    }
  }
  for (const level of efforts) {
    if (level === effort || position(level) < 0) continue;
    // Keep an explicit effort or a repeated/quoted value binding, even when
    // the same word also describes priority or risk elsewhere in the message.
    const qualifier = level === 'high' ? 'priority' : level === 'low' ? 'risk' : undefined;
    if (!qualifier) return false;
    const token = digest(level),
      following = digest(qualifier);
    const explicit = ['effort', 'reasoning', 'усилие'].map((value) => digest(value));
    const remaining = a.words.filter(
      (word, index) =>
        word !== token || a.words[index + 1] !== following || explicit.includes(a.words[index - 1]),
    );
    if (mentions(remaining, level)) return false;
  }
  const named = [...models]
    .map((id) => ({ id, index: position(id) }))
    .filter((item) => item.index >= 0)
    .sort((a, b) => a.index - b.index)
    .map((item) => item.id);
  if (!named.length) return true;
  if (named.length === 1) return named[0] === model;
  return named.length === chain.length && named.every((id, i) => id === chain[i]);
}
