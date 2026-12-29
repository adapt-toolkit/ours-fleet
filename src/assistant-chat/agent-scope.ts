import { isSessionBackend } from '../session/backends.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { agentDir, defaultConfigPath, resolveConfigPath, stateRoot } from '../paths.js';
import {
  listMemberKeys,
  managedMemberEnvironment,
  memberKey,
  readMember,
  type FleetMember,
} from '../supervisor/catalog.js';
import { FleetDocumentCache, loadConfig, ROLE_NAME_RE } from '../config.js';
import { readClientProfile } from '../client-profile.js';
import { binderKey, type RuntimeState } from '../agent-ours/state.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
import { activateChat, chatConfig, type ManagedRuntime } from './binding.js';
import { agentPolicy, agentProofPath as pathFor, modeToken } from './agent-policy.js';
import { retireChatExemption } from './population.js';
import { publishFleetResourceCommit } from '../application/resource-observer.js';
import { FleetError } from '../application/errors.js';
import { continuesChat } from './predecessor.js';
import { chatPreference, assistantSelection, setChatPreference } from './mode.js';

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
function catalogMember(roleId: string) {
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
  return member;
}

const documentCache = new FleetDocumentCache();
type ConfigCache = Map<string, ReturnType<typeof loadConfig> | null>;
export function agentModeRevision(roleId: string) {
  return agentPolicy(catalogMember(roleId)).revision;
}
function memberConfig(member: FleetMember, cache?: ConfigCache) {
  const path = resolveConfigPath(member.dir, member.configPath) ?? defaultConfigPath();
  let config = cache?.get(path);
  if (config === undefined) {
    try {
      config = loadConfig(path, { documentCache });
    } catch (error) {
      cache?.set(path, null);
      throw error;
    }
    cache?.set(path, config);
  }
  if (!config) return deny();
  return config;
}
function permanent(roleId: string, cache?: ConfigCache) {
  const member = catalogMember(roleId);
  const config = memberConfig(member, cache);
  const role = config.roles.find((r) => r.name === roleId);
  if (
    !Object.hasOwn(config.agentDefinitions ?? {}, roleId) ||
    !role ||
    role.roomMemberStartup ||
    !isSessionBackend(role.session)
  )
    return deny();
  return { member, role, ownerAddress: config.rooms?.owner.expected_cid };
}
function evidence({ member, role }: ReturnType<typeof permanent>) {
  const profile = readClientProfile({ ...managedMemberEnvironment(member), ...role.env });
  if (!profile) return deny();
  const daemon = profile.expectedInstanceId,
    name = role.name;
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
      d.generation !== generation ||
      typeof d.capability !== 'string' ||
      !d.capability ||
      canonicalAddress(d.cid) !== cid
    )
      return deny();
    credential = digest(d.capability);
  }
  return { instance: journal.instance, cid, generation, credential, action:journal.action, dir, daemon, name };
}

export function channelOwnerAddress(member: FleetMember, cache?: ConfigCache) {
  return memberConfig(member, cache).rooms?.owner.expected_cid;
}

export function profileContext(roleId:string, cache?:ConfigCache){
  const current=permanent(roleId,cache);
  const proof=evidence(current);
  if(!proof.action || typeof proof.action!=='string') return deny();
  const {member,role}=current;
  const owner={role:roleId,lifetime:'permanent' as const,instance:proof.instance,action:proof.action,cid:proof.cid};
  return {member,role,owner,ownerAddress:current.ownerAddress,online:!!proof.credential&&member.desired==='running',
    generation:proof.generation, revision:digest(JSON.stringify([member.incarnation,proof.instance,proof.action,proof.cid,proof.generation,member.generation,member.desired]))};

}

// A sender's name is not proof of membership. Match the authenticated Ours
// address to the registered agent and its live generation.
export function verifiedMessagePeer(sender: string): boolean {
  if (!OURS_ADDRESS.test(sender)) return false;
  const address = canonicalAddress(sender);
  const cache: ConfigCache = new Map();
  return listMemberKeys().some((key) => {
    try {
      const member = readMember(key);
      if (member?.kind !== 'permanent' || member.desired !== 'running') return false;
      // The bridge descriptor only selects a candidate; the evidence proves it.
      if (canonicalAddress(read(join(member.dir, '.ours-bridge', 'descriptor.json')).cid) !== address) return false;
      const proof = evidence(permanent(member.name, cache));
      return !!proof.credential && proof.cid === address;
    } catch { return false; }
  });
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
    const verified = evidence(current);
    const { instance, cid, generation, credential } = verified;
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
    const successor = old && old.cid === cid && old.instance !== instance &&
      continuesChat(verified.dir, member.name, verified, old);
    let scope = same || successor
      ? old.scope
      : old
        ? 'ap_' + randomUUID()
        : (agentPolicy(member).recoveryScope ?? member.personalScope ?? 'ap_' + randomUUID());
    let mode: Proof['mode'] = agentPolicy(member).mode;
    if (member.name === 'Assistant') {
      const setting = chatPreference().mode;
      if (setting === 'legacy' || setting === 'default') return;
      if (setting === 'pause' && !same && !successor) return;
      const config = activateChat(runtime, member.incarnation + ':' + instance,
        successor ? {owner:member.incarnation + ':' + old.instance, scope:old.scope} : undefined);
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

export function resolveAgentChat(
  roleId: string,
  requireLive = false,
  cache?: ConfigCache,
): AgentChatState {
  try {
    const current = permanent(roleId, cache),
      { member } = current;
    const policy = agentPolicy(member);
    if (member.chatEnrollmentUnknown && policy.revision === 'initial') return { mode: 'pending' };
    if (roleId !== 'Assistant' && policy.mode === 'legacy') return { mode: 'legacy' };
    const proof = previous(member);
    let mode: Proof['mode'] = policy.mode;
    if (
      roleId !== 'Assistant' &&
      (proof?.mode === 'legacy' || (policy.afterWorker && proof?.worker === policy.afterWorker))
    )
      return { mode: 'pending' };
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
    if (requireLive && (!credential || member.desired !== 'running'))
      return { mode: 'unavailable' };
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

// Only the catalog authorizes a mode decision. Broken runtime evidence keeps
// chat content closed but must not prevent the Owner from diagnosing a failure.
function modeTarget(roleId: string) {
  try {
    const member = catalogMember(roleId);
    let damaged = false;
    try {
      previous(member);
    } catch {
      damaged = true;
    }
    const path = pathFor(member);
    const proof = existsSync(path) ? digest(readFileSync(path, 'utf8')) : null;
    const instance = modeToken(member, JSON.stringify([member.dir, member.generation, proof]));
    return { member, instance, damaged };
  } catch {
    throw new FleetError(
      'capability_unavailable',
      'Chat settings cannot be verified for this agent',
    );
  }
}

function selectablePolicy(member: FleetMember) {
  if(member.name==='Assistant'){
    const pref=assistantSelection();
    const mode=pref.mode==='on'?'personal':pref.mode==='pause'||(pref.mode==='default'&&chatConfig())?'paused':'legacy';
    const policy:ReturnType<typeof agentPolicy>={mode,revision:modeToken(member,pref.revision),afterWorker:pref.afterWorker};
    return {policy,broken:pref.source==='invalid'};
  }
  try {
    return { policy: agentPolicy(member), broken: false };
  } catch {
    const raw = readFileSync(pathFor(member) + '.mode', 'utf8');
    return {
      policy: { mode: 'personal', revision: modeToken(member, 'damaged:' + raw) } as ReturnType<
        typeof agentPolicy
      >,
      broken: true,
    };
  }
}
export function agentChatSettings(roleId: string) {
  const { member, instance, damaged } = modeTarget(roleId);
  const { policy, broken } = selectablePolicy(member);
  const unknown = broken || (roleId!=='Assistant' && !!member.chatEnrollmentUnknown && policy.revision === 'initial');
  const state = resolveAgentChat(roleId);
  return {
    ...(!unknown && policy.mode === 'legacy'
      ? { mode: 'legacy' as const }
      : publicAgentChat(state)),
    instance,
    revision: policy.revision,
    ...(damaged ? { recoveryAvailable: true } : {}),
    selected: unknown ? 'unconfirmed' : policy.mode,
    restartRequired:
      !!member.generation &&
      (unknown || damaged || policy.afterWorker===member.generation ||
       (roleId!=='Assistant' && policy.mode==='legacy' && previous(member)?.mode!=='legacy') ||
       state.mode==='pending' || state.mode==='unavailable'),
  };
}
export function changeChatSettings(roleId: string, input: unknown) {
  changeAgentPolicy(roleId, input, () => modeTarget(roleId));
  return agentChatSettings(roleId);
}

function changeAgentPolicy(
  roleId: string,
  expected: unknown,
  inspect: () => { member: FleetMember; instance: string; damaged?: boolean },
) {
  const conflict = () =>
    new FleetError('conflict', 'Check the agent, current chat mode and confirmation');
  const initial = inspect();
  return withSynchronousFileLock(pathFor(initial.member) + '.lock', () => {
    const { member, instance, damaged } = inspect();
    const request = expected as Record<string, unknown> | null;
    const { policy: old, broken } = selectablePolicy(member);
    if (
      member.name !== roleId ||
      member.incarnation !== initial.member.incarnation ||
      !request ||
      request.instance !== instance ||
      request.revision !== old.revision
    )
      throw conflict();
    if ((damaged || broken) && !['recover', 'enable', 'legacy'].includes(String(request.action)))
      throw conflict();
    // A previous attempt can save the selection and lose the resume receipt.
    // Reuse the verified selection. applyChatMode checks the live worker again.
    const selected = !broken && !damaged &&
      !(roleId !== 'Assistant' && member.chatEnrollmentUnknown && old.revision === 'initial');
    if (selected && (
      (old.mode === 'personal' && (request.action === 'enable' || request.action === 'resume')) ||
      (old.mode === 'paused' && request.action === 'pause') ||
      (old.mode === 'legacy' && request.action === 'legacy' && request.confirmPrivateTranscript === true)
    )) {
      if (member.generation && request.action === 'enable' && request.acknowledgeRestart !== true)
        throw conflict();
      return;
    }
    const next: ReturnType<typeof agentPolicy> = { ...old, revision: randomUUID() };
    switch (request.action) {
      case 'recover':
        if (
          !damaged ||
          request.confirmNewHistory !== true ||
          (member.generation && request.acknowledgeRestart !== true)
        )
          throw conflict();
        next.mode = 'personal';
        next.afterWorker = member.generation;
        next.recoveryScope = 'ap_' + randomUUID();
        break;
      case 'enable':
        if (
          (!broken && old.mode !== 'legacy') ||
          (member.generation && request.acknowledgeRestart !== true)
        )
          throw conflict();
        next.mode = 'personal';
        next.afterWorker = member.generation;
        break;
      case 'pause':
        if (old.mode !== 'personal') throw conflict();
        next.mode = 'paused';
        break;
      case 'resume':
        if (old.mode !== 'paused') throw conflict();
        next.mode = 'personal';
        break;
      case 'legacy':
        if (
          (old.mode === 'legacy' &&
            !(member.chatEnrollmentUnknown && old.revision === 'initial')) ||
          request.confirmPrivateTranscript !== true
        )
          throw conflict();
        next.mode = 'legacy';
        delete next.afterWorker;
        break;
      default:
        throw new FleetError('invalid_request', 'Unknown chat action');
    }
    if (roleId==='Assistant') {
      if (request.action==='recover') throw conflict();
      if (chatPreference().source==='environment')
        throw new FleetError('conflict','OURS_FLEET_ASSISTANT_CHAT overrides the saved mode.');
      setChatPreference(next.mode==='personal'?'on':next.mode==='paused'?'pause':'legacy',true,()=>{
        if (selectablePolicy(member).policy.revision!==old.revision)throw conflict();
        return request.action==='enable'||request.action==='legacy'?member.generation:old.afterWorker;
      });
      publishFleetResourceCommit(stateRoot());
      return;
    }
    if (request.action === 'enable' || request.action === 'recover')
      retireChatExemption(roleId, resolveConfigPath(member.dir, member.configPath));
    if (broken) {
      const file = pathFor(member) + '.mode';
      replaceFileAtomically(
        file + '.quarantine-' + next.revision,
        readFileSync(file, 'utf8'),
        0o600,
        {},
        { durable: true },
      );
    }
    replaceFileAtomically(
      pathFor(member) + '.mode',
      JSON.stringify({ ...next, incarnation: member.incarnation }),
      0o600,
      {},
      { durable: true },
    );
    publishFleetResourceCommit(pathFor(member) + '.mode');
    if (damaged && request.action === 'recover') {
      const file = pathFor(member);
      renameSync(file, file + '.quarantine-' + next.revision);
    }
  });
}

// Serialize writes with enrollment, recovery and worker activation. Re-read the
// catalog under the lock so replacement cannot redirect an owner's request.
export function withAgentConversation<T>(roleId: string, work: (state: AgentChatState) => T): T {
  let member: FleetMember | undefined;
  try {
    member = readMember(memberKey(roleId, 'permanent'));
  } catch {
    /* fail closed */
  }
  if (!member) throw new FleetError('capability_unavailable', 'Conversation unavailable');
  const expected = member;
  return withSynchronousFileLock(pathFor(expected) + '.lock', () => {
    if (readMember(expected.key)?.incarnation !== expected.incarnation)
      throw new FleetError('conflict', 'Agent changed');
    return work(resolveAgentChat(roleId));
  });
}

// Runtime authorization is stronger than permission to read an existing chat.
// RECOVERING retains the owner's history but never authorizes tools.
export function verifiedAgentBinding(
  runtime: ManagedRuntime,
): import('./binding.js').ChatBinding | undefined {
  const role = runtime.role;
  if (role === 'Assistant' || runtime.task || !runtime.capability) return;
  try {
    const current = permanent(role);
    const { member } = current;
    const chat = resolveAgentChat(role);
    if (chat.mode !== 'personal' || member.dir !== runtime.dir || member.desired !== 'running')
      return;
    const b = chat.binding;
    if (
      runtime.generation !== b.generation ||
      canonicalAddress(runtime.cid) !== b.cid ||
      evidence(current).credential !== digest(runtime.capability)
    )
      return;
    const checked = { ...runtime };
    return {
      scope: b.scope,
      cid: b.cid,
      since: 0,
      runtime: checked,
      personalText: member.personalText,
      agentFence: <T>(work: () => T): T =>
        withSynchronousFileLock(pathFor(member) + '.lock', () => {
          const now = verifiedAgentBinding(checked);
          if (
            !now ||
            now.scope !== b.scope ||
            now.cid !== b.cid ||
            now.personalText !== member.personalText ||
            readMember(member.key)?.incarnation !== member.incarnation
          )
            throw Error('forbidden');
          return work();
        }),
    };
  } catch {
    return;
  }
}
