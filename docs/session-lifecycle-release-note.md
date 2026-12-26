# Unreleased · Session recovery

Stopping a configured agent and starting it again keeps its conversation
when Fleet can verify the previous session. If the harness changed, the old
session cannot be verified, or updated instructions cannot be applied on
resume, Fleet asks for an explicit fresh start. Review any work you want to
keep before starting a new conversation. Older installations may lack the
record needed to verify a previous session.

Restart receipts survive web service restarts. If the service stopped before
it could confirm the result, check the agent's current state. Reusing the
same action ID retrieves the recorded outcome without repeating the action.
