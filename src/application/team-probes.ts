import { statSync } from 'node:fs';
import { join } from 'node:path';
import { profileHome } from '../subscriptions/store.js';
import { profileEnv, codexTeamModels } from '../subscriptions/cli.js';
import { SubscriptionService } from '../subscriptions/service.js';
import { providerForHarness } from '../subscriptions/launch.js';
import { resolveBundledAcpAgent } from '../harness/acp-agent.js';
import { executableOnPath, probeCodexRuntime } from '../harness/codex-runtime.js';
import { FleetConfigService } from '../web/fleet-config-service.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';
import { createClaudeModelDiscovery } from './claude-models.js';
import { harnessCapabilities } from './harness-capabilities.js';
import { TeamConsent, teamInputs, TEAM_PURPOSES, type TeamPurpose } from './team-consent.js';
import { TeamReadiness, type ReadinessDeps, type Selection } from './team-readiness.js';

export function teamSelection(
  configuration: FleetConfigService,
  purpose: TeamPurpose,
): ReturnType<ReadinessDeps['snapshot']> {
  const devices = new WorkspaceDeviceStore();
  const workspaceId = devices.workspaceId;
  devices.close();
  const inputs = teamInputs(workspaceId, configuration);
  const consent = new TeamConsent(() => inputs);
  const view = consent.read();
  const item = view.purposes.find((p) => p.purpose === purpose);
  if (!item || item.reason === 'missing') return { reason: 'missing' };
  const chosen = view.brains.find((b) => b.version === item.version && b.brain === item.brain);
  if (
    item.reason !== 'confirmed' ||
    !chosen ||
    typeof chosen.harness !== 'string' ||
    typeof chosen.session !== 'string' ||
    typeof chosen.model !== 'string' ||
    (chosen.effort !== null && typeof chosen.effort !== 'string')
  )
    return { reason: 'changed' };
  const provider = providerForHarness(chosen.harness);
  if (!provider) return { reason: 'changed' };
  const profileId = inputs.profiles[provider];
  const home = profileHome(provider, profileId);
  const auth = join(home, provider === 'codex' ? 'auth.json' : '.credentials.json');
  let stamp = 'absent';
  try {
    const { dev, ino, mtimeMs, ctimeMs } = statSync(auth);
    stamp = [dev, ino, mtimeMs, ctimeMs].join('/');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const { brain, version, model, harness, session, effort } = chosen;
  return {
    profileId,
    stamp,
    accountRef: consent.accountRef(purpose, version),
    choice: { brain, version, model, harness, session, effort },
  };
}
async function offers({ choice, profileId }: Selection) {
  if (choice.harness === 'claude-code') {
    // Construct for this check only; the interactive discovery cache lasts several minutes.
    const offered = await createClaudeModelDiscovery()();
    if (offered.state !== 'known') throw Error();
    return offered.models;
  }
  const env = profileEnv('CODEX_HOME', profileId, profileHome('codex', profileId));
  const bin =
    choice.session === 'codex-app-server'
      ? executableOnPath('codex', env)
      : (
          await probeCodexRuntime(
            resolveBundledAcpAgent('@agentclientprotocol/codex-acp', 'codex-acp', 'codex-acp'),
            env,
          )
        ).executable;
  return codexTeamModels(bin, env, 5000);
}
export function createTeamReadiness(configPath?: string) {
  const configuration = new FleetConfigService({ configPath });
  return new TeamReadiness({
    snapshot: (purpose) => teamSelection(configuration, purpose),
    installation: ({ choice }) => harnessCapabilities({ harnesses: [choice.harness] }),
    account: (provider, profileId) =>
      new SubscriptionService({ agents: async () => [], checkBudgetMs: 5000 }).check(
        provider,
        profileId,
      ),
    offers,
  });
}
export async function readTeamReadiness(configPath?: string) {
  const plan = createTeamReadiness(configPath);
  const result = [];
  for (const purpose of TEAM_PURPOSES) result.push(await plan.check(purpose));
  return result;
}
