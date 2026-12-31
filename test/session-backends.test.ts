import { it, expect } from 'vitest';
import { SESSION_BACKENDS, isSessionBackend, sessionTransport } from '../src/session/backends.js';
import { sessionBackendCapabilities } from '../src/session/types.js';
import { conversationFile, sharesRunnerId } from '../src/session/retained-conversation.js';

it('has one transport contract for role snapshots, capability discovery and retained conversation paths', () => {
  expect(SESSION_BACKENDS).toEqual(['acp', 'codex-app-server']);
  for (const id of SESSION_BACKENDS) expect(isSessionBackend(id)).toBe(true);
  expect(conversationFile()).toBe('.acp-session-id');
  expect(sharesRunnerId()).toBe(false);
  expect(() => sessionTransport(undefined)).toThrow('UNKNOWN_SESSION_TRANSPORT');
  expect(sharesRunnerId('acp')).toBe(false);
  expect(sessionTransport('acp').resumeHistory).toBe(true);
  expect(sessionBackendCapabilities('acp', 'codex')).toMatchObject({
    steering: false,
    toolBoundaryDelivery: true,
    messagePhases: true,
  });
  expect(sessionBackendCapabilities('acp', 'custom')).toMatchObject({
    steering: false,
    toolBoundaryDelivery: true,
    messagePhases: false,
  });
  expect(conversationFile('codex-app-server')).toBe('.session-id');
  expect(sharesRunnerId('codex-app-server')).toBe(true);
  expect(sessionTransport('codex-app-server').resumeHistory).toBe(false);
  expect(sessionBackendCapabilities('codex-app-server')).toMatchObject({
    steering: true,
    toolBoundaryDelivery: false,
    messagePhases: true,
  });
});
it('does not resolve malformed backend ids through an inherited key or a conversion to string', () => {
  for (const id of ['__proto__', 'constructor', 'toString', 'acp ', ['acp'], {}, null, undefined]) {
    expect(isSessionBackend(id)).toBe(false);
    expect(() => sessionTransport(id)).toThrow('UNKNOWN_SESSION_TRANSPORT');
  }
});

it('does not use an ACP history marker to join earlier App Server generations', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { verifiedHistoryBinding } = await import('../src/application/conversation-history.js');
  const dir = mkdtempSync(join(tmpdir(), 'bound-'));
  try {
    writeFileSync(join(dir, '.acp-session-id'), 'same');
    writeFileSync(join(dir, '.session-id'), 'same');
    expect(await verifiedHistoryBinding(dir, 'acp', 'same')).toBe('same');
    expect(await verifiedHistoryBinding(dir, 'codex-app-server', 'same')).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
