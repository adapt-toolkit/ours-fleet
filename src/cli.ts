#!/usr/bin/env node
import { configuredAgentTemplate } from './config.js';
import { OURS_ADDRESS } from './ours-address.js';
import './runtime-security.js';
import { completeTunnelSetup } from './tunnel-setup-completion.js';
import { readTunnelSetupFile, readTunnelSetupStdin, readTunnelSetupArgument, redeemTunnelSetup, inspectTunnelSetup, verifyTunnelSetupTarget } from './tunnel-setup-input.js';
import { ensureMinimalSetup } from './minimal-setup.js';
import { configureWorkspacePort, checkWorkspaceConnector, readWorkspaceBinding } from './workspace-enrollment.js';
import { sameAccountRealm } from './account-origin.js';
import { clearPendingTunnelSetup, readPendingTunnelSetup, requiredPortAfterExpiry, savePendingTunnelSetup, setupTunnelPreflight, type PendingTunnelSetup } from './setup-tunnel-preflight.js';
import { availableWebPort } from './web/available-port.js';
import QRCode from 'qrcode';
import { readWorkspacePayload,enrollWorkspace,checkWorkspaceConfiguration } from './workspace-enrollment.js';
import { waitForRoleDaemon } from './startup-readiness.js';
import { SupervisorOursTools } from './application/supervisor-ours-tools.js';
import { runTempSupervisor, TEMP_RECYCLE_EXIT } from './temp-supervisor-recovery.js';
import { spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import {
  describeRegistration, refreshServiceRegistrations, registrationDrift, serviceRestartHints, type RegistrationReport,
} from './supervisor/registration-refresh.js';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline';
import { Command, Option } from 'commander';
import { VERSION } from './version.js';
import { INIT_COMPLETION_GUIDANCE } from './init-guidance.js';
import { migrateLegacyStarterPresets, migratePackagedRoleDefaults } from './preset-migration.js';
import { teamUpgradeNotice } from './assistant-chat/mode.js';
import { ASSISTANT_AGENT, AssistantMigrationError, PREVIOUS_AGENT, migrateToAssistant } from './assistant-migration.js';
import { enterExternalWorker, ExternalWorkerFencedError, FLEET_EXTERNAL_WORKER_ENV, fleetAdmissionFence } from './external-worker-fence.js';
import {
  executeInitAnswers, executeInitWizard, isInteractiveTerminal, publishSetup, readInitSettings,
  TerminalPrompter,
} from './init-wizard.js';
import {
  analyzeInstalls, buildInfo, buildLabel, discoverInstalls, runningLabel,
} from './provenance.js';
import { transcriptAccess } from './assistant-chat/binding.js';
import { watchdogOutputDir } from './watchdog/run-directory.js';
import { agentDir, resolveConfigPath, agentsRoot, tmpRoot, logsRoot, deriveXdgRuntimeDir, defaultConfigPath, stateRoot } from './paths.js';
import { findRole, loadConfig, ROLE_NAME_RE, type AgentSelection } from './config.js';
import type { YamlMode } from './config-yaml.js';
import { formatDuration } from './duration.js';
import { redactSensitive, resolvedPlan, resolvedRolePlan } from './resolved-plan.js';
import { pickBackend } from './supervisor/index.js';
import type { OpsDeps } from './ops.js';
import { readRestartLedger, runSupervised, runTemp, SupervisorRecycleRequiredError } from './runner.js';
import { executeWatchdogRun, runWatchdogAgent } from './watchdog/run.js';
import { readSchedulerState, resetSchedulerState, runScheduler, type WatchdogSchedulerState } from './watchdog/scheduler.js';
import { partitionRestartNames } from './watchdog/config.js';
import { WatchdogServiceManager } from './watchdog/service.js';
import {
  acquireRunLock, latestReport, listRuns, readReport, releaseRunLock, reportsDir, type RunListEntry,
} from './watchdog/store.js';
import type { WatchdogReport } from './watchdog/report.js';
import { watchdogAddressable } from './watchdog/query.js';
import { lastProvenance, type SpawnOpts } from './spawn.js';
import { stringify } from 'yaml';
import { creationBuildNote, formatProvenance, readProvenance } from './creation.js';
import { doctor } from './doctor.js';
import {
  allWarnings, analyzeFleetPermissions, describePermissionMode, effectivePermissionMode, formatNative, permissionCompatibility,
} from './permissions.js';
import { AI_DOCS } from './docs.js';
import { conversationNotice } from './application/lifecycle-summary.js';
import { renderAgentConfiguration, selectionOrigin, summarizeResolvedLaunch } from './lifecycle-summary.js';
import { classifyActivity, describeSessionState } from './session/activity.js';
import type { SessionActivity } from './session/types.js';
import {
  controlRequest, controlSocketPath, followControl, livenessNote,
} from './session/control.js';
import { SessionControlError } from './session/types.js';
import { FleetError } from './application/errors.js';
import { SessionManagement } from './application/session-management.js';
import { RoleSessionControlAdapter } from './application/session-control.js';
import type { SessionEvent } from './session/types.js';
import { readScheduledLoops, storedLoopHealth } from './reminders/template-control.js';
import type { TemplateAction } from './reminders/template-control.js';
import type {
  OwnerChannelManagementRequest, OwnerChannelManagementResult,
} from './owner-channel/channel.js';
import { inManagedEnvironment } from './application/team-authority.js';
import { isSessionBackend } from './session/backends.js';
import { startWebConsole } from './web/runtime.js';
import { requestWebControl, webControlPath } from './web/control.js';
import type { WorkspaceDevice } from './web/workspace-devices.js';
import { WebServiceManager } from './web/service.js';
import { WebAccessStore, passwordAccess, validatePublicOrigin } from './web/access.js';
import {
  FLEET_PROXY_CALLER_ENV, FLEET_PROXY_STATE_DIR_ENV, type ManagedFleetSpawnResult,
} from './fleet-proxy.js';
import {
  beginFleetAuditCollection, consumeFleetAuditCollection, FleetCliExit,
  setFleetAuditLifecycleCheckpoint, setVerifiedFleetCaller, verifiedFleetCaller,
  type FleetAuditAttempt, type FleetCommandOutcomeClass,
} from './fleet-command-audit.js';
import './harness/claude-code.js';   // registers the claude-code adapter
import './harness/codex.js';         // registers the codex adapter
import './harness/hermes.js';
import { registerNativeParticipationCommands } from './native-participation-cli.js';
import { NativeParticipation, nativeHostProfile, nativeParticipationRoot } from './native-participation.js';
import { registerAntsCommands } from './ants/cli.js';
import { registerLayoutCommands } from './rooms-tasks/layout-cli.js';
import {
  MANAGED_CONFIGURATION_FLAG, assertPinnedConfiguration, enableManagedCli, managedCliReport,
  parseManagedEntry, type ManagedCliReport,
} from './managed-cli.js';
import { MANAGED_CLI_WORKFLOW_IDS, type ManagedCliWorkflowId } from './config.js';
import { registerTemplateCommands, registerTaskCommands, registerRoomCommands, registerSessionCommands } from './rooms-tasks/cli.js';
import { NativeConversations } from './application/native-conversations.js';
import { RoleCreationService } from './application/role-creation-service.js';
import { RoleRepository } from './application/role-repository.js';
import { FleetQueryService, observeManagedSession } from './application/fleet-query-service.js';
import { logLineRedactor, redactLogLine, roleLogArgs, StructuredLogService } from './application/log-service.js';
import type { LifecycleAction } from './application/role-command-service.js';
import { localLifecycle, localRemoval } from './application/local-lifecycle.js';

// sudo/su shells lack XDG_RUNTIME_DIR, breaking every systemctl/journalctl
// --user child (supervisor commands, logs, doctor). Derive it before dispatch. (#9)
deriveXdgRuntimeDir();

const binPath = (() => { try { return realpathSync(process.argv[1]); } catch { return process.argv[1]; } })();

const deps = (): OpsDeps => ({
  backend: pickBackend(),
  binPath,
  log: l => console.log(l),
  watchdogService: new WatchdogServiceManager(),
});

const die = (e: unknown): never => {
  console.error(String(e instanceof Error ? e.message : e)); throw new FleetCliExit(1);
};

function designatedOutputDir(caller: { caller: string; stateDir: string }, target: string) {
  try {
    if (!ROLE_NAME_RE.test(caller.caller) || !lstatSync(caller.stateDir).isDirectory()) return;
    if (resolvePath(caller.stateDir) === resolvePath(agentDir(caller.caller, true)))
      return watchdogOutputDir(caller.caller, target);
    if (resolvePath(caller.stateDir) !== resolvePath(agentDir(caller.caller))) return;
    // Use the supervisor's actual launch configuration, never a CLI -c argument.
    const cfg = loadConfig(resolveConfigPath(caller.stateDir));
    const role = findRole(cfg, caller.caller);
    if (role.identity !== readFileSync(joinPath(caller.stateDir, '.identity'), 'utf8').trim() ||
        !role.oversee?.some(entry => entry.agent === target) ||
        !cfg.roles.some(entry => entry.name === target)) return;
    const dir = agentDir(target);
    if (lstatSync(dir).isDirectory()) return dir;
  } catch { /* Missing or inconsistent ownership evidence cannot authorize a read. */ }
}

// Own output stays on the authenticated lifetime. Oversight is a bounded
// snapshot: recheck the grant and transcript policy before returning any bytes.
function managedOutputDir(name: string, follow = false) {
  if (!ROLE_NAME_RE.test(name)) return die('Invalid role name');
  const caller = verifiedFleetCaller();
  if (!caller && !inManagedEnvironment()) return;
  if (caller?.caller === name) {
    for (const temporary of [false, true]) {
      const dir = agentDir(name, temporary);
      if (resolvePath(dir) === resolvePath(caller.stateDir)) return { dir, check() {} };
    }
  }
  const deny = () => die('Managed sessions may read only their own private output or an assigned non-private snapshot.');
  if (caller && !follow) {
    const dir = designatedOutputDir(caller, name);
    if (dir) {
      const visible = transcriptAccess(name);
      if (!visible()) return deny();
      return { dir, check() {
        if (!visible() || designatedOutputDir(caller, name) !== dir) deny();
      } };
    }
  }
  return deny();
}

const program = new Command()
  .name('ours-fleet')
  .description('Fleet of persistent, identity-bound AI agents over provider-neutral managed sessions.')
  .enablePositionalOptions()
  .exitOverride()
  .version(VERSION);

const cOpt = (cmd: Command) => cmd.option('-c, --configuration <file>', 'manifest (default: ~/fleet.yaml; documents under ~/fleet/)');

/**
 * Set only for the pinned managed entry form (see src/managed-cli.ts). Checked
 * against the PARSED option, so every spelling of a later `-c` is covered.
 */
let pinnedConfiguration: string | undefined;
program.hook('preAction', (_program, action) => {
  if (pinnedConfiguration === undefined) return;
  try { assertPinnedConfiguration(pinnedConfiguration, (action.opts() as { configuration?: unknown }).configuration); }
  catch (error) {
    console.error(`error: ${(error as Error).message}`);
    throw new FleetCliExit(1, 'validation', 'not_started');
  }
});

const collect = (value: string, previous: string[]) => [...previous, value];

program.command('assistant-chat <mode>')
  .description('personal agent conversation: on, pause or status')
  .action(async (mode: string) => {
    try {
      if (verifiedFleetCaller()) {
        const result = await new SupervisorOursTools().assistantChat(mode,randomUUID());
        const summary = result.application ?? (result.restartRequired ? 'needs_recovery' : result.mode);
        console.log('Personal chat setting: '+(result.selected??result.code??'unknown')+' ('+(summary??result.state)+').');
        if (result.state!=='succeeded') throw Error('Check the current session of your personal agent before retrying.');
        return;
      }
      const { chatPreference, setChatPreference } = await import('./assistant-chat/mode.js');
      if (mode !== 'status') setChatPreference(mode);
      const preference = chatPreference();
      console.log(`Personal chat setting: ${preference.mode} (source: ${preference.source}).`);
      if (preference.source === 'invalid') console.warn('Cannot read the saved preference. Personal delivery is paused.');
      if (mode === 'on')
        console.log('After current work finishes, run ours-fleet restart Assistant and reload the App.');
      if (mode === 'pause') console.log('Personal delivery paused. Previously activated history stays readable. In-flight work may finish.');
    } catch (error) { die(error); }
  });

program.command('docs')
  .alias('man')
  .description('print the complete AI-friendly command and configuration reference')
  .action(() => { process.stdout.write(AI_DOCS); });

// `--version` prints the semver alone, because scripts parse it. Semver cannot
// identify an artifact — two installs on one host once reported 0.16.0 and
// disagreed about `monitor.interrupt: after_tool` — so the full identity of the
// executable answering, and of every other install it can see, lives here.
program.command('version')
  .description('build identity, capabilities, and every ours-fleet install on this host')
  .option('--json', 'emit the machine-readable build report')
  .action(opts => {
    const info = buildInfo();
    const installs = discoverInstalls();
    const running = installs.find(i => i.running);
    const skew = analyzeInstalls(installs);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({
        ...info,
        packageRoot: running?.packageRoot,
        executable: binPath,
        node: process.versions.node,
        platform: process.platform,
        installs: installs.map(i => ({
          packageRoot: i.packageRoot,
          version: i.version,
          buildId: i.build?.buildId ?? null,
          capabilities: i.build?.capabilities ?? null,
          bin: i.bin ?? null,
          running: i.running,
        })),
        skew,
      }, null, 2)}\n`);
      return;
    }
    console.log(runningLabel());
    if (info.commit) console.log(`  commit:       ${info.commit.slice(0, 12)}${info.dirty ? ' (dirty tree)' : ''}`);
    if (info.builtAt) console.log(`  built:        ${info.builtAt}`);
    console.log(`  executable:   ${binPath}`);
    if (running) console.log(`  package root: ${running.packageRoot}`);
    console.log(`  node:         v${process.versions.node} on ${process.platform}`);
    console.log(`  capabilities: ${info.capabilities.join(', ') || '(none declared)'}`);
    for (const i of installs.filter(i => i.pathIndex !== undefined))
      console.log(`  on PATH:      ${i.bin} -> ${buildLabel(i)}`);
    for (const s of skew) console.error(`${s.severity}: ${s.message}`);
  });

function acpStateDir(name: string): string | undefined {
  const permanent = agentDir(name);
  if (existsSync(controlSocketPath(permanent))) return permanent;
  const temp = agentDir(name, true);
  if (existsSync(controlSocketPath(temp))) return temp;
  return undefined;
}

const OWNER_REQUEST_ID_RE = /^[a-f0-9]{64}$/;
const MAX_INVITE_BYTES = 48 * 1024;
const MAX_OWNER_UPDATE_BYTES = 1_024;

function ownerChannelStateDir(roleName: string, configuration?: string): string {
  const role = findRole(loadConfig(configuration), roleName);
  if (!isSessionBackend(role.session))
    throw new Error(`role '${roleName}' uses session '${role.session}', but owner-channel management requires managed control`);
  if (!role.owner_channel)
    throw new Error(`role '${roleName}' has no owner_channel configured`);
  const stateDir = agentDir(roleName);
  if (!existsSync(controlSocketPath(stateDir)))
    throw new Error(`role '${roleName}' is stopped or its authenticated ACP control socket is unavailable`);
  return stateDir;
}

async function manageOwnerChannel(
  role: string, configuration: string | undefined,
  ownerChannel: OwnerChannelManagementRequest,
): Promise<OwnerChannelManagementResult> {
  const response = await controlRequest(
    ownerChannelStateDir(role, configuration), { command: 'owner_channel_manage', ownerChannel });
  if (!response.ok)
    throw new SessionControlError(response.kind ?? 'backend', response.error ?? 'owner-channel request failed');
  return response.result as OwnerChannelManagementResult;
}

function assertContactCid(cid: string): void {
  if (!OURS_ADDRESS.test(cid)) throw new Error('contact must be an Ours address of the form <agent ID>@<principal CID>');
}

function renderSessionEvent(event: SessionEvent): void {
  switch (event.kind) {
    case 'agent_text': process.stdout.write(event.text ?? ''); break;
    case 'thought': break;
    case 'tool_call':
    case 'tool_update':
      console.log(`\n[${event.kind}] ${event.title ?? event.toolCallId ?? ''} ${event.status ?? ''}`.trimEnd());
      break;
    case 'permission':
      if (event.status === 'completed') {
        // A settled request. Automatic decisions are the ones nobody saw happen,
        // so peek/attach must show what was decided and which policy decided it.
        console.log(`\n[permission ${event.permissionId}] ${event.title ?? ''}`.trimEnd());
        console.log(`  ${event.decisionSource ?? 'manual'} decision: ${event.decision ?? 'unknown'}`
          + `${event.optionId ? ` (${event.optionId})` : ''}`
          + `${event.policy ? ` via ${event.policy}` : ''}`);
        if (event.reason) console.log(`  reason: ${event.reason}`);
        break;
      }
      console.log(`\n[permission ${event.permissionId}] ${event.title ?? ''}`);
      for (const option of event.options ?? [])
        console.log(`  ${option.optionId}: ${option.name} (${option.kind})`);
      console.log('  respond: /permit <permission-id> <option-id>');
      break;
    case 'turn_stop': console.log(`\n[turn stopped: ${event.stopReason ?? 'unknown'}]`); break;
    case 'error': console.error(`\n[error] ${event.text ?? ''}`); break;
    case 'state': break;
  }
}

function parseCodexConfig(values: string[] | undefined): Record<string, string | number | boolean> | undefined {
  if (!values?.length) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const raw of values) {
    const i = raw.indexOf('=');
    if (i < 1) throw new Error(`invalid --codex-config '${raw}'; expected key=value`);
    const key = raw.slice(0, i);
    const value = raw.slice(i + 1);
    if (value === 'true' || value === 'false') out[key] = value === 'true';
    else if (value.trim() !== '' && Number.isFinite(Number(value))) out[key] = Number(value);
    else out[key] = value;
  }
  return out;
}

function parseAgentSelection(raw: string | undefined, kind: 'brain' | 'role'): AgentSelection | undefined {
  if (raw === undefined) return undefined;
  if (ROLE_NAME_RE.test(raw)) return { ref: raw };
  if (!raw.startsWith('inline:'))
    throw new Error(`invalid --${kind}; use a declared ID or inline:{...}`);
  let value: unknown;
  try { value = JSON.parse(raw.slice('inline:'.length)); }
  catch { throw new Error(`invalid --${kind} inline mapping`); }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`invalid --${kind} inline mapping`);
  return { inline: value as Record<string, unknown> };
}

cOpt(program.command('permission-check').description('list permission mode compatibility risks without starting agents'))
  .action(opts => {
    try {
      const cfg = loadConfig(opts.configuration);
      for (const role of cfg.roles)
        console.log('agent', role.name, permissionCompatibility(role) ?? 'no static warning');
      for (const [id, template] of Object.entries(cfg.agentTemplates ?? {})) {
        try {
          const role = cfg.resolveAgentDefinition!('CheckPermission', configuredAgentTemplate(template, id));
          console.log('template', id, permissionCompatibility(role) ?? 'no static warning');
        } catch { console.log('template', id, 'unverified. Check the template configuration.'); }
      }
    } catch { die(new Error('Cannot inspect permissions. Check the Fleet configuration.')); }
  });

cOpt(program.command('config').description('validate + print the merged plan (no side effects)'))
  .option('--json', 'emit the stable, versioned, secret-safe resolved plan')
  .option('--yaml-mode <mode>', 'non-plain YAML policy: compat|strict', 'compat')
  .action(opts => {
    try {
      if (!['compat', 'strict'].includes(opts.yamlMode))
        throw new Error(`invalid --yaml-mode '${opts.yamlMode}'; allowed: compat, strict`);
      const cfg = loadConfig(opts.configuration, { yamlMode: opts.yamlMode as YamlMode });
      if (opts.json) {
        for (const diagnostic of cfg.diagnostics) console.error(`warning: ${diagnostic.message}`);
        process.stdout.write(`${JSON.stringify(resolvedPlan(cfg), null, 2)}\n`);
        return;
      }
      // Which artifact resolved this plan. Two installs can share a semver and
      // disagree about what fleet.yaml means; the plan below is only true of this one.
      console.log(`build:  ${runningLabel()}`);
      console.log(`config: ${cfg.files.join(' + ') || '(none)'}`);
      for (const diagnostic of cfg.diagnostics) console.log(`warning: ${diagnostic.message}`);
      const analyses = analyzeFleetPermissions(cfg.roles);
      for (const r of cfg.roles) {
        const perms = analyses.find(a => a.role === r.name);
        console.log(`\n● ${r.name}`);
        console.log(`    harness:     ${r.harness}`);
        console.log(`    session:     ${r.session}`);
        console.log(`    monitor:     ${r.monitor.mode}`
          + (r.monitor.mode === 'fleet' ? ` (interrupt=${r.monitor.interrupt})` : ''));
        console.log(`    identity:    ${r.identity}`);
        if (r.owner_channel)
          console.log(`    owner ch:    ${r.owner_channel.identity} `
            + `(${r.owner_channel.owners.length} authorized sender(s), `
            + `interrupt=${r.owner_channel.interrupt})`);
        console.log(`    permissions: approval=${r.permissions.approval} `
          + `filesystem=${r.permissions.filesystem} approval-source=${r.approvalSource ?? 'unknown'}`);
        if (perms?.supported)
          console.log(`    native:      ${formatNative(perms.native)}`
            + `${perms.exact ? '' : ' (not an exact representation)'}`);
        console.log(`    source:      ${r.sourceFile}`);
        if (r.cwd) console.log(`    cwd:         ${r.cwd}`);
        if (r.model) console.log(`    model:       ${r.model}`);
        if (r.effort) console.log(`    effort:      ${r.effort}`);
        if (r.harness_options && Object.keys(r.harness_options).length)
          console.log(`    options:     ${JSON.stringify(redactSensitive(r.harness_options))}`);
        if (r.coordinator) console.log(`    coordinator: ${r.coordinator}`);
        if (r.mission) console.log(`    mission:     ${r.mission.split('\n')[0]}`);
        if (r.oversee?.length) console.log(`    oversees:    ${r.oversee.map(o => `${o.agent}@${o.interval}`).join(', ')}`);
        if (r.isolation) {
          const iso = r.isolation;
          const caps = [
            iso.resources?.mem && `mem=${iso.resources.mem}`,
            iso.resources?.cpu && `cpu=${iso.resources.cpu}`,
            iso.resources?.pids !== undefined && `pids=${iso.resources.pids}`,
          ].filter(Boolean).join(',') || 'none';
          console.log(`    isolation:   backend=${iso.backend ?? 'auto'} net=${iso.network ?? 'broker'} `
            + `on_unavailable=${iso.on_unavailable ?? 'warn'} caps=${caps}`);
        }
        for (const w of perms ? allWarnings(perms) : []) console.log(`    warning:     ${w}`);
      }
      if (cfg.watchdogs.length) {
        console.log('watchdogs:');
        for (const w of cfg.watchdogs) {
          console.log(`● ${w.name}${w.enabled ? '' : '  (disabled)'}`
            + `${readSchedulerState(w.name).heldDown ? '  (held down)' : ''}`);
          console.log(`  every ${formatDuration(w.intervalMs)} -> ${w.coordinator}`);
          console.log(`  harness:  ${w.harness} (${w.session})${w.model ? `, model: ${w.model}` : ''}`);
          console.log(`  identity: ${w.identity}`);
          console.log(`  watch:    ${w.watch.join(', ')}`);
          if (w.promptFile) console.log(`  focus:    ${w.promptFile}`);
          if (w.isolation) console.log(`  isolation: ${JSON.stringify(w.isolation)}`);
        }
      }
      if (cfg.loops.length) {
        console.log('loops:');
        for (const loop of cfg.loops) {
          console.log(`● ${loop.name}${loop.enabled ? '' : '  (disabled)'}`);
          console.log(`  every ${formatDuration(loop.intervalMs)} initial=${formatDuration(loop.initialDelayMs)} jitter=${formatDuration(loop.jitterMs)}`);
          console.log(`  roles: ${loop.roleNames.join(', ')}`);
          console.log(`  prompt: ${loop.promptBytes} bytes sha256=${loop.promptHash.slice(0, 12)}`);
        }
      }
    } catch (e) { die(e); }
  });

cOpt(program.command('continuation-check').description('list configured conversation recovery states without starting agents'))
  .action(async opts => {
    try {
      const {continuationReport} = await import('./application/continuation.js');
      for (const {name,state,pending} of continuationReport(loadConfig(opts.configuration).roles))
        console.log(name, pending ? state+' — ours-fleet cancel-fresh '+name+' '+pending : state);
    } catch (error) { die(error); }
  });

type LifecycleFlags={configuration?:string;actionId?:string;workerOwner?:string};
const lifecycleCommand=(name:string,description:string)=>cOpt(program.command(name).description(description))
  .option('--action-id <id>','reuse a single named lifecycle request')
  .addOption(new Option('--worker-owner <hash>').hideHelp());

async function runLifecycle(names:string[],action:LifecycleAction,opts:LifecycleFlags,expectedRequest?:string){
  const {configuration,actionId,workerOwner}=opts;
  if(actionId!==undefined && (!/^[A-Za-z0-9_-]{1,200}$/.test(actionId)||names.length!==1))
    throw Error('Use --action-id with one exact role name.');
  if(workerOwner!==undefined && (names.length!==1 || !actionId || !/^owner-[a-f0-9]{64}$/.test(actionId)
      || !/^[a-f0-9]{64}$/.test(workerOwner) || !['restart_fresh','restart_resume'].includes(action)))
    throw Error('Invalid detached restart request.');
  const guard=workerOwner!==undefined
    ? (await import('./owner-channel/restart-guard.js')).ownerRestartGuard(names[0],configuration,workerOwner)
    : undefined;
  guard?.();
  const receipts=await localLifecycle(configuration,deps()).executeBatch({roleIds:names,action,actionId,guard,expectedRequest,
    onReceipt:receipt=>{
      const details=[conversationNotice(receipt),receipt.alreadyRunning?'Already running.':'',receipt.recorded===false?'Stop result was not recorded. Check the current session.':'',receipt.error?.message,receipt.awaitingPermission?'Waiting for your permission.':'',
        receipt.supersededBy?'Superseded by '+receipt.supersededBy+'.':'',receipt.instructionsPending?'Instructions are still pending.':'',
        receipt.replacementPending?'A new conversation is pending.':'',
        receipt.applied?.length?'Confirmed '+receipt.applied.join(', ')+'.':''].filter(Boolean);
      console.log([receipt.roleId,receipt.action,receipt.actionId,receipt.state,...details].join(' '));
    }});
  if(receipts.some(r=>r.state!=='succeeded'))throw Error('Check the reported action IDs before retrying.');
}
for(const [verb,action,description] of [
  ['up','start','create/start every role (or just the named ones)'],
  ['down','stop','stop configured roles or exact named temporary roles'],
  ['force-restart','restart_fresh','request a new conversation and restart'],
] as const)lifecycleCommand(verb+' [names...]',description)
  .action(async(names:string[],opts:LifecycleFlags)=>{
    try { await runLifecycle(names,action,opts); }catch(e){die(e)}
  });

lifecycleCommand('cancel-fresh <role> <request>','cancel one pending replacement without changing the running process')
  .action(async(role:string,request:string,opts:LifecycleFlags)=>{
    try {await runLifecycle([role],'cancel_fresh',opts,request)}catch(e){die(e)}
  });

lifecycleCommand('restart [names...]','restart using each adapter’s conversation policy')
  .action(async(names:string[],opts:LifecycleFlags)=>{
    try{
      const {watchdogNames,roleNames}=partitionRestartNames(loadConfig(opts.configuration),names);
      if(watchdogNames.length && (opts.actionId!==undefined || opts.workerOwner!==undefined))
        throw Error('A lifecycle action ID must name a role.');
      for(const name of watchdogNames){
        resetSchedulerState(name);
        console.log(`released watchdog '${name}' — scheduler resumes on its next poll`);
      }
      if(!names.length || roleNames.length)await runLifecycle(roleNames,'restart_resume',opts);
    }catch(e){die(e)}
  });

cOpt(program.command('ls').description('list running declared persistent Agent sessions'))
  .action(async (opts: { configuration?: string }) => {
    const acp: string[] = [];
    const cfg = loadConfig(opts.configuration);
    for (const { name } of cfg.roles) {
        const stateDir = agentDir(name);
        if (!existsSync(controlSocketPath(stateDir))) continue;
        try {
          const response = await controlRequest(stateDir, { command: 'status' }, 2_000);
          const result = response.result as
            { alive?: boolean; activity?: SessionActivity } | undefined;
          if (response.ok && result?.alive) {
            // Activity, not readiness: an idle-readiness role may be running a
            // steered wake turn (FLEET-002), so `ls` reports what was observed.
            const observed = classifyActivity(result.activity);
            acp.push(`${name}: acp${observed.state === 'active' ? ' (working)'
              : observed.state === 'quiet' ? ' (no recent agent activity)' : ''}`);
          }
        } catch { /* ignore stale sockets */ }
    }
    console.log(acp.join('\n') || '(none)');
  });

program.command('attach <name>').description('open the live console (Ctrl-b d to leave)')
  .action(async name => {
    const stateDir = acpStateDir(name);
    if (!stateDir) throw new SessionControlError('offline', 'agent session is offline');
    try {
      const { socket, request } = await followControl(stateDir, message => {
        if ('event' in message) renderSessionEvent(message.event as SessionEvent);
        const result = message.result as { events?: SessionEvent[] } | undefined;
        for (const event of result?.events ?? []) renderSessionEvent(event);
        if (message.ok === false) console.error(`[control] ${String(message.error ?? 'request failed')}`);
      });
      try {
        const session = await SessionManagement.console(name, new RoleSessionControlAdapter(stateDir, request));
        console.log(`[attached to ${name}; type a prompt, /permit …, /interrupt, or /detach]`);
        console.log(session.generation ? `[generation ${session.generation}]` : '[legacy console, no durable receipts]');
        const input = createInterface({ input: process.stdin });
        socket.once('close', () => input.close());
        if (socket.destroyed) input.close();
        for await (const line of input) {
          if (line === '/detach') break;
          if (!line.trim()) continue;
          const commandId = randomUUID();
          try {
            const permit = line.match(/^\/permit\s+(\S+)\s+(\S+)$/);
            if (/^\/permit(?:\s|$)/.test(line) && !permit) {
              console.error('Use /permit <permission-id> <option-id>');
              continue;
            }
            const result = line === '/interrupt' ? await session.interrupt(commandId)
              : permit ? await session.permission(commandId, permit[1], permit[2])
              : await session.submit(commandId, line);
            console.log('[accepted]', JSON.stringify(result.receipt));
          } catch (error) {
            console.error(`[control${session.generation ? ' ' + commandId : ''}] ${asControlError(error).message}`);
          }
        }
      } finally { socket.end(); }
    } catch (e) { die(e); }
  });

/** Preserve typed control failures and classify only definite missing-session errors as offline. */
const asControlError = (e: unknown): SessionControlError => {
  if (e instanceof SessionControlError) return e;
  if (e instanceof FleetError) return new SessionControlError(
    e.code === 'control_unavailable' ? 'control-unavailable'
      : e.code === 'offline' || e.code === 'timeout' ? e.code
      : e.code === 'backend_failure' || e.code === 'internal' ? 'backend' : 'rejected', e.message);
  const message = e instanceof Error ? e.message : String(e);
  return new SessionControlError(
    /can't find session|no server running|session not found/i.test(message) ? 'offline' : 'backend',
    message);
};

/**
 * Report what actually went wrong, then say what it proves about the agent.
 * The old handler replaced every failure — timeouts, socket errors, refusals —
 * with "is not running", which is how an overseer came to restart busy agents.
 */
const controlFailure = (name: string, action: string, e: unknown, extra = ''): string => {
  const err = asControlError(e);
  return `${action} ${name}: ${err.message}\n  ${livenessNote(err.kind, name)}${extra}`;
};

program.command('peek <name> [lines]').description('pane snapshot without attaching')
  .action(async (name, lines) => {
    const access = managedOutputDir(name);
    const stateDir = access?.dir ?? acpStateDir(name);
    try {
      if (stateDir) {
        const response = await controlRequest(stateDir, { command: 'events_since', since: 0 }, 2_000);
        if (!response.ok)
          throw new SessionControlError(response.kind ?? 'backend', response.error ?? 'peek failed');
        access?.check();
        const events = (response.result as { events?: SessionEvent[] } | undefined)?.events ?? [];
        for (const event of events.slice(-(lines ? Number(lines) : 40))) renderSessionEvent(event);
      } else throw new SessionControlError('control-unavailable', 'session control is unavailable');
    }
    catch (e) { die(controlFailure(name, 'peek', e)); }
  });

/**
 * A managed agent's fixed-identity supervisor tools, or, for a connected native terminal participant with no managed
 * agent of that name, the same Ours tools over the session's own bound attachment (as the web App does).
 */
async function oursToolsFor(agent: string): Promise<{ list(agent: string): Promise<unknown>; call(agent: string, request: { tool: string; arguments?: Record<string, unknown> }): Promise<{ result: unknown }> }> {
  const managed = [false, true].some(temporary => existsSync(agentDir(agent, temporary)));
  if (!managed) {
    const registry = new NativeParticipation(await nativeHostProfile());
    if (registry.list().some(row => row.name === agent))
      return { list: name => registry.listOursTools(name), call: (name, request) => registry.callOursTool(name, request) };
  }
  return new SupervisorOursTools();
}
const oursToolsCommand = program.command('ours').description('invoke tools through a named agent supervisor and its fixed identity');
oursToolsCommand.command('tools <agent>').description('list the same tools and schemas exposed to the agent MCP')
  .action(async (agent: string) => {
    try { console.log(JSON.stringify(await (await oursToolsFor(agent)).list(agent), null, 2)); }
    catch (error) { die(error); }
  });
oursToolsCommand.command('call <agent> <tool>').description('call a supervisor MCP tool without prompting the agent')
  .option('--args-file <path>', 'JSON object arguments from a private file; omitted means {}')
  .action(async (agent: string, tool: string, options: { argsFile?: string }) => {
    try {
      let args: Record<string, unknown> = {};
      if (options.argsFile) {
        try { args = JSON.parse(readFileSync(options.argsFile, 'utf8')); }
        catch { throw new Error('cannot read tool arguments: expected a readable JSON object file'); }
      }
      const response = await (await oursToolsFor(agent)).call(agent, { tool, arguments: args });
      console.log(JSON.stringify(response, null, 2));
      if (response.result && typeof response.result === 'object' && 'isError' in response.result && response.result.isError) throw new FleetCliExit(1, 'runtime', 'unknown');
    } catch (error) {
      if (error instanceof FleetCliExit) throw error;
      die(error);
    }
  });

program.command('send <name> [text...]').description("type into the agent's console")
  .option('--command-id <id>', 'idempotency key for a receipt-capable supervisor')
  .option('--session-generation <generation>', 'bind a retry to the original generation')
  .action(async (name, text, opts) => {
    const stateDir = acpStateDir(name);
    if (!text?.length) die('nothing to send: give text');
    const commandId = opts.commandId ?? randomUUID();
    let generation: string | undefined;
    try {
      if (!stateDir) throw new SessionControlError('offline', 'agent session is offline');
      const session = await SessionManagement.console(name, new RoleSessionControlAdapter(stateDir));
      if (!session.generation && (opts.commandId !== undefined || opts.sessionGeneration !== undefined))
        throw new SessionControlError('rejected', 'This legacy supervisor cannot verify a bound command.');
      generation = opts.sessionGeneration ?? session.generation;
      const { receipt } = await session.submit(commandId, text.join(' '), generation);
      console.log(receipt.queuedBehind
        ? `queued for ${name} behind ${receipt.queuedBehind} running turn(s)`
        : `queued for ${name}`);
      console.log(generation ? JSON.stringify(receipt) : '[legacy console, no durable receipt]');
    } catch (e) {
      const ambiguous = ['timeout', 'backend', 'control-unavailable'].includes(asControlError(e).kind);
      die(controlFailure(name, 'send', e, ambiguous
        ? '\n  The prompt may already have been delivered — do not assume it was lost.'
          + (generation ? ` Retry with the same text and --command-id ${commandId} --session-generation ${generation}` : '')
        : ''));
    }
  });

program.command('logs <name>').description('show the role log').option('-f, --follow', 'follow')
  .action(async (name, opts) => {
    const access = managedOutputDir(name, opts.follow);
    const temporary = access?.dir === agentDir(name, true);
    const backend = pickBackend();
    if (!opts.follow) {
      const page = await new StructuredLogService(backend).source(name, temporary).tail(200);
      access?.check();
      for (const record of page.records) console.log(record.text);
      return;
    }
    const { cmd, args } = roleLogArgs(backend, name, true, temporary);
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawnChild(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
        const redactLine = logLineRedactor();
        createInterface({ input: stream, crlfDelay: Infinity })
          .on('line', line => output.write(redactLine(line).text + '\n'));
      }
      child.once('error', reject);
      child.once('close', code => resolve(code ?? 1));
    });
    if (code) throw new FleetCliExit(code);
  });

cOpt(program.command('status <name>').description('declared persistent Agent unit/session state'))
  .action(async (name, opts: { configuration?: string }) => {
    const role = findRole(loadConfig(opts.configuration), name);
    console.log(redactLogLine(await pickBackend().status(name)).text);
    // A role outlives the artifact that created it. If a different build is
    // reporting now, its settings may resolve differently than at creation.
    const created = readProvenance(agentDir(name));
    const buildNote = created && creationBuildNote(created);
    if (buildNote) console.log(`build: ${buildNote}`);
    // A held-down role looks like a healthy running unit from the outside — the
    // runner is alive on purpose. Say so, with the reason and when.
    const ledger = readRestartLedger(agentDir(name));
    if (ledger.circuit === 'open')
      console.log(`HELD DOWN since ${ledger.openedAt ?? ledger.updatedAt} after `
        + `${ledger.consecutiveImmediateFailures} immediate failures: ${redactLogLine(ledger.lastReason).text}`
        + `\n  release it with: ours-fleet restart ${name}`);
    else if (ledger.consecutiveImmediateFailures > 0)
      console.log(`restarts: ${ledger.consecutiveImmediateFailures} consecutive immediate `
        + `failures, next delay ${ledger.nextDelayMs}ms (${redactLogLine(ledger.lastReason).text})`);
    // A kill the supervisor never saw leaves no other trace here. Say it out
    // loud rather than letting the absence of a failure streak read as "fine".
    if (ledger.lastTermination?.class === 'abrupt')
      console.log(`last termination: ABRUPT — the previous supervisor run (started `
        + `${ledger.lastTermination.runStartedAt ?? 'unknown'}) died without an orderly exit; `
        + `observed ${ledger.lastTermination.observedAt}`
        + `\n  abrupt terminations recorded: ${ledger.abruptTerminations ?? 1}`
        + `\n  inspect member output: ours-fleet logs ${name}`);
    const modelStatus = joinPath(agentDir(name), '.model-status');
    if (existsSync(modelStatus)) {
      try {
        const status = JSON.parse(readFileSync(modelStatus, 'utf8')) as {
          declaredModel?: string; effectiveModel?: string; heldDown?: boolean;
        };
        console.log(`model chain: declared=${status.declaredModel} selection=${status.effectiveModel}`
          + `${status.heldDown ? ' HELD DOWN (chain exhausted)' : ' (next launch after entitlement/quota failures)'}`);
      } catch { console.log('model: recovery status unreadable (fail-closed)'); }
    }
    const worklog = joinPath(agentDir(name), 'WORKLOG.md');
    if (existsSync(worklog)) console.log(`worklog: ${statSync(worklog).size} bytes`);
    const session = await observeManagedSession(agentDir(name), role.session);
    console.log(`session: ${JSON.stringify(session)}`);
    const { activeToolCalls, lastUpdateAt } = session.activity;
    console.log(describeSessionState(session.readiness, activeToolCalls === undefined
      ? undefined : { activeToolCalls, lastUpdateAt }));
    // Loop health is asked of the live manager first: when its state writes are
    // failing it is the ONLY source that can say so — the stored file is frozen
    // at whatever it last managed to record, which is why a role with every loop
    // dead still reported `healthy` for 2h51m. The probe cannot be conditional on
    // there being a stored file either: a manager whose very first checkpoint hit
    // ENOSPC never wrote one, and it is precisely the one worth asking.
    let loopState = readScheduledLoops(agentDir(name));
    let loopEvidence = 'stored';
    const loopControl = permanentLoopControlDir(name);
    if (loopControl) {
      try {
        const response = await controlRequest(loopControl, { command: 'loop_status' }, 2_000);
        if (response.ok) { loopState = response.result as typeof loopState; loopEvidence = 'live'; }
      } catch { /* stored evidence stays honest */ }
    }
    if (loopState) {
      const values = Object.values(loopState.loops);
      const enabled = values.filter(loop => loop.enabled).length;
      const next = values.filter(loop => loop.enabled)
        .map(loop => Date.parse(loop.nextDueAt)).filter(Number.isFinite).sort((a, b) => a - b)[0];
      const verdict = storedLoopHealth(loopState, Date.now());
      const health = loopEvidence === 'live' ? loopState.health : verdict.health;
      console.log(`loops: ${enabled} enabled${next ? `, next ${formatDuration(Math.max(0, next - Date.now()))}` : ''}, ${health}`
        + (loopEvidence === 'stored' && verdict.stale
          ? ` (no state update for ${formatDuration(verdict.ageMs)}; last recorded ${verdict.recorded})` : '')
        + (loopState.anomaly ? ` anomaly=${loopState.anomaly}` : '')
        + ` evidence=${loopEvidence}`);
    }
  });

const loopsCommand = program.command('loops')
  .description('validate, inspect, and control agent schedule templates');

function loopFailure(error: unknown, json: boolean, code = 1): void {
  const err = error instanceof SessionControlError ? error : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (json) console.log(JSON.stringify({
    schemaVersion: 1, ok: false,
    error: { kind: err?.kind ?? 'invalid', message, retrySafe: err?.kind !== 'timeout' },
  }));
  else console.error(message);
  process.exitCode = code;
}

function permanentLoopControlDir(role: string): string | undefined {
  const dir = agentDir(role);
  return existsSync(controlSocketPath(dir)) ? dir : undefined;
}

cOpt(loopsCommand.command('validate').description('validate loop config and expanded ACP targets'))
  .option('--json', 'emit stable JSON')
  .action(opts => {
    try {
      const cfg = loadConfig(opts.configuration);
      const result = { schemaVersion: 1, ok: true, loops: cfg.loops.length,
        pairs: cfg.roles.reduce((sum, role) => sum + (role.loops?.length ?? 0), 0) };
      if (opts.json) console.log(JSON.stringify(result));
      else console.log(`valid: ${result.loops} loop(s), ${result.pairs} resolved role pair(s)`);
    } catch (error) { loopFailure(error, opts.json === true); }
  });

cOpt(loopsCommand.command('list').description('list redacted resolved loop definitions'))
  .option('--role <role>', 'filter to one permanent role')
  .option('--json', 'emit stable JSON')
  .action(opts => {
    try {
      const cfg = loadConfig(opts.configuration);
      if (opts.role) findRole(cfg, opts.role);
      const values = cfg.loops.filter(loop => !opts.role || loop.roleNames.includes(opts.role)).map(loop => ({
        name: loop.name, selectors: loop.selectors, roles: loop.roleNames,
        enabled: loop.enabled, intervalMs: loop.intervalMs, initialDelayMs: loop.initialDelayMs,
        jitterMs: loop.jitterMs, prompt: { bytes: loop.promptBytes, sha256: loop.promptHash },
        sourceFile: loop.sourceFile,
      }));
      if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, loops: values }));
      else for (const loop of values)
        console.log(`${loop.name} ${loop.enabled ? 'enabled' : 'disabled'} every=${formatDuration(loop.intervalMs)} roles=${loop.roles.join(',')} prompt=${loop.prompt.bytes}B/${loop.prompt.sha256.slice(0, 12)}`);
    } catch (error) { loopFailure(error, opts.json === true); }
  });

function selectLoopConfig(configuration: string | undefined, roleName: string, loopName?: string) {
  const cfg = loadConfig(configuration);
  const role = findRole(cfg, roleName);
  const definitions = role.loops ?? [];
  if (loopName && !definitions.some(loop => loop.name === loopName))
    throw new Error(`role '${roleName}' has no scheduled loop '${loopName}'`);
  return { role, definitions };
}

function renderLoopRows(role: string, state: ReturnType<typeof readScheduledLoops>, loop?: string): string[] {
  if (!state) return [];
  return Object.entries(state.loops).filter(([name]) => !loop || name === loop).map(([name, item]) =>
    `${role}/${name} ${item.enabled?'enabled':'disabled'} next=${item.enabled?item.nextDueAt:'none'} last=${item.lastOutcome??'never'}`
      + (item.deferred?` deferred=${item.deferred}`:''));

}

cOpt(loopsCommand.command('status [role] [loop]').description('show live or stored loop state'))
  .option('--json', 'emit stable JSON')
  .action(async (roleName, loopName, opts) => {
    try {
      const cfg = loadConfig(opts.configuration);
      const roles = roleName ? [findRole(cfg, roleName)] : cfg.roles.filter(role => role.loops?.length);
      if (roleName && loopName) selectLoopConfig(opts.configuration, roleName, loopName);
      const results = [];
      for (const role of roles) {
        let state = readScheduledLoops(agentDir(role.name));
        let evidence = 'stored';
        const live = permanentLoopControlDir(role.name);
        if (live) try {
          const response = await controlRequest(live, { command: 'loop_status' }, 2_000);
          if (response.ok) { state = response.result as typeof state; evidence = 'live'; }
        } catch { /* stored evidence remains honest; timeout is not offline */ }
        // Stored evidence is only as current as the last write that landed.
        const verdict = state && evidence === 'stored' ? storedLoopHealth(state, Date.now()) : undefined;
        results.push({
          role: role.name, evidence, state,
          health: verdict ? verdict.health : state?.health ?? null,
          staleMs: verdict?.stale ? verdict.ageMs : null,
        });
      }
      if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, roles: results }));
      else {
        const rows = results.flatMap(result => renderLoopRows(result.role, result.state, loopName)
          .map(row => `${row} evidence=${result.evidence} health=${result.health}`
            + (result.staleMs === null ? '' : ` stale=${formatDuration(result.staleMs)}`)));
        console.log(rows.join('\n') || '(no scheduled loop state)');
      }
    } catch (error) { loopFailure(error, opts.json === true); }
  });

cOpt(loopsCommand.command('reload <role>').description('reload trusted scheduled-loop config in a live managed role'))
  .option('--json', 'emit stable JSON')
  .action(async (roleName, opts) => {
    try {
      const { role } = selectLoopConfig(opts.configuration, roleName);
      if (!isSessionBackend(role.session))
        throw new Error(`role '${roleName}' has no managed session control`);
      const stateDir = permanentLoopControlDir(roleName);
      if (!stateDir) throw new SessionControlError('control-unavailable',
        `role '${roleName}' has no live authenticated ACP control socket`);
      const response = await controlRequest(stateDir, { command: 'reload_config' });
      if (!response.ok)
        throw new SessionControlError(response.kind ?? 'backend', response.error ?? 'config reload failed');
      const result = response.result as { changed: boolean; loops: number };
      if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, ok: true, role: roleName, ...result }));
      else console.log(`${roleName}: ${result.changed ? 'reloaded' : 'unchanged'} (${result.loops} loops)`);
    } catch (error) {
      loopFailure(error, opts.json === true,
        error instanceof SessionControlError
          && ['timeout', 'control-unavailable'].includes(error.kind) ? 2 : 1);
    }
  });

for (const command of ['run-now', 'disable', 'enable'] as const) {
  cOpt(loopsCommand.command(`${command} <role> <loop>`)
    .description(`${command} one trusted configured loop through the live private control socket`))
    .option('--json', 'emit stable JSON')
    .action(async (roleName, loopName, opts) => {
      try {
        const { role, definitions } = selectLoopConfig(opts.configuration, roleName, loopName);
        if (!isSessionBackend(role.session))
          throw new Error(`role '${roleName}' has no managed session control`);
        const definition = definitions.find(loop => loop.name === loopName)!;
        if (command === 'enable' && !definition.enabled)
          throw new Error(`loop '${loopName}' is disabled in YAML; edit the config before enabling it`);
        const stateDir = permanentLoopControlDir(roleName);
        if (!stateDir) throw new SessionControlError('control-unavailable',
          `role '${roleName}' has no live authenticated ACP control socket`);
        const response = await controlRequest(stateDir, {
          command: command === 'run-now' ? 'loop_run_now'
            : command === 'disable' ? 'loop_disable' : 'loop_enable',
          loop: loopName,
        });
        if (!response.ok)
          throw new SessionControlError(response.kind ?? 'backend', response.error ?? 'loop control failed');
        const result = response.result as TemplateAction;
        if (opts.json) console.log(JSON.stringify({ schemaVersion: 1, ok: true, role: roleName, loop: loopName, ...result }));
        else console.log(`${roleName}/${loopName}: ${result.state}${result.runId ? ` ${result.runId}` : ''}`);
        if (command === 'run-now' && result.state !== 'queued') process.exitCode = 3;
      } catch (error) {
        loopFailure(error, opts.json === true,
          error instanceof SessionControlError
            && ['timeout', 'control-unavailable'].includes(error.kind) ? 2 : 1);
      }
    });
}

const ownerChannelCommand = program.command('owner-channel')
  .description('manage owner routing and task-correlated reports through a running role supervisor')
  .addHelpText('after', '\nPairing is two-step: establish a contact first, then explicitly authorize its exact CID.');
const ownerContactCommand = ownerChannelCommand.command('contact')
  .description('establish contacts without granting owner authority');
const ownerAuthorizationCommand = ownerChannelCommand.command('owner')
  .description('manage the effective owner CID set (separate from contacts)');
const ownerTaskCommand = ownerChannelCommand.command('task')
  .description('register and report bounded follow-up work correlated to an authenticated owner request');

cOpt(ownerTaskCommand.command('open <Role> <active-request-id>')
  .description('register a durable follow-up task during the exact active owner request'))
  .action(async (role, requestId, opts) => {
    try {
      if (!OWNER_REQUEST_ID_RE.test(requestId))
        throw new Error('owner task request ID must be exactly 64 lowercase hexadecimal characters');
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'task_open', requestId,
      });
      if (result.action !== 'task_open') throw new Error('unexpected owner-channel response');
      console.log(`Owner task ${result.taskId} opened; expires ${result.expiresAt}.`);
    } catch (e) { die(e); }
  });

cOpt(ownerTaskCommand.command('report <Role> <task-id>')
  .description('send a proactive follow-up to the task\'s stored authenticated origin')
  .requiredOption('--phase <phase>', 'progress, done, or blocked')
  .requiredOption('--message-stdin', 'read the one-line report body from stdin'))
  .action(async (role, taskId, opts) => {
    try {
      if (!OWNER_REQUEST_ID_RE.test(taskId))
        throw new Error('owner task ID must be exactly 64 lowercase hexadecimal characters');
      const phase = String(opts.phase);
      if (!['progress', 'done', 'blocked'].includes(phase))
        throw new Error('owner task report phase must be progress, done, or blocked');
      const message = readFileSync(0, 'utf8');
      if (Buffer.byteLength(message) > MAX_OWNER_UPDATE_BYTES)
        throw new Error(`owner task report input exceeds ${MAX_OWNER_UPDATE_BYTES} bytes`);
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'task_report', taskId, phase: phase as 'progress' | 'done' | 'blocked', message,
      });
      if (result.action !== 'task_report') throw new Error('unexpected owner-channel response');
      console.log(`Owner task report ${result.sequence} delivered; task ${result.state}.`);
    } catch (e) { die(e); }
  });

cOpt(ownerChannelCommand.command('update <Role> <request-id>')
  .description('send one bounded agent-authored update for an active owner request')
  .requiredOption('--phase <phase>', 'working, approval, or blocked')
  .requiredOption('--message-stdin', 'read the one-line update body from stdin'))
  .action(async (role, requestId, opts) => {
    try {
      if (!OWNER_REQUEST_ID_RE.test(requestId))
        throw new Error('owner update request ID must be exactly 64 lowercase hexadecimal characters');
      const phase = String(opts.phase);
      if (!['working', 'approval', 'blocked'].includes(phase))
        throw new Error('owner update phase must be working, approval, or blocked');
      const message = readFileSync(0, 'utf8');
      if (Buffer.byteLength(message) > MAX_OWNER_UPDATE_BYTES)
        throw new Error(`owner update input exceeds ${MAX_OWNER_UPDATE_BYTES} bytes`);
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'request_update', requestId,
        phase: phase as 'working' | 'approval' | 'blocked', message,
      });
      if (result.action !== 'request_update') throw new Error('unexpected owner-channel response');
      console.log(`Owner update ${result.sequence} delivered.`);
    } catch (e) { die(e); }
  });

cOpt(ownerContactCommand.command('list <Role>')
  .description('list established/pending contacts using safe identity metadata only'))
  .action(async (role, opts) => {
    try {
      const result = await manageOwnerChannel(role, opts.configuration, { action: 'contact_list' });
      if (result.action !== 'contact_list') throw new Error('unexpected owner-channel response');
      if (!result.contacts.length) { console.log('(no contacts)'); return; }
      console.log('ADDRESS\tNAME\tSTATUS\tKIND');
      for (const contact of result.contacts) console.log([
        contact.cid, contact.name, contact.status, contact.kind ?? '',
      ].join('\t'));
    } catch (e) { die(e); }
  });

cOpt(ownerContactCommand.command('invite <Role>')
  .description('generate an invite on the already-bound owner channel')
  .option('--name <label>', 'optional contact label'))
  .action(async (role, opts) => {
    try {
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'contact_invite', ...(opts.name ? { name: String(opts.name) } : {}),
      });
      if (result.action !== 'contact_invite') throw new Error('unexpected owner-channel response');
      // Invite material is intentionally the only stdout content.
      process.stdout.write(result.invite + '\n');
    } catch (e) { die(e); }
  });

cOpt(ownerContactCommand.command('add <Role>')
  .description('accept an invite without granting owner authority')
  .option('--invite-file <path>', 'read invite material from a file')
  .option('--invite-stdin', 'read invite material from stdin')
  .option('--name <label>', 'optional contact label'))
  .action(async (role, opts) => {
    try {
      if (Boolean(opts.inviteFile) === Boolean(opts.inviteStdin))
        throw new Error('choose exactly one of --invite-file <path> or --invite-stdin');
      const invite = readFileSync(opts.inviteStdin ? 0 : String(opts.inviteFile), 'utf8').trim();
      if (!invite) throw new Error('invite input is empty');
      if (Buffer.byteLength(invite) > MAX_INVITE_BYTES)
        throw new Error(`invite input exceeds ${MAX_INVITE_BYTES} bytes`);
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'contact_add', invite, ...(opts.name ? { name: String(opts.name) } : {}),
      });
      if (result.action !== 'contact_add') throw new Error('unexpected owner-channel response');
      console.log('Invite accepted; contact establishment is pending peer verification.');
      console.log('No owner authority was granted. After the contact is established, authorize its exact CID separately.');
    } catch (e) { die(e); }
  });

cOpt(ownerAuthorizationCommand.command('list <Role>')
  .description('show baseline/dynamic source and effective authorization state'))
  .action(async (role, opts) => {
    try {
      const result = await manageOwnerChannel(role, opts.configuration, { action: 'owner_list' });
      if (result.action !== 'owner_list') throw new Error('unexpected owner-channel response');
      if (!result.integrity.ok)
        console.error('warning: owner authorization overlay is corrupt; effective authorization is fail-closed');
      console.log('CID\tSOURCE\tEFFECTIVE');
      for (const owner of result.owners)
        console.log(`${owner.cid}\t${owner.source}\t${owner.effective ? 'yes' : 'no'}`);
    } catch (e) { die(e); }
  });

cOpt(ownerAuthorizationCommand.command('authorize <Role> <contact-cid>')
  .description('authorize an exact CID which is already an established contact'))
  .action(async (role, cid, opts) => {
    try {
      assertContactCid(cid);
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'owner_authorize', cid,
      });
      if (result.action !== 'owner_authorize') throw new Error('unexpected owner-channel response');
      console.log(`Authorized owner ${result.owner.cid} (${result.owner.source}).`);
    } catch (e) { die(e); }
  });

cOpt(ownerAuthorizationCommand.command('revoke <Role> <contact-cid>')
  .description('revoke an exact effective owner CID; the last owner is protected'))
  .action(async (role, cid, opts) => {
    try {
      assertContactCid(cid);
      const result = await manageOwnerChannel(role, opts.configuration, {
        action: 'owner_revoke', cid,
      });
      if (result.action !== 'owner_revoke') throw new Error('unexpected owner-channel response');
      console.log(`Revoked owner ${result.owner.cid} (${result.owner.source}).`);
    } catch (e) { die(e); }
  });

/**
 * A watchdog is addressable if it's still configured, or its store dir survives
 * config removal. The name-shape check runs BEFORE any filesystem lookup
 * A hostile `name` (path separators, '..', etc.) must never
 * reach `join(watchdogsRoot(), name)` — treated as simply unknown, same as
 * store.ts's own `watchdogDir` choke-point guard (defense in depth).
 */
function watchdogKnown(name: string, configPath?: string): boolean {
  let configured: string[] = [];
  try {
    configured = loadConfig(configPath).watchdogs.map(w => w.name);
  } catch { /* config missing/broken: fall through to the store check */ }
  return watchdogAddressable(name, configured);
}

function renderHeldDownLine(state: WatchdogSchedulerState): string | undefined {
  if (!state.heldDown) return undefined;
  return `HELD DOWN since ${state.heldSince ?? 'unknown'} after ${state.consecutiveFailures} `
    + `consecutive failures: ${state.lastError ?? 'unknown error'}`;
}

/** errorReport() carries a bounded diagnostic tail as an extra key outside WatchdogReport proper. */
type ReportWithTail = WatchdogReport & { tail?: string };

/** Full human rendering of one report: header, held-down warning, counts, then non-healthy roles + evidence. */
function renderReport(report: WatchdogReport, heldState: WatchdogSchedulerState): string {
  const lines: string[] = [`● ${report.watchdog} — run ${report.run_id} (${report.status})`];
  const held = renderHeldDownLine(heldState);
  if (held) lines.push(held);
  const s = report.summary;
  lines.push(`  checked=${s.checked} healthy=${s.healthy} idle=${s.idle} anomalies=${s.anomalies}`);
  if (report.error) lines.push(`  error: ${report.error}`);
  for (const role of report.roles) {
    if (role.status === 'healthy') continue;
    lines.push(`  ${role.role}  ${role.status}  ${role.reason ?? ''}`.trimEnd());
    for (const ev of role.evidence ?? []) lines.push(`    - [${ev.source}] ${ev.detail} (${ev.observed_at})`);
    if (role.alerted) {
      const alert = report.alerts.find(a => a.role === role.role);
      lines.push(`    alerted -> ${alert?.coordinator ?? '?'}`);
    }
  }
  const tail = (report as ReportWithTail).tail;
  if (report.status === 'error' && tail) {
    lines.push('  --- output tail ---');
    for (const l of tail.split('\n')) lines.push(`  ${l}`);
  }
  return lines.join('\n');
}

function renderRunDuration(startedAt: string, finishedAt: string): string {
  const started = Date.parse(startedAt);
  const finished = Date.parse(finishedAt);
  return Number.isFinite(started) && Number.isFinite(finished)
    ? formatDuration(Math.max(0, finished - started)) : '-';
}

/** `--list` table: run-id, started, duration, status, checked/healthy/idle/anomalies, [error]. */
function renderRunList(entries: RunListEntry[]): string {
  const header = ['run-id'.padEnd(18), 'started'.padEnd(22), 'duration'.padEnd(8),
    'status'.padEnd(10), 'checked/healthy/idle/anomalies', 'error'].join('  ');
  const rows = entries.map(e => {
    const s = e.summary;
    const cols = [
      e.runId.padEnd(18), (e.startedAt || '-').padEnd(22),
      renderRunDuration(e.startedAt, e.finishedAt).padEnd(8), e.status.padEnd(10),
      `${s.checked}/${s.healthy}/${s.idle}/${s.anomalies}`.padEnd(31),
    ];
    if (e.error) cols.push(e.error);
    return cols.join('  ').trimEnd();
  });
  return [header, ...rows].join('\n');
}

cOpt(program.command('watchdog-run <name>')
  .description('run one watchdog check now, foreground, same storage as the scheduler'))
  .action(async (name: string, opts: { configuration?: string }) => {
    try {
      const cfg = loadConfig(opts.configuration);
      const wd = cfg.watchdogs.find(w => w.name === name);
      if (!wd) throw new Error(`unknown watchdog '${name}'`);
      if (!acquireRunLock(name)) throw new Error(`watchdog '${name}' is already running (run lock held)`);
      try {
        const { report, storedPath } = await executeWatchdogRun(wd, {
          binPath, log: l => console.log(l), cfg,
        });
        console.log(`stored: ${storedPath}`);
        console.log(renderReport(report, readSchedulerState(name)));
      } finally { releaseRunLock(name); }
    } catch (e) { die(e); }
  });

cOpt(program.command('watchdog-report <name> [runId]')
  .description('show a watchdog run report: latest by default, a specific run by id, --list, or --json'))
  .option('--list', 'list runs instead of showing one')
  .option('--json', 'print the stored report file bytes unmodified')
  .action((name: string, runId: string | undefined, opts: { configuration?: string; list?: boolean; json?: boolean }) => {
    try {
      if (!watchdogKnown(name, opts.configuration)) throw new Error(`unknown watchdog '${name}'`);

      if (opts.list) {
        // --list has no single stored file to echo byte-for-byte, so --json here can't
        // mean "raw stored bytes" the way it does for a single report. Contract: emit
        // machine-readable run metadata instead (JSON.stringify of listRuns()'s
        // RunListEntry[], wrapped in { runs }) — the single-report --json path below is
        // unaffected and still prints the exact stored bytes.
        if (opts.json) {
          console.log(JSON.stringify({ runs: listRuns(name) }, null, 2));
          return;
        }
        const held = renderHeldDownLine(readSchedulerState(name));
        if (held) console.log(held);
        console.log(renderRunList(listRuns(name)));
        return;
      }

      const report = runId !== undefined ? readReport(name, runId) : latestReport(name);
      if (!report) {
        throw new Error(runId !== undefined
          ? `watchdog '${name}': no such run '${runId}'`
          : `watchdog '${name}' has no reports`);
      }

      if (opts.json) {
        console.log(readFileSync(joinPath(reportsDir(name), `${runId ?? report.run_id}.json`), 'utf8'));
        return;
      }

      console.log(renderReport(report, readSchedulerState(name)));
    } catch (e) { die(e); }
  });

registerAntsCommands(program, die);

cOpt(program.command('rm <name>').description('archive and remove a role, or hide a saved Ours session for Restore'))
  .option('--acknowledge-coordinator', 'legacy option, coordinator contacts are preserved')
  .option('--action-id <id>', 'reuse a saved session removal request')
  .action(async (name, opts) => {
    try {
      await localRemoval(opts.configuration, deps()).removeDirect({
        actor: { kind: 'local_control', surface: 'cli' }, role: name,
        coordinatorAcknowledged: opts.acknowledgeCoordinator, actionId: opts.actionId,
      });
    } catch (e) { die(e); }
  });

cOpt(program.command('spawn [name]').description('spawn a new agent (permanent by default)'))
  .option('--name <name>', 'agent name (alternative to the positional name)')
  .option('--brain <selection>', 'Brain ID or inline:{...} definition')
  .option('--role <selection>', 'Role ID or inline:{...} definition')
  .option('--temp', 'temporary: independent transient supervisor, archived on retirement, gone on reboot')
  .option('--identity <name>', 'ours identity to bind (default: Agent name)')
  .option('--cwd <dir>', 'working directory')
  .option('--coordinator <name>', 'announce target')
  .option('--approval <mode>', 'fleet permission mode: ask|auto|allow (Codex ACP allow selects agent-full-access; deny is deprecated)')
  .option('--filesystem <mode>', 'common filesystem intent: read-only|workspace|unrestricted')
  .option('--isolation-file <path>', 'file holding an isolation: mapping (same schema as fleet.yaml)')
  .option('--loops-file <path>', 'owner-only YAML containing exactly loops: for this temporary agent')
  .option('--no-loops', 'explicitly disable temporary-agent loops')
  .option('--dry-run', 'validate and print without reserving or creating anything')
  .option('--json', 'with --dry-run, emit a stable secret-safe JSON result')
  .action(async (name, opts) => {
    try {
      const roleName = String(name ?? opts.name ?? '');
      if (!roleName) throw new Error('agent name is required (positional or --name)');
      if (name && opts.name && name !== opts.name)
        throw new Error(`positional agent name conflicts with --name`);
      const o: SpawnOpts = {
        name: roleName, temp: opts.temp,
        brain: parseAgentSelection(opts.brain, 'brain'), role: parseAgentSelection(opts.role, 'role'),
        identity: opts.identity, cwd: opts.cwd, coordinator: opts.coordinator,
        approval: opts.approval,
        filesystem: opts.filesystem,
        isolationFile: opts.isolationFile, configPath: opts.configuration,
        loopsFile: opts.loopsFile, noLoops: opts.loops === false,
        loopSource: opts.loopsFile || opts.loops === false ? 'cli' : 'omitted',
        dryRun: opts.dryRun, json: opts.json,
      };
      if (o.json && !o.dryRun) throw new Error('--json is currently valid only with --dry-run');
      const creationDeps = deps();
      const creation = new RoleCreationService({ configPath: opts.configuration,
        ops: creationDeps, binPath, journal: false });
      if (o.dryRun) {
        const result = (await creation.reviewSpawn(o)).plan.preview;
        if (o.json) {
          process.stdout.write(`${JSON.stringify({
            schemaVersion: result.schemaVersion,
            warning: result.warning,
            roleDocument: redactSensitive(result.roleDocument),
            resolvedRole: resolvedRolePlan(result.resolvedRole),
          }, null, 2)}\n`);
        } else {
          console.log(`# dry-run: ${result.warning}`);
          process.stdout.write(stringify(result.roleDocument));
        }
        return;
      }
      const proxyStateDir = process.env[FLEET_PROXY_STATE_DIR_ENV];
      if (proxyStateDir) {
        // Paths entered in the agent shell belong to that shell's cwd, not the
        // supervisor process. Normalize before crossing the control boundary.
        for (const key of ['isolationFile', 'loopsFile'] as const) {
          if (o[key]) o[key] = resolvePath(o[key]!);
        }
        const response = await controlRequest(
          proxyStateDir, { command: 'fleet_spawn', spawn: o }, 10 * 60_000);
        if (!response.ok)
          throw new SessionControlError(response.kind ?? 'backend', response.error ?? 'managed spawn failed');
        const result = response.result as ManagedFleetSpawnResult;
        const expectedCaller = process.env[FLEET_PROXY_CALLER_ENV];
        if (expectedCaller && result.caller !== expectedCaller)
          throw new Error(`fleet proxy caller mismatch: expected '${expectedCaller}', got '${result.caller}'`);
        console.log(`spawned ${result.lifetime} agent '${result.role}' through `
          + `${result.caller}'s fleet proxy (state: ${result.statePath})`);
        console.log(`  ${result.harness}/${result.session}`
          + `${result.model ? ` model=${result.model}` : ''}`
          + (result.permissionMode
            ? '; '+(describePermissionMode(result.harness,result.permissionMode) ??
              `permission=${result.permissionMode.fleetMode} native=${result.permissionMode.nativeMode}`)
            : '') + '; '
          + `monitor=${result.monitor.mode} interrupt=${result.monitor.interrupt}`);
        if (result.inherited.length)
          console.log(`  inherited omitted defaults from ${result.caller}: ${result.inherited.join(', ')}`);
        if (result.configuration) console.log(`  ${renderAgentConfiguration(result.configuration)}`);
        console.log(`→ watch it: ours-fleet peek ${result.role}   |   attach: ours-fleet attach ${result.role}`);
        return;
      }
      const created = await creation.createDirect(o);
      const plannedPermissionMode = effectivePermissionMode(created.plan.preview.resolvedRole);
      if (o.temp) {
        const dir = created.statePath;
        console.log(`spawned temp agent '${roleName}' (state: ${dir}; gone on exit/reboot)`);
      } else {
        const file = created.statePath;
        console.log(`spawned '${roleName}' (config: ${file})`);
      }
      // The same provenance that was persisted, so what the operator reads now
      // and what a reviewer reads later cannot disagree.
      if (lastProvenance) {
        console.log(`  created by ${lastProvenance.command} `
          + `v${lastProvenance.fleetVersion}+${lastProvenance.fleetBuild} `
          + `at ${lastProvenance.createdAt} (${lastProvenance.lifetime})`);
        for (const line of formatProvenance(lastProvenance)) console.log(line);
      }
      console.log('  '+(describePermissionMode(created.plan.preview.resolvedRole.harness,plannedPermissionMode)
        ?? `permission=${plannedPermissionMode.fleetMode} native=${plannedPermissionMode.nativeMode}`));
      console.log(`  ${renderAgentConfiguration(summarizeResolvedLaunch(
        created.plan.preview.resolvedRole, {
          role: selectionOrigin(o.role ?? o.agentDefinition?.role),
          brain: selectionOrigin(o.brain ?? o.agentDefinition?.brain),
          permissionMode: plannedPermissionMode,
        },
      ))}`);
      console.log(`→ watch it: ours-fleet peek ${roleName}   |   attach: ours-fleet attach ${roleName}`);
    } catch (e) { die(e); }
  });

function renderManagedCliReport(report: ManagedCliReport): string {
  const lines = [
    `Managed CLI setup for ${report.configuration}`,
    `  node ${report.node}`, `  cli  ${report.cli}`,
    `  platform ${report.platform.os}${report.platform.declared ? '' : ' (not a declared platform)'}`,
  ];
  for (const role of report.roles) {
    if (role.setup.state === 'not-declared') continue;
    lines.push('', `${role.role} (${role.harness}/${role.session}) — ${role.workflows.join(', ')}`);
    lines.push(`  setup (static): ${role.setup.state}${role.setup.action ? ` [${role.setup.action}]` : ''} — ${role.setup.detail}`);
    if (role.setup.artifact) lines.push(`    ${role.setup.artifact}`);
    lines.push(`  running session: ${role.session_policy}`);
    lines.push(`  observed (audit ledger): ${role.observed.summary}`);
    if (role.commandPrefix) lines.push(`  invoke as: ${role.commandPrefix} <command>`);
    for (const line of role.scope) lines.push(`  scope: ${line}`);
    for (const line of role.warnings) lines.push(`  note: ${line}`);
  }
  if (!report.roles.some(role => role.setup.state !== 'not-declared'))
    lines.push('', 'No agent declares managed_cli. Nothing was generated and no permission changed.',
      'Enable it for one agent with: ours-fleet managed-cli setup --enable <Agent>');
  for (const item of report.removed) lines.push('', `${item.action}: ${item.path} — ${item.detail ?? ''}`);
  lines.push('', ...report.disclosure.map(line => `* ${line}`));
  return lines.join('\n');
}

const managedCliCommand = program.command('managed-cli')
  .description('prepare and inspect native harness policy for Fleet commands run from a command sandbox');
for (const [name, write, description] of [
  ['setup', true, 'generate the policy for agents declaring managed_cli; starts no session and no model'],
  ['status', false, 'compare generated policy and observed supervisor access without changing anything'],
] as const) {
  const command = cOpt(managedCliCommand.command(name).description(description)).option('--json', 'JSON output');
  if (write) command.option('--enable <agent>',
    'first add managed_cli: [task-workflow] to this Agent file (repeatable); its permissions are not changed',
    (value: string, all: string[]) => [...all, value], [] as string[])
    .option('--workflow <id>', `workflow --enable adds (${MANAGED_CLI_WORKFLOW_IDS.join(', ')})`, 'task-workflow');
  command.action((opts: { configuration?: string; json?: boolean; enable?: string[]; workflow?: string }) => {
    try {
      const enabled = [];
      if (opts.enable?.length) {
        if (!(MANAGED_CLI_WORKFLOW_IDS as readonly string[]).includes(opts.workflow ?? ''))
          throw new Error(`unknown workflow '${opts.workflow}'; supported: ${MANAGED_CLI_WORKFLOW_IDS.join(', ')}`);
        // Validate every name before the first file is touched.
        const cfg = loadConfig(opts.configuration);
        for (const agent of opts.enable) findRole(cfg, agent);
        for (const agent of opts.enable)
          enabled.push({ agent, ...enableManagedCli(opts.configuration, agent, opts.workflow as ManagedCliWorkflowId) });
      }
      const report = managedCliReport(loadConfig(opts.configuration), opts.configuration, { write });
      if (opts.json) { console.log(JSON.stringify({ ...report, enabled }, null, 2)); }
      else {
        for (const item of enabled)
          console.log(`${item.changed ? 'Enabled' : 'Already enabled'} ${opts.workflow} for ${item.agent} in ${item.file}`);
        console.log(renderManagedCliReport(report));
      }
      const failing = report.roles.filter(role => ['unsupported', 'conflict', 'stale', 'missing'].includes(role.setup.state));
      if (failing.length) throw new FleetCliExit(1);
    } catch (error) { if (error instanceof FleetCliExit) throw error; die(error); }
  });
}

cOpt(program.command('doctor').description('prerequisite report'))
  .option('--harness <id>', 'check one harness explicitly')
  .option('--yaml-mode <mode>', 'non-plain YAML policy: compat|strict', 'compat')
  .action(async opts => {
    if (!['compat', 'strict'].includes(opts.yamlMode))
      die(`invalid --yaml-mode '${opts.yamlMode}'; allowed: compat, strict`);
    const rep = await doctor({
      harness: opts.harness,
      configPath: opts.configuration,
      yamlMode: opts.yamlMode as YamlMode,
      serviceRegistration: { binPath },
    });
    for (const c of rep.checks) console.log(`${c.ok ? 'ok  ' : 'MISS'} ${c.name.padEnd(22)} ${c.detail}`);
    if (!rep.ok) throw new FleetCliExit(1);
  });

const serviceCommand = program.command('service')
  .description('installed Fleet service definitions (supervisor, web, watchdogs)');
const printRegistrations = (reports: RegistrationReport[], json?: boolean) => {
  if (json) console.log(JSON.stringify({ binPath, services: reports }, null, 2));
  else for (const report of reports) console.log(describeRegistration(report));
};
serviceCommand.command('check')
  .description('report whether installed definitions and running services use this release; changes nothing')
  .option('--json', 'machine-readable report')
  .action(async (opts: { json?: boolean }) => {
    const reports = await refreshServiceRegistrations({ binPath, write: false });
    printRegistrations(reports, opts.json);
    if (registrationDrift(reports).length) throw new FleetCliExit(1);
  });
serviceCommand.command('refresh')
  .description('point installed definitions at this release; never creates, enables, starts, stops or restarts a service')
  .option('--json', 'machine-readable report')
  .action(async (opts: { json?: boolean }) => {
    const reports = await refreshServiceRegistrations({ binPath, write: true });
    printRegistrations(reports, opts.json);
    const hints = serviceRestartHints(reports, process.platform);
    if (!opts.json && hints.length)
      console.log('A running service still uses another release. Restart it when convenient; '
        + `agents restart through their supervisor.\n${hints.map(hint => `  ${hint}`).join('\n')}`);
  });

cOpt(program.command('init').description('add missing Fleet defaults while preserving existing configuration')
  .option('--settings <file>', 'validated InitAnswers JSON; runs without interactive questions'))
  .action(async (opts: { configuration?: string; settings?: string }) => {
    const configuration = opts.configuration ?? defaultConfigPath();
    if (!opts.settings && !isInteractiveTerminal(process.stdin, process.stdout))
      die('ours-fleet init requires an interactive terminal; no host setup ran and no configuration changed');
    try {
      const initDeps = {
        async hostSetup() {
          for (const d of [agentsRoot(), tmpRoot(), logsRoot()]) mkdirSync(d, { recursive: true });
          for (const message of await pickBackend().init(binPath)) console.log(message);
        },
        publish: (path: string, setup: Parameters<typeof publishSetup>[1]) => publishSetup(path, setup),
      };
      const result = opts.settings
        ? await executeInitAnswers(readInitSettings(opts.settings), configuration, initDeps)
        : await executeInitWizard(
          new TerminalPrompter(process.stdin, process.stdout), configuration, initDeps,
        );
      if (!result) {
        console.log('Fleet setup cancelled. No host setup ran and no configuration changed.');
        throw new FleetCliExit(1);
      }
      const prior = result.manifestExisted && result.rootExisted ? 'manifest and split configuration'
        : result.manifestExisted ? 'manifest only'
          : result.rootExisted ? 'split configuration only' : 'no previous targets';
      console.log(`${result.replacedExisting ? 'Preserved existing files and added missing defaults to' : 'Created'} Fleet setup: ${result.configPath} and ${result.splitRoot}`);
      console.log(`Previous targets: ${prior}.`);
      console.log(`Private recovery record: ${result.recoveryPath}`);
      console.log(INIT_COMPLETION_GUIDANCE);
    } catch (error) {
      if (error instanceof FleetCliExit) throw error;
      die(error);
    }
  });

cOpt(program.command('migrate-agent-templates')
  .description('dry-run the exact legacy starter split; add --write to apply atomically')
  .option('--write', 'apply the reviewed migration and retain a private recovery backup'))
  .action((opts: { configuration?: string; write?: boolean }) => {
    try {
      const result = migrateLegacyStarterPresets(opts.configuration ?? defaultConfigPath(), { write: opts.write });
      console.log(result.write ? 'Applied legacy starter migration.' : 'Dry run only; no files were changed.');
      for (const move of result.moves) console.log(`Move ${move.from} -> ${move.to}`);
      for (const addition of result.additions) console.log(`Add ${addition}`);
      console.log(`Staging path: ${result.stagingPath}`);
      console.log(`Recovery backup: ${result.backupPath}`);
      if (!result.write) console.log('Re-run with --write to apply this exact migration class.');
    } catch (error) { die(error); }
  });

cOpt(program.command('migrate-role-defaults')
  .description('preview adoption of recognized packaged role defaults; add --write to apply atomically')
  .option('--write', 'apply the reviewed migration and retain a private recovery backup'))
  .action((opts: { configuration?: string; write?: boolean }) => {
    try {
      const result = migratePackagedRoleDefaults(opts.configuration ?? defaultConfigPath(), { write: opts.write });
      console.log(result.write ? 'Applied packaged role-default migration.' : 'Dry run only; no files were changed.');
      for (const path of result.removals) console.log(`Remove ${path}`);
      for (const path of result.replacements) console.log(`Replace ${path}`);
      for (const path of result.additions) console.log(`Add ${path}`);
      for (const path of result.customized) console.log(`Preserve customized ${path}`);
      for (const path of result.conflicts) console.log(`Customized Coordinator kept at ${path}. Review its team instructions before relying on automatic launch.`);
      const notice = teamUpgradeNotice();
      if (notice) console.log(notice);
      console.log(`Staging path: ${result.stagingPath}`);
      console.log(`Recovery backup: ${result.backupPath}`);
      if (!result.write) console.log('Re-run with --write to adopt only these exact recognized defaults.');
    } catch (error) { die(error); }
  });

cOpt(program.command('migrate-assistant')
  .description(`dry-run renaming the default coordinator Agent ${PREVIOUS_AGENT} to ${ASSISTANT_AGENT}, keeping its data; add --write (with Fleet stopped) to apply`)
  .option('--write', 'apply it; refuses while the supervisor, web, watchdogs or the Agent run')
  .option('--json', 'print one JSON report'))
  .action(async (opts: { configuration?: string; write?: boolean; json?: boolean }) => {
    try {
      const result = await migrateToAssistant(opts.configuration ?? defaultConfigPath(), { write: opts.write });
      if (opts.json) { console.log(JSON.stringify({ version: 1, ...result })); return; }
      if (result.state === 'current') { console.log(`Already migrated: the coordinator Agent is ${ASSISTANT_AGENT}.`); return; }
      if (result.state === 'absent') { console.log(`No ${PREVIOUS_AGENT} Agent; nothing to migrate.`); return; }
      console.log(result.write ? `Migrated ${PREVIOUS_AGENT} to ${ASSISTANT_AGENT}.` : 'Dry run only; no files were changed.');
      for (const action of result.actions) console.log(action);
      for (const note of result.notes ?? []) console.log(`Note: ${note}`);
      if (result.backupPath) console.log(`Recovery backup: ${result.backupPath}`);
      if (!result.write) console.log('Stop Fleet, then re-run with --write to apply.');
    } catch (error) {
      if (!opts.json) die(error);
      const code = error instanceof AssistantMigrationError ? error.code : 'ASSISTANT_MIGRATION_FAILED';
      console.log(JSON.stringify({ version: 1, state: 'refused', error: { code, message: error instanceof Error ? error.message : String(error) } }));
      process.exit(1);
    }
  });

const webCommand = cOpt(program.command('web').description('start the Fleet HTTP service used by the App'))
  .enablePositionalOptions()
  .option('--port <port>', 'loopback service port (default: 49271)', value => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port');
    return port;
  })
  .option('--no-open', 'accepted for existing service units; Fleet opens no browser')
  .option('--bind <address>', 'explicit listen address (default: 127.0.0.1)')
  .option('--public-origin <url>', 'browser origin served by an explicit reverse proxy')
  .option('--password-file <path>', 'configure password protection from an owner-readable file')
  .option('--no-password', 'intentionally configure an unprotected control panel')
  .option('--pairing', 'configure trusted-browser pairing mode')
  .action(async opts => {
    try {
      const accessNotice = configureWebAccess(opts);
      const manager = new WebServiceManager();
      for (const line of await manager.install(binPath, opts.port ?? 49_271, opts.configuration, {
        bind: opts.bind, publicOrigin: opts.publicOrigin,
      }))
        process.stdout.write(line + '\n');
      if (accessNotice) process.stdout.write(accessNotice + '\n');
      await manager.start();
      process.stdout.write('Fleet service started.\n');
    } catch (e) { die(e); }
  });

const webPort = (command: Command) => cOpt(command)
  .option('--port <port>', 'loopback service port (default: 49271)', value => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port');
    return port;
  });

const webServe = cOpt(webCommand.command('serve').description('run the Fleet HTTP service in the foreground'))
  .option('--port <port>', 'loopback port (default: 49271; 0 chooses a free port)', value => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('invalid port');
    return port;
  });

webServe
  .option('--no-open', 'accepted for existing service units; Fleet opens no browser')
  .option('--bind <address>', 'explicit listen address (default: 127.0.0.1)')
  .option('--public-origin <url>', 'browser origin served by an explicit reverse proxy')
  .option('--password-file <path>', 'configure password protection from an owner-readable file')
  .option('--no-password', 'intentionally configure an unprotected control panel')
  .option('--pairing', 'configure trusted-browser pairing mode')
  .action(async opts => {
    try {
      // A foreground service would inherit the agent's launch veto and reject Owner actions.
      if (inManagedEnvironment())
        throw new Error('Run web serve from an owner shell outside the managed agent session, or use the installed web service.');
      const accessNotice = configureWebAccess(opts);
      const consoleServer = await startWebConsole({
        configPath: opts.configuration, port: opts.port,
        binPath, bind: opts.bind, publicOrigin: opts.publicOrigin,
        log: line => process.stderr.write(line + '\n'),
      });
      if (accessNotice) process.stdout.write(accessNotice + '\n');
      process.stdout.write(`ours-fleet web listening on ${consoleServer.address}\n`);
      const shutdown = async () => { await consoleServer.close(); process.exit(0); };
      process.once('SIGINT', () => { void shutdown(); });
      process.once('SIGTERM', () => { void shutdown(); });
    } catch (e) { die(e); }
  });

webPort(webCommand.command('install').description('install or update the owner web service'))
  .option('--bind <address>', 'explicit listen address (default: 127.0.0.1)')
  .option('--public-origin <url>', 'browser origin served by an explicit reverse proxy')
  .option('--password-file <path>', 'configure password protection from an owner-readable file')
  .option('--no-password', 'intentionally configure an unprotected control panel')
  .option('--pairing', 'configure trusted-browser pairing mode')
  .action(async opts => {
    try {
      const accessNotice = configureWebAccess(opts);
      for (const line of await new WebServiceManager().install(
        binPath, opts.port ?? 49_271, opts.configuration,
        { bind: opts.bind, publicOrigin: opts.publicOrigin })) process.stdout.write(line + '\n');
      if (accessNotice) process.stdout.write(accessNotice + '\n');
    } catch (e) { die(e); }
  });

for (const [name, description] of [
  ['start', 'start the installed owner web service'],
  ['stop', 'stop the owner web service'],
  ['restart', 'restart the owner web service'],
] as const) webCommand.command(name).description(description).action(async () => {
  try {
    await new WebServiceManager()[name]();
    process.stdout.write(`Web service ${{ start: 'started', stop: 'stopped', restart: 'restarted' }[name]}.\n`);
  }
  catch (e) { die(e); }
});

webCommand.command('status').description('show native web service status')
  .action(async () => {
    try { process.stdout.write(await new WebServiceManager().status() + '\n'); }
    catch (e) { die(e); }
  });

webCommand.command('uninstall').description('stop and uninstall the owner web service')
  .action(async () => {
    try { process.stdout.write(await new WebServiceManager().uninstall() + '\n'); }
    catch (e) { die(e); }
  });

async function workspaceEnrollmentCommand(opts: { file?: string; configuration?: string; preserveProfile?: boolean; migrateAppOrigin?: boolean; check?: boolean; resume?: boolean; stdin?: boolean; replaceRegistration?: boolean }, setupTunnel = false, argument?: string): Promise<void> { try {
    if (setupTunnel && opts.check && opts.resume) throw Error('Use either --check or --resume');
    if (setupTunnel && (opts.check || opts.resume) && (argument !== undefined || opts.file || opts.stdin || opts.migrateAppOrigin || opts.replaceRegistration)) throw Error('--check and --resume take no payload or migration flag');
    if (setupTunnel && opts.check) { await setupTunnelPreflight(); await checkWorkspaceConfiguration(opts.configuration ?? defaultConfigPath()); process.stdout.write('Tunnel setup prerequisites are available.\n'); return; }
    let pending: PendingTunnelSetup;
    if (setupTunnel && opts.resume) {
      pending=readPendingTunnelSetup();
      if (opts.configuration && resolvePath(opts.configuration)!==pending.configuration) throw Error(`This setup started with configuration ${pending.configuration}; resume it without --configuration`);
      await setupTunnelPreflight();
    }
    else {
      if (argument === undefined && !opts.file && !opts.stdin) throw Error('setup-tunnel requires an App grant argument, --file <path>, or --stdin (or --resume to finish an interrupted setup)');
      if (Number(argument !== undefined) + Number(!!opts.file) + Number(!!opts.stdin) > 1) throw Error('Use one payload argument, --file, or --stdin');
      if (opts.stdin && process.stdin.isTTY) throw Error('--stdin requires a pipe; use an owned private --file instead');
      const input=setupTunnel ? (argument !== undefined ? readTunnelSetupArgument(argument) : opts.stdin ? await readTunnelSetupStdin() : readTunnelSetupFile(opts.file!)) : undefined;
      const previous=readWorkspaceBinding();
      // A host moves to another workspace only after that workspace was removed in the App and added
      // again (D-4); the account, not this host, retires the old registration.
      const target=setupTunnel && previous ? await inspectTunnelSetup(input!) : undefined;
      if(previous && target && !sameAccountRealm(target,previous) && !opts.migrateAppOrigin)
        throw Error('Account deployment change (origin or account path) requires explicit --migrate-app-origin; existing setup and grant preserved');
      if(previous && target && target.workspaceId!==previous.workspaceId && !opts.replaceRegistration)
        throw Error('This host is bound to another workspace. If that workspace was removed in the App, run setup again with --replace-registration; existing setup and grant preserved');
      if (setupTunnel) { await setupTunnelPreflight(); await checkWorkspaceConfiguration(opts.configuration ?? defaultConfigPath()); }
      const payload=setupTunnel ? await redeemTunnelSetup(input!) : readWorkspacePayload(opts.file!);
      verifyTunnelSetupTarget(target,payload);
      const replacingWorkspace=previous && opts.replaceRegistration && previous.workspaceId!==payload.challenge.workspaceId ? previous.workspaceId : undefined;
      checkWorkspaceConnector(payload);
      if (setupTunnel) await ensureMinimalSetup(opts.configuration ?? defaultConfigPath());
      const result=await enrollWorkspace(payload,opts.configuration,{migrateAppOrigin:opts.migrateAppOrigin,preserveProfile:setupTunnel || opts.preserveProfile,replacingWorkspace});
      pending={appOrigin:payload.appOrigin,...(payload.accountBasePath?{accountBasePath:payload.accountBasePath}:{}),origin:result.origin,hostWorkspaceId:result.hostWorkspaceId,challenge:payload.challenge,configuration:resolvePath(opts.configuration ?? defaultConfigPath())};
      if (setupTunnel) savePendingTunnelSetup(pending);
    }
    try {
      await finishWorkspaceService(pending,opts.resume ? pending.configuration : opts.configuration,setupTunnel);
    } catch (error) {
      if (!setupTunnel) throw error;
      throw Error(`${error instanceof Error ? error.message : String(error)}\nFix the problem above, then run ours-fleet setup-tunnel --resume while the setup challenge is valid.`);
    }
    if (setupTunnel) {
      await completeTunnelSetup({link:()=>requestWebControl('link-device'),qr:code=>QRCode.toString(code,{type:'terminal',small:true}),write:text=>new Promise<void>((resolve,reject)=>{
        const onError=(error:Error)=>reject(error);process.stdout.once('error',onError);
        process.stdout.write(text,error=>{if(error)reject(error);else{process.stdout.removeListener('error',onError);resolve();}});
      }),clear:clearPendingTunnelSetup});
    } else {
      const link=await requestWebControl('link-device');const code=Buffer.from(JSON.stringify(link)).toString('base64url');
      process.stdout.write('Workspace bound; account setup is ready only after tunnel health verification.\nPrivate single-use device code:\n');
      process.stdout.write(await QRCode.toString(code,{type:'terminal',small:true}));process.stdout.write('\n'+code+'\n');
      clearPendingTunnelSetup();
    }

  }catch(error){die(error);} }

/** Everything after enrollment: supervised web service, its bound port, and the tunnel target that binds the workspace. Safe to repeat. */
async function finishWorkspaceService(pending: PendingTunnelSetup, configuration: string | undefined, record: boolean): Promise<void> {
    if(!existsSync(new WebAccessStore().path))configureWebAccess({pairing:true});
    // Once the challenge has expired the account can no longer retarget the tunnel. Decide before touching a running service.
    const expired=pending.challenge.expiresAt<=Date.now();
    const requiredPort=expired ? requiredPortAfterExpiry(pending) : undefined;
    const manager=new WebServiceManager(),previous=manager.readMetadata();
    if(previous)await manager.stop();
    const selectedPort=await availableWebPort(requiredPort ?? previous?.port ?? 49271);
    mkdirSync(joinPath(stateRoot(),'web'),{recursive:true,mode:0o700});
    writeFileSync(joinPath(stateRoot(),'web','port-selection.json'),JSON.stringify({expiresAt:Date.now()+60000})+'\n',{mode:0o600});
    const notes=await manager.install(binPath,selectedPort,configuration,{bind:'127.0.0.1',publicOrigin:pending.origin});await manager.restart();
    // Without linger the user service, and with it the tunnel, stops at logout and does not start at boot.
    for(const note of notes)if(note.startsWith('warning:'))process.stderr.write(`${note}\nUntil then the tunnel stops when you log out of this host.\n`);
    const waitForControl=async()=>{
      const controlDeadline=Date.now()+20000;
      while(!existsSync(webControlPath())) {if(Date.now()>=controlDeadline)throw Error('Fleet backend did not become ready within 20 seconds. Run ours-fleet web status; on Linux inspect journalctl --user -u ours-fleet-web.service -n 25 --no-pager. Resolve the startup error before running ours-fleet link-device');await new Promise(resolve=>setTimeout(resolve,200));}
    };
    await waitForControl();
    const bound=JSON.parse(readFileSync(joinPath(stateRoot(),'web','workspace-port.json'),'utf8')) as {port:number};
    if(!Number.isInteger(bound.port) || bound.port<1 || bound.port>65535)throw Error('Invalid workspace listener port');
    if(bound.port!==selectedPort){
      await manager.retainBoundPort(binPath,bound.port,configuration,{bind:'127.0.0.1',publicOrigin:pending.origin});
      await waitForControl();
    }
    if(requiredPort===undefined && pending.confirmedPort!==bound.port){
      // Record the request first: if its answer is lost, a later resume must not assume the default target.
      if(record){pending={...pending,confirmedPort:undefined,requestedPorts:[...(pending.requestedPorts ?? []),bound.port]};savePendingTunnelSetup(pending);}
      // The single-use challenge binds the workspace here; it is consumed only once the target is configured.
      await configureWorkspacePort(pending,pending.hostWorkspaceId,bound.port);
      // The connector refuses to run while its tunnel still leads to this host's earlier address.
      await requestWebControl('reopen-tunnel');
      if(record) savePendingTunnelSetup({...pending,confirmedPort:bound.port});
    } else if(requiredPort!==undefined && bound.port!==requiredPort)throw Error(`The setup window has expired and the tunnel points at port ${requiredPort}, but this host could only bind port ${bound.port}. Free port ${requiredPort} on this host`);
    rmSync(joinPath(stateRoot(),'web','port-selection.json'),{force:true});
}

cOpt(program.command('workspace-enroll').description('enroll this host using a private account setup file'))
  .requiredOption('--file <path>', 'owned private payload file')
  .option('--preserve-profile', 'retain the existing human profile without creating or rewriting it')
  .option('--migrate-app-origin', 'explicitly migrate the same workspace to its new account deployment (origin or account path)')
  .action(async opts => workspaceEnrollmentCommand(opts));

cOpt(program.command('setup-tunnel').argument('[payload]', 'minimal one-use v2 App grant (appears in shell history and process listings)')
  .configureOutput({outputError: (_message, write) => write('Invalid setup-tunnel command; run ours-fleet setup-tunnel --help.\n')}).description('connect an installed host using scoped expiring App credentials; preserves identities and agent configuration'))
  .option('--file <path>', 'owned regular App grant or setup payload file')
  .option('--stdin', 'read the private App grant or legacy payload from a pipe')
  .option('--check', 'only verify host prerequisites; changes nothing and needs no payload')
  .option('--resume', 'finish an interrupted setup; needs no new payload')
  .option('--replace-registration', 'bind this host to a new workspace after its previous workspace was removed in the App')
  .option('--migrate-app-origin', 'explicitly migrate the same workspace to its new account deployment (origin or account path)')
  .action(async (payload, opts) => workspaceEnrollmentCommand(opts, true, payload));

program.command('link-device').description('create a single-use workspace device connection code (expires in five minutes)')
  .action(async () => {
    try {
      const link=await requestWebControl('link-device');
      process.stdout.write('Private connection code; share only with the intended device.\n');
      const code=Buffer.from(JSON.stringify(link)).toString('base64url');
      process.stdout.write(await QRCode.toString(code,{type:'terminal',small:true}));
      process.stdout.write('\n'+code+'\n');
    } catch(e) { die(e); }
  });

program.command('devices').description('list the devices linked to this workspace, or remove one')
  .option('--remove <id>', 'end this device\'s access now and close everything it has open')
  .option('--json', 'print the list as JSON')
  .action(async (opts: { remove?: string; json?: boolean }) => {
    try {
      if (opts.remove !== undefined) {
        const result = await requestWebControl({ command: 'remove-device', id: opts.remove });
        if (!result?.removed) throw new Error('No linked device has this ID. Run ours-fleet devices to see them.');
        process.stdout.write('Device removed. To use it again, link it with a new code.\n');
        return;
      }
      const devices = ((await requestWebControl('list-devices'))?.devices ?? []) as WorkspaceDevice[];
      const linked = devices.filter(device => device.revokedAt === null);
      if (opts.json) { process.stdout.write(JSON.stringify(linked) + '\n'); return; }
      if (!linked.length) { process.stdout.write('No linked devices. Run ours-fleet link-device to add one.\n'); return; }
      for (const device of linked) process.stdout.write(`${device.id}  ${device.label}  last used ${new Date(device.lastUsedAt).toISOString()}\n`);
    } catch (e) { die(e); }
  });

webCommand.command('revoke-all').description('revoke all trusted browsers and active web sessions')
  .action(async () => {
    try {
      await requestWebControl('revoke-all');
      process.stdout.write('Revoked all trusted browsers and active web sessions.\n');
    } catch (e) { die(e); }
  });

function configureWebAccess(opts: {
  passwordFile?: string; password?: boolean; pairing?: boolean; publicOrigin?: string;
}): string | undefined {
  if (opts.publicOrigin) validatePublicOrigin(opts.publicOrigin);
  const noPassword = opts.password === false;
  const choices = [Boolean(opts.passwordFile), noPassword, Boolean(opts.pairing)].filter(Boolean).length;
  if (choices > 1) throw new Error('choose only one of --password-file, --no-password, or --pairing');
  const store = new WebAccessStore();
  if (opts.passwordFile) {
    const password = readFileSync(realpathSync(opts.passwordFile), 'utf8').replace(/[\r\n]+$/, '');
    store.write(passwordAccess(password));
    return 'Access mode: password protected (only a salted scrypt verifier is stored).';
  }
  if (noPassword) {
    store.write({ version: 1, mode: 'none' });
    return 'WARNING: unprotected mode enabled; anyone who can reach the configured origin can control the fleet.';
  }
  if (opts.pairing) {
    store.write({ version: 1, mode: 'pairing' });
    return 'Access mode: trusted-browser pairing.';
  }
  if (!existsSync(store.path)) throw new Error(
    'first web setup requires an explicit access choice: use --password-file <path> '
    + 'or --pairing for protection, or --no-password only for intentional unprotected access',
  );
  return undefined;
}

// ── rooms & tasks ──────────────────────────────────────────────────────────
registerNativeParticipationCommands(program);
registerLayoutCommands(program, cOpt);
registerTemplateCommands(program, cOpt);
registerTaskCommands(program, cOpt);
registerSessionCommands(program, cOpt, configPath => {
  const native = new NativeConversations();
  return new FleetQueryService({ repository: new RoleRepository({ configPath }), supervisor: pickBackend(),
    nativeParticipants: async () => {
      if (!existsSync(nativeParticipationRoot())) return [];
      await native.initialize();
      return native.list();
    } }).list(true);
});
registerRoomCommands(program, cOpt);

program.command('_wait-daemon <name>', { hidden: true }).description('internal: service startup readiness')
  .option('-c, --configuration <file>')
  .action(async (name, opts) => {
    try { await waitForRoleDaemon(name, opts.configuration); } catch (e) { die(e); }
  });

program.command('_wait-temp-daemon <name>', { hidden: true })
  .action(async name => {
    try { await waitForRoleDaemon(name, undefined, {}, true); } catch (error) { die(error); }
  });

program.command('_run-fleet', { hidden: true }).action(async () => {
  try { const { runFleetManager } = await import('./supervisor/manager.js'); await runFleetManager(process.argv[1]); }
  catch (error) { die(error); }
});
program.command('_run-managed <key> <generation>', { hidden: true }).action(async (key, generation) => {
  try { const { runManagedMember } = await import('./supervisor/manager.js'); await runManagedMember(key, generation); }
  catch (error) { die(error); }
});

program.command('_run <name>', { hidden: true }).description('internal: supervisor entrypoint')
  .option('-c, --configuration <file>')
  .action(async (name, opts) => {
    // The supervised loop, not a single session: restart policy lives here now,
    // where it can count across attempts.
    try { await runSupervised(name, { configPath: opts.configuration }); } catch (e) { die(e); }
  });

program.command('_run-temp <name>', { hidden: true }).description('internal: temp-agent entrypoint')
  .action(async name => {
    try { await runTempSupervisor(name, process.argv[1]); } catch (e) { die(e); }
  });

program.command('_run-temp-worker <name>', { hidden: true })
  .option('--suspend-on-stop')
  .action(async (name, options) => {
    try {await runTemp(name, { suspendOnStop: options.suspendOnStop === true });}
    catch(error){if(error instanceof SupervisorRecycleRequiredError)process.exitCode=TEMP_RECYCLE_EXIT;else die(error);}
  });

program.command('_run-watchdog <name>', { hidden: true })
  .description('internal: one watchdog agent run (no cleanup — parent harvests)')
  .action(async name => {
    try { await runWatchdogAgent(name); } catch (e) { die(e); }
  });

cOpt(program.command('_run-watchdogs', { hidden: true }))
  .description('internal: the watchdog scheduler process')
  .action(async (opts: { configuration?: string }) => {
    try {
      let stop = false;
      process.on('SIGTERM', () => { stop = true; });
      await runScheduler(opts.configuration, {
        now: () => new Date(), sleep: ms => new Promise(r => setTimeout(r, ms)),
        log: l => console.log(l), binPath, shouldStop: () => stop,
      });
    } catch (e) { die(e); }
  });

async function parseFleetCli(): Promise<void> {
  const workerOperation = process.env[FLEET_EXTERNAL_WORKER_ENV];
  if (workerOperation) {
    // Only this process: a worker's own nested workers register themselves.
    delete process.env[FLEET_EXTERNAL_WORKER_ENV];
    try { enterExternalWorker(workerOperation); }
    catch (error) {
      if (!(error instanceof ExternalWorkerFencedError)) throw error;
      console.error(`error: ${error.message}`);
      throw new FleetCliExit(1, 'runtime', 'not_started');
    }
  }
  // Maintenance fence: while migrate-assistant holds it, or its journal records an
  // unfinished migration, this release admits only the migration itself and
  // commands that read nothing from Fleet state.
  const fenced = fleetAdmissionFence();
  if (fenced) {
    const args = process.argv.slice(2);
    const command = args.find(arg => !arg.startsWith('-'));
    const admitted = command === undefined || ['docs', 'man', 'help', 'version', 'migrate-assistant'].includes(command);
    if (!admitted) {
      console.error(`error: FLEET_MAINTENANCE_FENCED: ours-fleet ${command} did not start: Fleet is fenced for ${fenced}`);
      throw new FleetCliExit(1, 'runtime', 'not_started');
    }
  }
  const spawnIndex = process.argv.indexOf('spawn');
  if (spawnIndex >= 0 && process.argv.slice(spawnIndex + 1).some(arg =>
    arg === '--harness' || arg.startsWith('--harness=') || arg === '--model' || arg.startsWith('--model='))) {
    console.error('error: --harness and --model were removed; select a Brain with --brain');
    throw new FleetCliExit(1);
  }
  try { await program.parseAsync(process.argv); }
  catch (error) {
    if (error instanceof FleetCliExit) throw error;
    const commander = error as { code?: string; exitCode?: number };
    if (commander.exitCode === 0) return;
    if (typeof commander.exitCode === 'number') throw new FleetCliExit(
      commander.exitCode, 'validation', 'not_started');
    throw error;
  }
}

async function runFleetCli(): Promise<void> {
  const stateDir = process.env[FLEET_PROXY_STATE_DIR_ENV];
  const caller = process.env[FLEET_PROXY_CALLER_ENV];
  const entry = parseManagedEntry(process.argv.slice(2));
  if (!stateDir || !caller) {
    // The pinned form exists for managed sessions; outside one there is no
    // supervisor to audit the call, so it is refused rather than run unaudited.
    if (entry.kind !== 'none') {
      console.error(`error: ${entry.kind === 'error' ? entry.message
        : `${MANAGED_CONFIGURATION_FLAG} is only valid inside a Fleet-managed agent session, where the supervisor audits the call`}`);
      throw new FleetCliExit(1, 'validation', 'not_started');
    }
    await parseFleetCli(); return;
  }
  // A managed harness may start its stdio MCP before the runner binds
  // control. Wait only for a missing socket, never retry an audit request.
  if (process.argv.length === 4 && process.argv[2] === 'participation' && process.argv[3] === 'mcp') {
    const path = controlSocketPath(stateDir);
    const deadline = performance.now() + 6_000;
    while (performance.now() < deadline) {
      try {
        if (lstatSync(path, { throwIfNoEntry: false })) break;
      } catch {
        break; // Let controlRequest report the original access or path error.
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const requestId = randomUUID();
  let attempt: FleetAuditAttempt;
  const begun = await controlRequest(stateDir, {
    command: 'fleet_audit_begin', audit: { requestId, argv: process.argv.slice(2) },
  });
  if (!begun.ok) throw new SessionControlError(begun.kind ?? 'rejected', begun.error ?? 'fleet command audit refused');
  attempt = begun.result as FleetAuditAttempt;
  if (attempt.caller !== caller)
    throw new SessionControlError('rejected', `fleet audit caller mismatch: expected '${caller}', got '${attempt.caller}'`);
  setVerifiedFleetCaller(attempt.caller, stateDir);
  let exitCode = 0;
  let outcomeClass: FleetCommandOutcomeClass = 'success';
  let effect: 'not_started' | 'completed' | 'unknown' = 'completed';
  beginFleetAuditCollection();
  setFleetAuditLifecycleCheckpoint(async presentations => {
    const response = await controlRequest(stateDir, {
      command: 'fleet_audit_present', audit: { presentations },
    });
    if (!response.ok) throw new SessionControlError(
      response.kind ?? 'backend', response.error ?? 'Fleet lifecycle checkpoint delivery failed');
  });
  if (attempt.classification.decision !== 'allow') {
    exitCode = 1; outcomeClass = 'denied'; effect = 'not_started';
    console.error(`fleet supervisor proxy ${attempt.classification.decision}: ${attempt.classification.command}`);
  } else {
    const originalExit = process.exit;
    process.exit = ((code?: number) => { throw new FleetCliExit(code ?? 0); }) as never;
    try {
      if (entry.kind === 'error') {
        console.error(`error: ${entry.message}`);
        throw new FleetCliExit(1, 'validation', 'not_started');
      }
      if (entry.kind === 'pinned') {
        // The supervisor audited the argv as typed; Commander parses the ordinary form.
        pinnedConfiguration = entry.configuration;
        process.argv = [process.argv[0]!, process.argv[1]!, ...entry.argv];
      }
      await parseFleetCli();
    }
    catch (error) {
      exitCode = error instanceof FleetCliExit ? error.exitCode : 1;
      outcomeClass = error instanceof FleetCliExit ? error.outcomeClass : 'runtime';
      effect = error instanceof FleetCliExit ? error.effect : 'unknown';
      if (!(error instanceof FleetCliExit)) console.error(error instanceof Error ? error.message : String(error));
    } finally { process.exit = originalExit; }
  }
  setFleetAuditLifecycleCheckpoint(undefined);
  const metadata = consumeFleetAuditCollection();
  if (metadata.failure) {
    outcomeClass = metadata.failure.class; effect = metadata.failure.effect;
  }
  const finished = await controlRequest(stateDir, { command: 'fleet_audit_finish', audit: {
    correlationId: attempt.correlationId, class: outcomeClass, exitCode, effect,
    ...(metadata.resourceIds ? { resourceIds: metadata.resourceIds } : {}),
    ...(metadata.presentations ? { presentations: metadata.presentations } : {}),
  } });
  if (!finished.ok)
    throw new SessionControlError(finished.kind ?? 'backend', finished.error ?? `audit delivery failed after execution; effect status=${effect}`);
  process.exitCode = exitCode;
}

void runFleetCli().catch(error => {
  if (!(error instanceof FleetCliExit))
    console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof FleetCliExit ? error.exitCode : 1;
});
