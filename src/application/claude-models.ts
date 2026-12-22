import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { executableOnPath } from '../harness/codex-runtime.js';
import { InstalledNativeClaude, type ClaudeOfferedModel } from '../harness/native-claude-sdk.js';
import { profileEnv } from '../subscriptions/cli.js';
import { profileHome, readSubscriptionState } from '../subscriptions/store.js';
import type { OfferedClaudeModels } from './harness-capabilities.js';

export interface ClaudeModelDiscoveryDeps {
  /** The Claude executable sessions run, its real file, and the active profile. */
  runtime(): { executable: string; stamp: string; env: NodeJS.ProcessEnv };
  ask(executable: string, env: NodeJS.ProcessEnv): Promise<ClaudeOfferedModel[]>;
  now(): number;
}

const KNOWN_FOR_MS = 5 * 60_000;
const UNKNOWN_FOR_MS = 10_000;
const modified = (path: string) => { try { return statSync(path).mtimeMs; } catch { return 0; } };

function activeRuntime(): ReturnType<ClaudeModelDiscoveryDeps['runtime']> {
  const executable = executableOnPath('claude', process.env);
  const file = realpathSync(executable);
  const profileId = readSubscriptionState().providers.claude.activeProfileId;
  const home = profileHome('claude', profileId);
  return { executable, env: profileEnv('CLAUDE_CONFIG_DIR', profileId, home),
    // An update replaces the file; a new sign-in rewrites the credentials.
    stamp: [file, modified(file), profileId, modified(join(home || join(homedir(), '.claude'), '.credentials.json'))].join('\n') };
}

/** Exact model IDs with their efforts; aliases that resolve to the same model are one choice. */
export function offeredClaudeModels(rows: ClaudeOfferedModel[]): { id: string; label: string; efforts: string[] }[] {
  const models = new Map<string, { id: string; label: string; efforts: string[] }>();
  for (const row of rows) {
    const id = row.resolvedModel ?? row.value;
    // `default` follows the account; the App offers it as the harness default. An unresolved alias is not an exact ID.
    if (row.value === 'default' || !/^claude-[A-Za-z0-9._[\]-]{1,120}$/.test(id) || models.has(id)) continue;
    models.set(id, { id, label: /^claude\b/i.test(row.displayName) ? row.displayName : `Claude ${row.displayName}`,
      efforts: [...(row.supportedEffortLevels ?? [])] });
  }
  return [...models.values()];
}

/** The models the installed Claude Code offers the active account, asked without a model turn. */
export function createClaudeModelDiscovery(overrides: Partial<ClaudeModelDiscoveryDeps> = {}): () => Promise<OfferedClaudeModels> {
  const claude = new InstalledNativeClaude();
  const deps: ClaudeModelDiscoveryDeps = {
    runtime: activeRuntime, ask: (executable, env) => claude.offeredModels(executable, env), now: Date.now, ...overrides,
  };
  let cached: { stamp: string; until: number; value: OfferedClaudeModels } | undefined;
  let pending: { stamp: string; answer: Promise<OfferedClaudeModels> } | undefined;
  return async () => {
    let runtime: ReturnType<ClaudeModelDiscoveryDeps['runtime']>;
    try { runtime = deps.runtime(); }
    catch (error) { return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }; }
    const { stamp } = runtime;
    if (cached?.stamp === stamp && cached.until > deps.now()) return cached.value;
    if (pending?.stamp === stamp) return pending.answer;
    const answer = deps.ask(runtime.executable, runtime.env).then((rows): OfferedClaudeModels => {
      const models = offeredClaudeModels(rows);
      return models.length ? { state: 'known', models } : { state: 'unknown', reason: 'Claude Code did not return a model list' };
    }, (error): OfferedClaudeModels => ({ state: 'unknown', reason: error instanceof Error ? error.message : String(error) }))
      .then(value => {
        cached = { stamp, until: deps.now() + (value.state === 'known' ? KNOWN_FOR_MS : UNKNOWN_FOR_MS), value };
        return value;
      }).finally(() => { if (pending?.stamp === stamp) pending = undefined; });
    pending = { stamp, answer };
    return answer;
  };
}
