import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const wakes = vi.hoisted(() => ({ cancelled: [] as string[], fail: false }));
vi.mock('../src/native-codex-wake.js', async original => ({
  ...await original<typeof import('../src/native-codex-wake.js')>(),
  cancelCodexWakes: async (_socket: string, thread: string, grant: string) => {
    if (wakes.fail) throw Error('queue unavailable');
    wakes.cancelled.push(`${thread}:${grant}`);
  },
}));

import { agentId } from './fixtures/agent-id.mjs';
import { withFileLock } from '../src/atomic-file.js';
import { NativeParticipation } from '../src/native-participation.js';
import { registerNativeParticipationCommands } from '../src/native-participation-cli.js';

const THREAD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CID = 'a'.repeat(64);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'codex-cleanup-')); wakes.cancelled = []; wakes.fail = false; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A registry whose owner release can be made to fail, which interrupts a cleanup part way. */
async function joined(realOwner = false) {
  let bound: unknown;
  const state = { releaseFails: false, released: 0, owner: 'owner-1' as string | undefined, hidden: [] as string[], created: 0 };
  const connect = async () => ({
    currentIdentity: async () => { if (!bound) throw Object.assign(Error('not bound'), { code: 'NOT_BOUND' }); return bound; },
    ensureSessionIdentity: async ({ sessionHandle }: { sessionHandle: string }) => {
      state.created++;
      const name = 'session-' + sessionHandle.slice(2, 26);
      return bound = { name, type: 'agent', principal: 'default', principalCid: CID, address: `${agentId(name)}@${CID}`, temporary: false };
    },
    readNotificationPage: async () => ({ items: [], cursor: 0 }),
    close: async () => undefined,
  }) as never;
  const registry = new NativeParticipation({ serverUrl: 'http://127.0.0.1:1', endpoint: 'http://127.0.0.1:1/daemon',
    expectedInstanceId: '00000000-0000-4000-8000-000000000000', credentialPath: join(dir, 'credential') } as never, dir, connect,
    { add: async () => undefined, remove: async (id: string) => { state.hidden.push(id); } } as never, () => new Set(),
    realOwner ? undefined : async (_profile, _session, _activation, owner) => {
      if (owner !== state.owner) return;
      if (state.releaseFails) throw Error('daemon unreachable');
      state.released++; state.owner = undefined; bound = undefined;
    }, realOwner ? undefined : async () => state.owner);
  await registry.authorize('/private/codex/app-server-control.sock');
  const start = () => registry.start('codex', THREAD, async () => true);
  expect(await start()).toBe(true);
  const path = join(dir, readdirSync(dir, { recursive: true }).map(String).find(name => /session-[a-f0-9]+[.]json$/.test(name))!);
  const row = () => JSON.parse(readFileSync(path, 'utf8'));
  const interrupt = async (withdraw: boolean) => {
    state.releaseFails = true;
    await expect(registry.leave('codex', THREAD, withdraw)).rejects.toThrow('daemon unreachable');
    state.releaseFails = false;
    expect(row()).toMatchObject({ closed: true });
    expect(registry.list()).toEqual([]);
  };
  return { registry, state, start, path, row, interrupt };
}

it('finishes an interrupted session end and lets the thread join again', async () => {
  const { registry, state, start, row, interrupt } = await joined();
  const before = row();
  await interrupt(false);
  wakes.cancelled = [];

  expect(await start()).toBe(true);
  expect(state.released).toBe(1);
  expect(wakes.cancelled).toEqual([`${THREAD}:${before.grant}`]);
  expect(state.hidden).toEqual([before.cid.split('@')[0]]);
  expect(registry.list()).toHaveLength(1);
  expect(row().generation).not.toBe(before.generation);
});

it('finishes an interrupted withdrawal without letting the thread join again', async () => {
  const { registry, state, start, row, interrupt } = await joined();
  await interrupt(true);
  expect(registry.desktopAllowed(THREAD)).toBe(false);

  expect(await start()).toBe(false);
  expect(state.released).toBe(1);
  expect(row()).toMatchObject({ closed: true, withdrawn: true });
  expect(await start()).toBe(false);
  expect(registry.list()).toEqual([]);
});

it('keeps a withdrawal when the session end finishes its cleanup', async () => {
  const { registry, start, row, interrupt } = await joined();
  await interrupt(true);
  await registry.leave('codex', THREAD, false);
  expect(row()).toMatchObject({ withdrawn: true });
  expect(await start()).toBe(false);
});

it('stays closed while the cleanup keeps failing', async () => {
  const { registry, state, start, row, interrupt } = await joined();
  await interrupt(false);
  state.releaseFails = true;
  await expect(start()).rejects.toThrow('daemon unreachable');
  expect(row()).toMatchObject({ closed: true });
  expect(registry.unfinishedCleanup(THREAD)).toBe('pending');
  expect(registry.list()).toEqual([]);
  expect(state.created).toBe(1);
});

it('finishes a cleanup of a revoked grant before joining under the new one', async () => {
  const { registry, state, start, row } = await joined();
  const old = row().grant;
  state.releaseFails = true;
  await expect(registry.disable()).rejects.toThrow('daemon unreachable');
  state.releaseFails = false;
  await registry.authorize('/private/codex/app-server-control.sock');
  wakes.cancelled = [];
  expect(await start()).toBe(true);
  expect(wakes.cancelled).toEqual([`${THREAD}:${old}`]);
  expect(row().grant).not.toBe(old);
});

/** What releases up to 3.3.0 left behind: closed, without a word on whether the session ended or was withdrawn. */
async function legacy() {
  const fixture = await joined();
  await fixture.interrupt(false);
  const { closing: _closing, closingOwner: _owner, ...row } = fixture.row();
  writeFileSync(fixture.path, JSON.stringify(row));
  return fixture;
}
const reset = async (registry: NativeParticipation) => {
  const program = new Command().exitOverride();
  registerNativeParticipationCommands(program, async () => registry);
  await program.parseAsync(['node', 'fleet', 'participation', 'reset', 'codex', THREAD]);
};

it('leaves an older unfinished cleanup alone until the user resets it', async () => {
  const { registry, state, start, row } = await legacy();
  const before = row();
  expect(registry.unfinishedCleanup(THREAD)).toBe('unresolved');
  expect(await start()).toBe(false);
  expect(row()).toEqual(before);

  await reset(registry);
  expect(state.released).toBe(0); // nothing proves that the owner attached now is the one to release
  expect(registry.unfinishedCleanup(THREAD)).toBeUndefined();
  expect(await start()).toBe(true);
});

it('resets nothing that is joined or withdrawn', async () => {
  const { registry, row } = await joined();
  const live = row();
  await expect(reset(registry)).rejects.toThrow('no unfinished cleanup');
  expect(row()).toEqual(live);
  await registry.leave('codex', THREAD);
  await expect(reset(registry)).rejects.toThrow('no unfinished cleanup');
  expect(row()).toMatchObject({ withdrawn: true });
});

it('keeps a recovered withdrawal when a delayed watcher ends the session', async () => {
  const { registry, start, row, interrupt } = await joined();
  const { grant, generation } = row();
  await interrupt(true);
  expect(await start()).toBe(false);
  await registry.leave('codex', THREAD, false, grant, undefined, generation);
  expect(row()).toMatchObject({ withdrawn: true });
  expect(await start()).toBe(false);
});

it('keeps an older unfinished cleanup unresolved when the grant is revoked and given again', async () => {
  const { registry, start } = await legacy();
  await registry.disable();
  await registry.authorize('/private/codex/app-server-control.sock');
  expect(await start()).toBe(false);
  expect(registry.unfinishedCleanup(THREAD)).toBe('unresolved');
  await reset(registry);
  expect(await start()).toBe(true);
});

it('does not undo a withdrawal that is committed while a reset waits for the session', async () => {
  const { registry, start, path, row } = await legacy();
  let resetting: Promise<void>;
  await withFileLock(`${path}.lock`, async () => {
    resetting = expect(registry.resetCleanup(THREAD)).rejects.toThrow('no unfinished cleanup');
    await new Promise(resolve => setTimeout(resolve, 20));
    writeFileSync(path, JSON.stringify({ ...row(), withdrawn: true }));
  });
  await resetting!;
  expect(row()).toMatchObject({ withdrawn: true });
  expect(await start()).toBe(false);
});

it('releases the session owner once when only the wake queue failed', async () => {
  const { registry, state, start } = await joined();
  wakes.fail = true;
  await expect(registry.leave('codex', THREAD, false)).rejects.toThrow('queue unavailable');
  expect(state.released).toBe(1);
  state.owner = 'owner-2'; // Codex called an Ours tool meanwhile, which attached a new owner
  wakes.fail = false;
  expect(await start()).toBe(true);
  expect(state.released).toBe(1);
  expect(state.hidden).toHaveLength(1);
});

it('never releases an owner that replaced the one it failed to release', async () => {
  const { registry, state, interrupt, row } = await joined();
  await interrupt(true);
  state.owner = 'owner-2';
  expect(await registry.start('codex', THREAD, async () => true)).toBe(false);
  expect(state.released).toBe(0);
  expect(row()).toMatchObject({ withdrawn: true });
});

it('lets an explicit removal from Ours clear a withdrawn session', async () => {
  const { registry, start } = await joined();
  await registry.leave('codex', THREAD);
  await registry.forget('codex', THREAD);
  expect(await start()).toBe(true);
});

const OWNER_1 = '11111111-1111-4111-8111-111111111111', OWNER_2 = '22222222-2222-4222-8222-222222222222';
it('releases only the recorded owner through the real Ours integration', async () => {
  vi.stubEnv('OURS_MCP_CONFIG', join(dir, 'ours-mcp', 'config.json'));
  try {
    const { nativeSessionRecordPath } = await import('@ours.network/mcp/dist/native-session.js' as string);
    const record = nativeSessionRecordPath(join(dir, 'ours-mcp'), '00000000-0000-4000-8000-000000000000', THREAD);
    mkdirSync(dirname(record), { recursive: true });
    const owner = (ownerInstanceId: string) => writeFileSync(record, JSON.stringify({ version: 1, ownerInstanceId, state: 'active' }));
    const recorded = () => JSON.parse(readFileSync(record, 'utf8'));
    owner(OWNER_1);
    const { registry, start, row } = await joined(true);
    await expect(registry.leave('codex', THREAD, false)).rejects.toThrow(); // no daemon answers
    expect(row()).toMatchObject({ closed: true, closing: 'end', closingOwner: OWNER_1 });
    expect(recorded()).toMatchObject({ ownerInstanceId: OWNER_1, state: 'pending' });
    await expect(start()).rejects.toThrow(); // still the same owner, so its release is tried again

    owner(OWNER_2);
    expect(await start()).toBe(true);
    expect(recorded()).toMatchObject({ ownerInstanceId: OWNER_2, state: 'active' });
  } finally { vi.unstubAllEnvs(); }
});

it('releases no owner when an older unfinished cleanup is withdrawn or its grant is revoked', async () => {
  const { registry, state, row } = await legacy();
  await registry.disable();
  await registry.authorize('/private/codex/app-server-control.sock');
  await registry.leave('codex', THREAD);
  expect(row()).toMatchObject({ withdrawn: true });
  expect(state.released).toBe(0);
});
