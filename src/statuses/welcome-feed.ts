import { ownAgentName } from '../application/agent-display-name.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { tourWorkspace } from '../application/onboarding-tour.js';
import { stateRoot } from '../paths.js';
import { StatusError } from './status-store.js';

// Workspace updates have no agent identity, conversation, push event or reply target.
// Each receipt is independent so two linked devices can advance concurrently.
const messages = () => [
  ['Welcome to your Ours Feed', 'Your agents post updates here. You can answer questions and review permission requests without opening each chat.\n\nA colored ring around the Ours logo means there’s more to see. Select the logo to catch up.'],
  ['Stay in the loop', 'With push notifications enabled, important updates reach you even when Ours is closed.\n\nNeed help? Ask ' + ownAgentName() + ' “What can I do in this workspace?”'],
] as const;
function location() {
  const key = createHash('sha256').update(tourWorkspace()).digest('hex');
  return { key, path: join(stateRoot(), 'welcome-' + key + '.json') };
}
export function createWelcomeFeed(now = new Date()) {
  const { path } = location();
  mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) atomicPrivateWrite(path, now.toISOString());
}
export function welcomeFeed() {
  const { key, path } = location();
  if (!existsSync(path)) return [];
  let at: string;
  try { at = JSON.parse(readFileSync(path, 'utf8')); } catch { return []; }
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return [];
  return messages().map(([title, body], index) => {
    const status_id = 'welcome:' + key + ':' + index;
    return {
      status_id, source: 'fleet' as const, kind: 'update', title, body, attachments: [],
      // The product itself, not an agent.
      author: { role: 'Ours', display_name: 'Ours' }, revision: 1, state: 'active' as const,
      seen: existsSync(path + '.' + index), awaits_owner: false, answered: false,
      created_at: at, updated_at: at,
    };
  });
}
export function seeWelcome(id: string, revision: number) {
  const index = welcomeFeed().findIndex(item => item.status_id === id);
  if (index < 0) throw new StatusError('not_found', 'status not found');
  if (revision !== 1) throw new StatusError('invalid_request', 'expected revision 1');
  atomicPrivateWrite(location().path + '.' + index, true);
  return { seen: true };
}
