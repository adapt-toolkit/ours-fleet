import type { ResolvedRole } from '../config.js';
import { AcpSession } from '../session/acp.js';
import { CodexAppServerSession } from '../session/codex-app-server.js';
import type { AcpMcpServer, SessionPrep } from './types.js';
import type {
  AgentSessionAdapter, AgentSessionStartOptions,
  PreparedAgentSessionLaunch,
} from './agent-session.js';
import {
  acpAdapterState, type AcpSessionTransport,
} from './acp-session-transport.js';

export const CODEX_PROXY_REAL_PATH_ENV = 'OURS_FLEET_REAL_CODEX_PATH';
export const CODEX_PROXY_MANIFEST_ENV = 'OURS_FLEET_CODEX_ACP_MANIFEST';

export interface CodexSessionStrategy {
  resolveBrain: AgentSessionAdapter['resolveBrain'];
  modelEnvironmentVariable: AgentSessionAdapter['modelEnvironmentVariable'];
  prepareLaunch(role: ResolvedRole, prep: SessionPrep): PreparedAgentSessionLaunch;
  sessionConfigSelections(role: ResolvedRole): ReturnType<AgentSessionAdapter['sessionConfigSelections']>;
  permissionModeId(role: ResolvedRole): string | undefined;
  observedMode(role: ResolvedRole, mode: string): AgentSessionStartOptions['permissionMode'];
  mcpServers(role: ResolvedRole): AcpMcpServer[] | undefined;
  sessionMeta(role: ResolvedRole, prep: SessionPrep): Record<string, unknown> | undefined;
  approvalPolicy(role: ResolvedRole): string;
  sandbox(role: ResolvedRole): string;
  nativeConfig(role: ResolvedRole): Record<string, unknown> | undefined;
  addDirs(role: ResolvedRole): string[] | undefined;
}

export type CodexAppServerSessionTransport = typeof CodexAppServerSession.start;

/** Explicit Codex implementation of Fleet's shared agent-session factory. */
export class CodexAgentSessionAdapter implements AgentSessionAdapter {
  constructor(
    private readonly strategy: CodexSessionStrategy,
    private readonly transport: AcpSessionTransport = AcpSession.start,
    private readonly nativeTransport: CodexAppServerSessionTransport = CodexAppServerSession.start,
  ) {}

  resolveBrain(brain: Parameters<AgentSessionAdapter['resolveBrain']>[0]) {
    return this.strategy.resolveBrain(brain);
  }

  modelEnvironmentVariable() { return this.strategy.modelEnvironmentVariable(); }

  protectedLaunchEnvironment(role: ResolvedRole, prepared: Readonly<Record<string, string>>): Record<string, string> {
    // CODEX_PATH selects the runtime behind the managed proxy, including an explicit empty override.
    if (role.session !== 'acp' || !prepared[CODEX_PROXY_MANIFEST_ENV] || !prepared.CODEX_PATH) return {};
    return {
      CODEX_PATH: prepared.CODEX_PATH,
      [CODEX_PROXY_REAL_PATH_ENV]: role.env?.CODEX_PATH ?? prepared[CODEX_PROXY_REAL_PATH_ENV] ?? '',
    };
  }

  prepareLaunch(role: ResolvedRole, prep: SessionPrep): PreparedAgentSessionLaunch {
    return this.strategy.prepareLaunch(role, prep);
  }
  sessionConfigSelections(role: ResolvedRole) {
    return this.strategy.sessionConfigSelections(role);
  }

  start(options: AgentSessionStartOptions) {
    const { role, prep, launch } = options;
    const original=this.strategy.nativeConfig(role) ?? {};
    const managed=options.managedOurs?.native;
    const config=managed ? {...original,...managed,
      mcp_servers:{...(original.mcp_servers as object ?? {}),...(managed.mcp_servers as object ?? {})},
      plugins:{...(original.plugins as object ?? {}),...(managed.plugins as object ?? {})},
    } : original;
    if (role.session === 'codex-app-server') return this.nativeTransport({
      name: role.name, argv: launch.argv, cwd: options.cwd, env: launch.env,
      stateDir: options.stateDir, mode: options.mode, requireResume: options.requireResume, evidence: options.evidence, deferRecoveredPrompts: options.deferRecoveredPrompts, persistent: options.persistent, permissions: options.permissions,
      permissionMode: options.permissionMode,
      model: role.model, effort: role.effort ?? (typeof original.model_reasoning_effort === 'string'
        ? original.model_reasoning_effort : undefined),
      approvalPolicy: this.strategy.approvalPolicy(role),
      sandbox: this.strategy.sandbox(role),
      config,
      addDirs: this.strategy.addDirs(role),
      log: options.log,
    });
    return this.transport({
      name: role.name, harness: role.harness, localCommands: launch.localCommands,
      argv: launch.argv, cwd: options.cwd, env: launch.env,
      stateDir: options.stateDir, mode: options.mode, requireResume: options.requireResume, evidence: options.evidence, deferRecoveredPrompts: options.deferRecoveredPrompts, persistent: options.persistent, permissions: options.permissions,
      modeId: this.strategy.permissionModeId(role),
      activePermissionEffect: acpAdapterState(launch.adapterState).activePermissionEffect,
      confirmPermissionMode: mode => this.strategy.observedMode(role, mode),
      accessModes: {ask:['workspace-write'], auto:['agent'], allow:['agent-full-access']},
      mcpServers: options.managedOurs ? [...(this.strategy.mcpServers(role) ?? []).filter(s => s.name !== 'ours'), options.managedOurs.server] : this.strategy.mcpServers(role),
      inheritEnvironment: options.managedOurs ? false : undefined,
      sessionMeta: this.strategy.sessionMeta(role, prep),
      roleModel:role.model??undefined,
      configSelections: this.strategy.sessionConfigSelections(role),
      permissionMode: options.permissionMode,
      permissionMetadataSource: acpAdapterState(launch.adapterState).permissionMetadataSource,
      scrubObsoleteOursAutostart: true,
      steeringKeepsTool: true,
      ...(role.monitor?.mode === 'fleet' && role.monitor.stall_recovery ? {
        stallRecovery: { timeoutMs: role.monitor.stall_timeout_ms },
      } : {}),
      log: options.log,
    });
  }
}
