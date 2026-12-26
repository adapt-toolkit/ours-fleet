# Unreleased · Session recovery

Use the new CLI's `ours-fleet continuation-check` before updating. Review
roles marked `unverified` for missing, incompatible or incomplete session
records. Fleet preserves the existing conversation when it cannot verify
a safe resume. Starting a new conversation requires an explicit fresh start.

Stop followed by Start resumes verified conversations across changes to
Fleet's generated briefing. Older verified records get a baseline for
owner instructions on the next successful launch. Later owner edits remain
pending during recovery. Restart refuses to claim those edits were applied
when the adapter cannot deliver them on resume. New permissions are
evaluated at launch independently. A failed first attempt can be retried
when no conversation was created.

Restart receipts survive web service restarts. If the service stopped before
it could confirm the result, check the agent's current state. Reusing the
same action ID retrieves the recorded outcome without repeating the action.
