import { agentId } from './fixtures/agent-id.mjs';
import { it, vi, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentDir, agentsRoot, stateRoot, tmpRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { publish } from '../src/assistant-chat/tools.js';
import { FleetResourceViews } from '../src/web/resource-views.js';
import { chatSummary, chatPreview } from '../src/web/assistant-chat-routes.js';
afterEach(() => vi.unstubAllEnvs());
it.each(['assistant-chat','previews'] as const)('keeps idle %s quiet and signals real commits', async res => {
  const home = mkdtempSync('/tmp/zzpc-'); vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');vi.stubEnv('OURS_FLEET_HOME', home); vi.stubEnv('HOME', home); const cid = agentId('Assistant') + '@' + 'a'.repeat(64), dir = agentDir('Assistant');
  mkdirSync(join(dir, '.ours-bridge'), { recursive: true }); mkdirSync(tmpRoot(), { recursive: true }); writeFileSync(join(home, 'fleet.yaml'), 'roles: {}\n');
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid, generation: 2, capability: 'test' }));
  const rt = { role: 'Assistant', dir, cid, generation: 2, capability: 'test', task: false }; activateChat(rt); const b = verifiedChatBinding(rt)!; publish(b, { request_key: 'r', text: 'x' });
  let n = 0;
  const delay = () => new Promise(resolve => setTimeout(resolve, 160));
    const views = new FleetResourceViews({ configPath: join(home, 'fleet.yaml'), roots: [agentsRoot(), tmpRoot()] } as any, async () => { n++; return res === 'previews' ? { p: chatPreview() } : chatSummary(); });
    const r: any = new EventEmitter(); r.write = () => true; r.end = () => {};
    const c = views.open(r, 'o', () => true); views.register('o', c.connectionId, 'v', 1, { viewId: 'v', resource: res, ...(res === 'previews' ? { ids: ['Assistant'] } : {}) });
  try {
    await vi.waitFor(() => expect(n).toBeGreaterThan(0));
    await delay();
    const baseline = n;
    await delay();
    expect(n).toBe(baseline);
    const hold = openChat(stateRoot());
    try {
      publish(b, {request_key:'next',text:'second'});
      await vi.waitFor(() => expect(n).toBeGreaterThan(baseline));
      await delay();
      const last = n;
      await delay();
      expect(n).toBe(last);
    } finally { hold.close(); }
  } finally { views.close(); rmSync(home,{recursive:true,force:true}); }
});
