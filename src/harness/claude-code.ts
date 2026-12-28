import { profiles } from './subscription-profiles.js';
import { acpMcpServersFor, validateMcpServers, type McpServerSpec } from './acp-mcp.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { home } from '../paths.js';
import { realExec, type Exec } from '../exec.js';
import type { ResolvedRole } from '../config.js';
import type {
  HarnessAdapter, RoleDirs, SessionPrep, UnattendedCapability,
  ValidationError,
} from './types.js';
import { registerAdapter } from './registry.js';
import { replaceFileAtomically, withFileLock, type LockDeps } from '../atomic-file.js';
import { harnessRuntimeDir } from '../isolation/policy.js';
import { resolveBundledAcpAgent } from './acp-agent.js';
import { hostClaude } from './claude-runtime.js';
import { ClaudeCodeAgentSessionAdapter } from './claude-code-session.js';
import type { AcpSessionTransport } from './acp-session-transport.js';
import { packagedModelCatalog } from '../application/model-catalog.js';

interface ClaudeOptions {
  plugins?: Record<string, boolean>;
  mem_palace?: boolean;
  mem_palace_midsession_autosave?: boolean;
  permission_mode?: string;
  effort?: string;
  mcp_servers?: Record<string, McpServerSpec>;
  mcp_servers_only?: boolean;
}
const OPTION_KEYS = [
  'plugins', 'mem_palace', 'mem_palace_midsession_autosave', 'permission_mode', 'effort',
  'mcp_servers', 'mcp_servers_only',
];
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** A role that names its own ACP command runs a process fleet did not choose. */
const customAcpCommand = (role: ResolvedRole): boolean =>
  role.session === 'acp' && role.session_options?.acp?.command != null;

/**
 * Does this server set include the ours connector?
 *
 * Load-bearing, and the reason it is a check rather than a doc line:
 * `mcp_servers_only` maps to `--strict-mcp-config`, which ignores EVERY other MCP
 * configuration — project `.mcp.json`, user settings, and **plugins**. On a
 * normal install the ours connector arrives as a plugin
 * (`~/.claude/plugins/.../plugin.json` declares `ours`), so a role that turns
 * strict mode on without re-declaring it loses `send_message` and `get_messages`
 * and cannot report that it has: a mute agent looks exactly like a quiet one.
 *
 * Matched on the command line rather than the server's NAME, because the name is
 * the operator's to choose and would make this trivially satisfiable by writing
 * `ours:` above the wrong command.
 */
const declaresOursConnector = (servers: Record<string, McpServerSpec>): boolean =>
  Object.values(servers).some(s =>
    [s.command ?? '', ...(s.args ?? [])].some(part =>
      /(^|[/\\])ours-mcp($|\s)|@ours\.network[/\\]mcp/.test(part)));

/** Claude Code's accepted --permission-mode values. */
const PERMISSION_MODES = ['default', 'acceptEdits', 'auto', 'plan', 'dontAsk', 'bypassPermissions'];

/**
 * Neutral approval → native Claude mode. The ONE definition, shared by launch
 * and by translation so the two can never disagree about what a role will run
 * with.
 *
 * `allow` maps to `bypassPermissions`, not `dontAsk`. `dontAsk` suppresses the
 * PROMPT, not the denial: an unattended role configured with the operator's
 * explicit `approval: allow` was silently refused the actions it was told to
 * take, with no prompt and no error to show for it. Only an explicit `allow`
 * gets this; `ask` and `deny` are never elevated.
 */
export function nativePermissionMode(
  approval: ResolvedRole['permissions']['approval'],
): string | undefined {
  switch (approval) {
    case 'allow': return 'bypassPermissions';
    case 'auto': return 'auto';
    case 'deny': return 'plan';
    default: return 'default';               // omission lets ACP inherit a previous session or user default
  }
}

/**
 * What an unattended role can actually do under a native mode. Derived from the
 * NATIVE mode, so an operator's explicit `harness_options.permission_mode`
 * override is judged on what it really grants.
 */
export function claudeCapabilities(
  mode: string | undefined, filesystem: ResolvedRole['permissions']['filesystem'],
): UnattendedCapability[] {
  // `plan` may not act at all; `default` and `acceptEdits` still stop to ask, `auto` leaves it to Claude's classifier,
  // and with no console attached that request is refused rather than answered.
  if (mode !== 'bypassPermissions' && mode !== 'dontAsk') return ['read-state'];
  // `dontAsk` reaches the tools but is refused the actions behind them.
  if (mode === 'dontAsk') return ['read-state', 'status-commands'];
  const caps: UnattendedCapability[] = ['read-state', 'messaging', 'monitor', 'status-commands'];
  if (filesystem !== 'read-only') caps.push('write-state', 'workspace-edit');
  return caps;
}

function claudeModeDescription(nativeMode:string) {
  switch(nativeMode) {
    case 'dontAsk': return 'dontAsk never prompts and rejects actions that lack prior permission.';
    case 'acceptEdits': return 'acceptEdits permits file edits without model review or an Owner prompt.';
    case 'plan': return 'plan allows planning and reading.';
  }
}
function claudeMode(nativeMode: string) {
  const fleetMode: 'ask' | 'allow' | 'auto' | undefined = nativeMode === 'bypassPermissions' ? 'allow'
    : nativeMode === 'acceptEdits' || nativeMode === 'auto' || nativeMode === 'dontAsk' ? 'auto'
      : nativeMode === 'default' || nativeMode === 'plan' ? 'ask' : undefined;
  if (!fleetMode) throw new Error(`unsupported Claude permission mode '${nativeMode}'`);
  return { fleetMode, nativeMode };
}

// Compatibility of declared intent and an explicit native selection. The
// native modes do not form a total ordering (e.g. acceptEdits vs auto).
const compatibleModes: Record<ResolvedRole['permissions']['approval'],readonly string[]> = {
  deny:['plan'],
  ask:['default','plan'],
  auto:['default','plan','auto','acceptEdits','dontAsk'],
  allow:PERMISSION_MODES,
};
function permissionConflict(role: ResolvedRole): string | undefined {
  if (role.approvalSource!=='explicit' && role.approvalSource!=='inherited') return;
  const mode = (role.harness_options as ClaudeOptions | undefined)?.permission_mode;
  const approval=role.permissions.approval;
  if(customAcpCommand(role) && requiresPlanRestrictions(role,mode ?? nativePermissionMode(approval)))
    return `${role.name}: custom ACP cannot guarantee plan restrictions for permissions.approval=${approval}. Use the bundled adapter.`;
  if(mode==null || !PERMISSION_MODES.includes(mode))return;
  const allowed=compatibleModes[approval];
  if(allowed?.includes(mode))return;
  return `${role.name}: ${role.approvalSource} permissions.approval=${approval} conflicts with harness_options.permission_mode=${mode}. Remove the override or choose ${allowed?.join(' or ') ?? 'a supported mode'}.`;
}

const planRestrictions = {useAutoModeDuringPlan:false,disableAutoMode:'disable'} as const;

function requiresPlanRestrictions(role:ResolvedRole, mode:string|undefined) {
  return (role.approvalSource==='explicit'||role.approvalSource==='inherited') &&
    (role.permissions.approval==='ask'||role.permissions.approval==='deny') &&
    mode==='plan';
}

function restrictPlan(role:ResolvedRole) {
  return requiresPlanRestrictions(role,permissionMode(role));
}

/** Resolve & validate the per-role permission mode, throwing on an unknown value. */
function permissionMode(role: ResolvedRole): string | undefined {
  const conflict = permissionConflict(role);
  if (conflict) throw Error(conflict);
  const pm = (role.harness_options as ClaudeOptions | undefined)?.permission_mode;
  if (pm == null) return nativePermissionMode(role.permissions?.approval);
  if (!PERMISSION_MODES.includes(pm))
    throw new Error(
      `invalid harness_options.permission_mode "${pm}"; allowed: ${PERMISSION_MODES.join(', ')}`);
  return pm;
}

/** Context window of the fleet model (1M); max_tokens → % of this. */
const WINDOW = 1_000_000;

export function autocompactPct(role: ResolvedRole): number {
  let pct: number;
  if (role.autocompact_pct != null) pct = Math.round(role.autocompact_pct);
  else if (role.max_tokens != null) pct = Math.round((role.max_tokens / WINDOW) * 100);
  else return 50;
  return Math.max(1, Math.min(100, pct));
}

/**
 * Pre-trust a dir in ~/.claude.json so the first launch never blocks on the
 * trust dialog.
 *
 * `~/.claude.json` is SHARED by every role and by the operator's own Claude
 * Code. The previous read-modify-write held nothing while it worked, so two
 * roles starting together interleaved and one silently lost its trust entry —
 * and that role then blocked on the dialog it was supposed to be spared,
 * unattended, with nobody to answer it. A crash mid-write truncated the file
 * for everyone.
 *
 * Now: take a cross-process lock, re-read inside it, merge ONLY this project's
 * entry so unrelated operator state survives untouched, and replace the file
 * atomically. Never fatal — a role that cannot be pre-trusted still launches.
 */
export async function pretrust(
  dir: string,
  deps: { log?(line: string): void; lock?: LockDeps } = {},
): Promise<void> {
  const p = join(home(), '.claude.json');
  const log = deps.log ?? (() => {});
  try {
    await withFileLock(`${p}.lock`, () => {
      let doc: Record<string, unknown>;
      if (!existsSync(p)) doc = {};
      else {
        const raw = readFileSync(p, 'utf8');
        try {
          doc = JSON.parse(raw) as Record<string, unknown>;
        } catch (e) {
          // Someone else's file, and it is already broken. Overwriting it would
          // destroy operator state we cannot read; refusing to launch would take
          // the role down for a file it does not own.
          log(`pretrust: ${p} is not valid JSON (${(e as Error).message}) — skipping pre-trust; `
            + `the role may block on Claude's trust dialog until the file is repaired`);
          return;
        }
        if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
          log(`pretrust: ${p} does not contain a JSON object — skipping pre-trust`);
          return;
        }
      }
      const projects = (doc.projects ??= {}) as Record<string, Record<string, unknown>>;
      const e = (projects[dir] ??= {});
      e.hasTrustDialogAccepted = true;
      e.hasCompletedProjectOnboarding = true;
      e.projectOnboardingSeenCount = Math.max((e.projectOnboardingSeenCount as number) ?? 0, 1);
      replaceFileAtomically(p, JSON.stringify(doc, null, 2));
    }, deps.lock);
  } catch (e) {
    log(`pretrust: could not update ${p} (${(e as Error).message}) — continuing without pre-trust`);
  }
}

/**
 * Shared Monitor-arming mandate (issue #16). Single-sourced so the briefing and
 * the restart prompt can never diverge on how the agent must arm its monitor —
 * it must be the Monitor TOOL, not a background Bash task (which never wakes the
 * agent on output → an armed-looking but deaf monitor).
 */
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`;
const watchCommand = (id: string): string =>
  'ours api watch-notifications --input '
  + shellQuote(JSON.stringify({ identity: id, since: 'tip' })) + ' --json';

const armMonitor = (id: string): string =>
  'arm a **persistent Monitor** (the Monitor TOOL — NOT a background Bash command; a ' +
  `background Bash task never wakes you on output) running \`${watchCommand(id)}\` ` +
  'so inbound ours mail wakes you';

export function makeClaudeCodeAdapter(
  exec: Exec = realExec, transport?: AcpSessionTransport,
): HarnessAdapter {
  return {
    id: 'claude-code',
    currentChatFiles: ['acp'],
    agentSession: new ClaudeCodeAgentSessionAdapter({
      resolveBrain(brain) {
        if (brain.effort != null
            && (typeof brain.effort !== 'string' || !EFFORT_LEVELS.includes(brain.effort)))
          throw new Error(`Claude Code Brain effort must be one of: ${EFFORT_LEVELS.join(', ')}`);
        return {
          model: brain.model,
          harnessOptions: { ...(brain.harnessOptions ?? {}), ...(brain.effort ? { effort: brain.effort } : {}) },
        };
      },
      modelEnvironmentVariable: () => 'ANTHROPIC_MODEL',
      prepareLaunch(role, prep) {
        const configured = role.session_options?.acp?.command;
        if (Array.isArray(configured)) return { argv: [...configured], env: prep.env };
        if (typeof configured === 'string') return { argv: ['sh', '-c', configured], env: prep.env };
        const { argv, bundled, version } = resolveBundledAcpAgent(
          '@agentclientprotocol/claude-agent-acp', 'claude-agent-acp', 'claude-agent-acp');
        return {
          argv, env: prep.env,
          ...(bundled && version === '0.103.0'
            ? { adapterState: { activePermissionEffect: 'immediate' } } : {}),
          ...(role.session === 'acp' && bundled ? { localCommands: ['clear', 'compact'] as const } : {}),
        };
      },
      sessionConfigSelections: role => typeof role.effort === 'string'
        ? [{ configId: 'effort', value: role.effort }] : [],
      permissionModeId: role => permissionMode(role),
      observedMode: (role, mode) => ({
        ...claudeMode(mode),
        ...(claudeModeDescription(mode)?{description:claudeModeDescription(mode)}:{}),
        source: mode !== permissionMode(role) ? 'runtime'
          : (role.harness_options as ClaudeOptions | undefined)?.permission_mode != null
            ? 'native' : role.approvalSource ?? 'unknown',
      }),
      permissionHint(role) {
        if (customAcpCommand(role)) return 'Check that your custom ACP adapter reports its active permission mode.';
        switch (permissionMode(role)) {
          case 'bypassPermissions':
            return 'Check Claude full-access restrictions. Running as root outside a sandbox can prevent this mode.';
          case 'auto':
            return 'Choose a model supporting auto. A fallback to acceptEdits cannot confirm auto.';
          default:
            return 'Check the permission modes supported by Claude and your account policy.';
        }
      },
      mcpServers: role => acpMcpServersFor(
        (role.harness_options as ClaudeOptions | undefined)?.mcp_servers),
      resumeMeta:role=>restrictPlan(role) && !customAcpCommand(role)
        ? {claudeCode:{options:{settings:{...planRestrictions}}}}:undefined,
      sessionMeta(role, prep) {
        if (customAcpCommand(role)) return undefined;
        const options: Record<string, unknown> = {};
        if (prep.settingsOverlay) options.settings = prep.settingsOverlay;
        if ((role.harness_options as ClaudeOptions | undefined)?.mcp_servers_only === true)
          options.strictMcpConfig = true;
        return Object.keys(options).length ? { claudeCode: { options } } : undefined;
      },
    }, transport),
    supportsResume: true,
    creationWarnings:()=>({
      readOnly:'Claude Code has no read-only permission mode: the agent asks before each change, and an approved change is made'
    }),
    modelSettings: {
      forwardsExplicitEffort: true,
      onboarding: { order: 1 },
      profile: {
        provider: 'claude', effect: 'restart',
        choices(live, available) {
          // ACP can return only an alias for the latest version. The SDK catalogue
          // resolves these via resolvedModel. Never infer a version from a family name.
          const exact = new Map(available.map(model => [model.id, model.label]));
          for (const option of live)
            if (option.value.startsWith('claude-') && exact.has(option.value) && option.label)
              exact.set(option.value, option.label);
          return Array.from(exact, ([value, label]) => ({value, label}));
        },
      },
      async discover(deps, models, probe) {
        if (deps.onboarding || !deps.claudeModels) return {models};
        const result = await probe(deps.claudeModels, 9_000, 'Claude Code model discovery');
        const offered = typeof result === 'string' ? { state: 'unknown' as const, reason: result } : result;
        const discovery = offered.state === 'known' ? { state: 'known' as const } : { state: 'unknown' as const, reason: offered.reason };
        // Claude's list names current choices, not everything the account may run: a maintained model it omits stays
        // selectable and Claude checks it at launch, as before.
        if (offered.state === 'known') models = [
          ...offered.models.map(model => models.find(known => known.id === model.id)
            ?? { ...model, efforts: [...model.efforts], available: true, source: 'runtime-discovery' as const }),
          ...models.filter(known => !offered.models.some(model => model.id === known.id)),
        ];
        return { models, discovery, ...(discovery.state==='unknown' ? {discoveryHint:'Showing the packaged model list.'} : {}) };
      },
    },
    modelCapabilities: () => ({
      sessions: [...profiles['claude-code'].sessions],
      models: packagedModelCatalog('claude-code').map(model => ({ id: model.model, label: model.label, efforts: model.efforts })),
      modelRequired: false,
      defaultEfforts: EFFORT_LEVELS,
      customModels: true,
    }),

    async checkPrereqs() {
      const r = await exec('claude', ['--version'], { timeout: 5_000 });
      const ok = r.code === 0;
      return {
        ok,
        checks: [{
          name: 'claude',
          ok,
          detail: ok ? r.stdout.trim() : 'claude CLI not found on PATH — install Claude Code and log in',
        }],
      };
    },

    validateOptions(opts: unknown, role?: ResolvedRole): ValidationError[] {
      if (opts == null) return [];
      if (typeof opts !== 'object' || Array.isArray(opts))
        return [{ path: 'harness_options', message: 'must be a map' }];
      const errors = Object.keys(opts)
        .filter(k => !OPTION_KEYS.includes(k))
        .map(k => ({ path: `harness_options.${k}`, message: `unknown option; allowed: ${OPTION_KEYS.join(', ')}` }));
      const o = opts as ClaudeOptions;
      const effort = o.effort;
      if (effort != null && !EFFORT_LEVELS.includes(effort))
        errors.push({ path: 'harness_options.effort', message: `must be one of: ${EFFORT_LEVELS.join(', ')}` });
      if (o.mcp_servers_only != null && typeof o.mcp_servers_only !== 'boolean')
        errors.push({ path: 'harness_options.mcp_servers_only', message: 'must be a boolean' });
      errors.push(...validateMcpServers(o.mcp_servers));
      if (o.mcp_servers_only === true && !o.mcp_servers)
        errors.push({
          path: 'harness_options.mcp_servers_only',
          message: 'requires harness_options.mcp_servers; on its own it would leave the role with no MCP servers at all',
        });
      // The muteness gate. Only when the declared set is otherwise well-formed —
      // a shape error already told the operator to look here.
      if (o.mcp_servers_only === true && o.mcp_servers && errors.length === 0
          && !declaresOursConnector(o.mcp_servers))
        errors.push({
          path: 'harness_options.mcp_servers',
          message: 'mcp_servers_only ignores every other MCP configuration, INCLUDING plugins — and the ours '
            + 'connector is normally a plugin, so this role would have no send_message or get_messages and no way '
            + 'to report that. Declare it explicitly, e.g. ours: { command: ours-mcp, args: [proxy] }',
        });
      // Session-aware refusals. Both options reach an ACP session through the
      // bundled agent's `_meta` vocabulary, so a role that launches a DIFFERENT
      // ACP agent cannot be promised either one. Refuse rather than send it and
      // hope: silently dropping the config is the defect being fixed here.
      if (role && customAcpCommand(role)) {
        for (const key of ['plugins', 'mcp_servers', 'mcp_servers_only'] as const) {
          if (o[key] == null) continue;
          errors.push({
            path: `harness_options.${key}`,
            message: 'cannot be honoured with session_options.acp.command: it is delivered through the bundled '
              + 'Claude ACP agent\'s _meta vocabulary, which another agent has no reason to read. Drop the '
              + 'custom ACP command, or drop this option',
          });
        }
      }
      return errors;
    },

    async prepareSession(role: ResolvedRole, dirs: RoleDirs): Promise<SessionPrep> {
      // Pre-trust stays a HOST-side step: inside the sandbox ~/.claude.json is
      // read-only, and it is the fleet's job to trust the role's dirs, not the
      // agent's (5.1, 6.1).
      await pretrust(dirs.stateDir);
      if (dirs.runCwd && dirs.runCwd !== dirs.stateDir) await pretrust(dirs.runCwd);
      const o = (role.harness_options ?? {}) as ClaudeOptions;
      const memPalace = o.mem_palace !== false;
      const enabledPlugins: Record<string, boolean> = { ...(o.plugins ?? {}) };
      if (!memPalace) enabledPlugins['mempalace@mempalace'] = false;

      const env: Record<string, string> = {
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(autocompactPct(role)),
        MEMPALACE_HOOKS_AUTO_SAVE: 'false',
        MEMPALACE_MIDSESSION_AUTOSAVE: o.mem_palace_midsession_autosave ? 'true' : 'false',
        // The role's identity, for the ours connector to bind at startup instead of
        // the briefing telling the MODEL to call choose_identity. Both launches
        // reaches the adapter-owned ACP child through `prep.env`.
        //
        // The bind the connector performs is PLAIN and fail-closed: it can never
        // evict a live session, and a role whose identity does not exist yet simply
        // boots unbound and falls through to the briefing's create-if-missing step.
        // Nothing here may ever grow a force flag.
        OURS_BIND_IDENTITY: role.identity,
      };
      if (!memPalace) env.MEMPALACE_DISABLED = 'true';

      // The bundled adapter runs the Claude Code shipped with its SDK unless told otherwise. A host
      // Claude Code at least as new as that copy is the one the person updates, so sessions run it.
      if (!customAcpCommand(role)) {
        const host = hostClaude(
          resolveBundledAcpAgent('@agentclientprotocol/claude-agent-acp', 'claude-agent-acp', 'claude-agent-acp').manifestPath,
          { ...process.env, ...role.env }, dirs.runCwd);
        if (host) env.CLAUDE_CODE_EXECUTABLE = host.path;
      }

      // Per-role harness runtime home. Created before sandbox entry so the
      // bind has something to mount; harmless for un-isolated roles.
      // Only a role that declares `isolation:` gets a sandbox, and only a
      // sandbox needs this directory to exist before entry.
      if (role.isolation) mkdirSync(harnessRuntimeDir(dirs.stateDir, 'claude'), { recursive: true });

      let settingsOverlay: string | undefined;
      const planSettings=restrictPlan(role) && !customAcpCommand(role);
      if (Object.keys(enabledPlugins).length || planSettings) {
        settingsOverlay = join(dirs.stateDir, '.settings-overlay.json');
        writeFileSync(settingsOverlay, JSON.stringify({
          ...(Object.keys(enabledPlugins).length ? {enabledPlugins}:{}),
          ...(planSettings ? planRestrictions : {}),
        }, null, 2));
      }

      // Keep the MCP config artifact for diagnostics and adapter metadata.
      let mcpConfigFile: string | undefined;
      if (o.mcp_servers) {
        mcpConfigFile = join(dirs.stateDir, '.mcp-config.json');
        writeFileSync(
          mcpConfigFile, JSON.stringify({ mcpServers: o.mcp_servers }, null, 2), { mode: 0o600 });
      }

      return {
        env,
        ...(settingsOverlay ? { settingsOverlay } : {}),
        ...(mcpConfigFile ? { mcpConfigFile } : {}),
      };
    },

    isolationPaths(_role: ResolvedRole, _dirs: RoleDirs) {
      const claudeHome = join(home(), '.claude');
      return {
        home: claudeHome,
        // Credentials and project trust (~/.claude.json), the global
        // instructions every role shares, and the shared settings. Everything
        // else under ~/.claude — sessions, projects, caches, history — is
        // runtime state and belongs to the role, not to the fleet.
        shared: [
          join(home(), '.claude.json'),
          join(claudeHome, 'CLAUDE.md'),
          join(claudeHome, 'settings.json'),
          join(claudeHome, 'plugins'),
        ],
      };
    },

    nativePermissionOverrides(options: unknown, role?: ResolvedRole): Record<string, unknown> {
      // Only a declared approval can conflict. A filesystem declaration alone
      // does not restrict Claude's native mode.
      if (role?.approvalSource === 'builtin' || role?.approvalSource === 'unknown') return {};
      const pm = (options as ClaudeOptions | undefined)?.permission_mode;
      return pm == null ? {} : { permission_mode: pm };
    },

    translatePermissions(permissions) {
      const native = nativePermissionMode(permissions.approval) ?? 'default';
      const exact = permissions.filesystem === 'workspace' && permissions.approval === 'ask';
      return {
        supported: true,
        native: { permission_mode: native },
        exact,
        warnings: exact ? [] : [
          'Claude permission modes do not exactly represent independent approval and filesystem intent; fleet isolation remains the outer boundary',
        ],
        capabilities: claudeCapabilities(native, permissions.filesystem),
      };
    },

    effectivePermissions(role) {
      const conflict = permissionConflict(role);
      if (conflict) return {supported:false,reason:conflict};
      const translated = this.translatePermissions(role.permissions);
      if (!translated.supported) return translated;
      const native = permissionMode(role) ?? 'default';
      return {
        ...translated,
        native: { permission_mode: native },
        capabilities: claudeCapabilities(native, role.permissions.filesystem),
      };
    },

    supportsInheritedDeny: true,
    inheritedPermissionMode(role) {
      // The portable snapshot of plan is ask. Preserve legacy deny across
      // managed spawns so the child does not silently switch to default.
      return role.permissions.approval==='deny' && permissionMode(role)==='plan'
        ? 'deny' : claudeMode(permissionMode(role) ?? 'default').fleetMode;
    },
    describePermissionMode:claudeModeDescription,
    permissionConflict,
    permissionCompatibility(role) {
      if (customAcpCommand(role)) return 'Verify your custom ACP adapter reports the applied mode via config options or mode state.';
      switch (permissionMode(role)) {
        case 'bypassPermissions':
          return 'Verify Claude policy and runtime user. Running as root outside a sandbox or disabled full access can block startup.';
        case 'auto':
          return 'Verify model support for auto. Fleet stops if Claude falls back to acceptEdits.';
        case 'dontAsk':
        case 'acceptEdits':
          return claudeModeDescription(permissionMode(role)!);
        case 'default':
          if ((role.harness_options as ClaudeOptions | undefined)?.permission_mode == null)
            return 'Claude now confirms default for ask. Review unattended work that previously used auto or full access.';
      }
    },
    effectivePermissionMode(role) {
      const nativeMode = permissionMode(role) ?? 'default';
      return claudeMode(nativeMode);
    },

    vocabulary: {
      bindTool: 'choose_identity',
      createTool: 'create_identity',
      temporaryCreateTool: 'create_temporary_identity',
      setBioTool: 'set_bio',
      setPersonaTool: 'set_persona',
      currentIdentityTool: 'current_identity',
      sendTool: 'send_message',
      getMessagesTool: 'get_messages',
      listHistoryTool: 'list_history',
      getHistoryItemTool: 'get_history_item',
      monitorInstruction: id => {
        const m = armMonitor(id);
        return `${m.charAt(0).toUpperCase()}${m.slice(1)}.`;
      },
      supervisedWakeNote: () =>
        'Your mail wake-ups are delivered by the fleet supervisor directly into this console as ' +
        '`[fleet-monitor]` lines — do NOT arm an in-session Monitor. When such a line appears, run ' +
        '**get_messages** to drain the mail.',
      launchNote: name => `You were launched as Fleet role \`${name}\` under a Claude session. Announce console readiness before task details.`,
      restartPrompt: (id, worklog, role) => role?.monitor?.mode === 'fleet'
        ? `Session restarted. The supervisor has verified assigned identity "${id}"; ` +
          'accept that readiness and continue without rebinding or profile reconciliation. ' +
          'Your mail wakes arrive as `[fleet-monitor]` console lines from the supervisor — ' +
          'do NOT arm an in-session Monitor. ' +
          'Announce console readiness first without tools, then end that readiness turn. ' +
          `For a separate continuation task, read ${worklog} once for continuity if it records previous work; ` +
          'do not read it again later in this session. ' +
          'Do not re-run whatever crashed you.'
        : `Session restarted. Re-bind your ours identity now (choose_identity name "${id}" force=true), ` +
          `then ${armMonitor(id)}, then continue from ${worklog}. Do not re-run whatever crashed you.`,
    },

    exitPolicy: { cleanExitIsFresh: true, fastFailSecs: 20 },
  };
}

// The adapter needs the state dir for briefing/worklog paths in launch prompts.
// Roles' state dirs are canonical: agentDir(name) — temp roles carry their dir in cwd handling
// by the runner, which passes dirs to prepareSession.
import { agentDir } from '../paths.js';
function roleStateDir(role: ResolvedRole): string {
  // Temp roles are marked by the runner via a private field to keep the interface small.
  const temp = (role as ResolvedRole & { __temp?: boolean }).__temp === true;
  return agentDir(role.name, temp);
}

export const claudeCodeAdapter = makeClaudeCodeAdapter();
registerAdapter(claudeCodeAdapter);
