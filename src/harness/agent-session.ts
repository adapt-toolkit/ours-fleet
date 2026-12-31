import type { ManagedHarnessOurs } from '../agent-ours/harness.js';
import type {
  CommonPermissions, FleetPermissionMode, ResolvedRole,
} from '../config.js';
import type { AgentSession } from '../session/types.js';
import type { Launch, SessionPrep } from './types.js';

/**
 * Command selected by a harness adapter. The runner may wrap argv for its
 * isolation/resource boundary, but never interprets adapter-specific fields.
 */
export interface PreparedAgentSessionLaunch extends Launch {
  readonly adapterState?: unknown;
}

export interface BrainSelection {
  model?: string | null;
  effort?: string;
  harnessOptions?: Record<string, unknown>;
}
export interface ResolvedBrainSelection {
  model?: string | null;
  harnessOptions?: Record<string, unknown>;
}
export interface AgentSessionConfigSelection { configId: string; value: string }

export interface AgentSessionStartOptions {
  managedOurs?: ManagedHarnessOurs;
  role: ResolvedRole;
  prep: SessionPrep;
  launch: PreparedAgentSessionLaunch;
  cwd: string;
  stateDir: string;
  mode: 'fresh' | 'resume';
  /** Durable task context must never silently fall back to a fresh session. */
  requireResume?: boolean;
  evidence?: import('../session/types.js').LaunchEvidence;
  /** Hold recovered never-started prompts until AgentSession.activateRecoveredPrompts(). */
  deferRecoveredPrompts?: boolean;
  /** Not a temporary mission agent: people's messages join its running turn after the current tool call. */
  persistent?: boolean;
  permissions: CommonPermissions;
  permissionMode: { fleetMode: FleetPermissionMode; nativeMode: string };
  log(line: string): void;
}

/**
 * The sole harness-specific boundary for creating a live agent session.
 * Lifecycle orchestration remains in the runner; ACP normalization remains in
 * the shared transport implementation.
 */
export interface AgentSessionAdapter {
  /** Harness-owned translation of neutral Brain selection into launch state. */
  resolveBrain(brain: BrainSelection): ResolvedBrainSelection;
  /** Harness-owned environment channel used to pin/recover a model, if any. */
  modelEnvironmentVariable(): string | undefined;
  prepareLaunch(role: ResolvedRole, prep: SessionPrep): PreparedAgentSessionLaunch;
  /** Runtime-specific keys that must survive role.env overrides. Fleet still
   * owns managed routing and verifies the model after composing these keys. */
  protectedLaunchEnvironment?(role: ResolvedRole, prepared: Readonly<Record<string, string>>): Record<string, string>;
  sessionConfigSelections(role: ResolvedRole): AgentSessionConfigSelection[];
  start(options: AgentSessionStartOptions): Promise<AgentSession>;
}
