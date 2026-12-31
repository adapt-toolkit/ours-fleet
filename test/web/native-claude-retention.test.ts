import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeSessionCatalogue } from '../../src/harness/claude-session-catalogue.js';
import { ClaudeSessionResume } from '../../src/harness/claude-session-resume.js';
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
    transcript: async () => ({messages:[{ id: 'real-native-message', role: 'user', text: 'Previous transcript' }]}),
    host: async () => ({ ended: new Promise(() => {}), stop: () => {} }), ...overrides,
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
    // Activity comes only from a bridged session's own plugin report; an unhooked live process is unknown.
    expect(result.sessions.map(session => session.activity)).toEqual(['unknown', 'unknown']);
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

it('returns the exact current row of one session, active first, never guessing another', async () => {
  const catalogue = new ClaudeSessionCatalogue({ transport: transport(), managed: () => new Set([managedId]),
    bridged: async () => [{ ...row(bridgedId), roleId: 'native-role', activity: 'running' }],
    resumeEnabled: async () => true, resuming: () => [] });
  await expect(catalogue.session(bridgedId)).resolves.toEqual({ session: expect.objectContaining({
    id: bridgedId, state: 'active', input: 'bridge', roleId: 'native-role', activity: 'running' }) });
  await expect(catalogue.session(activeId)).resolves.toEqual({ session: expect.objectContaining({ id: activeId, state: 'active', input: 'unavailable', activity: 'unknown' }) });
  const inactive = await catalogue.session(archivedId);
  expect(inactive.session).toMatchObject({ id: archivedId, state: 'inactive', input: 'resume' });
  expect(inactive.session).not.toHaveProperty('activity');
  await expect(catalogue.session(managedId)).rejects.toMatchObject({ code: 'resource_not_found' });
  await expect(catalogue.session('not-a-uuid')).rejects.toMatchObject({ code: 'invalid_request' });
});

/** A registry double whose plugin bridge becomes live once the hosted runtime has started. */
function hostedFixture(root: string, options: { pluginStarts?: boolean } = {}) {
  const bridge = join(root, 'bridge');
  mkdirSync(bridge, { recursive: true });
  let live = false, activation = '';
  const calls = { leave: 0, start: 0, prepared: 0, hosted: 0, stopped: 0 };
  let end!: (value: { failed?: string }) => void;
  const ended = new Promise<{ failed?: string }>(resolve => { end = resolve; });
  const control = { grant: 'test-grant' as string | undefined, generation: 'activation-generation' as string | undefined };
  const registry = {
    authorization: () => control.grant ? { grant: control.grant } : undefined,
    prepareClaudeResume: async (_id: string, inactive: () => Promise<boolean>) => { expect(await inactive()).toBe(true); calls.prepared++; },
    start: async (_harness: string, _id: string, _verify: unknown, issued: string) => { expect(issued).toMatch(/^[0-9a-f-]{36}$/); activation = issued; calls.start++; return true; },
    setMetadata: () => {}, runtimeGeneration: () => control.generation,
    chatReadyClaudeRole: async () => live ? 'NativeRole' : undefined,
    // The live bridge reports the activation the registry admitted, as the real registry does.
    claudeBridge: () => live ? { directory: bridge, cid: 'cid', grant: 'test-grant', activation } : undefined,
    leave: async () => { calls.leave++; live = false; },
  } as unknown as NativeParticipation;
  const sdk = transport({
    live: async () => [],
    host: async request => {
      calls.hosted++;
      expect(request.id).toBe(archivedId);
      expect(request.cwd).toBe(root);
      await request.started();
      if (options.pluginStarts !== false) {
        writeFileSync(join(bridge, 'state.json'), JSON.stringify({ status: 'idle', at: Date.now(), correlations: {}, finished: [] }));
        writeFileSync(join(bridge, 'alive.json'), JSON.stringify({ at: Date.now() }));
        live = true;
      }
      request.signal.addEventListener('abort', () => end({}));
      return { ended, stop: () => { calls.stopped++; end({}); } };
    },
  });
  const catalogue = { archived: async () => row(archivedId, root), rememberNativeOrigin: async () => {} };
  return { registry, sdk, catalogue, calls, end, bridge, control };
}

it('activates an inactive session without any message and keeps it chat-ready across turns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-host-'));
  const fixture = hostedFixture(root);
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry);
  try {
    expect(await controller.start(archivedId, 'request-a')).toMatchObject({ state: 'starting', settled: false });
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'request-a')).toEqual({
      id: archivedId, requestId: 'request-a', state: 'ready', settled: true, roleId: 'NativeRole' }));
    // Ready is not the end of the runtime: nothing left, nothing stopped, the activation stays.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(fixture.calls).toMatchObject({ hosted: 1, leave: 0, stopped: 0, start: 1, prepared: 1 });
    // A second activation (reload, another tab) reuses the live runtime and its exact role.
    expect(await controller.start(archivedId, 'request-b')).toEqual({ id: archivedId, requestId: 'request-b', state: 'ready', settled: true, roleId: 'NativeRole' });
    expect(fixture.calls.hosted).toBe(1);
    // Replays read the stored receipt; a different request under the same id is refused.
    expect(await controller.start(archivedId, 'request-a')).toMatchObject({ state: 'ready', roleId: 'NativeRole' });
    await expect(controller.start(archivedId, 'request-a', 'now with text')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    // The Claude process exits: participation is released exactly once and the session is inactive again.
    fixture.end({});
    await vi.waitFor(() => expect(fixture.calls.leave).toBe(1));
    await vi.waitFor(() => expect(controller.active()).toEqual([]));
    expect(controller.receipt(archivedId, 'request-a')).toMatchObject({ state: 'ready', settled: true });
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it('Finish stops a runtime this Fleet hosts and leaves the session saved and resumable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-host-'));
  const fixture = hostedFixture(root);
  const runtimes: Array<[string, boolean]> = [];
  const permissions = { ask: async () => 'deny' as const, hosted: () => {}, runtime: (roleId: string, on: boolean) => { runtimes.push([roleId, on]); } };
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, {}, permissions);
  try {
    expect(await controller.finish(archivedId)).toBe(false); // nothing hosted yet
    await controller.start(archivedId, 'request-f');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'request-f')).toMatchObject({ state: 'ready' }));
    expect(runtimes).toEqual([['NativeRole', true]]);
    expect(await controller.finish(archivedId)).toBe(true);
    // The registration leaves (identity and history are not withdrawn); the session can be resumed again.
    expect(fixture.calls.leave).toBe(1);
    expect(runtimes.at(-1)).toEqual(['NativeRole', false]);
    expect(await controller.start(archivedId, 'request-g')).toMatchObject({ state: 'starting' });
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it('inactive rows keep the mission the session was last attached to', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fleet-claude-mission-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  try {
    const { createHash } = await import('node:crypto');
    const dir = join(home, '.ours-fleet', 'session-associations', 'history');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, createHash('sha256').update(`native:claude:${archivedId}`).digest('hex') + '.json'), JSON.stringify({ taskId: 'task-7', at: 'x' }));
    const catalogue = new ClaudeSessionCatalogue({ transport: transport(), managed: () => new Set([managedId]),
      bridged: async () => [], resumeEnabled: async () => true, resuming: () => [] });
    const { sessions } = await catalogue.inactive(10, undefined);
    expect(sessions.find(session => session.id === archivedId)).toMatchObject({ lastMissionId: 'task-7' });
    expect(sessions.find(session => session.id === otherId)).not.toHaveProperty('lastMissionId');
  } finally { vi.unstubAllEnvs(); rmSync(home, { force: true, recursive: true }); }
});

it('a compatibility send activates and queues one message through the plugin bridge without ending the runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-host-send-'));
  const fixture = hostedFixture(root);
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry);
  // The plugin's bridge claims each queued input.
  const claimer = setInterval(() => {
    try {
      for (const name of readdirSync(fixture.bridge).filter(file => file.startsWith('input-'))) {
        const path = join(fixture.bridge, name), value = JSON.parse(readFileSync(path, 'utf8'));
        if (!value.claimed) writeFileSync(path, JSON.stringify({ ...value, claimed: true }));
      }
    } catch { /* not yet */ }
  }, 50);
  try {
    await controller.start(archivedId, 'legacy-1', 'Exact initiating message');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'legacy-1')).toEqual({
      id: archivedId, requestId: 'legacy-1', state: 'submitted', settled: true, roleId: 'NativeRole' }), { timeout: 5000 });
    const queued = readdirSync(fixture.bridge).filter(file => file.startsWith('input-')).map(file => JSON.parse(readFileSync(join(fixture.bridge, file), 'utf8')));
    expect(queued).toEqual([expect.objectContaining({ text: 'Exact initiating message', claimed: true, sequence: 1 })]);
    expect(fixture.calls).toMatchObject({ leave: 0, stopped: 0 });
  } finally { clearInterval(claimer); await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it('fails and releases the activation when the plugin never becomes chat-ready; close stops hosted runtimes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-host-noplugin-'));
  const fixture = hostedFixture(root, { pluginStarts: false });
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, { readyMs: 400 });
  try {
    await controller.start(archivedId, 'request-x');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'request-x')).toMatchObject({
      state: 'failed', settled: true, error: expect.stringMatching(/plugin did not start/) }), { timeout: 5000 });
    expect(controller.receipt(archivedId, 'request-x')).not.toHaveProperty('roleId');
    expect(fixture.calls).toMatchObject({ stopped: 1, leave: 1 });
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }

  const second = mkdtempSync(join(tmpdir(), 'fleet-claude-host-close-'));
  const running = hostedFixture(second);
  const hosted = new ClaudeSessionResume(join(second, 'state'), running.sdk, running.catalogue, async () => running.registry);
  try {
    await hosted.start(archivedId, 'request-y');
    await vi.waitFor(() => expect(hosted.receipt(archivedId, 'request-y')).toMatchObject({ state: 'ready' }));
    await hosted.close();
    expect(running.calls.leave).toBe(1);
    await expect(hosted.start(archivedId, 'request-z')).rejects.toMatchObject({ code: 'capability_unavailable' });
  } finally { rmSync(second, { force: true, recursive: true }); }
});

it('a compatibility send to a ready hosted session never detaches the runtime from Fleet shutdown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-host-r1-'));
  const fixture = hostedFixture(root);
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, { claimMs: 300 });
  try {
    await controller.start(archivedId, 'activate-r1');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'activate-r1')).toMatchObject({ state: 'ready', roleId: 'NativeRole' }));
    // An earlier App version sends text to the now-ready session; nothing claims it, so it settles on its own.
    await controller.start(archivedId, 'legacy-r1', 'Compatibility message');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'legacy-r1')).toMatchObject({ settled: true, roleId: 'NativeRole' }), { timeout: 5000 });
    expect(fixture.calls).toMatchObject({ hosted: 1, stopped: 0, leave: 0 });
    // Fleet shutdown still owns, stops and waits for the hosted runtime.
    await controller.close();
    expect(fixture.calls.leave).toBe(1);
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it('disabling participation or withdrawing the registration stops a ready hosted runtime and releases it', async () => {
  for (const change of ['revoke', 'withdraw'] as const) {
    const root = mkdtempSync(join(tmpdir(), `fleet-claude-host-r2-${change}-`));
    const fixture = hostedFixture(root);
    const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry);
    try {
      await controller.start(archivedId, `activate-${change}`);
      await vi.waitFor(() => expect(controller.receipt(archivedId, `activate-${change}`)).toMatchObject({ state: 'ready' }));
      expect(fixture.calls.stopped).toBe(0);
      if (change === 'revoke') fixture.control.grant = undefined; else fixture.control.generation = undefined;
      // stop() is an idempotent abort; the ownership check and the final cleanup may both call it.
      await vi.waitFor(() => expect(fixture.calls.stopped).toBeGreaterThanOrEqual(1), { timeout: 5000 });
      await vi.waitFor(() => expect(controller.active()).toEqual([]), { timeout: 5000 });
      expect(controller.receipt(archivedId, `activate-${change}`)).toMatchObject({ state: 'ready', settled: true });
    } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
  }
}, 30_000);

it('a failure after the runtime was created stops it before reporting failed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-host-r2-guard-'));
  const fixture = hostedFixture(root, { pluginStarts: false });
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, { readyMs: 5000 });
  try {
    await controller.start(archivedId, 'activate-guard');
    await vi.waitFor(() => expect(fixture.calls.hosted).toBe(1));
    fixture.control.grant = 'another-grant'; // authorization changed while waiting for readiness
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'activate-guard')).toMatchObject({ state: 'failed', settled: true }), { timeout: 5000 });
    expect(fixture.calls.stopped).toBe(1);
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it('a compatibility send to an already-ready ordinary session reports progress, not failure, until its claim', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-ordinary-r3-'));
  const bridge = join(root, 'bridge');
  mkdirSync(bridge, { recursive: true });
  writeFileSync(join(bridge, 'state.json'), JSON.stringify({ status: 'idle', at: Date.now(), correlations: {}, finished: [] }));
  writeFileSync(join(bridge, 'alive.json'), JSON.stringify({ at: Date.now() }));
  const host = vi.fn();
  // An ordinary terminal session whose own plugin bridge is live: nothing is hosted by Fleet.
  const registry = {
    authorization: () => ({ grant: 'test-grant' }),
    chatReadyClaudeRole: async () => 'TerminalRole',
    claudeBridge: () => ({ directory: bridge, cid: 'cid', grant: 'test-grant', activation: 'p-' + 'e'.repeat(64) }),
  } as unknown as NativeParticipation;
  const controller = new ClaudeSessionResume(join(root, 'state'), transport({ host }),
    { archived: async () => row(archivedId, root), rememberNativeOrigin: async () => {} }, async () => registry, { claimMs: 5000 });
  const inputs = () => readdirSync(bridge).filter(file => file.startsWith('input-'));
  try {
    expect(await controller.start(archivedId, 'legacy-r3', 'Text for a terminal session')).toMatchObject({ state: 'starting', settled: false, roleId: 'TerminalRole' });
    await vi.waitFor(() => expect(inputs()).toHaveLength(1));
    // Queued, not yet claimed by the plugin: a status poll must not report a definite failure.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(controller.receipt(archivedId, 'legacy-r3')).toMatchObject({ state: 'starting', settled: false });
    const path = join(bridge, inputs()[0]);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), claimed: true }));
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'legacy-r3')).toEqual({
      id: archivedId, requestId: 'legacy-r3', state: 'submitted', settled: true, roleId: 'TerminalRole' }));
    // A replay reads the receipt and never queues the text again.
    expect(await controller.start(archivedId, 'legacy-r3', 'Text for a terminal session')).toMatchObject({ state: 'submitted' });
    expect(inputs()).toHaveLength(1);
    expect(host).not.toHaveBeenCalled();
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it('a running terminal session that is not chat-ready is never started again: joining is retryable, unjoined says why', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-running-s1-'));
  const host = vi.fn();
  for (const joined of [true, false]) {
    const registry = {
      authorization: () => ({ grant: 'test-grant' }),
      chatReadyClaudeRole: async () => undefined,
      list: () => joined ? [{ harness: 'claude', nativeId: archivedId, name: 'TerminalRole', cid: 'cid' }] : [],
    } as unknown as NativeParticipation;
    const controller = new ClaudeSessionResume(join(root, `state-${joined}`), transport({ host, live: async () => [row(archivedId, root)] }),
      { archived: async () => row(archivedId, root), rememberNativeOrigin: async () => {} }, async () => registry);
    try {
      await expect(controller.start(archivedId, `running-${joined}`)).rejects.toMatchObject({
        code: 'conflict', retryable: joined, details: { reason: 'active_session', joined },
        message: joined ? 'This session is still joining Ours. Try again in a moment.'
          : 'Ours can’t join this running session. When it ends in its terminal, open it here and choose Resume.',
      });
    } finally { await controller.close(); }
  }
  expect(host).not.toHaveBeenCalled();
  rmSync(root, { force: true, recursive: true });
});

it('an unclaimed compatibility message does not hold a revoked or shut-down runtime until the claim timeout', async () => {
  for (const change of ['revoke', 'shutdown'] as const) {
    const root = mkdtempSync(join(tmpdir(), `fleet-claude-host-r2b-${change}-`));
    const fixture = hostedFixture(root);
    // The plugin never claims: without prompt cancellation this would wait the full 60 s claim window.
    const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, { claimMs: 60_000 });
    try {
      await controller.start(archivedId, `legacy-${change}`, 'Queued and never claimed');
      await vi.waitFor(() => expect(readdirSync(fixture.bridge).filter(file => file.startsWith('input-'))).toHaveLength(1));
      const started = Date.now();
      if (change === 'revoke') {
        fixture.control.grant = undefined;
        await vi.waitFor(() => expect(fixture.calls.stopped).toBeGreaterThanOrEqual(1), { timeout: 5000 });
        await vi.waitFor(() => expect(controller.active()).toEqual([]), { timeout: 5000 });
      } else await controller.close();
      expect(Date.now() - started).toBeLessThan(5000);
      expect(fixture.calls.leave).toBe(1);
      // Already queued, so the outcome is unknown; the request is never replayed.
      expect(controller.receipt(archivedId, `legacy-${change}`)).toMatchObject({ state: 'delivery_unknown', settled: true });
      expect(readdirSync(fixture.bridge).filter(file => file.startsWith('input-'))).toHaveLength(1);
    } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
  }
}, 30_000);

it('rechecks authority after inactive session lookup and before creating a hosted activation',async()=>{
  const root=mkdtempSync(join(tmpdir(),'fleet-claude-guard-'));
  const fixture=hostedFixture(root);
  let authorized=true;
  const catalogue={...fixture.catalogue,archived:async()=>{authorized=false;return row(archivedId,root)}};
  const guard=()=>{if(!authorized)throw Object.assign(Error('revoked'),{code:'forbidden'})};
  const controller=new ClaudeSessionResume(join(root,'state'),fixture.sdk,catalogue,async()=>fixture.registry);
  try{
    await expect(controller.start(archivedId,'guarded-resume',undefined,guard)).rejects.toMatchObject({code:'forbidden'});
    expect(fixture.calls.start).toBe(0);
    expect(()=>controller.receipt(archivedId,'guarded-resume')).toThrow(/No such/);
  } finally {await controller.close();rmSync(root,{recursive:true,force:true})}
});

it('blocks new hosted input during another activation and recovers without killing either process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-claude-overlap-'));
  const fixture = hostedFixture(root);
  let check: undefined | (() => Promise<void>);
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, {}, {
    ask: async () => 'deny', hosted: () => {}, runtime: (_role, on, verify) => { check = on ? verify : undefined; },
  });
  try {
    await controller.start(archivedId, 'initial-activation');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'initial-activation').state).toBe('ready'));
    expect(check).toBeTypeOf('function');
    fixture.sdk.live = async () => [{ ...row(archivedId), pid: 987654 }];
    await expect(check!()).rejects.toMatchObject({code: 'conflict'});
    expect(fixture.calls.stopped).toBe(0);
    fixture.sdk.live = async () => { throw Error('unavailable'); };
    await expect(check!()).resolves.toBeUndefined();
    fixture.sdk.live = async () => [];
    await expect(check!()).resolves.toBeUndefined();
    expect(fixture.calls.hosted).toBe(1);
    expect(fixture.calls.leave).toBe(0);
  } finally { await controller.close(); rmSync(root, { force: true, recursive: true }); }
});

it.runIf(process.platform === 'linux')('does not count the hosted Claude process or its child as an external owner', async () => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const root = mkdtempSync(join(tmpdir(), 'fleet-owned-tree-'));
  const fixture = hostedFixture(root);
  // A real, isolated process tree for PID ancestry only. Neither process runs a provider.
  const owner = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e','process.stdin.resume()']);
    process.stdin.resume().on('end', () => child.stdin.end());
    console.log(child.pid);
  `]);
  const exited = once(owner, 'exit');
  let check: undefined | (() => Promise<void>);
  const controller = new ClaudeSessionResume(join(root, 'state'), fixture.sdk, fixture.catalogue, async () => fixture.registry, {}, {
    ask: async () => 'deny', hosted: () => {}, runtime: (_role, on, verify) => { check = on ? verify : undefined; },
  });
  try {
    const childPid = Number((await once(owner.stdout, 'data'))[0]);
    expect(childPid).toBeGreaterThan(1);
    const host = fixture.sdk.host;
    fixture.sdk.host = request => host({ ...request, started: () => request.started(owner.pid) });
    await controller.start(archivedId, 'initial-owned');
    await vi.waitFor(() => expect(controller.receipt(archivedId, 'initial-owned').state).toBe('ready'));
    fixture.sdk.live = async () => [owner.pid!, childPid].map(pid => ({ ...row(archivedId), pid }));
    await expect(check!()).resolves.toBeUndefined();
    fixture.sdk.live = async () => [{ ...row(archivedId), pid: process.pid }];
    await expect(check!()).rejects.toMatchObject({code: 'conflict'});
  } finally {
    owner.stdin.end();
    await exited;
    await controller.close();
    rmSync(root, { force: true, recursive: true });
  }
});

it('explains why a failed CLI roster blocks activation even for a saved session', async () => {
  const catalogue = new ClaudeSessionCatalogue({
    transport: transport({live: async () => { throw Error('private command output'); }}),
    managed: () => new Set(), bridged: async () => [], resuming: () => [], resumeEnabled: async () => true,
  });
  const blocked = {id: archivedId, input: 'unavailable', reason: 'roster_unavailable'};
  expect(await catalogue.active()).toMatchObject({partial: true, reason: 'roster_unavailable'});
  const page = await catalogue.inactive(10,undefined);
  expect(page).toMatchObject({partial: true, reason: 'roster_unavailable'});
  expect(page.sessions).toContainEqual(expect.objectContaining(blocked));
  expect(await catalogue.session(archivedId)).toMatchObject({session: blocked});
});
it('withholds transcripts when a session becomes managed during a read',async()=>{
  const managed = new Set<string>();
  const catalogue = new ClaudeSessionCatalogue({
    transport: transport({transcript: async () => {managed.add(archivedId);return {messages:[]};}}),
    managed: () => managed, bridged: async () => [], resuming: () => [], resumeEnabled: async () => true,
  });
  await expect(catalogue.transcript(archivedId,2)).rejects.toMatchObject({code:'resource_not_found'});
});

it('reports clipped Claude history without reporting skipped tool items as missing messages', async()=>{
 const {InstalledNativeClaude}=await import('../../src/harness/native-claude-sdk.js');
 const sdk = new InstalledNativeClaude();
 const message=(uuid:string,content:string)=>({uuid,session_id:archivedId,type:'assistant',message:{content}});
 const rows = [message('old','Hello'),message('new','x'.repeat(33000))];
 Object.assign(sdk,{sdk:async()=>({getSessionMessages:async()=>rows})});
 const catalogue=new ClaudeSessionCatalogue({transport:sdk,managed:()=>new Set(),bridged:async()=>[],resuming:()=>[],resumeEnabled:async()=>true});
 vi.spyOn(sdk,'session').mockResolvedValue(row(archivedId));
 const page=await catalogue.transcript(archivedId,2);
 expect(page).toMatchObject({truncated:true,messages:[{id:'old'},{id:'new',truncated:true}]});
 expect(page.messages[1].text.length).toBe(32768);
 rows[1]=message('new','Short');
 expect(await catalogue.transcript(archivedId,1)).toMatchObject({truncated:true,messages:[{id:'new'}]});
 rows[0]=message('tool','');
 expect((await catalogue.transcript(archivedId,1)).truncated).not.toBe(true);
});
