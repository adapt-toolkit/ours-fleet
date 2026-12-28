import { agentActor } from '../application/agent-actor.js';
import { isSessionBackend } from '../session/backends.js';
import { canonicalAddress, principalCidOf, samePrincipal } from '../ours-address.js';
import type { FileReferenceHandler } from '../file-delivery/reference.js';
import type { AgentSession } from '../session/types.js';
import type { ReminderToolBackend } from '../reminders/tools.js';
import { supportsCurrentChatFiles } from '../harness/registry.js';
import { chatFilePath } from '../file-delivery/reader.js';
import { ArtifactStore, artifactStoreKey, readDeliveredFile } from '../file-delivery/store.js';
import { conversationHasAttachment } from '../application/conversation-history.js';
import { resolve, basename, extname } from 'node:path';
import { socketPath as privateSocketPath } from '../socket-path.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { attachOursClient } from '@ours.network/sdk/client';
import { ApplicationIdentityStore } from '@ours.network/mcp/application-identities';
import { assertSafeAncestors } from '../rooms-tasks/workspace.js';
import { readClientProfile } from '../client-profile.js';
import { stateRoot } from '../paths.js';
import { createCoworkAdapter } from '../rooms-tasks/cowork-adapter.js';
import type { ResolvedRole } from '../config.js';
import { RuntimeController } from './controller.js';
import { atomicPrivateWrite, binderKey } from './state.js';
import { AgentOursRuntime, type RoomAdmission } from './runtime.js';
import { startMcpEndpoint } from './mcp-endpoint.js';
import { readTempSupervisorForScan } from '../temp-lifecycle.js';
import type { TaskToolBinding } from '../rooms-tasks/task-tools.js';
import type { StatusToolBinding } from '../statuses/status-tools.js';

import {publishIntroduction} from '../assistant-chat/introduction.js';
import {pendingGreeting} from '../assistant-chat/welcome.js';
import type {CreationProvenance} from '../creation.js';
import { supportsPersonalTools } from '../assistant-chat/agent-policy.js';
import { assertChatReady, activateChat, chatEnabled, verifiedChatBinding } from '../assistant-chat/binding.js';
import { openChat } from '../assistant-chat/store.js';
import { staged, stageFromBridge } from '../assistant-chat/files.js';

export const privateRuntimeRoot = () => join(stateRoot(), 'private-ours');
export interface ManagedAgentService {
  runtime: AgentOursRuntime;
  descriptor: string;
  readFileReference?: FileReferenceHandler;
  privatePaths: string[];
  personalText?:true;
  beginGreeting?(creation?:CreationProvenance):string|undefined;
  endGreeting?(output?:string):void;
  setPersonalPrompt?(current:()=>readonly string[], observe?:AgentSession['observeMessages'], channel?:AgentSession['appResultChannel']):void;
  setFileDelivery?(sender: AgentSession['sendFileToChat']): void;
  /** Bind (or unbind) this agent's self-reminders behind its own MCP tools. */
  setReminders?(backend: ReminderToolBackend | undefined): void;
  close(terminal: boolean): Promise<void>;
}
/**
 * `send_file` without a contact, offered to every managed Agent with no Agent
 * setting and no export directory. A backend without a tracked ACP turn gets a
 * precise refusal instead of a missing tool.
 */
export function currentChatFileHandler(options: {
  role: Pick<ResolvedRole, 'harness' | 'session' | 'permissions'>;
  cwd: string;
  store: Pick<ArtifactStore, 'copy'>;
  sender: () => AgentSession['sendFileToChat'];
  /** Fleet's own credentials and stored attachments are never chat content. */
  privateState: string[];
}): NonNullable<Parameters<typeof startMcpEndpoint>[0]['currentChatFile']> {
  const { role, cwd, store } = options, privateState = options.privateState.map(p => resolve(p));
  const isPrivate = (path: string) => privateState.some(p => path === p || path.startsWith(p + '/'));
  return async (input, extra, files) => {
    if (!supportsCurrentChatFiles(role.harness, role.session))
      throw Error(`CURRENT_CHAT_DELIVERY_UNAVAILABLE: sending a file to this chat requires a Codex or Claude ACP session; this Agent runs ${role.harness}/${role.session}. Pass contact to send through Ours instead`);
    const sender = options.sender();
    if (!sender) throw Error('CURRENT_CHAT_DELIVERY_UNAVAILABLE: this session has no ACP chat to attach to');
    if (isPrivate(chatFilePath(cwd, input.path))) throw Error('PRIVATE_STATE_CANNOT_BE_SENT'); // before approval/read
    const name = input.filename ?? basename(input.path);
    if (!name || Buffer.byteLength(name) > 240 || /[\/\\\x00-\x1f]/.test(name) || name === '.' || name === '..') throw Error('INVALID_FILENAME');
    const mime = input.mime ?? ({ '.txt': 'text/plain', '.md': 'text/markdown', '.pdf': 'application/pdf', '.json': 'application/json', '.html': 'text/html', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' } as Record<string, string>)[extname(name).toLowerCase()] ?? 'application/octet-stream';
    if (mime.length > 200 || !/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mime)) throw Error('INVALID_MIME');
    return sender(input, extra.signal, async binding => {
      const source = await files.readChatFile(input.path, extra);
      try {
        // The bridge reports the opened file's real path, so a symlinked ancestor cannot reach private state.
        if (isPrivate(source.path)) throw Error('PRIVATE_STATE_CANNOT_BE_SENT');
        return await store.copy(source, name, mime, binding, extra.signal);
      } finally { await source.close(); }
    }, role.permissions);
  };
}
/** Task membership comes from supervisor launch records, re-read per call so a restart cannot leave it stale. */
export function taskToolBinding(role: ResolvedRole, stateDir: string, cid: string | undefined): TaskToolBinding | undefined {
  const owned = readTempSupervisorForScan(stateDir)?.taskOwner?.taskId;
  const taskId = owned ?? role.roomMemberStartup?.task_id;
  if (!taskId) return undefined;
  return { taskId, role: role.name, ...(cid ? { identityCid: cid } : {}), taskOwned: !!owned };
}
/** Every agent may publish statuses; the mission binding is added only when the supervisor launched it for a task. */
export function statusToolBinding(role: ResolvedRole, stateDir: string, cid: string | undefined): StatusToolBinding {
  const task = taskToolBinding(role, stateDir, cid);
  return {
    role: role.name, ...(cid ? { identityCid: cid } : {}), ...(role.identity ? { displayName: role.identity } : {}), ...(task ? { task } : {}),
    // Only files this agent itself delivered in its current conversation incarnation resolve.
    attachment: async id => {
      const { record } = await readDeliveredFile(stateDir, id);
      // Only a file the Owner actually received in this conversation; an unpublished copy never resolves.
      if (!await conversationHasAttachment(stateDir, record)) throw Error('ARTIFACT_NOT_PUBLISHED');
      return { id: record.id, name: record.name, media_type: record.mimeType, size: record.size, sha256: record.sha256, store: artifactStoreKey(stateDir) };
    },
  };
}
function roomSecretPath(role: ResolvedRole): string {
  const startup = role.roomMemberStartup!;
  return join(privateRuntimeRoot(), 'room-inputs',
    binderKey(startup.room_identity_cid, JSON.stringify([role.name, startup.invite_id])) + '.json');
}
function matchesRoomSecret(secret: Record<string, unknown>, role: ResolvedRole): boolean {
  const startup = role.roomMemberStartup!;
  return secret.room_id === startup.room_id && secret.room_identity_cid === startup.room_identity_cid
    && secret.invite_id === startup.invite_id && secret.identity_name === role.identity
    && secret.role === startup.role;
}
/** Only trusted launch orchestration may write this descriptor, never the child. */
export function storeRoomSecret(role: ResolvedRole): void {
  const startup = role.roomMemberStartup;
  if (!startup?.invite) return;
  if (startup.identity_name !== role.identity) throw Error('ROOM_SECRET_MISMATCH');
  const root = join(privateRuntimeRoot(), 'room-inputs');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // Failed attempts retain private evidence. A new invite must never overwrite
  // or consume a previous attempt's descriptor.
  const path = roomSecretPath(role);
  if (existsSync(path)) {
    const old = JSON.parse(readFileSync(path, 'utf8'));
    if (
      !matchesRoomSecret(old, role) || old.invite !== startup.invite
    )
      throw Error('ROOM_SECRET_COLLISION');
    return;
  }
  atomicPrivateWrite(path, startup);
}
export function storeTemporaryLaunch(role: ResolvedRole, action: string): void {
  const root = join(privateRuntimeRoot(), 'launches');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  atomicPrivateWrite(join(root, binderKey('temporary', role.name) + '.json'), {
    role: role.name,
    identity: role.identity,
    action,
  });
}
/** Read the Principal that an Agent created under this daemon profile will use. */
export async function readDefaultPrincipalCid(env: NodeJS.ProcessEnv): Promise<string> {
  const client = await attachOursClient({ env, requiredCapabilities: ['principal-identities-v1'] });
  try {
    const principal = (await client.listPrincipals()).find(row => row.default && row.name === 'default');
    if (!principal || !/^[a-f0-9]{64}$/i.test(principal.cid)) throw Error('DEFAULT_PRINCIPAL_UNAVAILABLE');
    return principal.cid.toLowerCase();
  } finally { await client.close(); }
}

export async function prepareManagedAgent(
  role: ResolvedRole,
  stateDir: string,
  temporary: boolean,
  configPath?: string,
): Promise<ManagedAgentService> {
  if (!temporary && role.name === 'Assistant') assertChatReady();
  if (role.owner_channel?.identity === role.identity) throw Error('OWNER_AGENT_IDENTITY_COLLISION');
  const profile = readClientProfile({ ...process.env, ...role.env });
  if (!profile) throw Error('MANAGED_OURS_REQUIRES_EXPLICIT_DAEMON_PROFILE');
  const root = privateRuntimeRoot(),
    key = binderKey(profile.expectedInstanceId, role.identity),
    dir = join(root, key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const instancePath = join(dir, 'instance.json');
  const launch = temporary
    ? JSON.parse(
        readFileSync(join(root, 'launches', binderKey('temporary', role.name) + '.json'), 'utf8'),
      )
    : undefined;
  if (
    launch &&
    (launch.role !== role.name ||
      launch.identity !== role.identity ||
      typeof launch.action !== 'string')
  )
    throw Error('INVALID_TEMP_LAUNCH');
  let instance: string;
  if (existsSync(instancePath)) {
    const old = JSON.parse(readFileSync(instancePath, 'utf8'));
    if (old.role !== role.name || old.temporary !== temporary)
      throw Error('IDENTITY_ASSIGNED_TO_OTHER_ROLE');
    instance = old.instance;
  } else {
    instance = randomUUID();
    try {
      writeFileSync(instancePath, JSON.stringify({ instance, role: role.name, temporary }), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const old = JSON.parse(readFileSync(instancePath, 'utf8'));
      if (old.role !== role.name || old.temporary !== temporary)
        throw Error('IDENTITY_ASSIGNED_TO_OTHER_ROLE');
      instance = old.instance;
    }
  }
  const controller = await RuntimeController.acquire(
    root,
    profile.expectedInstanceId,
    role.identity,
    instance,
  );
  let closeClient: (() => Promise<void>) | undefined;
  let observeMessages:AgentSession['observeMessages'];
  let appResultChannel:AgentSession['appResultChannel'];
  let currentPrompt:(()=>readonly string[])|undefined;
  let fileSender: AgentSession['sendFileToChat'];
  let reminders: ReminderToolBackend | undefined;
  let partialEndpoint: { close(): Promise<void> } | undefined;
  try {
    // The instance may have changed between the optimistic read and the lease.
    if (JSON.parse(readFileSync(instancePath, 'utf8')).instance !== instance)
      throw Error('RUNTIME_INSTANCE_MISMATCH');
    let prior = controller.journal.read();
    if (prior?.phase === 'RELEASED' || controller.hasPendingSuccessor()) {
      if (temporary && launch.action === prior?.action)
        throw Error('TERMINAL_TEMP_REQUIRES_NEW_LAUNCH');
      instance = controller.successor();
      prior = undefined;
    }
    const generation = prior ? controller.resumeGeneration() : 1;
    const tokenPath = join(dir, 'owner.json');
    let token: string;
    if (existsSync(tokenPath)) {
      const owner = JSON.parse(readFileSync(tokenPath, 'utf8'));
      if (owner.instance !== instance || typeof owner.token !== 'string')
        throw Error('OWNER_RECORD_MISMATCH');
      token = owner.token;
    } else {
      if (prior) throw Error('OWNER_RECORD_MISSING');
      token = randomBytes(32).toString('hex');
      atomicPrivateWrite(tokenPath, { instance, token });
    }
    const client = await attachOursClient({
      endpoint: profile.endpoint,
      expectedInstanceId: profile.expectedInstanceId,
      credentialPath: profile.credentialPath,
      sessionMode: 'external',
      leaseToken: token,
      requiredCapabilities: ['external-sessions-v1'],
    });
    closeClient = () => client.close();
    const pinPath = join(dir, 'identity-pin.json');
    const pin = existsSync(pinPath) ? JSON.parse(readFileSync(pinPath, 'utf8')) : undefined;
    if (
      pin &&
      (pin.daemon !== profile.expectedInstanceId ||
        pin.name !== role.identity ||
        typeof pin.cid !== 'string')
    )
      throw Error('INVALID_IDENTITY_PIN');
    const runtime = new AgentOursRuntime(
      {
        instance,
        generation,
        daemon: profile.expectedInstanceId,
        name: role.identity,
        lifetime: temporary ? 'temporary' : 'permanent',
        action: launch?.action ?? prior?.action ?? randomUUID(),
        expectedCid: pin && canonicalAddress(pin.cid),
        allowCreate: true,
        bio: role.bio,
        persona: role.persona,
      },
      {
        client,
        journal: controller.journal,
        assertFence: controller.assertFence,
        now: Date.now,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
    );
    let room: RoomAdmission | undefined;
    if (role.roomMemberStartup) {
      const startup = role.roomMemberStartup;
      const legacyPath = join(
        root,
        'room-inputs',
        binderKey(startup.room_identity_cid, role.name) + '.json',
      );
      const currentPath = roomSecretPath(role);
      const path = existsSync(currentPath) ? currentPath : legacyPath;
      const cowork = createCoworkAdapter();
      room = {
        id: startup.room_id,
        cid: startup.room_identity_cid,
        seat: startup.invite_id,
        action: startup.invite_id,
        redeem: async (attached) => {
          const identity = await attached.currentIdentity();
          if (samePrincipal(identity.address, startup.room_identity_cid)) {
            await cowork.admitLocal(startup.room_id, { identity: identity.address, role: startup.role });
            return { cid: startup.room_identity_cid };
          }
          const secret = JSON.parse(readFileSync(path, 'utf8'));
          if (!matchesRoomSecret(secret, role)) throw Error('ROOM_SECRET_MISMATCH');
          const contact = await attached.addContact({ invite: secret.invite });
          return { cid: canonicalAddress(contact.address) };
        },
        observe: async (agentCid) => {
          const observed = await cowork.getRoom(startup.room_id);
          if (!observed || observed.identity_cid !== startup.room_identity_cid) return 'mismatch';
          const local = samePrincipal(agentCid, startup.room_identity_cid);
          const seat = observed.seats.find(s => s.seat_state !== 'removed' &&
            (local ? s.identity_cid === agentCid : s.invite_id === startup.invite_id));
          if (!seat || seat.seat_state !== 'active') return 'pending';
          if (seat.identity_cid !== agentCid || seat.role !== startup.role) return 'mismatch';
          if (local) return 'established';
          const contacts = await client.listContacts();
          return contacts.contacts.some(c => canonicalAddress(c.address) === startup.room_identity_cid)
            ? 'established' : 'pending';
        },
        discardSecret: async () => {
          if (existsSync(path)) unlinkSync(path);
        },
      };
    }
    await runtime.prepare(room);
    if (role.roomMemberStartup) {
      const startup = role.roomMemberStartup;
      const roomInputs = join(root, 'room-inputs');
      mkdirSync(roomInputs, { recursive: true, mode: 0o700 });
      atomicPrivateWrite(
        join(roomInputs, binderKey(startup.room_identity_cid, role.name) + '.ready.json'),
        { room: startup.room_id, invite: startup.invite_id, cid: runtime.snapshot.cid, generation },
      );
    }
    if (!pin)
      atomicPrivateWrite(pinPath, {
        daemon: profile.expectedInstanceId,
        name: role.identity,
        cid: runtime.snapshot.cid,
      });
    const identities = new ApplicationIdentityStore(
      { instanceId: profile.expectedInstanceId },
      { path: join(dir, 'application.json') },
    );
    await identities.add(role.identity);
    const bridgeDir = join(stateDir, '.ours-bridge');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    const capability = randomBytes(32).toString('hex'),
      socket = privateSocketPath(join(bridgeDir, `g${generation}.sock`));
    const cwd = role.cwd && existsSync(role.cwd) ? resolve(role.cwd) : resolve(stateDir);
    const privateState = [privateRuntimeRoot(), join(stateRoot(), 'private-file-delivery'), join(stateRoot(), 'assistant-chat'), profile.configPath, profile.credentialPath];
    let greetingKey:string|undefined;
    const personalRuntime = () => {
      const assignment = taskToolBinding(role, stateDir, runtime.snapshot.cid);
      return {
        role: role.name, dir: stateDir, cid: runtime.snapshot.cid ?? '', generation, capability,
        task: !!assignment, assignment, appResultChannel:()=>appResultChannel?.(), promptIds:()=>currentPrompt?.()??[],
      };
    };
    const { managedChatMember, activateAgentChat, verifiedAgentBinding } = await import('../assistant-chat/agent-scope.js');
    const chatMember = managedChatMember.getStore();
    const personal = () => role.name==='Assistant' ? verifiedChatBinding(personalRuntime())
      : chatMember&&!temporary&&!role.roomMemberStartup ? verifiedAgentBinding(personalRuntime()) : undefined;
    const ordinary = currentChatFileHandler({ role, cwd, store: new ArtifactStore(stateDir), sender: () => fileSender, privateState });
    const endpoint = await startMcpEndpoint({
      currentTurn: () => currentPrompt?.(),
      messages: (turn,source) => observeMessages?.(turn,source),
      managedRuntime: () => {
        const bound = personalRuntime();
        if (runtime.snapshot.generation !== generation || !['READY','SERVING'].includes(runtime.snapshot.phase)) return;
        try { agentActor(bound); return bound; } catch { return; }
      },
      teamInputs: async (id,team,brains) => (await import('../application/team-launch.js')).taskTeamInputs(configPath,id,team,brains),
      teamStart: async (taskId, assertCurrent, expectedAssistantSeal) => {
        await (await import('../application/team-launch.js')).preflightTeam(taskId, configPath);
        const { TaskRoomApplicationService } = await import('../application/task-room-service.js');
        assertCurrent();
        const result = await new TaskRoomApplicationService(configPath).ensureTaskWork({
          actor: agentActor(personalRuntime()), taskId, deferLayoutStart: true, expectedAssistantSeal,
        });
        return result.status;
      },
      teamReadiness: async (brains) => (await import('../application/team-probes.js')).readTeamReadiness(configPath,brains),
      socket,
      capability,
      generation,
      runtime,
      client,
      identities,
      remoteDaemonFiles: true,
      privateState,
      reminders: () => reminders,
      task: () => taskToolBinding(role, stateDir, runtime.snapshot.cid),
      status: () => {
        const base=statusToolBinding(role,stateDir,runtime.snapshot.cid),bound=personal();
        if(!bound)return base;
        return {...base,personal:bound,attachment:async id=>{
          const s=openChat(stateRoot());
          try{
            const [file]=staged(s,bound.scope,'assistant',[id]);
            return {id,name:file.name,media_type:file.mime,size:file.size,sha256:file.sha256};
          }finally{s.close()}
        }};
      },
      personal,
      chatTools:()=>!!chatMember&&!temporary&&supportsPersonalTools(role.name,stateDir),
      currentChatFile: async (input, extra, files) => {
        if (personal()) throw Error('Use fleet_assistant_stage_file and fleet_assistant_publish for the personal conversation');
        return ordinary(input, extra, files);
      },
      stage: async (input, extra, files) => {
        const bound = personal();
        if (!bound || !fileSender) throw Error('CURRENT_CHAT_DELIVERY_UNAVAILABLE');
        const path = chatFilePath(cwd, input.path);
        if (privateState.some(p => path === resolve(p) || path.startsWith(resolve(p) + '/'))) throw Error('PRIVATE_STATE_CANNOT_BE_SENT');
        return fileSender(input, extra.signal, async ctx => {
          const file = await stageFromBridge(bound, input, () => files.readChatFile(input.path, extra), privateState);
          return { ...ctx, ...file, mimeType: file.mime };
        }, role.permissions, 'stage');
      },
    });
    partialEndpoint = endpoint;
    const descriptor = join(bridgeDir, 'descriptor.json');
    atomicPrivateWrite(descriptor, { socket, capability, generation, role: role.name, identity: role.identity, cid: runtime.snapshot.cid,
      address: runtime.snapshot.cid, principalCid: principalCidOf(runtime.snapshot.cid!) });
    if (chatMember && !temporary && !role.roomMemberStartup && isSessionBackend(role.session)) {
      try {
        activateAgentChat(personalRuntime(), chatMember);
      } catch (error) {
        // Keep the supervised agent available. Never log the proof, raw JSON or credentials.
        const reason = error instanceof SyntaxError ? 'invalid chat record' : 'binding could not be verified';
        console.warn(`Personal chat unavailable for ${role.name}: ${reason}.`);
      }
    } else if (chatEnabled() && role.name === 'Assistant' && stateDir === join(stateRoot(),'agents','Assistant')
        && !personalRuntime().task && isSessionBackend(role.session)) activateChat(personalRuntime());
    return {
      runtime,
      descriptor,
      readFileReference: endpoint.readFileReference,
      privatePaths: [root, ...privateState],
      personalText:personal()?.personalText,
      beginGreeting:(creation)=>{
        if(role.name==='Assistant'||temporary||!chatMember?.personalScope)return;
        try{return greetingKey=pendingGreeting(personal(),creation)}
        catch{return undefined}
      },
      endGreeting:(output)=>{
        const key=greetingKey;
        greetingKey=undefined;
        if(!key||output===undefined)return;
        try{publishIntroduction(personal(),key,output)}catch{/* A closed chat never blocks startup. */}
      },
      setPersonalPrompt: (current,observe,channel)=>{currentPrompt=current;observeMessages=observe;appResultChannel=channel},
      setFileDelivery: sender => { fileSender = sender; },
      setReminders: backend => { reminders = backend; },
      close: async (terminal) => {
        try {
          fileSender = undefined;
          reminders = undefined;
          await endpoint.close();
          if (terminal) await runtime.terminal();
          else await runtime.suspend();
        } finally {
          try {
            await client.close();
          } finally {
            controller.unlock();
          }
        }
      },
    };
  } catch (error) {
    try {
      await partialEndpoint?.close();
    } finally {
      try {
        await closeClient?.();
      } finally {
        controller.unlock();
      }
    }
    throw error;
  }
}

/** Explicit trusted inventory migration: read and pin existing permanent CID, never bind. */
export async function preparePermanentAssignment(
  role: ResolvedRole,
  guard?:()=>void,
  beforeReuse?: () => void,
): Promise<'verified' | 'unverified'> {
  const profile = readClientProfile({ ...process.env, ...role.env });
  if (!profile) throw Error('MANAGED_OURS_REQUIRES_EXPLICIT_DAEMON_PROFILE');
  const client = await attachOursClient({
    endpoint: profile.endpoint,
    expectedInstanceId: profile.expectedInstanceId,
    credentialPath: profile.credentialPath,
    sessionMode: 'external',
    leaseToken: randomUUID(),
    requiredCapabilities: ['external-sessions-v1'],
    env: {},
  });
  try {
    guard?.();
    const rows = await client.listIdentities(),
      row = rows.find((r) => r.name === role.identity);
    guard?.();
    if (!row) return 'unverified';
    beforeReuse?.();
    if (row.type !== 'agent' || row.principal !== 'default' || row.temporary)
      throw Error('PERMANENT_ASSIGNMENT_NOT_AN_AGENT');
    const address = canonicalAddress(`${row.name}@${row.principalCid}`);
    const dir = join(privateRuntimeRoot(), binderKey(profile.expectedInstanceId, role.identity));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, 'identity-pin.json');
    if (existsSync(path)) {
      const old = JSON.parse(readFileSync(path, 'utf8'));
      if (
        typeof old.cid !== 'string' || canonicalAddress(old.cid) !== address ||
        old.daemon !== profile.expectedInstanceId ||
        old.name !== role.identity
      )
        throw Error('PERMANENT_ASSIGNMENT_PIN_MISMATCH');
    } else
      atomicPrivateWrite(path, {
        daemon: profile.expectedInstanceId,
        name: role.identity,
        cid: address,
      });
    return 'verified';
  } finally {
    try { await client.releaseLease(); } finally { await client.close(); }
  }
}
export function readRoomReadiness(
  roomCid: string,
  name: string,
): { room: string; invite: string; cid: string; generation: number } | undefined {
  try {
    return JSON.parse(
      readFileSync(
        join(privateRuntimeRoot(), 'room-inputs', binderKey(roomCid, name) + '.ready.json'),
        'utf8',
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** Explicit logical-instance termination, independent of harness/bridge transport. */
export async function releaseManagedAgent(role: ResolvedRole, expected?: { cid: string; action: string }): Promise<void> {
  const profile = readClientProfile({ ...process.env, ...role.env });
  if (!profile) throw Error('MANAGED_OURS_REQUIRES_EXPLICIT_DAEMON_PROFILE');
  const root = privateRuntimeRoot(),
    dir = join(root, binderKey(profile.expectedInstanceId, role.identity));
  if (!existsSync(join(dir, 'instance.json'))) {
    if (expected) throw Error('MEMBER_RUNTIME_RETIREMENT_MISSING');
    return;
  }
  const read = (file: string) => {
    const path = join(dir, file);
    if (expected) {
      assertSafeAncestors(dir);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw Error('MEMBER_RUNTIME_UNSAFE_PROOF');
    }
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  const instance = read('instance.json');
  if (expected) { read('state.json'); read('owner.json'); }
  if (instance.role !== role.name) throw Error('IDENTITY_ASSIGNED_TO_OTHER_ROLE');
  const controller = await RuntimeController.acquire(
    root,
    profile.expectedInstanceId,
    role.identity,
    instance.instance,
  );
  try {
    const state = controller.journal.read();
    if (expected && (!state || state.name !== role.identity || state.daemon !== profile.expectedInstanceId
        || state.instance !== instance.instance || state.lifetime !== 'temporary' || instance.temporary !== true
        || state.cid !== expected.cid || state.action !== expected.action))
      throw Error('MEMBER_RUNTIME_RETIREMENT_MISMATCH');
    if (!state) return;
    const owner = read('owner.json');
    if (owner.instance !== state.instance || typeof owner.token !== 'string' || !owner.token) throw Error('OWNER_RECORD_MISMATCH');
    if (state.phase === 'RELEASED') return;
    const client = await attachOursClient({
      endpoint: profile.endpoint,
      expectedInstanceId: profile.expectedInstanceId,
      credentialPath: profile.credentialPath,
      sessionMode: 'external',
      leaseToken: owner.token,
      requiredCapabilities: ['external-sessions-v1'],
    });
    try {
      const runtime = new AgentOursRuntime(
        {
          instance: state.instance,
          generation: state.generation,
          daemon: state.daemon,
          name: state.name,
          lifetime: state.lifetime,
          action: state.action,
          allowCreate: false,
          bio: '',
        },
        {
          client,
          journal: controller.journal,
          assertFence: controller.assertFence,
          now: Date.now,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        },
      );
      await runtime.terminal();
    } finally {
      await client.close();
    }
  } finally {
    controller.unlock();
  }
}
