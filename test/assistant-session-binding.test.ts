import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { bindAssistantSession, needsFreshSession, rememberAssistantSession } from '../src/assistant-chat/session-binding.js';

it('protects prior ACP IDs on first switch, interrupted startup, retry and switching back',()=>{
  const dir=mkdtempSync(join(tmpdir(),'session-binding-'));
  const codex={harness:'codex',session:'acp'}, claude={harness:'claude-code',session:'acp'};
  try{
    expect(needsFreshSession(dir,codex)).toBe(false);
    writeFileSync(join(dir,'.acp-session-id'),'codexID');
    expect(needsFreshSession(dir,codex)).toBe(true);
    rememberAssistantSession(dir,codex);
    rememberAssistantSession(dir,claude);
    expect(needsFreshSession(dir,codex)).toBe(false);
    expect(needsFreshSession(dir,claude)).toBe(true);
    bindAssistantSession(dir,claude,'starting');
    expect(needsFreshSession(dir,claude)).toBe(true);
    expect(needsFreshSession(dir,codex)).toBe(true);
    writeFileSync(join(dir,'.acp-session-id'),'claudeID');
    bindAssistantSession(dir,claude,'ready');
    expect(needsFreshSession(dir,claude)).toBe(false);
    expect(needsFreshSession(dir,codex)).toBe(true);
    writeFileSync(join(dir,'.acp-session-id'),'unknown');
    expect(needsFreshSession(dir,claude)).toBe(true);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
