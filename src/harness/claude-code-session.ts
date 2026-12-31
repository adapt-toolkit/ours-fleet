import { managedClaudeMeta } from '../agent-ours/harness.js';
import type { ResolvedRole } from '../config.js';
import { AcpSession } from '../session/acp.js';
import type { AcpMcpServer, SessionPrep } from './types.js';
import type {
  AgentSessionAdapter, AgentSessionStartOptions,
  PreparedAgentSessionLaunch,
} from './agent-session.js';
import {
  acpAdapterState, type AcpSessionTransport,
} from './acp-session-transport.js';

export interface ClaudeCodeSessionStrategy {
  resolveBrain: AgentSessionAdapter['resolveBrain'];
  modelEnvironmentVariable: AgentSessionAdapter['modelEnvironmentVariable'];
  prepareLaunch(role: ResolvedRole, prep: SessionPrep): PreparedAgentSessionLaunch;
  sessionConfigSelections(role: ResolvedRole): ReturnType<AgentSessionAdapter['sessionConfigSelections']>;
  permissionModeId(role: ResolvedRole): string | undefined;
  permissionHint(role: ResolvedRole): string;
  observedMode(role: ResolvedRole, mode: string): AgentSessionStartOptions['permissionMode'];
  mcpServers(role: ResolvedRole): AcpMcpServer[] | undefined;
  resumeMeta?(role: ResolvedRole): Record<string,unknown>|undefined;
  sessionMeta(role: ResolvedRole, prep: SessionPrep): Record<string, unknown> | undefined;
}

/** Explicit Claude Code implementation of Fleet's shared agent-session factory. */
export class ClaudeCodeAgentSessionAdapter implements AgentSessionAdapter {
  constructor(
    private readonly strategy: ClaudeCodeSessionStrategy,
    private readonly transport: AcpSessionTransport = AcpSession.start,
  ) {}

  resolveBrain(brain: Parameters<AgentSessionAdapter['resolveBrain']>[0]) {
    return this.strategy.resolveBrain(brain);
  }

  modelEnvironmentVariable() { return this.strategy.modelEnvironmentVariable(); }

  prepareLaunch(role: ResolvedRole, prep: SessionPrep): PreparedAgentSessionLaunch {
    return this.strategy.prepareLaunch(role, prep);
  }
  sessionConfigSelections(role: ResolvedRole) {
    return this.strategy.sessionConfigSelections(role);
  }

  start(options: AgentSessionStartOptions) {
    const { role, prep, launch } = options;
    return this.transport({
      name: role.name, harness: role.harness, localCommands: launch.localCommands,
      argv: launch.argv, cwd: options.cwd, env: launch.env,
      stateDir: options.stateDir, mode: options.mode, requireResume: options.requireResume, evidence: options.evidence, deferRecoveredPrompts: options.deferRecoveredPrompts, persistent: options.persistent, permissions: options.permissions,
      modeId: this.strategy.permissionModeId(role),
      permissionHint: this.strategy.permissionHint(role),
      activePermissionEffect: acpAdapterState(launch.adapterState).activePermissionEffect,
      confirmPermissionMode: mode => this.strategy.observedMode(role, mode),
      accessModes: {ask:['default'], auto:['auto','acceptEdits'], allow:['bypassPermissions']},
      mcpServers: options.managedOurs ? [...(this.strategy.mcpServers(role) ?? []).filter(s => s.name !== 'ours'), options.managedOurs.server] : this.strategy.mcpServers(role),
      inheritEnvironment: options.managedOurs ? false : undefined,
      resumeMeta:this.strategy.resumeMeta?.(role),
      sessionMeta: options.managedOurs ? managedClaudeMeta(this.strategy.sessionMeta(role, prep), options.managedOurs.personalText) : this.strategy.sessionMeta(role, prep),
      roleModel:role.model??undefined,
      configSelections: this.strategy.sessionConfigSelections(role),
      permissionMode: options.permissionMode,
      permissionMetadataSource: acpAdapterState(launch.adapterState).permissionMetadataSource,
      scrubObsoleteOursAutostart: true,
      ...(role.monitor?.mode === 'fleet' && role.monitor.stall_recovery ? {
        stallRecovery: { timeoutMs: role.monitor.stall_timeout_ms },
      } : {}),
      log: options.log,
    });
  }
}
