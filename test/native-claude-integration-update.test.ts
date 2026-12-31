import { SessionManagement } from '../src/application/session-management.js';
import { NativeConversation } from '../src/application/native-conversation.js';
import { FleetError } from '../src/application/errors.js';
import { existsSync } from 'node:fs';
/**
 * The Owner's one fixed "Apply Ours update" action for a native Claude session: offered only when the session's running
 * plugin has the reload control and reports an older version than the installed release; handed to that plugin once,
 * only while the session is ready for App input; confirmed only by the replacement plugin's reported version.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { NativeClaudeConversation, RELOAD_CONFIRM_MS, validReloadReport } from '../src/application/native-claude-conversation.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'claude-update-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

const SESSION = '11111111-1111-4111-8111-111111111111';
const OLD = { reloadSupport: true, pluginVersion: '2.7.0', installedPluginVersion: '2.8.0' };
const state = (extra: object = {}) => ({ transcriptPath: `/x/${SESSION}.jsonl`, lastMessageId: null, status: 'idle',
  correlations: {}, finished: [], ready: true, at: Date.now(), ...extra });
const report = (extra: object = {}) => writeFileSync(join(directory, 'state.json'), JSON.stringify(state(extra)));
const bridge = () => new NativeClaudeConversation(directory, SESSION, () => {}, join(directory, 'projects'));
const update = async () => (await bridge().read()).integrationUpdate;
const request = () => JSON.parse(readFileSync(join(directory, 'reload.json'), 'utf8'));

it('offers the update only to a fresh running plugin with the reload control; an older plugin gets it at next start', async () => {
  report(OLD);
  expect(await update()).toEqual({ state: 'ready', loaded: '2.7.0', installed: '2.8.0' });
  report({ ...OLD, installedPluginVersion: '2.7.0' });
  expect(await update()).toBeUndefined();
  report({ ...OLD, installedPluginVersion: null });
  expect(await update()).toBeUndefined();
  // A plugin from before the control reports no versions: its update applies when the session next starts.
  report({});
  expect(await update()).toEqual({ state: 'next_start' });
  await expect(bridge().requestReload('c1')).rejects.toMatchObject({ code: 'capability_unavailable' });
  // A report that stopped refreshing offers nothing and refuses the request.
  writeFileSync(join(directory, 'state.json'), JSON.stringify({ ...state(OLD), at: Date.now() - 60_000 }));
  expect(await update()).toBeUndefined();
  await expect(bridge().requestReload('c1')).rejects.toMatchObject({ code: 'capability_unavailable' });
});

it('hands the request to the session once, only when ready and no App input is handed over; only the new version confirms', async () => {
  report(OLD);
  expect(await bridge().requestReload('c1')).toEqual({ state: 'waiting', loaded: '2.7.0', installed: '2.8.0', commandId: 'c1' });
  expect(request()).toMatchObject({ commandId: 'c1', from: '2.7.0', expected: '2.8.0' });
  // The same command again is its state; another one while this is open is refused (one at a time).
  expect(await bridge().requestReload('c1')).toMatchObject({ state: 'waiting', commandId: 'c1' });
  await expect(bridge().requestReload('c2')).rejects.toMatchObject({ code: 'stale_state' });
  // Busy: not handed over.
  expect((await bridge().pulse(state({ ...OLD, status: 'busy', ready: false })) as any).reload).toBeUndefined();
  expect(await update()).toMatchObject({ state: 'waiting' });
  // Ready but App input is handed over in this exchange: the input goes first, the reload waits.
  writeFileSync(join(directory, 'input-' + 'a'.repeat(64) + '.json'), JSON.stringify({ text: 'hi', clientId: 'k1', sequence: 1 }));
  const withInput = await bridge().pulse(state(OLD) as any) as any;
  expect(withInput.command).toMatchObject({ clientId: 'k1' });
  expect(withInput.reload).toBeUndefined();
  rmSync(join(directory, 'input-' + 'a'.repeat(64) + '.json'));
  // Ready: handed over exactly once.
  expect((await bridge().pulse(state(OLD) as any) as any).reload).toBe(true);
  expect(await update()).toMatchObject({ state: 'applying', commandId: 'c1' });
  expect((await bridge().pulse(state(OLD) as any) as any).reload).toBeUndefined();
  expect(await update()).toMatchObject({ state: 'applying' });
  // The replacement plugin reports the expected version: the only success.
  expect((await bridge().pulse(state({ ...OLD, pluginVersion: '2.8.0' }) as any) as any).reload).toBeUndefined();
  expect(await update()).toEqual({ state: 'updated', loaded: '2.8.0', installed: '2.8.0', commandId: 'c1' });
  await expect(bridge().requestReload('c3')).rejects.toMatchObject({ code: 'stale_state' });
});

it('a request is handed only to the module it was made for', async () => {
  report(OLD);
  await bridge().requestReload('c1');
  // Another module version runs now (e.g. the session restarted on another release): nothing is handed over.
  expect((await bridge().pulse(state({ ...OLD, pluginVersion: '2.7.5' }) as any) as any).reload).toBeUndefined();
  expect(request().claimedAt).toBeUndefined();
});

it('a failed or unconfirmed reload is reported failed, never updated, and can be requested again', async () => {
  report(OLD);
  await bridge().requestReload('c1');
  expect((await bridge().pulse(state(OLD) as any) as any).reload).toBe(true);
  await bridge().pulse(state({ ...OLD, reloadFailure: 'Unknown command' }) as any);
  expect(await update()).toMatchObject({ state: 'failed', commandId: 'c1' });
  expect(request()).toMatchObject({ failure: 'Unknown command' });
  expect(await bridge().requestReload('c2')).toMatchObject({ state: 'waiting', commandId: 'c2' });
  // Handed over but never confirmed in time: failed.
  writeFileSync(join(directory, 'reload.json'), JSON.stringify({ ...request(), claimedAt: Date.now() - RELOAD_CONFIRM_MS - 1 }));
  expect(await update()).toMatchObject({ state: 'failed', commandId: 'c2' });
  await bridge().pulse(state(OLD) as any);
  expect(request()).toMatchObject({ failure: 'not confirmed in time' });
  expect(request().confirmedAt).toBeUndefined();
});

it('validates the update report', () => {
  expect(validReloadReport(state(OLD) as any)).toBe(true);
  expect(validReloadReport(state({}) as any)).toBe(true);
  expect(validReloadReport(state({ ...OLD, reloadSupport: 'yes' }) as any)).toBe(false);
  expect(validReloadReport(state({ ...OLD, pluginVersion: '../x' }) as any)).toBe(false);
  expect(validReloadReport(state({ ...OLD, installedPluginVersion: 'v'.repeat(65) }) as any)).toBe(false);
  expect(validReloadReport(state({ ...OLD, reloadFailure: '' }) as any)).toBe(false);
});

it('R15: proof of the expected version wins over a recorded failure, which stays as history', async () => {
  report(OLD);
  await bridge().requestReload('c1');
  expect((await bridge().pulse(state(OLD) as any) as any).reload).toBe(true);
  writeFileSync(join(directory, 'reload.json'), JSON.stringify({ ...request(), claimedAt: Date.now() - RELOAD_CONFIRM_MS - 1 }));
  await bridge().pulse(state(OLD) as any);
  expect(request()).toMatchObject({ failure: 'not confirmed in time' });
  expect(await update()).toMatchObject({ state: 'failed' });
  // The replacement plugin reports the expected version after the timeout was recorded: updated, never failed.
  await bridge().pulse(state({ ...OLD, pluginVersion: '2.8.0' }) as any);
  expect(await update()).toEqual({ state: 'updated', loaded: '2.8.0', installed: '2.8.0', commandId: 'c1' });
  expect(request()).toMatchObject({ failure: 'not confirmed in time' });
  expect(typeof request().failedAt).toBe('number');
  expect(typeof request().confirmedAt).toBe('number');
  await expect(bridge().requestReload('c2')).rejects.toMatchObject({ code: 'stale_state' });
  // Before the bridge settles it, a fresh report of the expected version already reads as updated.
  rmSync(join(directory, 'reload.json'));
  report(OLD);
  await bridge().requestReload('c3');
  await bridge().pulse(state(OLD) as any);
  writeFileSync(join(directory, 'reload.json'), JSON.stringify({ ...request(), failedAt: Date.now(), failure: 'x' }));
  report({ ...OLD, pluginVersion: '2.8.0' });
  expect(await update()).toMatchObject({ state: 'updated', commandId: 'c3' });
  // A failure is offered for retry only while an update remains: loaded equal to installed is no failure to retry.
  writeFileSync(join(directory, 'reload.json'), JSON.stringify({ ...request(), expected: '2.9.0' }));
  report({ ...OLD, pluginVersion: '2.8.0', installedPluginVersion: '2.8.0' });
  expect(await update()).toBeUndefined();
});

it('R14: settlement and hand-over re-read the request under the one reload lock, never writing over an accepted retry', async () => {
  const { withFileLock } = await import('../src/atomic-file.js');
  report(OLD);
  await bridge().requestReload('c1');
  expect((await bridge().pulse(state(OLD) as any) as any).reload).toBe(true);
  writeFileSync(join(directory, 'reload.json'), JSON.stringify({ ...request(), claimedAt: Date.now() - RELOAD_CONFIRM_MS - 1 }));
  let pulse!: Promise<any>;
  await withFileLock(join(directory, 'reload.lock'), async () => {
    // A pulse that would settle c1 as timed out waits for the lock ...
    pulse = bridge().pulse(state(OLD) as any);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(request().failedAt).toBeUndefined();
    // ... while the Owner's retry is accepted under it (as requestReload writes it).
    writeFileSync(join(directory, 'reload.json'), JSON.stringify({ commandId: 'c2', from: '2.7.0', expected: '2.8.0', at: Date.now() }));
  });
  // The pulse re-reads under the lock: it hands over the retry and writes nothing of c1 over it.
  expect((await pulse).reload).toBe(true);
  expect(request()).toMatchObject({ commandId: 'c2', from: '2.7.0', expected: '2.8.0' });
  expect(typeof request().claimedAt).toBe('number');
  expect(request().failedAt).toBeUndefined();
  expect(request().failure).toBeUndefined();
});

it('R16: claimed App input never waits on reload state, and a busy reload lock ends within the bridge deadline with nothing written', async () => {
  const { withFileLock } = await import('../src/atomic-file.js');
  report(OLD);
  await bridge().requestReload('c1');
  const before = readFileSync(join(directory, 'reload.json'), 'utf8');
  const withDeadline = (ms: number) => new NativeClaudeConversation(directory, SESSION, () => {}, join(directory, 'projects'), undefined, Date.now() + ms);
  let release!: () => void;
  const held = withFileLock(join(directory, 'reload.lock'), () => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 50));
  // Queued App input with the reload lock held: the input is handed over at once, without any reload wait.
  writeFileSync(join(directory, 'input-' + 'b'.repeat(64) + '.json'), JSON.stringify({ text: 'hi', clientId: 'k2', sequence: 1 }));
  const t0 = Date.now();
  const handed = await withDeadline(5_000).pulse(state(OLD) as any) as any;
  expect(Date.now() - t0).toBeLessThan(1_000);
  expect(handed.command).toMatchObject({ clientId: 'k2' });
  expect(handed.reload).toBeUndefined();
  rmSync(join(directory, 'input-' + 'b'.repeat(64) + '.json'));
  // No input: the busy reload lock is waited on only until the bridge deadline; the reply comes back, nothing written.
  const t1 = Date.now();
  const reply = await withDeadline(400).pulse(state(OLD) as any) as any;
  expect(Date.now() - t1).toBeLessThan(1_500);
  expect(reply.reload).toBeUndefined();
  release(); await held;
  await new Promise(resolve => setTimeout(resolve, 300));
  // No late write once the lock is free.
  expect(readFileSync(join(directory, 'reload.json'), 'utf8')).toBe(before);
  // With the lock free and time left, the request is handed over as usual.
  expect((await withDeadline(5_000).pulse(state(OLD) as any) as any).reload).toBe(true);
});

it('drops an update after browser logout while waiting for reload.lock', async () => {
  const {withFileLock}=await import('../src/atomic-file.js');
  report(OLD);
  const native=bridge();
  const control=new NativeConversation({id:'role',cid:'b'.repeat(64),harness:'claude',directory,connected:()=>true,native});
  let active=true;
  const service=new SessionManagement({session:async()=>control},'role',()=>{
    if(!active)throw new FleetError('unauthorized','expired',{details:{submitted:false}});
  });
  try {
    const sessionGeneration=(await control.conversationPage({limit:1})).snapshot.sessionGeneration;
    let entered!:()=>void;
    const pending=new Promise<void>(resolve=>{entered=resolve;});
    const reload=native.requestReload.bind(native);
    native.requestReload=(...args)=>{
      const result=reload(...args);
      entered();
      return result;
    };
    let update!:Promise<unknown>;
    await withFileLock(join(directory,'reload.lock'),async()=>{
      update=service.updateIntegration({commandId:'upgrade',sessionGeneration});
      await Promise.race([pending,update]);
      active=false;
    });
    await expect(update).rejects.toMatchObject({code:'unauthorized',details:{submitted:false}});
    expect(existsSync(join(directory,'reload.json'))).toBe(false);
  } finally { control.close(); }
});
