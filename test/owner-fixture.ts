import { agentId } from './fixtures/agent-id.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { agentDir } from '../src/paths.js';
import { activateChat, verifiedChatBinding } from '../src/assistant-chat/binding.js';
import { OwnerTickets, type Operation } from '../src/application/owner-operations.js';

export function personalFixture() {
  vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');
  const dir=agentDir('Assistant');
  const runtime={role:'Assistant',dir,cid:agentId('Assistant') + '@'+'a'.repeat(64),generation:1,capability:'local',task:false};
  mkdirSync(join(dir,'.ours-bridge'),{recursive:true});
  writeFileSync(join(dir,'.ours-bridge','descriptor.json'),JSON.stringify(runtime));
  activateChat(runtime);
  const binding=verifiedChatBinding(runtime)!;
  const tickets=new OwnerTickets();
  return {scope:binding.scope, claim:(input:Operation)=>tickets.take(tickets.offer(binding,input))!};
}
