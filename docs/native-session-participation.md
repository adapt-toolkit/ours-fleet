# Native terminal participation in Fleet

This experiment enrolls ordinary interactive Claude Code and Codex
conversations in Ours. The terminal stays open with its context, input,
interrupt controls and approval settings. An enrolled conversation keeps the
temporary identity its own Ours integration is bound to, under the explicitly
authorized Human root; Fleet reads it with the session's read-only
`current_identity` tool and never creates, binds or closes an identity. Peers use
normal Ours contacts and message APIs to address that CID.

A session with no bound identity is refused once with this action: in that
terminal, bind one with the session's own Ours tool `create_temporary_identity`
under the Human root, then restart or resume the Claude session (or reload the
Codex thread). A durable identity, the Human root itself, or an identity under
another root is refused the same way.

## One-time setup

Use the experimental branch and build it with `npm ci` and `npm run build`.
The commands below use `ours-fleet` to mean `node /absolute/path/to/fleet/dist/cli.js`
from this build. The native Ours MCP integration and Fleet must use the same
gateway profile and application state. They read `OURS_CONFIG` and
`OURS_MCP_CONFIG` when set. With the standard integration, both use the same
default paths. With a custom Codex MCP profile, pass both overrides in
`[mcp_servers.ours.env]` as well.

Enable automatic registration and wake under the intended Human root:

```sh
ours-fleet participation enable --human-cid "$HUMAN_CID" --authorize-registration-and-wake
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

### Codex

Use stock Codex 0.172.0 with its standard local App Server. An eligible ordinary
`codex` invocation discovers that socket automatically. There is no shell alias,
wrapper, replacement Codex binary, or extra session-launch argument.

One-time setup (reuse a running compatible daemon):

```sh
codex app-server daemon version
# Only if no daemon is running:
codex app-server daemon start
ours-fleet participation enable --human-cid "$HUMAN_CID" \
  --authorize-registration-and-wake --codex
ours-fleet participation serve-codex
```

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
An explicit grant authorizes registration and wake under the exact Human root;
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

## Use and withdrawal

From another terminal, `ours-fleet participation ls` reports the name,
harness and temporary CID of each native participant. Peers use that CID
through their usual Ours integration. Wake submits a fixed notice in the
original conversation. The native Ours MCP reads the message using the same
session owner and the harness's normal permission policy.

Withdraw one connected session by running
`ours-fleet participation leave claude <session-uuid>` or
`ours-fleet participation leave codex <thread-uuid>`. Alternatively,
`ours-fleet participation disable` revokes the grant and withdraws its sessions.
Leaving only removes Fleet's participation state: the identity, its CID and its
inbox stay with the native session. Claude's `SessionEnd` and Codex thread
unload trigger teardown for a conversation. The terminal can keep running
after either command.

A refusal, or a watcher, wake or discovery failure, is reported once with the
action to take and ends that operation. Fleet does not retry it or restart the
watcher; restarting or resuming the Claude session, reloading the Codex thread,
or a new `serve-codex` run starts again.

Wake reads the identity's notification page with Fleet's own API-authenticated
daemon client, from the inbox tip at joining. Mail stays unread; only mail that
arrives after joining starts a turn.

## Local verification

After building, run these against installed native CLIs and Python 3:

```sh
node test/native-participation.integration.mjs
node test/native-participation.integration.mjs claude
node test/native-participation.integration.mjs codex
```

The tests use isolated local credentials, a real Ours daemon, real native
terminals and a scripted local model. They exercise registration before first
input, wake in the same conversation, waiting during a human turn and
withdrawal. They need permission to bind localhost and Unix sockets.

## Shared Human conversation without a PWA update

The main chat in the existing App projects the native terminal's user and
assistant text. Input from the authenticated workspace Human enters that same
native conversation; it is not sent as Ours peer mail. Peer contacts and peer
history are read on demand, when the App asks, through the session's own Ours
MCP connection (`list_contacts`, `list_history`, with `current_identity` checked
before and after): Codex through the App Server, Claude through the
`ours-fleet-native` plugin, off its pulse, one read at a time (15 s limit,
never repeated). The read runs only while `current_identity` shows the
participant's identity. Fleet never opens or rebinds the session's attachment.
Both reads ask for the provider's machine-readable result (`format: "json"`):
Codex returns it as structured content, Claude's plugin API as the single JSON
text block. Anything else, including an Ours integration without json mode, is
reported as unavailable with the update action. A native history page holds at
most 200 messages. Native peer views are read-only. Tool
approvals and interruption remain in the native client.

Codex uses its native input queue and reads history with `thread/read`
including turns. If the running Codex rejects turn listing (for example
`list_turns is not supported`), the App reports that native error with the
action to update Codex; Fleet does not read history another way.

Claude uses the bundled `ours-fleet-native` plugin and its official mods API.
Install it once from the local packaged marketplace:

```sh
claude plugin install ours-fleet-native --marketplace /absolute/path/to/fleet/contrib --scope user
```

Then start ordinary `claude`, without launch flags. Existing Claude sessions
must reload the plugin or be restarted/resumed; the old mail-wake hook alone
cannot provide shared Human input. The plugin submits through `prompt.submit`,
keeps its native plugin provenance, and preserves Claude's permission and Stop
behavior. It publishes a transcript watermark alongside input correlation so a
PWA echo cannot race into the history twice. Commands retain durable admission
order. The plugin also joins the session: it reads the session's identity with
`current_identity` through the session's own Ours MCP connection, and the
registration/mail hooks wait for that join.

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
