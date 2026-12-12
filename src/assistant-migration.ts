/**
 * `ours-fleet migrate-assistant`: the default coordinator Agent `FleetCoordinator` becomes `Assistant`,
 * keeping its data.
 *
 * The Ours identity keeps its principal key and CID; only the name part of its address changes
 * (FleetCoordinator@P -> Assistant@P), through the SDK's stable-name rename, which keeps the identity's
 * history, unread and files and retires the old name (it never routes again; peers are not told). Fleet then
 * moves or rewrites everything it keeps under the old role ID, identity name or address, and renames the Agent
 * in the configuration. Nothing is deleted and nothing is created empty: a refusal changes nothing, and every
 * rewritten file is first copied into a private recovery backup.
 *
 * Offline only. The migration holds the same locks the supervisor, the web service and the Agent's own runtime
 * take, so it refuses while any of them runs and none of them can start until it finishes. A journal makes an
 * interrupted run resumable: running it again finishes it. Historical records (task Progress/Review authors,
 * audit logs, watchdog reports, sealed launch snapshots, deletion receipts) are left as they were.
 */
import {
  closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { attachOursClient } from '@ours.network/sdk/client';
import { agentDir, logsRoot, stateRoot, tmpRoot, watchdogsRoot } from './paths.js';
import { splitRootFor } from './config.js';
import { parseFleetDocument } from './config-yaml.js';
import { renderModelOntoSource } from './web/yaml-document-edit.js';
import { binderKey, atomicPrivateWrite } from './agent-ours/state.js';
import { privateRuntimeRoot } from './agent-ours/service.js';
import { acquireOwnerBinderLease, type OwnerBinderLease } from './owner-channel/binder.js';
import { acquireWebServerLock, type WebServerLock } from './web/lock.js';
import { catalogRoot, memberKey } from './supervisor/catalog.js';
import { statusesDir } from './statuses/status-store.js';
import { nativeParticipationRoot } from './native-participation.js';
import { readClientProfile } from './client-profile.js';
import { packagedPresetRoot } from './preset-bootstrap.js';
import { canonicalJson } from './canonical-json.js';
import { ASSISTANT_NAMING_FINGERPRINTS } from './preset-migration.js';

export const PREVIOUS_AGENT = 'FleetCoordinator';
export const ASSISTANT_AGENT = 'Assistant';
const STEPS = ['identity', 'runtime', 'agent-state', 'fleet-state', 'configuration'] as const;
type Step = typeof STEPS[number];

export class AssistantMigrationError extends Error {
  constructor(readonly code: string, message: string) { super(`${code}: ${message}`); }
}
const refuse = (code: string, message: string): never => { throw new AssistantMigrationError(code, message); };

interface Journal {
  version: 1;
  configPath: string;
  daemon: string;
  principalCid?: string;
  done: Step[];
  backup: string;
}
export interface AssistantMigrationResult {
  state: 'current' | 'absent' | 'planned' | 'migrated';
  write: boolean;
  actions: string[];
  backupPath?: string;
  address?: string;
}
interface StableRenameClient {
  renameStableIdentity(args: { name?: string; newName: string }): Promise<{ name: string; principalCid: string; address: string; renamed: boolean }>;
  listIdentities(): Promise<Array<{ name: string; principalCid: string }>>;
  close(): Promise<void>;
}
export interface AssistantMigrationHooks {
  /** Test seam: replaces the daemon client. */
  client?: () => Promise<StableRenameClient>;
  /** Test seam: called after each committed step (crash injection). */
  afterStep?: (step: Step) => void;
  lockTimeoutMs?: number;
}

const journalPath = () => join(stateRoot(), 'assistant-migration.json');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function readJournal(): Journal | undefined {
  if (!existsSync(journalPath())) return undefined;
  const j = readJson<Journal>(journalPath());
  if (j.version !== 1 || typeof j.configPath !== 'string' || typeof j.daemon !== 'string' || !Array.isArray(j.done)
      || typeof j.backup !== 'string') refuse('ASSISTANT_MIGRATION_JOURNAL_DAMAGED', `${journalPath()} is damaged; nothing was changed`);
  return j;
}

/** The Agent's daemon profile, read the way its runtime reads it. */
function agentProfile(root: string): ReturnType<typeof readClientProfile> {
  const file = join(root, 'agents', `${PREVIOUS_AGENT}.yaml`);
  const value = existsSync(file) ? parseFleetDocument(file, readFileSync(file, 'utf8'), 'strict').value : {};
  const env = isMap(value) && isMap(value.env) ? value.env as Record<string, string> : {};
  const profile = readClientProfile({ ...process.env, ...env });
  if (!profile) refuse('ASSISTANT_MIGRATION_NO_DAEMON_PROFILE', 'the Agent has no explicit Ours daemon profile');
  return profile!;
}

/**
 * Copy `path` into the recovery backup: Fleet state under `state/` (relative to the state root),
 * configuration under `configuration/` (relative to the configuration's directory).
 */
function backup(journal: Journal, path: string, base: string): void {
  if (!existsSync(path)) return;
  const target = join(journal.backup, base === stateRoot() ? 'state' : 'configuration', relative(base, path));
  if (existsSync(target)) return; // a resumed run keeps the first, pre-migration copy
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  cpSync(path, target, { recursive: true, preserveTimestamps: true, errorOnExist: true });
}

function rewriteJson(journal: Journal, path: string, edit: (value: Record<string, unknown>) => boolean): boolean {
  if (!existsSync(path)) return false;
  const value = readJson<Record<string, unknown>>(path);
  if (!edit(value)) return false;
  backup(journal, path, stateRoot());
  atomicPrivateWrite(path, value);
  return true;
}

function move(from: string, to: string): 'moved' | 'done' | 'absent' {
  if (existsSync(to) && !existsSync(from)) return 'done';
  if (!existsSync(from)) return 'absent';
  if (existsSync(to)) refuse('ASSISTANT_COLLISION', `${to} already exists; nothing there was changed`);
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  renameSync(from, to);
  return 'moved';
}

// ----- quiescence ---------------------------------------------------------------------------------------
async function quiesce(daemon: string, timeoutMs: number): Promise<() => void> {
  const held: Array<OwnerBinderLease | WebServerLock> = [];
  const releaseAll = () => { for (const lock of held.reverse()) try { lock.release(); } catch { /* best effort */ } };
  const take = async (dir: string, role: string, identity: string, what: string) => {
    try { held.push(await acquireOwnerBinderLease(dir, role, identity, {}, timeoutMs)); }
    catch { releaseAll(); refuse('ASSISTANT_MIGRATION_SERVICES_RUNNING', `${what} is running; stop Fleet (ours-fleet down, and the web and watchdog services) and run this again`); }
  };
  await take(join(stateRoot(), 'supervisor'), 'fleet-manager', 'fleet-manager', 'the Fleet supervisor');
  await take(join(stateRoot(), 'supervisor', 'workers', memberKey(PREVIOUS_AGENT, 'permanent')), 'fleet-member', memberKey(PREVIOUS_AGENT, 'permanent'), `the ${PREVIOUS_AGENT} member`);
  const runtime = join(privateRuntimeRoot(), binderKey(daemon, PREVIOUS_AGENT));
  if (existsSync(runtime)) await take(runtime, 'agent-ours', PREVIOUS_AGENT, `the ${PREVIOUS_AGENT} runtime`);
  try { held.push(acquireWebServerLock()); }
  catch { releaseAll(); refuse('ASSISTANT_MIGRATION_SERVICES_RUNNING', 'the Fleet web service is running; stop it and run this again'); }
  for (const watchdog of existsSync(watchdogsRoot()) ? readdirSync(watchdogsRoot()) : []) {
    const owner = join(watchdogsRoot(), watchdog, '.run-lock', 'owner.json');
    if (!existsSync(owner)) continue;
    const pid = (() => { try { return readJson<{ pid?: number }>(owner).pid; } catch { return undefined; } })();
    if (typeof pid === 'number' && (() => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } })()) {
      releaseAll(); refuse('ASSISTANT_MIGRATION_SERVICES_RUNNING', `watchdog '${watchdog}' is running; stop the watchdog service and run this again`);
    }
  }
  const pidFile = join(agentDir(PREVIOUS_AGENT), '.supervisor-run.json');
  if (existsSync(pidFile)) {
    const pid = (() => { try { return readJson<{ pid?: number }>(pidFile).pid; } catch { return undefined; } })();
    if (typeof pid === 'number' && pid !== process.pid && (() => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } })()) {
      releaseAll(); refuse('ASSISTANT_MIGRATION_SERVICES_RUNNING', `${PREVIOUS_AGENT} is running (pid ${pid}); stop it and run this again`);
    }
  }
  return releaseAll;
}

// ----- planning ------------------------------------------------------------------------------------------
function plan(root: string, daemon: string): string[] {
  const actions = [`Rename Ours identity ${PREVIOUS_AGENT} to ${ASSISTANT_AGENT} (same principal CID, history and files; the old address is retired)`];
  const runtime = join(privateRuntimeRoot(), binderKey(daemon, PREVIOUS_AGENT));
  if (existsSync(runtime)) actions.push(`Move ${runtime} -> ${join(privateRuntimeRoot(), binderKey(daemon, ASSISTANT_AGENT))}`);
  if (existsSync(agentDir(PREVIOUS_AGENT))) actions.push(`Move ${agentDir(PREVIOUS_AGENT)} -> ${agentDir(ASSISTANT_AGENT)}`);
  actions.push(`Move ${join(root, 'agents', `${PREVIOUS_AGENT}.yaml`)} -> ${join(root, 'agents', `${ASSISTANT_AGENT}.yaml`)}`);
  actions.push(`Rewrite every coordinator, watch, oversee and loop reference to ${PREVIOUS_AGENT} in ${dirname(root)}`);
  actions.push(`Move the Owner feed statuses, supervisor member, terminal-session coordinator, managed-CLI holders and live temporary members' coordinator to ${ASSISTANT_AGENT}`);
  return actions;
}

function preflight(configPath: string, root: string, daemon: string, journal: Journal | undefined): void {
  const previous = join(root, 'agents', `${PREVIOUS_AGENT}.yaml`), next = join(root, 'agents', `${ASSISTANT_AGENT}.yaml`);
  if (journal) {
    if (journal.configPath !== configPath || journal.daemon !== daemon)
      refuse('ASSISTANT_MIGRATION_JOURNAL_MISMATCH', `an unfinished migration belongs to ${journal.configPath}; finish it with that configuration`);
    return;
  }
  if (existsSync(next)) refuse('ASSISTANT_COLLISION', `${next} already exists beside ${previous}; resolve which Agent is the coordinator first`);
  const value = parseFleetDocument(previous, readFileSync(previous, 'utf8'), 'strict').value;
  if (isMap(value) && value.identity !== undefined && value.identity !== PREVIOUS_AGENT)
    refuse('ASSISTANT_CUSTOM_IDENTITY', `${previous} uses the custom identity '${String(value.identity)}'; it is not the default coordinator`);
  for (const path of [agentDir(ASSISTANT_AGENT), join(privateRuntimeRoot(), binderKey(daemon, ASSISTANT_AGENT)),
    join(catalogRoot(), `${memberKey(ASSISTANT_AGENT, 'permanent')}.json`)])
    if (existsSync(path)) refuse('ASSISTANT_COLLISION', `${path} already exists; nothing was changed`);
}

// ----- steps -----------------------------------------------------------------------------------------------
async function renameIdentity(journal: Journal, hooks: AssistantMigrationHooks, root: string): Promise<void> {
  // The Agent's own durable owner token, when it has one, so a lease its stopped runtime still holds is ours.
  const owner = join(privateRuntimeRoot(), binderKey(journal.daemon, PREVIOUS_AGENT), 'owner.json');
  const token = existsSync(owner) ? (() => { try { return readJson<{ token?: unknown }>(owner).token; } catch { return undefined; } })() : undefined;
  const connect = async (asOwner: boolean): Promise<StableRenameClient> => {
    if (hooks.client) return hooks.client();
    const profile = agentProfile(root);
    return await attachOursClient({
      endpoint: profile.endpoint, expectedInstanceId: profile.expectedInstanceId, credentialPath: profile.credentialPath,
      requiredCapabilities: ['identity-stable-rename-v1'],
      ...(asOwner && typeof token === 'string' ? { sessionMode: 'external' as const, leaseToken: token } : {}),
    }) as unknown as StableRenameClient;
  };
  let client = await connect(true);
  try {
    const rows = await client.listIdentities();
    const next = rows.find(row => row.name === ASSISTANT_AGENT), previous = rows.find(row => row.name === PREVIOUS_AGENT);
    // Renamed by an earlier, interrupted run of this journal.
    if (next && !previous) { journal.principalCid = next.principalCid.toLowerCase(); atomicPrivateWrite(journalPath(), journal); return; }
    if (next && previous) refuse('ASSISTANT_COLLISION', `the Ours daemon already has an identity '${ASSISTANT_AGENT}'; nothing was changed`);
    if (!previous) refuse('ASSISTANT_MIGRATION_NO_IDENTITY', `the Ours daemon has no identity '${PREVIOUS_AGENT}'`);
    let result;
    try { result = await client.renameStableIdentity({ name: PREVIOUS_AGENT, newName: ASSISTANT_AGENT }); }
    catch (error) {
      // A retired owner token cannot act; with no live owner left, an ordinary local caller may.
      if ((error as { code?: string }).code !== 'BINDING_REASSIGNED' || hooks.client) throw error;
      await client.close(); client = await connect(false);
      result = await client.renameStableIdentity({ name: PREVIOUS_AGENT, newName: ASSISTANT_AGENT });
    }
    journal.principalCid = result.principalCid.toLowerCase();
    atomicPrivateWrite(journalPath(), journal);
  } finally { await client.close(); }
}

function moveRuntime(journal: Journal): void {
  const P = journal.principalCid!;
  const from = join(privateRuntimeRoot(), binderKey(journal.daemon, PREVIOUS_AGENT));
  const to = join(privateRuntimeRoot(), binderKey(journal.daemon, ASSISTANT_AGENT));
  if (existsSync(from)) backup(journal, from, stateRoot());
  move(from, to);
  if (!existsSync(to)) return;
  const oldAddress = (cid: unknown) => typeof cid === 'string' && cid.toLowerCase() === `${PREVIOUS_AGENT}@${P}`.toLowerCase();
  const newAddress = `${ASSISTANT_AGENT}@${P}`;
  rewriteJson(journal, join(to, 'instance.json'), v => v.role === PREVIOUS_AGENT ? (v.role = ASSISTANT_AGENT, true) : false);
  rewriteJson(journal, join(to, 'identity-pin.json'), v => {
    if (v.name !== PREVIOUS_AGENT) return false;
    v.name = ASSISTANT_AGENT; if (oldAddress(v.cid)) v.cid = newAddress; return true;
  });
  rewriteJson(journal, join(to, 'state.json'), v => {
    if (v.name !== PREVIOUS_AGENT) return false;
    v.name = ASSISTANT_AGENT; if (oldAddress(v.cid)) v.cid = newAddress;
    for (const key of ['room', 'admissionIntent']) if (isMap(v[key]) && oldAddress((v[key] as Record<string, unknown>).agentCid))
      (v[key] as Record<string, unknown>).agentCid = newAddress;
    return true;
  });
}

function moveAgentState(journal: Journal): void {
  const P = journal.principalCid!;
  const from = agentDir(PREVIOUS_AGENT), to = agentDir(ASSISTANT_AGENT);
  move(from, to);
  if (!existsSync(to)) return;
  const oldAddress = `${PREVIOUS_AGENT}@${P}`.toLowerCase(), newAddress = `${ASSISTANT_AGENT}@${P}`;
  const isOld = (cid: unknown) => typeof cid === 'string' && cid.toLowerCase() === oldAddress;
  const identity = join(to, '.identity');
  const identityText = existsSync(identity) ? readFileSync(identity, 'utf8') : '';
  if (identityText.trim() === PREVIOUS_AGENT) {
    backup(journal, identity, stateRoot());
    atomicText(identity, identityText.replace(PREVIOUS_AGENT, ASSISTANT_AGENT));
  }
  rewriteJson(journal, join(to, '.ours-bridge', 'descriptor.json'), v => {
    let changed = false;
    for (const key of ['role', 'identity']) if (v[key] === PREVIOUS_AGENT) { v[key] = ASSISTANT_AGENT; changed = true; }
    for (const key of ['cid', 'address']) if (isOld(v[key])) { v[key] = newAddress; changed = true; }
    return changed;
  });
  rewriteJson(journal, join(to, '.self-reminders.json'), v => {
    if (!isMap(v.owner) || v.owner.role !== PREVIOUS_AGENT) return false;
    v.owner.role = ASSISTANT_AGENT; if (isOld(v.owner.cid)) v.owner.cid = newAddress; return true;
  });
  rewriteJson(journal, join(to, '.permission-bindings.json'), v => {
    let changed = false;
    for (const binding of Object.values(v)) if (isMap(binding)) {
      if (binding.role === PREVIOUS_AGENT) { binding.role = ASSISTANT_AGENT; changed = true; }
      if (isOld(binding.identityCid)) { binding.identityCid = newAddress; changed = true; }
    }
    return changed;
  });
  rewriteJson(journal, join(to, '.scheduled-loops.json'), v => v.role === PREVIOUS_AGENT ? (v.role = ASSISTANT_AGENT, true) : false);
  rewriteJson(journal, join(to, '.generated-agent-source.json'), v => {
    if (typeof v.agentPath !== 'string' || !v.agentPath.endsWith(`/agents/${PREVIOUS_AGENT}.yaml`)) return false;
    v.agentPath = v.agentPath.slice(0, -`${PREVIOUS_AGENT}.yaml`.length) + `${ASSISTANT_AGENT}.yaml`; return true;
  });
  // The App chat ledger: same events, labelled with the new Agent ID.
  const ledger = join(to, '.conversation');
  if (existsSync(ledger)) for (const name of readdirSync(ledger).filter(n => n.endsWith('.jsonl'))) {
    const file = join(ledger, name), text = readFileSync(file, 'utf8');
    const token = `"roleId":${JSON.stringify(PREVIOUS_AGENT)}`;
    if (!text.includes(token)) continue;
    backup(journal, file, stateRoot());
    atomicText(file, text.split(token).join(`"roleId":${JSON.stringify(ASSISTANT_AGENT)}`));
  }
}

/** Durable same-mode replacement of a text file. */
function atomicText(path: string, text: string): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, 'wx', statSync(path).mode & 0o777);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  const parent = openSync(dirname(path), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function moveFleetState(journal: Journal): void {
  const P = journal.principalCid!;
  const oldAddress = `${PREVIOUS_AGENT}@${P}`, newAddress = `${ASSISTANT_AGENT}@${P}`;
  // Owner feed statuses: the directory is the author's address.
  const statuses = statusesDir();
  const fromStatuses = existsSync(statuses) ? readdirSync(statuses).find(n => n.toLowerCase() === oldAddress.toLowerCase()) : undefined;
  if (fromStatuses) {
    const to = join(statuses, newAddress);
    move(join(statuses, fromStatuses), to);
  }
  const toStatuses = join(statuses, newAddress);
  if (existsSync(toStatuses)) for (const name of readdirSync(toStatuses).filter(n => n.endsWith('.json'))) {
    rewriteJson(journal, join(toStatuses, name), v => {
      if (!isMap(v.author)) return false;
      let changed = false;
      if (v.author.role === PREVIOUS_AGENT) { v.author.role = ASSISTANT_AGENT; changed = true; }
      if (typeof v.author.identity_cid === 'string' && v.author.identity_cid.toLowerCase() === oldAddress.toLowerCase()) { v.author.identity_cid = newAddress; changed = true; }
      if (v.author.display_name === PREVIOUS_AGENT) { v.author.display_name = ASSISTANT_AGENT; changed = true; }
      return changed;
    });
  }
  rmSync(join(statuses, '.locks', oldAddress), { recursive: true, force: true });
  // Supervisor member record.
  const fromMember = join(catalogRoot(), `${memberKey(PREVIOUS_AGENT, 'permanent')}.json`);
  const toMember = join(catalogRoot(), `${memberKey(ASSISTANT_AGENT, 'permanent')}.json`);
  if (existsSync(fromMember)) {
    backup(journal, fromMember, stateRoot());
    const member = readJson<Record<string, unknown>>(fromMember);
    if (existsSync(toMember)) refuse('ASSISTANT_COLLISION', `${toMember} already exists`);
    atomicPrivateWrite(toMember, { ...member, key: memberKey(ASSISTANT_AGENT, 'permanent'), name: ASSISTANT_AGENT, dir: agentDir(ASSISTANT_AGENT), pid: undefined });
    rmSync(fromMember);
  }
  // Terminal-session coordinator, per daemon profile.
  const participation = nativeParticipationRoot();
  if (existsSync(participation)) for (const profile of readdirSync(participation)) {
    rewriteJson(journal, join(participation, profile, 'coordinator.json'), v => v.agent === PREVIOUS_AGENT ? (v.agent = ASSISTANT_AGENT, true) : false);
  }
  // Managed-CLI generated policy holders.
  rewriteJson(journal, join(stateRoot(), 'managed-cli', 'registry.json'), v => {
    let changed = false;
    if (isMap(v.files)) for (const file of Object.values(v.files)) if (isMap(file) && Array.isArray(file.holders))
      file.holders = file.holders.map(h => h === PREVIOUS_AGENT ? (changed = true, ASSISTANT_AGENT) : h);
    return changed;
  });
  // Live temporary members name their coordinator in their resolved role.
  if (existsSync(tmpRoot())) for (const member of readdirSync(tmpRoot())) {
    const file = join(tmpRoot(), member, 'role.yaml');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const value = parseFleetDocument(file, text, 'strict').value;
    if (!isMap(value) || value.coordinator !== PREVIOUS_AGENT) continue;
    backup(journal, file, stateRoot());
    atomicText(file, renderModelOntoSource(text, { ...value, coordinator: ASSISTANT_AGENT } as never));
  }
  const fromLog = join(logsRoot(), `${PREVIOUS_AGENT}.log`), toLog = join(logsRoot(), `${ASSISTANT_AGENT}.log`);
  if (existsSync(fromLog) && !existsSync(toLog)) renameSync(fromLog, toLog);
}

// Configuration references to the Agent ID.
function renameReferences(value: unknown, fleetDocument: boolean): { value: unknown; changed: boolean } {
  let changed = false;
  const swap = (v: unknown) => v === PREVIOUS_AGENT ? (changed = true, ASSISTANT_AGENT) : v;
  const agent = (v: Record<string, unknown>) => {
    if ('coordinator' in v) v.coordinator = swap(v.coordinator);
    if (isMap(v.overrides) && 'coordinator' in v.overrides) v.overrides.coordinator = swap(v.overrides.coordinator);
    if (Array.isArray(v.oversee)) v.oversee = v.oversee.map(o => isMap(o) ? { ...o, agent: swap(o.agent) } : swap(o));
  };
  const copy = structuredClone(value);
  if (!isMap(copy)) return { value: copy, changed };
  agent(copy);
  if (fleetDocument) {
    if (isMap(copy.watchdogs)) for (const w of Object.values(copy.watchdogs)) if (isMap(w)) {
      if ('coordinator' in w) w.coordinator = swap(w.coordinator);
      if (Array.isArray(w.watch)) w.watch = w.watch.map(swap);
      if (isMap(w.agent) && 'ref' in w.agent) w.agent.ref = swap(w.agent.ref);
    }
    if (isMap(copy.loops)) for (const l of Object.values(copy.loops)) if (isMap(l) && Array.isArray(l.roles)) l.roles = l.roles.map(swap);
    if (isMap(copy.agents)) for (const a of Object.values(copy.agents)) if (isMap(a)) agent(a);
  }
  return { value: copy, changed };
}

function migrateConfiguration(journal: Journal, configPath: string, root: string): void {
  const rewrite = (file: string, fleetDocument: boolean) => {
    const text = readFileSync(file, 'utf8');
    const parsed = parseFleetDocument(file, text, 'strict').value;
    const { value, changed } = renameReferences(parsed, fleetDocument);
    if (!changed) return;
    backup(journal, file, dirname(root));
    atomicText(file, renderModelOntoSource(text, value as never));
  };
  const previous = join(root, 'agents', `${PREVIOUS_AGENT}.yaml`), next = join(root, 'agents', `${ASSISTANT_AGENT}.yaml`);
  if (existsSync(previous)) {
    backup(journal, previous, dirname(root));
    const text = readFileSync(previous, 'utf8');
    const value = parseFleetDocument(previous, text, 'strict').value;
    if (isMap(value) && value.identity === PREVIOUS_AGENT) {
      const { identity: _identity, ...rest } = value;
      atomicText(previous, renderModelOntoSource(text, rest as never));
    }
    move(previous, next);
  }
  rewrite(configPath, true);
  for (const kind of ['agents', 'agent_templates']) {
    const dir = join(root, kind);
    if (existsSync(dir)) for (const name of readdirSync(dir).filter(n => /\.ya?ml$/i.test(n))) rewrite(join(dir, name), false);
  }
  // Untouched packaged Room Layouts adopt the current text (Room Templates and charters follow migrate-role-defaults).
  for (const [path, previousHashes] of Object.entries(ASSISTANT_NAMING_FINGERPRINTS)) {
    if (!path.startsWith('room_layouts/')) continue;
    const file = join(root, path), packaged = join(packagedPresetRoot(), 'fleet', path);
    if (!existsSync(file) || !existsSync(packaged)) continue;
    const hash = sha(canonicalJson(parseFleetDocument(file, readFileSync(file, 'utf8'), 'strict').value));
    if (!previousHashes.includes(hash)) continue;
    backup(journal, file, dirname(root));
    atomicText(file, readFileSync(packaged, 'utf8'));
  }
}

/**
 * Dry run (default) or apply (`write`) the FleetCoordinator -> Assistant migration for one configuration.
 * Already migrated: `current`. No previous coordinator Agent: `absent`. Both report nothing to do.
 */
export async function migrateToAssistant(configuration: string, options: { write?: boolean } = {}, hooks: AssistantMigrationHooks = {}): Promise<AssistantMigrationResult> {
  const configPath = configuration;
  const root = splitRootFor(configPath);
  const journal = readJournal();
  const previous = join(root, 'agents', `${PREVIOUS_AGENT}.yaml`), next = join(root, 'agents', `${ASSISTANT_AGENT}.yaml`);
  if (!journal && !existsSync(previous)) return { state: existsSync(next) ? 'current' : 'absent', write: !!options.write, actions: [] };
  if (!existsSync(root) || !lstatSync(root).isDirectory()) refuse('ASSISTANT_MIGRATION_NO_CONFIGURATION', `${root} is not a configuration directory`);
  const daemon = journal?.daemon ?? agentProfile(root).expectedInstanceId;
  preflight(configPath, root, daemon, journal);
  const actions = plan(root, daemon);
  if (!options.write) return { state: 'planned', write: false, actions };
  const release = await quiesce(daemon, hooks.lockTimeoutMs ?? 1_000);
  try {
    const active: Journal = journal ?? {
      version: 1, configPath, daemon, done: [],
      backup: join(stateRoot(), `assistant-migration-backup-${new Date().toISOString().replace(/[^0-9]/g, '')}-${process.pid}`),
    };
    if (!journal) { mkdirSync(active.backup, { recursive: true, mode: 0o700 }); atomicPrivateWrite(journalPath(), active); }
    const run: Record<Step, () => Promise<void> | void> = {
      identity: () => renameIdentity(active, hooks, root),
      runtime: () => moveRuntime(active),
      'agent-state': () => moveAgentState(active),
      'fleet-state': () => moveFleetState(active),
      configuration: () => migrateConfiguration(active, configPath, root),
    };
    for (const step of STEPS) {
      if (active.done.includes(step)) continue;
      await run[step]();
      active.done.push(step);
      atomicPrivateWrite(journalPath(), active);
      hooks.afterStep?.(step);
    }
    rmSync(journalPath());
    return { state: 'migrated', write: true, actions, backupPath: active.backup, address: `${ASSISTANT_AGENT}@${active.principalCid}` };
  } finally { release(); }
}
