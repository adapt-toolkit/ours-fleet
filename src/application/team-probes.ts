import {
  byProvider,
  profileHarnesses,
  type ProfileHarness,
} from '../harness/subscription-profiles.js';
import { teamOffers } from '../harness/team-offers.js';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { profileHome } from '../subscriptions/store.js';
import { SubscriptionService } from '../subscriptions/service.js';
import { FleetConfigService } from '../web/fleet-config-service.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';
import { harnessCapabilities } from './harness-capabilities.js';
import {
  resolveTeamModel,
  TEAM_PURPOSES,
  type RetainedModel,
  type TeamPurpose,
  type TeamBrain,
  type TeamBrains,
} from './team-models.js';
import { readSubscriptionState } from '../subscriptions/store.js';
import { loadConfig } from '../config.js';
import { TeamReadiness } from './team-readiness.js';

export function teamSelection(
  configuration: FleetConfigService,
  purpose: TeamPurpose,
  selection?: TeamBrain | null,
  legacyVersion?: string,
  discovery?: ProfileHarness,
  retained?: RetainedModel,
) {
  const devices = new WorkspaceDeviceStore();
  const workspaceId = devices.workspaceId;
  devices.close();
  const { providers } = readSubscriptionState();
  const cfg = loadConfig(configuration.path);
  const chosen = resolveTeamModel(
    {
      workspaceId,
      profiles: {
        codex: providers.codex.activeProfileId,
        claude: providers.claude.activeProfileId,
      },
      brains: cfg.brainPresets ?? {},
      templates: cfg.agentTemplates ?? {},
    },
    purpose,
    selection,
    legacyVersion,
    discovery,
    retained,
  );
  if (!chosen) return { reason: 'changed' as const };
  const { provider, profileId, brain, version, value } = chosen;
  const home = profileHome(provider, profileId);
  const auth = join(home, byProvider[provider].credentials);
  let stamp = 'absent';
  try {
    const { dev, ino, mtimeMs, ctimeMs } = statSync(auth);
    stamp = [dev, ino, mtimeMs, ctimeMs].join('/');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return {
    profileId,
    stamp,
    value,
    provider,
    choice: {
      brain,
      version,
      model: discovery ? 'default' : String(value.model ?? 'default'),
      harness: String(value.harness),
      session: String(value.session),
      effort: value.effort == null ? null : String(value.effort),
    },
  };
}
export function createTeamReadiness(
  configPath?: string,
  brains?: TeamBrains,
  discovery?: ProfileHarness,
  dispatch = false,
) {
  const configuration = new FleetConfigService({ configPath });
  return new TeamReadiness({
    snapshot: (purpose, seat) =>
      teamSelection(
        configuration,
        purpose,
        seat ? seat.selection : brains?.[purpose],
        seat?.selection === undefined ? seat?.version : undefined,
        discovery,
        seat?.retained,
      ),
    installation: ({ choice }) => harnessCapabilities({ harnesses: [choice.harness] }),
    account: (provider, profileId) =>
      new SubscriptionService({ agents: async () => [], checkBudgetMs: 5000 }).check(
        provider,
        profileId,
      ),
    // Discovery is advisory. Launch uses the requested model directly.
    offers: dispatch ? async () => [] : teamOffers,
  });
}
export async function readTeamReadiness(configPath?: string, brains?: TeamBrains) {
  return listTeamChoices((harness) =>
    createTeamReadiness(configPath, harness ? undefined : brains, harness),
  );
}
export async function listTeamChoices(
  create: (harness?: ProfileHarness) => Pick<TeamReadiness, 'check'>,
) {
  const readiness = create();
  const result = [];
  for (const purpose of TEAM_PURPOSES) result.push(await readiness.check(purpose));
  // Discovery never selects an alternative. An account on the other provider may be usable.
  for (const harness of profileHarnesses) {
    if (result.some((row) => 'harness' in row && row.harness === harness)) continue;
    const candidate = await create(harness).check('development');
    result.push({
      purpose: 'discovery',
      harness,
      session: 'acp',
      checkedAt: candidate.checkedAt,
      reason:
        'available' in candidate && candidate.available?.length ? 'available' : candidate.reason,
      available: 'available' in candidate ? candidate.available : undefined,
    });
  }
  return result;
}
