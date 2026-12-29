import { RoleTurnArbiter } from '../src/session/arbiter.js';
import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpSession } from '../src/session/acp.js';
import type { ResolvedRole } from '../src/config.js';
import { makeClaudeCodeAdapter } from '../src/harness/claude-code.js';
import { makeCodexAdapter } from '../src/harness/codex.js';

const fixture = fileURLToPath(new URL('./fixtures/acp-permissions.mjs', import.meta.url));
let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
function trace() {
  return readFileSync(join(dir, 'observed'), 'utf8');
}
async function start(opts: {
  active?: boolean;
  custom?: boolean;
  resumed?: string;
  defaultMode?: string;
  approval?: 'ask' | 'auto' | 'allow' | 'deny';
  override?: string;
  codex?: boolean;
  readonly?: boolean;
  load?: boolean;
  auto?: boolean;
  change?: string;
  conflict?: boolean;
  reconfigured?: boolean;
  fallback?: boolean;
  refuse?: boolean;
  missing?: boolean;
  hang?: boolean;
  unsupported?: boolean;
  stale?: boolean;
  semantic?: boolean;
  legacy?: 'event' | 'silence' | 'wrong-session' | 'delayed' | 'unchanged' | 'rejected' | 'stale';
  delayed?: boolean;
  cancelled?: boolean;
  retry?: boolean;
  previous?: boolean;
  newOnly?: boolean;
}) {
  if (!opts.retry) dir = mkdtempSync(join(tmpdir(), 'permission-acp-'));
  if (opts.previous) writeFileSync(join(dir, '.acp-session-id'), 'previous\n');
  const adapter = opts.codex
    ? makeCodexAdapter(undefined, (options) =>
        AcpSession.start({ ...options, permissionTimeoutMs: opts.hang ? 250 : undefined }),
      )
    : makeClaudeCodeAdapter(undefined, (options) =>
        AcpSession.start({
          ...options,
          permissionTimeoutMs:
            opts.hang ||
            opts.legacy === 'silence' ||
            opts.legacy === 'wrong-session' ||
            opts.legacy === 'stale'
              ? 250
              : undefined,
        }),
      );
  const role = {
    name: 'Test',
    harness: opts.codex ? 'codex' : 'claude-code',
    session: 'acp',
    ...(opts.custom ? { session_options: { acp: { command: ['external'] } } } : {}),
    permissionsDeclared: !opts.override,
    approvalSource:opts.approval?'explicit':'builtin',
    permissions: { approval: opts.approval ?? 'ask', filesystem: opts.readonly ? 'read-only' : 'workspace' },
    harness_options: opts.override ? { permission_mode: opts.override } : undefined,
  } as ResolvedRole;
  const prep = {
    ...(opts.approval==='deny'?await adapter.prepareSession(role,{stateDir:dir,runCwd:dir}):{}),
    env: {
      FIXTURE_MODE: JSON.stringify({
        ...opts,
        adapter: opts.codex ? 'codex' : 'claude-agent',
        sources: { resumed: opts.resumed, defaultMode: opts.defaultMode },
      }),
    },
  };
  const launch = adapter.agentSession.prepareLaunch(role, prep);
  if (opts.resumed) writeFileSync(join(dir, '.acp-session-id'), 'original\n');
  return adapter.agentSession.start({
    role,
    prep,
    launch: { ...launch, argv: [process.execPath, fixture] },
    cwd: dir,
    stateDir: dir,
    permissions: role.permissions,
    permissionMode: adapter.effectivePermissionMode!(role),
    mode: opts.resumed || opts.newOnly ? 'resume' : 'fresh',
    requireResume: !!opts.resumed,
    log() {},
  });
}

it.each([{}, {resumed:'auto'}, {resumed:'auto',load:true}])('carries the plan restriction through startup %j',async opts=>{
  const session=await start({...opts,approval:'deny'});
  try {
    expect(trace()).toContain('useAutoModeDuringPlan=false');
    expect(trace()).toContain('disableAutoMode=disable');
    expect(session.snapshot().permissionMode?.nativeMode).toBe('plan');
  } finally {await session.close()}
});

it.each([
  [{}, 'default'],
  [{ resumed: 'bypassPermissions' }, 'default'],
  [{ resumed: 'auto', load: true }, 'default'],
  [{ resumed: 'default' }, 'default'],
  [{ defaultMode: 'acceptEdits' }, 'default'],
  [{ defaultMode: 'bypassPermissions' }, 'default'],
  [{ auto: false }, 'default'],
  [{ approval: 'allow' }, 'bypassPermissions'],
  [{ approval: 'auto' }, 'auto'],
  [{ override: 'plan' }, 'plan'],
  [{ override: 'acceptEdits' }, 'acceptEdits'],
  [{ codex: true, approval: 'allow' }, 'agent-full-access'],
  [{ codex: true, approval: 'allow', resumed: 'agent-full-access' }, 'agent-full-access'],
  [{ codex: true, resumed: 'agent-full-access' }, 'workspace-write'],
  [{ codex: true, resumed: 'agent-full-access', readonly: true }, 'read-only'],
] as const)('confirms %j as %s in the pinned ACP implementation before work', async (opts, expected) => {
  const session = await start({ ...opts, stale: true });
  try {
    expect(session.snapshot().permissionMode?.nativeMode).toBe(expected);
    await session.submitPrompt('test');
    expect(trace().trim().split('\n').slice(-3)).toEqual([
      'applied ' + expected,
      'session/prompt',
      'prompt ' + expected,
    ]);
    if (!('codex' in opts)) expect(trace()).toContain('native ' + expected);
  } finally {
    await session.close();
  }
});
it.each(['refuse', 'missing', 'hang', 'unsupported', 'conflict', 'fallback'] as const)(
  'blocks work on %s and keeps the previous ID',
  async (kind) => {
    const launch = start({
      resumed: 'bypassPermissions',
      approval: kind === 'fallback' ? 'auto' : 'ask',
      [kind]: true,
    });
    await expect(launch.then((s) => s.close())).rejects.toThrow(/permission mode/i);
    expect(readFileSync(join(dir, '.acp-session-id'), 'utf8')).toBe('original\n');
    expect(trace()).not.toContain('session/prompt');
    if (kind === 'fallback') expect(trace()).toContain('native acceptEdits');
  },
  10000,
);
it('tracks an effective mode change after a model reconfiguration', async () => {
  const session = await start({ approval: 'auto', reconfigured: true });
  try {
    await session.submitPrompt('change');
    expect(session.snapshot().permissionMode).toMatchObject({ nativeMode: 'acceptEdits', fleetMode: 'auto' });
  } finally {
    await session.close();
  }
});
it('observes authoritative mode events for the running session', async () => {
  const session = await start({ change: 'plan' });
  try {
    await session.submitPrompt('change');
    expect(session.snapshot().permissionMode).toMatchObject({ nativeMode: 'plan', fleetMode: 'ask' });
  } finally {
    await session.close();
  }
});

it.each([
  { semantic: true },
  { legacy: 'event' },
  { legacy: 'delayed' },
  { legacy: 'unchanged' },
  { delayed: true },
] as const)(
  'accepts a correlated permission result with %j',
  async (opts) => {
    const session = await start({ ...opts, resumed: 'bypassPermissions' });
    try {
      expect(session.snapshot().permissionMode?.nativeMode).toBe('default');
      expect(trace().match(/session\/set_/g)).toHaveLength(1);
    } finally {
      await session.close();
    }
  },
  10000,
);
it.each([
  { legacy: 'silence' },
  { legacy: 'wrong-session' },
  { legacy: 'rejected' },
  { legacy: 'stale' },
  { cancelled: true },
] as const)('never starts on a missing or stale permission response with %j', async (opts) => {
  await expect(start({ ...opts, resumed: 'bypassPermissions' }).then((s) => s.close())).rejects.toThrow(
    /permission mode/i,
  );
  expect(trace()).not.toContain('session/prompt');
  expect(trace().match(/session\/set_/g)).toHaveLength(1);
});

it.each([true, false])(
  'publishes a new ID only after mode confirmation (Codex=%s)',
  async (codex) => {
    for (const failure of ['refuse', 'hang', 'cancelled'] as const) {
      await expect(
        start({ codex, [failure]: true, retry: failure !== 'refuse' }).then((s) => s.close()),
      ).rejects.toThrow(/permission mode/i);
      expect(existsSync(join(dir, '.acp-session-id'))).toBe(false);
      expect(JSON.parse(readFileSync(join(dir, '.acp-pending-session.json'), 'utf8'))).toMatchObject({
        id: 'original',
        phase: 'created',
        prompted: false,
      });
    }
    expect(trace()).not.toContain('session/prompt');
    const ready = await start({ codex, retry: true });
    try {
      expect(existsSync(join(dir, '.acp-pending-session.json'))).toBe(false);
      expect(readFileSync(join(dir, '.acp-session-id'), 'utf8').trim()).toBe('original');
      expect(trace()).not.toContain('session/resume');
    } finally {
      await ready.close();
    }
  },
  15000,
);
it.each([true, false])(
  'preserves the prior confirmed ID on a refused fresh launch (Codex=%s)',
  async (codex) => {
    await expect(start({ codex, previous: true, refuse: true }).then((s) => s.close())).rejects.toThrow(
      /permission mode/i,
    );
    expect(readFileSync(join(dir, '.acp-session-id'), 'utf8')).toBe('previous\n');
  },
);
it('commits a confirmed replacement when the caller permits fallback and the adapter only supports new', async () => {
  const ready = await start({ previous: true, newOnly: true });
  try {
    expect(trace()).toContain('session/new');
    expect(readFileSync(join(dir, '.acp-session-id'), 'utf8').trim()).toBe('original');
    expect(existsSync(join(dir, '.acp-pending-session.json'))).toBe(false);
  } finally {
    await ready.close();
  }
});

it.each([
  {codex:false,initial:'default',value:'bypassPermissions',effect:'immediate'},
  {codex:true,initial:'workspace-write',value:'agent-full-access',effect:'next_turn'},
])('confirms the pinned mode handler during a turn without conflating configured and active access ($effect)', async ({codex,initial,value,effect}) => {
  const session = new RoleTurnArbiter(await start({codex,active:true}));
  try {
    const configure = session.configureModel!;
    const {generation,revision} = await configure();
    const turn = await session.queuePrompt('hold');
    for(let i=0;i<100 && !trace().includes('prompt '+initial);i++) await new Promise(resolve=>setTimeout(resolve,10));
    expect(trace()).toContain('prompt '+initial);
    expect(session.snapshot().readiness).toBe('running');
    const change={generation,revision,kind:'permission' as const,value};
    const queued = await session.queuePrompt('next');
    for(const kind of ['model','effort'] as const)
      expect((await configure({...change,kind})).error).toBe('busy');
    expect((await configure({...change,generation:'other'})).error).toBe('stale');
    const result=await configure(change);
    expect(result.error).toBeUndefined();
    expect(result.fields.find(f=>f.kind==='permission')).toMatchObject({effect,value});
    expect(session.snapshot().readiness).toBe('running');
    expect(session.snapshot().permissionMode?.nativeMode).toBe(codex ? initial : value);
    expect((await configure(change)).error).toBe('stale');
    if(!codex) expect(trace()).toContain('native '+value);
    expect((await turn.completion).accepted).toBe(true);
    expect((await queued.completion).accepted).toBe(true);
    expect(trace()).toContain('prompt '+value);
    expect(session.snapshot().permissionMode?.nativeMode).toBe(value);
    expect((await configure()).revision).toBe(result.revision);
  } finally {await session.close();}
});

it.each([true,false])('does not infer active support from the harness of a custom command (codex=%s)', async codex=>{
  const session=await start({codex,custom:true});
  try {
    expect(session.capabilities.activePermissionEffect).toBeUndefined();
    expect((await session.configureModel!()).fields.find(f=>f.kind==='permission')?.effect).toBeUndefined();
  } finally {await session.close();}
});
it('does not retain launch approval after leaving the full-access Codex sandbox',async()=>{
  const session=await start({codex:true,approval:'allow'});
  try {
    const {generation,revision}=await session.configureModel!();
    const result=await session.configureModel!({generation,revision,kind:'permission',value:'agent'});
    expect(result.error).toBeUndefined();
    expect(session.snapshot().permissionMode).toMatchObject({nativeMode:'agent',fleetMode:'auto'});
  } finally {await session.close();}
});
