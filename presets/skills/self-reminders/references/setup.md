# Native Fleet availability

For new use, install the skill in the harness's normal user-wide skill directory
and run the agent under Fleet with built-in `fleet_reminder_*` tools. No private
worker configuration, Python scheduler, systemd unit or recipient is needed.
Use the fixed-identity tools in SKILL.md. An operator can check a named managed
agent with `ours-fleet ours tools Name`; never use a different agent's tools as
though they were your own. Missing tools require a compatible managed Fleet
runtime; skill installation alone cannot upgrade a running supervisor.
