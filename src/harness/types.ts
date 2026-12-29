import type { McpServer } from '@agentclientprotocol/sdk';

import type { CommonPermissions, FleetPermissionMode, ResolvedRole } from '../config.js';
import type { AgentSessionAdapter } from './agent-session.js';

export interface PrereqCheck {
  name: string; ok: boolean; detail: string;
  reason?: 'plugin_check_unknown' | 'plugin_unavailable';
}
export interface PrereqReport {
  /** Whether the harness executable itself was found; defaults to `ok`. A missing add-on is not a missing harness. */
  installed?: boolean; ok: boolean; checks: PrereqCheck[];
  /** A diagnostic deadline can be inconclusive for an already provisioned profile. */
  allowExistingLaunch?:boolean;
}

export interface RoleDirs { stateDir: string; runCwd: string }
/** Extra command/argv/env contributed by prepareSession (overlays, trust, limits). */
export interface SessionPrep {
  env: Record<string, string>;
  /**
   * The settings overlay prepareSession wrote, if it wrote one.
   *
   * Claude's ACP agent takes no settings flag, so it needs the path in session
   * metadata. Record it here rather than re-deriving the filename.
   */
  settingsOverlay?: string;
  /**
   * The MCP config file prepareSession wrote for `harness_options.mcp_servers`,
   * if the role declared any. The ACP launch sends the parsed servers themselves.
   */
  mcpConfigFile?: string;
}

/**
 * One MCP server as ACP's `session/new` declares it.
 *
 * ⚠ THE PROTOCOL'S OWN TYPE, DELIBERATELY NOT A LOCAL RESTATEMENT. `mcpServers`
 * goes onto the wire unchanged, so a hand-written near-copy would compile while
 * being subtly wrong — `env` and `headers` are REQUIRED arrays, and the stdio
 * variant is the one with no `type` field at all. Aliasing it also keeps
 * `session/new`'s response type inferable, which a structural stand-in silently
 * broke (every field of the result degraded to `unknown`).
 */
export type AcpMcpServer = McpServer;
export interface Launch {
  argv: string[];
  env: Record<string, string>;
  /** Only builtins guaranteed by the exact process selected for launch. */
  localCommands?: readonly ('clear' | 'compact')[];
}
export interface AcpLaunch extends Launch {
  /** Metadata vocabulary authenticated by the exact ACP artifact in argv. */
  permissionMetadataSource?: 'codex-acp';
}
/**
 * The result of expressing neutral `permissions:` in a harness's own terms.
 *
 * `supported: false` is a first-class answer, not an absence. The previous
 * shape made `translatePermissions` optional, so an adapter that simply never
 * implemented it was indistinguishable from one that had nothing to say — and
 * the warnings the implementations DID produce had no caller at all.
 */
/**
 * What an unattended agent must actually be able to DO to run its own briefing.
 * A role that cannot meet this floor does not fail loudly — it silently does
 * less than it was asked to, because the denial happens inside the harness with
 * nobody to see it.
 */
export type UnattendedCapability =
  | 'read-state'        // read its briefing, ROUTINES.md and WORKLOG.md
  | 'write-state'       // append its WORKLOG and its own state files
  | 'messaging'         // bind an identity, send and receive ours mail
  | 'monitor'           // arm and observe its mail monitor
  | 'workspace-edit'    // edit and test files in its working directory
  | 'status-commands';  // run the inspection commands its briefing prescribes

export type PermissionTranslation =
  | {
      supported: true;
      native: Record<string, unknown>;
      exact: boolean;
      warnings: string[];
      /** What the native settings above actually permit, unattended. */
      capabilities: UnattendedCapability[];
    }
  | { supported: false; reason: string };

/** Harness-correct wording/tool names used to generate briefing.md. */
export interface BriefingVocab {
  bindTool: string;
  createTool: string;
  /** Session-scoped identity creation, capability-detected by temporary roles. */
  temporaryCreateTool: string;
  setBioTool: string;
  setPersonaTool: string;
  currentIdentityTool: string;
  sendTool: string;
  getMessagesTool: string;
  listHistoryTool: string;
  getHistoryItemTool: string;
  monitorInstruction(identity: string, role?: ResolvedRole): string;
  /** Wake-source wording for a role whose monitor is supervisor-owned (monitor.mode=fleet). */
  supervisedWakeNote(identity: string, role?: ResolvedRole): string;
  launchNote(name: string): string;
  restartPrompt(identity: string, worklogPath: string, role?: ResolvedRole): string;
}

/**
 * How a harness's host state splits for sandboxing. `home` is the
 * directory the CLI treats as its own and whose RUNTIME state must be per-role;
 * `shared` are the credential, instruction and configuration paths that stay
 * shared and become read-only inside the sandbox.
 */
export interface HarnessIsolationPaths {
  home?: string;
  shared: string[];
}

export interface ExitPolicy { cleanExitIsFresh: boolean; fastFailSecs: number }
export interface ValidationError { path: string; message: string }

/** A model the adapter knows, with the exact efforts it supports; [] means the model has no effort setting. */
export interface HarnessKnownModel { id: string; label: string; efforts: string[] }

/**
 * Models and efforts a harness adapter maintains. Brain choices made in onboarding,
 * Settings and launch flows are validated against this; existing Brains are not.
 */
export interface HarnessModelCapabilities {
  sessions: string[];
  models: HarnessKnownModel[];
  /** A Brain must name a model; otherwise `model: null` selects the harness default. */
  modelRequired: boolean;
  /** Neutral effort values supported when the adapter selects its own default. */
  defaultEfforts?: readonly string[];
  /** Models outside `models` may be named; their efforts are unknown. */
  customModels: boolean;
}

export interface HarnessModelPolicy {
  /** After validating the effort syntax, forward it unchanged even for an unlisted model. */
  forwardsExplicitEffort?: true;
  /** Packaged ACP presets supported by the first-time setup wizard. */
  onboarding?: { order: number; discoveryField?: string };
  /** A profile edit configures the next ACP launch. It never writes to the active turn. */
  profile: {
    provider: import('../subscriptions/store.js').SubscriptionProvider;
    effect: 'restart';
    /** Some live transports expose family aliases. Only the account catalogue resolves exact launch IDs. */
    choices?(live: import('../session/model-settings.js').Choice[],
      available: import('../application/harness-capabilities.js').CapabilityModel[]): import('../session/model-settings.js').Choice[];
  };
  discover(deps: import('../application/harness-capabilities.js').HarnessCapabilityDeps,
    models: import('../application/harness-capabilities.js').CapabilityModel[],
    probe: <T>(read: () => Promise<T>, ms: number, label: string) => Promise<T | string>
  ): Promise<Pick<import('../application/harness-capabilities.js').HarnessCapability, 'models' | 'discovery' | 'discoveryHint'>>;
}

export interface HarnessAdapter {
  id: string;
  /** Harness-specific construction behind Fleet's shared live-session contract. */
  agentSession: AgentSessionAdapter;
  /** Transports that implement file delivery to the active chat. Absent means
   * disabled, independently of profile support and sending to named contacts. */
  currentChatFiles?: readonly ResolvedRole['session'][];
  supportsResume: boolean;
  creationWarnings?(role:ResolvedRole): {elevated?:string;readOnly?:string};
  /** A persistent role retains its workspace, but each launch creates a distinct conversation. */
  conversationStart?: 'always-new';
  checkPrereqs(): Promise<PrereqReport>;
  /** Ask the runtime that sessions use which models the active account has. For an explicit doctor check. */
  checkModels?(): Promise<PrereqCheck>;
  /** Models and efforts this adapter supports. Optional for test adapters. */
  modelCapabilities?(): HarnessModelCapabilities;
  modelSettings?: HarnessModelPolicy;
  /**
   * `role` is the SESSION-AWARE half: some harness options can only be honoured
   * on some session types, and an option that is silently dropped is worse than
   * one that is refused. Optional so an adapter that has nothing session-specific
   * to say keeps its one-argument implementation.
   */
  validateOptions(opts: unknown, role?: ResolvedRole): ValidationError[];
  prepareSession(role: ResolvedRole, dirs: RoleDirs): Promise<SessionPrep>;
  /** Effective portable policy and harness-native approval mode after native overrides win. */
  effectivePermissionMode?(role: ResolvedRole): {
    fleetMode: FleetPermissionMode;
    nativeMode: string;
  };
  /** Configured portable intent to inherit when a live runtime preset is narrower. */
  inheritedPermissionMode?(role: ResolvedRole): import('../config.js').ApprovalMode;
  /** Exact mode wording when the portable approximation would be misleading. */
  describePermissionMode?(nativeMode:string):string|undefined;
  /**
   * REQUIRED. Every adapter must either translate neutral permissions or
   * explicitly declare that it cannot. Enforced at registration.
   */
  translatePermissions(permissions: CommonPermissions): PermissionTranslation;
  /** Opt in only when the child preserves the legacy planning restriction. */
  supportsInheritedDeny?: boolean;
  /** Configuration-only compatibility advice. No account or native process probes. */
  permissionConflict?(role: ResolvedRole): string | undefined;
  permissionCompatibility?(role: ResolvedRole): string | undefined;
  /** Permission result after native harness_options precedence is applied. */
  effectivePermissions?(role: ResolvedRole): PermissionTranslation;
  /**
   * The permission settings this role states NATIVELY in `harness_options`,
   * keyed the same way `translatePermissions().native` is, so the two can be
   * compared directly. Only keys the operator actually wrote appear.
   */
  nativePermissionOverrides(options: unknown, role?: ResolvedRole): Record<string, unknown>;
  /**
   * Host paths this harness needs inside a sandbox, split into a per-role
   * writable home and shared read-only credentials/config. Omit for a
   * harness with no host state of its own.
   */
  isolationPaths?(role: ResolvedRole, dirs: RoleDirs): HarnessIsolationPaths;
  vocabulary: BriefingVocab;
  exitPolicy: ExitPolicy;
}
