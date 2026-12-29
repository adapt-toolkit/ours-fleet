/**
 * A native session's model and effort, changed from the App for that session only, and settled only by the session's
 * own report (Codex `thread/settings/updated` or the resume response, recorded by Fleet's worker), never by the
 * update's acknowledgement (LC #1235, Designer contract 2b).
 */
import { agentId } from './fixtures/agent-id.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodexApprovalHolder, codexSettingsFrom, readCodexSettings } from '../src/native-codex-approvals.js';
import { NATIVE_SETTINGS_CONFIRM_MS, NativeConversation, type NativeTranscript } from '../src/application/native-conversation.js';
import { NativeCodexConversation } from '../src/application/native-codex-conversation.js';

let root: string, previous: string | undefined;
beforeEach(() => { previous = process.env.OURS_FLEET_HOME; root = mkdtempSync(join(tmpdir(), 'native-settings-')); process.env.OURS_FLEET_HOME = root; });
afterEach(() => {
  vi.useRealTimers();
  if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
  rmSync(root, { recursive: true, force: true });
});

it('reads Codex\'s reported settings from the resume response and the updated notification only', () => {
  expect(codexSettingsFrom({ model: 'gpt-5.5-codex', reasoningEffort: 'high', approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite' } }, 'reasoningEffort'))
    .toEqual({ model: 'gpt-5.5-codex', effort: 'high', approvalPolicy: 'on-request', sandbox: 'workspaceWrite' });
  expect(codexSettingsFrom({ model: 'm', sandboxPolicy: { type: 'readOnly', networkAccess: false } }, 'effort')).toEqual({ model: 'm', sandbox: 'readOnly' });
  expect(codexSettingsFrom({ model: 'gpt-5.5-codex', effort: null, approvalPolicy: { granular: {} } }, 'effort'))
    .toEqual({ model: 'gpt-5.5-codex', approvalPolicy: 'granular' });
  expect(codexSettingsFrom(undefined, 'effort')).toEqual({});
  const holder = new CodexApprovalHolder(join(root, 'approvals'));
  holder.connected(); // This settings-only fixture represents an established provider subscription.
  holder.settings({});
  expect(readCodexSettings(holder.directory)).toBeUndefined();
  holder.settings({ model: 'gpt-5.5-codex', effort: 'low' });
  expect(readCodexSettings(holder.directory)).toMatchObject({ model: 'gpt-5.5-codex', effort: 'low' });
});

const OPTIONS = { model: [{ value: 'gpt-5.5-codex', label: 'GPT-5.5 Codex' }, { value: 'gpt-5.5-mini' }],
  effort: { 'gpt-5.5-codex': [{ value: 'low' }, { value: 'high' }], 'gpt-5.5-mini': [{ value: 'low' }] } };

function codex(report: () => Partial<NativeTranscript>, updateSettings?: import('../src/application/native-conversation.js').NativeConversationTransport['updateSettings']) {
  const directory = mkdtempSync(join(root, 'conv-'));
  return new NativeConversation({ id: 'codex-a', cid: agentId('codex-a') + '@' + 'e'.repeat(64), harness: 'codex', directory, connected: () => true,
    native: { submit: async () => {}, read: async () => ({ status: 'idle', messages: [], queued: [], finished: [], ...report() }),
      ...(updateSettings ? { updateSettings } : {}) } });
}

it('shows editable model and effort with the session\'s own options, and settles a change only from its report', async () => {
  let reported: Partial<NativeTranscript> = { settings: { model: 'gpt-5.5-codex', effort: 'low', mode: 'on-request' }, settingsAt: 1, settingsOptions: OPTIONS };
  const calls: object[] = [];
  const c = codex(() => reported, async (_id, change) => { calls.push(change); });
  try {
    let { snapshot } = await c.conversationPage({ limit: 10 });
    expect(snapshot.nativeSettings).toEqual({ model: { value: 'gpt-5.5-codex', editable: true, options: OPTIONS.model },
      effort: { value: 'low', editable: true, options: OPTIONS.effort['gpt-5.5-codex'] }, mode: { value: 'on-request' } });
    expect(await c.changeNativeSettings({ commandId: 'set-1', sessionGeneration: snapshot.sessionGeneration, effort: 'high' }))
      .toEqual({ commandId: 'set-1', fields: { effort: 'high' }, state: 'applying' });
    expect(calls).toEqual([{ effort: 'high' }]);
    // The acknowledgement and an unchanged report are not applied.
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange?.state).toBe('applying');
    reported = { ...reported, settings: { ...reported.settings, effort: 'high' }, settingsAt: Date.now() + 1 };
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange).toEqual({ commandId: 'set-1', fields: { effort: 'high' }, state: 'applied' });
    // Codex reports another value: it kept its own.
    await c.changeNativeSettings({ commandId: 'set-2', sessionGeneration: snapshot.sessionGeneration, model: 'gpt-5.5-mini' });
    reported = { ...reported, settingsAt: Date.now() + 2 };
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange?.state).toBe('kept');
    ({ snapshot } = await c.conversationPage({ limit: 10 }));
    await expect(c.changeNativeSettings({ commandId: 'set-3', sessionGeneration: 'other', model: 'gpt-5.5-mini' })).rejects.toMatchObject({ code: 'stale_state' });
  } finally { c.close(); }
});

it('a refused change is failed with its reason; no report in time is unconfirmed, never applied', async () => {
  let refuse = true;
  const c = codex(() => ({ settings: { model: 'gpt-5.5-codex' }, settingsAt: 1, settingsOptions: OPTIONS }),
    async () => { if (refuse) throw new Error('That effort isn\'t available for this model.'); });
  try {
    const generation = (await c.conversationPage({ limit: 10 })).snapshot.sessionGeneration;
    await expect(c.changeNativeSettings({ commandId: 'set-4', sessionGeneration: generation, effort: 'high' })).rejects.toThrow();
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({ state: 'failed', reason: 'That effort isn\'t available for this model.' });
    refuse = false;
    await c.changeNativeSettings({ commandId: 'set-5', sessionGeneration: generation, effort: 'high' });
    vi.useFakeTimers({ now: Date.now() + NATIVE_SETTINGS_CONFIRM_MS + 1_000, toFake: ['Date'] });
    expect(c.conversationSnapshot().nativeSettingsChange?.state).toBe('unconfirmed');
  } finally { c.close(); }
});

it('a session without a settings path (Claude) shows its settings read-only and refuses changes', async () => {
  const c = codex(() => ({ settings: { model: 'gpt-5.5-codex', effort: 'low' }, settingsAt: 1, settingsOptions: OPTIONS }));
  try {
    const { snapshot } = await c.conversationPage({ limit: 10 });
    expect(snapshot.nativeSettings).toEqual({ model: { value: 'gpt-5.5-codex' }, effort: { value: 'low' } });
    await expect(c.changeNativeSettings({ commandId: 'set-6', sessionGeneration: snapshot.sessionGeneration, model: 'gpt-5.5-mini' }))
      .rejects.toMatchObject({ code: 'capability_unavailable' });
  } finally { c.close(); }
});

it('Codex approval policy and sandbox: the protocol\'s own variants, one change at a time, settled by readback', async () => {
  let reported: Partial<NativeTranscript> = { settings: { model: 'gpt-5.5-codex', approvals: 'on-request', sandbox: 'workspaceWrite' }, settingsAt: 1,
    settingsOptions: { approvals: [{ value: 'untrusted' }, { value: 'on-request' }, { value: 'never' }], sandbox: [{ value: 'readOnly' }, { value: 'workspaceWrite' }, { value: 'dangerFullAccess' }] } };
  const calls: object[] = [];
  const c = codex(() => reported, async (_id, change) => { calls.push(change); });
  try {
    const { snapshot } = await c.conversationPage({ limit: 10 });
    expect(snapshot.nativeSettings?.approvals).toMatchObject({ value: 'on-request', editable: true });
    expect(snapshot.nativeSettings?.sandbox?.options?.map(o => o.value)).toEqual(['readOnly', 'workspaceWrite', 'dangerFullAccess']);
    await expect(c.changeNativeSettings({ commandId: 'set-7', sessionGeneration: snapshot.sessionGeneration, approvals: 'never', sandbox: 'readOnly' }))
      .rejects.toMatchObject({ code: 'invalid_request' });
    await c.changeNativeSettings({ commandId: 'set-8', sessionGeneration: snapshot.sessionGeneration, sandbox: 'readOnly' });
    expect(calls).toEqual([{ sandbox: 'readOnly' }]);
    reported = { ...reported, settings: { ...reported.settings, sandbox: 'readOnly' }, settingsAt: Date.now() + 1 };
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({ fields: { sandbox: 'readOnly' }, state: 'applied' });
  } finally { c.close(); }
});

it('a named permissions profile stands in for the sandbox; its options are the allowed profiles', () => {
  expect(codexSettingsFrom({ model: 'm', sandboxPolicy: { type: 'workspaceWrite' }, activePermissionProfile: { id: 'team-safe', extends: null }, cwd: '/work/app' }, 'effort'))
    .toEqual({ model: 'm', sandbox: 'workspaceWrite', profile: 'team-safe', cwd: '/work/app' });
  expect(codexSettingsFrom({ model: 'm', activePermissionProfile: null }, 'effort')).toEqual({ model: 'm' });
});

it('sandbox and profile switch as one change: the active one offers the other only when both are listed', async () => {
  const SANDBOX = [{ value: 'readOnly' }, { value: 'workspaceWrite' }, { value: 'dangerFullAccess' }];
  const PROFILES = [{ value: 'team-safe', label: 'Team safe' }];
  let reported: Partial<NativeTranscript> = { settings: { model: 'gpt-5.5-codex', sandbox: 'workspaceWrite' }, settingsAt: 1,
    settingsOptions: { sandbox: SANDBOX, profile: PROFILES } };
  const calls: object[] = [];
  const c = codex(() => reported, async (_id, change) => { calls.push(change); });
  try {
    const { snapshot } = await c.conversationPage({ limit: 10 });
    expect(snapshot.nativeSettings?.sandbox).toMatchObject({ value: 'workspaceWrite', editable: true, switchTo: { field: 'profile', options: PROFILES } });
    expect(snapshot.nativeSettings?.profile).toBeUndefined();
    await c.changeNativeSettings({ commandId: 'switch-1', sessionGeneration: snapshot.sessionGeneration, profile: 'team-safe' });
    expect(calls).toEqual([{ profile: 'team-safe' }]);
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({ fields: { profile: 'team-safe' }, state: 'applying' });
    reported = { ...reported, settings: { model: 'gpt-5.5-codex', profile: 'team-safe' }, settingsAt: Date.now() + 1 };
    await c.sync();
    const after = c.conversationSnapshot();
    expect(after.nativeSettingsChange).toMatchObject({ fields: { profile: 'team-safe' }, state: 'applied' });
    expect(after.nativeSettings?.profile).toMatchObject({ value: 'team-safe', switchTo: { field: 'sandbox', options: SANDBOX } });
    expect(after.nativeSettings?.sandbox).toBeUndefined();
  } finally { c.close(); }
  // No allowed profile: the sandbox is offered alone, with no switch.
  const solo = codex(() => ({ settings: { sandbox: 'readOnly' }, settingsAt: 1, settingsOptions: { sandbox: SANDBOX } }), async () => {});
  try {
    const { snapshot } = await solo.conversationPage({ limit: 10 });
    expect(snapshot.nativeSettings?.sandbox).toMatchObject({ value: 'readOnly', editable: true });
    expect(snapshot.nativeSettings?.sandbox?.switchTo).toBeUndefined();
  } finally { solo.close(); }
});

it('Codex lists both sandbox modes and allowed profiles whichever is active, only when the active one can be shown', () => {
  const holder = new CodexApprovalHolder(join(root, 'approvals-switch'));
  holder.connected(); // This settings-only fixture represents an established provider subscription.
  const conv = new NativeCodexConversation(join(root, 'no-socket'), 'thread', 'cid', () => {}, holder.directory);
  const options = (profiles: Array<{ id: string; description?: string }>) =>
    (conv as unknown as { settings(m: [], p: typeof profiles): { settings?: object; settingsOptions?: Record<string, Array<{ value: string }>> } })
      .settings([], profiles);
  const allowed = [{ id: 'team-safe', description: 'Safe defaults' }];
  holder.settings({ sandbox: 'workspaceWrite' });
  let read = options(allowed);
  expect(read.settings).toEqual({ sandbox: 'workspaceWrite' });
  expect(read.settingsOptions?.sandbox?.map(o => o.value)).toEqual(['readOnly', 'workspaceWrite', 'dangerFullAccess']);
  expect(read.settingsOptions?.profile).toEqual([{ value: 'team-safe', label: 'Safe defaults' }]);
  expect(options([]).settingsOptions?.profile).toBeUndefined();
  holder.settings({ sandbox: 'workspaceWrite', profile: 'team-safe' });
  read = options(allowed);
  expect(read.settings).toEqual({ profile: 'team-safe' });
  expect(read.settingsOptions?.sandbox?.map(o => o.value)).toEqual(['readOnly', 'workspaceWrite', 'dangerFullAccess']);
  expect(read.settingsOptions?.profile?.map(o => o.value)).toEqual(['team-safe']);
  // An active profile Codex does not list as allowed: shown read-only, nothing offered.
  holder.settings({ profile: 'org-locked' });
  read = options(allowed);
  expect(read.settings).toEqual({ profile: 'org-locked' });
  expect(read.settingsOptions?.sandbox).toBeUndefined();
  expect(read.settingsOptions?.profile).toBeUndefined();
});

it('native-field-parity rejects unoffered and concurrent choices, and binds retries to one value', async () => {
  const update=vi.fn(async()=>{});
  const c=codex(()=>({settings:{model:'gpt-5.5-mini',effort:'low'},settingsOptions:OPTIONS}),update);
  try{
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    const base={commandId:'command-one',sessionGeneration};
    await expect(c.changeNativeSettings({...base,effort:'high'})).rejects.toMatchObject({code:'invalid_request'});
    await expect(c.changeNativeSettings({...base,profile:'unlisted'})).rejects.toMatchObject({code:'invalid_request'});
    expect(update).not.toHaveBeenCalled();
    const change={...base,model:'gpt-5.5-codex'};
    const receipt=await c.changeNativeSettings(change);
    expect(await c.changeNativeSettings(change)).toEqual(receipt);
    await expect(c.changeNativeSettings({...base,effort:'low'})).rejects.toMatchObject({code:'idempotency_conflict'});
    await expect(c.changeNativeSettings({...base,commandId:'command-two',effort:'low'})).rejects.toMatchObject({code:'conflict'});
    expect(update).toHaveBeenCalledOnce();
  }finally{c.close()}
});

it('native-field-parity verifies a builtin choice and rechecks access after discovery',async()=>{
  const {FleetError}=await import('../src/application/errors.js');
  const runCommand=vi.fn(async(runId:string,command:string,args?:string)=>({runId,command,args,state:'waiting' as const,at:1}));
  const c=new NativeConversation({id:'Claude',cid:agentId('Claude') + '@'+'a'.repeat(64),directory:root,harness:'claude',connected:()=>true,
    native:{submit:async()=>{},runCommand,read:async()=>({status:'idle',messages:[],queued:[],finished:[],
      commands:[{name:'effort',source:'builtin',description:'level',scope:'session_and_default'}],settings:{model:'sample',effort:'low'}})}});
  let valid=true;
  const guard=()=>{if(!valid)throw new FleetError('forbidden','revoked')};
  const deps={claudeModels:async()=>({state:'known' as const,models:[{id:'sample',label:'Sample',efforts:['high']}]})};
  try{
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    const base={commandId:'command-01',sessionGeneration,command:'effort'};
    await expect(c.runNativeCommand({...base,args:'not-offered'},guard,deps)).rejects.toMatchObject({code:'invalid_request'});
    for (const discovery of [{},{claudeModels:async()=>{throw Error("unavailable")}},{claudeModels:async()=>({state:'known' as const,models:[{id:'other',label:'Other',efforts:['high']}]})}]){
      await expect(c.runNativeCommand({...base,args:'high'},guard,discovery)).rejects.toMatchObject({code:'capability_unavailable',details:{reason:'catalog_unavailable'}});
    }
    const current=await c.configureModel(undefined,deps,guard);
    const change={kind:'effort' as const,value:'high',generation:current.generation,revision:current.revision};
    const revoked={claudeModels:async()=>{valid=false;return deps.claudeModels()}};
    await expect(c.configureModel(change,revoked,guard)).rejects.toMatchObject({code:'forbidden'});
    valid=true;
    await expect(c.runNativeCommand({...base,args:'high'},guard,revoked)).rejects.toMatchObject({code:'forbidden'});
    expect(runCommand).not.toHaveBeenCalled();
    valid=true;
    const sent=await c.runNativeCommand({...base,args:' high '},guard,deps);
    expect(sent.args).toBe('high');
    expect(await c.runNativeCommand({...base,args:'high'},guard,deps)).toEqual(sent);
    expect(runCommand).toHaveBeenCalledOnce();
  }finally{c.close()}
});

it('does not apply an effort after the model changes during transport discovery',async()=>{
  let model='gpt-5.5-codex';
  let sent=false;
  const c=new NativeConversation({id:'Codex',cid:agentId('Codex') + '@'+'a'.repeat(64),directory:root,harness:'codex',connected:()=>true,
    native:{submit:async()=>{},read:async()=>({status:'idle',messages:[],queued:[],finished:[],
      settings:{model,effort:'low'},settingsOptions:OPTIONS}),
      updateSettings:async(_id,_fields,guard)=>{
        model='gpt-5.5-mini';
        await c.sync();
        guard?.();
        sent=true;
      }}});
  try{
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    await expect(c.changeNativeSettings({commandId:'command-raced',sessionGeneration,effort:'high'}))
      .rejects.toMatchObject({code:'stale_state'});
    expect(sent).toBe(false);
  }finally{c.close()}
});

it('ignores a report received during discovery and accepts a matching report after a lost response',async()=>{
  let report:Partial<NativeTranscript>={settings:{model:'gpt-5.5-codex',effort:'low'},settingsAt:1,settingsOptions:OPTIONS};
  const calls=vi.fn();
  const c=codex(()=>report,async(_id,_fields,guard)=>{
    calls();
    report={...report,settingsAt:Date.now()+1};
    await c.sync();
    guard?.();
    return 'unconfirmed' as const;
  });
  try{
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    const change=await c.changeNativeSettings({commandId:'change-effort',sessionGeneration,effort:'high'});
    expect(change.state).toBe('unconfirmed');
    await expect(c.changeNativeSettings({commandId:'other',sessionGeneration,effort:'high'})).rejects.toMatchObject({code:'conflict'});
    expect(calls).toHaveBeenCalledOnce();
    report={...report,settingsAt:Date.now()+2,settings:{effort:'high'}};
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange?.state).toBe('unconfirmed');
    report={...report,settingsAt:Date.now()+3,settings:{model:'gpt-5.5-codex',effort:'high'}};
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange?.state).toBe('applied');
  }finally{c.close()}
});
it('expires only the waiting period and ignores an old report after a new command', async()=>{
  const base = Date.now();
  vi.useFakeTimers({now:base,toFake:['Date']});
  let report:Partial<NativeTranscript>={settings:{model:'gpt-5.5-codex',effort:'low'},settingsAt:base-100,settingsOptions:OPTIONS};
  const calls=vi.fn();
  const c=codex(()=>report,async(id,_fields,guard)=>{guard?.();calls(id);if(id==='first')return 'unconfirmed' as const});
  try {
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    const first={sessionGeneration,commandId:'first',effort:'high'};
    const second={sessionGeneration,commandId:'second',effort:'low'};
    expect((await c.changeNativeSettings(first)).state).toBe('unconfirmed');
    await expect(c.changeNativeSettings(second)).rejects.toMatchObject({code:'conflict'});
    vi.setSystemTime(base+NATIVE_SETTINGS_CONFIRM_MS+10);
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({state:'unconfirmed',canChoose:true});
    expect((await c.changeNativeSettings(second)).state).toBe('applying');
    report={...report,settingsAt:Date.now()+1,settings:{model:'gpt-5.5-codex',effort:'high'}};
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({commandId:'second',state:'applying'});
    expect((await c.changeNativeSettings(first)).state).toBe('unconfirmed');
    expect(calls.mock.calls).toEqual([['first'],['second']]);
    report={...report,settingsAt:Date.now()+2,settings:{model:'gpt-5.5-codex',effort:'low'}};
    await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({commandId:'second',state:'applied'});
  }finally{c.close()}
});
it('does not send an already confirmed fresh value, and retains the lock while the transport is still sending',async()=>{
  const base=Date.now();
  vi.useFakeTimers({now:base,toFake:['Date']});
  const calls=vi.fn();
  let resolve!:()=>void;
  const wait=new Promise<void>(r=>{resolve=r});
  const c=codex(()=>({settings:{model:'gpt-5.5-codex',effort:'low'},settingsAt:base-100,settingsOptions:OPTIONS}),
    async(id,_fields,guard)=>{guard?.();calls(id);if(id==='sending')await wait});
  try {
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    expect((await c.changeNativeSettings({sessionGeneration,commandId:'same',effort:'low'})).state).toBe('applied');
    expect(calls).not.toHaveBeenCalled();
    const inFlight=c.changeNativeSettings({sessionGeneration,commandId:'sending',effort:'high'});
    vi.setSystemTime(base+3_600_000);
    await expect(c.changeNativeSettings({sessionGeneration,commandId:'next',effort:'high'})).rejects.toMatchObject({code:'conflict'});
    resolve();await inFlight;
    expect(calls).toHaveBeenCalledOnce();
  }finally{resolve();c.close()}
});
it('stops waiting for effort on an old model when the terminal switches models', async()=>{
  let model='gpt-5.5-codex',at=1;
  const c=codex(()=>({settings:{model,effort:'low'},settingsAt:at,settingsOptions:OPTIONS}),async()=> 'unconfirmed' as const);
  try{
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    await c.changeNativeSettings({sessionGeneration,commandId:'old',effort:'high'});
    model='gpt-5.5-mini';at=Date.now()+2;await c.sync();
    expect(c.conversationSnapshot().nativeSettingsChange?.currentObserved).toBe(true);
    expect(c.conversationSnapshot().nativeSettingsChange).toMatchObject({state:'unconfirmed',canChoose:true});
    await expect(c.changeNativeSettings({sessionGeneration,commandId:'next',model:'gpt-5.5-codex'})).resolves.toMatchObject({state:'unconfirmed'});
  }finally{c.close()}
});
it.each(['readOnly','workspaceWrite','dangerFullAccess'])('reports observed sandbox %s independently of an expired change', async sandbox=>{
  const base=Date.now();
  vi.useFakeTimers({now:base,toFake:['Date']});
  let at=base-500, value='workspaceWrite';
  const options=['readOnly','workspaceWrite','dangerFullAccess'].map(value=>({value}));
  const c=codex(()=>({settings:{sandbox:value},settingsAt:at,settingsOptions:{sandbox:options}}),async()=> 'unconfirmed' as const);
  try{
    const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
    await c.changeNativeSettings({sessionGeneration,commandId:'old',sandbox:'readOnly'});
    vi.setSystemTime(base+21_000);
    expect(c.conversationSnapshot().nativeSettings?.sandbox?.unconfirmed).toBe(true);
    value=sandbox;at=Date.now();await c.sync();
    const snapshot=c.conversationSnapshot();
    expect(snapshot.nativeSettingsChange).toMatchObject({state:'unconfirmed',canChoose:true,currentObserved:true});
    expect(snapshot.nativeSettings?.sandbox?.unconfirmed).toBeUndefined();
    expect(snapshot.nativeSettings?.sandbox?.value).toBe(sandbox);
  }finally{c.close()}
});
it.each([[5000,'applied'],[20000,'unconfirmed'],[21000,'unconfirmed']] as const)(
  'settles a delayed first read by the report timestamp at %i ms',async(offset,state)=>{
    const base=Date.now();
    vi.useFakeTimers({now:base,toFake:['Date']});
    let report:Partial<NativeTranscript>={settings:{model:'gpt-5.5-codex',effort:'low'},settingsAt:base-100,settingsOptions:OPTIONS};
    const c=codex(()=>report,async()=> 'unconfirmed' as const);
    try{
      const {sessionGeneration}=(await c.conversationPage({limit:10})).snapshot;
      await c.changeNativeSettings({sessionGeneration,commandId:'timed',effort:'high'});
      report={...report,settingsAt:base+offset,settings:{model:'gpt-5.5-codex',effort:'high'}};
      vi.setSystemTime(base+21_000);
      await c.sync();
      expect(c.conversationSnapshot().nativeSettingsChange?.state).toBe(state);
    }finally{c.close()}
  },
);
