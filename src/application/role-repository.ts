import { isSessionBackend } from '../session/backends.js';
import {instructionsPending} from '../assistant-chat/session-binding.js';
import {savedPermission} from '../permission-status.js';
import { DURABLE_SESSION_FILE } from '../temp-lifecycle.js';
import { getAdapter, startsNewConversation } from '../harness/registry.js';

const harnessResumes = (harness: string) => { try { return getAdapter(harness).supportsResume; } catch { return true; } };
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'yaml';
import {
  loadConfig, resolveSnapshotMonitor, resolvePermissions, ROLE_NAME_RE,
  type ResolvedRole, type RoleConfig,
  type SessionBackendId,
} from '../config.js';
import { agentsRoot, tmpRoot, agentDir } from '../paths.js';
import type { RoleRecord, ResolvedRoleView, Problem } from './types.js';
import { readSpawnLineage } from '../web/topology.js';

const MAX_SNAPSHOT_BYTES = 256 * 1024;

function retainedTaskId(dir: string, name: string): string | undefined {
  try {
    const path = join(dir, '.temp-supervisor.json');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) return undefined;
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const id = record?.taskOwner?.taskId;
    return record?.version === 1 && record?.role === name && typeof id === 'string'
      && /^[0-9a-z]{9}[0-9a-f]{8}$/.test(id) ? id : undefined;
  } catch { return undefined; }
}

export interface RoleRepositoryOptions {
  configPath?: string;
  permanentRoot?: string;
  temporaryRoot?: string;
  probeBackend?: (name: string, intended?: SessionBackendId) => Promise<{
    acp?: boolean;
    backend?: SessionBackendId;
  }>;
  concurrency?: number;
  timeoutMs?: number;
}

function safeDirs(root: string, strict = false): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && ROLE_NAME_RE.test(entry.name))
      .map(entry => entry.name);
  } catch (error) { if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return []; }
}

function view(role: ResolvedRole): ResolvedRoleView {
  const options = role.harness_options as Record<string, unknown> | undefined;
  return {
    name: role.name, harness: role.harness, session: role.session, identity: role.identity,
    mission: role.mission, coordinator: role.coordinator, model: role.model,
    cwd: role.cwd ? redactHome(role.cwd) : undefined,
    permissions: role.permissions, approvalSource: role.approvalSource ?? 'unknown',
    savedAccess:savedPermission(role),
    nativeRuntime: {
      ...(typeof options?.approval === 'string' ? { approval: options.approval } : {}),
      ...(typeof options?.permission_mode === 'string' ? { permissionMode: options.permission_mode } : {}),
      ...(typeof options?.sandbox === 'string' ? { sandbox: options.sandbox } : {}),
    },
    oversee: role.oversee,
  };
}

function redactHome(path: string): string {
  const home = process.env.OURS_FLEET_HOME;
  return home && (path === home || path.startsWith(home + '/')) ? `~${path.slice(home.length)}` : path;
}

function snapshot(path: string, name: string): { role?: ResolvedRole; problem?: Problem } {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SNAPSHOT_BYTES)
      throw new Error('snapshot is not a bounded regular file');
    const raw = parse(readFileSync(path, 'utf8')) as RoleConfig & Partial<ResolvedRole>;
    if (!raw || typeof raw !== 'object') throw new Error('snapshot must be a mapping');
    if ((raw.session as string | undefined) === 'tmux') throw new Error(
      'session: tmux is no longer supported; use session: acp with the Codex or Claude Code adapter');
    if (raw.session !== undefined && !isSessionBackend(raw.session))
      throw new Error(
        `unsupported session '${String(raw.session)}'; expected session: acp or codex-app-server`);
    const session: SessionBackendId = raw.session ?? 'acp';
    return {
      role: {
        ...raw, name, harness: typeof raw.harness === 'string' ? raw.harness : 'claude-code',
        session, identity: typeof raw.identity === 'string' ? raw.identity : name,
        permissions: resolvePermissions(undefined, raw.permissions),
        permissionsDeclared: raw.permissions !== undefined,
        monitor: resolveSnapshotMonitor(raw.monitor),
        sourceFile: '(temp)',
      },
    };
  } catch (error) {
    return {
      problem: {
        code: 'corrupt_temp_snapshot', severity: 'error', source: 'role.yaml',
        detail: `temporary snapshot is unreadable: ${(error as Error).message}`,
      },
    };
  }
}

async function boundedMap<T, R>(
  values: T[], limit: number, fn: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await fn(values[index]);
    }
  }));
  return results;
}

export class RoleRepository {
  constructor(private readonly options: RoleRepositoryOptions = {}) {}

  async list(strict = false): Promise<RoleRecord[]> {
    const scan = this.scan(strict);
    const names = [...new Set([...scan.configuredByName.keys(), ...scan.permanent, ...scan.temporary])].sort();
    return boundedMap(names, this.options.concurrency ?? 8, name => this.record(scan, name, strict));
  }

  // One role's record is built from its own state and probe; the other roles are never probed.
  async get(id: string, options: { probeBackend?: boolean } = {}): Promise<RoleRecord | undefined> {
    if (!ROLE_NAME_RE.test(id)) return undefined;
    const scan = this.scan(false);
    if (!scan.configuredByName.has(id) && !scan.permanent.has(id) && !scan.temporary.has(id)) return undefined;
    return this.record(scan, id, false, options.probeBackend);
  }

  private scan(strict: boolean) {
    const permanentRoot = this.options.permanentRoot ?? agentsRoot();
    const temporaryRoot = this.options.temporaryRoot ?? tmpRoot();
    let configured: ResolvedRole[] = [];
    let configProblem: Problem | undefined;
    try { configured = loadConfig(this.options.configPath).roles; }
    catch (error) {
      if (strict) throw error;
      configProblem = { code: 'config_invalid', severity: 'error', source: 'config', detail: (error as Error).message };
    }
    return {
      temporaryRoot, configProblem,
      permanent: new Set(safeDirs(permanentRoot, strict)),
      temporary: new Set(safeDirs(temporaryRoot, strict)),
      configuredByName: new Map(configured.map(role => [role.name, role])),
    };
  }

  private async record(scan: ReturnType<RoleRepository['scan']>, name: string, strict: boolean, probeBackend = true): Promise<RoleRecord> {
    const { temporaryRoot, configProblem } = scan;
    const config = scan.configuredByName.get(name);
    const inPermanent = scan.permanent.has(name);
    // A configured role owns only permanent state. Never substitute a
    // same-named temporary worker's identity, socket, history or lineage.
    const temporaryExists = scan.temporary.has(name);
    const inTemporary = !config && temporaryExists;
    const problems: Problem[] = configProblem ? [configProblem] : [];
    if (config && inPermanent && !startsNewConversation(config.harness) && instructionsPending(agentDir(name),config)) problems.push({
      code:'instructions_pending',severity:'warning',detail:'Changed instructions have not been applied to this conversation.',
    });
    let tempRole: ResolvedRole | undefined;
    let stateHealth: RoleRecord['stateHealth'] = inPermanent || inTemporary ? 'present' : 'missing';
    if (inTemporary) {
      const read = snapshot(join(temporaryRoot, name, 'role.yaml'), name);
      tempRole = read.role;
      if (strict && read.problem) throw new Error('temporary role snapshot unavailable');
      if (read.problem) { problems.push(read.problem); stateHealth = 'corrupt'; }
    }
    if ((config || inPermanent) && temporaryExists)
      problems.push({ code: 'duplicate_state', severity: 'error', detail: 'permanent and temporary roles share a name' });
    const intended = config?.session ?? tempRole?.session;
    const detected = probeBackend ? await this.detect(name, intended) : 'none';
    if (intended && detected !== 'none' && detected !== intended && detected !== 'ambiguous')
      problems.push({
        code: 'backend_mismatch', severity: 'warning',
        detail: `configured ${intended}, detected ${detected}`,
      });
    const stateRef = inTemporary ? { lifetime: 'temporary' as const }
      : inPermanent ? { lifetime: 'permanent' as const } : undefined;
    const tempStateDir = inTemporary ? join(temporaryRoot, name) : undefined;
    const taskId = !config && tempStateDir ? retainedTaskId(tempStateDir, name) : undefined;
    return {
      id: name,
      lifetime: config ? 'permanent' : inTemporary ? 'temporary' : 'orphan',
      configured: Boolean(config),
      ...(config && startsNewConversation(config.harness) ? {contextResume:false as const}:{}),
      ...(taskId ? { taskId } : {}),
      ...(!config && !taskId && tempStateDir && existsSync(join(tempStateDir, DURABLE_SESSION_FILE)) ? {
        durableSession: true as const,
        // Hermes cannot continue a conversation: Start begins a new one in the same kept session.
        ...(tempRole?.harness && !harnessResumes(tempRole.harness) ? { contextResume: false as const } : {}),
      } : {}),
      config: config ? view(config) : tempRole ? view(tempRole) : undefined,
      stateRef,
      stateHealth,
      configuredBackend: intended,
      detectedBackend: detected,
      compatibility: { compatible: true },
      problems,
      lineage: tempStateDir ? readSpawnLineage(tempStateDir) : undefined,
    };
  }

  stateDir(record: RoleRecord): string | undefined {
    if (!record.stateRef) return undefined;
    const root = record.stateRef.lifetime === 'temporary'
      ? (this.options.temporaryRoot ?? tmpRoot()) : (this.options.permanentRoot ?? agentsRoot());
    const candidate = join(root, record.id);
    try {
      const canonicalRoot = realpathSync(root);
      const canonical = realpathSync(candidate);
      const rel = relative(canonicalRoot, canonical);
      if (rel.startsWith('..') || rel === '') return rel === '' ? undefined : undefined;
      return canonical;
    } catch { return undefined; }
  }

  private async detect(name: string, intended?: SessionBackendId): Promise<RoleRecord['detectedBackend']> {
    if (!this.options.probeBackend) return intended ?? 'none';
    const timeoutMs = this.options.timeoutMs ?? 2_000;
    const result: { acp?: boolean; backend?: SessionBackendId } = await Promise.race([
      this.options.probeBackend(name, intended),
      new Promise<{ acp?: boolean; backend?: SessionBackendId }>(resolve =>
        setTimeout(() => resolve({ acp: false }), timeoutMs)),
    ]).catch(() => ({ acp: false } as { acp?: boolean; backend?: SessionBackendId }));
    if (result.backend) return result.backend;
    if (result.acp) return 'acp';
    return 'none';
  }
}
