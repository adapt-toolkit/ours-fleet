/**
 * Stable, AI-friendly CLI and configuration reference.
 *
 * Keep this concise enough to place directly in an agent context. Unlike
 * Commander's per-command help, this describes how the pieces compose.
 */
export const AI_DOCS = `# ours-fleet reference

New CLI setups and compatible App onboarding enable personal Assistant chat. Existing profiles keep their mode. To enable it on an updated profile run ours-fleet assistant-chat on, then ours-fleet restart Assistant and reload the App. Use ours-fleet assistant-chat status to inspect the setting, or pause to suspend delivery. Legacy mode exposes internal activity and requires --confirm-private-transcript. The managed Assistant publishes explicit messages via fleet_assistant_publish and shared cards via fleet_status_publish. Use fleet_assistant_stage_file before attaching a file. Reuse the original request_key on retries. Existing personal history survives a session restart.

ours-fleet runs persistent or temporary, identity-bound AI roles through a
provider-neutral managed-session interface:

- harness: \`claude-code\`, \`codex\` or \`hermes\`
- session: \`acp\` (default) or \`codex-app-server\` (Codex only)
- lifetime: permanent (supervised, restartable) or \`spawn --temp\`

## Codex ACP runtime

Fleet bundles codex-acp 1.10.0 (Codex ^0.153.3). Native shell Codex upgrades do
not upgrade this dependency. Selection: Agent env.CODEX_PATH, then inherited
service CODEX_PATH, then the adapter's bundled Codex. Use an absolute executable
path without arguments; an empty override selects the bundle. Fleet retains its
permission proxy around the selected runtime. Custom ACP commands and native
codex-app-server sessions own their separate launch behavior.

Doctor reports native and ACP-selected executable paths and versions per configured
ACP Agent, including the platform binary behind the npm launcher, and flags drift
or unsupported/unknown combinations. Run it in the service's environment; it probes
current configuration, not existing processes. gpt-6-astra on a bundled ACP launch
requires Codex >=0.153.3; older runtimes fail with an actionable launch error.

Persistent overrides belong in Agent env; temporary overrides belong in the Agent
Template before spawning (existing temporary launch snapshots are sealed). Service
overrides must reach both persistent and temporary services. New temporary
supervisors inherit CODEX_PATH (including empty) from the spawning process through
systemd-run/launchctl; sealed Agent env still wins. A shell export does
not update running services; init does not persist CODEX_PATH. After verification,
restart only affected agents, or coordinate replacement of a temporary agent with
a stale sealed override. Reinstall Fleet with optional dependencies to repair its
bundle. Custom ACP runtime provenance is reported as unknown.

## Discover and validate

Hermes uses \`harness: hermes\`, \`session: acp\`, and an explicit Brain \`model\`.
Provision native provider/credentials with the role stopped, pointing HERMES_HOME
at \`<role-state-dir>/harness/hermes\`. Fleet manages model.default and manual
dangerous-command approvals; the home retains native memory, skills and state.
Use a literal native model.provider so startup can detect model/provider fallback.
Every restart receives the full briefing in a fresh conversation; old ACP IDs
are not restored. Use Fleet monitoring. Home/plugin MCP providers must be disabled;
ours and optional extras are declared through ACP. Tool availability is unverified
until actual use, without a startup probe prompt.

Hermes approval ask/auto/allow maps to default/accept_edits/dont_ask. Terminal and
write_file/patch approval is not universal mediation of browser, memory, skills,
delegation or MCP. Fleet waits at most 50 seconds for permission, against the
tested native dangerous-command timeout of 60 seconds. Workspace confinement is
approximate without verified OS isolation. Read-only, legacy deny, Fleet provider
overrides, effort, model_chain, native monitoring and after_tool are unsupported.
HERMES_HOME is not a complete isolation boundary for native external configuration
or credential fallbacks. Process supervision uses the existing Fleet lifecycle.
Tested Hermes: 0.21.1, source d15ed4445207dda418b984e8bda0f68f48b8c6f3,
Python ACP 0.9.0, protocol 1. Unknown builds need compatibility conformance first.

\`\`\`sh
ours-fleet docs                         # this complete reference (\`man\` is an alias)
ours-fleet help <command>               # exact flags for one command
ours-fleet config [-c FILE]             # validate and print the merged plan; no changes
ours-fleet doctor [-c FILE] [--harness codex|claude-code|hermes]
ours-fleet version [--json]             # build identity, capabilities, every install on PATH
\`\`\`

Configuration v2 is \`~/fleet.yaml\` plus typed bare documents under the exact
stem directories \`~/fleet/agents\`, \`~/fleet/agent_templates\`, \`~/fleet/roles\`, \`~/fleet/brains\`, and
\`~/fleet/room_templates\`.
The manifest owns fleet-wide operational defaults and automation; each Agent
selects one inline/ref Role and Brain and carries its operational fields.
Agent Templates under \`~/fleet/agent_templates\` are inert reusable launch definitions;
only explicit files under \`~/fleet/agents\` are persistent lifecycle instances.
Room members use \`agent_template\` and receive immutable content-addressed snapshots.
An Agent Template may declare up to 64 temporary-only named \`loops\`; persistent Agent
instances reject them. Each loop requires \`interval\` (1m..30d) and bounded
nonblank \`prompt\`, with optional \`enabled\` (default true), \`initial_delay\`
(default interval, 0s..30d), and \`jitter\` (default 0s, < interval, <=1h).
The coalesce-on-idle policy combines overdue occurrences on the original schedule.
See Self-reminders for the common rules.
Legacy top-level \`roles:\` and \`fleet.d\` are rejected. Validate the complete
trusted source set with \`config\` and \`doctor\` before starting or restarting.

Permanent \`spawn\` writes \`~/fleet/agents/Name.yaml\`. The web console edits an
explicit \`{manifest, agents, agent_templates}\` model while Role/Brain presets remain read-only.
Its aggregate revision includes every Agent/Role/Brain/Room-template source, previews a
redacted per-document diff in an exact-stem private staging tree, and saves under
one root lock with a private multi-file backup and full rollback. A no-op is
byte-identical and creates no backup.

## Build identity and install provenance

\`--version\` prints a semver and nothing else, and a semver does NOT identify an
artifact. Version bumps land in a release commit of their own, so every build cut
between two releases carries the PREVIOUS version while already containing new
behaviour. One host ran two installs that both reported 0.16.0 — same version,
different build. One accepted \`monitor.interrupt: after_tool\`, the other
rejected it as invalid. Their
\`dist/cli.js\` were byte-identical — the divergence was in other modules.

Every build therefore stamps \`dist/build-info.json\` with a build id (first 12 hex
of a sha256 over the rest of \`dist/\`), the commit it was cut from, and the
capability tokens the shipped code declares — for example
\`monitor.interrupt.after_tool\`. Ask any executable what it is:

\`\`\`sh
ours-fleet version                      # ours-fleet 0.17.0+9f1c2a3b4d5e, capabilities, PATH installs
ours-fleet version --json               # the same as machine-readable JSON, no environment values
\`\`\`

Read a capability, never a version number, to decide whether a setting is
supported. When a build rejects a value it knows the name of, it says which
capability is missing and which build rejected it, because another install on the
same host may accept the identical file. \`config\` prints the build that resolved
the plan; \`status <Name>\` says so when the build reporting on a role is not the
one that created it (roles record their creating build in \`creation.json\`).

\`ours-fleet doctor\` runs an \`install\` check that lists every \`ours-fleet\` on
PATH plus the one executing, and FAILS when two installs share a semver but are
different builds, or when the running artifact is a DIFFERENT artifact from the
one PATH resolves to. A second prefix holding identical content is not a skew
and is not reported. A PATH entry the shell would not execute — a directory, or
a file without its execute bit — is not counted as an install at all.
Installs built before this stamp existed report \`+unknown\`; they are compared by
hashing their \`dist/\` instead, so two pre-provenance installs are still told
apart. To fix a flagged host, remove or update the stale install — do not rely on
PATH order.

## Lifecycle and console commands

\`\`\`sh
ours-fleet init [-c FILE]               # interactive missing-default seed; TTY required
ours-fleet up|down [Name...]
ours-fleet restart [Name...]            # restart under the configured conversation policy
ours-fleet force-restart [Name...]      # fresh context; briefing is reloaded
ours-fleet ls
ours-fleet status|peek|attach|logs Name
ours-fleet logs -f Name
ours-fleet send Name "prompt"
ours-fleet rm Name
ours-fleet watchdog-report <name> [run-id] [--list] [--json]
ours-fleet watchdog-run <name>
\`\`\`

\`init\` is an interactive missing-default workflow that preserves existing files byte-for-byte.
It names the resolved manifest and split directory, asks a default-No confirmation,
then subscriptions (Codex, Claude, or both), model assignment (one explicit model for
every job or explicit development/review/coordination choices), one reasoning level,
and a final default-No review. Quick/Balanced/Thorough generate low/medium/high.
Model pickers show packaged supported IDs; catalog membership is not a recommendation
or entitlement claim. Run \`ours-fleet doctor\` for local Codex availability; Claude
entitlement is checked when a role launches. The generated brains contain no
\`model_chain\`, so Fleet never silently substitutes another model.

At either confirmation, N, Enter, Escape, Ctrl-C, Ctrl-D, or EOF cancels. In a picker,
Escape, Ctrl-C, Ctrl-D, or EOF cancels; Enter records the highlight or continues a
non-empty multi-select, N is ignored, and an empty subscription selection remains blocked.
Every cancellation before final approval performs no host or configuration mutation.
Redirected/non-TTY invocation is refused with the same guarantee. After the final Yes,
host setup precedes publication. Path ownership/type/mode/symlink and
same-filesystem checks run before host setup and again under a per-setup lock. Publication
stages and validates the complete combined setup, backs up whichever old target(s) exist,
and retains a private recovery record. A hard process/host termination cannot promise
rollback; inspect host integration and private init stage/recovery evidence.

\`peek\`, \`attach\`, and text \`send\` use the structured agent session.
Attachment also accepts \`/permit <permission-id> <option-id>\`, \`/interrupt\`,
and \`/detach\`.

## Local HTTP service

Fleet runs an HTTP service for the App. It serves no pages and opens no
browser; every screen is in the App.

\`\`\`sh
npm i -g @ours.network/fleet
ours-fleet setup-tunnel --file /private/setup.txt # connect host; prints QR and connection code
ours-fleet link-device                 # connect another browser or device
\`\`\`

The service listens on \`http://127.0.0.1:49271/\` and is installed as an
owner-level systemd user service (Linux) or LaunchAgent (macOS).

\`\`\`sh
ours-fleet web status
ours-fleet web start|stop|restart
ours-fleet web revoke-all              # revoke every device and active session
ours-fleet web uninstall
ours-fleet web serve --port 0          # isolated foreground/testing mode
\`\`\`

The service is IPv4-loopback-only by default. Both \`localhost\` and
\`127.0.0.1\` are accepted locally. For an nginx/TLS reverse proxy, keep the
default bind and declare the exact browser origin:

\`ours-fleet web install --public-origin https://fleet.example.com --password-file /secure/fleet-password\`

Fleet reads the password file during setup and persists only a salted scrypt
verifier. New browsers authenticate and retain rotating HttpOnly/SameSite
trusted-device credentials. If nginx already authenticates, the operator may
deliberately select \`--no-password\`; the CLI and browser warn that anyone
reaching the origin can control the fleet. First setup requires an explicit
choice: \`--password-file\` or \`--pairing\` for protected access, or
\`--no-password\` for intentional unprotected access.

Use \`--bind ADDRESS\` only for an intentional direct listen. A non-loopback
bind is rejected unless \`--public-origin\` is also present. Host/Origin checks
use the declaration and do not trust forwarded headers. Configure nginx to
proxy HTTP and WebSocket upgrades to \`127.0.0.1:49271\` and terminate TLS;
fleet accepts nginx's loopback upstream Host, so no Host rewrite is required.
Browser credentials add Secure for HTTPS, and \`revoke-all\` invalidates all
trusted devices. Role creation offers harness-scoped known-model choices
while still accepting a typed model ID; blank explicitly uses the selected
harness's own default.

## Spawn

\`\`\`sh
ours-fleet spawn [--temp] [Name | --name Name] \\
  --brain BRAIN_ID --role ROLE_ID \\
  --cwd /absolute/path --identity Identity --coordinator Coordinator \\
  --approval ask|auto|allow \\
  --filesystem read-only|workspace|unrestricted \\
  --isolation-file /path/isolation.yaml
\`\`\`

Permanent spawn writes \`~/fleet/agents/Name.yaml\` and starts a supervised role.
\`--temp\` writes active state under \`~/.ours-fleet/tmp\` and starts an independent
transient supervisor (a collected systemd unit or submitted launchd job). It is
not enabled across reboot and does not die when the role that spawned it restarts.
Brain definitions own the managed session backend. When a temporary role's bound identity
closes or its session ends, the supervisor, monitor and live roster entry retire
together; state moves intact to \`~/.ours-fleet/recovery/temporary\` with a
termination record. Failed launches use the same archive rather than deleting
their briefing, provenance, logs or partial supervisor metadata.

Named \`down\` and \`rm\` commands can target an exact state-backed temporary role
even though it is absent from merged fleet YAML. The recorded transient unit/job
is authoritative. Missing/incomplete ownership metadata is reconciled only from
an exact \`_run-temp <role>\` process-table match: one match may be adopted, zero
settles as stopped, and ambiguity or an unreadable table fails closed. Launching
records receive a bounded grace so a not-yet-registered transient unit cannot be
mistaken for a stopped one. Stale recorded supervisors are reclaimed in bounded
batches by moving their state to the same recovery archive, never by blind deletion.

The Fleet supervisor creates and binds the assigned identity before the harness
starts. Temporary identities survive harness reconnects and are released only when
the logical run ends. Permanent identities remain available after the supervisor
releases ownership. Agents receive ready tools; no model-owned identity bootstrap
or onboarding skill is required.

The temporary supervisor provisions identity and verifies room readiness before
starting the harness. After readiness, only sustained authoritative absence
closes the role. Unreachable, malformed, or
valid-but-empty daemon indexes are ambiguous and reset closure debounce rather
than becoming cleanup authority.

Inside a managed role, public \`ours-fleet\` commands cross an authenticated
supervisor attribution boundary before Commander parsing. The original CLI remains
the executor inside the role's existing OS sandbox, and ordinary CLI validation is
the source of truth. Hidden worker entry points remain internal; public lifecycle and
operator commands are not restricted by the proxy.

### Fleet commands from a command sandbox (\`managed_cli\`)

That supervisor connection is a Unix socket. A harness command sandbox (Codex
\`workspace-write\`, Claude's OS sandbox) can refuse it with \`connect EPERM\`
before any command, even \`--help\`, is parsed. Fleet prepares the native
harness policy for one declared workflow; you never write Codex rules or Claude
sandbox settings by hand.

Opt an Agent (or Agent Template) in explicitly. It is never inferred from a
role's name or persona and is not inherited by agents it spawns:

\`\`\`yaml
# fleet/agents/Assistant.yaml
role: { ref: Coordinator }
brain: { ref: codex-gpt-5-4-medium }
permissions: { approval: auto, filesystem: workspace }
managed_cli: [task-workflow]
\`\`\`

\`ours-fleet managed-cli setup --enable Assistant\` adds that one key to
an existing Agent file and changes nothing else, permissions included.
\`ours-fleet managed-cli setup\` generates the policy for every declaring agent
and \`ours-fleet managed-cli status\` compares without writing. Neither starts a
session or a model. The same preparation runs at every agent start, so spawned
and task-room agents need no separate step.

\`task-workflow\` prepares: \`task create|start|finish|block|unblock|review\`,
\`task list|show\`, \`room show|members\`, \`template list|show|validate\`,
\`config\`, \`docs\` and \`--help\`. A prepared command still requires
authorization. Agents cannot launch a team with \`task start\`. Finishing a task
retires members and requires the Owner's explicit authority. Not prepared, and
still sandboxed: \`spawn\`, \`ours tools|call\`, \`status|peek|send\`, room
create/delete/close, task cancel/delete and service administration.

The agent invokes a prepared command through the pinned entry form shown in its
briefing:

\`\`\`sh
/abs/node /abs/fleet/dist/cli.js --managed-configuration /abs/fleet.yaml task create --title "..." --backlog --no-room
\`\`\`

What the native policy does and does not do:

- A rule fixes the Node executable, this Fleet CLI, the configuration and the
  command. It matches an argv prefix and admits every trailing option and
  argument. It is not argument validation, target authorization or per-agent
  isolation.
- A later \`-c\`/\`--configuration\` naming another file is refused by the
  Fleet CLI itself, after the process has started outside the sandbox. That is
  Fleet validation, not a native policy denial.
- The supervisor audit and ordinary CLI validation are unchanged. The pinned
  form is refused outside a managed session, where no supervisor would audit it.
- Compound, piped, redirected, \`$(...)\` and \`VAR=value\`-prefixed command
  lines do not match and stay sandboxed.
- Codex: a Fleet-owned \`.codex/rules/ours-fleet-<id>.rules\` in the agent's
  workspace. It applies to every trusted Codex session in that workspace, and
  Codex must trust the workspace; Fleet does not change trust. Other files in
  that directory are never touched.
- Claude: entries in the agent's own Fleet settings overlay
  (\`permissions.allow\` and \`sandbox.excludedCommands\`). Your Claude settings
  are not modified and Fleet never enables or disables Claude's OS sandbox.
- A Fleet CLI or configuration path containing spaces is spelled in single
  quotes (Codex >= 0.160.0). The Node executable itself must be at a path that
  needs no quoting: neither harness matches a quoted executable against a rule.
  A path containing anything but letters, digits, spaces and \`_@%+=:,./-\`
  (quotes, backslashes, \`*\` and other pattern characters), or located inside
  the agent's workspace or a \`harness_options.add_dirs\` directory (also through
  a symlink), is reported as unsupported; so is a Codex role with
  \`harness_options.config\` or \`profile\`, whose sandbox Fleet does not inspect.
- Prepared for: Codex native app-server and bundled ACP, Claude bundled ACP, on
  Linux and macOS. The generated setup was qualified end to end on Linux
  (Codex 0.160.0, Claude Code 2.1.289); the macOS run of that matrix is
  outstanding and \`managed-cli status\` says so there. Custom session
  commands, other harnesses, roles declaring \`isolation:\` and other
  platforms are reported as unsupported and left exactly as sandboxed as before.

\`ours-fleet doctor\` reports three separate facts per declaring agent: the
generated setup (static), whether the last launch loaded the current policy, and
what the supervisor audit ledger recorded since. A prepared setup is not
evidence of supervisor access, and a successful \`--help\` proves only its own
audited path, not the task lifecycle. See
\`docs/validation/managed-cli-permissions.md\`.

Command invocation, raw argv, read-only work, validation failures, and generic
outcomes are never forwarded to the Owner-visible channel. Fleet announces only
confirmed Agent, Task, and Room lifecycle changes. Local diagnostics retain
structurally redacted command metadata. Lifecycle delivery uncertainty is logged,
never recursively announced, and never reruns or blindly retries an effect.
Room participant summaries describe creation and activation. Fleet has no public
post-create Room membership mutation, so it does not claim a separate membership event.

Omitted Brain and Role selections, working directory, coordinator, neutral permissions,
and fleet monitor policy inherit from the calling Agent. Explicit options always win.
Identity, mission/profile text, environment, owner routing, auth proxy, room startup,
isolation, worklog, and sensitive inline Brain values never inherit implicitly.
This automatic proxy is a convenience and
attribution mechanism, not an isolation boundary: an unrestricted role can still
invoke another binary path directly. Host/operator shells keep the ordinary direct
CLI behavior.

Brain owns harness, session, model, reasoning effort, token limits, and native harness
options. Removed runtime flags are rejected with migration guidance rather than silently
reinterpreted. A selection is a stable ID or an explicit \`inline:{...}\` mapping.

Packaged Developer, Critic, and LocalCoordinator Agent Templates set
\`monitor: { mode: fleet, interrupt: after_tool }\`. Every member of the standard
\`single\`, \`pair\`, and \`team\` Room Templates therefore resolves to fleet-owned,
after-tool delivery. Explicit per-member and custom Agent Template values remain
authoritative and merge key by key.

Managed ACP stall recovery is opt-in: \`monitor: { mode: fleet, stall_recovery: true,
 stall_timeout_ms: 900000 }\`. The validated timeout is 60000–86400000 milliseconds.
Omitted/false preserves existing behavior. Silence is measured from meaningful live
progress; replay and retry chatter do not reset it. Strong authenticated retry
evidence requires one window, generic silence two. Tools, permissions, modal or
unknown boundaries, steering and human cancellation protect the turn. Recovery
uses one bounded cancel and diagnostic continuation in the same ACP session/queue
slot; it never restarts the adapter. Startup and queued mail wait behind recovery.
A durable claim permits at most one automatic attempt per ACP session ID, including
across supervisor restarts; later mail is non-cancelling. Failed or re-stalled
recovery reports a blocker. Inspect \`.stall-recovery/audit.jsonl\` and recorded
terminal events before continuing; never replay ambiguous or completed mutations.
Native monitoring/non-ACP sessions are unchanged. No room or identity coupling.

## fleet.yaml

\`\`\`yaml
api_version: ours.network/fleet/v2
vars:
  work_root: /home/me/work
start_stagger_ms: 0
defaults:
  permissions:
    approval: ask
    filesystem: workspace
  monitor:
    mode: fleet                          # fleet (default) | native
watchdogs:
  nightwatch:                       # [A-Za-z0-9_-], must not collide with a role name
    coordinator: Assistant   # required — where alerts go
    # everything below is optional
    enabled: true                   # default true; false = configured but never scheduled
    interval: 10m                   # default 10m; 30s | 10m | 2h, minimum 1m
    watch: [Alice, CodexReviewer]   # explicit lists are exact; omit for configured + live temp roles
    agent: { ref: WatchdogAgent }   # required: declared Agent ID, or canonical inline Agent definition
    identity: Watchdog-nightwatch   # default: Watchdog-<name>
    timeout: 5m                     # default 5m; a run past this is killed and recorded as error
    keep_reports: 50                # default 50 reports retained per watchdog
    alert_cooldown: 60m             # default 60m before the same finding alerts again
    prompt_file: /abs/extra.md      # optional extra focus, APPENDED to the fixed contract
\`\`\`

An Agent is a separate bare document under \`~/fleet/agents/<ID>.yaml\`:

\`\`\`yaml
role: { inline: { mission: Coordinate work and delegate implementation. } }
brain: { inline: { harness: codex, session: codex-app-server, model: gpt-model-id } }
identity: Coordinator
cwd: \${work_root}/project
oversee: [{ agent: Worker, interval: 5m }]
\`\`\`

A watchdog observes and reports; it never restarts, stops, spawns, or removes a
role, answers a pending permission, edits a workspace, or approves anything on
the owner's behalf. \`watchdogs:\` may appear only in the base config
(\`~/fleet.yaml\` or \`-c FILE\`); Agent/Role/Brain documents never own it.
The selected Agent owns Brain, Role, permissions, isolation, and every other
agent setting. Legacy watchdog \`harness\`, \`model\`, \`session\`, and
\`isolation\` fields fail with migration guidance.
When \`watch:\` is omitted, each run watches the configured roles plus temporary
fleet roles that are live when the run starts. An explicit \`watch:\` list is
never augmented.

Agent operational values override manifest operational defaults. Role and Brain
ownership never cross-merges. \`\${name}\` substitutes entries from \`vars\`.
Brain fields include \`max_tokens\` and \`autocompact_pct\`; isolation is Agent-owned.
Use README.md for the complete isolation policy and resource-cap schema.

Supervised roles connect to the operator-configured ours daemon; they do not own its
lifecycle. Fleet strips the obsolete, presence-sensitive \`OURS_AUTOSTART\` variable from
agent-session children; \`ours-mcp proxy\` is client-only and never starts a daemon. Start
the shared daemon only through an explicit operator or installer/setup flow.

## Rooms and tasks

### Assistant actions in the App

For a direct management request use \`fleet_owner\` in the permanent Assistant's personal
conversation. Briefly acknowledge the action and first step before doing work. Send
progress about a minute into longer work, then at milestones. Use the same channel.
Take the current source from \`fleet_assistant_task\` sources. For original verified private
Telegram text include telegramWireId on every call. An edit, file, card, quote or
other agent cannot delegate Owner authority.

Use action help with target agents, sessions, missions or organization and empty
params. For a permanent agent read choices, preview the exact name and agreed
brain with agent.preview, then use agent.create with the identical request and
previewHash. Use live.settings and live.change for an active session. Use
agent.settings and agent.save for defaults, and agent.apply only for a requested
restart. Use task.move to move an existing mission, member.add to launch a new
participant and session.attach to link one that already exists.

The exact action, target or model and effort named by the Owner supply that
consent. Ask only for missing choices or effects. Never substitute providers.
Ask one short question with the exact action, target, effects, and any model
and effort choices. Interpret the answer in context. Stop and clarify if the Owner
objects, is uncertain or sets a condition. Before irreversible action name the exact
target and consequence. If the name is ambiguous or inflected, ask with its exact
ID. Set request.confirmedProposal to the exact action only for clear acceptance
of the immediately preceding proposal in the same
conversation within 30 minutes. For example, “Создать Atlas на Opus 5.6 с высоким
усилием?” Never treat a denial or a quotation as consent. Request explicit
agreement for permission increases and identity reuse. After a rejection correct
the stated cause before retrying. An accepted request may still be running. Use receipt and inspect actual state
before reporting success. On an uncertain result do not retry. Publish before
restarting yourself. Never expose a password, token, invitation or login code.

### Assistant teams

Ask the personal Assistant for an outcome. It acknowledges the request right away
and reports meaningful progress during longer work. Questions and updates to an
existing task do not create new tasks. The Assistant picks the smallest team that
fits the request, including an independent Critic when needed. A LocalCoordinator
handles staged handoffs. Custom teams have separate work areas and review coverage.
The initial limit is four seats per task, including coordination. The Owner can
change the positive integer \`tasks.team_limit\` in the Fleet configuration.

Use fleet_assistant_team_readiness to check sign-in, quota, installation, model
and effort for the active subscriptions. Respect choices agreed in chat. For
missing or changed choices, propose an economical option and ask the Owner.
Never choose a more expensive model or raise effort without explicit agreement.
The optional brains map on readiness and start accepts a preset name or a
harness, session, model and effort for development, critic and coordination.
Continue keeps the saved selection. A role template may provide its model inline. Report only the relevant recovery step. Never switch
providers or models automatically. A reachability failure is inconclusive.

For the Assistant, use \`fleet_assistant_task\` with these steps.

1. Call sources for the current turn. For Telegram include telegramWireId from
   get_messages on every call. Only verified private text from the chosen
   primary channel qualifies. After a restart, ask for a new direct message.
   Continue in the original conversation. App and Telegram tasks have separate
   records. An edit cannot authorize a launch.
2. Reserve only when a necessary question remains. Create with the reply ID and
   the reserved original ID. Otherwise create directly. Pass all separate outcomes
   as ordered drafts. Keep the task IDs and versions. Reuse them after a lost reply.
3. Edit a backlog brief with its expected version. After startup use clarify to
   append the change to Progress. Never create a duplicate task.
4. Use start with single, pair, team or custom. An in_progress result means the
   launch is queued. Check task state before reporting that work has begun.
   After resolving a blocker use continue on a new direct Owner reply. The same
   task can take a newly approved Brain only before any external action.
   Preserve existing assignments and reconcile uncertain results first.

| Result | Next step |
| --- | --- |
| intent_stale_version | Check the current version before retrying. |
| intent_manual_change | Keep the App edit. On a new request to proceed, pass the exact saved brief as expectedBrief on continue and retain the new version. If the Owner chose a manual team, leave that launch with the Owner. |
| intent_grant_changed | Check the current approval and use a new Owner reply to continue. |
| intent_team_locked | Inspect the existing operation, members and room. Keep the pinned team. |
| team_launch_telegram_turn | Ask for a fresh direct message in the original chat. |

**Launching teams after an update**

Existing installations keep their chat setting. Assistant needs personal chat to
launch a team from either the App or a verified private Telegram message. The
agent CLI cannot start a team in its place. Check \`ours-fleet assistant-chat status\`.
If the setting is already \`on\`, skip activation. If the source is the environment,
remove the \`OURS_FLEET_ASSISTANT_CHAT\` override before changing the saved setting.

To opt in, the Owner runs \`ours-fleet assistant-chat on\`. When current work
finishes, run \`ours-fleet restart Assistant\` and reload the App. Keep the name
\`Assistant\` in the command so only that agent restarts. Agree on model choices in the original chat before starting work.

An update preserves a customized Coordinator. Merge the packaged instructions for
acknowledging requests, reporting progress and using \`fleet_assistant_task\` into
your copy of \`roles/Coordinator.yaml\` before using automatic launch. If you prefer
to keep personal chat off, you can still start a mission manually in the App.

**Upgrade.** Run \`ours-fleet migrate-role-defaults\` to preview changes. Review
custom Coordinator conflicts manually. Use \`--write\` to adopt recognized defaults.
The owner can still launch and restart agents manually in the App or CLI. Agent
CLI calls to launch or restart agents are restricted, including through a task.
The Assistant cannot use them to bypass a missing approval or a blocked launch.
A launch provides no new permission to publish, deploy, finish or delete a task.
The CLI checks managed caller identity to prevent accidental launches. It cannot
isolate a process with unrestricted access to the same operating system account.

On a startup interruption, retry the same task. Fleet checks the saved participant
registration, the unique room name and brief, and the original seats. A previously
accepted local assignment reuses the saved receipt. If delivery is still unknown,
ask the named participant in the original room to confirm receipt before any
manual follow-up. Never recreate the task or post a second assignment to test it.

### Owner-operated room templates

\`init\` materializes editable \`single\`, \`pair\`, and \`team\` Room templates plus
their exact-cased Agent, Role, and Brain presets. The command prints the packaged
preset revision and source directory. Inspect provenance and content before use:

\`\`\`sh
ours-fleet config [-c FILE]
ours-fleet template list [-c FILE]
ours-fleet template show team [-c FILE]
ours-fleet task create --title "Solo task" --template single [-c FILE]
ours-fleet task create --title "Reviewed change" --template pair [-c FILE]
ours-fleet task create --title "Phased delivery" --template team [-c FILE]
ours-fleet spawn --temp Scout --role SELECTION --brain SELECTION --loops-file PRIVATE.yaml
ours-fleet task start TASK --member developer --loops-file PRIVATE.yaml
ours-fleet task start TASK --member critic --no-loops
\`\`\`

\`--loops-file\` must be an owner-only, non-symlink regular file <=1 MB containing
exactly one top-level non-empty \`loops:\` mapping. \`--no-loops\` explicitly
disables loops. They are mutually exclusive and rejected for permanent spawn.
For a grouped room member the whole CLI block overrides its Agent Template;
the template overrides omission. Omission preserves historical no-loop behavior
and never inherits manifest wildcard loops. Fleet validates before side effects,
seals normalized timings plus exact private prompts, and reuses that snapshot for
idempotent start, retry, recovery, and replacement. Trusted authoring and the
private sealed runtime retain exact prompts; resolved launch, task, room,
provenance, and audit presentations show source, policy, timing, prompt bytes,
and prompt SHA-256 instead of prompt text.

An alternate manifest \`-c /path/custom.yaml\` uses \`/path/custom/\` as its split
root. Repeated init only fills missing files and never adopts a newer default.
Recognized packaged and generated defaults can be migrated after an exact semantic match. Preview first.

\`ours-fleet migrate-role-defaults [-c FILE]\`
\`ours-fleet migrate-role-defaults [-c FILE] --write\`

Review removals, replacements, additions, preserved custom files, staging path,
and recovery path. Same-named custom files stay byte-identical; dangling custom
references refuse publication, and a successful rerun is a no-op. For explicit
single-file adoption, copy from init's reported packaged source beside the target
as \`.new-default\`, inspect \`diff -u TARGET TARGET.new-default\`, then replace it.

The exact generated six-worker legacy starter Agent set has its own fail-closed
migration (dry-run by default):

\`ours-fleet migrate-agent-templates [-c FILE]\`
\`ours-fleet migrate-agent-templates [-c FILE] --write\`

Review the dry-run moves, addition, staging path, and retained recovery-backup path
before \`--write\`. Customized/partial known starters and unsafe trees refuse without
mutation; unrelated custom persistent Agents remain persistent. A manifest-level template
may shadow a same-named file only with \`override_builtin: true\` and a higher
version; this compatibility marker is deprecated and reported as a diagnostic.

Rooms always use \`ours-cowork\`; there is no room-provider selector. Configure
the cowork daemon connection and room owner directly:

\`\`\`yaml
rooms:
  cowork:
    config: /home/me/.ours-cowork/config.json
  owner:
    expected_cid: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
    public_invite_file: /home/me/.ours-fleet/owner-room-invite.txt
  defaults:
    template: team
    attach_owner: true
    close_when_task_done: true
tasks:
  default_room_template: team
  create_mode: start
  close_room_on_done: true
\`\`\`

Fleet launches each template member with a dedicated one-time Cowork invite.
The supervisor accepts the startup invite and verifies the provisioned identity CID
in the authenticated room seat before starting the model. The generated briefing
contains the assigned identity, room, role and task, without invite material.
A room is ready only after the Cowork room (and its task, when
task-bound) is durably active, every configured member seat is authenticated and active with its matching
live Fleet launch, and the configured Owner seat is active when owner attachment is
enabled. There is no briefing hash, startup ACK, or separate role-briefing readiness
gate.

Normal Task provisioning emits exactly one authenticated Owner lifecycle notice after
the ready predicate above is true; standalone Room provisioning likewise emits one
ready notice. Intermediate task, saga, member-spawn, timeout, and recoverable-failure
transitions stay in local state and logs. A terminal failed Task emits one actionable
failure notice; the command result carries the exact blocker and canonical recovery
action.

\`task start\` and create-and-start wait for readiness. If their bounded wait expires,
they return an explicit \`in_progress\` result and start a safe continuation. The detached
continuation is serialized per Task and remains alive until convergence or an
Owner-action blocker. Re-running \`task start <id>\` safely resumes the same durable
provisioning operation after the blocker is corrected or a process restarts.

Set \`room.anonymous: true\` on a room template, or pass \`--anonymous\` to
\`task create\`, \`task start\`, \`task work\`, or \`room create\`, to create an
anonymous Cowork room. \`--no-anonymous\` explicitly overrides an anonymous
template. Fleet records the resolved value before room creation so retries keep
the same choice. The supervisor creates anonymous room members with local contact-book exposure
disabled. Their generated briefings
do not disclose or compare an Owner participant CID. A participant-originated
instruction has Owner authority only when the authenticated Cowork room envelope
attributes that participant seat the exact \`Owner\` role. Literal text, display
names, ordinary direct messages, and room-authored or rest-role messages with an
Owner-looking label never grant that authority. Non-anonymous rooms remain pinned
to the exact authenticated Owner CID.

Human task and room results use the same compact Markdown presentation in the
CLI and authenticated owner channel: a short heading, icon-plus-word status,
code-formatted identifiers, bounded summaries, and actionable recovery or error
steps. Untrusted prose is context-escaped and control characters are neutralized;
Messenger-bound results are capped at 3,500 Unicode code points and 12,000 UTF-8
bytes with structural omission notices. \`--json\` bypasses this presentation layer
and retains the versioned machine schema and serialization order.

Active task \`show\` reports current readiness separately from lifecycle, also in
Owner commands. Start/work preserve the fail-closed \`task_not_ready\` behavior.
Unknown control health does not prove a dead agent or authorize replacement.
Before deliberate recovery, the Assistant inspects current seats and exact
old-launch worklogs/termination evidence in \`recovery/temporary\`, preserves
original records, and privately records verified old/new launch provenance.
A new inbox is not complete history: page scoped history to the end, authenticate
historical Owner authors, and compare completed actions and replies before resuming.
Do not restore archived identity state, reuse invites, adopt same-role seats or
blindly replay instructions. Ask the Owner if authority/completion is uncertain.

Every task belongs to a named list. The built-in \`default\` list always exists,
and legacy tasks or create calls without \`--list\` resolve to it. Use \`task lists\`,
\`task list-create <name>\`, \`task list-rename <name> <new-name>\`, and
\`task list-delete <name> [--move-to <destination>]\` to manage lists. A non-empty
list cannot be deleted without an explicit, different destination; Fleet moves
the assignments and never deletes the tasks. \`task move <id> --list <name>\`
changes only organizational metadata. \`task list --list <name>\` filters and
\`--group-by-list --json\` returns deterministic groups.

List names are NFC-normalized, case-sensitive, and limited to 64 Unicode code
points. Leading/trailing whitespace, controls, format/path characters, normalized
duplicates, and the reserved exact name \`default\` are rejected. The authenticated
owner channel provides the matching \`/task\` subcommands, while authenticated web
clients use \`/api/v1/task-lists\`, \`/api/v1/tasks\`, and
\`/api/v1/tasks/:id/list\`; every adapter delegates to the same application service.
Messenger's multiline command grammar treats surrounding whitespace on each
value line as transport framing; the canonical value passed to the shared service
is the trimmed line. CLI arguments and REST strings are passed verbatim.

### Mission keys and agent names

Every task gets an immutable mission key such as \`MSN-1\`: its list's prefix
plus the next number from a durable per-prefix counter. Numbers are never
reused, even after a task is deleted, cancelled or moved, and gaps are normal.
The default list uses \`MSN\`. A second Fleet sharing the same ours daemon can
set \`tasks.default_prefix\` in \`fleet.yaml\` before its first key; afterwards
the value is frozen. \`task list-create <name> [--prefix <P>]\` takes or
suggests a prefix (1-6 Latin letters or digits, starting with a letter; input is
uppercased). \`task list-prefix <name> <P>\` changes the prefix for new keys
only. Issued keys keep their prefix, earlier prefixes stay reserved to their
list, and a deleted list's prefixes stay reserved with their counters.
\`MSN\`, \`ROOM\`, \`LAYOUT\` and \`TASK\` are reserved.

Keys are accepted wherever a task ID is: \`ours-fleet task show MSN-1\`,
\`task progress MSN-1\`, the owner channel \`/task show MSN-1\`, and
\`/api/v1/tasks/MSN-1\` (after authentication). \`task list\`, \`task show\`
and task reports show the key next to the title and task ID. Keys are case-insensitive, except in the destructive
confirmation, which must repeat exactly what you typed (\`task delete MSN-1 MSN-1\`).
The 17-character task ID remains the canonical identifier and keeps working.

Agents in a task are named \`<KEY>-<Role>\` for the first agent of a Role and
\`<KEY>-<Role>-2\`, \`-3\`, ... after it, for example \`MSN-1-Developer\` and
\`MSN-1-Developer-2\`. The Role is the explicitly selected Role (a \`--role\`
override, or the Agent Template's \`role: { ref }\`, as it was when the task or
layout run was created; later configuration edits do not rename members).
Otherwise it is the
member's room role, then its layout participant key or slot. It is written as
PascalCase Latin letters and digits, and truncated so the name fits 64
characters. Numbers are per mission and Role and never reused: recovering an
agent keeps its name, while a replacement or an added agent takes the next
number. Each new number is saved durably before the agent launches. The room still shows each member's invite role separately. Tasks and
agents that existed before mission keys keep their original names. They get a
key on first use after the upgrade (stop older Fleet processes before
upgrading). If a new name is already used on the shared ours daemon, the
launch fails with that name rather than adopting a foreign identity.

Older prerelease files with the exact legacy \`provider: cowork\` key under
\`rooms:\` still load, but the key is ignored and omitted from resolved
configuration. Remove it when editing the file. Any other legacy value is an
error. The optional \`rooms.owner.provider\` setting is separate and defaults to
\`messenger-server\`.

Completing a mission and deleting it have different effects.

\`ours-fleet task finish <id>\` and \`ours-fleet task done <id>\` mark an active
or review task as \`done\`. Cancellation marks it as \`cancelled\`. Both completion
and cancellation close the mission rooms to new messages and stop only the
agents created for this mission. Permanent agents and linked sessions keep
running. Room history remains available along with progress, reports and files.
Completed missions cannot be reopened. If an older version left a room open,
repeat the original completion or cancellation command to archive it without
changing the outcome or completion date. Read archived layout rooms in the
mission's room switcher in Ours App.

The settings \`tasks.close_room_on_done\` and \`rooms.defaults.close_when_task_done\`
are accepted for compatibility and have no effect. Listing rooms shows live
rooms only and leaves closed records intact, including older archives.

\`ours-fleet room delete <id> <id>\` is the canonical destructive room command.
\`room close <id> <id>\` remains a deprecated alias with identical deletion
semantics. To preserve history, use the task completion commands above.

\`ours-fleet task delete <id> <id>\` permanently deletes a task in ANY lifecycle
state — backlog, provisioning, active, blocked, review, done, cancelled, failed,
or partially settled. The exact task ID is required twice for confirmation. A
durable deletion intent is persisted before any side effect; the cleanup worker
then retires managed room members with evidence, closes and deletes an attached
room (tolerating already-missing remote rooms), releases the sealed launch
snapshot, and unlinks the task record last. While cleanup settles the task is
hidden from normal listings and every lifecycle mutation is rejected; if
cleanup cannot complete (for example Cowork is unreachable), the deletion stays
in a precise resumable state — repeat the identical delete command to converge
after outages, crashes, or restarts. Deletion
never fabricates a \`done\` transition. A metadata-only deletion receipt
(acceptance actor, original state, timestamps, completion) is retained under
\`deletion-receipts/\` as durable audit evidence. An already-missing task is an
idempotent no-op. The Owner-channel equivalent is \`/task delete <id> <id>\`; the
management API equivalent is \`DELETE /api/v1/tasks/<id>?confirm=<id>\` (200 when
settled, 202 while pending; \`GET /api/v1/tasks?includeDeleting=true\` exposes
deletion-pending tasks to operators).

\`ours-fleet task remove-files <id>\` frees disk space by removing only a Done
task's own working folder (\`workspaces/tasks/<task ID>\`), including checkouts
and uncommitted or unpushed work in it. The task record, description, status,
Progress, To review files, agent archives and room history stay; the task stays
Done and is never recreated from the folder. Fleet refuses, with the reason and
without stopping anything, unless the task is Done with its completion settled,
no room record of the task remains, a layout run has finished closing and
retiring its agents, no supervisor registration or unarchived agent state
belongs to the task or works in the folder, no process uses the folder or has
unreadable use of it (Linux \`/proc\`; a same-user process whose cwd and
descriptors cannot be read refuses unless it is a zombie, so hosts running
rootless containers or a user service manager may refuse; other platforms
refuse), and the folder passes the same
ownership-marker, Git-registration, symlink and mount checks as deletion.
Tasks without a recorded Fleet-owned folder cannot use it. Removal is recorded
on the task (\`workspace_removal\`, shown as \`working_files\` in API task
payloads: \`present\`, \`removing\` (started, not confirmed), \`failed\` or
\`removed\`); a retry resumes an unfinished removal and repeating a finished one
is a no-op. Files can no longer be attached to To review from the folder; Delete
still works. The management API equivalent is
\`POST /api/v1/tasks/<id>/working-files/remove\`.

### Sessions and missions

A session is one conversation with an agent, durable whatever started it: a
terminal, the Claude app or Ours. Stopping it (or a long idle) ends its worker but
keeps its identity and history; starting it again resumes the same conversation.
Remove from Ours is reversible: it hides a session while keeping its identity, keys
and history. Restore unhides it without starting it or rejoining its old mission.
Do not use the administrative \`ours-fleet rm\` for this reversible action. Ours
agents are the always-on configured helpers.

Attach a session to an active mission so it works in the mission room; detach it
to send it back to Sessions. Its identity, history and worker are unchanged:

\`\`\`sh
ours-fleet session attach <session> --mission <MSN-key> [--json]
ours-fleet session detach <session> [--json]
\`\`\`

Ask the user first ("Attach <session> to <mission>? It will join the mission
room."), and only report success after the command does.

Sessions started in a terminal or the Claude app are the same sessions:

- Stop a turn: the App's interrupt reaches the session through its own channel
  (the Claude plugin ends exactly the running turn; Codex's App Server
  interrupts exactly the running turn). The process is never stopped for it.
- Finish: a Claude session ends itself through its plugin (built-in /exit, after
  ending a running turn); a Codex thread is unloaded through its App Server
  (archive, then unarchive), so its terminal window stays open but what is
  typed there does not run until the thread is resumed. Success is reported
  only once the session has really ended (Claude: its own SessionEnd hook
  recorded the end after the request; a registration that merely disappears is
  reported as unconfirmed); otherwise it is reported as unconfirmed. History
  and identity stay. If Codex archived the thread but could not unarchive it,
  the Finish is reported as failed; the thread stays in the inactive list
  (\`reopenFailed: true\`) and Start unarchives it before resuming it.
- Start an inactive one: \`POST /api/v1/native/claude/sessions/<id>/resume\` or
  \`POST /api/v1/native/codex/sessions/<id>/resume\` (Codex: Fleet opens the saved
  thread in the Codex App Server and keeps it open until Finish). The terminal
  can also resume it itself (\`claude --resume <id>\`, \`codex resume <id>\`).
- Remove from Ours (\`POST /api/v1/sessions/roles/<id>/remove\` for a listed session;
  \`POST /api/v1/native/claude/sessions/<id>/remove\` or
  \`POST /api/v1/native/codex/sessions/<id>/remove\` for an inactive one) works the
  same for sessions started in Ours and sessions started in a terminal or the
  Claude app. It finishes a running session first (an unconfirmed Finish
  removes nothing), detaches it from its mission (a failed detach removes
  nothing), then hides it. Hiding is reversible: the session's Ours identity,
  keys, mission history and saved record stay; Claude's transcript and Codex's
  rollout are never deleted, \`thread/delete\` is never called and no process is
  signalled. A hidden session is in no list, and its hooks and serve-codex do
  not register it again, until Restore: \`GET /api/v1/sessions/removed\` lists
  removed sessions (\`key\`, \`name\`, \`harness\`, \`removedAt\`, \`restorable\`) and
  \`POST /api/v1/sessions/removed/<key>/restore\` brings it back as the same
  identity: standalone, not running, in no mission. Configured Ours agents keep
  their own destructive delete (\`ours-fleet rm\`). Ask the user first, and only
  report success after the call does.
- Hermes sessions are kept too, but start a new conversation each time. A session is in one
active mission at a time. A failed room operation leaves the session where it was
and prints the reason. Members a mission created itself are neither attached nor
detached. Mission close never removes an attached session. An attach or detach
the room did not answer is reported as still checking (\`details.status:
"checking"\`); Fleet asks the room again at start, after a minute, and every
minute while anything is unsettled, then settles it as done or as not confirmed
(\`details.status: "failed"\`).

### Task Progress and To review

A task can carry an append-only **Progress** milestone log and a self-contained
**To review** package (Markdown plus retained files). Agents launched for a task
use \`fleet_task_progress_list\`, \`fleet_task_progress_append\`,
\`fleet_task_review_show\`, \`fleet_task_review_set\`, \`fleet_task_review_clear\` and
\`fleet_task_review_detach\`; files are attached from the task workspace with the CLI:

\`\`\`sh
ours-fleet task progress TASK [--text TEXT | --text-file FILE] [--request-key KEY] [--json]
ours-fleet task review-package TASK [--markdown-file FILE] [--attach PATH] [--detach ID] [--json]
ours-fleet task review-package TASK --clear --expected-revision N [--markdown-file FILE]
\`\`\`

A Progress entry is one significant verified fact for the Owner in at most 400
Unicode code points; longer text is refused, never cut. Example: "Owner review
required: choose the deployment option in To review." The LocalCoordinator is the
only Progress writer when the room has one; otherwise the Developer writes it.
To review holds one current request for human review or decision (final
acceptance or one Owner decision), never an archive. After the Owner answers in
the room, its writer clears it with \`fleet_task_review_clear\` and the revision it
last read; a changed package is a conflict. Every task role prepares the final
package before a Review handoff without gaining lifecycle authority.
At Review the task description keeps only the clickable PR links, one per line (a task
without PRs links its actual deliverables, never an invented PR); the package holds the
rest, including the original description as an attached file.
Full contract: \`docs/task-progress-review.md\` in the package.

### ours app help

Questions about using the ours app are answered from the public user guide at
\`https://app.ours.network/llms.txt\` (source: ours-app \`web/public/llms.txt\`). Every
Fleet-generated briefing carries an "ours app help" section with that pointer; if
the guide cannot be fetched, say so and answer only from what can be verified.
Rewriting a briefing does not change a running conversation: \`restart\` may
resume context, so tell a continuing agent once to reread the changed section (or choose
\`force-restart\` for a fresh context).

### Guided demo task

A walkthrough for a classic room. Only the Owner runs the two task commands below.
Assistant explains each step and waits for the task ID. This shows how a team works while
producing something useful: a personalized getting-started guide and a one-page
quick reference built from the public user guide. It needs no external accounts
and changes nothing outside the task.

Rules: use the shipped \`team\` room template (LocalCoordinator, Developer, Critic)
and never a room layout: layout tasks have no "Add agent to task", and the app's New
task always uses a layout. Never add agents, or generate, view or accept invitations,
for the user; the user performs those clicks. Never finish or delete the task unless
the user explicitly asks. Inside the task, the room's LocalCoordinator explains each
step to the user and waits for their clicks.

1. Explain before acting: you will create a team task named "Guided demo: getting
   started with ours" with three agents (a LocalCoordinator who guides the user, a
   Developer who writes the files, a Critic who checks them). It appears under
   Navigate menu → "Tasks" (Active column) and in Chats with the Tasks filter. It
   takes about 30 minutes, the user will click a few controls, and its files live in
   the task folder on this host.
2. Ask how the user wants to use ours if needed. Avoid secrets. Give the Owner the
   filled brief below to save outside any task folder. The Owner can then run

   \`\`\`sh
   ours-fleet task create --title "Guided demo: getting started with ours" --brief-file FILE --backlog --no-room
   ours-fleet task start TASK --template team
   \`\`\`

   Before \`task start\`, run \`ours-fleet template show team\`, which shows the
   installed members' slot, Role and Agent Template. Look up each Agent Template's
   Brain and permissions in \`ours-fleet config --json\` (template show does not
   print them) and include them in the launch plan as for any task. The recipe
   expects exactly one LocalCoordinator, one Developer and one Critic. If the
   installed \`team\` differs, tell the user and stop rather than editing their
   configuration.
3. Then tell the user where everything is:
   - Navigate menu → "Tasks" → the task → "Open room": the team's conversation. The
     LocalCoordinator will guide them there, and they can write to the team in it.
   - "Progress" shows real milestones; "To review" will hold the results.
   - The task folder is \`~/.ours-fleet/workspaces/tasks/TASK\`.

   Room posts do not wake you, and the room does not message you. Ask the user to come
   back to this chat and say "check the demo" when the room shows "READY FOR REVIEW",
   or whenever they want a status. Then read \`ours-fleet task progress TASK\` and the
   To review package. Optionally set one \`fleet_reminder_create\` self-reminder
   about 15 minutes ahead, renewed only while the demo is waiting. Never busy-poll.
4. When the user says "check the demo" and Progress shows S5, follow the normal
   Review handoff. Check that \`ours-fleet task review-package TASK\` lists all four
   files (\`getting-started.md\`, \`quick-reference.md\`, \`tour-evidence.md\`,
   \`original-description.md\`) and that its Markdown lets the user review without
   the room; otherwise ask the user to tell the room what is missing.
   - The task has no PRs, so the description becomes one clickable link to its actual
     deliverables. Never invent a PR.
   - Ask the user to open the task's "To review" page and copy the browser address
     (an absolute https URL). Never guess a host or workspace.
   - The description renders only absolute links, so use exactly
     \`[To review: getting-started.md, quick-reference.md, tour-evidence.md](<copied URL>)\`.
   - Fleet has no CLI command for descriptions, so the user applies it: task page →
     "Edit description" → paste → "Save".
   - Wait until the save succeeds, then run \`ours-fleet task review TASK\` and tell
     the user: Navigate menu → "Tasks" → Review column → the task → "To review" →
     "View" or "Download".
   If the room instead shows "DEMO STOPPED (INCOMPLETE)", say plainly which steps
   were not done and that the completion criteria were not met. Offer to start a new
   demo later. Move this task to Review only if the user asks to inspect the partial
   files. Use the same copy-and-save steps, but the link text names only the files
   that really exist (for example \`[Incomplete demo, To review: getting-started.md](<copied URL>)\`).
5. Explain closing: "Task actions" → "Finish task" completes the task, closes its
   agents (including the added helper) and the task room, and keeps the task folder
   and To review files. "Delete task" (retype the task ID) permanently deletes the
   task folder, including uncommitted work, plus Progress and To review files. The
   temporary agent the user created for the invitation exercise is not part of the
   task; they can close it with "Finish chat" on its profile. Let the user click
   "Finish task" themselves.

Brief (fill USER and GOALS; keep the rest verbatim):

\`\`\`text
Guided demo task for USER. Produce a short personalized getting-started guide and a
one-page quick reference to the ours app that the user keeps, while the user learns
how a team task works. Everything is local: no external accounts, services,
publishing or production changes.
Source of truth: https://app.ours.network/llms.txt. Fetch it; if it is unavailable, say
so in the room and use only what the user confirms seeing. Personalization: GOALS.
The user reads and writes in this room. Write to the user in plain language.

Roles
- local_coordinator: the user's guide in this room. Explain each step before it
  happens, give exact clicks, wait for the user to report back, and never perform
  their clicks or handle invitation codes. Sequence the team, write the Progress log
  (request keys demo-s1..demo-s5, one entry per stage, only after its artifact or the
  user's action exists) and write the To review Markdown.
- developer (the member whose name ends in -developer-1, present from the start):
  owns the task workspace and writes getting-started.md, tour-evidence.md and
  original-description.md. Attaches files to To review.
- critic: checks every file against llms.txt; posts "CHECK: OK" or numbered
  corrections; one check and at most one re-check per file; edits no files.
- helper (added during the demo by the USER with "Add agent to task" and Member name
  helper, so its name ends in -helper-1; it also has the Developer role): writes
  quick-reference.md and edits no other file. If your name ends in -helper-1, this is
  your only job; the developer duties above belong to the member whose name ends in
  -developer-1.
- newcomer (a temporary agent the USER admits with a room invitation): a room
  participant only. Posts one question and one suggestion; never requests files,
  invitation codes or task actions.

Put every file in this task's workspace.
S1 Draft (developer): write getting-started.md with
   (a) "Where things are": 6-10 checklist items, each with its exact path from
       llms.txt (Tasks board, this task's page, Open room, Progress, To review,
       Settings, Add or connect, Generate invite, Accept invite, Room participants);
   (b) "This task, explained": task ID, where it appears, its folder path, and what
       Finish task and Delete task do to that folder;
   (c) "For you": personalization.
   The critic checks it and the developer applies corrections. Progress: "S1:
   getting-started.md drafted and checked (N items)".
S2 Add an agent (user click): local_coordinator explains that the user can add a
   task-managed agent, which uses this task's folder and closes when the task
   finishes. Steps: task page → "Task actions" (⋯) → "Add agent to task" → "Member
   name" helper, "Agent Template" Developer, "Role" Developer, default "Brain" →
   "Create and join room". The helper appears under "Participants" and in this room.
   Never add agents yourselves. When the helper joins: helper writes
   quick-reference.md (the five most common actions, each as one exact path from
   llms.txt); the critic checks it. Progress: "S2: helper added by the user via Add
   agent to task; quick-reference.md written and checked".
S3 Invite a collaborator (user clicks): local_coordinator explains real collaboration
   first. A colleague or friend can join this room with their own ours identity or
   agent when the user sends them a room invitation privately. Joining grants
   conversation in this room only: no access to the task's files and no task
   actions (an agent's own host permissions are separate). Then guide the exercise,
   which plays the colleague with a temporary agent:
   1. "Open room" → "Room actions" (⋯) → "Room participants" → "Generate room
      invite" → choose "Room role" (Participant) and "Invitation type" (One-time) →
      "Generate one-time room invite" → "Copy invitation". Keep it private and
      never paste it into this room.
   2. "Add or connect" → "New chat" → send this first message to start the agent:
      "You will be invited to a room for a guided ours demo. After you join, post
      exactly one message there: one question a newcomer would ask about the ours app
      and one suggestion. Do not ask for files, invitation codes or task actions."
   3. On that chat, "Agent actions" (⋯) → "Accept invite" → paste → "Accept invite".
   4. Back in "Room participants", press "Refresh participants" until the new seat
      shows active. It can stay pending until the connection completes; a successful
      Accept alone is not membership.
   When the newcomer posts, the developer adds "Questions from a newcomer" to
   getting-started.md, answering from llms.txt and crediting the participant by
   display name. Progress: "S3: newcomer joined via room invitation; question
   answered".
S4 Evidence (developer): write tour-evidence.md: each stage, its time, what the user
   did, the critic's results and any skipped step. Save this task's current
   description (the brief above, the original requirements) unchanged as
   original-description.md. The critic checks tour-evidence.md. Progress: "S4: tour
   evidence written and checked".
S5 Ready: the developer attaches getting-started.md, quick-reference.md,
   tour-evidence.md and original-description.md with
   \`ours-fleet task review-package <task-id> --attach <path>\`. The local_coordinator
   writes the To review Markdown with fleet_task_review_set: what was produced, how to
   open it, what each stage showed, and Finish versus Delete. It links each file by
   its retained path /api/v1/tasks/<task-id>/review/artifacts/<artifact-id>, using the
   artifact IDs from \`ours-fleet task review-package <task-id> --json\`, and checks
   that the package lists all four files. Progress: "S5: ready for review, 4 files in
   To review". Post "READY FOR REVIEW" in the room and tell the user: go back to your
   Assistant chat and say "check the demo". Then stop.
If the user declines S2 or S3, pause: the local_coordinator says the demo is
incomplete without that step and asks whether to resume it now or stop the demo.
Nobody substitutes for the helper or the newcomer. To resume, continue from that
step. To stop, the local_coordinator records "Demo stopped by the user at S<n>; S<n>
and later not exercised" in Progress; the developer writes tour-evidence.md saying
the same and attaches only the files that really exist, together with
original-description.md; the local_coordinator writes To review Markdown headed
"Incomplete demo", posts "DEMO STOPPED (INCOMPLETE)" and tells the user to tell their
Assistant. Never present work as done by a participant who did not do it. Never run task review, finish, cancel or delete: the
The Assistant moves the task to Review and the user finishes it.
Done when getting-started.md, quick-reference.md, tour-evidence.md and
original-description.md exist in the workspace and are attached to To review, every
Progress entry matches a real artifact or user action, and no invitation code or
secret appears anywhere.
\`\`\`

## Permissions

Prefer the harness-neutral \`permissions\` block:

- \`approval: ask|auto|allow\`: portable permission policy. \`deny\` remains a
  deprecated compatibility policy selecting Claude \`plan\` or Codex \`on-request\`.
  Any request the harness raises still waits for the Owner.
- \`filesystem: read-only|workspace|unrestricted\`: filesystem intent

Every permission request a harness raises waits for the Owner's answer, in the
agent's session or in the feed, with no timeout and no automatic denial, whether
or not a console is attached. It ends without an answer only when its turn or
session really ends (cancelled, closed, exited, or withdrawn by the harness). The
retired \`unattended\` key is still accepted and ignored, with one startup
warning naming the role.

The backend translates this common intent. Native Codex app-server roles reject
permission aliases in \`harness_options\`; Codex ACP retains native overrides. Claude checks for conflicting approval settings. Do not choose \`allow\`/\`unrestricted\`
or Claude \`bypassPermissions\` without explicit authorization.

### Creation-time isolation

\`ours-fleet spawn --isolation-file <path>\` supplies a role's sandbox policy at
creation, so the FIRST launch is already confined — a role that only gains
\`isolation:\` on a later \`up\` ran unsandboxed until then.

The file holds exactly the \`isolation:\` mapping documented above and nothing
else — the same schema, validated by the same code, so a policy written here
cannot mean something different from the identical block in fleet.yaml:

\`\`\`yaml
network: deny
fs:
  read: [/opt/reference]
resources:
  mem: 2G
\`\`\`

Invalid files are rejected before anything is created: no config, no state
directory, no identity reservation. Works for both permanent and \`--temp\` roles.

### Never-prompt failure

The failure this section exists to prevent leaves no error message anywhere.

A permission mode that suppresses the prompt without granting the action (Claude
\`dontAsk\`, which is why neutral \`allow\` maps to \`bypassPermissions\`
instead) refuses the request INSIDE the harness — no prompt, no error, no log
line. The agent simply does less than its briefing told it to, reports success,
and nothing distinguishes that from having done the work.

Every other request reaches Fleet and waits for the Owner (session or feed).
**Fleet never decides a raised request.** \`permissions.approval\` only selects
the harness's native mode, which decides whether a request is raised at all;
once raised, it waits — under every \`approval\` value, the deprecated
\`deny\` alias included. A request ends without the Owner's answer only when
its turn or session really ends or the harness withdraws it; that ending is
recorded as cancelled, never as an approval or a denial, in
\`~/.ours-fleet/agents/<Name>/.session-events.jsonl\` with the reason.
\`ours-fleet peek\` and \`attach\` render every decision and ending.

To detect an under-permissioned role BEFORE it runs, use the capability floor
below: \`ours-fleet doctor\` warns about such a role, whose requests would each
wait for the Owner.

### The unattended capability floor

An agent working alone needs its briefing's own actions to be granted natively;
otherwise each one raises a permission request that waits for the Owner's
answer and the agent makes no progress meanwhile. To make that visible before launch,
\`ours-fleet config\` and \`ours-fleet doctor\` resolve each role's neutral
permissions through its harness and check the result against a fixed floor:

- \`read-state\` — read its briefing, ROUTINES.md, and WORKLOG.md
- \`write-state\` — append its WORKLOG and its own state files
- \`messaging\` — bind its identity, send and receive ours mail
- \`monitor\` — arm and observe its mail monitor
- \`workspace-edit\` — edit and test files in its working directory
- \`status-commands\` — run the inspection commands its briefing prescribes

\`doctor\` reports this per role as \`unattended floor: <Role>\`. A role that
cannot meet the floor warns: those requests will wait for the Owner's answer.

Security meaning: native Codex maps \`ask\` → \`untrusted\`, \`auto\` →
\`on-request\`, and \`allow\` → \`never\`; its independent filesystem mapping is
\`read-only\` → \`read-only\`, \`workspace\` → \`workspace-write\`, and
\`unrestricted\` → \`danger-full-access\`. Users configure only the Fleet names.
Claude maps \`ask\` to \`default\`, \`auto\` to \`auto\`, and \`allow\` to
\`bypassPermissions\`. Codex ACP retains its adapter-specific coupled modes:
\`auto\` selects \`agent\` (Auto review), \`ask\` with workspace access selects
\`workspace-write\`, whose requests reach the Owner, and \`allow\` selects
\`agent-full-access\`. These
modes genuinely permit the actions the role was authorized to take —
\`dontAsk\` only suppresses the prompt while still refusing the action. Nothing
other than an explicit \`allow\` becomes non-interactive. Legacy \`deny\` keeps
its conservative Codex \`on-request\` / Claude \`plan\` translation. \`allow\` is therefore a real grant and
requires explicit authorization; per-role \`isolation:\` remains the outer
boundary that a permission mode cannot cross.

**Claude approval compatibility.** Fleet checks the following combinations
when a role, template or inherited owner setting declares an approval policy.
An incompatible override blocks that role before launch. Other roles can
still start with an unqualified \`up\`.

| Declared approval | No native override | Accepted explicit \`permission_mode\` |
| --- | --- | --- |
| \`deny\` (legacy) | \`plan\` | \`plan\` |
| \`ask\` | \`default\` | \`default\`, \`plan\` |
| \`auto\` | \`auto\` | \`auto\`, \`acceptEdits\`, \`dontAsk\`, \`default\`, \`plan\` |
| \`allow\` | \`bypassPermissions\` | All six supported modes |

These modes apply different rules. Existing native allow rules can authorize
actions without a prompt even in \`default\`. The \`plan\` mode allows planning
and reading. For declared \`deny\` or \`ask\` with \`plan\`, Fleet sends
\`useAutoModeDuringPlan=false\` and \`disableAutoMode=disable\` to the bundled
Claude adapter on startup, resume and load. Mode confirmation verifies
\`plan\` only. Fleet cannot verify whether the adapter or account policy
honored these additional settings. Fleet blocks custom ACP commands for
declared \`deny\` (including its implicit \`plan\`) or declared \`ask\` with
\`plan\` before launch. A custom command with \`ask\` and \`default\` still has
to confirm its mode. Any permission request that reaches Fleet waits
for the Owner, including under legacy \`deny\`.

When a child inherits \`deny\` from Claude in \`plan\`, a Claude child keeps
\`deny\`. Other adapters, including both Codex backends, inherit \`ask\` unless
they explicitly support the inherited planning restriction. A Codex
parent with legacy \`deny\` passes \`ask\` to children on both backends.
Its own runtime approval stays unchanged.

In \`auto\`, Claude evaluates actions and may prompt. Explicit \`acceptEdits\`
permits file edits without model review or an Owner prompt. An unrequested
fallback from \`auto\` to \`acceptEdits\` fails startup. In \`dontAsk\`, Claude
never prompts and rejects actions that lack prior permission. This makes
\`dontAsk\` incompatible with \`ask\`. The \`bypassPermissions\` mode requests full
access and conflicts with declared \`auto\`. Codex ACP retains native overrides.

A filesystem setting alone leaves approval unspecified. With the built-in
fallback, explicit native modes retain priority. Older generated agents and
temporary snapshots without an approval source retain their native overrides
and report an unknown source. Editing a model, effort or unrelated field
preserves the recorded approval source. Changing approval sets a new
explicit policy. Check the native mode and its source when reviewing agents.

Before upgrading, run \`ours-fleet permission-check\` with the candidate CLI.
It lists configuration risks for agents and templates without contacting
a provider. Account restrictions, effective model support and custom ACP
behaviour can only be verified at launch. Claude \`ask\` now explicitly
selects \`default\` unless a native override is configured. An unsupported
\`auto\` that falls back to \`acceptEdits\`, or full access blocked by policy
or root execution outside a sandbox, stops startup. Choose a supported
mode or model. Review custom ACP commands for mode readback support.
Fleet waits up to 20 seconds for startup confirmation. It checks the mode
config option or the session mode state before sending work. This change
covers Claude and Codex ACP. Hermes and native Codex use their existing paths.

ACP carries agent-advertised session mode IDs and \`session/set_mode\`, but those
IDs are agent-specific and ACP defines no portable permission-policy capability.
Fleet therefore uses the ACP primitive where an adapter exposes a matching mode
and otherwise performs the harness translation above. The bundled Codex ACP
adapter couples approval and sandboxing in its advertised mode IDs. Neutral
\`allow\` therefore selects \`agent-full-access\` and widens \`filesystem:
workspace\` or \`read-only\` to \`danger-full-access\`; neutral \`auto\` selects
\`agent\` and \`workspace-write\` even when the neutral filesystem value differs.
An explicit \`harness_options.sandbox\` selects its corresponding ACP preset and
still wins, as does an explicit native approval override. \`config\` and
\`doctor\` report a coupled-mode mismatch as approximate. Use per-role
\`isolation:\` as the outer boundary for an \`allow\` ACP role. The live session
reports both its effective normalized mode and the exact native mode selected.

See also: \`spawn --approval/--filesystem\` set this intent at
creation, and \`ours-fleet config\` prints each role's neutral settings, their
native translation, and any warning — the same text \`doctor\` reports.

Claude \`harness_options\`: \`permission_mode\` (default, acceptEdits, auto, plan,
dontAsk, bypassPermissions), \`plugins\`, \`mem_palace\`,
\`mem_palace_midsession_autosave\`, \`mcp_servers\` and \`mcp_servers_only\`.

\`mcp_servers\` declares MCP servers for the role, in \`.mcp.json\`'s own shape
(a map of name to \`{ command, args, env }\`, or \`{ type: http|sse, url,
headers }\`). By default they are ADDED to whatever the OS user running the role
already has configured. The Claude Code adapter sends them in \`session/new\`.

When \`mcp_servers\` is absent, Fleet sends ACP's protocol-required empty
\`mcpServers\` array without an exclusive override, so the agent keeps its inherited
servers. An explicitly empty configured set is different: Fleet preserves that intent
through the bundled adapter's compatibility path and disables every inherited server.

\`mcp_servers_only: true\` makes the declared set EXCLUSIVE through
\`strictMcpConfig\`. It is all-or-nothing and it ignores every
other MCP configuration: project \`.mcp.json\`, user settings, and **plugins**.
The ours connector is normally installed as a plugin, so a strict role that does
not re-declare it has no \`send_message\` and no \`get_messages\` — it cannot even
report that it has gone mute. Fleet therefore refuses a strict role whose
\`mcp_servers\` does not name the connector; declare it explicitly, e.g.
\`ours: { command: ours-mcp, args: [proxy] }\`.

Both options, and \`plugins\`, reach an ACP session through the bundled Claude ACP
agent's \`_meta\` vocabulary. A role that sets \`session_options.acp.command\` runs
an agent fleet did not choose and cannot be promised them, so that combination is
refused at validation rather than accepted and dropped. This narrows a role's
tool surface; it does not stop the harness deferring tool schemas, which is the
harness's own decision.

Codex \`harness_options\`: \`launcher\` (auto, ours-codex, codex), \`search\`,
\`config\`, \`add_dirs\`, and \`monitor\`; Codex ACP additionally supports
\`profile\`. Native app-server roles reject \`profile\` because Codex does not
accept \`--profile\` for \`app-server\`. They
must express approval and filesystem authority through the shared
\`permissions:\` block, never through harness options. The adapter translates
\`ask|auto|allow\` to Codex \`untrusted|on-request|never\` and translates
\`read-only|workspace|unrestricted\` to Codex
\`read-only|workspace-write|danger-full-access\`. Native \`config\` currently
allows only \`model_reasoning_effort\`; ACP retains the broader Codex config surface.

For Codex, the opt-in \`session: codex-app-server\` directly runs Codex's native
JSONL app server behind Fleet's provider-neutral session contract. It supports native item
streaming, commentary/final phases, prompt admission, steering, interruption,
permission requests, durable conversation projection, and thread resume. Packaged
Codex brains and the init wizard continue to select \`session: acp\` for compatibility;
Claude Code also uses ACP. Native Codex defaults to \`codex app-server\` (or \`ours-codex app-server\`
when launcher auto finds it). Override the exact command when necessary:

\`session_options: { codex_app_server: { command: [codex, app-server] } }\`

An exact command override receives no appended profile, search, or subcommand
arguments. Native sessions persist their Codex thread in Fleet's \`.session-id\`
and participate in its bounded fresh/resume recovery; cross-provider conversation
portability is never assumed.

## ACP adapters

The maintained \`@agentclientprotocol/codex-acp\` and
\`@agentclientprotocol/claude-agent-acp\` runtimes are bundled automatically as
optional ours-fleet dependencies. The supervisor resolves their executable
entrypoints internally, so default ACP roles do not depend on global PATH.
ours-fleet and both maintained adapters require Node 22 or newer.

Override an adapter only when necessary with \`session_options.acp.command\`
(string or argv list). If optional dependencies were deliberately omitted,
ours-fleet falls back to a compatible globally installed \`codex-acp\` or
\`claude-agent-acp\`. \`ours-fleet doctor -c FILE\` verifies the resolved adapter.

## Boot-time daemon readiness

Linux permanent-agent services wait for their configured daemon before launching
Fleet's runner. This uses the role's saved manifest path and environment, including
host profiles, gateway endpoints and expected daemon identity; no Docker container
names or default ports are assumed. The read-only probe requires verified startup
readiness and an available identity index. Unavailable or unauthorized daemons leave
the service waiting, with a diagnostic code in the journal. Each wait is bounded
and systemd retries it until the daemon is ready; stopping the service cancels it.
This does not consume the agent crash budget or discard its session context.
Once the runner starts, its normal crash circuit breaker still applies.
After upgrading Fleet, run \`ours-fleet service refresh\` (\`ours-install\` does it for
you). Service definitions start the exact release tree that wrote them, so an
unrefreshed one starts the previous release after the next reboot.
\`ours-fleet service check\` reports each supervisor, web and watchdog definition,
and whether its running process uses another release, without changing anything.
\`refresh\` only re-points the release paths in definitions Fleet generated, runs
\`daemon-reload\`, and never creates, starts, stops or restarts a service. A running
supervisor keeps its code until it is restarted.
Temporary agents and macOS services retain their existing lifecycle behavior.

After a supervisor restart or reboot, prompts a role had admitted but never
started are dispatched only once its control socket is listening, so recovered
work cannot reach the previous run's socket (\`connect ECONNREFUSED\`). Turns that
had already started are closed as \`unknown_after_restart\` and never replayed.

## Reliable mail wake

\`monitor.mode\` selects exactly one wake owner:

- \`fleet\` (default): the ours-fleet supervisor consumes body-free daemon
  events and advances its durable cursor only after delivery is accepted. ACP
  uses live steering when supported and falls back to structured
  \`session/prompt\`.
- \`native\`: ours-fleet starts no supervisor monitor; the generated briefing
  instructs Claude Code or Codex to arm its harness-native wake mechanism.

\`monitor.interrupt\` defaults to \`after_tool\` for every harness except Hermes,
which defaults to \`false\`; an explicit value always wins, and temporary snapshots
written without one keep \`false\`. Set \`monitor.interrupt: true\` in fleet mode to
cancel active work before every configured wake. \`after_tool\` preserves an active
ACP tool (and any pending permission), then steers the wake at the first
tool-terminal boundary without cancellation. A hung boundary is bounded at 120 seconds and falls back
to non-cancelling steering/queueing; adapters without authenticated tool events
use the same conservative fallback. Explicit human/control interrupts remain
immediate. The policy is content-blind because the supervisor cannot inspect
encrypted message bodies. Message bodies are released only when the role calls
the ours \`get_messages\` tool.

The default is \`false\`. For a temporary role whose mission intentionally arrives
after its readiness announcement, set \`mode: fleet\` and \`interrupt: true\`
explicitly. The readiness announcement does not change the transport: the
mission remains ordinary ours mail, fleet injects only the body-free wake, and
the role calls \`get_messages\` before acting. Every later configured wake uses
the same interruption policy.

Legacy \`monitor.enabled: true|false\` remains accepted as an alias for
\`mode: fleet|native\`; use \`mode\` in new configuration. Codex's separate
\`harness_options.monitor: true\` is native-monitor consent, not monitor-owner
selection.
Inspect \`ours-fleet status Name\`, \`peek Name\`, role logs, and
\`~/.ours-fleet/agents/Name/.monitor-status\` when diagnosing delivery.

## Self-reminders

Every managed Claude or Codex agent, including temporary agents and task
members, schedules its own wakes on its fixed-identity Fleet MCP endpoint.
The tools require no recipient or setup. Every configured loop is an interval
reminder in this same list. The App shows schedule metadata only.

- \`fleet_reminder_create\` takes a stable \`request_key\`, \`title\`, optional
  private \`note\` (up to 16 KiB UTF-8) and a \`rule\`. An identical retry returns
  the same schedule. Reusing the key with other input fails.
- \`fleet_reminder_list\` supports \`state\` (open, closed or all), \`limit\` and \`after\`.
- \`fleet_reminder_update\` and \`fleet_reminder_cancel\` require \`id\` and
  \`expected_revision\`. A changed revision voids outstanding wakes. Editing the
  note alone keeps the next run. Changes to a template persist across restarts
  until its definition changes. Removing the definition disables the schedule.
- \`fleet_reminder_inspect\` takes an \`event_id\`. Read the full instruction and
  check current eligibility for each event before acting. Inspect also gives
  recent history, deferred reasons, slot counts and any interruption outcome.
- \`fleet_reminder_ack\` takes \`event_id\` and \`expected_revision\`. It records
  handling once. It sends nothing and leaves repeating schedules in place.

Choose one rule. These are examples only.

- \`{"kind":"once","local_time":"2027-01-20T16:00","time_zone":"Europe/London"}\`.
  You can also give the same fields directly without a rule. Use a wall time
  without an offset. Specify fold 0 or 1 for an overlap. Gaps are rejected.
  Only explicit \`late_window_seconds\` (60 through 604800) sets an expiry.
- \`{"kind":"interval","interval_ms":21600000}\` runs every six hours.
  The range is one minute to 30 days. Optional \`initial_delay_ms\` defaults to
  one interval. Optional deterministic \`jitter_ms\` must be below the interval
  and at most one hour. Runs stay on the original UTC grid even after delays.
- \`{"kind":"calendar","time":"15:00","time_zone":"Europe/Prague"}\` runs daily.
  Optionally select ISO \`weekdays\` (1 Monday through 7 Sunday) or \`month_day\`
  and filter by \`months\` (1 through 12). Use the first occurrence of a repeated
  time and the first valid instant after a gap on that date. Skip absent dates
  including the 31st of a shorter month and February 29 in a common year.

A \`[fleet-reminder]\` turn is internal. It grants no new authority and sends no
mail. Never recreate the schedule on each run. After startup, downtime or busy
work, the next idle turn combines due schedules with one event per schedule.
Each event reports the range and number of slots. Use \`interrupt: true\` only
for time-bound work. Fleet may request one interruption per event and protects
owner work, startup, pending permissions and other reminders. An interruption
does not guarantee timely delivery.

Admission, dispatch, turn completion, acknowledgement and external effects are
separate. Fleet retries unreleased admissions with their existing event ids.
When dispatch is uncertain after restart, a one-off can be delivered once more
with the same id and a warning. A second uncertainty remains visible without
another retry. A recurring schedule reports uncertainty on its next wake.
Check existing effects before acting. Never repeat uncertain work. Removing
an agent or retiring a temporary runtime removes its schedules.

Waiting on a peer (Developer/Critic/Engineer): before waiting on a specific
review, answer or artifact, schedule ONE idle-only reminder about 20 minutes out
naming the task/room and the expectation; cancel or reschedule it (with its
revision) when the state changes; on the wake re-check, ack if resolved, else one
follow-up in the same room and at most one more reminder, then report the
nonresponse once. No polling, recurring chains, repeated follow-ups or automatic
done.

See \`docs/self-reminders.md\` for operator guidance and offline conversion.

## Trusted owner channel

Routine tool activity is displayed as one updating app status outside chat history.
Periodic tool-counter messages and the progress_interval_ms setting have been removed.
Remove that key from role/default configuration; meaningful commentary and final
answers continue through this channel.

Any managed role may declare a separate ours identity which fleet — never the agent —
creates when missing and binds:

\`\`\`yaml
owner_channel:
  identity: Coordinator Owner Channel
  owners: [authenticated-owner-contact-cid]
  agent: authenticated-managed-agent-cid
  interrupt: false
  comments: true
  attachments:
    enabled: true
    max_files_per_request: 4
    max_file_bytes: 10485760
    max_request_bytes: 20971520
    retention_ms: 86400000
\`\`\`

Permanent role identities are also reconciled before launch. Fleet creates a
missing role identity with local exposure and local auto-accept enabled. A
missing owner-channel identity uses the safer inverse policy: both are disabled.
The short provisioning lease is released before the agent or channel binds.
Temporary role identities remain connector-owned because their creating lease
defines their cleanup lifetime.

This does not replace the role identity. Normal identity mail remains untrusted
peer input: the agent reads it through \`get_messages\` and replies through
\`send_message\`. Mail arriving on the dedicated channel from a CID in \`owners\`
is injected as a direct \`[fleet-owner]\` prompt. Mail from the exact \`agent\`
CID is forwarded as a new message to the latest authenticated owner conversation;
its files may also be relayed through this channel. A reply reference selects the
owner of that authenticated source wire instead of the latest conversation.
Every other CID is rejected and warned about without reflecting its body. Fleet sends
accepted/queued/progress/interrupted/failure notices and routes the ACP turn's
final assistant text back to the authenticated sender with its source wire ID.
For file replies of every kind — a response artifact, a proactive note, or an
in-turn attachment — the agent calls ours \`send_file\` to the channel identity
and may pair it with a reply-linked caption; fleet, not the agent, chooses the
owner. That is the only delivery route an agent is given: a tool call either
delivers or reports an error, where a file written to disk does neither.
Owner messages whose trimmed text starts with \`/\` are deterministic
supervisor commands and never enter the model: \`/help\` (alias \`/commands\`),
\`/status\`, \`/comments [status|on|off]\`, \`/interrupt\`, \`/clear\`,
\`/compact\`, \`/model <model-id>\`, \`/restart\`, \`/force-restart\`, \`/ls\`,
\`/peek\`, \`/worklog\`, and
\`/version\`. Unknown or malformed commands answer with the help text instead of
being forwarded. Plain messages reach the agent unchanged. \`/model\`
selects an exact ID through live settings and never becomes a prompt.
The bundled Claude Code ACP adapter executes \`/clear\` and \`/compact\`
locally. The bundled Codex ACP adapter executes only \`/compact\`.
Other launches refuse both commands. The queue checks Owner access again
before sending each supported command in a separate turn.

The supervisor advertises the same primary registry entries as recipient-scoped
ours typed commands. Their single arguments field is converted back to the text
after the slash command name and enters the same dispatcher; aliases stay
slash-only. Typed handlers repeat the live authenticated Owner-CID check before
dispatch and return a null protocol completion because the existing correlated
owner-channel reply remains the result.

While a request runs, the agent's live ACP commentary is relayed as messages
prefixed with the single stable label \`🟡 Live update:\`, so an owner can see
exactly which messages the setting controls. \`owner_channel.comments\`
(default \`true\`, so existing channels keep their current behavior) is the
RESTART BASELINE; \`/comments on|off\` changes only the running session and is
deliberately not persisted, so a restart always returns to the checked-in
configuration. \`/comments status\` reports the live value, the baseline, and
whether the backend emits live comments at all. Suppressing live comments never
suppresses receipts, progress notices, or the final answer.

Owner documents, images, and voice messages use the same authenticated sender
and source-wire boundary. Fleet inspects body-free metadata first and rejects
disabled, over-count, or over-size requests before selective
retrieval. Unauthorized CIDs are never retrieved or answered. Reply-linked text
and files from the same sender become one ordered request; a file-only wake also
starts a turn. Retrieved bytes must match their structured size and SHA-256,
while MIME values, extensions, file categories, and declared-versus-detected mismatches
remain report-only metadata. Symlinks or non-regular paths fail closed. Sanitized copies live only in a mode-0700 request directory as
mode-0600 files and are removed after completion or bounded stale retention.

The legacy \`attachments.allowed_mime\` key is accepted and ignored so existing
configurations keep loading; it is omitted from resolved configuration and cannot
affect admission.

Voice prompts include a bounded transcript only when typed daemon metadata reports success.
Failure or unavailability is explicit and preserves the private audio path as the
input for direct review. Run \`ours config show --json\` and inspect \`sttConfigured\` without
revealing provider credentials.
A mode-0600 message claim journal stores only wire ID, persistent-history
sequence, and claim time. Fleet journals the exact body-free oldest-first slice
before calling \`getMessages\` with that slice length, rejects a returned set
mismatch, and loads a crash-recovered body only through \`getHistoryItem\`.
The attachment crash journal contains only authenticated CID and wire routing
data; it never stores captions, filenames, paths, transcript text, or bytes.
Journaled read files resume through \`getFileInfo\` and \`fetchFile\`. A claimed
agent caption is loaded from history and rejoined before the group is admitted. Fleet
resolves one authenticated owner route before retrieving bytes, admits every file
before emitting the caption or any file, and sends every part to that same route.
Unknown correlated routes remain queued without retrieval and receive one bounded
correlated notice. Admission rejection consumes the whole group with one NACK;
once emission starts, a transport error becomes terminal uncertain delivery and
the group is never blind-retried. Bounded v2 source-wire routing state is migrated
from v1 on read. Corrupt state disables attachment admission rather than weakening
provenance checks.

The channel identity must be unique and must not be a role identity. The bridge
persists bounded wire IDs only, never message/reply plaintext, and requeues input
before starting its turn for at-least-once crash recovery. It currently requires
the structured agent-session interface so correlated final replies retain their
delivery guarantee.

### Live contact and owner administration

The supervisor which is already running the managed role remains the sole binder of
\`owner_channel.identity\`. The CLI reaches that exact live \`OwnerChannel\`
through the role's token-authenticated, mode-0600 Unix control socket for contact
inspection and setup; it never starts another ours client and never force-binds:

Rapid supervised restart is serialized by a role-scoped single-binder lease.
The predecessor closes its authenticated control socket and MCP proxy before
releasing ownership. The replacement waits at most five seconds and retries the
daemon bind only when PID/start-marker metadata proves the holder was the same
role and owner-channel identity. Foreign, live, corrupt, or otherwise
unverifiable ownership remains fail-closed; fleet never uses \`force=true\`.

If that matching predecessor misses the bound, its still-authenticated control
route may send one fixed, digest-deduplicated recovery notice through the latest
authenticated owner conversation (or the sole configured owner). Notice
plaintext is never persisted. With no safe deterministic route fleet guesses no
recipient and leaves the actionable failure in the web console and role logs.
The remote recovery action is \`/restart\`; inspect repeated failures with
\`ours-fleet logs <Role>\` or the web console.

\`\`\`sh
ours-fleet owner-channel contact list <Role>
ours-fleet owner-channel contact invite <Role> [--name <label>]
ours-fleet owner-channel contact add <Role> (--invite-file <path> | --invite-stdin) [--name <label>]
ours-fleet owner-channel owner list <Role>
ours-fleet owner-channel owner authorize <Role> <name@principalCid>
ours-fleet owner-channel owner revoke <Role> <name@principalCid>
\`\`\`

Contact establishment and owner authorization are separate security steps.
\`contact add\` never authorizes: invite redemption is pending until the peer
verifies it. Once \`contact list\` reports the established contact, authorize
its exact immutable CID explicitly. Invite creation emits invite material only
on stdout; acceptance reads it from a file or stdin, not argv.

Configured \`owners\` remain the baseline. On legacy channels without \`agent\`,
live authorizations/revocations are an immediately effective, restart-persistent
overlay. Managed-agent CID gating makes fleet configuration authoritative and
disables live owner mutation and direct control-socket sends. \`owner list\` labels
baseline versus dynamic entries and effective status. The atomic mode-0600 file
contains bounded CIDs and audit actions only. Corruption disables all effective
owners and refuses mutation rather than resurrecting authority; revoking the
last effective owner is always refused.

A missing/stopped role, role without \`owner_channel\`, unavailable
MCP client, or a role entering shutdown returns an actionable error with no
side effects. Management uses no network listener and never logs or persists
invite material.

For any non-final message—progress, blocker, suggestion, or later proactive note—
the managed agent calls ordinary ours \`send_message\` to the channel identity.
Fleet checks only that the authenticated sender CID exactly equals \`agent\`, then
forwards the text as a new message. There is no task/request/update type, phase,
reply correlation, or owner recipient argument. A sole owner is the safe fallback;
with multiple owners and no inbound route history the relay fails closed. Devices
sharing one identity share its CID; separate owner identities hand off the route
when either sends channel mail. The ACP final is separate: fleet extracts it from
the completed turn and deterministically replies to the initiating owner wire.

The bounded mode-0600 route state stores CIDs, wire IDs, timestamps, delivery state,
and hashes but never message plaintext. Unauthorized attempts produce a bounded
CID-only owner warning; attempted bodies are neither reflected nor persisted.

For a mobile owner, establish the contact first, wait for peer verification,
authorize its exact CID, and revoke that same CID when access ends. The bounded
mode-0600 CID overlay survives supervisor restart and remains fail-closed on
corruption. Update bodies remain memory-only. After a crash/restart, unfinished
deferred owner input follows the existing at-least-once replay path; the restarted
supervisor remains the sole binder.

## Stable config and YAML migration

\`ours-fleet config --json\` emits schemaVersion 1 resolved plans. Environment
values and mission/persona/bio bodies are withheld; environment keys are sorted
and values are marked redacted. Additive fields may appear in schema 1, while a
removal or semantic reuse requires a new schema version.

YAML parsing always rejects duplicate keys. The current default
\`--yaml-mode compat\` warns with file/line/column for anchors, aliases, explicit
tags, non-scalar keys, and multiple documents. Use \`--yaml-mode strict\` in CI
now; strict becomes the next-major default and compat is the temporary migration
escape hatch.

## Bounded worklogs, auth proxy, and model recovery

WORKLOG rotation is enabled by default with
\`worklog: { max_kb: 1024, keep_tail_kb: 256, max_archives: 12 }\`. Maps may
override individual values; \`worklog: false\` on a role or in defaults opts out.
Fleet rotates only at that role's launch/resume lifecycle boundary. Concurrent
changes defer rotation. The active file keeps a bounded UTF-8 tail and advances
to a line boundary when a complete line fits. If one logical line alone exceeds
the budget, its newest suffix remains and the rotation manifest records the
mid-line start and omitted byte count. The complete prior inode receives a
collision-safe UTC archive name, and
\`.worklog-rotation.json\` records restart provenance. \`max_archives\` bounds
recent archives beside WORKLOG.md; older complete archives move to
\`WORKLOG.archives/\` without deletion. All archives share the role's sensitive
state boundary. Fleet refuses a symlinked/non-regular live log or a symlinked
cold-archive boundary before replacing the live path and best-effort removes a
duplicate publication left by a detected failure while the original inode is
still available. The manifest records SHA-256 digests for the archive and live
bytes observed when it is written. These checks address ordinary path hazards,
not intentional path mutation by a malicious concurrent process with the same
Unix authority; that is outside the threat model and requires OS-level isolation.

ACP tool diffs are bounded before entering web conversation events. Existing
small before/after diffs are unchanged. Oversized whole-file snapshots are
reduced to the actual changed region plus path, operation, original byte counts,
digest, and omission metadata. Each retained side is a newest-content UTF-8 tail
of at most 64 KiB, advanced to a line boundary when a complete line fits. An
overlong single line keeps its newest suffix and explicitly records a mid-line
start. Paths retain at most a 4 KiB suffix with byte count, digest, and omitted
prefix metadata; the complete normalized update is capped at 320 KiB. A large
append therefore retains current appended content, not the historical prefix.
The live web-console transcript includes only the current runner generation and
excludes adapter session/load replay. Replayed events remain durable with
agent_replay provenance for diagnosis and recovery.

\`auth_proxy: { kind: anthropic, base_url, required, health_url }\` is Claude-only
and loopback-only. Fleet injects only ANTHROPIC_BASE_URL and doctor rejects
credential env keys. The privileged reference companion is
\`contrib/anthropic-auth-proxy.mjs\`; deploy it separately as a dedicated account
with a 0600 token file and per-role listener access. Fleet never installs it or
reads its credential.

\`model_chain\` is an ordered authorization list and its first entry must equal
\`model\`. Only sustained high-confidence entitlement/quota 429 evidence advances
one entry. Transient 429, overload, auth, policy, and unknown errors never
down-shift. Runtime state is atomic in .model-recovery.json; exhaustion is
fail-closed and held down. Change the declared chain/model and restart to
reconcile explicitly; no chain preserves detection-only behavior.
`;

/**
 * What every shipped spawn-skill variant must say, and must not say.
 *
 * The skills are separate markdown files in two published plugins, written for
 * two different harnesses, so they cannot literally be one file. This is the
 * source of truth they are all written from, and a test holds each variant to
 * it — including the CLI reference above, so a skill and \`ours-fleet docs\`
 * cannot name different permission settings.
 *
 * \`forbidden\` is the more important half. The old skills prescribed
 * \`--approval ask --filesystem workspace --unattended deny\` as a blanket
 * default; \`--unattended\` is retired (every permission request waits for the
 * Owner), so no variant may print it.
 */
export const SPAWN_SKILL_CONTRACT = {
  /** Substrings every variant must contain (whitespace-normalised). */
  required: [
    // The installed reference is authoritative and must actually be read.
    'ours-fleet docs',
    'ours-fleet doctor',
    // Trap 1: a mode that suppresses the prompt without granting the action.
    'dontAsk',
    'bypassPermissions',
    // Trap 2: the floor, and the command that reports it before launch.
    'unattended capability floor',
    'unattended floor:',
    // The only intent that clears the floor, and the honest alternative.
    '--approval allow',
    // Every permission request waits for the Owner (D6).
    'waits for the Owner',
    // Creation-time isolation — the one new operator input this release adds.
    '--isolation-file',
  ],
  /**
   * Substrings no variant may contain. Deliberately short: the real guard is
   * the acceptance test, which runs every spawn command a variant prints
   * through the same analysis `doctor` uses and fails if doctor would fail it.
   * This list only pins the specific claim that was wrong.
   */
  forbidden: [
    // The retired flag (D6), in any combination.
    '--unattended',
    '[TODO:',
  ],
} as const;
