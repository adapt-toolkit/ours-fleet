import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { agentDir, resolveConfigPath, stateRoot } from '../paths.js';
import {
  managedMemberEnvironment,
  memberKey,
  readMember,
  type FleetMember,
} from '../supervisor/catalog.js';
import { loadConfig, ROLE_NAME_RE } from '../config.js';
import { readClientProfile } from '../client-profile.js';
import { binderKey, type RuntimeState } from '../agent-ours/state.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { activateChat, chatConfig, type ManagedRuntime } from './binding.js';
import { chatPreference } from './mode.js';

// This context is supplied only by the owner of the supervised child. A
// matching name, environment variable or descriptor on its own is insufficient.
export const managedChatMember = new AsyncLocalStorage<FleetMember>();
export interface AgentScope {
  roleId: string;
  instance: string;
  cid: string;
  scope: string;
  generation: number;
}
export type AgentChatState =
  | { mode: 'legacy' | 'pending' | 'unavailable'; binding?: never }
  | { mode: 'personal' | 'paused'; binding: AgentScope };
type Proof = AgentScope & {
  version: 1;
  incarnation: string;
  worker: string;
  credential: string;
  mode: 'personal' | 'paused' | 'legacy';
};
const pathFor = (member: FleetMember) =>
  join(stateRoot(), 'assistant-chat', 'agents', member.incarnation + '.json');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const deny = (): never => {
  throw Error('AGENT_CHAT_UNAVAILABLE');
};
function previous(member: FleetMember): Proof | undefined {
  const path = pathFor(member);
  if (!existsSync(path)) return;
  const value = read(path);
  if (
    value?.version !== 1 ||
    value.roleId !== member.name ||
    value.incarnation !== member.incarnation ||
    !/^ap_[0-9a-f-]{36}$/.test(value.scope) ||
    !['personal', 'paused', 'legacy'].includes(value.mode) ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    !OURS_ADDRESS.test(value.cid) ||
    typeof value.instance !== 'string' ||
    !value.instance ||
    !value.worker ||
    !value.credential
  )
    deny();
  return value;
}
function permanent(roleId: string) {
  if (!ROLE_NAME_RE.test(roleId)) return deny();
  const member = readMember(memberKey(roleId, 'permanent'));
  if (
    !member ||
    member.retiring ||
    member.taskOwner ||
    member.launchId ||
    member.kind !== 'permanent' ||
    existsSync(join(member.dir, '.temp-supervisor.json')) ||
    member.dir !== agentDir(roleId)
  )
    return deny();
  const config = loadConfig(resolveConfigPath(member.dir, member.configPath));
  const role = config.roles.find((r) => r.name === roleId);
  if (
    !Object.hasOwn(config.agentDefinitions ?? {}, roleId) ||
    !role ||
    role.roomMemberStartup ||
    !['acp', 'codex-app-server'].includes(role.session)
  )
    return deny();
  return { member, role };
}
function evidence({ member, role }: ReturnType<typeof permanent>) {
  const profile = readClientProfile({ ...managedMemberEnvironment(member), ...role.env });
  if (!profile) return deny();
  const daemon = profile.expectedInstanceId,
    name = role.identity;
  const dir = join(stateRoot(), 'private-ours', binderKey(daemon, name));
  const pin = read(join(dir, 'identity-pin.json'));
  const owner = read(join(dir, 'instance.json'));
  const journal: RuntimeState = read(join(dir, 'state.json'));
  if (
    owner.role !== role.name ||
    owner.temporary !== false ||
    !owner.instance ||
    pin.daemon !== daemon ||
    pin.name !== name ||
    !OURS_ADDRESS.test(pin.cid) ||
    journal.version !== 1 ||
    journal.daemon !== daemon ||
    journal.name !== name ||
    journal.instance !== owner.instance ||
    journal.lifetime !== 'permanent' ||
    journal.room ||
    journal.admissionIntent ||
    !journal.cid ||
    !OURS_ADDRESS.test(journal.cid) ||
    canonicalAddress(journal.cid) !== canonicalAddress(pin.cid) ||
    !Number.isSafeInteger(journal.generation) ||
    journal.generation < 1 ||
    !['READY', 'SERVING', 'RECOVERING'].includes(journal.phase)
  )
    return deny();
  const cid = canonicalAddress(journal.cid),
    generation = journal.generation;
  let credential: string | undefined;
  if (journal.phase !== 'RECOVERING') {
    const d = read(join(member.dir, '.ours-bridge', 'descriptor.json'));
    if (
      d.role !== member.name ||
      d.identity !== name ||
      d.generation !== generation ||
      typeof d.capability !== 'string' ||
      !d.capability ||
      canonicalAddress(d.cid) !== cid
    )
      return deny();
    credential = digest(d.capability);
  }
  return { instance: journal.instance, cid, generation, credential };
}

export function activateAgentChat(runtime: ManagedRuntime, launch: FleetMember) {
  if (
    runtime.task ||
    runtime.role !== launch.name ||
    launch.kind !== 'permanent' ||
    !launch.generation ||
    runtime.dir !== agentDir(runtime.role)
  )
    return deny();
  const path = pathFor(launch);
  return withSynchronousFileLock(path + '.lock', () => {
    const current = permanent(runtime.role),
      { member } = current;
    if (
      member.incarnation !== launch.incarnation ||
      member.generation !== launch.generation ||
      member.desired !== 'running'
    )
      return deny();
    const { instance, cid, generation, credential } = evidence(current);
    if (
      runtime.generation !== generation ||
      canonicalAddress(runtime.cid) !== cid ||
      !credential ||
      digest(runtime.capability) !== credential
    )
      return deny();
    const old = previous(member);
    const same = old?.instance === instance && old.cid === cid;
    if (same && old.generation > generation) return deny();
    let scope = same
      ? old.scope
      : old
        ? 'ap_' + randomUUID()
        : (member.personalScope ?? 'ap_' + randomUUID());
    let mode: Proof['mode'] = old?.mode ?? (member.personalScope ? 'personal' : 'legacy');
    if (member.name === 'Assistant') {
      const setting = chatPreference().mode;
      if (setting === 'legacy' || setting === 'default') return;
      const config =
        setting === 'on'
          ? activateChat(runtime, member.incarnation + ':' + instance)
          : chatConfig();
      if (!config || config.cid !== cid) return;
      scope = config.scope;
      mode = setting === 'on' ? 'personal' : 'paused';
    }
    const proof: Proof = {
      version: 1,
      roleId: member.name,
      incarnation: member.incarnation,
      worker: launch.generation!,
      instance,
      cid,
      generation,
      credential,
      scope,
      mode,
    };
    replaceFileAtomically(path, JSON.stringify(proof), 0o600, {}, { durable: true });
  });
}

export function resolveAgentChat(roleId: string): AgentChatState {
  try {
    const current = permanent(roleId),
      { member } = current;
    if (member.chatEnrollmentUnknown) return { mode: 'pending' };
    if (roleId !== 'Assistant' && !member.personalScope) return { mode: 'legacy' };
    const proof = previous(member);
    let mode: Proof['mode'] = proof?.mode ?? (member.personalScope ? 'personal' : 'legacy');
    if (roleId === 'Assistant') {
      const pref = chatPreference().mode;
      if (pref === 'legacy' || (pref === 'default' && !chatConfig())) return { mode: 'legacy' };
      mode = pref === 'on' ? 'personal' : 'paused';
      const stored = chatConfig();
      if (!stored) return { mode: 'pending' };
      if (proof && (stored.scope !== proof.scope || stored.cid !== proof.cid))
        return { mode: 'unavailable' };
    }
    if (mode === 'legacy') return { mode };
    if (!proof) return { mode: 'pending' };
    const { instance, cid, generation, credential } = evidence(current);
    if (
      instance !== proof.instance ||
      cid !== proof.cid ||
      generation !== proof.generation ||
      (credential && (proof.worker !== member.generation || proof.credential !== credential))
    )
      return { mode: 'unavailable' };
    return { mode, binding: { roleId, instance, cid, generation, scope: proof.scope } };
  } catch {
    return { mode: 'unavailable' };
  }
}

export function publicAgentChat(state: AgentChatState) {
  if (!state.binding) return { mode: state.mode };
  const { scope, roleId, generation, instance } = state.binding;
  return {
    mode: state.mode,
    scope,
    roleId,
    generation,
    instance: digest(JSON.stringify([scope, instance])),
  };
}
