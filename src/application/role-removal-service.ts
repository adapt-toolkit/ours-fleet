import { randomUUID } from 'node:crypto';
import { isDurableSession } from '../temp-lifecycle.js';
import { isRoleHidden } from '../session-hidden.js';
import type { SessionRemovalService } from './session-removal.js';
import { retireNotificationTarget } from '../notifications/target-cleanup.js';
import { agentInstance } from '../notifications/agent-instance.js';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadConfig, ROLE_NAME_RE } from '../config.js';
import { agentDir, stateRoot } from '../paths.js';
import { assertStandaloneRoleRemoval, rmRole, type OpsDeps } from '../ops.js';
import { FleetError } from './errors.js';
import { removeReminderState } from '../reminders/store.js';
import { provesGeneratedAgentSource } from '../generated-agent-source.js';

export interface LocalRemovalOptions {
  coordinatorAcknowledged?: boolean;
  actionId?: string;
}
interface RemovalInput extends LocalRemovalOptions {
  role: string;
  confirmation?: string;
  confirmed?: boolean;
  guard?: () => void;
  requireSaved?: boolean;
}
export interface RoleRemovalPreview {
  restorable?: true;
  dependents?: string[];
  role: string;
  configured: boolean;
  lifetime: 'permanent' | 'temporary' | 'orphan';
  effects: string[];
  confirmation: 'typed-role-name' | 'confirm';
  coordinatorProtection: boolean;
  selfProtected: boolean;
  recovery: { available: boolean; detail: string };
}

export class RoleRemovalService {
  constructor(private readonly options: { configPath?: string; ops: OpsDeps; currentControlRole?: string; sessions?: Pick<SessionRemovalService, "removeRole"> }) {}

  async removeDirect(input: LocalRemovalOptions & {
    actor: { kind: 'local_control'; surface: 'cli' | 'sdk' };
    role: string;
    guard?: () => void;
  }) {
    // Naming a role is the local operator's explicit removal confirmation.
    return this.remove({
      ...input, confirmation: input.role, confirmed: true, requireSaved: input.actionId !== undefined,
    });
  }

  previewWeb(requested: string): RoleRemovalPreview {
    if (!ROLE_NAME_RE.test(requested)) throw new FleetError('invalid_request', 'invalid role name');
    const cfg = loadConfig(this.options.configPath);
    try { assertStandaloneRoleRemoval(cfg, requested); }
    catch (error) { throw new FleetError('conflict', error instanceof Error ? error.message : String(error)); }
    const names = new Set(cfg.roles.map(role => role.name));
    for (const root of [dirname(agentDir('_')), dirname(agentDir('_', true))]) {
      try { for (const entry of readdirSync(root, { withFileTypes: true })) if (entry.isDirectory()) names.add(entry.name); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new FleetError('prerequisite_unavailable', 'Cannot inspect the role state.');
      }
    }
    const folded = [...names].filter(name => name.toLocaleLowerCase('en-US') === requested.toLocaleLowerCase('en-US'));
    if (folded.length > 1)
      throw new FleetError('conflict', `case-fold collision: ${folded.sort().join(', ')}; use the exact role name`);
    if (!names.has(requested)) {
      if (folded.length) throw new FleetError('conflict', `role names are case-sensitive; use '${folded[0]}' exactly`);
      throw new FleetError('role_not_found', `no such configured or state-backed role '${requested}'`);
    }
    const role = cfg.roles.find(item => item.name === requested);
    const permanentState = agentDir(requested);
    const temporaryState = agentDir(requested, true);
    if (existsSync(temporaryState) && (role || existsSync(permanentState)))
      throw new FleetError('conflict', 'Both a temporary and permanent target exist. Resolve the name conflict first.');
    const saved = isDurableSession(temporaryState);
    if (isRoleHidden(requested))
      throw new FleetError('stale_state', 'This session is already removed. Use Restore to bring it back.');
    const lifetime = existsSync(temporaryState)
      ? 'temporary' : role ? 'permanent' : 'orphan';
    const dependents = cfg.roles
      .filter(item => item.name !== requested && item.coordinator === requested)
      .map(item => item.name).sort();
    const coordinatorProtection = dependents.length > 0;
    const selfProtected = this.options.currentControlRole === requested;
    const effects = [
      `Stop and uninstall the exact backend registration for '${requested}'.`,
      `Archive then remove ${lifetime === 'temporary' ? temporaryState : permanentState}.`,
    ];
    const generatedSource = role && provesGeneratedAgentSource(
      agentDir(requested), cfg.files[0], role.sourceFile,
    );
    if (generatedSource) effects.push(`Remove generated Agent configuration ${role.sourceFile}.`);
    else if (role) effects.push(`Keep hand-written configuration ${role.sourceFile}; the role can be recreated from it.`);
    else effects.push('Clean dangling unit/state left before configuration registration completed.');
    return {
      role: requested, configured: Boolean(role), lifetime,
      ...(saved ? { restorable: true } : {}),
      ...(coordinatorProtection ? { dependents } : {}),
      effects: saved ? ['Finish if running, detach and hide the saved session. Restore keeps its history.'] : effects,
      confirmation: lifetime === 'temporary' ? 'confirm' : 'typed-role-name',
      coordinatorProtection, selfProtected,
      recovery: { available: true, detail: saved ? 'Use Restore to bring this session back.' : 'State and spawned configuration are copied to the local removal archive before deletion.' },
    };
  }

  async remove(input: RemovalInput) {
    input.guard?.();
    const preview = this.previewWeb(input.role);
    if (input.requireSaved && !preview.restorable)
      throw new FleetError('stale_state', 'The saved session is no longer available. Nothing was deleted.');
    if (preview.selfProtected)
      throw new FleetError('forbidden', 'the current control role cannot remove itself');
    // A coordinator is an Ours contact. rmRole preserves that identity,
    // including when it removes generated configuration. Report dependents
    // without modifying the contact routes in their own configuration.
    if (input.confirmation !== undefined && input.confirmation !== preview.role)
      throw new FleetError('invalid_request', 'conflicting removal target');
    if (preview.confirmation === 'confirm' && input.confirmed === false)
      throw new FleetError('invalid_request', 'removal declined');
    const cfg = loadConfig(this.options.configPath);
    const role = cfg.roles.find(item => item.name === preview.role);
    if (preview.restorable) {
      if (!this.options.sessions)
        throw new FleetError('capability_unavailable', 'Reversible session removal is unavailable.');
      const actionId = input.actionId ?? randomUUID();
      if (typeof actionId !== 'string' || !/^[A-Za-z0-9_-]{8,200}$/.test(actionId))
        throw new FleetError('invalid_request', 'Invalid removal action ID.');
      this.options.ops.log(`Removal request: ours-fleet rm ${preview.role} --action-id ${actionId}`);
      // A managed-role deletion is never consent to finish a native session.
      const hidden = await this.options.sessions.removeRole(preview.role, actionId, input.guard, null);
      if (!hidden) throw new FleetError('stale_state', 'Saved session unavailable. Nothing was deleted.');
      this.options.ops.log(isRoleHidden(preview.role)
        ? `Removed '${preview.role}' from Ours. Use Restore to bring it back.`
        : `Removal request ${actionId} already completed. The session is visible.`);
      return { ...hidden, role: preview.role, actionId, ...(preview.dependents ? { dependents:preview.dependents } : {}) };
    }
    const sourceState = preview.lifetime === 'temporary' ? agentDir(preview.role, true) : agentDir(preview.role);
    const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const recoveryPath = join(stateRoot(), 'recovery', 'removed', `${stamp}-${preview.role}`);
    mkdirSync(recoveryPath, { recursive: true, mode: 0o700 });
    if (existsSync(sourceState)) {
      cpSync(sourceState, join(recoveryPath, 'state'), {
        recursive: true,
        verbatimSymlinks: true,
        // A live control socket or FIFO is not restorable state. Never
        // dereference links or depend on version-specific fs.cp defaults.
        filter: (path) => {
          const entry = lstatSync(path);
          return entry.isFile() || entry.isDirectory() || entry.isSymbolicLink();
        },
      });
      // Recovery evidence is not a schedule: a removed agent's reminders end here.
      removeReminderState(join(recoveryPath, 'state'));
    }
    if (role && provesGeneratedAgentSource(agentDir(preview.role), cfg.files[0], role.sourceFile)
        && existsSync(role.sourceFile))
      cpSync(role.sourceFile, join(recoveryPath, basename(role.sourceFile)));
    input.guard?.();
    if (isDurableSession(agentDir(preview.role, true)) || isRoleHidden(preview.role))
      throw new FleetError('stale_state', 'The removal target changed. Review it again.');
    this.options.ops.log(`Recovery copy: ${recoveryPath}`);
    if (role || preview.lifetime === 'temporary')
      await rmRole(cfg, preview.role, this.options.ops);
    else {
      const instance = agentInstance(agentDir(preview.role));
      await this.options.ops.backend.uninstall(preview.role);
      if (existsSync(sourceState)) {
        renameSync(sourceState, join(recoveryPath, 'orphan-state'));
        removeReminderState(join(recoveryPath, 'orphan-state'));
      }
      await retireNotificationTarget({kind: 'agent', agentId: preview.role}, undefined, undefined, instance).catch(()=>{});
      this.options.ops.log(`removed orphaned backend/state '${preview.role}'`);
    }
    return { ...preview, removed: true as const, recoveryPath };
  }

  /** Compatibility names for older service clients. */
  preview(requested: string): RoleRemovalPreview { return this.previewWeb(requested); }
  removeWeb(input: RemovalInput) { return this.remove(input); }
}
