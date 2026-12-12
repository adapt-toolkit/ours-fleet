/**
 * Capability tokens declared by THIS source tree.
 *
 * Semver cannot answer "does this artifact support X": version bumps land in a
 * separate release commit, so every build cut between two releases carries the
 * previous version while already containing new behaviour. A token is added in
 * the same commit as the feature it names, travels inside the built artifact
 * (dist/build-info.json), and is therefore the only honest answer to that
 * question — for this process and for any other install on the host.
 *
 * Add a token when a change makes previously-invalid configuration valid, or
 * otherwise changes what an operator's fleet.yaml is allowed to say. Never
 * remove one without also rejecting the configuration it admitted.
 */
/** `monitor.interrupt: after_tool` — cancel at the next tool boundary (#67). */
export const CAP_MONITOR_INTERRUPT_AFTER_TOOL = 'monitor.interrupt.after_tool';

export const CAP_HTTP_COWORK = 'cowork.http-management-v1';

/** Named identities under a Principal and account-bound workspace setup. */
export const CAP_PRINCIPAL_IDENTITIES = 'principal-identities-v1';

/** Setup grants v3 and workspace bindings name an account deployment by origin and base path ('/nightly'). */
export const CAP_ACCOUNT_BASE_PATH = 'account-base-path-v1';

export const CAP_WORKSPACE_OPTIONAL_PROFILE = 'workspace.enroll.optional-profile-v1';

export const CAP_WORKSPACE_PRESERVE_PROFILE = 'workspace.enroll.preserve-profile-v1';

/** `ours-fleet managed-cli setup|status` and the `managed_cli` Agent key (#233). */
export const CAP_MANAGED_CLI_SETUP = 'managed-cli.setup-v1';

/** Managed CLI accepts validated Codex Brain reasoning effort without dropping it (#235). */
export const CAP_MANAGED_CLI_CODEX_EFFORT = 'managed-cli.codex-reasoning-effort-v1';

/** `ours-fleet service check|refresh`: re-point service definitions after an update. */
export const CAP_SERVICE_REFRESH = 'service.refresh-v1';

/**
 * `ours-fleet migrate-assistant -c FILE [--write] --json`: report `{version: 1, state}` with state
 * absent|current|planned|migrated. Without --write it takes no lock and writes nothing; --write holds
 * the supervisor, web, member and Agent runtime locks for its whole run and refuses while any is held.
 */
export const CAP_ASSISTANT_MIGRATION = 'assistant-migration-v1';

export const CAPABILITIES = [
  CAP_ACCOUNT_BASE_PATH,
  CAP_ASSISTANT_MIGRATION,
  CAP_PRINCIPAL_IDENTITIES,
  CAP_SERVICE_REFRESH,
  CAP_MANAGED_CLI_CODEX_EFFORT,
  CAP_MANAGED_CLI_SETUP,
  CAP_WORKSPACE_PRESERVE_PROFILE,
  CAP_WORKSPACE_OPTIONAL_PROFILE,
  CAP_HTTP_COWORK,
  CAP_MONITOR_INTERRUPT_AFTER_TOOL,
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** Does this build declare `token`? */
export const hasCapability = (token: string): boolean =>
  (CAPABILITIES as readonly string[]).includes(token);
