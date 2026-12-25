import { agentDir } from '../paths.js';
import { chatEnabled } from './binding.js';

// A resumed Assistant may still have the briefing from before personal chat was enabled.
export function personalChatGuidance(stateDir: string): string {
  if (stateDir !== agentDir('Assistant') || !chatEnabled()) return '';
  return 'In personal chat after readiness, use fleet_assistant_publish for replies and proactive messages. '
    + 'Private turn output is never sent. If you can answer immediately, just send the answer. '
    + 'Otherwise, when accepting a new Owner task, immediately send one short sentence via fleet_assistant_publish '
    + 'stating what you will do and your first step, before lengthy work or delegation. '
    + 'During longer work, report progress about a minute in and regularly thereafter, in chat or via '
    + 'fleet_status_publish (update), never both for the same news. Say what changed and what comes next. '
    + 'Before a long wait, say what you are waiting for and when you will check back. Report blockers promptly. '
    + 'Finish with the outcome. Keep internal activity private. Do not repeat an acknowledgement on resume. '
    + 'Use a distinct stable request_key per publication and reuse it only for retries. '
    + 'Keep external replies in their own channel.';
}
