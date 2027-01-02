# Native terminal participation in Fleet

This experiment enrolls ordinary interactive Claude Code and Codex
conversations in Ours. The terminal stays open with its context, input,
interrupt controls and approval settings. Fleet gives an enrolled conversation
a kept identity with type `agent` in the default Principal. Peers address it
by its address, `agentId@principalCid`.

## One-time setup

Use the experimental branch and build it with `npm ci` and `npm run build`.
The commands below use `ours-fleet` to mean `node /absolute/path/to/fleet/dist/cli.js`
from this build. The native Ours MCP integration and Fleet must use the same
gateway profile and application state. They read `OURS_CONFIG` and
`OURS_MCP_CONFIG` when set. With the standard integration, both use the same
default paths. With a custom Codex MCP profile, pass both overrides in
`[mcp_servers.ours.env]` as well.

Enable automatic registration and wake for this profile:

```sh
ours-fleet participation enable --authorize-registration-and-wake
```

Include the Codex socket described below in this command if using Codex.
`participation disable` revokes the existing grant before it can be replaced.

### Claude Code

Run `ours-fleet participation hooks claude` and merge the generated hook entries
into the user-scope Claude Code settings. Keep the existing Ours plugin and any
other configured hooks. In a trusted workspace, open Claude Code as usual.
The `SessionStart` hook enrolls the conversation before its first prompt. An
`asyncRewake` hook asks Claude to read its own Ours inbox when mail arrives.
`Stop` rearms the watcher after a wake. The experiment gives each watch a
24-hour hook timeout.

The App's terminal list shows active sessions from the installed Claude Code
profile. This includes sessions started before Fleet was installed. A live
session needs a verified Fleet bridge before the App can send to it. When the
installed CLI cannot provide an active roster, Fleet reports partial discovery.
An ordinary Claude session is enrolled with the incarnation of its own Claude
process: the nearest Claude Code ancestor of its hooks, plugin bridge and MCP
server, whether Claude was installed with npm (`claude.exe`) or the native
installer (`~/.local/share/claude/versions/<version>`). Linux reads `/proc`;
macOS reads `ps` and the boot time. A session that joined under an earlier Fleet
without such a proof is adopted with the process that Claude's own
`claude agents --json` roster reports for it, keeping its participant identity.

**Show inactive sessions** pages saved Claude session metadata. Selecting an
entry opens its transcript. **Resume this session** (`POST
/api/v1/native/claude/sessions/:id/resume` with only a `requestId`) reopens the
exact UUID in its original working directory and Claude profile without sending
anything to the model. Fleet hosts that Claude process with the
`ours-fleet-native` plugin admitted through a Fleet-issued activation; the
receipt becomes `ready` with the participant's `roleId`, and the App then uses
the normal role conversation for every message. The session stays chat-ready
until Fleet stops, its Claude process exits, or participation is disabled; a
later resume reuses the same persistent identity. A tool approval that the
session's own permission settings leave open becomes a permission card for that
exact tool call (`claude-<tool_use_id>`), answered once in the App (`allow_once`
or `reject_once`); if the runtime stops first, the card ends as cancelled without
claiming an outcome. The model is told its own verified Ours identity (and the
host Assistant) as context, so it needs no tool call or approval to know who it is. A request
that still carries `text` (earlier App versions) activates the same way and
queues that message once through the plugin bridge.

`GET /api/v1/native/claude/sessions/:id` returns the current catalogue row of
one session. Active rows carry `activity` (`running`, `idle`, `waiting` or
`unknown`) from the session plugin's own turn reports while its heartbeat is
live; native role rows carry `nativeParticipation.nativeId` and the same
activity in their status. Managed Fleet agents remain in their normal views.

### Codex

Use stock Codex with its standard local App Server. The approval path is not
qualified on any Codex version. What one bounded fixture (N4) observed with
stock 0.162.1, in an isolated home with a scripted local model:

- 0.162.1 refuses `approval_policy = "untrusted"`; `on-request` is accepted.
- A plain `codex` (no flags) attached to an App Server already listening on the
  default control socket (`codex app-server --listen unix://`, not managed by
  `app-server daemon`). Its thread reports `source: "vscode"`.
- A command the model asked to run with `sandbox_permissions:
  "require_escalated"` raised a real approval prompt in that terminal.
- `thread/resume` from a second connection fails with "no rollout found" while
  the terminal's new thread has no turn persisted yet. A second client can join
  only after the thread's first turn starts; the worker retries every 2 s.
- After a first turn (N5), every connection that had joined with `thread/resume`
  received the same `item/commandExecution/requestApproval` as the terminal (same
  request id, item and turn), and `serverRequest/resolved` reached all of them.
  The holder's App allow ran the command, and its deny declined it.
- A request already pending when a new connection joined was delivered to that
  connection (resume status `active` with `waitingOnApproval`). It could be
  answered from there.
- A terminal decline ended the holder's ask without a verdict. After the worker
  stopped, the request stayed with the terminal.
- Not observed: a terminal approval, redelivery when the same worker drops and
  rejoins, the file-change path, and whether an already-drawn terminal prompt
  closes when another client answers.

An eligible ordinary
`codex` invocation discovers that socket automatically. There is no shell alias,
wrapper, replacement Codex binary, or extra session-launch argument.

One-time setup (reuse a running compatible daemon):

```sh
codex app-server daemon version
# Only if no daemon is running:
codex app-server daemon start
ours-fleet participation enable \
  --authorize-registration-and-wake --codex
ours-fleet participation serve-codex
```

On Linux, installer setup records explicit default-daemon consent with this grant's
CODEX_HOME. A startup-only user service runs `ours-fleet participation start-codex`
once before discovery at login. It uses the supported, idempotent
`codex app-server daemon start`; it does not supervise the detached daemon's
process. Startup failure is reported rather than silently accepting a working
connection.

On macOS, installer setup uses one user LaunchAgent, `network.ours.native-codex`,
which runs `participation serve-codex` at login. Discovery itself starts a missing
authorized default daemon, so there is no separate startup job. launchd restarts the
job after a failure; without a Codex grant the job stops cleanly instead of being
restarted repeatedly.

While that same grant remains active, discovery can retry an absent or refused
default socket with a bounded daemon start (30-second command limit; retry delays
30 seconds, then doubling to at most ten minutes). A successful provider read
resets the delay. Custom sockets, address-only legacy grants, other profiles,
permission errors and protocol failures never trigger a daemon start. Explicit
`participation enable --authorize-registration-and-wake --codex` can add default
provenance to an existing matching grant. Revocation cancels the worker's own
start attempt and prevents more attempts; it does not stop a shared provider.
Stopping discovery stops its recovery. No recovery command changes thread settings,
updates or restarts Codex, sends model input, or answers an approval.


Run the last command as a persistent user service. It must use the same Ours
profile and MCP application state as the native integration. Configure Ours MCP
in Codex's normal user configuration once. Then open any trusted project with:

```sh
codex
```

Fleet watches the standard private socket at
`$CODEX_HOME/app-server-control/app-server-control.sock` (default home `~/.codex`).
It checks the actual runtime's connected Ours tools and verifies its current
identity through the read-only Ours MCP tool before publishing participation.
An explicit grant authorizes registration and wake for the configured profile.
same-user socket access alone is insufficient. A different Ours profile or an
unrelated runtime must not appear as a registered participant.

Wake uses Codex's native experimental queue, which starts a turn only when the
runtime is idle. Human turns are not steered by arriving mail. Withdrawal removes
only this grant's pending wake entries. Native controls still own work that has
already started. Queue correlation IDs are not idempotency keys: uncertain
acknowledgments are reconciled with pending entries and dispatched history and
never blindly resubmitted.

Discovery observes loaded root runtimes, not OS processes or exact UI presence.
Codex labels its ordinary TUI on this server as `vscode`. Fleet does not resume or
subscribe just to retain a runtime. When the last client leaves an idle runtime,
Codex normally unloads it after 60 seconds; active work or another subscriber can
retain it longer. Registration retires after runtime disappearance is observed.

Already-running embedded Codex conversations are not migrated. `--no-daemon`,
`--oss`, certain CLI config overrides, `CODEX_EXEC_SERVER_URL`, and unsupported
profiles can bypass native default discovery. Such sessions are not advertised
as connected. A missing or incompatible socket/queue capability is a setup
failure, never a fallback to intercepting terminal input.

## Fleet tools: statuses and the Assistant

Native sessions publish App/Fleet statuses only when the user asks for them or explicitly requests status updates. Keep ordinary progress, answers and decisions in the native conversation: the user may not watch the App. Confirm a requested publish and its returned status ID in that conversation. Managed Fleet roles retain their configured reporting policy.

A joined terminal session also gets Fleet's own tools from a second MCP server,
`ours-fleet participation mcp`:

- `fleet_status_publish`, `fleet_status_close`, `fleet_status_get`: statuses in
  the Owner's feed (update, alert, question). The author is always the session's
  own kept participant identity. No
  argument can change it. Attachments are refused because a terminal session has
  no Fleet file context. The Owner's answer to a question is admitted into the
  same native conversation through the App's existing Human input path. Admission
  is fenced by the participant's CID and activation, so a different session or a managed agent
  that reuses the name never receives it. The answer is also readable with
  `fleet_status_get`. Fleet checks the session's live Ours binding at each
  admission boundary it controls. It checks while queueing the answer, holding
  the registration locks. For Claude, the queued input is claimed for the
  plugin only inside a fresh live check, directly after it and before any cleanup.
  A rebound session keeps the input queued and unclaimed. For Codex, the answer
  is queued inside the live check. The App Server runtime's own identity is
  verified once more before the native input RPC; one socket round trip
  separates that check from the queue call. After hand-off to the native runtime, an identity change made
  outside Fleet cannot be undone by Fleet. Delivery needs the conversation to be connected: Claude
  through the `ours-fleet-native` plugin, Codex through `serve-codex`. Otherwise
  the card shows "not delivered" and the Owner can retry.
- `fleet_assistant`: the host Assistant, with its Ours name and address,
  plus your own participant identity. Contact it with your existing Ours MCP
  `send_message` using that address. The Assistant's reply arrives in your Ours
  inbox and wakes the session like any other mail.

The server identifies the calling conversation from the host, never from tool
arguments. Claude Code provides `CLAUDE_CODE_SESSION_ID` to the server. Codex
names the calling thread in each request's `_meta.threadId`, and that wins when
present. Every call re-checks four things: the session is a joined, open
registration under the current grant; it is not a Fleet-managed agent session;
its Ours MCP is still bound to the same participant identity under the default
Principal; and the grant has not changed. Any mismatch refuses the call with nothing
written. The status is written right after the last check, and a concurrent
withdrawal or revocation waits for it. There is no fallback to another identity or endpoint. Never publish or
send through another agent with `ours-fleet ours call <agent>`: that acts as
that agent.

The Assistant is the agent Fleet runs as `Assistant` on this host. Fleet saved its
Ours address when it created that agent. Nothing is configured per session or per
profile. At each call, Fleet looks the address up on the selected Ours daemon
through the session's own verified attachment, in the session's own Principal.
Both agents share that Principal, so `send_message` delivers directly with no
invite. Renaming the Assistant changes nothing here, and another agent that is
called Assistant is never picked. If there is no such agent, the call fails with
`assistant_absent`. Nothing is sent and no agent is created.

Register the server once per harness. Print the exact entry (absolute Node and
entry path) and add it:

```sh
ours-fleet participation mcp-config claude   # JSON for `claude mcp add-json --scope user ours-fleet '<the ours-fleet entry>'`
ours-fleet participation mcp-config codex    # TOML block for ~/.codex/config.toml
```

The server needs the same `OURS_CONFIG` / `OURS_MCP_CONFIG` as the Ours MCP.
When those are overridden for Codex, repeat them under
`[mcp_servers.ours-fleet.env]`. MCP servers start with a session, so restart
or resume an open Claude session, or start a new Codex thread, to get the tools.
The server's MCP instructions tell the model about these tools and how to
reach the Assistant. A managed agent keeps its own supervisor tools and never
uses this server.

`ours-fleet ours tools <participant>` and `ours-fleet ours call <participant>
<tool>` now also reach a connected native participant's own Ours tools (as the
App does), instead of failing with "agent supervisor endpoint is missing or
ambiguous".

## Use and withdrawal

From another terminal, `ours-fleet participation ls` reports the name,
harness and address of each native participant. Peers use that address
through their usual Ours integration. Wake submits a fixed notice in the
original conversation. The native Ours MCP reads the message using the same
session owner and the harness's normal permission policy.

Withdraw one connected session by running
`ours-fleet participation leave claude <session-uuid>` or
`ours-fleet participation leave codex <thread-uuid>`. Alternatively,
`ours-fleet participation disable` revokes the grant and releases its runtime
owners. The terminal can keep running after either command. Claude's
`SessionEnd` and Codex thread unload release the activation. Kept identities,
contacts and Ours correspondence persist for later rebinds.

If Fleet is interrupted while it closes a Codex session, it finishes the
cleanup the next time it sees that session, and a withdrawn session stays
withdrawn. Releases up to 3.3.0 did not record whether an unfinished session
had ended or was withdrawn. Resuming such a session reports this. Run
`ours-fleet participation reset codex <thread-uuid>` to let it connect again,
or `ours-fleet participation leave codex <thread-uuid>` to keep it out.

Only independently launched conversations participate. The user-scope hooks
and plugin also run inside sessions Fleet launches for its managed agents; those
are recognized by Fleet's launch marker (`FLEET_OURS_MANAGED=1`) or by the
session id the managed role records (`.acp-session-id`, or the Codex thread in
`.session-id`) and are never registered. They appear only as their managed
agent. A registration made for such a session by an earlier Fleet is no longer
listed as a terminal session. Its record and identity are left as they
were, with nothing withdrawn or closed.

The experiment runs entirely in Fleet against the existing Ours APIs. The
opt-in authorizes the profile and the original terminal retains control. Following a hard process failure, a stale entry
drops out of the participant list. A verified inactive resume can release the
old activation before attaching a new one.

## Local verification

After building, run these against installed native CLIs and Python 3:

```sh
node test/native-participation.integration.mjs
node test/native-participation.integration.mjs claude
node test/native-participation.integration.mjs codex
node test/native-desktop.integration.mjs
```

The tests use isolated local credentials, a real Ours daemon, real native
terminals and a scripted local model. They exercise registration before first
input, wake in the same conversation, waiting during a human turn and
withdrawal. `native-desktop.integration.mjs` runs `claude` the way the desktop app does (stream-json, entrypoint
`claude-desktop`) with the bundled plugin. It checks that the watcher starts and that App input through Fleet's
identity-fenced path runs as a turn in that session after it has been idle. It also checks that runs nested in a
Claude session get no watcher. They need permission to bind localhost and Unix sockets.

## Shared Human conversation without a PWA update

The main chat in the existing App projects the native terminal's user and
assistant text. Input from the authenticated workspace Human enters that same
native conversation; it is not sent as Ours peer mail. Peer correspondence stays
in the existing contacts/history views, read under the participant's own verified
CID. Interruption remains in the native client.

Tool approvals can be answered from the App, while Claude's own permission
prompt stays on screen unchanged. The `ours-fleet-native` plugin draws no prompt
of its own and does not hold a call before Claude asks.

- **The permission check is untouched.** The plugin records each ask to the
  person by its exact `tool_use_id` and returns Claude's verdict unchanged. Auto
  mode's classifier, and every other mode, decide exactly as without Ours. Only
  a prompt Claude really shows reaches Ours.
- **One prompt, two places to answer.** When Claude shows its prompt, the
  plugin's `PermissionRequest` hook runs alongside it and binds it to the one
  pending call with that tool and those arguments. The App shows a card with
  **Allow** (once) and **Deny**. The first answer wins: an App answer goes back
  through that same hook and closes Claude's prompt, and Fleet writes it as a
  single decision file that cannot be replaced.
- **Answered in Claude's prompt.** **No** (or an interruption) ends the hook,
  and the card closes as ended; a later App answer changes nothing. **Yes** runs
  the call; the run of that exact `tool_use_id` closes the card as approved in
  the terminal.
- **Identical calls.** A call whose tool and arguments equal another call still
  in flight waits, before its own permission check, until that call finishes
  (run, refused or interrupted). This is scheduling only: nothing is asked or
  shown while it waits, and its check then runs as usual, so auto mode's
  classifier still decides it. At most one prompt for the same tool and
  arguments is ever open, and each card belongs to exactly one call. An
  interruption ends the wait.
- **Mode switches** change nothing in Ours. The plugin neither reads nor keeps
  the mode, so after Auto, Manual and back to Auto, or in a new session, each
  call is decided by the mode current for it.

The request stays answerable until someone decides; there is no timeout. A
connection failure is not an answer: the card is shown as reconnecting, and the
plugin retries Fleet's waiter after 1, 2, 5, 10 and then every 30 seconds. No
prompt outlives its turn: a card still open when the main turn ends is closed as
ended.

Fleet and the plugin only ever send Claude an **Allow** or a **Deny** that someone
chose. Fleet never sends keystrokes or edits Claude settings.

Some asks always stay read-only in the App and are answered in Claude's own
prompt:

- asks raised by a permission rule, a hook, a setting or another plugin;
- asks from subagents;
- asks under an approval ceiling;
- asks a host answers.

A read-only card ends when Claude runs the call (approved there) or the call
ends without running (refused, interrupted or the session closed; no verdict is
claimed).

Codex approvals can also be answered from the App. While `serve-codex` watches
a loaded Codex thread, its worker keeps one more App Server connection. That
connection rejoins the running thread with `thread/resume` and the thread ID
only, so nothing about the thread is overridden. Each command, file-change or
additional-permission approval that Codex raises on that thread becomes an App
card with **Allow** (once) and **Deny**.

- **Answer in the App.** The first App answer is the only one. The worker sends
  Codex `accept` or `decline` (or the requested permissions, scoped to the turn)
  for that exact request. Every callback has its own identity, including several
  callbacks for one item. While waiting for Codex, the card shows the request as
  decided. `serverRequest/resolved` names neither who answered nor how, and
  the terminal may have answered first. So when Codex settles a request after
  the App's answer was sent, the card says the request was answered and that
  Ours can't confirm whose answer Codex applied. It never claims the App's
  verdict. If the connection ends before Codex settles it, the card says the
  decision was sent but not confirmed.
- **Answer in the terminal.** If the Codex terminal answers first, Codex reports
  `serverRequest/resolved`. The card then ends without claiming a verdict.
- **Connection lost.** Losing the connection is not an answer. Unanswered
  requests stay held and their cards stay open while the worker reconnects. An
  App answer meanwhile is refused as retryable. If Codex delivers the same
  request again on the new connection (the same thread, turn, item and approval
  ID), it keeps its card and becomes answerable again. A held request leaves only
  when Codex shows that it is no longer pending: its item or turn completed, or
  the thread is waiting on no approval (the rejoined thread's status, or
  `thread/status/changed`). No timer ends it. It is not yet qualified whether
  Codex re-delivers pending approvals to a rejoining connection. If it does not,
  the card stays open but can't be answered until the request ends.
- **Worker stops.** When the worker stops, its held requests stay with the
  terminal, and their cards end without a verdict. A worker that stops beating
  but whose process still runs leaves its cards open (stale) rather than ending
  them.

Approval/settings availability requires a fresh worker heartbeat and a successful
initialize/thread-resume subscription. It becomes unavailable on disconnect and
returns only after a successful rejoin; heartbeat freshness alone does not certify
attachment. Held reconnecting requests remain visible and cannot be answered until
their actual callback is delivered again.

Fleet never answers any other server request: dynamic tools, input requests,
MCP elicitations and authentication. It never answers without a decision.

This path is source-complete but not yet qualified against a real Codex
terminal. One question is still open: does this Codex build send approval
requests to every subscribed connection, and close the terminal's prompt when
another client answers?

An App message joins the running Codex turn using its exact turn ID. Idle threads and threads awaiting permission or user input use the native queue. An explicit no-active-turn rejection permits queueing once. An uncertain reply never triggers a second submission. Mail wakes keep their independent queued delivery. The participant watcher reports running, waiting and idle activity for the session list. A stale report expires after 15 seconds.

Some default-daemon builds advertise history
methods in their generated schema but reject them at runtime. Fleet then reads
the owned rollout file named by `thread/read`, verifies its embedded thread ID,
and projects visible completed message items and explicit turn outcomes. It does
not import system instructions, reasoning or raw tool results. This fallback
updates as message items are completed, not token by token.

Claude uses the bundled `ours-fleet-native` plugin and its official mods API.
Install it once from the local packaged marketplace:

```sh
claude plugin install ours-fleet-native --marketplace /absolute/path/to/fleet/contrib --scope user
```

The marketplace is named `ours-fleet`. Claude Code records it by directory, so
after Fleet moves to a new directory, remove the old registration first with
`claude plugin marketplace remove ours-fleet`; the Ours installer does this for
its own install directories. Releases before 2.4.4 named it
`ours-fleet-experiment`; remove that registration the same way.

The plugin does not poll. Per session it keeps one long-lived
`ours-fleet participation claude-watch` child, which reports when the App
queues input and writes a heartbeat (`alive.json`) every five seconds. It runs
the one-shot `claude-bridge` state exchange only on session start, turn start
and end, appended messages and queued input. It starts Fleet with the absolute
Node and entry from the installed `participation hook` command, not with
`ours-fleet` from `PATH`, which can resolve a Node release Fleet refuses.

Then start ordinary `claude`, without launch flags. Claude desktop app sessions also take App input. The plugin
starts its watcher in the terminal REPL, and in sessions whose `CLAUDE_CODE_ENTRYPOINT` is `claude-desktop` that carry
neither `CLAUDECODE` nor `CLAUDE_CODE_CHILD_SESSION`. Desktop sessions are long-lived stream-json sessions that report
themselves as non-interactive. Other non-interactive runs (`-p`, the SDK) get no watcher. That includes a `claude -p`
started from a desktop session's own commands, which inherits the desktop entrypoint but also those two markers.
Without a watcher, Fleet refuses App input once the session's last state exchange is more than 15 seconds old. Within
those 15 seconds it can still accept input, which then waits for the session's next turn event to claim it, or
indefinitely if none comes. Input reaches a desktop session promptly only while the desktop app keeps its Claude
process running; a resumed process starts a new watcher.
The App links a participant's statuses, its session badge and Ask agent to the participant by the participant's
CID, which Fleet reports as the session's `identityCid`. Existing Claude sessions
must reload the plugin or be restarted/resumed; the old mail-wake hook alone
cannot provide shared Human input. The plugin submits through `prompt.submit`,
keeps its native plugin provenance, and preserves Claude's permission and Stop
behavior. It publishes a transcript watermark alongside input correlation so a
PWA echo cannot race into the history twice. Commands retain durable admission
order. The old registration/mail hooks remain enabled independently.

An ambiguous queue or plugin handoff is never blindly repeated. The operator
must inspect the terminal before creating a new command after an uncertain
submission. A plugin restart preserves previously published correlation, but
cannot prove the outcome of an unpublished native event. This remains an
experimental integration, not exactly-once execution across arbitrary crashes.

Installed verification for code b1874f7: actual stock Codex and Claude sessions
accepted terminal text, answered a PWA-API-origin follow-up using that same
context, and exposed native completion. Claude displayed no duplicate echoed
input and withdrew on normal exit; Codex retired after its native unload grace.
Existing populated Codex histories also opened through the installed HTTP API.
This establishes backend compatibility tests, not visual acceptance of the PWA.
Full-suite green and final upstream readiness are not claimed. Keep the
experimental package installed for operator acceptance; retain its previous
package and Claude configuration backups, and do not push remotely.

### Codex Desktop on Linux

On a host already sharing Codex sessions, opt in to viewing open Desktop chats with
`ours-fleet participation enable --codex --codex-desktop --authorize-registration-and-wake`.
The web service lists open chats from the same user’s bundled Desktop App Server
when the standard local Codex daemon confirms the matching saved thread and path.
Linux must expose the app’s open rollout files under /proc. A history preview alone
does not qualify. Closing the runtime returns the chat to the saved list.

This is read-only. Send messages and answer approvals in Desktop. Fleet never
starts a second runtime to mirror an open Desktop chat. Native terminal sessions
on the shared daemon retain their controls. Use `ours-fleet participation leave codex <session-id>`
to withdraw a chat or `ours-fleet participation disable` to revoke all sharing.
