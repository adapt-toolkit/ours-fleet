import { parse } from 'yaml';
import { canonicalJson } from '../canonical-json.js';
import { verifiedFleetCaller } from '../fleet-command-audit.js';
import { purposeBrainYaml, type InitAnswers, type InitPrompter } from '../init-wizard.js';
import { FleetConfigService } from '../web/fleet-config-service.js';
import { WorkspaceDeviceStore } from '../web/workspace-devices.js';
import { TeamConsent, teamInputs } from './team-consent.js';

const roles = {
  development: 'Developer and Engineer',
  critic: 'Critic',
  coordination: 'LocalCoordinator',
};
const settings = 'Review team choices in Settings > Brains.';

/** No prior grants are replaced here. The owner can change them individually in Settings. */
export async function offerTeamConsent(prompter: InitPrompter, path: string, answers: InitAnswers) {
  if (verifiedFleetCaller()) return;
  try {
    const config = new FleetConfigService({ configPath: path });
    const read = () => {
      const devices = new WorkspaceDeviceStore();
      try {
        return teamInputs(devices.workspaceId, config);
      } finally {
        devices.close();
      }
    };
    const inputs = read();
    const view = new TeamConsent(() => inputs).read();
    const labels: string[] = [];
    const pending = view.purposes.filter((item) => item.reason !== 'confirmed');
    if (!pending.length) return;
    const choices = pending.flatMap(({ purpose }) => {
      const work = purpose === 'critic' ? 'review' : purpose;
      const choice = answers.models[work];
      const brain = view.brains.find((item) => item.brain === purpose);
      if (
        !brain ||
        canonicalJson(inputs.brains[purpose]) !==
          canonicalJson(parse(purposeBrainYaml(work, choice)))
      )
        return [];
      labels.push(
        `  ${roles[purpose]} → ${purpose} (${choice.harness}, ${choice.session}, ${choice.model}, effort ${choice.effort ?? 'none'})`,
      );
      return [{ purpose, brain: purpose, version: brain.version }];
    });
    if (pending.length !== choices.length)
      prompter.note('Some saved Brains differ from setup. ' + settings);
    if (!choices.length) return;
    const yes = await prompter.confirm(
      'Allow Assistant to use these models for future team roles?',
      [
        ...labels,
        'This applies to the active subscription profiles. No automatic fallback. No agents start now.',
        'Choose N to keep setup and decide later in Settings > Brains.',
      ].join('\n'),
    );
    if (!yes) return;
    const result = await new TeamConsent(read).changeChecked({
      action: 'confirm',
      choices,
      revision: view.revision,
      configurationRevision: view.configurationRevision,
    });
    if (result.purposes.some((item) => item.accountPending)) {
      prompter.note(
        'Team choices saved. Sign in, then approve them again in Settings > Brains before use.',
      );
      return;
    }
    prompter.note('Team choices saved. You can change or revoke them in Settings > Brains.');
  } catch {
    // Publishing already succeeded. Do not retry a write with an uncertain result.
    prompter.note('Fleet setup saved. Could not verify team choices. ' + settings);
  }
}
