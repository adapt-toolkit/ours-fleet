# ours-fleet

**Run a fleet of persistent, securely isolated, identity-bound AI agents — across different agent
harnesses — from one declarative file.**

For the experiment that enrolls a human-operated terminal in Fleet, see [Native terminal participation](docs/native-session-participation.md).

## What is this?

An AI coding agent in a terminal dies when you close the laptop. `ours-fleet`
turns such sessions into **roles**: long-lived agents that

- **run through structured managed sessions** behind one provider-neutral
  agent-session interface, which you can inspect or prompt,
- are **supervised** — one Fleet systemd service (Linux) or LaunchAgent (macOS)
  runs their existing agent runners, restarts them on crash, and restores the
  desired running roster at boot or login,
- **resume their context** across restarts (when the harness supports it),
- **bind an ours.network identity**, so you — and every other agent — can message
  them by name over an end-to-end-encrypted channel
  ([ours.network](https://ours.network)),
- can **spawn subagents** (permanent or temporary) and **oversee** them: peek into
  a ward's console, answer a stuck prompt, nudge it back to work.

The fleet uses a v2 manifest plus typed documents: `~/fleet.yaml` holds
fleet-wide operational policy and automation, while `~/fleet/agents`,
`~/fleet/roles`, and `~/fleet/brains` hold bare Agent, Role, and Brain documents.
`ours-fleet up` makes reality match that trusted split source set.

**Harness-agnostic by design.** The core never assumes a specific agent CLI; each
harness is a small adapter (how to launch, how to resume, how to wire config).
**Claude Code** and **Codex CLI** are wired in, and the adapter interface is
public — each additional harness (Gemini CLI, OpenCode, …) is a small adapter.
A single fleet can mix harnesses per role:

```yaml
# ~/fleet/agents/Reviewer.yaml
role: { ref: reviewer }
brain: { inline: { harness: claude-code, session: acp } }

# ~/fleet/agents/Prototyper.yaml
role: { inline: { mission: Build prototypes } }
brain: { inline: { harness: codex, session: codex-app-server } }
```

## How it works

```
~/fleet.yaml + ~/fleet/{agents,agent_templates,roles,brains,room_templates}/*.yaml   your declaration
        │  ours-fleet init, then up
        ▼
one Fleet OS service  ──►  private member catalog + existing agent runners
                                               │
briefing.md per member  ──►  session adapter  ──►  native app-server or ACP transport
```

Each role gets a state dir (`~/.ours-fleet/agents/<Name>/`) holding its briefing,
logs, routines, and session markers. Before boot, the supervisor binds the assigned identity and prepares its room.
The agent then reads its briefing and starts work — while the
supervisor delivers its mail wakes as `[fleet-monitor]` console lines (see
[Mail monitor](#mail-monitor)). Managed ours sessions use supervisor-owned mail wakes. On crash the supervisor relaunches it and the
harness resumes the same session.

The state dir contract:

| File | Owner | Lifecycle |
|---|---|---|
| `briefing.md` | generated | created for a new conversation and retained on resume; never hand-edit; the agent reads it once per model session, not per turn or wake |
| `WORKLOG.md` | the agent | seeded empty, agent-appended; survives restarts; read back once only when a new conversation starts after a restart and it records previous work |
| `ROUTINES.md` | operator / agent | **optional** recurring-work instructions; read once per session for concrete work, hot-editable **without a restart** — tell the agent it changed so it rereads; absence means "no routines" |
| `.identity`, `.cwd`, `.session-id`, `.booted`, `.exit-status`, `.config-path` | supervisor | dot-marker state — session resume and boot bookkeeping |
| `.monitor-state.json`, `.monitor-status` | supervisor monitor | atomic body-free cursor/pending state and health |
| `.owner-channel-state.json` | owner-channel bridge | bounded wire-ID dedupe only; never message/reply plaintext |
| `.owner-channel-message-recovery.json` | owner-channel bridge | mode-0600 body-free message claim journal: wire ID, history sequence, and claim time only |
| `.owner-channel-attachment-recovery.json` | owner-channel bridge | mode-0600 attachment route journal; never filenames, paths, transcript text, or bytes |
| `.owner-channel-binder.lock/`, `.owner-channel-binder.json` | owner-channel supervisor | mode-0600 role/identity + PID/start-marker ownership and release metadata; never mail plaintext or credentials |
| `.session-events.jsonl`, `.control.sock`, `.control-token` | managed session backend | bounded typed console projection and private attachment control |

## Prerequisites

| What | Why | Install |
|---|---|---|
| Node ≥ 22 | runs `ours-fleet` and its maintained adapters | nodejs.org, `apt`, or `brew` |
| a harness CLI, logged in | the agent itself | e.g. Claude Code (`claude`) or Codex CLI (`codex`) |
| `ours` CLI + shared daemon | identity + agent-to-agent messaging | `ours-install client --config /absolute/private/profile.json --integrations fleet --fleet-settings /absolute/fleet-settings.json` |

Linux only: `ours-fleet init` enables *linger* so Fleet runs without a login session
and restores running members after reboot. On macOS the Fleet LaunchAgent starts
**at login** (no linger equivalent). Member logs live in each member's state
directory; use `ours-fleet logs <Name>` to read them.

## Install

```sh
npm i -g @ours.network/fleet
ours-fleet init      # interactive reviewed defaults + host setup
ours-fleet doctor    # verifies everything above, with actionable messages
```

Native Codex roles use the logged-in Codex CLI's `app-server` command directly.
The maintained Codex and Claude ACP adapters remain bundled optional dependencies
and are resolved internally; users do not install adapter commands or add them to
`PATH`. Explicit `session_options.codex_app_server.command` and
`session_options.acp.command` overrides remain available. ours-fleet and its
maintained adapters require a patched Node.js 22.23.4+, 24.22.1+ or 26.12.1+
release (see [Security version requirements](#security-version-requirements)).

Each OS user manages their own fleet — to host roles under a sandboxed account,
become that account and repeat.

When upgrading from per-agent services, coordinate package installation with
explicit `ours-fleet init`. Preserve operator readiness hooks on the common
parent before migration; new task/temporary creation requires that parent.
See the [migration and rollback runbook](docs/fleet-migration.md)
for changed stop/restart behaviour and legacy task transfer limits.

## Quickstart

```sh
ours-fleet init               # interactive; adds missing defaults and preserves existing files
ours-fleet config             # validates Agents, Roles, Brains, and Room templates
$EDITOR ~/fleet/agents/*.yaml # compose Role + Brain and operational settings
ours-fleet up                 # boot the fleet (staggered)
ours-fleet ls                 # running consoles
ours-fleet attach Alice       # watch one live (Ctrl-b d to leave)
ours-fleet peek Alice         # or just glance
```

## Spawning agents

From the shell:

```sh
ours-fleet spawn Worker --mission "own the worker repo" \
  --bio-file bio.md --persona-file persona.md --coordinator Assistant
ours-fleet spawn --temp Scout --mission "one-off research"   # gone on exit/reboot

# Codex role: ours-codex is preferred automatically; plain codex is the fallback
ours-fleet spawn Coder --brain codex-fleet --role developer \
  --approval ask --filesystem workspace --coordinator Assistant
```

A managed Fleet agent creates a separate permanent or temporary agent under its
own identity with `fleet_owner`. Use `help` with target `agents` and `choices` with
target `fleet`. Choose a fresh name, Role, Brain, model, effort and a permission
pair supported by the adapter. Follow standing model and spending instructions.
Use `agent.create` with a distinct `requestId`. Check `receipt` for registration
and actual running settings. For an existing mission use `member.add` or
`session.attach`. Managed CLI launch is unavailable. CLI help cannot establish
launch readiness and the managed task workflow excludes `spawn`.

## Local HTTP service

Fleet is an HTTP backend. It serves no pages, bundles no frontend and opens no
browser: every screen belongs to the App, which calls this API inside a sealed
channel to a linked device. Any address outside `/api/` answers JSON `404`.

```sh
ours-fleet setup-tunnel <encoded-v2-grant> # App command; prints QR and connection code
ours-fleet link-device                 # connect another browser or device
ours-fleet devices                     # list linked devices; --remove <id> ends one
# choose a free port for an isolated test:
ours-fleet web serve --port 0
# nginx/TLS terminates at the declared origin; fleet remains loopback-bound
ours-fleet web install --public-origin https://fleet.example.com --password-file /secure/fleet-password
```

`ours-fleet web` installs or updates an owner-level native service and starts
it on stable `127.0.0.1:49271`. Linux uses a systemd user unit and macOS uses a
LaunchAgent; both restart after process failures and send logs to the native
supervisor. Service management is explicit through
`ours-fleet web install|start|stop|restart|status|uninstall`. Use
`ours-fleet web serve` for a foreground development process. `--no-open` is
still accepted because installed service units pass it; it has no effect. Linux
login persistence requires linger; the installer reports when it is missing but
never enables it or requests root privileges.

Use `ours-fleet web revoke-all` to revoke every linked device and active
session. A linked device is its public key in the owner-private fleet state
directory (`0700` directory, `0600` files); it does not expire. See
[linked devices](docs/workspace-onboarding.md#linked-devices). The link and revoke controls use an
owner-private Unix socket; local processes running as the same OS user are
therefore inside the trust boundary.

The read-only [conversation event stream](docs/conversation-stream.md) documents
authentication deadlines, replay coverage, bounded framing and filesystem support.

On first setup, the CLI requires an explicit access choice: `--password-file`
or `--pairing` for protected access, or `--no-password` for intentional
unprotected access. `--password-file` stores only a salted scrypt verifier in
the owner-private web state; the source file remains operator-managed.
`--no-password` is deliberately named and prints a warning: anyone who can
reach that origin can control the fleet.

For nginx on a VPS, keep the default loopback bind and set the exact external
`--public-origin` (scheme, hostname, optional port). nginx should proxy HTTP and
WebSocket upgrades to `127.0.0.1:49271` and provide TLS; rewriting the upstream
Host is not required because the declared Origin remains authoritative. To listen beyond
loopback, add an explicit `--bind`; fleet refuses a non-loopback bind without a
public origin. Host and Origin validation use that declaration rather than
trusting forwarded headers. `localhost` and `127.0.0.1` both work in normal
local mode; an unconfigured hostname is refused with a JSON error.

The API provides evidence-separated inventory and status, ACP activity and
permission controls, redacted logs, typed text send, confirmed lifecycle
actions, and transactional permanent/temporary creation. Identity is fixed to
the role name. Creation uses the authenticated
daemon inventory and reports verified, missing, or unknown evidence. A missing
permanent role identity is created deterministically before launch with local
discovery and auto-accept enabled, then the provisioning lease is released so
the harness only has to bind it. Fleet never silently replaces or force-adopts
an existing identity.

ACP tool diffs are normalized before they enter the durable conversation
ledger. Small diffs retain their existing before/after representation. When an
adapter reports an oversized whole-file snapshot, fleet stores only the changed
region with path, operation, original byte counts, digest, and boundedness
metadata. Each retained changed side is capped at 64 KiB as a UTF-8-safe,
newest-content tail. The tail advances to a line boundary when a complete line
fits. If one logical line alone exceeds the cap, fleet retains its newest
UTF-8-safe suffix and records that it starts mid-line, together with omitted-byte
count and digest. Paths retain at most a 4 KiB suffix with the same explicit
size/digest/omission provenance, and a 320 KiB cap covers the complete normalized
update. An append therefore cannot replay a large historical file while hiding
the current appended text. The live web-console transcript projects only events
from the current runner generation and excludes adapter `session/load` replay;
those replay events remain in the durable ledger with `agent_replay` provenance
for diagnosis and recovery rather than appearing as current work.

The Fleet supervisor creates and binds the assigned identity before the harness
starts. Temporary identities survive harness reconnects and are released only when
the logical run ends. Permanent identities remain available after the supervisor
releases ownership. Agents receive ready tools; no model-owned identity bootstrap
or onboarding skill is required.

The web console uses structured ACP activity rather than exposing a raw agent terminal.

Security boundaries:

- configured `Host` and `Origin`, CSRF, one-time WebSocket tickets, and explicit
  bind/origin policy are enforced server-side;
- cwd values must resolve beneath configured local roots;
- normal logs are bounded and redacted;
- tests use temporary fleet homes and fake supervisors/identity providers—never
  active role state.

Permanent spawns write a bare Agent document to
`~/fleet/agents/<Name>.yaml`; generated-source ownership is recorded so removal
never deletes an unproven hand-written neighbor. `ours-fleet rm <Name>` unspawns.

The web editor reads and writes the split document model explicitly as
`{manifest, agents}`. Role and Brain presets are visible through Agent refs but
remain read-only. Saves use one aggregate revision over the manifest and all
Agent/Role/Brain sources, validate an exact-stem private staging tree, show a
deterministic redacted diff per document, and hold one manifest-root lock.
Changed/deleted files are backed up together; any partial failure restores every
document or reports the private recovery directory. An unchanged save is a
byte-for-byte no-op and creates no backup. Nested environment, authentication,
invite, and isolation secrets never leave the host.

From inside Claude Code, Codex, or Hermes with the core `ours` plugin installed,
say **"spawn an ours agent …"**. The core skill checks for `ours-fleet`, installs
and initializes it when absent, then consults `ours-fleet docs` for the exact
version-matched workflow. The older fleet-specific harness packages remain
published for compatibility but are no longer required or installed by default.

## Oversight ("keep an eye")

Spawned agents are subagents; their spawner (or any assigned overseer) checks on
them and unsticks them:

```sh
ours-fleet peek Worker          # what is it doing?
ours-fleet send Worker "continue with the tests, then report"
```

Declare standing assignments in the overseer's bare Agent document (rendered into its
briefing) — or just write "keep an eye on Alice and Bob every 5 minutes" in a
persona; the bundled `oversee-agents` skill defines what that means operationally:

```yaml
role: { ref: coordinator }
brain: { ref: claude-default }
oversee:
  - { agent: Alice, interval: 5m }
  - { agent: Bob,   interval: 5m }
```

## Command reference

```
ours-fleet docs | man                 AI-friendly complete reference
ours-fleet up|down|restart|force-restart [-c FILE] [Name...]
ours-fleet config [-c FILE]         validate + print merged plan
ours-fleet ls | attach | peek | logs [-f] | status <Name>
ours-fleet send <Name> "text"
ours-fleet spawn [--temp] [<Name> | --name <Name>] --brain <ID|inline:{...}> --role <ID|inline:{...}> [--approval ...]
ours-fleet loops validate|list|status
ours-fleet loops reload <Role>
ours-fleet loops run-now|disable|enable <Role> <Loop>
ours-fleet rm <Name>
ours-fleet doctor [--harness H]
ours-fleet service check|refresh [--json]   service definitions vs this release (refresh never starts or restarts)
ours-fleet managed-cli setup [--enable <Agent>]... | status [--json]   native harness policy for the task workflow
ours-fleet version [--json]         build identity, capabilities, installs on PATH
ours-fleet init
```

### Starting a configured agent

A first start creates a conversation. Stop followed by Start and `restart`
preserve a verified conversation. Fleet checks the previous harness, session
backend and saved conversation ID. A change to generated Fleet text does
not interrupt recovery. Changes to owner instructions remain pending during
recovery, Start and compatible Restart. Current access policy applies at
launch. A restart receipt lists only the model, effort or permissions that
a replacement session explicitly confirmed. A running supervisor by itself
does not confirm any settings. Review pending instructions
before choosing a fresh start in the App or using `ours-fleet force-restart Name`.
That explicit choice starts a new conversation and applies the new briefing.
A clean exit or a failed resume never grants this permission.

If an explicit replacement fails before confirmation, Fleet keeps the prior
conversation and retries the requested replacement. The owner can cancel
that exact pending request in session settings. Cancellation does not start
or stop a process. A running supervisor without evidence of a different
conversation leaves the replacement unconfirmed. An empty native Codex
thread may still require an explicit fresh start after a crash.

Before upgrading, run the candidate CLI's `ours-fleet continuation-check`
against your configuration. It lists each role as `first`, `resume`,
`instructions_pending` or `unverified` without starting agents. Review
unverified sessions before proceeding. A failed initial attempt without a
conversation can be retried. A new ID without a completed binding requires
review. A verified older binding can resume and records the initial owner
instruction fingerprint on the first successful launch. This baseline does
not prove whether edits made before the upgrade reached that conversation.
A confirmed creation can be recovered before the first prompt. Only a
specific missing-session response for a conversation known to be empty
allows a new attempt. A connection error never authorizes replacement.

With no names, `up` continues to the other agents after a refused continuation
and reports the affected names. A saved action ID identifies the same operation
across web service restarts. An uncertain result requires checking the session
before deciding on another action.

### Fleet task commands from a harness command sandbox

A Codex or Claude command sandbox refuses the supervisor socket, so a managed
`ours-fleet` call fails with `connect EPERM` before it parses anything. Fleet
prepares the native harness policy for the packaged Coordinator task workflow;
you do not write Codex rules or Claude sandbox settings by hand:

```sh
ours-fleet managed-cli setup --enable Assistant   # adds managed_cli: [task-workflow] to that Agent
ours-fleet managed-cli status                            # static setup, session policy, observed commands
```

The opt-in is an explicit Agent key and changes no permission. Setup starts no
session or model, is repeated at every agent start, and `ours-install` runs it
for you. It prepares `task create|start|finish|block|unblock|review|list|show`,
`room show|members` and template/plan/help inspection for one pinned
configuration. Preparing a command does not grant launch authority. Managed agents
cannot use `task start` to launch a team. Finishing a task retires members and
requires explicit Owner authority.
Qualified end to end on Linux with Codex (native and ACP) and Claude ACP; macOS
is prepared the same way but not yet qualified. Scope, boundaries, unsupported
combinations and the evidence are in
[docs/validation/managed-cli-permissions.md](docs/validation/managed-cli-permissions.md).

### Stopping when the action journal is unavailable

A new Stop targets the current named agent or standalone session. A pending
request cannot follow a reused name to a different registration or identity.
Fleet rechecks the target and the caller's authority before the stop. A
known action ID keeps its original meaning. Neither Start nor Restart may
use the emergency path.

If the sequence file is corrupt or the journal cannot accept a new Stop,
Fleet reports the outcome directly with `recorded: false`. There is no
durable receipt to poll. Check the current session status before issuing
another command. Fleet leaves damaged records in place and preserves the
conversation. It attempts Stop without the role lock only for a full disk,
an exhausted quota or a read-only filesystem. The supervisor still has
to accept the stop. A storage I/O failure or denied directory access can
prevent it. A confirmed stop requires evidence that the worker is down.

On Linux with a shared systemd user service, an operator who needs to
stop **the entire Fleet and all its managed workers** can use
`systemctl --user stop ours-fleet.service`. This affects other agents too.
Check `systemctl --user status ours-fleet.service` before recovery.

### Service definitions after an update

`ours-fleet init`, `web install` and the watchdog installer write user service
definitions (systemd units on Linux, LaunchAgents on macOS) that start the exact
release tree they were written from. An update installs a new tree, but a running
service keeps its code, and an unrefreshed definition starts the previous release
again after the next reboot while agents and the CLI use the new one.

```sh
ours-fleet service check     # read-only; exit 1 when a definition or running service uses another release
ours-fleet service refresh   # re-point existing definitions at this release
```

`refresh` changes only the release paths in definitions Fleet generated. It keeps
environment, profile, ports and drop-ins, runs `daemon-reload`, and never creates,
enables, starts, stops or restarts a service. Definitions that Fleet did not
generate, or whose `ExecStart` a drop-in overrides, are reported and left alone.
A running supervisor still uses its old code until you restart it
(`systemctl --user restart ours-fleet.service`); its agents restart through it.
On macOS a plain restart keeps the definition launchd loaded earlier. Reload it with
`launchctl bootout gui/$(id -u)/network.ours.fleet`, then
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/network.ours.fleet.plist`.
When the service manager does not answer, `check` says that the running release could
not be verified. That alone is not reported as drift and does not change the exit code.
`ours-install` runs `refresh` after updating Fleet, and `doctor` shows the same
rows as `check`.

### Repeating mission jobs left by 3.3.0 or older on macOS

Releases up to 3.3.0 started mission operations as launchd jobs that launchd
runs again after they finish. An update does not remove jobs that already exist.
List them:

```sh
launchctl list | grep -E 'network\.ours\.fleet\.(task|room)-'
```

The label contains the kind of operation and the task or room ID. `task-layout` stands
for starting, opening and closing a mission, so a mission that has started does not
prove that its job is finished. Before you remove a job, print it with
`launchctl print gui/$(id -u)/<label>` and check all of these:

- it is not running, and `runs` is at least 1;
- its `arguments` name this Fleet home (`OURS_FLEET_HOME`, or `HOME` if that is absent)
  and the same task or room ID;
- the operation is over. For `task-layout`, the value after `--operation-id` must be the
  `id` in a file `~/.ours-fleet/layouts/*.op.json` whose `status` is `succeeded` or
  `failed`. For the others, `ours-fleet task show <task-id>` or
  `ours-fleet room show <room-id>` must show the operation in the arguments as completed;
  a deleted task or room is no longer listed.

Then run `launchctl remove <label>`. If any check is unclear, leave the job alone:
removing it too early cancels the operation. Never remove `network.ours.fleet`,
`network.ours.fleet.web` or `network.ours.fleet.watchdogs`; those are the Fleet services.

### Which build am I running?

`--version` prints a semver, and a semver does not identify an artifact: version
bumps land in their own release commit, so a build cut between two releases
carries the previous version while already containing new behaviour. Two installs
on one host once both reported `0.16.0` while disagreeing about whether
`monitor.interrupt: after_tool` was valid.

Every build therefore stamps `dist/build-info.json` with a content-derived build
id, its commit, and the capability tokens the shipped code declares.
`ours-fleet version` prints that identity plus every `ours-fleet` it can see on
`PATH`; `ours-fleet doctor` fails when two of them share a semver but are
different builds, or when the executable on `PATH` is a different artifact from
the one running. Two prefixes holding identical content are not a conflict.
Installs predating the stamp are compared by hashing their `dist/`, so two of
those are still told apart.

A permanent role brought up via `-c custom.yaml` remembers that file (`.config-path`
in its state dir and its private member registration) across supervisor-triggered
restarts. Its runner resolves that original configuration instead of falling back
to the default `~/fleet.yaml`.

## split configuration field reference

The following is a schematic field inventory, not a single YAML document. Host
settings belong in `~/fleet.yaml`; reusable behavior and harness settings belong
in `~/fleet/roles/<id>.yaml` and `~/fleet/brains/<id>.yaml`; operational fields
belong in `~/fleet/agents/<id>.yaml`.

```text
vars: { work_root: /home/me/work }      # ${var} substitution anywhere below
api_version: ours.network/fleet/v2
start_stagger_ms: 0                     # delay between agent LAUNCHES (host-wide, ms); 0 = no stagger
defaults:
  permissions:                         # common intent, translated by each harness/backend
    approval: ask                       # ask | auto | allow (`deny` is a deprecated alias)
    filesystem: workspace               # read-only | workspace | unrestricted
  monitor:
    mode: fleet                         # fleet (default) | native
  worklog:                              # built-ins shown; set false to opt out
    max_kb: 1024                        # rotate only above this active-log size
    keep_tail_kb: 256                   # UTF-8 tail; line-aligned when one fits
    max_archives: 12                    # recent beside log; older preserved cold
```

Agent Template document (\`~/fleet/agent_templates/Worker.yaml\`) is inert and reusable:

```yaml
role: { ref: developer }
brain: { ref: claude-default }
permissions: { approval: ask, filesystem: workspace }
monitor: { mode: fleet, interrupt: after_tool }
loops:                                   # optional; temporary launches only
  progress:
    interval: 10m                        # required; 1m..30d
    initial_delay: 10m                   # default: interval; 0s..30d
    jitter: 30s                          # default: 0s; < interval and <=1h
    enabled: true                        # default true
    prompt: Continue the assigned work and report only a result or a blocker.
```

Agent Template-local `loops` are limited to 64 entries, implicitly scoped to the temporary agent, and
use the same coalesce-on-idle policy as other schedules. The trusted authoring file and
private sealed role snapshot retain exact prompt text; resolved launch, task,
room, provenance, and audit presentation surfaces show only bytes and SHA-256.

Every packaged `Developer`, `Engineer`, `Critic`, and `LocalCoordinator` Agent Template uses
`monitor.mode: fleet` with `monitor.interrupt: after_tool`. Consequently every
member of the standard `single`, `pair`, `team`, and `engineering` Room Templates resolves to
that policy. A custom Agent Template or explicit per-member override remains
authoritative and is merged key by key without rewriting unrelated values.

Direct temporary spawn can set the same whole block from an owner-only regular
file containing exactly a top-level `loops:` mapping, or explicitly disable it:

```sh
ours-fleet spawn --temp Scout --role 'inline:{mission: inspect}' --brain 'inline:{harness: codex}' --loops-file ./scout-loops.yaml
ours-fleet spawn --temp Scout --role 'inline:{mission: inspect}' --brain 'inline:{harness: codex}' --no-loops
ours-fleet task start TASK --member developer --loops-file ./developer-loops.yaml
ours-fleet task start TASK --member critic --no-loops
```

`--loops-file` and `--no-loops` are mutually exclusive and temporary-only.
For room members they override the selected Agent Template as a whole; the
Agent Template overrides legacy omission. Omission preserves the historical
no-loop temporary behavior and never inherits manifest `roles: ["*"]` loops.
The file must be owned by the current user and a regular file, no larger
than 1 MB, and contain a non-empty map. Validation completes before identity,
Cowork, snapshot, or supervisor side effects. Recovery and replacement reuse
the private sealed normalized definition even if mutable templates later change.

Persistent Agent instance (\`~/fleet/agents/Name.yaml\`) either remains a canonical
Role/Brain composition or explicitly reuses a template:

```yaml
template: Worker
overrides:
  cwd: /work/name
  permissions: { approval: allow }
```

Templates never create identities, supervisors, sessions, or lifecycle/status rows.
Map overrides merge recursively; scalars and arrays replace; null deletion is rejected.

Canonical Agent document (\`~/fleet/agents/Name.yaml\`):

```yaml
role: { ref: RoleID }
brain: { ref: BrainID }                  # Brain owns harness/model/session/reasoning
identity: "Display Name"                # first name of its ours identity (default: Name)
cwd: ${work_root}/repo                   # where the harness process runs
coordinator: Assistant            # announce target on boot
```

Additional operational field inventory (schematic, not one YAML document):

```text
    identity: "Display Name"            # first name of its ours identity (default: Name)
    cwd: ${work_root}/repo              # where the harness process runs
    coordinator: Assistant       # announce target on boot
    monitor:
      mode: fleet                       # fleet = ours-fleet supervisor; native = harness monitor
      interrupt: false                  # false queues; true cancels; after_tool steers at an ACP tool boundary
      wake_sources:                     # which daemon events wake the console (default:
        - message_received              #   message_received, file_received,
        - file_received                 #   local_contact_request, pending_message)
      batch_ms: 2000                    # coalesce a burst into one line (default 2000)
      inject: notification              # notification (default) | full (bodies inline; roadmap)
    owner_channel:                      # optional trusted owner ingress; requires a managed session
      identity: "Name Owner Channel"     # dedicated identity; fleet creates it with safe local defaults
      owners: [owner-contact-cid]        # authenticated ours contact IDs, never display names
      agent: <agent ID>@<principal CID> # exact agent address allowed to relay messages/files outward
      interrupt: false                  # persistent agents on Claude Code and Codex deliver right after the current
                                        #   tool call either way; elsewhere false queues, true cancels first
      comments: true                    # relay live "🟡 Live update:" structured commentary (default true);
                                        #   restart baseline for /comments on|off
      attachments:                      # secure inbound documents, images, and voice
        enabled: true
        max_files_per_request: 4         # 1..32; rejected from metadata before retrieval
        max_file_bytes: 10485760         # 10 MiB
        max_request_bytes: 20971520      # 20 MiB total, and >= max_file_bytes
        retention_ms: 86400000           # stale crash cleanup; 1 minute..30 days
    model: claude-fable-5               # launch on a specific model (pass-through id; default: launcher default)
    mission: one line
    persona: |                          # operating contract (published as persona)
    bio: |                              # public card (published as bio)
    briefing_file: curated.md           # replaces the generated narrative
    env: { KEY: value }                 # extra session env
    oversee: [{ agent: X, interval: 5m }]
    harness_options:                    # adapter-owned, adapter-validated
      plugins: { "name@marketplace": false }   # claude-code: plugin overrides
      # mem_palace: false                      # claude-code: disable memory plugin
      # permission_mode: dontAsk               # claude-code: launch permission mode —
      #   one of default | acceptEdits | auto | plan | dontAsk | bypassPermissions
      # Codex ACP compatibility only: native codex-app-server rejects Codex
      # permission overrides here; use the common permissions block above.
      # launcher: auto                          # codex: auto | ours-codex | codex
      # profile: fleet                          # codex ACP only: $CODEX_HOME/fleet.config.toml
      # search: true                            # codex: enable --search (live web search)
      # add_dirs: [/data/shared]                # codex: repeat --add-dir
      # monitor: true                           # explicit persistent consent to arm mail wake
      # config:                                 # codex: repeat --config key=<TOML value>
      #   model_reasoning_effort: high
    isolation:                          # OS-level sandbox (additive; omit = today's behavior)
      backend: auto                     # auto | bubblewrap | podman | none   (default auto)
      on_unavailable: warn              # warn (un-isolated + marker) | strict (refuse)   (default warn)
      network: broker                   # broker | deny | allow | allowlist   (default broker)
      fs: { read: [/opt/toolchains], write: [] }   # extra binds (state dir + cwd always included)
      resources: { mem: 2G, cpu: "1.5", pids: 512 }
      secrets: ["/host/tok:/run/secrets/tok"]      # host:container, mounted read-only

loops:                                    # trusted local scheduled ACP turns
  coordinator_pass:
    roles: [Assistant]             # or ["*"] for permanent roles only
    interval: 10m                         # 1m..30d
    initial_delay: 10m                    # default: one full interval; explicit 0s is immediate
    jitter: 30s                           # default 0; less than interval and at most 1h
    enabled: true
    prompt: |
      Review current fleet state once. Unstick only actionable work.
      If nothing material changed, complete silently without an owner report.
```

The v2 loader reads the manifest, then sorted bare Role, Brain, and Agent
documents from its exact stem directory. Duplicate filename-derived IDs are a
hard error. Identities and Agents are decoupled—removing an Agent never deletes
an identity. Role, Brain, and operational ownership are composed explicitly;
there is no generic cross-kind merge. Manifest operational defaults such as
`monitor` and `permissions` merge only within their owning Agent fields.

Every supervised role is a client of the operator-configured ours daemon. Fleet strips the
obsolete, presence-sensitive `OURS_AUTOSTART` variable from ACP harness
processes. `ours-mcp proxy` is client-only and never starts a daemon; operators and explicit
installer/setup flows remain responsible for starting it.

Fleet selects explicit `OURS_CONFIG` first, otherwise the managed
`~/.ours-client/profile.json` when present. With a managed profile, ordinary
`ours-fleet doctor` and `ours-fleet up` need no environment override. Invalid or
unreadable managed profiles fail rather than select another daemon. If neither
selection exists, the existing unmanaged behavior remains.

The private profile names the daemon endpoint, retained instance UUID and host
credential path; Fleet does not need the daemon state directory. An explicit
override selects a new invocation without rewriting already installed service
definitions. To select another profile explicitly:

```sh
export OURS_CONFIG=/absolute/private/ours/client.json
ours-fleet doctor
ours-fleet up
```

### Assistant teams

Permanent and temporary agents can manage assigned mission work through
`fleet_owner` and `fleet_assistant_task`. Fleet authenticates the agent through
its workspace supervisor. Personal chat can be off. Neither a message nor a
question-card response is required for a mission operation. Private and
administrative actions keep their separate authorization requirements.

Give each operation a stable `requestId`. For example, create a draft with
`{"request":{"action":"create","requestId":"research-1","drafts":[{"title":"Research","brief":"Compare options"}]}}`.
Use its returned `taskId` and `version` with a separate start request.
Replay the same request after a lost response. Changing the payload under the
same operation ID causes a conflict. An optional source serves only for audit.

Choose the smallest team that fits. Single, pair and team provide common
layouts. A custom team may consist of a single researcher or coordinator.
The default `tasks.team_limit` is four seats. Honor agreed Brain choices,
effort and spending limits. Ask about new decisions or changes. Readiness
diagnostics are optional. An `in_progress` response means the launch is queued.

Preview `ours-fleet migrate-role-defaults` and use `--write` to update recognized
defaults. Review customized Coordinator instructions manually. After a restart,
continue the same task and check the existing room before retrying. Agent CLI
launch restrictions remain in place. See the Assistant teams section of
`ours-fleet docs` for recovery steps.

### Rooms and tasks

Init installs editable `single`, `pair`, `team`, and `engineering` definitions under
`~/fleet/room_templates/`, plus every exact-cased Agent, Role, and Brain they
reference. Inspect them with `ours-fleet template list` and
`ours-fleet template show team`. After configuring the authenticated owner below:

```sh
ours-fleet task create --title "Solo task" --template single
ours-fleet task create --title "Reviewed change" --template pair
ours-fleet task create --title "Phased delivery" --template team
ours-fleet task create --title "Gated feature build" --template engineering
```

`engineering` pairs a gate-pipeline `Engineer` with the standard `Critic`. The
Engineer works every non-trivial task through ordered gates — scope and a numbered
Definition of Done before code, an over-engineering check, spec before
implementation, test-first, review, a sized security pass, docs, and evidence-backed
DoD verification — invoking an installed gate-pipeline skill when one is present and
walking the same gates by hand otherwise. The seat is labelled `Engineer`, so a
gated seat is never mistaken for a plain `Developer`. To make it the default for
development tasks, set `tasks: { default_room_template: engineering }` in
`fleet.yaml`.

The `engineering` starter expresses a prompt-level workflow mandate; Fleet does not enforce
the gates at runtime or install pipeline skills. The Engineer label identifies that mandate,
not a completed review. When migrating an existing install, a newly added Engineer uses
the existing Developer template's brain selection and keeps the packaged restrictive permissions.
Existing customized Engineer files are preserved.

The default `team` gives only its LocalCoordinator Agent Template a 15-minute
continuity loop. Each idle-only pass uses authenticated assigned-room evidence,
posts nothing while work is ongoing, at most one status request when there is no evidence of
work, and reports `STALLED`
only after concrete stopped/blocked evidence or the role's documented request/ETA
window. Stable history/checkpoint fingerprints suppress duplicates; `single` and
`pair` remain loop-free. This preset does not widen permissions: task planning and
launch still fail closed when the selected harness cannot supply the configured
unattended messaging and checkpoint capabilities.

`ours-fleet init -c /path/custom.yaml` reviews the literal resolved manifest and
`/path/custom/` split directory before doing anything. It requires a TTY and two
default-No confirmations. You select Codex, Claude, or both; then either one explicit
model for every job or explicit development/review/coordination models; then one
Quick/Balanced/Thorough reasoning level (`low`/`medium`/`high`). Catalog entries are
supported IDs, not recommendations or entitlement claims: use `ours-fleet doctor` for
local Codex availability, while Claude entitlement is validated at launch. No
`model_chain` is generated and Fleet never silently substitutes another model.

A successful rerun adds any missing packaged defaults while preserving every existing
manifest, Role, Agent Template, and Room Template byte. Explicit adoption of newer defaults
is a separate reviewable migration. At either confirmation,
N, Enter, Escape, Ctrl-C, Ctrl-D, or EOF cancels. In a picker, Escape, Ctrl-C, Ctrl-D,
or EOF cancels; Enter records the highlighted choice (or continues a non-empty multi-select),
N is ignored, and an empty subscription selection remains blocked. Every cancellation
before the final Yes performs no host setup or config publication. Non-TTY use stops with
the same zero-mutation guarantee unless `--settings PATH` supplies complete JSON answers.
Prepared settings run without questions and use this strict shape (catalog model capabilities
must match exactly). `assistantName` is what you call your personal agent; it has no default:

```json
{
  "assistantName": "Max",
  "subscriptions": ["codex"],
  "assignmentStrategy": "one-model",
  "models": {
    "development": { "harness": "codex", "session": "acp", "model": "gpt-5.6-sol", "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"] },
    "review": { "harness": "codex", "session": "acp", "model": "gpt-5.6-sol", "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"] },
    "coordination": { "harness": "codex", "session": "acp", "model": "gpt-5.6-sol", "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"] }
  },
  "reasoning": "balanced"
}
```

Run `ours-fleet init --settings settings.json -c /path/custom.yaml`. Unreadable,
malformed, incomplete, extra, or unsupported values fail before host setup and publication;
Fleet never falls back to questions. After the final Yes or validated settings, host integration runs before locked
publication; a hard kill, power loss, or host crash can therefore leave host integration
or private stage/recovery evidence to inspect.
Existing targets and their tree must be owner-private regular files/directories on the
configuration parent's filesystem; symlinks, foreign ownership, unsafe modes, and a
non-owner-controlled parent fail closed before host setup and are rechecked under the
per-setup init lock before publication.

The generated task experiences are fixed consequences, not extra questions: `single`
uses `Developer`; `pair` uses `Developer` with an independent `Critic`; `team` uses
task-local `LocalCoordinator`, `Developer`, and `Critic`; and `engineering` uses the
gate-pipeline `Engineer` with an independent `Critic`. The persistent
`Assistant` uses the separate packaged `Coordinator` contract and coordination
model.

Exact known revision-3 through revision-5 role and Agent Template defaults have an
explicit fail-closed adoption command: first run
`ours-fleet migrate-role-defaults -c FILE` for a zero-write plan, review every removal,
replacement, addition, preserved custom file, staging path, and recovery path, then rerun
with `--write`. Only exact semantic matches for packaged-bootstrap and generated
revision-3/4/5 forms are changed; same-named customized files remain byte-identical, and a
dangling custom reference refuses publication. Rerunning the migration is a no-op.

Earlier releases named the persistent coordinator Agent `FleetCoordinator`. The release
that names it `Assistant` moves an existing one, with its data, through
`ours-fleet migrate-assistant -c FILE`:

- Run it first without `--write`. That is a zero-write plan: it takes no lock and writes nothing.
- With `--json` it prints one `{"version":1,"state":…}` line. The state is `absent` (no
  `FleetCoordinator`), `current` (already migrated), `planned` (preview) or `migrated`. A
  refusal prints `"state":"refused"` with `error.code` and exits 1. An installer can screen
  out a no-op before stopping services, then preview again once they are stopped. The
  capability is `assistant-migration-v1`.
- Stop Fleet, then rerun it with `--write`. Before writing anything, it takes the lease of
  the supervisor, of every supervised member (permanent, task, temporary and watchdogs) and of
  each member's Ours runtime, plus the web service lock. It refuses with
  `ASSISTANT_MIGRATION_SERVICES_RUNNING` and nothing changed while any of them, a watchdog run
  or the Agent is running.
- Detached room workers (provision, settle, delete and close, started under `systemd-run`
  or a detached process) register under `supervisor/external-workers/` for their
  whole run. The migration first fences new workers out with
  `supervisor/external-workers.fence`, which they refuse to start under. It then refuses while
  a registered worker is still alive. The fence is removed when the migration ends. A fence
  left by a crashed migration is stale and replaced. Nothing is killed.
- New Fleet work is not admitted while the fence is held or the migration journal
  (`assistant-migration.json`) records an unfinished migration. That covers a member
  registration, an Agent run, the watchdog scheduler or a watchdog Agent, and a detached worker.
  They refuse with `FLEET_MAINTENANCE_FENCED`. The `ours-fleet` CLI admits only
  `migrate-assistant`, `version`, `docs` and help. After a crash, admission stays closed until
  `migrate-assistant --write` finishes.
- **Maintenance requirement:** before the update, finish or close any standalone Fleet
  administration or lifecycle command started from the older release. That includes a manual
  `ours-fleet` command or a room/task worker it launched. Do not start one from the older
  release during the migration; that is unsupported. Older releases do not know the fence,
  and the migration cannot see their processes. The nightly updater checks Fleet's own
  service units and workers before it migrates. Unrelated native Claude sessions need no
  action.

The migration does this:

- **Identity:** the Ours identity is not touched. Its agent ID, address, contacts and name
  stay as they are; Fleet finds it by its saved address. Rename it in the Ours App if you
  want contacts who accept a new invite to see another name.
- **Fleet state:** runtime state, the App chat ledger, reminders, Owner feed statuses, the
  supervisor member, the terminal-session coordinator and managed-CLI holders all move to
  `Assistant`.
- **Configuration:** `agents/FleetCoordinator.yaml` becomes `agents/Assistant.yaml`, and
  every `coordinator`, `watch`, `oversee`, watchdog Agent ref and loop reference is
  renamed, keeping comments.
- **Recovery:** every rewritten file is first copied into the reported recovery backup.
  Collisions and a custom `identity:` refuse with nothing changed. Rerunning after an
  interruption finishes the job.

Historical records keep the old name: task Progress and Review authors, audit logs and
sealed launch snapshots. Until it runs, `migrate-role-defaults` refuses with
`ASSISTANT_MIGRATION_PENDING` rather than adding an empty second coordinator.

For manual adoption of a single newer packaged file, copy the reported source beside the
target as `.new-default`, inspect `diff -u TARGET TARGET.new-default`, then replace the
target yourself. Rerunning init is not an update. Users with the still older exact generated
six-worker starter Agent set must first run `ours-fleet migrate-agent-templates -c FILE`
for its zero-write plan, review every move/addition/recovery path, and rerun with `--write`.
Customized or ambiguous known starters are refused without mutation; unrelated custom
persistent Agents are preserved.

Rooms always use `ours-cowork`; there is no room-provider selector. Configure
the cowork daemon connection and the room owner directly:

```yaml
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
```

Owner-attached rooms require **ours-cowork 1.3.0 or newer**. Fleet sets the
configured Owner role's command policy to `["*"]` before accepting the Owner
invite, and reapplies it during Owner-seat recovery. Cowork stores the wildcard
verbatim, authorizing current and future room runtime commands (including command
grants and room close/delete) for active seats with that exact role. Other roles'
grants are unchanged; host/global APIs remain outside this authorization.

Older Cowork versions reject the wildcard. Fleet leaves provisioning at
`waiting_owner_authorization` with upgrade guidance, without accepting the Owner
invite or falling back to an enumerated grant list. Upgrade Cowork and retry the
originating task. Existing active rooms are not retroactively migrated, and rooms
with Owner attachment disabled receive no Owner grant.

Fleet launches each template member with a dedicated one-time Cowork invite.
The supervisor admits the named local identity and verifies its address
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

`task start` and create-and-start wait for readiness. If their bounded wait expires,
they return an explicit `in_progress` result and start a safe continuation. The detached
continuation is serialized per Task and remains alive until convergence or an
Owner-action blocker. Re-running `task start <id>` safely resumes the same durable
provisioning operation after the blocker is corrected or a process restarts.

Live health is distinct from durable lifecycle. `task show TASK --json` adds a
`readiness` observation for active tasks (`ready`, `degraded`, or `unknown`); human
and authenticated Owner task-show output display the same observation. Task start/work
continue to reject unavailable health with `task_not_ready`. A same-role untracked
seat or a changed recorded launch cannot satisfy an original slot. Each control,
liveness, and production Cowork probe is bounded; members are checked sequentially,
so total latency grows with room size. These are point-in-time observations, not
proof that a timed-out session is dead or permission to respawn it.

Before deliberate recovery, the Assistant must inspect existing room seats and
the exact old launch's termination record and worklog under `recovery/temporary`.
Keep original slot records and archives intact; record verified old/new identity
and launch provenance privately. Never restore archived identity state or reuse
consumed invites. A same-role seat is only a possible replacement, not proven ownership.

A replacement's empty inbox does not establish that no work is pending. Paginate
scoped room/operator history to the end, retain the cursor privately, authenticate
historical Owner instructions from identity metadata, and compare replies, worklogs,
and already-completed actions before resuming. Ask the Owner when authority or
completion is uncertain. Transfer only necessary non-secret context; never replay
instructions blindly. Observation does not adopt seats, launch replacements, change
lifecycle, or modify retained recovery evidence.

Set `room.anonymous: true` on a room template, or pass `--anonymous` to
`task create`, `task start`, `task work`, or `room create`, to create an
anonymous Cowork room. `--no-anonymous` explicitly overrides an anonymous
template. Fleet records the resolved value before room creation so retries keep
the same choice. The supervisor creates anonymous room members with local contact-book exposure
disabled. Their generated briefings
do not disclose or compare an Owner participant CID. A participant-originated
instruction has Owner authority only when the authenticated Cowork room envelope
attributes that participant seat the exact `Owner` role. Literal text, display
names, ordinary direct messages, and room-authored or rest-role messages with an
Owner-looking label never grant that authority. Non-anonymous rooms remain pinned
to the exact authenticated Owner CID.

Human task and room results use the same compact Markdown presentation in the
CLI and authenticated owner channel: a short heading, icon-plus-word status,
code-formatted identifiers, bounded summaries, and actionable recovery or error
steps. Untrusted prose is context-escaped and control characters are neutralized;
Messenger-bound results are capped at 3,500 Unicode code points and 12,000 UTF-8
bytes with structural omission notices. `--json` bypasses this presentation layer
and retains the versioned machine schema and serialization order.

Older prerelease files that contain the exact legacy line `provider: cowork`
under `rooms:` still load, but the key is ignored and omitted from resolved
configuration. Remove it when editing the file. Any other legacy value is an
error because fleet must not silently change the requested semantics. The
optional `rooms.owner.provider` setting is separate and defaults to
`messenger-server`.

### Agent schedules

Fleet uses one private `.schedules.json` per agent for one-off reminders,
intervals and calendar rules. The same scheduler handles trusted YAML `loops`
and agent-created reminders. Temporary roles use only their sealed template or
CLI definitions. Pending slots accumulate while busy and share one wake on
the next idle turn. Read [Self-reminders](docs/self-reminders.md) for rule
examples, recovery, operator controls and the required offline conversion.

### Ants (experimental)

Small background checks that report to one of your agents. Off unless a host
file switches them on. See [Ants](docs/ants.md) for setup, limits and the report.

### Never-prompt failure

A permission mode that suppresses the prompt without granting the action
(Claude `dontAsk`) refuses a request **inside the harness** — no prompt, no
error, no log line. The agent does less than its briefing told it to, reports
success, and nothing distinguishes that from having done the work.

Every request that reaches Fleet waits for the Owner's answer, in the agent's
session or in the feed, with no timeout and no automatic denial, attached
console or not. It ends without an answer only when its turn or session really
ends. The retired `unattended` key is accepted and ignored, with one startup
warning naming the role. Fleet never decides a raised request itself:
`approval` only selects the harness's native mode, which decides whether a
request is raised at all. The deprecated `deny` policy selects Claude
`plan` or Codex `on-request`. Fleet still waits for the Owner on raised requests. Owner decisions, and requests ended with their turn or session
(recorded as cancelled), are written to
`~/.ours-fleet/agents/<Name>/.session-events.jsonl` with the reason, and
`ours-fleet peek`/`attach` render them.

To catch an under-permissioned role **before** it runs, see the capability floor
below — `ours-fleet doctor` warns about it.

### The unattended capability floor

A fleet role usually runs with nobody watching. Below the floor, each action of
its own briefing raises a permission request that waits for the Owner, and the
agent makes no progress meanwhile.

`ours-fleet config` and `ours-fleet doctor` therefore resolve each role's
neutral `permissions:` through its harness adapter and check what the resulting
native settings actually grant, against a fixed floor:

| capability | what the role must be able to do |
| --- | --- |
| `read-state` | read its briefing, `ROUTINES.md`, and `WORKLOG.md` |
| `write-state` | append its `WORKLOG.md` and its own state files |
| `messaging` | bind its identity, send and receive ours mail |
| `monitor` | arm and observe its mail monitor |
| `workspace-edit` | edit and test files in its working directory |
| `status-commands` | run the inspection commands its briefing prescribes |

`doctor` reports this per role as `unattended floor: <Role>`. A role that cannot
meet the floor **warns**: those requests will wait for the Owner's answer.

**Security meaning.** For native Codex, Fleet translates `ask` → `untrusted`,
`auto` → `on-request`, and `allow` → `never`; users configure only the Fleet
names. `permissions.filesystem` independently maps `read-only` → `read-only`,
`workspace` → `workspace-write`, and `unrestricted` → `danger-full-access`.
Claude maps `ask` to `default` (Manual), `auto` to `auto` (Auto), and `allow` to
`bypassPermissions`. Codex ACP retains its adapter-specific coupled modes:
`auto` selects `agent` (Codex's Auto review: a model answers its requests), `ask`
with workspace access selects `workspace-write`, whose requests reach the Owner,
and `allow` selects `agent-full-access`.
`dontAsk` suppresses only the *prompt*, not the denial, which is why an
`allow` role previously ran unable to do its job. Legacy `deny` is accepted
only for compatibility and retains its conservative Codex `on-request` /
Claude `plan` translation. `allow` is a real grant — give it deliberately, and keep per-role
[`isolation:`](#agent-isolation) as the outer boundary, which no permission
mode can cross.

**Claude approval compatibility.** Fleet checks the following combinations
when a role, template or inherited owner setting declares an approval policy.
An incompatible override blocks that role before launch. Other roles can
still start with an unqualified `up`.

| Declared approval | No native override | Accepted explicit `permission_mode` |
| --- | --- | --- |
| `deny` (legacy) | `plan` | `plan` |
| `ask` | `default` | `default`, `plan` |
| `auto` | `auto` | `auto`, `acceptEdits`, `dontAsk`, `default`, `plan` |
| `allow` | `bypassPermissions` | All six supported modes |

These modes apply different rules. Existing native allow rules can authorize
actions without a prompt even in `default`. The `plan` mode allows planning
and reading. For declared `deny` or `ask` with `plan`, Fleet sends
`useAutoModeDuringPlan=false` and `disableAutoMode=disable` to the bundled
Claude adapter on startup, resume and load. Mode confirmation verifies
`plan` only. Fleet cannot verify whether the adapter or account policy
honored these additional settings. Fleet blocks custom ACP commands for
declared `deny` (including its implicit `plan`) or declared `ask` with
`plan` before launch. A custom command with `ask` and `default` still has
to confirm its mode. Any permission request that reaches Fleet waits
for the Owner, including under legacy `deny`.

When a child inherits `deny` from Claude in `plan`, a Claude child keeps
`deny`. Other adapters, including both Codex backends, inherit `ask` unless
they explicitly support the inherited planning restriction. A Codex
parent with legacy `deny` passes `ask` to children on both backends.
Its own runtime approval stays unchanged.

In `auto`, Claude evaluates actions and may prompt. Explicit `acceptEdits`
permits file edits without model review or an Owner prompt. An unrequested
fallback from `auto` to `acceptEdits` fails startup. In `dontAsk`, Claude
never prompts and rejects actions that lack prior permission. This makes
`dontAsk` incompatible with `ask`. The `bypassPermissions` mode requests full
access and conflicts with declared `auto`. Codex ACP retains native overrides.

A filesystem setting alone leaves approval unspecified. With the built-in
fallback, explicit native modes retain priority. Older generated agents and
temporary snapshots without an approval source retain their native overrides
and report an unknown source. Editing a model, effort or unrelated field
preserves the recorded approval source. Changing approval sets a new
explicit policy. Check the native mode and its source when reviewing agents.

Before upgrading, run `ours-fleet permission-check` with the candidate CLI.
It lists configuration risks for agents and templates without contacting
a provider. Account restrictions, effective model support and custom ACP
behaviour can only be verified at launch. Claude `ask` now explicitly
selects `default` unless a native override is configured. An unsupported
`auto` that falls back to `acceptEdits`, or full access blocked by policy
or root execution outside a sandbox, stops startup. Choose a supported
mode or model. Review custom ACP commands for mode readback support.
Fleet waits up to 20 seconds for startup confirmation. It checks the mode
config option or the session mode state before sending work. This change
covers Claude and Codex ACP. Hermes and native Codex use their existing paths.

ACP exposes agent-specific session mode IDs and `session/set_mode`, but no
portable permission-policy capability. Fleet uses that primitive where an
adapter has a corresponding mode and otherwise translates at the adapter. The
bundled Codex ACP adapter couples approval and sandboxing in its advertised
mode IDs. Consequently, neutral `allow` selects `agent-full-access` and widens
`filesystem: workspace` or `read-only` to `danger-full-access`; neutral `auto`
selects `agent` and uses `workspace-write` even when the neutral filesystem
value differs. An explicit `harness_options.sandbox` still wins and selects its
corresponding ACP preset; explicit native approval overrides also win. Fleet
reports a coupled-mode mismatch as approximate in `config`/`doctor`, and
per-role `isolation:` remains the boundary for an `allow` ACP role. Live session
metadata reports the normalized policy and the exact native mode selected.

### Isolation at creation time

```sh
ours-fleet spawn Sec --isolation-file policy.yaml
ours-fleet spawn --temp Scout --isolation-file policy.yaml
```

`--isolation-file` supplies the role's sandbox policy when it is created, so its
**first** launch is already confined. Without it a role gains `isolation:` only when
you edit `fleet.yaml` and run `up`, and everything before that ran unsandboxed.

The file contains exactly the [`isolation:` mapping](#agent-isolation) — the same schema,
validated by the same code, so it cannot mean something different from the identical block
in `fleet.yaml`:

```yaml
network: deny
fs:
  read: [/opt/reference]
resources:
  mem: 2G
```

An invalid file is rejected before anything is created — no config, no state directory, no
identity reservation.

### Sandboxed credentials and configuration

A sandboxed role gets a **per-role writable harness home** under its own state directory
(`<state>/harness/<harness>/`), so its sessions, history and caches are its own and are
invisible to every other role. The **shared** credentials, global instructions and
configuration are layered back read-only:

| Harness | Read-only (shared) | Per-role writable |
| --- | --- | --- |
| `claude-code` | `~/.claude.json`, `~/.claude/CLAUDE.md`, `settings.json`, `plugins/` | everything else under `~/.claude` |
| `codex` | `~/.codex/auth.json`, `config.toml`, `AGENTS.md`, `plugins/`, `~/.agents` | everything else under `~/.codex` |

An agent can read the credentials it needs and cannot rewrite them, cannot edit the
instructions every role shares, and cannot alter a peer's configuration. Claude pre-trust
stays a host-side step performed by the fleet.

The forbidden-path list is enforced, not advisory: a role that asks for `~/.ssh`, the ours
key store, a sibling's state directory — or a parent directory that would expose one, or a
symlink to one — is refused by `ours-fleet config` before it can launch.

### Start staggering

`start_stagger_ms` (top-level, host-wide, default `0`) spaces out agent **launches**
so a burst of boots doesn't hit the harness/API rate limit (429) all at once. When
set, each launch is held until at least `start_stagger_ms` after the previous one
across the whole host. It is enforced at the harness-launch point inside the runner,
so — unlike a delay in the `up`/`restart` command loop — it also covers **systemd
host boot**, where every agent's unit starts concurrently. The gate is time-based:
a lone start or a solo crash-restart waits **zero**; only genuinely concurrent
launches are spread out. Example: `start_stagger_ms: 4000` on a 7-agent fleet spaces
their boots ~4 s apart instead of firing all seven at once.

> **Migration (v0.9+):** this replaces the old `FLEET_START_STAGGER` environment
> variable, which only staggered the `ours-fleet up`/`restart` command loop (not
> host boot) and defaulted to 5 s. `FLEET_START_STAGGER` is **retired** — set
> `start_stagger_ms` in `fleet.yaml` instead (note: milliseconds, and the default
> is now `0`, so add it explicitly if you relied on the old implicit 5 s spacing).

### Messages from people

A message a person writes to a running persistent agent reaches it right after its current
tool call, not at the end of the turn. This covers the App's personal chat and
agent console, Feed replies and answers, the local console (`attach`, `send`) and
the messenger `owner_channel`. Nothing is cancelled: the message joins the running
turn through the harness's own steering and is answered there. On Claude Code Fleet
waits for the open tool call or permission (at most 120 seconds); Codex takes the
message at once and reads it when its tool call is done. An idle agent starts on
the message immediately.

These keep their own rules:

- Slash commands (`/compact`, a skill) are whole turns and wait for the current one;
  messages sent after a waiting command stay behind it.
- Live voice needs an idle agent and is refused while it works.
- A Messenger reply is the whole output of its turn, so a Messenger message never
  shares a turn with another sender, an App or console conversation, or a reminder.
  It waits for that turn to end, and App and console messages wait for a Messenger
  turn. `owner_channel.interrupt` does not change this: only `/interrupt` cancels.
- A self-reminder turn is private. Personal chat, which answers through its own tool,
  joins it; console, Feed and Messenger messages wait for it to end.
- Temporary agents deliver at the end of the turn, or as `owner_channel.interrupt` says.
- Text Fleet or an agent generates (tour steps, an agent acting on a request) waits
  for the turn to end, and wakes and reminders follow the settings below.
- Mail sent to the agent's own ours address, also by a person, arrives as a monitor
  wake: the wake does not say whether a person or an agent wrote it.
- A Claude Code session you run yourself in a terminal takes App messages when idle.
- Hermes has no steering, so messages wait for the turn to end.

If the harness refuses the message, Fleet tries again after the next tool call (three
attempts per turn), then delivers it when the turn ends; the agent log says so. If the
agent restarts after a refusal and before that, the message is reported as unknown and
is not sent again. Stopping the turn also stops the messages that joined it.
Once an App message has joined, the turn counts as an owner console turn, so new mail
waits for it to end.

### Mail monitor

With `monitor.mode: fleet` (the default), the **ours-fleet supervisor** delivers
a role's mail wakes: the per-role runner long-polls the ours daemon's notification API and
submits a single `[fleet-monitor] N new messages from … — run get_messages` prompt
through the shared agent session. ACP uses live steering when its adapter supports it
and falls back to structured `session/prompt`.
Set `monitor.interrupt: true` on roles where every configured wake should cancel
the active turn before the notification is delivered. This is intentionally
content-blind: the supervisor cannot inspect encrypted message bodies, so all
events selected by `wake_sources` receive the same interrupt policy.
Set `monitor.interrupt: after_tool` when a wake must preserve an in-flight ACP
tool result or pending permission. Fleet waits for terminal ACP tool/update
evidence, then steers the wake without calling `session.cancel`. If the tool is
still active after 120 seconds, or the adapter cannot expose authenticated tool
boundaries/steering, fleet visibly degrades to non-cancelling steering or queued
delivery. Explicit human and control interrupts remain immediate.
The default is `false`: a role that must begin a post-readiness mission
immediately, including second-and-later mail received while it is working, must
set `monitor.mode: fleet` and `monitor.interrupt: true` explicitly. Readiness and
mission delivery still use ordinary ours mail: the role announces readiness,
waits for a body-free `[fleet-monitor]` wake, then calls `get_messages`; fleet
does not inject the mission body through ACP.
It primes the notification cursor *before* the session launches
(no missed arrivals), cannot be orphaned or left deaf-but-armed, and writes its
health to `<agentDir>/.monitor-status` (`armed | degraded | failed`), surfaced in
`ours-fleet status`/`doctor`. Injection is held while the pane shows a modal dialog,
so an injected wake can never answer a trust/permission prompt; if the dialog is
still up after 2 minutes the monitor gives up on that wake and records
`degraded: modal wedge …` instead of waiting silently forever (the mail stays
queued and its cursor is not committed until a later delivery is accepted). The
agent's briefing tells it **not** to arm a native harness Monitor.

Managed ACP sessions can opt into bounded stall recovery independently of mail delivery:

```yaml
monitor:
  mode: fleet
  stall_recovery: true       # omitted/false preserves existing behavior
  stall_timeout_ms: 900000   # 15 minutes; integer 60000–86400000
```

The ACP session measures silence from its last live reasoning, output, plan, or tool
update, excluding replay and retry/status chatter. It requires observable progress
before detecting a stall. Repeated structured Codex response-stream retry errors
can confirm a stall after one window; generic silence requires two windows (30
minutes by default). Fleet’s Codex ACP transport exposes no native-turn mapping, so strong retry
evidence is used only on the first fresh, unsteered managed turn. Later and resumed
turns use the generic path. Assistant text and stderr never authenticate a retry.

Active tools, pending permissions, modal/unknown adapter status, unknown tool
boundaries, in-flight steering, human cancellation, and shutdown prevent automatic
interruption. Tool IDs are stored as a bounded set of hashes before the watchdog relies on their
boundaries. Reuse across any ordinary or diagnostic turn, including after resume,
makes the boundary uncertain; delayed terminal events cannot authorize cancellation.
Missing, damaged, or exhausted history disables automatic cancellation and reports
`blocked_evidence` after the conservative silence window.
An untracked steering-started turn is left alone. A tracked turn with no meaningful
event reports `blocked_evidence` after two windows from admission; turn age alone
never authorizes cancellation.
Native monitoring and non-ACP backends do not run this watchdog.

Recovery sends one explicit ACP cancel, waits at most 15 seconds for settlement,
and submits a diagnostic continuation in the same session and queue slot. Startup
and queued prompts remain behind that continuation. It instructs the agent to check
recorded terminal events and never replay ambiguous or completed side effects.
The watchdog never kills, restarts, or respawns the adapter. Error/refusal settlement of cancellation reports a blocker without failing startup.
A refused/failed or re-stalled continuation emits an actionable blocker without another cancellation;
startup remains supervised when diagnostic recovery reports a blocker.

The durable claim is deliberately stricter than one attempt per turn: at most one
automatic recovery per ACP session ID, including after a supervisor restart. No
claim is automatically cleared, even if incomplete. Its queue-only monitor policy
is restored before admission on supervisor restart. During and after that attempt,
mail wakes use queued delivery for all `monitor.interrupt` policies; explicit human
interrupts retain their existing authority and supersede pending recovery. The
`after_tool` timeout alone never authorizes watchdog cancellation. The feature must
be enabled explicitly even when mail uses `interrupt: true` or `after_tool`.

Body-free claim and audit records live under `<agentDir>/.stall-recovery/`; typed
`stall_recovery` events and fixed supervisor log messages expose outcomes. Session
and turn identifiers are hashed; prompt bodies, tool outputs, credentials, and
workspace paths are excluded. On `blocked_*`, inspect the structured session events,
verify completed actions, then continue manually if safe or report the remaining
blocker. Do not clear a claim to retry an uncertain interruption. No room integration
or identity binding is needed.

With `monitor.mode: native`, ours-fleet does not start its supervisor monitor;
the generated briefing instead instructs the harness to arm its own wake
mechanism (the structured `ours api watch-notifications` JSONL stream for Claude Code,
or the Codex
`arm_monitor`/`foreground_monitor` flow). The old `monitor.enabled: true|false`
form remains accepted as a compatibility alias for `fleet|native`, respectively,
but new configuration should use `mode`.

`inject: full` (pushing message bodies
inline) is on the roadmap and needs two new daemon endpoints; today all
roles deliver `notification` lines and drain via `get_messages`.

ACP stdio remains private to the persistent runner. `send`, `peek`, and the basic
ACP `attach` console use a private, authenticated per-role control socket with
typed replayable events. This is also the stable extension boundary for a richer
console later; no terminal UI is part of the monitor or session backend.

### Trusted owner channel

`owner_channel` adds a second ours identity to a role without changing the
role's normal identity. Fleet creates that dedicated permanent identity when it
is missing, with local exposure and local auto-accept disabled, and releases the
provisioning lease before the supervisor binds it. Connect it to each
owner/controller identity and the managed role identity, put the owners'
contact addresses in `owners`, and put the managed role identity's address
in `agent`. The channel identity must not be any role identity or another role's
channel identity. Add it to the control plane just like another contact, then
message it directly.

The running supervisor remains the only process which binds that identity.
Rapid supervised restart uses a role-scoped single-binder lease. The old
supervisor closes its MCP proxy and authenticated control socket before
releasing the lease; the replacement waits a bounded five seconds and retries a
daemon bind only when the lease proves that holder was the same role and channel
identity. A foreign, live, or unverifiable holder remains fail-closed and is
never evicted with `force=true`.

If the matching predecessor does not release within that bound, the replacement
asks the predecessor's still-authenticated control socket to emit one fixed
recovery notice. The predecessor uses only its existing latest-owner route (or
the sole configured owner), deduplicates the notice durably by digest, and stores
no notice plaintext. When no unambiguous authenticated owner route exists, no
recipient is guessed: the failure remains in the web console and role logs. The
remote recovery action is `/restart`; repeated failures should be inspected with
`ours-fleet logs <Role>` or the web console.

Operators manage it, and an active agent turn emits bounded updates, through the
role's authenticated Unix control socket:

```sh
ours-fleet owner-channel contact list Coordinator
ours-fleet owner-channel contact invite Coordinator --name Mobile
ours-fleet owner-channel contact add Coordinator --invite-file ./invite.txt --name Mobile
# Or keep invite material out of both argv and a file:
ours-fleet owner-channel contact add Coordinator --invite-stdin

ours-fleet owner-channel owner list Coordinator
ours-fleet owner-channel owner authorize Coordinator <agentId@principalCid>
ours-fleet owner-channel owner revoke Coordinator <agentId@principalCid>
```

Pairing is deliberately two-step. `contact add` accepts an invite and reports a
pending contact handshake; it never grants authority. After peer verification,
use `contact list` to obtain the immutable CID, then explicitly `owner authorize`
that exact CID. Invite generation prints the invite only to stdout. Acceptance
reads it from stdin or a file, never a process argument.

Configured `owners` are the declared baseline. Authorize/revoke operations add
a bounded dynamic overlay stored beside the role state in mode 0600 and applied
immediately by the already-bound channel. `owner list` shows each CID's
`baseline`/`dynamic` source and whether it is effective. The overlay survives
session/supervisor restart; it stores only CIDs and a bounded action audit—never
invites, message bodies, credentials, or keys. A corrupt overlay fails closed
(no effective owners and no mutation), and the last effective owner cannot be
revoked.

These commands require a running role with `owner_channel` enabled. Missing,
stopped, disabled, draining, and unavailable-MCP targets fail without
starting a second client, binding an identity, or opening a network listener.

The managed agent can use its ordinary ours `send_message` or `send_file` tool to
message the channel identity. Fleet checks that the authenticated sender CID
exactly equals `agent`, then forwards the body/file to a resolved authenticated
owner route. This applies equally to blockers, suggestions, proactive notes, and
ordinary files: there is no model-selected owner recipient. An explicit reply wire
pins a file to that wire's owner; otherwise the latest authenticated owner is used.
A single configured owner is the safe fallback; multiple owners without route
history fail closed instead of guessing or broadcasting. Different devices sharing
one ours identity share one CID, while separate authorized identities naturally
hand off the unscoped route when either sends.

Messages from CIDs which are neither an owner nor the configured agent are never
injected or relayed. Fleet consumes the attempt, does not answer its sender, and
sends the latest owner a bounded warning containing the authenticated sender CID
but none of the attempted body. Repeated warnings use the existing dedupe/rate
guard so hostile mail cannot become a notification amplifier.

An owner request follows one ordered lifecycle on its authenticated source wire:

1. Fleet sends an immediate receipt describing started, queued, or interrupting state.
2. Periodic fleet-generated summaries may report allowlisted ACP activity shapes.
3. On maintained Codex ACP adapters, assistant chunks carrying the exact
   `_meta.codex.phase = "commentary"` marker are automatically batched and forwarded
   on this request's fixed owner CID/source wire, each prefixed with the single
   stable label `🟡 Live update:`. Unknown or absent phases are never
   inferred as commentary; thoughts, tools, permissions, prompts, and raw events are
   excluded by event kind. Older adapters therefore retain final-only behavior.
4. The agent may also send any non-final or out-of-turn message through its
   ordinary ours MCP tool. CID authentication is the message gate; no task ID,
   request ID, phase, reply reference, or routing command is used.
 4. The agent may send a caption and one or more files to the channel identity.
   A reply reference selects the authenticated owner of that exact source wire;
   an uncorrelated group uses the latest authenticated owner (or the sole-owner
   fallback). Fleet resolves that route once, admits every file before emitting
   any part, then sends the caption and files to the same owner on the same route.
 5. Fleet independently emits exactly one final ACP response (or a sanitized
   terminal outcome). Successful owner-request turns send regular files from the
   request outbox afterward, correlated to the same source wire.

Commentary uses a 750 ms latency flush plus paragraph and 1,600-character/6,400-byte
boundaries, with at most 32 updates and 512 in-memory fragment dedupe keys per turn.
The terminal boundary flushes commentary before the final. Replay-marked fragments,
wrong turns, wrong typed origins, missing message IDs, and unsafe/ambiguous content
fail closed. Commentary plaintext buffers and fragment keys are memory-only; bounded
wire-and-batch digests plus sending/delivered/uncertain status are persisted before
transport. Thus reconnect replay and crash recovery never blindly resend the same
batch, while an uncertain in-flight update may be omitted rather than duplicated.
The `🟡 Live update:` label is fleet-authored and applied after those safety
checks, so model content can never remove or forge it, and it is presentation
only — dedupe still keys on the unlabeled batch.

Live comments are configurable. `owner_channel.comments` (default `true`, so an
existing channel keeps relaying exactly as before) is the **restart baseline**.
The deterministic `/comments [status|on|off]` command changes only the running
session's effective value and is deliberately **not** persisted: a restart
returns to the checked-in configuration rather than to an unreviewable state
file that could silently keep an owner's channel quiet. `/comments status`
reports the live value, the baseline, and whether this session's backend emits
live comments at all. Turning comments off suppresses only the labeled messages
— receipts, progress notices, attachments, and the final answer are unaffected.

Fleet chooses the stored latest authenticated owner for every managed-agent
message; the model supplies only text and the channel contact. Relay audit logs
contain hashed wire prefixes and sizes, never bodies. A durable pre-send marker
prevents blind replay after an ambiguous transport outcome. `/interrupt` remains
an owner-only supervisor command and does not change the outbound relay contract.

Managed-agent caption/file groups have one admission and delivery boundary.
Fleet authenticates every group member, fixes one owner route before retrieval,
and validates all selected bytes before sending the caption or any file. A
correlated source wire never falls back to a different owner. Missing routes stay
queued without byte retrieval and produce at most one bounded correlated notice
per running bridge. Policy or admission rejection consumes the entire group and
sends one correlated NACK. Once outbound emission starts, any transport error is
recorded as terminal uncertain delivery: the whole group is consumed and never
blind-retried, because some parts may already have reached the owner.

Background work must not keep an ACP turn open. The agent can finalize, return to
idle, verify the later result on a future wake, and send the result to the same
channel identity with ordinary `send_message`. Fleet applies the same CID gate and
latest-owner routing as it does for an in-turn progress note.

For mobile onboarding, create or accept the contact first, wait until `contact
list` reports it established, then authorize that exact CID. Authorization and
revocation take effect immediately and the bounded mode-0600 CID overlay survives
role/supervisor restarts; update bodies do not. After restart, the supervisor is
still the sole channel binder and deferred unfinished requests retain the normal
at-least-once replay contract.

The two paths are deliberately simultaneous and have different authority:

- Mail to the role's normal `identity` remains peer mail. The content-blind
  `[fleet-monitor]` wake asks the agent to call `get_messages`; the agent sees
  provenance and replies with `send_message`. A colleague's agent cannot become
  an owner by writing instruction-like text.
- Mail to `owner_channel.identity` has two accepted origins. A CID in `owners`
  becomes a `[fleet-owner]` instruction; the exact CID in `agent` becomes a new
  outbound owner message. Every other CID is rejected and warned about without
  reflecting its body. Fleet sends request notices itself, captures the ACP
  turn's final assistant text, and sends that final back to the exact initiating
  owner with `reply_to_wire_id`.

#### Deterministic owner commands

Any owner message whose trimmed text starts with `/` is a command attempt: it is
handled by the fleet supervisor itself and never becomes an agent prompt.
Unknown or malformed commands (wrong arguments included) answer with the help
text instead of being forwarded; messages without a leading `/` reach the agent
unchanged. The registry in `src/owner-channel/commands.ts` is the single source
of truth — `/help` renders exactly that table, so adding an entry there is the
whole registration step for a new command.

The supervisor also advertises every primary registry entry through ours typed
commands. The menu's `arguments` field is converted back to the exact text after
the slash command name and enters the same dispatcher, so validation, replies,
lifecycle effects, and audit behavior stay identical. Aliases remain available
as slash commands but are not duplicated in the typed menu. Typed handlers
re-check the authenticated sender CID against the live Owner boundary before
dispatch; the SDK completion result is `null` because the existing correlated
owner-channel reply remains the command result.

| Command | Effect |
| --- | --- |
| `/help` (alias `/commands`) | list all deterministic owner-channel commands |
| `/status` | report the agent's session state |
| `/comments [status\|on\|off]` | report or change relaying of the agent's live `🟡 Live update:` messages for this session (fleet.yaml is the restart baseline) |
| `/interrupt` | cancel the agent's active turn |
| `/clear` | clear the agent's session context |
| `/compact` | compact the agent's session context |
| `/model <model-id>` | switch the model the agent runs on |
| `/restart` | restart the agent using its adapter’s conversation policy |
| `/force-restart` | request a restart with a new conversation |
| `/ls` | list running fleet sessions |
| `/peek` | summarize recent session activity (event shapes only, no content) |
| `/worklog` | tail the agent's worklog |
| `/version` | report the fleet version |

Implementation strategies differ but every command is deterministic:

- `/help`, `/status`, `/comments`, `/interrupt`, `/peek`, `/worklog`, and
  `/version` are answered by the supervisor directly. `/peek` deliberately
  reports event *shapes* (kind, tool title, status) and never thought,
  agent-text, or tool output bodies. `/comments` changes only this running
  session; `owner_channel.comments` stays the restart baseline.
- `/model <model-id>` selects an exact ID from the running session's settings.
  A missing or unavailable choice never becomes a prompt. Fleet reports success
  only when the same session confirms the selected value.
- `/clear` and `/compact` require a bundled ACP adapter that executes the
  command locally. Claude Code supports both. Codex ACP supports `/compact`.
  Custom commands and other backends do not receive the slash text. Each
  supported command runs alone, with an Owner check when it leaves the queue.
  Fleet acknowledges the request and reports its outcome on the same wire.
- `/restart` and `/force-restart` confirm to the owner and durably mark the
  message handled FIRST, then invoke the detached `ours-fleet restart` /
  `force-restart` CLI — a successful bounce kills the supervisor process, so
  nothing can be sent afterwards. `/ls` captures the CLI listing.

Commands act only on the role whose channel received them (the restart target
and session are fixed by the channel, never by message content), and the entire
command path sits behind the authenticated owner-CID check: a non-owner sending
`/force-restart` or `/model` is silently ignored exactly like any other
unauthorized mail.

Handled wire IDs are durably bounded for deduplication, while message and
response bodies stay out of fleet state. Before consuming mail, fleet reads the
body-free oldest-first metadata from `listIncomingMessages`, atomically journals
the exact wire/sequence slice (at most 200), and calls `getMessages` with that
exact length. A returned wire/sequence set mismatch fails closed. After a crash,
journaled bodies are loaded only from persistent history with `getHistoryItem`;
the journal is pruned only after the existing durable owner-channel state marks
the wire handled. This provides at-least-once turn delivery without placing
message plaintext in fleet state.

Inbound owner attachments use the same authenticated-CID and exact-wire routing
boundary. Fleet first calls the metadata-only `listIncomingFiles`, groups a
file-only wake or a same-sender reply-linked text caption, and checks the enabled,
count, per-file size, and total-size policy before retrieving any bytes. MIME values,
extensions, file categories, and declared-versus-detected mismatches are metadata,
never rejection criteria. It then calls selective `getFiles` only for the admitted wire IDs. An
unauthorized sender is ignored without retrieval or reply. A rejected authorized
request receives a bounded reason correlated to its file wire.

Retrieved files must be regular, non-symlink paths whose byte count and SHA-256
match typed SDK metadata. Fleet detects recognizable content only to report metadata,
sanitizes traversal/control characters from names, and copies each
file into a random request-scoped directory at mode 0700 with files at mode 0600.
The `[fleet-owner]` turn receives only bounded metadata, the private local paths,
and an explicit daemon transcription result for voice messages. Successful
transcripts are included; `failed` and `unavailable` states are stated plainly so
the agent must use the audio path rather than inventing text.

The legacy `attachments.allowed_mime` key is accepted and ignored so existing
configurations continue to load. It is omitted from resolved configuration and
cannot affect attachment admission.

Request files are removed after final delivery and stale directories are removed
after `retention_ms`. A bounded mode-0600 recovery journal stores only owner CID
and wire routing metadata—never filenames, paths, captions, transcripts, or file
bytes. If a selected file is already read when fleet restarts, fleet resolves
only that journaled wire with `getFileInfo` and retrieves its immutable blob with
`fetchFile`; a claimed managed-agent caption is loaded from message history and
rejoined with its journaled read files before the group is admitted or relayed.
Recovered voice files remain transcript-unavailable and are never sent through
a second transcription attempt. Conversation route state migrates from v1 to a
bounded v2
source-wire index so a correlated group keeps the authenticated owner selected by
its original request even after later owner traffic. Corrupt recovery state disables attachment
admission. The host must run an ours daemon compatible with SDK 2.0.1 whose
typed incoming-file, selective retrieval, and file-fetch operations support
these guarantees; `ours config show --json` reports `sttConfigured` without
revealing provider credentials.

Managed-agent file egress is a separate trust direction. It retains the same
metadata provenance checks, count/per-file/request byte caps, regular-file and
no-symlink reads, actual byte-count/SHA-256 verification, filename sanitization,
private staging, fixed owner routing, and bounded body-free recovery metadata.
It deliberately does not consult `attachments.enabled`; MIME is
still detected during byte validation, but a declared-versus-detected mismatch is
not a deny gate in either direction. Markdown, HTML, octet-stream, unknown extensions,
and normal binaries are therefore routable only across their authenticated direction.
Each outbound file
gets a durable pre-send marker: a failed/ambiguous send becomes `uncertain` and is
not blindly retried, while files not yet attempted remain recoverable after restart.
Logs contain counts and byte totals, never filenames or raw bytes.

Owner channels use the structured agent-session interface for turn-correlated
assistant output and reliable automatic replies.

## Codex roles

Install Codex, the native ours plugin, and the fleet CLI once on the fleet host:

```sh
npm i -g @ours.network/fleet
ours-fleet init
ours-fleet doctor --harness codex
```

A role with `harness: codex` resolves its launcher at every supervised start:

1. `harness_options.launcher: auto` (the default) uses `ours-codex` when it is on
   `PATH`, giving the role session-scoped background mail wake.
2. If `ours-codex` is absent, it launches ordinary `codex`; the native ours plugin's
   blocking `foreground_monitor` is used as the supported fallback.
3. `launcher: ours-codex` makes the enhanced launcher mandatory and fails clearly if
   it is missing; `launcher: codex` explicitly selects standard mode.

Native Codex monitoring remains consent-first. By default the generated briefing asks in
the role's console before calling `arm_monitor`. Set `harness_options.monitor: true` (or
pass the legacy `ours-fleet spawn --monitor` flag) to record explicit persistent consent
for the harness-native monitor, including supervised restarts. This does not choose the
wake owner; use `monitor.mode: fleet|native` for that. In the standard-Codex fallback, the agent separately surfaces the
`ours-codex` recommendation before asking to enter `foreground_monitor`. It never backgrounds
the structured CLI watcher, because a detached process cannot wake a Codex turn. The foreground
wait is re-entered after each handled message; `ours-codex` instead wakes the idle
session through its App Server integration.

The main Codex controls are Brain-owned and also available when spawning:

```yaml
# ~/fleet/brains/codex-review.yaml
harness: codex
session: codex-app-server
model: gpt-5.4
permissions:
  approval: auto
  filesystem: read-only
harness_options:
  launcher: auto
  monitor: true
  search: true
  add_dirs: [/data/shared]
  config: { model_reasoning_effort: high }
```

`codex-app-server` is the opt-in direct Codex transport. It streams native items
and message phases, maps Codex approval
requests into Fleet permissions, supports turn steering/interrupt, and resumes
the durable Codex thread through Fleet's shared `.session-id` lifecycle.
Configure its authority only through the shared `permissions:` block;
`on-request` and other Codex policy names are internal adapter values.
Codex rejects `--profile` for `app-server`, so native roles also reject
`harness_options.profile`; use the explicit config map only for non-authority
settings. Native config currently allows only `model_reasoning_effort`; Codex ACP
retains its legacy profile and config support.
Packaged Codex brains and the init wizard continue to select `session: acp` for
compatibility; Claude Code also uses ACP. Existing durable sessions are not assumed portable
between unrelated providers; a failed fast resume is handled by Fleet's normal
bounded fresh-session recovery.

To replace the default launcher for a native Codex role:

```yaml
session_options:
  codex_app_server:
    command: [codex, app-server]
```

The command override is exact: Fleet does not append `--profile`, `--search`, or
`app-server`, so include every required argument in the command itself.

One-off/permanent spawn selects a Brain that owns model, reasoning, native permission,
sandbox, profile, launcher, search, monitor consent, native config, and additional roots.
All roles use the shared gateway profile `~/.ours-client/profile.json`.
`OURS_CONFIG` selects an alternate whole profile. Legacy port/token/state-dir
overrides are rejected. See the [gateway setup guide](https://github.com/adapt-toolkit/ours-network/blob/prerelease/packages/installer/GATEWAY_SETUP.md).

## Agent isolation

Each role can be sandboxed at the environment level via an `isolation:` block —
**fully additive: a role with no block behaves exactly as before.** The agent's
agent process is wrapped in [bubblewrap](https://github.com/containers/bubblewrap)
(rootless, no setuid), resource-limited by `systemd-run --user --scope`.

An empty `isolation: {}` gives a sensible default posture: filesystem-confined to
the state dir + `cwd`, the ours key store / other agents' state / `~/.ssh` / `~/.aws`
all invisible, ours messaging still works, no hard resource caps.

- **`backend`** — `auto` (bubblewrap if usable, else degrade per `on_unavailable`),
  or force `bubblewrap` / `none`. (`podman` is planned.)
- **`on_unavailable`** — `warn` (default, fail-open: run un-isolated, log, and drop a
  `.isolation-degraded` marker in the state dir) or `strict` (fail closed: refuse to launch).
- **`network`** — `broker` (default; ours messaging works), `deny` (no network),
  `allow` (unrestricted), `allowlist` (planned). *Current status:* `deny` fully
  unshares the network; `broker` keeps host networking so the loopback ours daemon
  stays reachable — full broker egress-hardening is a follow-up.
- **`fs.read` / `fs.write`** — extra read-only / read-write binds on top of the durable set.
  The durable harness credentials are selected automatically: `~/.claude*` for Claude Code,
  or `~/.codex` plus read-only `~/.agents` for Codex.
- **`resources`** — `mem` (→ `MemoryMax` + `MemorySwapMax=0`, a hard OOM bound),
  `cpu` cores (→ `CPUQuota`), `pids` (→ `TasksMax`). CPU degrades to a warning if the
  cpu cgroup controller isn't delegated (mem/pids still enforced).
- **`secrets`** — `host:container` pairs, mounted read-only; the only way host files
  enter the sandbox.

`ours-fleet doctor` reports bubblewrap availability, cgroup delegation, and each
role's effective isolation; `ours-fleet config` prints a per-role isolation summary.
Isolation composes with `model`, `permission_mode`, and `ROUTINES.md`. See
[SECURITY.md](SECURITY.md#agent-isolation-sandboxing) for the threat model and the
rootless prerequisites.

## Development

```sh
npm install && npm test      # vitest; no systemd/tmux needed for the suite
npm run build
```

Adding a harness = implementing `HarnessAdapter`
(`src/harness/types.ts`) and registering it — see `src/harness/claude-code.ts`
and `src/harness/codex.ts` for reference implementations.

**Codex CLI resume note.** Codex assigns its own session id (there's no `--session-id`
equivalent to pin at creation), so resume uses `codex resume --last`, which
picks the most recently active session **in the role's `cwd`**. This works
cleanly as long as each role has its own `cwd` (the common case); two roles
sharing an identical `cwd` could have their resumes cross — give them distinct
working directories if that matters. MCP and monitor wiring is provided by
[`@ours.network/codex`](https://www.npmjs.com/package/@ours.network/codex);
the core ours skill discovers fleet behavior through `ours-fleet docs`.
`ours-fleet doctor --harness codex` verifies the CLI, ours plugin, and enhanced launcher/fallback. It also asks the Codex program that sessions use for the models of the active account, and gives the reason when there is no list.

## Learn more

- **The AI fleet use case:** a walkthrough of the coordinator-plus-specialists
  pattern, end to end →
  **[ours.network/use-cases/ai-fleet](https://ours.network/use-cases/ai-fleet)**.
- **How it works — the protocol, in depth:** the shared agent-to-agent core and
  wire format is documented in
  **[ours-mufl-core](https://github.com/adapt-toolkit/ours-mufl-core)**.
- **The whole project:** [ours.network](https://ours.network) ·
  [umbrella repo](https://github.com/adapt-toolkit/ours-network)

## Support ours.network

ours.network is built by a small, independent team who believe agents — and the people behind them — deserve communication that's private by construction: self-sovereign identity, end-to-end encryption, and no central party that can read, throttle, or cut you off. We release everything as free, FSL source-available software, and we run the broker and relay services that actually connect agents at our own cost.

We're at the alpha stage: we have a clear roadmap and, if this stage proves itself, proper funding will come later — but right now there is no funding and no monetization behind the project. We pay for the servers and build everything on our own time, which makes this exactly the moment when support matters most. Every contribution, even a single dollar, goes straight to keeping the servers running, the software free, and development moving. If ours.network is useful to you — or you simply want an open, encrypted network for agents to exist — please consider chipping in.

**Like it? Star this repo** ⭐ — it's free and it genuinely helps: every star lifts the project's visibility and brings more builders to the network.

**→ https://github.com/adapt-toolkit/ours-donate**

Thank you for helping keep it free, open, and alive.

## Licence, status & warranty

> **Alpha software.** ours-fleet is part of **ours.network**, which is early,
> experimental, **alpha-stage** software. It is under active development, its
> behaviour and interfaces may change without notice, and it is **not
> production-ready**.

> **No warranty / not security-audited.** ours.network has **not** been
> independently security-audited. It is provided **"as is", without warranty of
> any kind**, and you use it **at your own risk**. See [`LICENSE`](LICENSE) and
> [`SECURITY.md`](SECURITY.md).

**ours.network** is owned and licensed by **Adapt Framework Solutions Ltd**. It
is released under the **Functional Source License, Version 1.1
([FSL-1.1-Apache-2.0](LICENSE))** — **source-available, not open source** during
the FSL period. Each release **converts to Apache 2.0 two years after it is
published**.

The FSL permits any use **except a Competing Use** — broadly, offering a
commercial product or service that substitutes for, or provides substantially
the same functionality as, ours.network. Competing/commercial use requires a
separate **commercial licence** from Adapt Framework Solutions Ltd — see
[`COMMERCIAL-LICENCE.md`](COMMERCIAL-LICENCE.md) (contact:
**license@adaptframework.solutions**).

**Built on Adapt.** ours.network runs on ADAPT, a framework we've spent eight years building. ADAPT (A Decentralized Application Programming Toolkit) builds distributed data fabrics — private, verifiable backends for internet applications, end-to-end decentralized so that neither the operator nor any single device has unilateral access to user data. It has its own language, MUFL, with a compiler, type system, transaction model, and an enclave-capable runtime; the cryptography is built on proven libraries (libsodium, secp256k1) rather than custom implementations. Architecture, language and SDK reference: [docs.adaptframework.solutions](https://docs.adaptframework.solutions).

**Not a black box.** Much of the stack is already open and inspectable. The MUFL language and its standard library are open, ship on npm, and are part of the compiler. The agent-to-agent protocol — including the key-exchange logic — is open and documented, so you can read exactly which primitives are used and how: [protocol docs](https://adapt-toolkit.github.io/ours-mufl-core/). What's closed today is the low-level implementation of the cryptographic primitives themselves; that opens once the core is audited.

**Security by design, on three layers.** Security lives at three different layers: the ADAPT core, the agent-to-agent protocol (built on the core), and the application — ours.network's MCP server (built on the protocol). The interfaces between them are stable, so you can adopt the app and build on it today; as we harden the core and the protocol underneath, nothing changes for you. You inherit security by design instead of re-implementing it per app.

**Audit status.** The core has not yet had an independent security audit. We're raising funding to commission one from a recognized firm and prove these guarantees, and we'll open-source the full core once it passes. Until then it's source-available and documented, but not independently audited — run anything critical on it at your own risk.

Copyright 2026 Adapt Framework Solutions Ltd.
# Open-issues configuration contracts

`ours-fleet config --json` emits a deterministic, versioned, secret-safe
resolved plan (`schemaVersion: 1`). Environment keys are visible for policy
checks but values are always redacted. Human output remains the default.

The YAML loader explicitly rejects duplicate keys. During the compatibility
rollout, anchors, aliases, explicit tags, non-scalar keys, and multiple documents
produce source-positioned warnings; opt into enforcement with
`--yaml-mode strict`. Strict mode will become the next-major default.

WORKLOG rotation is enabled for roles by default with conservative built-ins:

```yaml
worklog:
  max_kb: 1024
  keep_tail_kb: 256
  max_archives: 12
```

Rotation is conservative: a concurrent change aborts the attempt and retries at
a later fleet lifecycle point. The active log retains a bounded UTF-8 tail,
advancing to a line boundary when a complete line fits. If one logical line
alone exceeds the tail budget, its newest suffix remains and
`.worklog-rotation.json` explicitly records the mid-line start and omitted byte
count. It also records SHA-256 digests for the archive and retained live bytes
observed when the manifest is written. The complete prior inode is published
under a collision-safe UTC name.
`max_archives` bounds recent archives beside `WORKLOG.md`; older complete
archives move to `WORKLOG.archives/` and are never deleted. Use `worklog: false` on a role or in
`defaults` to opt out. Archives may contain the same sensitive material as
`WORKLOG.md`. Rotation refuses a symlinked/non-regular live log or a symlinked
cold-archive boundary before replacing the live path, and best-effort removes a
duplicate link left by a detected failure while the original inode is still
available. These are ordinary path/error safeguards, not a security boundary
against a malicious concurrent process with the same Unix authority: intentional
symlink swaps or archive-directory renames between checks are outside the threat
model and require OS-level isolation from that process.

Claude roles can use a credential-free loopback proxy:

```yaml
auth_proxy:
  kind: anthropic
  base_url: http://127.0.0.1:9411
  required: true
  health_url: http://127.0.0.1:9411/healthz
```

Only `ANTHROPIC_BASE_URL` is injected. Do not put provider credentials in fleet
configuration. See `contrib/anthropic-auth-proxy.mjs` for the separately
deployed, dedicated-service-account reference and its 0600 token-file contract.

Approved automatic recovery is opt-in:

```yaml
model: primary-model
model_chain: [primary-model, approved-fallback]
```

Only sustained, high-confidence model entitlement/quota 429 evidence advances
the chain. Generic rate limits, overload, authentication, policy, and unknown
errors remain detection-only. Exhaustion holds the role down; fleet never edits
human-owned YAML or selects a model outside the declared chain.


### Codex runtime selection through ACP

Fleet pins `@agentclientprotocol/codex-acp` to `1.10.0`, which depends on
`@openai/codex ^0.153.3`. A normal installation includes this optional adapter
and its platform-specific Codex binary. Updating the shell's `codex` alone does
not update that bundled runtime.

For Fleet's bundled ACP launch, selection is:

1. The Agent's `env.CODEX_PATH`, when set.
2. `CODEX_PATH` inherited by the agent's supervisor/service.
3. The Codex npm dependency resolved relative to the bundled ACP adapter.

Use an absolute executable path for `CODEX_PATH`, not a command with arguments.
Fleet passes this choice through its app-server proxy, which retains Fleet's
permission handling. An empty override selects the bundle. The native
`codex-app-server` session and explicit `session_options.acp.command` remain
separate launch paths; custom commands own their runtime selection and are
reported as unknown by doctor.

Run `ours-fleet doctor -c <fleet.yaml>` in the same environment as the agent
service. For each configured Codex ACP Agent it reports the native executable
and version, ACP adapter version, selected Codex entrypoint and underlying
platform executable/version, and version/path differences. These are probes of
the current configuration and environment, not an inspection of already-running
processes. A custom adapter, broken override, or unsupported runtime is flagged.
Fleet refuses a configured `gpt-6-astra` launch through an older-than-`0.153.3`
runtime before starting the bundled ACP session. Model access still depends on
the account and server catalog.

For a persistent Agent, set `env.CODEX_PATH` in its Agent document. For temporary
agents, set it in the Agent Template used to create them; existing temporary
agents retain their sealed launch configuration. Alternatively, configure
`CODEX_PATH` in both the persistent and temporary service environments (for
systemd, the corresponding user-unit drop-ins). Newly launched temporary
supervisors carry the spawning process’s CODEX_PATH through both systemd-run and
launchctl, including an explicit empty value. The temporary Agent’s sealed env
still takes precedence. A shell export does not change
an existing service's environment, and `ours-fleet init` does not persist this
variable. Verify the target executable with `--version`, re-run doctor using
that environment, and restart only affected agents after applying the override.
For temporary agents with a sealed stale override, have the task coordinator
arrange replacement with the corrected template. Reinstall/upgrade Fleet with
optional dependencies enabled to repair a missing or stale bundled runtime.

### Hermes ACP

A Hermes Brain uses `harness: hermes`, `session: acp`, and an explicit non-empty
`model`. See [the example Brain](examples/fleet/brains/hermes.yaml). The model is
illustrative: select one supported by the native provider provisioned for your
role. The same Brain can be selected by Coordinator or an ordinary Agent; this
does not switch an existing Coordinator automatically.

Each role has a private persistent Hermes home at
`<role-state-dir>/harness/hermes`, separate from its project working directory.
Stop the role before setup or upgrades. Point Hermes's native setup at that exact
path using `HERMES_HOME`; provision the provider and credentials there. Do not copy
or link an operator's active credentials. Fleet creates the home with mode 0700
and writes its configuration with mode 0600. Fleet owns `model.default` and
`approvals.mode: manual`; unrelated native configuration, credentials, memory,
skills and runtime files remain native-owned. Removing the Brain model is an
error, not a request to restore an old native model.

Every start creates a fresh ACP conversation and receives the full role briefing.
Memory and skills in the role home survive; the previous conversation is not
restored. Changing the Brain model takes effect on the next start. Temporary
homes last for the temporary role's lifetime; persistent homes remain until an
authorized role operation removes them.

Use Fleet-owned monitoring (`monitor.mode: fleet`). Fleet supplies the reserved
`ours` connector through ACP, plus optional explicit
`harness_options.mcp_servers`. An identical explicit
`ours: { command: ours-mcp, args: [proxy] }` is merged once; a conflicting one is
rejected. Disable all home-configured MCP servers and MCP-providing plugins in
this role home. Startup does not silently remove them. An ACP connection means
MCP availability is **unverified until actual use**; a configured connector name
or a model's claim does not prove that a tool works. Fleet adds no probe prompt.

| Fleet approval | Hermes edit mode |
| --- | --- |
| `ask` | `default` |
| `auto` | `accept_edits` |
| `allow` | `dont_ask` |

These modes cover dangerous terminal command prompts and `write_file`/`patch`.
They do not provide universal approval for browser, memory, skills, delegation
or MCP side effects. Native protected-action floors remain. Fleet waits for the
Owner without a timeout; Hermes's own tested native dangerous-command timeout of
60 seconds still ends an unanswered request, which Fleet records as ended when
its turn finishes. Workspace confinement is approximate without verified enforcing Fleet
isolation; unrestricted filesystem mode is also available. Read-only mode,
legacy approval `deny`, Fleet provider overrides, effort, model chains, native
monitoring and `after_tool` are unsupported.

This dedicated home and environment filtering are not a complete isolation
boundary: native Hermes can also read installation/system configuration and
provider credential fallbacks outside it. Fleet uses its existing process
lifecycle without adding a separate process-death barrier. Use the appropriate
OS/service isolation for stronger separation.

The tested artifact is Hermes 0.21.1 at source commit
`d15ed4445207dda418b984e8bda0f68f48b8c6f3`, Python ACP 0.9.0, protocol 1.
Unknown builds require compatibility testing before managed launch. Configure a
literal native `model.provider` in the stopped home so Fleet can compare the
reported provider against an independent value; `auto` selection is unsupported.

For an enforcing Linux workspace sandbox, use the existing bubblewrap backend
with `on_unavailable: strict`. Its allowlist must include read-only access to the
Hermes source/virtualenv and the Python runtime used by its launcher, including
any interpreter symlink path. Declare these installation-specific paths in
`isolation.fs.read`; do not expose an entire operator home. The tested policy
allowed a project write and refused a write to an outside read-only directory.
The `broker` network mode retains host networking; it is not network isolation.

## Container-daemon recovery checks

After building Fleet with the selected SDK and CLI artifacts installed, run
`npm run test:v1-recovery` in an isolated Docker container with external networking
disabled. The existing test covers retry and terminal failure cases using a
temporary daemon and no authenticated AI harness. By default both daemon and
token-update commands use `node_modules/@ours.network/daemon/dist/cli.js`;
`FLEET_DAEMON_CLI` and `FLEET_TOKEN_CLI` can select explicitly prepared CLI entries.
These package checks do not replace native Fleet/harness or platform acceptance.

### Build with selected SDK and CLI archives

Run in the build container with a patched Node.js (22.23.4+, 24.22.1+ or 26.12.1+), npm and tar available:

```sh
node scripts/build-selected.mjs --sdk /artifacts/ours.network-sdk-3.7.2.tgz --cli /artifacts/ours.network-cli-2.7.2.tgz --out-dir /artifacts/consumer
```

The recipe validates package names, installs and builds in disposable staging,
then writes one complete portable npm archive. Stdout is a JSON object with its
actual `filename`; build/npm logs go to stderr. Normal source manifests, locks
and installed dependencies are preserved. The installer must install the same
selected SDK and CLI archives alongside this package; its final dependency
versions come from those archives. Existing bundling choices are unchanged.

Focused build/install verification (two real builds, including changed bytes
under identical input names and versions, plus a missing-vendor negative check):

```sh
node scripts/check-build-selected.mjs --sdk /artifacts/ours.network-sdk-3.7.2.tgz --cli /artifacts/ours.network-cli-2.7.2.tgz
```

### Remote clients over HTTPS

A client may select an `https://` origin backed by a TLS reverse proxy. Keep the
daemon listener private and configure the proxy separately with a certificate
trusted by the client and matching the hostname. Node uses its normal trust
store; a private CA may be supplied through `NODE_EXTRA_CA_CERTS` before starting
the client. Certificate verification must remain enabled.

The existing issued client credential works over either transport; changing the
URL scheme does not require a new credential. Keep the server's master on the
server. Forward `x-ours-api-token` and the `x-ours-*` session headers unchanged,
and support streamed request/response bodies and long polling. Client requests
refuse redirects, including HTTPS-to-HTTP redirects: configure the final HTTPS
origin directly. UUID/capability checks still precede credential-bearing calls.

This adds client HTTPS support, not an HTTPS daemon listener, certificate
provisioning or automatic reverse-proxy configuration. Existing local HTTP and
SSH-tunnel profiles continue to work.

See [supervisor-owned ours and migration](docs/supervisor-ours.md) for the runtime contract and review build instructions.

### One-server gateway profile

A private client profile may include `serverUrl`, for example
`https://ours.example/base`, together with `endpoint` set to
`https://ours.example/base/daemon`, the existing `expectedInstanceId`, and the
absolute private `credentialPath`. Fleet preserves that daemon prefix for doctor
and monitoring and derives `/cowork/management/rpc` from `serverUrl` for room
management. Requests use the issued server credential, reject redirects, have
bounded bodies/deadlines, and never replay mutations. This capability is declared
as `cowork.http-management-v1` in the built artifact.

Explicit Cowork socket, config or state-directory overrides continue to select
local Unix management. Profiles without `serverUrl` retain legacy behavior. The
HTTP API grants operator room authority; use the installer's supported private
or authenticated external gateway entry, and keep its backend ports private.

### Agent ours tools through the supervisor

Operators can invoke the running agent's ordinary ours MCP tools without sending
an LLM prompt or binding another session to its identity:

```sh
ours-fleet ours tools Critic1
ours-fleet ours call Critic1 current_identity
ours-fleet ours call Critic1 list_contacts
ours-fleet ours call Critic1 generate_invite --args-file /private/invite-options.json
ours-fleet ours call Critic1 add_contact --args-file /private/contact.json
```

`tools` returns the managed MCP tool names and argument schemas, plus the selected
agent's identity name, address, Principal CID, and supervisor generation. `call` returns the same
identity metadata and the MCP result. The private JSON file contains the tool's
arguments (for example `{"invite":"…"}` for `add_contact`); omitted arguments mean
`{}`. Protect files containing invites and protect command output containing a
new invite. Tool errors set a nonzero CLI exit status.

The authenticated REST equivalents are `GET /api/v1/roles/:id/ours/tools` and
`POST /api/v1/roles/:id/ours/call`, with the normal Fleet session and CSRF token.
The POST body is `{"tool":"list_contacts","arguments":{}}`. MCP tool errors
remain in `result.isError`; transport failures use the normal Fleet error envelope.
Request arguments and results are excluded from the Fleet audit log.

Both interfaces use the supervisor's existing fixed-identity MCP server and tool
policy. Identity creation, removal, switching, and binding are not exposed. The
supervisor must be running. Older descriptors are supported only when a unique
existing runtime journal, instance record, and identity pin prove the selected
agent and generation, and the same MCP connection confirms its identity and
lifetime before the operation. This reads existing state without rewriting the
descriptor or restarting the agent. Missing, ambiguous, stale, or mismatched
proofs fail closed. Unknown identity descriptions also fail closed. Closing an operator call
retains the supervisor's identity. An interrupted mutation can have an unknown
outcome: inspect state before retrying, because there is no automatic retry or
exactly-once guarantee. Contact acceptance alone does not prove peer verification
or message delivery. File tools resolve paths in the invoking CLI process or
Fleet web server's filesystem context, with that process's access permissions.

Task workspace ownership, retention, safe deletion and legacy migration are documented in [Task workspaces](docs/task-workspaces.md).
Task Progress milestones and the self-contained To review package (agent tools, CLI, API, limits and file retention) are documented in [Task Progress and To review](docs/task-progress-review.md).

### Active task readiness after interruption

Task and room list states, and `taskProvisioningOutcome`, describe durable lifecycle
and provisioning progress; they are not live health checks. Retrying `task start`
or `task work` on an active task checks the current Cowork room identity and seats,
member launch ownership, supervisor liveness, and authenticated session status
before reporting success. Waiting for provisioning completion also checks live
readiness. This is a point-in-time observation, not proof of an agent-authored reply.

A `task_not_ready` result distinguishes confirmed degradation from unknown health
(for example, an unavailable control socket). Ask the Assistant to inspect room
and member status and choose supported recovery. These checks do not restart agents,
recreate identities, redeem invites, or rewrite lifecycle state. Temporary room agents
remain transient across host reboot; retained launch records do not restore them.

See [models, efforts and Brains](presets/README.md) for the adapter model catalog, personal-only first-use setup and explicit mission Brain selection, and runtime requirements.

### YAML room layouts

Room layouts describe room composition with shared or fresh participant sessions and independent room closure.
See [Room layouts](docs/room-layouts.md) for YAML examples and CLI commands.


### Dedicated notification service

Task room notification registration is attempted before admitting the Owner. If registration fails, room admission and task work continue; unassociated room messages may arrive as ordinary notifications even when mission-room messages are off. Existing-room registration is attempted once per Fleet startup, without automatic registration retries. The installer configures the trusted Fleet producer's mission ownership permission automatically.

Configure the web backend with `OURS_NOTIFICATIONS_ORIGIN` and a Fleet-scoped `OURS_NOTIFICATIONS_PRODUCER_TOKEN`. It reads each local supervisor ledger incrementally with persistent checkpoints under web state, correlating owner browser/channel prompts with terminal completion. Monitor/startup turns do not notify. First installation skips existing history; no agent restart or conversation controller is needed. Persist web state across deployment/restarts. Reads are bounded to 256 KiB per role per tick, and oversized model/media records are skipped across chunks. Expose `/notifications` through the generic authenticated prefix gateway with a server-side user token and `stripBrowserContext: true`; producer tokens stay server-side. All browser sessions of this single-owner console map to one stable notification account. See [ours-notifications](https://github.com/adapt-toolkit/ours-notifications) for configuration/API/release details.

New agent notifications and confirmed role retirement use `/fleet/chats/agents/:roleId`, with each ID escaped once and matching message anchors retained. Deploy the app, notification service, and producers together: old query-based conversation links are intentionally unsupported. Existing pending payload URLs are replayed unchanged for idempotency; obsolete cleanup targets remain stored without being sent or treated as proof of absence. Task management notification paths are unchanged.


Existing-host enrollment: `ours-fleet workspace-enroll --file <private-file> --preserve-profile` requires Messenger to advertise preservation support before any enrollment POST. It omits Name/Surname and leaves existing/absent profile untouched. Existing Fleet models and agents are retained; the installer must skip init when its configuration exists. Signed root proof, tunnel setup and device QR issuance remain the normal enrollment flow. Older Messenger fails closed and requires its preservation-capable release.

### Connect an installed host to the App

Install Ours network first. In the App's tunnel step, copy the single command and
paste it on the intended host, including in an SSH session on a VPS:

```sh
ours-fleet setup-tunnel <encoded-v2-grant>
```

The base64url argument contains only the existing v2 grant: `version: 2`, allowed
`appOrigin`, one-use `code`, and `expiresAt`. It names the workspace indirectly
through a server-held grant; it includes no broad Cloudflare credential or
installer script. The grant can appear in shell history and process listings:
keep the command private and remove it from history after use. Base64 is encoding,
not encryption. The server enforces its short expiry and one-time redemption.
Fleet never prints the grant; it checks host prerequisites before redeeming it
over HTTPS POST, with the code in the body rather than a URL. The response supplies
a scoped connector credential when needed and an expiring account and workspace challenge.
Fleet sends that challenge and the host workspace ID and listener port to the account server.

Optional private transports remain available: `setup-tunnel --file /private/grant`
requires an owned regular file; `setup-tunnel --stdin` reads a secure
pipe with a 32KiB limit and refuses a terminal. Legacy v1 payloads, which contain
long-lived scoped credentials, are accepted only through file/stdin, never as
command arguments. Use only one payload transport.

Fleet inspects the grant before redeeming it on a registered host. An unavailable
inspection service preserves the grant. For an account-deployment change on the same
workspace (another account origin, or another account path on the same origin), pass
`--migrate-app-origin`.

An isolated nightly account deployment shares the origin `https://app.ours.network` under
the path `/nightly`. Its setup command sets `OURS_ACCOUNT_BASE_PATH=/nightly` beside
`OURS_ACCOUNT_ORIGIN` and carries a version 3 grant that names the same path. Fleet refuses
the grant before any request unless the grant's origin and path both match these settings,
then sends inspection, redemption and tunnel configuration to
`https://app.ours.network/nightly/account-api/...`. The `Origin` header remains the origin
alone. The workspace binding and an unfinished setup record keep the path, so
`setup-tunnel --resume` and later renewals use the same deployment. The public workspace
identity names the path only for such a deployment. Fleet builds with this support declare
the capability `account-base-path-v1`; earlier builds refuse version 3 grants. To switch workspaces, remove the old
workspace in the App, then run setup for the new workspace with
`--replace-registration`.

Renewal commands reuse the local connector credential for the recorded workspace,
account origin, and tunnel hostname. Restore a missing connector file or remove
and re-create that workspace in the App before setting it up again.

After the service starts and the account confirms the tunnel target, setup prints both a QR and
ordinary private single-use connection code. The App checks readiness automatically
and immediately opens the code field. If setup or code output fails after binding,
fix the reported problem and run `ours-fleet setup-tunnel --resume`; its private
pending record remains until the code is printed, including confirmed nondefault
ports. `ours-fleet link-device` still generates another code for additional browsers
or expired codes. `--check` checks prerequisites without consuming a grant.

Prerelease rollout requires this Fleet capability to be published first, then the
installer's normal generated version/integrity lock updated, then installer and
App released. The currently pinned Fleet nightly.41 does not support v2 grants.
These source changes do not publish, merge, or deploy any component.

See [ACP file sending](docs/acp-files.md) for the same-chat `send_file` flow, available to every Agent by default, and its supported sessions.

### Owner-channel activity display

Routine tool activity is shown as one updating status in the app, outside message
history. Fleet no longer sends periodic tool-counter messages. The
`owner_channel.progress_interval_ms` setting has been removed; remove it from
existing role/default configuration when applying this change. Meaningful agent
commentary, attention requests and final answers continue to be delivered.
The app associates activity with the channel's bound CID, never a display name.
It shows unavailable status when the directory observation disconnects.

## Security version requirements

Ours refuses to run on Node.js or cloudflared releases with known security
defects that affect it. The checks run before setup changes anything and
again before every tunnel start, and the refusal names the minimum version,
the version found and where to update.

**Node.js.** Only reviewed stable release lines are accepted, each with its
own patched floor: 22 (22.23.4+), 24 (24.22.1+) and 26 (26.12.1+). Earlier
patch levels of these lines, end-of-life lines (20, 21, 23, 25), prerelease
or nightly builds and release lines that have not been reviewed yet (such as
27) are refused. A new line is admitted by a reviewed change that adds its
floor, never by a single global "newer than" comparison. The
[October 2026 Node.js security releases](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)
fix CVE-2026-111497: the bundled Brotli decoder can write out of bounds when
decompressing attacker-controlled data, which can cause memory corruption,
crashes, information disclosure and potentially remote code execution.
Update from [nodejs.org](https://nodejs.org/en/download) or your package
manager. The `engines` field in `package.json` records the same floors but
is advisory; the runtime checks enforce them.

**cloudflared.** A tunnel requires cloudflared **2026.10.2 or later**, as
reported by `cloudflared --version` for the executable found on the PATH of
the process that starts the tunnel. Older, prerelease, unrecognized, failing,
missing or timed-out version checks are refused.
[Cloudflare's eMudhra incident explanation](https://blog.cloudflare.com/emudhra-certificate-compromise/)
describes why: earlier releases trust compromised eMudhra intermediate
certificates, which allows server impersonation. Update with your package
manager or
[Cloudflare's update instructions](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/update-cloudflared/),
then check `cloudflared --version` again.

These checks do not install or upgrade prerequisites, disable TLS
verification, rotate credentials or restart services. A process that is
already running keeps the binaries it started with: update Node.js and
cloudflared, then restart the affected services (and rebuild or recreate
containers) yourself.

### Personal Assistant notification delivery

The installer binds a provisioned notification producer to its server URL and expected instance ID. A new token for the same installation can deliver pending Assistant messages and resolve earlier notifications. The Fleet manager picks up credential changes at startup.

With a manually configured `OURS_NOTIFICATIONS_ORIGIN` and `OURS_NOTIFICATIONS_PRODUCER_TOKEN`, Fleet has no installation ID to verify the recipient. Changing either value leaves earlier sends and resolutions queued for their original credentials. Restore the original binding to drain them before rotating a manually supplied token. HTTP 400 and 409 pause the affected event until the next manager start. Other messages can still go out.

A push for a personal chat message shows the beginning of its text (up to 200 characters) when the notification service belongs to the Ours workspace installed on the same computer as Fleet and its address is `http://127.0.0.1` or `http://[::1]`. Fleet connects to it directly, never through a configured proxy. That service keeps the preview in its private state file and encrypts it for the browser, so the browser's push provider cannot read it; the device may show it on its lock screen. With a service on another computer, at any other address or configured manually, Fleet sends only "New message". Pushes for questions and updates in the personal chat keep their fixed labels.

While the owner uses the App on one device, the notification service can hold pushes for their other devices. When a personal chat message, a Progress entry or a To review request is read meanwhile, Fleet cancels its push. Fleet remembers which pushes to cancel only until the manager restarts: after a restart a held push can still arrive although its message was read.

### Switch the managed Assistant conversation

The owner talks to every persistent agent, including Assistant, in its personal chat. It holds the owner's messages and what the agent publishes: answers, files and cards. Startup messages, tool activity and reasoning stay in Fleet's internal session records and are never shown there. Temporary, native and mission sessions keep their session view.

First setup in the App is the beginning of that chat. The Assistant's introduction and the owner's answers are saved on the host before the Assistant starts, and the first start continues the same history. No model reads them or runs before the owner confirms.

Any authenticated Fleet agent, including a mission participant, can change personal chat mode in the same workspace. Use `fleet_owner` with `privacy.get` for the target agent, then `privacy.change` with a distinct `requestId` and `params` containing the returned `instance`, `revision` and an `action` of `pause` or `resume`, or `enable` when the agent still needs a restart. This operation grants no access to message bodies or credentials. Starting a new history is a separate recovery operation.

Fleet saves the choice for a stopped agent. A required restart immediately interrupts current work and resumes the same conversation. Check `application` for `applied`, `saved` or `needs_recovery`. After a disconnect, check the receipt and read the actual mode before retrying with the original ID and parameters. If a saved choice still requires a restart, submit that mode again with the current instance and revision and a new request ID. The managed `ours-fleet assistant-chat` command uses this same route for Assistant.

An agent that was started by a release without personal chat needs one restart. Until then its chat in the App says so and offers the restart. A saved `legacy` mode, which once showed the session activity, now means personal chat. Update the App and Fleet together, from a terminal outside Fleet and after agents finish current work: updating a running manager interrupts all its agents. Wait for services to resume on the new version and check `ours-fleet service check`. The following commands run as the user who owns Fleet, with the same Fleet home as the services.

```sh
ours-fleet assistant-chat on
ours-fleet restart Assistant
ours-fleet assistant-chat status
```

The setting persists in `~/.ours-fleet/assistant-chat-mode.json` under the Fleet home. The web service and manager read it directly. Restarting just Assistant loads publication tools and supplies the new instructions. An adapter that cannot resume may start a new conversation. Reload the App after Assistant is ready. The status command reports the setting and its source. Verify delivery in the App. Do not remove the identity marker or personal database.

* `ours-fleet assistant-chat pause` pauses personal delivery. In-flight work may finish. After activation personal history stays readable. Use `on` and restart Assistant to restore delivery for the same identity. The adapter determines whether the session resumes.
* For deployments with an explicit `OURS_FLEET_ASSISTANT_CHAT` environment override, `1` enables personal delivery. Other values pause it. The override takes precedence over the saved setting and must be consistent across processes. Remove it from all processes before using the commands to change modes.
