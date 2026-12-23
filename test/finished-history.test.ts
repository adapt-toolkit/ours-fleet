import { it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleSessionControlAdapter } from '../src/application/session-control.js';
import { markDurableSession, TEMP_SUPERVISOR_FILE } from '../src/temp-lifecycle.js';

it('reads finished App history across generations without a control socket, excluding other threads and replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'finished-'));
  try {
    const control = new RoleSessionControlAdapter(dir);
    mkdirSync(join(dir,'.conversation'));
    const events = ['other','saved','saved','saved','saved'].map((acpSessionId,i) => ({
      roleId:'Alpha', schemaVersion:1, seq:i+1, sessionGeneration:i<3?'first':'last',
      acpSessionId, kind:'message.replace', source:i===2?'agent_replay':'agent', payload:{text:String(i)},
    }));
    writeFileSync(join(dir,'.conversation','events-000001.jsonl'),events.map(e=>JSON.stringify(e)).join('\n')+'\n{"torn"');
    writeFileSync(join(dir,'.acp-session-id'),'saved');
    await expect(control.conversationTail()).rejects.toMatchObject({code:'control_unavailable'});
    markDurableSession(dir);
    await expect(control.conversationTail()).rejects.toMatchObject({code:'control_unavailable'});
    writeFileSync(join(dir,TEMP_SUPERVISOR_FILE),JSON.stringify({version:1,role:'Alpha',launchId:'x',kind:'detached',pid:2147483647}));
    const latest = await control.conversationTail({limit:2});
    expect(latest.events.map(e=>e.seq)).toEqual([4,5]);
    expect(latest.snapshot).toMatchObject({readiness:'offline',pendingPermissionIds:[],sessionGeneration:'last'});
    expect((await control.conversationTail({before:latest.olderCursor})).events.map(e=>e.seq)).toEqual([2]);
    expect((await control.conversationPage({after:'2'})).events.map(e=>e.seq)).toEqual([4,5]);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
