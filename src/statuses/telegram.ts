import { ownAgentName } from '../application/agent-display-name.js';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite } from '../agent-ours/state.js';
import { stateRoot } from '../paths.js';
import type { StatusRecord } from './status-store.js';

export interface StatusChannel { route: string; revision: string; workspace: string; since: string }
const channelPath = () => join(stateRoot(), 'telegram-statuses.json');
const errorPath = () => join(stateRoot(), 'telegram-status-error.json');
function read<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
export const statusChannel = () => read<StatusChannel>(channelPath());
export const statusError = () => read<{message: string}>(errorPath())?.message;
export function setStatusChannel(channel?: StatusChannel) {
  mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
  if (channel) atomicPrivateWrite(channelPath(), channel);
  else rmSync(channelPath(), { force: true });
  rmSync(errorPath(), { force: true });
}

export function statusMessage(status: StatusRecord, channel: StatusChannel) {
  const agent = status.author.display_name || status.author.role;
  const action = ['question', 'permission', 'secret'].includes(status.kind);
  const target = '/feed/agents/' + encodeURIComponent(status.author.identity_cid) + '/' + encodeURIComponent(status.status_id);
  const label = action ? 'Open Ours App to answer' : 'Open Ours App';
  if (status.kind === 'permission' || status.kind === 'secret') {
    // A native title may be a complete shell command. Keep request details in the App.
    const request = status.kind === 'permission' ? 'Permission request' : 'Secret submission request';
    return message(channel, agent + ' · ' + request, label, target);
  }
  const heading = agent + ' · ' + status.kind + '\n' + status.title;
  const choices = status.interaction?.options?.map(option => '• ' + option.label + (option.recommended ? ' (recommended)' : '')) ?? [];
  return message(channel, [heading, status.body, ...choices].filter(Boolean).join('\n'), label, target);
}
export function message(channel: StatusChannel, content: string, label: string, target: string) {
  const link = '\n\n' + label + '\n' + channel.workspace + target;
  const max = 4000 - link.length;
  return (content.length > max ? content.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : content) + link;
}

/** One attempt after the authoritative commit. Never enqueue a fallback notification. */
export async function sendTelegram(channel: StatusChannel, text: string) {
  try {
    const { connectorEndpoint } = await import('../web/telegram-routes.js');
    const { base, credential } = connectorEndpoint();
    const response = await fetch(base + '/statuses', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', ...(credential ? { 'x-ours-api-token': credential() } : {}) },
      body: JSON.stringify({ route: channel.route, expectedRevision: channel.revision, text }),
    });
    if (!response.ok || !(await response.json() as { ok?: boolean }).ok) throw Error();
  } catch {
    const message = `A Fleet status could not be delivered at ${new Date().toISOString()}. Check the Telegram connector and reconnect ${ownAgentName()} if needed.`;
    console.warn(message);
    try { if (statusChannel()?.since === channel.since) atomicPrivateWrite(errorPath(), { message }); }
    catch { console.warn('Could not save Telegram delivery error.'); }
  }
}
