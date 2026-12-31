import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { AcpSession } from '../src/session/acp.js';
import { RoleTurnArbiter } from '../src/session/arbiter.js';
import { CodexAppServerSession } from '../src/session/codex-app-server.js';
import { ASSISTANT_REQUEST_ACTOR, ONBOARDING_TOUR_ACTOR } from '../src/session/conversation-input.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import type { ConversationEventV1 } from '../src/session/conversation-types.js';
import { SessionControlError, type AgentSession, type PromptOrigin } from '../src/session/types.js';
import { FakeAppServer } from './fixtures/codex-app-server.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-agent.mjs');
const dirs: string[] = [];
const sessions: AgentSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(ready()).toBe(true);
};
const settle = () => new Promise(resolve => setTimeout(resolve, 60));
const permissions = { approval: 'allow', filesystem: 'workspace', unattended: 'deny' } as const;
const wake: PromptOrigin = { kind: 'fleet-monitor' };
const IDENTITY = `${'a'.repeat(32)}@${'B'.repeat(64)}`;
const PERSONAL_KEY = 'assistant:ap1_' + 'a'.repeat(32);

/** A session whose "toolwait" turn holds one tool open until `finishTool()`. */
async function acp(env: Record<string, string> = {}, options: { stateDir?: string; timeoutMs?: number; steeringKeepsTool?: boolean; temporary?: boolean } = {}) {
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'ours-human-after-tool-'));
  if (!dirs.includes(stateDir)) dirs.push(stateDir);
  mkdirSync(join(stateDir, '.ours-bridge'), { recursive: true });
  writeFileSync(join(stateDir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: IDENTITY }));
  const tool = join(stateDir, 'tool-open'), log = join(stateDir, 'requests.jsonl');
  const session = await AcpSession.start({
    name: 'A', argv: [process.execPath, fixture], cwd: stateDir, stateDir, mode: 'fresh', permissions, log: () => {},
    persistent: !options.temporary,
    env: { ACP_FIXTURE_TOOLWAIT_HOLD_FILE: tool, ACP_FIXTURE_REQUEST_JSON_LOG: log, ...env },
    ...(options.steeringKeepsTool ? { steeringKeepsTool: true } : {}),
    ...(options.timeoutMs === undefined ? {} : { afterToolBoundaryTimeoutMs: options.timeoutMs }),
  });
  sessions.push(session);
  const requests = (method: string): any[] => !existsSync(log) ? []
    : readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.method === method);
  const events = (promptId?: string): ConversationEventV1[] => session.conversationPage({ limit: 1_000 }).events
    .filter(event => promptId === undefined || event.promptId === promptId);
  return {
    session, stateDir, events,
    prompts: () => requests('session/prompt'), steers: () => requests('_session/steering'),
    cancels: () => requests('session/cancel'),
    finishTool: () => rmSync(tool, { force: true }),
    async busy(text = 'toolwait 1', origin: PromptOrigin = wake) {
      writeFileSync(tool, '');
      const queued = await session.queuePrompt(text, { origin });
      await until(() => session.snapshot().activity!.activeToolCalls === 1);
      return queued;
    },
  };
}
const texts = (request: any): string[] =>
  request.prompt.filter((block: any) => block.type === 'text').map((block: any) => block.text);
const sources = (request: any): Array<string | null> => request.prompt
  .filter((block: any) => block.type === 'resource_link').map((block: any) => new URL(block.uri).searchParams.get('source'));
const browser = (session: AgentSession, commandId: string, text: string, extra: Record<string, unknown> = {}) =>
  session.submitPromptBrowser!({ commandId, text, actorBrowserSession: 'browser-digest', source: 'owner_admin_console', ...extra });

describe('a person\'s message joins the running turn after the current tool call (ACP)', () => {
  const routes: Record<string, (session: AcpSession) => Promise<{ promptId: string }>> = {
    'paired browser console': session => browser(session, 'c1', 'hello'),
    'App personal chat': session => browser(session, PERSONAL_KEY, 'hello', {
      actorBrowserSession: 'personal-chat', expectedIdentityCid: IDENTITY }),
    'Feed reply': session => browser(session, 'c1', 'hello', { feedReply: { statusId: 'st_1' } }),
    'local console': session => session.submitLocalPrompt!({ commandId: 'l1', text: 'hello', source: 'local_console',
      expectedSessionGeneration: session.conversationSnapshot().sessionGeneration }),
    'messenger owner channel': session => session.queuePrompt('hello', {
      afterTool: true, origin: { kind: 'owner', requestId: 'r1', displayText: 'hello' } }),
  };
  for (const [route, send] of Object.entries(routes)) it(route, async () => {
    const r = await acp();
    const turn = await r.busy();
    const { promptId } = await send(r.session);
    await settle();
    // The open tool is not disturbed.
    expect(r.steers()).toHaveLength(0);
    expect(r.session.conversationSnapshot().pendingPrompts!.map(item => item.promptId)).toEqual([promptId]);
    const personal = route === 'App personal chat';
    if (personal) expect(r.session.personalProgress(PERSONAL_KEY)).toMatchObject({ promptId, delivery: 'accepted' });

    r.finishTool();
    await until(() => r.steers().length === 1);
    await until(() => r.events(promptId).some(event => event.kind === 'turn.completed'));
    expect(texts(r.steers()[0])).toEqual(['hello']);
    expect(r.steers()[0]._meta).toEqual({ steering: { idleBehavior: 'promptRequired' } });
    expect((await turn.completion).outcome).toBe('completed');
    if (personal) expect(r.session.personalProgress(PERSONAL_KEY)).toEqual({ promptId, delivery: 'completed', turnId: turn.promptId });
    // One turn, nothing cancelled, nothing sent twice.
    expect(r.prompts()).toHaveLength(1);
    expect(r.cancels()).toHaveLength(0);
    const own = r.events(promptId);
    expect(own.map(event => event.kind)).toEqual(['prompt.admitted', 'prompt.started', 'turn.completed']);
    expect(own.slice(1).map(event => event.turnId)).toEqual([turn.promptId, turn.promptId]);
    expect(own.every(event => event.feedReply?.statusId === (route === 'Feed reply' ? 'st_1' : undefined))).toBe(true);
    const after = r.session.conversationSnapshot();
    expect([after.queueDepth, after.pendingPromptCount, after.readiness]).toEqual([0, 0, 'idle']);
  });

  it('keeps typed provenance and reply correlation for messages delivered together', async () => {
    const r = await acp();
    const turn = await r.busy('toolwait 1', { kind: 'owner-admin-console', commandId: 'c0' });
    const ids = r.session.personalPromptIds();
    const console_ = await browser(r.session, 'c1', 'from the console');
    const local = await r.session.queuePrompt('from the terminal', { afterTool: true, origin: { kind: 'local-console', commandId: 'l' } });
    expect(local.delivery).toBe('deferred');
    r.finishTool();
    await until(() => r.steers().length === 1);
    expect(texts(r.steers()[0])).toEqual(['from the console', 'from the terminal']);
    expect(sources(r.steers()[0])).toEqual([null, 'owner_admin_console', 'local_console']);
    // Tools recognise their own turn by this exact array, so it was extended in place.
    expect(ids).toEqual([turn.promptId, console_.promptId, local.promptId]);
    // The answer holds what followed the message, not what the turn said before it.
    expect((await turn.completion).output).toContain('echo:toolwait 1');
  });

  it('answers a joined message when its turn ends, before prompts queued ahead of it run', async () => {
    const r = await acp();
    await r.busy();
    const mail = await r.session.queuePrompt('late mail', { origin: wake });
    const owner = await r.session.queuePrompt('hi', { afterTool: true, origin: { kind: 'owner', requestId: 'r1' } });
    r.finishTool();
    // The reply holds what followed the message, not what the turn said before it.
    const result = await owner.completion;
    expect(result.succeeded).toBe(true);
    expect(result.output).not.toContain('echo:');
    // The wake's own turn ("late" runs until cancelled) is still going.
    await until(() => r.prompts().length === 2);
    await r.session.interrupt();
    expect((await mail.completion).outcome).toBe('cancelled');
  });

  it('joins at once when no tool is open, and hands over a tool that outlives the bound', async () => {
    const r = await acp({}, { timeoutMs: 80 });
    const turn = await r.session.queuePrompt('block 600', { origin: wake });
    await until(() => r.events(turn.promptId).some(event => event.kind === 'message.chunk'));
    await browser(r.session, 'c1', 'no tool');
    await until(() => r.steers().length === 1);
    await turn.completion;
    await r.busy();
    await browser(r.session, 'c2', 'long tool');
    await until(() => r.steers().length === 2);
    expect(r.session.snapshot().activity!.activeToolCalls).toBe(1);
    expect(r.cancels()).toHaveLength(0);
    r.finishTool();
  });

  it('hands over while the tool runs when the harness itself reads it right after (Codex)', async () => {
    const r = await acp({}, { steeringKeepsTool: true });
    const turn = await r.busy();
    const { promptId } = await browser(r.session, 'c1', 'hello');
    await until(() => r.steers().length === 1);
    expect(r.session.snapshot().activity!.activeToolCalls).toBe(1);
    r.finishTool();
    expect((await turn.completion).outcome).toBe('completed');
    expect(r.events(promptId).map(event => event.kind)).toEqual(['prompt.admitted', 'prompt.started', 'turn.completed']);
    expect([r.prompts().length, r.cancels().length]).toEqual([1, 0]);
  });

  it('leaves generated prompts, wakes and unmarked input to their own delivery', async () => {
    const r = await acp();
    const turn = await r.busy();
    await browser(r.session, 'g1', 'assistant text', { actorBrowserSession: ASSISTANT_REQUEST_ACTOR });
    await browser(r.session, 'g2', 'tour text', { actorBrowserSession: ONBOARDING_TOUR_ACTOR });
    await r.session.queuePrompt('mail', { origin: wake });
    await r.session.queuePrompt('unmarked');
    r.finishTool();
    await settle();
    expect(r.steers()).toHaveLength(0);
    await r.session.interrupt();
    await turn.completion;
    await until(() => r.prompts().length === 2);
    expect(texts(r.prompts()[1])).toEqual(['assistant text', 'tour text', 'mail', 'unmarked']);
  });

  it('never lets a message overtake a waiting command or enter a context compaction', async () => {
    const r = await acp();
    await (await r.session.queuePrompt('rich')).completion; // advertises fixture_command
    const turn = await r.busy();
    await browser(r.session, 'c1', 'before');
    await browser(r.session, 'c2', '/fixture_command now');
    await browser(r.session, 'c3', 'after');
    r.finishTool();
    await turn.completion;
    await until(() => r.prompts().length === 4);
    // Only the turn the command was waiting for is left alone; the command's own turn may take "after".
    expect(texts(r.steers()[0])).toEqual(['before']);
    expect(r.prompts().slice(2).map(texts)).toEqual([['/fixture_command now'], ['after']]);

    const steered = r.steers().length;
    const compact = await r.session.queuePrompt('/compact block 200');
    await until(() => r.prompts().length === 5);
    await browser(r.session, 'c4', 'during compaction');
    await compact.completion;
    await until(() => r.prompts().length === 6);
    expect(r.steers()).toHaveLength(steered);
    expect(texts(r.prompts()[5])).toEqual(['during compaction']);
  });

  it('retries a refused message after the next tool call, and otherwise delivers it once as the next turn', async () => {
    const retry = await acp({ ACP_FIXTURE_STEERING_ANSWERS: 'refuse' });
    await retry.busy();
    const first = await browser(retry.session, 'c1', 'try again');
    retry.finishTool();
    await until(() => retry.events(first.promptId).some(event => event.kind === 'turn.completed'));
    expect(retry.steers()).toHaveLength(2);
    expect(retry.prompts()).toHaveLength(1);

    const refused = await acp({ ACP_FIXTURE_STEERING_ANSWERS: 'refuse,refuse,refuse' });
    const turn = await refused.busy();
    const before = await refused.session.queuePrompt('mail', { origin: wake });
    const second = await browser(refused.session, 'c1', 'next turn');
    refused.finishTool();
    await until(() => refused.steers().length === 3);
    await until(() => refused.session.conversationSnapshot().pendingPromptCount === 2);
    expect(refused.session.conversationSnapshot().pendingPrompts!.map(item => item.promptId))
      .toEqual([before.promptId, second.promptId]);
    expect(refused.session.personalPromptIds()).toEqual([turn.promptId]);
    await refused.session.interrupt();
    await until(() => refused.events(second.promptId).some(event => event.kind === 'turn.completed'));
    expect(refused.steers()).toHaveLength(3);
    expect(refused.prompts().map(texts)).toEqual([['toolwait 1'], ['mail', 'next turn']]);
    expect(refused.events(second.promptId).at(-1)!.payload).toMatchObject({ outcome: 'completed' });
  });

  it('waits for the turn to end when the adapter cannot steer', async () => {
    const r = await acp({ ACP_FIXTURE_NO_STEERING: '1' });
    await r.busy();
    const queued = await r.session.queuePrompt('hello', { afterTool: true, origin: { kind: 'owner', requestId: 'r1' } });
    expect(queued.delivery).toBe('queued');
    r.finishTool();
    await settle();
    expect([r.steers().length, r.prompts().length]).toEqual([0, 1]);
  });

  it('never replays a message whose hand-over was not confirmed', async () => {
    const r = await acp({ ACP_FIXTURE_STEERING_ANSWERS: 'hang' });
    await r.busy();
    const { promptId } = await browser(r.session, 'c1', 'unconfirmed');
    r.finishTool();
    await until(() => r.steers().length === 1);
    process.kill(r.session.pid, 'SIGKILL');
    await until(() => r.events(promptId).some(event => event.kind === 'turn.completed'));
    expect(r.events(promptId).at(-1)!.payload).toMatchObject({ outcome: 'inconclusive' });
    await r.session.close();
    const next = await acp({}, { stateDir: r.stateDir });
    await settle();
    expect(next.prompts()).toHaveLength(1);
  });

  it('refuses a message whose recipient changed while it waited', async () => {
    const r = await acp();
    const turn = await r.busy();
    let valid = true;
    const queued = await r.session.queuePrompt('revoked', { afterTool: true, origin: { kind: 'owner', requestId: 'r1' },
      ownerDelivery: { senderDigest: 'owner', verify() { if (!valid) throw new Error('revoked'); } } });
    valid = false;
    r.finishTool();
    await settle();
    expect(r.steers()).toHaveLength(0);
    await r.session.interrupt();
    await turn.completion;
    expect(await queued.completion).toMatchObject({ accepted: false, outcome: 'cancelled' });
    expect(r.prompts()).toHaveLength(1);
  });

  it('applies the existing wake policy to a turn a console message has joined, and only then', async () => {
    const joinOpenTool = async (origin: PromptOrigin, answers = '') => {
      const r = await acp({ ACP_FIXTURE_STEERING_ANSWERS: answers }, { timeoutMs: 20 });
      const arbiter = new RoleTurnArbiter(r.session);
      const turn = await r.session.queuePrompt('late work', { origin: wake });
      await until(() => r.session.snapshot().activity!.activeToolCalls === 1);
      await r.session.queuePrompt('question', { afterTool: true, origin });
      await until(() => r.steers().length === 1);
      await settle();
      void arbiter.queuePrompt('mail', { origin: wake, interrupt: true, interruptSource: 'fleet-monitor', steer: false });
      await settle();
      return { ...r, turn };
    };
    const console_ = await joinOpenTool({ kind: 'owner-admin-console', commandId: 'c' });
    expect(console_.session.snapshot().activePromptSource).toBe('owner-admin-console');
    expect(console_.cancels()).toHaveLength(0);
    await console_.session.interrupt();
    // A Messenger request never had that protection; a refused message grants none.
    for (const r of [await joinOpenTool({ kind: 'owner', requestId: 'r' }),
      await joinOpenTool({ kind: 'owner-admin-console', commandId: 'c' }, 'refuse,refuse,refuse')]) {
      expect(r.cancels()).toHaveLength(1);
      expect(await r.turn.completion).toMatchObject({ outcome: 'cancelled', cancellationSource: 'fleet-monitor' });
    }
  });

  it('keeps direct answers out of a Feed turn', async () => {
    const r = await acp();
    const feed = await r.busy('toolwait 1', { kind: 'owner-admin-console', commandId: 'f', feedReply: { statusId: 'st_1' } });
    await browser(r.session, 'c2', 'direct question');
    r.finishTool();
    await feed.completion;
    // The fixture speaks before it confirms the hand-over, so that text is still the Feed's.
    expect(r.events(feed.promptId).filter(event => event.kind === 'message.chunk').map(event => event.feedReply))
      .toEqual([{ statusId: 'st_1' }, { statusId: 'st_1' }]);
    const again = await r.busy('toolwait 1', { kind: 'owner-admin-console', commandId: 'f2', feedReply: { statusId: 'st_1' } });
    await browser(r.session, 'c3', 'speak later');
    r.finishTool();
    await again.completion;
    expect(r.events(again.promptId).filter(event => event.kind === 'message.chunk').at(-1)).toMatchObject({
      payload: { content: { text: 'after' } } });
    expect(r.events(again.promptId).filter(event => event.kind === 'message.chunk').at(-1)!.feedReply).toBeUndefined();
  });

  const messenger = (session: AcpSession, sender: string, text: string, policy: object = {}) => session.queuePrompt(text, {
    afterTool: true, origin: { kind: 'owner', requestId: text }, ownerDelivery: { senderDigest: sender, verify() {} }, ...policy });

  it('never lets a Messenger reply carry another conversation, joined or queued', async () => {
    const r = await acp();
    const turn = await r.busy();
    const a1 = await messenger(r.session, 'A', 'a1');
    const b = await messenger(r.session, 'B', 'b');
    const app = await browser(r.session, 'c1', 'app');
    const a2 = await messenger(r.session, 'A', 'a2');
    const mail = await r.session.queuePrompt('mail', { origin: wake });
    r.finishTool();
    await turn.completion;
    await until(() => r.events(app.promptId).some(event => event.kind === 'turn.completed'));
    await Promise.all([a1, a2, b, mail].map(queued => queued.completion));
    expect(r.steers().map(texts)[0]).toEqual(['a1', 'a2']);
    // Everything else ran in turns no two conversations share; mail kept its first boundary.
    const turns = [...r.steers().slice(1), ...r.prompts().slice(1)].map(texts);
    expect(turns.flat().sort()).toEqual(['app', 'b', 'mail']);
    expect(turns.some(members => members.includes('b') && members.includes('app'))).toBe(false);
    expect((await b.completion).output).not.toMatch(/app|a1|a2/);
    expect((await a1.completion).output).not.toMatch(/app|echo:b/);
  });

  it('keeps refused messages of different conversations in separate turns', async () => {
    const r = await acp({ ACP_FIXTURE_STEERING_ANSWERS: 'refuse,refuse,refuse' });
    await r.busy();
    const a = await messenger(r.session, 'A', 'a');
    const b = await messenger(r.session, 'B', 'b');
    r.finishTool();
    await until(() => r.steers().length === 3);
    await until(() => r.session.conversationSnapshot().pendingPromptCount === 2);
    await r.session.interrupt();
    expect((await a.completion).output).toBe('echo:a');
    expect((await b.completion).output).toBe('echo:b');
  });

  it('keeps a reminder turn private: only personal chat, which answers through its tool, joins it', async () => {
    const r = await acp();
    const reminder = await r.busy('toolwait 1', { kind: 'self-reminder', eventId: 'e', reminderId: 'm', revision: 1 });
    const console_ = await browser(r.session, 'c1', 'console');
    const owner = await messenger(r.session, 'A', 'messenger');
    r.finishTool();
    await settle();
    expect(r.steers()).toHaveLength(0);
    const personal = await browser(r.session, PERSONAL_KEY, 'personal', {
      actorBrowserSession: 'personal-chat', expectedIdentityCid: IDENTITY });
    await reminder.completion;
    expect(r.session.personalProgress(PERSONAL_KEY))
      .toEqual({ promptId: personal.promptId, delivery: 'completed', turnId: reminder.promptId });
    await owner.completion;
    await until(() => r.events(console_.promptId).some(event => event.kind === 'turn.completed'));
    expect(r.steers().map(texts)[0]).toEqual(['personal']);
    const chunks = r.events(reminder.promptId).filter(event => event.kind === 'message.chunk');
    expect(chunks.every(event => (event.payload as any).content.redacted === true)).toBe(true);
    expect((await owner.completion).output).not.toContain('toolwait');
  });

  it('uses after_tool for Messenger whatever interrupt or startup policy is configured', async () => {
    for (const policy of [{ interrupt: true, interruptSource: 'owner' as const }, { interrupt: false, steer: true }, { interrupt: false }]) {
      const r = await acp();
      const turn = await r.busy('toolwait 1', { kind: 'startup' });
      const queued = await messenger(r.session, 'A', 'hello', policy);
      expect(queued.delivery).toBe('deferred');
      await settle();
      expect([r.steers().length, r.cancels().length]).toEqual([0, 0]);
      r.finishTool();
      expect((await queued.completion).succeeded).toBe(true);
      expect((await turn.completion).outcome).toBe('completed');
      expect([r.steers().length, r.prompts().length, r.cancels().length]).toEqual([1, 1, 0]);
    }
  });

  const policies = { interrupt: { interrupt: true, interruptSource: 'owner' as const }, startup: { interrupt: false, steer: true } };
  const blocked: Record<string, () => Promise<{ r: Awaited<ReturnType<typeof acp>>; other: string; end(): Promise<unknown> }>> = {
    'an App turn': async () => {
      const r = await acp();
      await r.busy('toolwait 1', { kind: 'owner-admin-console', commandId: 'app' });
      return { r, other: 'more from the App', end: () => browser(r.session, 'c2', 'more from the App') };
    },
    'a startup turn another sender joined': async () => {
      const r = await acp({}, { steeringKeepsTool: true });
      await r.busy('toolwait 1', { kind: 'startup' });
      await messenger(r.session, 'A', 'from A');
      await until(() => r.steers().length === 1);
      return { r, other: 'from A', end: async () => {} };
    },
    'a reminder turn': async () => {
      const r = await acp();
      await r.busy('toolwait 1', { kind: 'self-reminder', eventId: 'e', reminderId: 'm', revision: 1 });
      return { r, other: 'personal', end: () => browser(r.session, PERSONAL_KEY, 'personal', {
        actorBrowserSession: 'personal-chat', expectedIdentityCid: IDENTITY }) };
    },
    'a turn that refused three times': async () => {
      const r = await acp({ ACP_FIXTURE_STEERING_ANSWERS: 'refuse,refuse,refuse' });
      await r.busy();
      const first = await messenger(r.session, 'A', 'earlier');
      r.finishTool();
      await until(() => r.steers().length === 3);
      await until(() => r.session.conversationSnapshot().pendingPrompts!.some(item => item.promptId === first.promptId));
      return { r, other: 'earlier', end: () => r.session.interrupt() };
    },
  };
  for (const [turn, prepare] of Object.entries(blocked)) for (const [name, policy] of Object.entries(policies))
    it(`waits, without cancelling or steering, for ${turn} (${name} policy)`, async () => {
      const { r, other, end } = await prepare();
      const steers = r.steers().length;
      const queued = await messenger(r.session, 'B', 'from B', policy);
      expect(queued.delivery).toBe('queued');
      await settle();
      expect([r.steers().length, r.cancels().length]).toEqual([steers, 0]);
      await end();
      r.finishTool();
      const result = await queued.completion;
      expect(result.succeeded).toBe(true);
      expect(result.output).toContain('from B');
      expect(result.output).not.toMatch(new RegExp(`toolwait|${other}`));
      expect(r.steers().flatMap(texts)).not.toContain('from B');
      expect(r.prompts().filter(request => texts(request).includes('from B'))).toHaveLength(1);
    });

  it('leaves temporary agents on their configured policy', async () => {
    const r = await acp({}, { temporary: true });
    const turn = await r.busy('toolwait 1', { kind: 'startup' });
    await browser(r.session, 'c1', 'waits');
    r.finishTool();
    await settle();
    expect(r.steers()).toHaveLength(0);
    const interrupting = await messenger(r.session, 'A', 'cancels', { interrupt: true, interruptSource: 'owner' });
    expect(interrupting.delivery).toBe('interrupted');
    expect((await turn.completion).outcome).toBe('cancelled');
    expect(r.steers()).toHaveLength(0);
  });

  it('waits for a tool that is the turn\'s very first update', async () => {
    const r = await acp({ ACP_FIXTURE_SILENT_TOOLWAIT: '1' });
    writeFileSync(join(r.stateDir, 'tool-open'), '');
    const turn = await r.session.queuePrompt('toolwait 1', { origin: wake });
    await browser(r.session, 'c1', 'early');
    await until(() => r.session.snapshot().activity!.activeToolCalls === 1);
    await settle();
    expect(r.steers()).toHaveLength(0);
    r.finishTool();
    await turn.completion;
    expect(r.steers()).toHaveLength(1);
  });

  it('does not hold the queue when the harness never answers a hand-over', async () => {
    const r = await acp({ ACP_FIXTURE_STEERING_ANSWERS: 'hang' });
    const turn = await r.session.queuePrompt('block 300', { origin: wake });
    const lost = await browser(r.session, 'c1', 'unanswered');
    await until(() => r.steers().length === 1);
    const next = await r.session.queuePrompt('next', { origin: wake });
    await turn.completion;
    expect((await next.completion).outcome).toBe('completed');
    expect(r.events(lost.promptId).map(event => [event.kind, (event.payload as any).outcome])).toEqual([
      ['prompt.admitted', undefined], ['prompt.started', undefined], ['turn.completed', 'inconclusive']]);
    expect(r.prompts().map(texts)).toEqual([['block 300'], ['next']]);
  });

  it('lets this process start a refused message again, but never replays it after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ours-human-ledger-'));
    dirs.push(dir);
    const ids = { sessionGeneration: 'g1', promptId: 'p1', source: 'owner_admin_console' as const };
    const store = new ConversationEventStore(dir, { roleId: 'A' });
    store.append({ kind: 'prompt.admitted', ...ids, commandId: 'c1', payload: { queuedBehind: 1, text: { type: 'text', text: 'hi', bytes: 2 } } });
    store.append({ kind: 'prompt.started', ...ids, turnId: 't1', payload: {} });
    store.withdrawStart('p1');
    store.append({ kind: 'prompt.started', ...ids, turnId: 'p1', payload: {} });
    expect(() => store.append({ kind: 'prompt.started', ...ids, turnId: 'p1', payload: {} })).toThrow(/already reserved/);
    store.withdrawStart('p1');
    store.close();
    const reopened = new ConversationEventStore(dir, { roleId: 'A' });
    const [open] = reopened.openPrompts();
    expect([open!.promptId, reopened.canRestore(open!)]).toEqual(['p1', false]);
    reopened.close();
  });
});

describe('a person\'s message joins the running turn after the current tool call (Codex app-server)', () => {
  async function codex(temporary = false) {
    const stateDir = mkdtempSync(join(tmpdir(), 'ours-human-codex-'));
    dirs.push(stateDir);
    let server!: FakeAppServer;
    const session = await CodexAppServerSession.start({
      name: 'C', argv: ['codex'], cwd: stateDir, stateDir, env: {}, mode: 'fresh', permissions, log: () => {}, persistent: !temporary,
    } as never, async options => (server = new FakeAppServer(options)));
    sessions.push(session);
    server.holdMatching = text => text === 'work' || text === '/compact';
    const turn = await session.queuePrompt('work', { origin: wake });
    await until(() => server.requests.some(request => request.method === 'turn/start'));
    const of = (method: string) => server.requests.filter(request => request.method === method);
    return { session, server, turn, of };
  }

  it('steers with provenance and completes with the turn', async () => {
    const { session, server, turn, of } = await codex();
    const { promptId } = await browser(session, 'c1', 'hello');
    await until(() => of('turn/steer').length === 1);
    expect(of('turn/steer')[0]!.params).toMatchObject({
      expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'hello' }],
      additionalContext: { 'ours-fleet://prompt-provenance?source=owner_admin_console': expect.anything() },
    });
    expect(session.personalPromptIds()).toEqual([turn.promptId, promptId]);
    server.finishHeld();
    await turn.completion;
    const own = session.conversationPage({ limit: 1_000 }).events.filter(event => event.promptId === promptId);
    expect(own.map(event => [event.kind, event.turnId])).toEqual([
      ['prompt.admitted', promptId], ['prompt.started', turn.promptId], ['turn.completed', turn.promptId]]);
    expect([of('turn/start').length, of('turn/interrupt').length, session.conversationSnapshot().queueDepth]).toEqual([1, 0, 0]);
  });

  for (const [name, policy] of Object.entries({ interrupt: { interrupt: true }, startup: { interrupt: false, steer: true } }))
    it(`never cancels or steers a turn a Messenger message cannot join (${name} policy)`, async () => {
      const { session, server, turn, of } = await codex();
      const send = (sender: string) => session.queuePrompt(`from ${sender}`, { afterTool: true, ...policy,
        origin: { kind: 'owner', requestId: sender }, ownerDelivery: { senderDigest: sender, verify() {} } });
      const a = await send('A');
      await until(() => of('turn/steer').length === 1);
      const b = await send('B');
      expect(b.delivery).toBe('queued');
      await settle();
      expect([of('turn/steer').length, of('turn/interrupt').length]).toEqual([1, 0]);
      server.finishHeld();
      await Promise.all([turn.completion, a.completion, b.completion]);
      expect(of('turn/start').map(call => (call.params.input as Array<{ text: string }>).map(item => item.text)))
        .toEqual([['work'], ['from B']]);
    });

  it('waits for the native turn to exist instead of cancelling it', async () => {
    const { session, server, of } = await codex();
    server.finishHeld();
    const request = server.request.bind(server);
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    server.request = async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'turn/start') await gate;
      return request(method, params) as never;
    };
    await until(() => session.snapshot().readiness === 'idle');
    const starting = await session.queuePrompt('work', { origin: wake });
    await until(() => session.snapshot().readiness === 'running');
    const queued = await session.queuePrompt('hello', { afterTool: true, interrupt: true,
      origin: { kind: 'owner', requestId: 'A' }, ownerDelivery: { senderDigest: 'A', verify() {} } });
    await settle();
    expect([of('turn/steer').length, of('turn/interrupt').length]).toEqual([0, 0]);
    open();
    await until(() => of('turn/steer').length === 1);
    server.finishHeld();
    expect((await starting.completion).outcome).toBe('completed');
    expect((await queued.completion).succeeded).toBe(true);
    expect(of('turn/interrupt')).toHaveLength(0);
  });

  it('leaves a temporary agent\'s message for the end of the turn', async () => {
    const { session, server, turn, of } = await codex(true);
    await browser(session, 'c1', 'hello');
    await settle();
    expect(of('turn/steer')).toHaveLength(0);
    server.finishHeld();
    await turn.completion;
    await until(() => of('turn/start').length === 2);
  });

  it('closes an unconfirmed hand-over once and never sends it again', async () => {
    const { session, server, turn, of } = await codex();
    const request = server.request.bind(server);
    server.request = async (method: string, params: Record<string, unknown> = {}) => {
      if (method !== 'turn/steer') return request(method, params) as never;
      server.requests.push({ method, params });
      throw new SessionControlError('timeout', 'no answer');
    };
    const { promptId } = await browser(session, 'c1', 'hello');
    const closed = () => session.conversationPage({ limit: 1_000 }).events
      .filter(event => event.promptId === promptId && event.kind === 'turn.completed');
    await until(() => closed().length === 1);
    server.finishHeld();
    await turn.completion;
    await settle();
    expect(closed().map(event => (event.payload as { outcome: string }).outcome)).toEqual(['inconclusive']);
    expect([of('turn/start').length, of('turn/steer').length]).toEqual([1, 1]);
  });

  it('delivers a refused message once as the next turn, and keeps wakes queued', async () => {
    const { session, server, turn, of } = await codex();
    const request = server.request.bind(server);
    server.request = async (method: string, params: Record<string, unknown> = {}) => {
      if (method !== 'turn/steer') return request(method, params) as never;
      server.requests.push({ method, params });
      throw new Error('no active turn to steer');
    };
    await session.queuePrompt('mail', { origin: wake });
    const { promptId } = await browser(session, 'c1', 'hello');
    await until(() => of('turn/steer').length === 1);
    await settle();
    server.finishHeld();
    await turn.completion;
    await until(() => session.conversationPage({ limit: 1_000 }).events
      .some(event => event.promptId === promptId && event.kind === 'turn.completed'));
    expect(of('turn/start').map(call => (call.params.input as Array<{ text: string }>).map(item => item.text)))
      .toEqual([['work'], ['mail', 'hello']]);
  });
});
