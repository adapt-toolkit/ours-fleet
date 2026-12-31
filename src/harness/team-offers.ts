import { claudeTeamOffers } from './claude-models.js';
import { codexTeamOffers } from './codex-models.js';
import { supportsProfileSession, type ProfileHarness } from './subscription-profiles.js';

type Probe = (
  profileId: string,
  session: string,
) => Promise<Array<{ id: string; efforts: string[] }>>;
const probes: Record<ProfileHarness, Probe> = {
  'claude-code': claudeTeamOffers,
  codex: codexTeamOffers,
};
export function teamOffers({
  choice,
  profileId,
}: {
  choice: { harness: string; session: string };
  profileId: string;
}) {
  if (!supportsProfileSession(choice.harness, choice.session))
    throw Error('Unsupported team session');
  return probes[choice.harness](profileId, choice.session);
}
