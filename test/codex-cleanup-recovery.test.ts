import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const wakes = vi.hoisted(() => ({ cancelled: [] as string[] }));
vi.mock('../src/native-codex-wake.js', async original => ({
  ...await original<typeof import('../src/native-codex-wake.js')>(),
  cancelCodexWakes: async (_socket: string, thread: string, grant: string) => { wakes.cancelled.push(`${thread}:${grant}`); },
}));

import { agentId } from './fixtures/agent-id.mjs';
import { NativeParticipation } from '../src/native-participation.js';
import { registerNativeParticipationCommands } from '../src/native-participation-cli.js';

const THREAD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CID = 'a'.repeat(64);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'codex-cleanup-')); wakes.cancelled = []; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A registry whose owner release can be made to fail, which interrupts a cleanup part way. */
async function joined() {
  let bound: unknown;
  const state = { releaseFails: false, released: 0, hidden: [] as string[], created: 0 };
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
  const registry = new NativeParticipation({ expectedInstanceId: '00000000-0000-4000-8000-000000000000' } as never, dir, connect,
    { add: async () => undefined, remove: async (id: string) => { state.hidden.push(id); } } as never, () => new Set(),
    async () => { if (state.releaseFails) throw Error('daemon unreachable'); state.released++; bound = undefined; });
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
  const { closing: _closing, ...row } = fixture.row();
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
  expect(state.released).toBe(1);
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
