import {profiles, HOME_ENV} from './subscription-profiles.js';
import type { ResolvedRole } from '../config.js';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { executableOnPath } from './codex-runtime.js';
import { InstalledNativeClaude, type ClaudeOfferedModel } from './native-claude-sdk.js';
import { profileEnv } from '../subscriptions/cli.js';
import { profileHome, readSubscriptionState } from '../subscriptions/store.js';
import type { OfferedClaudeModels } from '../application/harness-capabilities.js';

export interface ClaudeModelDiscoveryDeps {
  /** The Claude executable sessions run, its real file, and the active profile. */
  runtime(): { executable: string; stamp: string; env: NodeJS.ProcessEnv };
  ask(executable: string, env: NodeJS.ProcessEnv): Promise<ClaudeOfferedModel[]>;
  now(): number;
}

const KNOWN_FOR_MS = 5 * 60_000;
const UNKNOWN_FOR_MS = 10_000;
const modified = (path: string) => { try { return statSync(path).mtimeMs; } catch { return 0; } };

function activeRuntime(profileId=readSubscriptionState().providers.claude.activeProfileId): ReturnType<ClaudeModelDiscoveryDeps['runtime']> {
  const executable = executableOnPath('claude', process.env);
  const file = realpathSync(executable);
  const home = profileHome('claude', profileId);
  return { executable, env: profileEnv(HOME_ENV.claude, profileId, home),
    // An update replaces the file; a new sign-in rewrites the credentials.
    stamp: [file, modified(file), profileId, modified(join(home || join(homedir(), profiles['claude-code'].home), profiles['claude-code'].credentials))].join('\n') };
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
export function createClaudeModelDiscovery(overrides: Partial<ClaudeModelDiscoveryDeps> = {}) {
  const claude = new InstalledNativeClaude();
  const deps: ClaudeModelDiscoveryDeps = {
    runtime: activeRuntime, ask: (executable, env) => claude.offeredModels(executable, env), now: Date.now, ...overrides,
  };
  let cached: { stamp: string; until: number; value: OfferedClaudeModels } | undefined;
  let pending: { stamp: string; answer: Promise<OfferedClaudeModels> } | undefined;
  let evidence: {stamp:string; rows:ClaudeOfferedModel[]} | undefined;
  const discover=async ():Promise<OfferedClaudeModels> => {
    let runtime: ReturnType<ClaudeModelDiscoveryDeps['runtime']>;
    try { runtime = deps.runtime(); }
    catch (error) { return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }; }
    const { stamp } = runtime;
    if (cached?.stamp === stamp && cached.until > deps.now()) return cached.value;
    if (pending?.stamp === stamp) return pending.answer;
    const answer = deps.ask(runtime.executable, runtime.env).then((rows): OfferedClaudeModels => {
      evidence={stamp, rows};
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
  // Only an already observed, current executable and account can explain an alias.
  // Receipt observation never spawns a CLI or makes another discovery request.
  function matches(requested:string,observed:string) {
    if(!cached || cached.value.state!=='known' || !evidence || evidence.stamp!==cached.stamp ||
        cached.until<=deps.now() || requested==='default' || observed==='default')return false;
    try { if(deps.runtime().stamp!==cached.stamp)return false; }
    catch {return false}
    const resolve=(id:string)=>{
      if(id.startsWith('claude-'))return id;
      const ids=new Set(evidence!.rows.filter(row=>row.value===id).map(row=>row.resolvedModel));
      const [exact]=ids;
      return ids.size===1 && exact?.startsWith('claude-') ? exact:undefined;
    };
    const exact=resolve(requested);
    return !!exact && exact===resolve(observed);
  }
  function matchesRole(role:ResolvedRole,observed:string) {
    return !!role.model && !role.session_options?.acp?.command && matches(role.model,observed);
  }
  return Object.assign(discover,{matches,matchesRole});
}

/** A fresh discovery for this check, pinned even if the active account changes mid-check. */
export async function claudeTeamOffers(profileId:string,_session:string,runtime=activeRuntime,ask?:ClaudeModelDiscoveryDeps['ask']) {
  const offered=await createClaudeModelDiscovery({runtime:()=>runtime(profileId),...(ask?{ask}:{})})();
  if(offered.state!=='known')throw Error('Claude models unavailable');
  return offered.models;
}
