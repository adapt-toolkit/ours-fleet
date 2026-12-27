import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { digest } from '../assistant-chat/store.js';
import { getAdapter, knownAdapters } from '../harness/registry.js';
import { stateRoot } from '../paths.js';
import type { AddMemberRequest, MemberPreview } from '../rooms-tasks/add-member.js';
import type { Admission } from './owner-operations.js';
import { mentionPosition } from './owner-source.js';

// Preserve the first effective choice for this Owner command, even across a
// stale revision, a failed admission or a restart. No prompt or role is stored.
// A matching fingerprint is a freshness check only. It never grants access.
export function sameMemberChoice(
  a: Admission,
  taskId: string,
  slot: string,
  choice: MemberPreview,
) {
  const key = digest([a.owner, a.scope, a.input.source, taskId, slot]);
  const path = join(stateRoot(), 'assistant-chat', 'member-choices', key);
  const proof = digest([
    choice.harness,
    choice.session,
    choice.model,
    choice.fallbacks,
    choice.effort,
  ]);
  return withSynchronousFileLock(path + '.lock', () => {
    try {
      return readFileSync(path, 'utf8') === proof;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      replaceFileAtomically(path, proof, 0o600, {}, { durable: true });
      return true;
    }
  });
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
