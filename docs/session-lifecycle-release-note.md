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
