import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { managedRecoveryPath, writeManagedRecovery } from '../src/managed-recovery.js';
import {
  establishedConversation,
  retainedConversation,
} from '../src/session/retained-conversation.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'retained-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function write(name: string, value: string) {
  writeFileSync(join(dir, name), value);
}
const pending = {
  version: 1,
  session: 'pending',
  readiness: false,
  initial: 'pending',
  active: false,
} as const;

describe.each(['acp', 'codex-app-server'] as const)('retained %s', (session) => {
  const read = () => retainedConversation(dir, session, 'runner');
  const established = () => establishedConversation(dir, session);
  it('distinguishes a preallocated runner ID from an admitted conversation', () => {
    write('.session-id', 'runner\n');
    expect(read().mode).toBe('fresh');
    expect(established).toThrow();
    write('.booted', '');
    writeManagedRecovery(dir, pending);
    expect(read().mode).toBe('fresh');
    expect(established).toThrow();
    if (session === 'acp') {
      write('.acp-session-id', 'backend\r\n');
      expect(read().mode).toBe('resume');
      expect(established).toThrow();
    }
    writeManagedRecovery(dir, { ...pending, session: 'established' });
    expect(established()).toMatchObject({
      mode: 'resume',
      runner: 'runner',
      conversation: session === 'acp' ? 'backend' : 'runner',
    });
    rmSync(join(dir, '.booted'));
    expect(read).toThrow();
  });
  it('accepts a legacy boot with both IDs but never a damaged recovery cursor or indirect runner ID', () => {
    write('.booted', '');
    write('.session-id', 'runner');
    if (session === 'acp') write('.acp-session-id', 'backend');
    expect(established().mode).toBe('resume');
    writeFileSync(managedRecoveryPath(dir), '{');
    expect(read).toThrow();
    rmSync(managedRecoveryPath(dir));
    rmSync(join(dir, '.session-id'));
    write('other', 'runner');
    symlinkSync(join(dir, 'other'), join(dir, '.session-id'));
    expect(read).toThrow();
  });
});

it('uses ACP only for an omitted transport in an older role snapshot', () => {
  write('.booted', '');
  write('.session-id', 'runner');
  expect(() => establishedConversation(dir, undefined)).toThrow('TASK_CONTEXT_RESUME_UNAVAILABLE');
  write('.acp-session-id', 'backend');
  expect(establishedConversation(dir, undefined)).toMatchObject({
    mode: 'resume',
    runner: 'runner',
    conversation: 'backend',
  });
  for (const invalid of [null, '', 'unknown', ['acp'], 'constructor']) {
    expect(() => retainedConversation(dir, invalid as never, 'runner')).toThrow(
      'UNKNOWN_SESSION_TRANSPORT',
    );
  }
});
