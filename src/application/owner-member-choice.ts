import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { digest } from '../assistant-chat/store.js';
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
  const matches = (source: string, before?: number) => {
    const path = pathFor(source);
    return withSynchronousFileLock(path + '.lock', () => {
      try {
        const saved = JSON.parse(readFileSync(path, 'utf8'));
        return (
          saved?.proof === proof &&
          Number.isSafeInteger(saved.at) &&
          (before === undefined || saved.at <= before)
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        // A later reply cannot create evidence for the earlier proposal.
        if (before !== undefined) return false;
        replaceFileAtomically(
          path,
          JSON.stringify({ proof, at: Date.now() }),
          0o600,
          {},
          { durable: true },
        );
        return true;
      }
    });
  };
  const origin = a.proposalOrigin;
  if (a.input.confirmedProposal === 'member.add')
    return !!origin && origin.source !== a.input.source && matches(origin.source, origin.at);
  const current = matches(a.input.source);
  // A read after a reply can suggest a fresh proposal, but never substitutes
  // its newly resolved model for the settings approved in the prior turn.
  if (a.input.action === 'member.preview' && origin && !mentions(a.words, a.input.target))
    return current && matches(origin.source, origin.at);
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
    if (level !== effort && position(level) >= 0) return false;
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
