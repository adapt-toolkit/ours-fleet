# Unreleased · Session recovery

**Before upgrading Fleet, check each agent’s schedule files.** If the agent’s
state directory contains `.self-reminders.json`, `.scheduled-loops.json` or
`.schedule-conversion.pending`, this version will not run that agent’s
reminders or recurring tasks. The Installer neither checks for these files
nor converts them.

Stop Fleet and all other schedule writers before converting any affected
state. Complete or resume the separate offline conversion **before upgrading**.
Follow [Offline replacement of Fleet v1 state](self-reminders.md#offline-replacement-of-fleet-v1-state).
Keep the verified backup. Once new writes begin, restoring the old files
could erase later changes.

Fleet rejects changes that introduce unsupported permissions, credentials alongside an auth proxy, or a missing default room template. Host health warnings still allow saving.

Use the new CLI's `ours-fleet continuation-check` before updating. Review
roles marked `unverified` for missing, incompatible or incomplete session
records. Fleet preserves the existing conversation when it cannot verify
a safe resume. Replacing such a conversation requires an explicit fresh start.

An agent marked `new` uses an adapter that explicitly starts a new conversation
at every launch, including an ordinary restart. It cannot resume a saved
conversation. A conflicting binding or pending replacement still blocks the
ordinary launch. The channel acknowledges the request before restarting.
Only a successful receipt with conversation evidence confirms a new or
resumed conversation. Older receipts can lack that evidence.

For adapters with resume support, Stop followed by Start resumes verified
conversations across changes to
Fleet's generated briefing. Older verified records get a baseline for
owner instructions on the next successful launch. Later owner edits remain
pending during recovery. Restart refuses to claim those edits were applied
when the adapter cannot deliver them on resume. New permissions are
evaluated at launch independently. A failed first attempt can be retried
when no conversation was created.

Restart receipts survive web service restarts. If the service stopped before
it could confirm the result, check the agent's current state. Reusing the
same action ID retrieves the recorded outcome without repeating the action.

## Local SDK commands

Pass the result of `loadConfig` to `up`, `down`, `restartRoles` and `rmRole`.
Reload if you change the selected roles on disk or edit the loaded roles in
memory. The SDK rejects a selection that differs from disk. The first three use the same local
command service and receipts as the CLI. Commands run in order, waiting for each
observed result, and report action IDs through the supplied logger. Check those IDs before
retrying an uncertain operation. An already running role returns an install
outcome with `created: false`. Named batches continue to target only configured
roles. Direct removal uses the same service as local CLI removal.

An unconfirmed stop now causes `down` to reject. Earlier versions only logged
the problem. Check the recorded outcome before continuing. As in the CLI,
a managed agent cannot use `up` or `restartRoles` to launch roles directly.
The standard configuration uses the same implicit path for the runner and
watchdog on both surfaces. A separate manifest keeps its own path.

`spawnPermanent` and `spawnTemp` review the selected model, effort and fallback
order through the same admission checks as a direct CLI launch. The function
you call selects the lifetime. The SDK still returns the file or directory
path. It preserves creation callbacks and reports offline selection warnings
through the logger (or a process warning for a temporary launch without one).

When a role process disappears during a history read, forward pagination now
reports the failure just like the tail view. Reopen the session to refresh it.

Run `ours-fleet web serve` from an owner shell or use the installed service.
A shell inside a managed agent can pass its launch restrictions to the web
process. The foreground command now detects those markers before setting up
web access. The Owner could otherwise connect and then be unable to create
or restart a role.

`applyRole` writes local role files synchronously and makes no supervisor call.
It is a materialization primitive. Use the command functions above to start,
stop or restart a role.

## Command receipts after sign-out

Update the App before enabling this Fleet version. If your browser session
expires while Fleet is locating the agent, Fleet checks access again before
dispatch. A response with `error.details.submitted: false` describes that
attempt only. A refusal of a retry cannot rule out an earlier submission.

If Fleet already issued the command when access expired, it withholds the
receipt and sets `error.details.submitted: true`. Sign in again and check the
conversation or the pending decision. Retrying the same input should reuse
its original command ID. Sending it with a new ID can create a second message.

## Role removal

The App, Assistant, CLI and SDK share the removal policy. Naming a role with
`ours-fleet rm <name>` or the SDK's `rmRole(config, name, ops)` confirms the
target. Removing a coordinator now also requires `--acknowledge-coordinator`
or a fourth SDK argument `{ coordinatorAcknowledged: true }`. Without this
acknowledgement the error lists affected roles. There is no interactive prompt.

For permanent agents, orphan state and ordinary temporary roles, Fleet now
requires a recovery copy before removal. The CLI logs its location. Reminder
state is excluded. Handwritten configuration remains in place. A caller cannot
remove itself or a task-owned member through this operation.

For a saved Ours session, removal finishes it if necessary, detaches it and
hides it. Its state remains available to Restore. The SDK now returns the
removal result, including `restorable`, the restore key and `actionId` for a
saved session, or `recoveryPath` for an archived role. If Finish is unconfirmed,
reuse the printed `--action-id <id>` or the SDK option `{ actionId: id }`.
That retry checks the existing Finish request. A hidden session cannot be
archived by another remove request. Use the separate session actions for
external Claude and Codex sessions.

## Room and task cleanup

For a room listed only by Cowork, deletion starts a worker and reports the
request as pending until deletion can be confirmed. Check the Cowork room
list for the result. A failure to start the worker is reported immediately.

The CLI now also sends one Owner notification when the worker itself reports
a settlement or cleanup failure.

## Mission completion and cancellation

App, CLI, Messenger and Owner tools now close mission rooms to new messages
while retaining history, reports, progress and working files. Both `task done`
and `task finish` accept active and review missions. Only agents created for
this mission are retired. Persistent agents and linked sessions keep running.

The legacy options `close_room_on_done` and `close_when_task_done` still parse
but no longer change this behavior. An unfinished settlement from a previous
version uses the archive path when resumed. Listing rooms preserves older
closed rooms, including those without a workspace. Already deleted data cannot
be recovered by this update. Deletion remains an explicit separate operation.
