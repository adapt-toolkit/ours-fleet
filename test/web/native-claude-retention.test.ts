import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeSessionCatalogue } from '../../src/application/claude-session-catalogue.js';
import { ClaudeSessionResume } from '../../src/application/claude-session-resume.js';
import type { NativeClaudeTransport } from '../../src/harness/native-claude-sdk.js';
import type { NativeParticipation } from '../../src/native-participation.js';

const activeId = 'aaaaaaaa-0000-4000-8000-000000000001';
const bridgedId = 'aaaaaaaa-0000-4000-8000-000000000002';
const managedId = 'aaaaaaaa-0000-4000-8000-000000000003';
const archivedId = 'aaaaaaaa-0000-4000-8000-000000000004';
const otherId = 'aaaaaaaa-0000-4000-8000-000000000005';
const row = (id: string, cwd = '/fixture/project') => ({ id, cwd, timestamp: 1000 });

function transport(overrides: Partial<NativeClaudeTransport> = {}): NativeClaudeTransport {
  return {
    live: async () => [row(activeId), row(managedId)],
    archive: async (offset, limit) => [row(activeId), row(archivedId), row(managedId), row(otherId)].slice(offset, offset + limit),
    session: async id => row(id),
    transcript: async () => [{ id: 'real-native-message', role: 'user', text: 'Previous transcript' }],
    resume: async () => ({}), ...overrides,
  };
}

describe('Claude terminal catalogue', () => {
  it('lists pre-installation live Claude sessions without reading saved metadata or inventing a bridge', async () => {
    const archived = vi.fn(), transcript = vi.fn();
    const catalogue = new ClaudeSessionCatalogue({ transport: transport({ archive: archived, transcript }),
      managed: () => new Set([managedId]), bridged: async () => [{ ...row(bridgedId), roleId: 'native-role' }],
      resumeEnabled: async () => true, resuming: () => [] });
    const result = await catalogue.active();
    expect(result.sessions).toEqual([
      expect.objectContaining({ id: activeId, input: 'unavailable', state: 'active' }),
      expect.objectContaining({ id: bridgedId, input: 'bridge', roleId: 'native-role' }),
    ]);
    expect(result.sessions[0]).not.toHaveProperty('roleId');
    expect(archived).not.toHaveBeenCalled();
    expect(transcript).not.toHaveBeenCalled();
  });

  it('pages only inactive metadata, skips active and managed rows, and reads transcripts on selection', async () => {
    const sdk = transport();
    const transcript = vi.spyOn(sdk, 'transcript');
    const catalogue = new ClaudeSessionCatalogue({ transport: sdk, managed: () => new Set([managedId]),
      bridged: async () => [], resumeEnabled: async () => true, resuming: () => [] });
    const first = await catalogue.inactive(1, undefined);
    expect(first.sessions).toEqual([expect.objectContaining({ id: archivedId, input: 'resume', state: 'inactive' })]);
    expect(first.nextCursor).toBeTruthy();
    expect((await catalogue.inactive(1, first.nextCursor)).sessions.map(session => session.id)).toEqual([otherId]);
    expect(transcript).not.toHaveBeenCalled();
    await expect(catalogue.transcript(archivedId, 20)).resolves.toEqual({ messages: [expect.objectContaining({ text: 'Previous transcript' })] });
    expect(transcript).toHaveBeenCalledTimes(1);
    expect(transcript).toHaveBeenCalledWith(archivedId, '/fixture/project', 20);
    await expect(catalogue.transcript(managedId, 20)).rejects.toMatchObject({ code: 'resource_not_found' });
  });

  it('retains the native origin of an exact Claude session after an SDK resume and restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-claude-origin-'));
    let rows = [row(archivedId), row(otherId)];
    const sdk = transport({ archive: async (offset, limit) => rows.slice(offset, offset + limit) });
    const managed = new Set([managedId]);
    const options = { transport: sdk, originDirectory: root, managed: () => managed,
      bridged: async () => [], resuming: () => [], resumeEnabled: async () => true };
    try {
      const before = new ClaudeSessionCatalogue(options);
      await before.rememberNativeOrigin(archivedId);
      rows = [row(otherId)]; // the Agent SDK now classifies the exact resumed UUID as programmatic
      const after = new ClaudeSessionCatalogue(options);
      const page = await after.inactive(1, undefined);
      expect(page.sessions).toEqual([expect.objectContaining({ id: archivedId, input: 'resume' })]);
      expect((await after.inactive(1, page.nextCursor)).sessions.map(session => session.id)).toEqual([otherId]);
      await expect(after.rememberNativeOrigin(bridgedId)).rejects.toMatchObject({ code: 'resource_not_found' });
      managed.add(archivedId);
      expect((await after.inactive(20, undefined)).sessions.map(session => session.id)).toEqual([otherId]);
    } finally { rmSync(root, { force: true, recursive: true }); }
  });
});

it('serializes archive resumes, fences the handoff, and replays the receipt without sending twice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-resume-'));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let prepared = 0;
  const original = vi.fn(async () => row(archivedId, root));
  const leave = vi.fn(async () => {});
  const registry = {
    authorization: () => ({ grant: 'test-grant' }),
    prepareClaudeResume: async (_id: string, inactive: () => Promise<boolean>) => { expect(await inactive()).toBe(true); prepared++; },
    start: async () => true, setMetadata: () => {}, runtimeGeneration: () => 'activation-generation',
    withVerifiedSession: async (_harness: string, _id: string, commit: (self: { generation: string }) => void) => commit({ generation: 'activation-generation' }),
    leave,
  } as unknown as NativeParticipation;
  const sdk = transport();
  const submit = vi.spyOn(sdk, 'resume').mockImplementation(async turn => {
    expect(turn.id).toBe(archivedId);
    expect(turn.cwd).toBe(root);
    expect(turn.text).toBe('Exact initiating message');
    await turn.beforeDispatch();
    turn.submitted();
    await gate;
    return { blocked: 'Approval required in Claude Code' };
  });
  const controller = new ClaudeSessionResume(root, sdk, { archived: original, rememberNativeOrigin: async () => {} }, async () => registry);
  try {
    const receipt = await controller.start(archivedId, 'request-a', 'Exact initiating message');
    expect(receipt).toMatchObject({ state: 'starting', settled: false });
    await expect(controller.start(archivedId, 'request-b', 'Do not send')).rejects.toMatchObject({
      code: 'conflict', details: { reason: 'resume_in_progress' },
    });
    await expect(controller.start(archivedId, 'request-a', 'Changed text')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'request-a')).toMatchObject({ state: 'submitted', settled: false }));
    release();
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'request-a')).toMatchObject({
      state: 'submitted', settled: true, error: 'Approval required in Claude Code',
    }));
    await expect(controller.start(archivedId, 'request-a', 'Exact initiating message')).resolves.toMatchObject({ state: 'submitted', settled: true });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(prepared).toBe(1);
    expect(leave).toHaveBeenCalledTimes(1);
    expect(controller.active()).toEqual([]);
  } finally { release(); await controller.close(); rmSync(root, { force: true, recursive: true }); }
});
