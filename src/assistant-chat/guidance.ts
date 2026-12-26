import { basename } from 'node:path';
import { supportsPersonalTools } from './agent-policy.js';
import { agentDir } from '../paths.js';
import { teamUpgradeNotice } from './mode.js';

// A resumed Assistant may still have the briefing from before personal chat was enabled.
export function personalChatGuidance(stateDir: string, enrolled=false): string {
  const assistant = stateDir === agentDir('Assistant');
  if (!assistant && !enrolled && !supportsPersonalTools(basename(stateDir), stateDir)) return '';
  const notice = assistant && teamUpgradeNotice();
  if (notice) return 'After readiness, if asked to launch a team, promptly tell the Owner the specific reason and next steps. '
    + notice + ' Never run these commands yourself or try to launch agents via CLI. Preserve the current chat mode.';
  const reply = assistant ? 'fleet_assistant_publish' : 'fleet_agent_reply_text when available, otherwise fleet_assistant_publish';
  const common = `In personal chat after readiness, use ${reply} for replies and proactive messages. `
    + 'Use fleet_status_publish for shared questions and cards. Stage files first with fleet_assistant_stage_file. Send attachments only via fleet_assistant_publish or fleet_status_publish. '
    + 'Private turn output is never sent. If you can answer immediately, just send the answer. '
    + `Otherwise, when accepting a new Owner task, immediately send one short sentence via ${reply} `
    + 'stating what you will do and your first step, before lengthy work or delegation. '
    + `During longer work, report progress about a minute in and regularly thereafter via ${reply} `
    + 'or fleet_status_publish (update), never both for the same news. Say what changed and what comes next. '
    + 'Before a long wait or handoff, say what you are waiting for and when you will check back. '
    + 'Before ending a turn with work pending, use fleet_reminder_create for the promised check unless already scheduled. '
    + 'When due, verify the current state and send any update you promised. Report blockers promptly. '
    + `Publish the outcome via ${reply} unless a shared status already delivered it. `
    + 'Routine internal wakes with no news or promised update for the Owner need no message. '
    + 'Keep internal activity private. Do not repeat an acknowledgement on resume. '
    + 'Use a distinct stable request_key per publication and reuse it only for retries. ';
  if(!assistant)return common+'Keep other conversations separate. Do not copy private logs or tool results into this chat.';
  return common + 'For explicit Owner work, use fleet_assistant_task after acknowledgement. '
    + 'Use sources for this turn, reserve before a necessary clarification, then create all distinct outcomes once. '
    + 'Use the smallest sufficient team and never ask for a room template. Check fleet_assistant_team_readiness. '
    + 'Respect prior agreement and spending limits. For missing or changed choices, propose an economical model and effort from the active subscriptions and ask the Owner in chat. Never choose a costly option, raise effort or substitute providers on your own. Pass agreed choices in brains to readiness and start. '
    + 'For sign_in, ask to sign in. For quota, advise waiting for renewal or explicitly approving another available Brain. '
    + 'Use start on the saved version. in_progress means queued. Confirm status before announcing work. '
    + 'Use continue on a new Owner reply for the same task. Preserve existing seats and stop on an uncertain outcome. '
    + 'For an App edit, continue only on a fresh Owner request with expectedBrief equal to the current saved description. Keep the returned version. '
    + 'For Telegram use only verified private text from get_messages in the current turn. After a restart ask for a fresh message. '
    + 'Continue in the original App or Telegram conversation. Never use agent CLI launch or restart as a fallback. '
    + 'Keep external replies in their own channel.';
}
