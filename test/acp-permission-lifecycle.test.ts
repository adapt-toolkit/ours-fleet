import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { AcpSession } from '../src/session/acp.js';
import type {
  ConversationEventV1, PermissionRequestedPayload, PermissionResolvedPayload,
} from '../src/session/conversation-types.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-agent.mjs');
const dirs: string[] = [];
const sessions: AcpSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(extra: {
  approval?: 'ask' | 'auto' | 'allow' | 'deny';
  permissionMode?: { fleetMode: 'ask' | 'auto' | 'allow'; nativeMode: string };
  permissionMetadataSource?: 'codex-acp';
} = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'ours-acp-perm-'));
  dirs.push(stateDir);
  const session = await AcpSession.start({
    name: 'A', argv: [process.execPath, fixture], cwd: stateDir, env: {},
    stateDir, mode: 'fresh',
    permissions: {
      approval: extra.approval ?? 'ask', filesystem: 'workspace',
    },
    permissionMode: extra.permissionMode,
    permissionMetadataSource: extra.permissionMetadataSource,
    log: () => {},
  });
  sessions.push(session);
  return session;
}

const events = (session: AcpSession): ConversationEventV1[] =>
  session.conversationPage({ limit: 1_000 }).events;

async function waitForPending(session: AcpSession): Promise<ConversationEventV1> {
  for (let i = 0; i < 200 && !events(session).some(e => e.kind === 'permission.requested'); i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  return events(session).find(e => e.kind === 'permission.requested')!;
}

describe('permission lifecycle', () => {
  // D6: whatever the role's approval and the effective native mode, Fleet never settles a request the harness raised —
  // protected-MCP (authenticated or not), generic locationless execute, malformed marker and ordinary located edit
  // alike. Each one stays pending until the Owner answers.
  const RAISED = ['permission protected mcp', 'permission locationless execute', 'permission protected mcp malformed', 'permission please'];
  const MODES = [
    ['allow', { fleetMode: 'allow', nativeMode: 'agent-full-access' }],
    ['ask', { fleetMode: 'allow', nativeMode: 'agent' }],
    ['deny', { fleetMode: 'auto', nativeMode: 'agent' }],
    ['auto', { fleetMode: 'auto', nativeMode: 'agent' }],
  ] as const;
  it.each(MODES.flatMap(([approval, mode]) => RAISED.map(prompt => [approval, mode.fleetMode, prompt, mode] as const)))(
    'approval=%s, native %s: "%s" waits for the Owner and is never settled by Fleet (D6)', async (approval, _fleetMode, prompt, mode) => {
      const session = await start({ approval, permissionMetadataSource: 'codex-acp', permissionMode: { ...mode } });
      const queued = await session.queuePrompt(prompt);
      const requested = await waitForPending(session);
      expect(requested).toBeDefined();
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(events(session).some(e => e.kind === 'permission.resolved')).toBe(false);
      expect(session.snapshot().readiness).toBe('awaiting_permission');
      const option = (requested.payload as PermissionRequestedPayload).options.find(o => o.kind === 'allow_once')!;
      expect(session.respondPermission(requested.permissionId!, option.optionId)).toBe(true);
      await queued.completion;
      expect(events(session).find(e => e.kind === 'permission.resolved')!.payload as PermissionResolvedPayload)
        .toMatchObject({ decision: 'allowed', decisionSource: 'manual', optionId: option.optionId });
    });

  it.each([
    ['ask', 'ask'],
    ['auto', 'auto'],
  ] as const)('keeps protected MCP pending under effective %s', async (approval, fleetMode) => {
    const session = await start({
      approval, permissionMetadataSource: 'codex-acp',
      permissionMode: { fleetMode, nativeMode: fleetMode === 'ask' ? 'read-only' : 'agent' },
    });
    session.setControllerAttached(true);
    const queued = await session.queuePrompt('permission protected mcp');
    const requested = await waitForPending(session);
    expect(session.snapshot().readiness).toBe('awaiting_permission');
    expect(session.respondPermission(requested.permissionId!, 'decline')).toBe(true);
    await queued.completion;
  });

  it.each([
    ['generic locationless execute', 'permission locationless execute'],
    ['malformed protected marker', 'permission protected mcp malformed'],
  ])('keeps %s fail-closed under Codex allow', async (_label, prompt) => {
    const session = await start({
      approval: 'allow', permissionMetadataSource: 'codex-acp',
      permissionMode: { fleetMode: 'allow', nativeMode: 'agent-full-access' },
    });
    session.setControllerAttached(true);
    const queued = await session.queuePrompt(prompt);
    const requested = await waitForPending(session);
    expect(session.snapshot().readiness).toBe('awaiting_permission');
    expect(session.respondPermission(requested.permissionId!, 'decline')).toBe(true);
    await queued.completion;
  });

  it('does not trust the protected marker without an authenticated Codex source', async () => {
    const session = await start({
      approval: 'allow',
      permissionMode: { fleetMode: 'allow', nativeMode: 'agent-full-access' },
    });
    session.setControllerAttached(true);
    const queued = await session.queuePrompt('permission protected mcp');
    const requested = await waitForPending(session);
    expect(session.snapshot().readiness).toBe('awaiting_permission');
    expect(session.respondPermission(requested.permissionId!, 'decline')).toBe(true);
    await queued.completion;
  });

  it('honors an explicit native prompt override over neutral allow', async () => {
    const session = await start({
      approval: 'allow', permissionMetadataSource: 'codex-acp',
      permissionMode: { fleetMode: 'auto', nativeMode: 'agent' },
    });
    session.setControllerAttached(true);
    const queued = await session.queuePrompt('permission protected mcp');
    const requested = await waitForPending(session);
    expect(session.respondPermission(requested.permissionId!, 'decline')).toBe(true);
    await queued.completion;
  });

  it('stamps pending permissions with their generation and no expiry (D6)', async () => {
    const session = await start();
    void session.queuePrompt('permission please');
    const requested = await waitForPending(session);
    const payload = requested.payload as PermissionRequestedPayload;
    expect(requested.sessionGeneration).toBe(session.conversationSnapshot().sessionGeneration);
    expect(payload).not.toHaveProperty('expiresAt');
  });

  it('waits for the Owner with no controller attached and no timeout, then takes the answer (D6)', async () => {
    const session = await start();
    const queued = await session.queuePrompt('permission please');
    const requested = await waitForPending(session);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(events(session).some(e => e.kind === 'permission.resolved')).toBe(false);
    expect(session.respondPermission(requested.permissionId!, 'allow')).toBe(true);
    await queued.completion;
    expect(events(session).find(e => e.kind === 'permission.resolved')!.payload as PermissionResolvedPayload)
      .toMatchObject({ decision: 'allowed', decisionSource: 'manual' });
  });

  it('a controller leaving never decides a pending request (D6)', async () => {
    const session = await start();
    session.setControllerAttached(true);
    const queued = await session.queuePrompt('permission please');
    const requested = await waitForPending(session);
    session.setControllerAttached(false);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(events(session).some(e => e.kind === 'permission.resolved')).toBe(false);
    expect(session.respondPermission(requested.permissionId!, 'allow')).toBe(true);
    await queued.completion;
  });

  it('a request still pending when the harness ends its turn ends with it, recorded as cancelled (D6)', async () => {
    const session = await start();
    const queued = await session.queuePrompt('permission abandon');
    const requested = await waitForPending(session);
    await queued.completion;
    const resolved = events(session).find(e =>
      e.kind === 'permission.resolved' && e.permissionId === requested.permissionId);
    expect(resolved?.payload as PermissionResolvedPayload).toMatchObject({
      decision: 'cancelled', decisionSource: 'automatic', reason: 'the turn ended while this request was pending',
    });
    expect(session.conversationSnapshot().pendingPermissionIds).toEqual([]);
    expect(session.respondPermission(requested.permissionId!, 'allow')).toBe(false);
  });

  it('validates the session generation on v2 responses', async () => {
    const session = await start();
    session.setControllerAttached(true);
    const queued = await session.queuePrompt('permission please');
    const requested = await waitForPending(session);
    const generation = session.conversationSnapshot().sessionGeneration;
    expect(session.respondPermissionV2(requested.permissionId!, 'allow', 'stale-generation'))
      .toBe('stale');
    expect(session.respondPermissionV2(requested.permissionId!, 'allow', generation))
      .toBe('accepted');
    // First writer won; the second identical answer is stale.
    expect(session.respondPermissionV2(requested.permissionId!, 'allow', generation))
      .toBe('stale');
    await queued.completion;
  });

  it('records cancelled permission decisions when the turn is interrupted', async () => {
    const session = await start();
    session.setControllerAttached(true);
    const queued = await session.queuePrompt('permission please');
    const requested = await waitForPending(session);
    await session.interrupt('owner');
    await queued.completion;
    const resolved = events(session).find(e =>
      e.kind === 'permission.resolved' && e.permissionId === requested.permissionId)!;
    expect(resolved.payload as PermissionResolvedPayload).toMatchObject({
      decision: 'cancelled', decisionSource: 'automatic',
    });
  });
});
