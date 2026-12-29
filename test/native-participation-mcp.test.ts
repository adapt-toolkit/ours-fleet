/**
 * Fleet MCP tools for native terminal participants: statuses attributed to the calling session's own participant
 * identity, host Assistant discovery from the daemon inventory, refusal without side effects, and Owner answer delivery back to the
 * same native conversation. Real MCP server/client over an in-memory transport; the Ours daemon is a fake client.
 */
import { binderKey } from '../src/agent-ours/state.js';
import { saveAddress } from '../src/agent-ours/saved-identity.js';
import { agentId } from './fixtures/agent-id.mjs';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NativeParticipation } from '../src/native-participation.js';
import { createNativeFleetMcpServer, NATIVE_FLEET_INSTRUCTIONS } from '../src/native-participation-mcp.js';
import { STATUS_TOOL_NAMES } from '../src/statuses/status-tools.js';
import { findStatus, listAllStatuses } from '../src/statuses/status-store.js';
import { StatusAnswerService } from '../src/statuses/status-answers.js';
import { deliveryPort } from '../src/statuses/status-routes.js';
import { NativeConversation } from '../src/application/native-conversation.js';
import { NativeConversations, nativeIdentityFence } from '../src/application/native-conversations.js';
import { NativeClaudeConversation } from '../src/application/native-claude-conversation.js';
import { claudeHandoff } from '../src/native-participation-cli.js';
import { telegramTargetResolver } from '../src/web/telegram-target.js';

const principalCid = 'a'.repeat(64);
const OTHER_AGENT = agentId('OtherAgent') + '@' + '8'.repeat(64);
const PROFILE = { expectedInstanceId: '00000000-0000-4000-8000-000000000000' };
const ASSISTANT = `${agentId('Assistant')}@${principalCid}`;
const row = (name: string, extra: Record<string, unknown> = {}) =>
  ({ id: agentId(name), name, address: `${agentId(name)}@${principalCid}`, type: 'agent', principal: 'default', principalCid, exposed: true, temporary: false, temp: null, session: null, ...extra });
/** The record Fleet writes when it creates its Assistant on this daemon. */
const saveAssistant = () => {
  const dir = join(home, '.ours-fleet', 'private-ours', binderKey(PROFILE.expectedInstanceId, 'Assistant'));
  mkdirSync(dir, { recursive: true });
  saveAddress(dir, PROFILE.expectedInstanceId, 'Assistant', ASSISTANT);
};
const CLAUDE_1 = '11111111-1111-4111-8111-111111111111', CLAUDE_2 = '22222222-2222-4222-8222-222222222222';
const CODEX = '33333333-3333-4333-8333-333333333333', MANAGED = '99999999-9999-4999-8999-999999999999';
const update = { kind: 'update', title: 'Build finished', body: 'All green.' };

let home: string, oldHome: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'native-mcp-'));
  oldHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = home;
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

/** A registry whose fake Ours daemon binds each session to its kept identity. */
function fixture() {
  const bound = new Map<string, any>();
  const managed = new Set([MANAGED]);
  /** Set to hold the next identity lookups (the daemon's response) until released. */
  const hold: { gate?: Promise<void>; entered?: () => void; closed?: () => void } = {};
  const events: string[] = [];
  /** The selected daemon's identity inventory, and the profiles each connection was opened with. */
  const inventory: any[] = [], profiles: unknown[] = [];
  const connect = async (profile: unknown, session: string) => (profiles.push(profile), {
    listIdentities: async () => [...[...bound.values()].map(value => row(value.name)), ...inventory],
    currentIdentity: async () => {
      if (hold.gate) { hold.entered?.(); await hold.gate; }
      const value = bound.get(session); if (!value) throw Object.assign(Error('not bound'), { code: 'NOT_BOUND' }); return value;
    },
    ensureSessionIdentity: async ({ sessionHandle, persistent }: { sessionHandle: string; persistent: boolean }) => {
      expect(persistent).toBe(true);
      const name = 'session-' + sessionHandle.slice(2, 26);
      const value = { name, type: 'agent', principal: 'default', principalCid, address: `${agentId(name)}@${principalCid}`, temporary: false };
      bound.set(session, value); return value;
    },
    readNotificationPage: async () => ({ events: [], cursor: 0 }),
    close: async () => { hold.closed?.(); },
  } as any);
  const registry = new NativeParticipation(PROFILE as any,
    join(home, '.ours-fleet', 'native-participation'), connect, { add: async () => {}, remove: async () => {} } as any, () => managed,
    async (_profile, session) => { events.push(`owner-released statuses=${listAllStatuses().length}`); bound.delete(session); });
  return { registry, bound, managed, hold, events, inventory, profiles };
}

async function connectAs(registry: NativeParticipation, env: NodeJS.ProcessEnv) {
  const server = createNativeFleetMcpServer(registry, { OURS_NATIVE_ACTIVATION: env.CLAUDE_CODE_SESSION_ID, ...env });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await server.connect(a); await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
    client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }) as Promise<any>;
  return { client, call, close: async () => { await client.close(); await server.close(); } };
}
const err = (response: any) => { expect(response.isError).toBe(true); return JSON.parse(response.content[0].text).error; };

describe('native participant Fleet MCP', () => {
  it('exposes status and coordinator tools with default instructions matching them', async () => {
    const { registry } = fixture();
    const mcp = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    try {
      expect((await mcp.client.listTools()).tools.map(t => t.name).sort()).toEqual([...STATUS_TOOL_NAMES, 'fleet_assistant'].sort());
      expect(mcp.client.getInstructions()).toBe(NATIVE_FLEET_INSTRUCTIONS);
      const publish = (await mcp.client.listTools()).tools.find(t => t.name === 'fleet_status_publish')!;
      expect(publish.description).toContain('only when the user asks');
      expect(publish.description).not.toContain('Use it by default');
      expect(NATIVE_FLEET_INSTRUCTIONS).toContain('only when the user asks');
      for (const tool of ['fleet_status_publish', 'fleet_assistant', 'send_message']) expect(NATIVE_FLEET_INSTRUCTIONS).toContain(tool);
      expect(NATIVE_FLEET_INSTRUCTIONS).toMatch(/Never use\s+another agent's endpoint/);
    } finally { await mcp.close(); }
  });

  it('attributes each status to the calling session\'s own participant across concurrent Claude and Codex sessions', async () => {
    const { registry, bound } = fixture();
    await registry.authorize('/private/codex.sock');
    for (const [harness, id] of [['claude', CLAUDE_1], ['claude', CLAUDE_2], ['codex', CODEX]] as const)
      expect(await registry.start(harness, id, harness === 'codex' ? async () => true : undefined, harness === 'claude' ? id : undefined)).toBe(true);
    const one = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    const two = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_2 });
    // Codex shares one MCP process across threads and names the calling thread in request _meta; it wins over env.
    const codex = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    try {
      const [a, b, c] = await Promise.all([one.call('fleet_status_publish', update), two.call('fleet_status_publish', update),
        codex.call('fleet_status_publish', update, { threadId: CODEX })]);
      for (const [response, session] of [[a, CLAUDE_1], [b, CLAUDE_2], [c, CODEX]] as const) {
        expect(response.isError).toBeFalsy();
        const { address, name } = bound.get(session);
        const author = response.structuredContent.status.author;
        expect(author).toEqual({ identity_cid: address, role: name, display_name: name });
        expect(author.identity_cid).not.toBe(OTHER_AGENT);
        expect(findStatus(response.structuredContent.status.status_id)?.author.identity_cid).toBe(address);
      }
      expect(bound.get(CODEX).name).toMatch(/^session-/);
    } finally { await one.close(); await two.close(); await codex.close(); }
  });

  it('replays a request_key without a duplicate and refuses another session\'s statuses and caller-supplied authors', async () => {
    const { registry } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1); await registry.start('claude', CLAUDE_2, undefined, CLAUDE_2);
    const one = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    const two = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_2 });
    try {
      const question = { kind: 'question', title: 'Pick', body: 'Which?', interaction: { mode: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, request_key: 'q1' };
      const first = (await one.call('fleet_status_publish', question)).structuredContent;
      const again = (await one.call('fleet_status_publish', question)).structuredContent;
      expect(again).toMatchObject({ replayed: true, status: { status_id: first.status.status_id } });
      expect(listAllStatuses()).toHaveLength(1);
      const id = first.status.status_id;
      expect(err(await two.call('fleet_status_get', { status_id: id }))).toBe('forbidden');
      expect(err(await two.call('fleet_status_close', { status_id: id, reason: 'mine now' }))).toBe('forbidden');
      expect(err(await two.call('fleet_status_publish', { ...question, request_key: 'q2', supersedes: id }))).toBe('forbidden');
      expect(err(await one.call('fleet_status_publish', { ...update, author: OTHER_AGENT }))).toBe('invalid_request');
      expect(err(await one.call('fleet_status_publish', { ...update, attachment_ids: ['11111111-1111-4111-8111-111111111111'] }))).toBe('invalid_request');
      expect(findStatus(id)?.state).toBe('active');
      expect(listAllStatuses()).toHaveLength(1);
      expect((await one.call('fleet_status_get', { status_id: id })).structuredContent.status.status_id).toBe(id);
    } finally { await one.close(); await two.close(); }
  });

  it('refuses without any side effect for unjoined, managed, rebound, revoked and unidentifiable sessions', async () => {
    const { registry, bound, inventory } = fixture();
    inventory.push(row('Assistant')); // present, so every refusal below is about the caller
    const expectRefused = async (env: NodeJS.ProcessEnv, meta?: Record<string, unknown>) => {
      const mcp = await connectAs(registry, env);
      try {
        expect(err(await mcp.call('fleet_status_publish', update, meta))).toBe('forbidden');
        expect(err(await mcp.call('fleet_assistant', {}, meta))).toBe('forbidden');
      } finally { await mcp.close(); }
      expect(listAllStatuses()).toEqual([]);
    };
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_1 }); // not enabled
    await registry.authorize();
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_1 }); // enabled but not joined
    await expectRefused({}); // not in a native session at all
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_1 }, { threadId: 'not-a-thread' }); // malformed host metadata
    // A managed agent's own session never acts as a participant, even with an earlier registration on disk.
    await expectRefused({ CLAUDE_CODE_SESSION_ID: MANAGED });
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    // The session's Ours MCP now reports a different identity: refuse, never fall back.
    const original = bound.get(CLAUDE_1);
    bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT });
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    bound.set(CLAUDE_1, { ...original, principal: 'other' });
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    bound.set(CLAUDE_1, original);
    await registry.leave('claude', CLAUDE_1);
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_1 }); // withdrawn
    await registry.authorize().catch(() => {});
    await registry.start('claude', CLAUDE_2, undefined, CLAUDE_2);
    await registry.disable();
    await expectRefused({ CLAUDE_CODE_SESSION_ID: CLAUDE_2 }); // grant revoked
  });

  it('finds the host Assistant by its saved address, whatever it is called', async () => {
    const { registry, inventory, profiles } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    expect(readdirSync(join(home, '.ours-fleet', 'native-participation'), { recursive: true }).map(String)
      .some(file => file.endsWith('coordinator.json'))).toBe(false);
    const mcp = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    try {
      // Absent: a clear error, nothing invented, and no setup advice.
      const absent = await mcp.call('fleet_assistant');
      expect(err(absent)).toBe('assistant_absent');
      expect(absent.content[0].text).not.toMatch(/participation coordinator|configure/i);
      // An agent that is merely called Assistant never qualifies, saved record or not.
      inventory.push(row('Other', { name: 'Assistant' }));
      expect(err(await mcp.call('fleet_assistant'))).toBe('assistant_absent');
      saveAssistant();
      expect(err(await mcp.call('fleet_assistant'))).toBe('assistant_absent');
      // The saved address in the session's own principal is found, also after a rename.
      inventory.push(row('Assistant', { name: 'Ada' }));
      const found = (await mcp.call('fleet_assistant')).structuredContent;
      const me = registry.list()[0];
      expect(found).toMatchObject({ assistant: { name: 'Ada', address: ASSISTANT }, you: { name: me.name, address: me.cid, harness: 'claude' } });
      expect(found.assistant.address.split('@')[1]).toBe(me.cid.split('@')[1]);
      expect(found.contact).toContain(ASSISTANT);
      // Every lookup went to the registry's selected host profile.
      expect(profiles.length).toBeGreaterThan(0);
      for (const profile of profiles) expect(profile).toBe(registry['profile']);
    } finally { await mcp.close(); }
    // A session that is not a verified participant learns nothing.
    const other = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_2 });
    try { expect(err(await other.call('fleet_assistant'))).toBe('forbidden'); } finally { await other.close(); }
  });

  it('tells a joined Claude session about the host Assistant with its identity', async () => {
    const { registry, inventory } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    inventory.push(row('Assistant'));
    saveAssistant();
    const notice = await registry.identityNotice(CLAUDE_1, CLAUDE_1);
    expect(notice).toContain(`The host Assistant is "Assistant" (${ASSISTANT})`);
    expect(notice).not.toMatch(/coordinator/i);
  });

  it('never commits a status across a withdrawal or rebind that races the daemon identity check', async () => {
    const { registry, bound, hold, events } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    const mcp = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    try {
      // Withdrawal requested while the daemon's identity response is outstanding: it cannot complete underneath the
      // call. Either the status is committed first and the withdrawal follows, or the call is refused with nothing.
      let release!: () => void;
      hold.gate = new Promise(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { hold.entered = resolve; });
      const publishing = mcp.call('fleet_status_publish', update);
      await entered;
      let left = false;
      const leaving = registry.leave('claude', CLAUDE_1).then(() => { left = true; });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(left).toBe(false);
      expect(bound.has(CLAUDE_1)).toBe(true);
      hold.gate = undefined; release();
      const response = await publishing; await leaving;
      if (response.isError) {
        expect(err(response)).toBe('forbidden');
        expect(listAllStatuses()).toEqual([]);
      } else {
        expect(events).toEqual(['owner-released statuses=1']); // committed while still joined, withdrawn afterwards
      }
      // Once withdrawn, nothing more can be committed.
      expect(err(await mcp.call('fleet_status_publish', { ...update, request_key: 'after' }))).toBe('forbidden');
      expect(listAllStatuses().filter(status => status.request_key === 'after')).toEqual([]);
    } finally { await mcp.close(); }

    // A rebind that happens between the binding lookup and the commit is caught at the commit: nothing is written.
    await registry.start('claude', CLAUDE_2, undefined, CLAUDE_2);
    const two = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_2 });
    try {
      const before = listAllStatuses().length;
      let lookups = 0;
      const original = bound.get(CLAUDE_2);
      hold.entered = () => { if (++lookups === 2) bound.set(CLAUDE_2, { ...original, address: OTHER_AGENT }); };
      hold.gate = Promise.resolve();
      expect(err(await two.call('fleet_status_publish', { ...update, request_key: 'rebind' }))).toBe('forbidden');
      expect(lookups).toBe(2);
      expect(listAllStatuses()).toHaveLength(before);
    } finally { hold.gate = undefined; hold.entered = undefined; await two.close(); }
  });

  it('commits right after the final live identity check, before any asynchronous cleanup', async () => {
    const { registry, bound, hold } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    const original = bound.get(CLAUDE_1);
    const mcp = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    try {
      // The binding changes while the commit-phase connection is being closed: the status was already committed while
      // the participant's identity was live-bound, so it is correctly attributed.
      const seen: number[] = [];
      let closes = 0;
      hold.closed = () => { seen.push(listAllStatuses().length); if (++closes === 2) bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT }); };
      const response = await mcp.call('fleet_status_publish', { ...update, request_key: 'close-order' });
      expect(response.isError).toBeFalsy();
      expect(seen).toEqual([0, 1]); // resolver close, then commit-phase close after the write
      // A change during the resolver-phase cleanup is seen by the commit's own live check: nothing is written.
      bound.set(CLAUDE_1, original); closes = 0; seen.length = 0;
      hold.closed = () => { seen.push(listAllStatuses().length); if (++closes === 1) bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT }); };
      expect(err(await mcp.call('fleet_status_publish', { ...update, request_key: 'close-order-2' }))).toBe('forbidden');
      expect(listAllStatuses()).toHaveLength(1);
    } finally { hold.closed = undefined; await mcp.close(); }
  });

  it('keeps a queued Claude answer unclaimed when the session is rebound before the plugin hand-off', async () => {
    const { registry, bound, hold } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    const me = registry.list()[0];
    const bridgeDir = mkdtempSync(join(home, 'bridge-'));
    const transcript = join(bridgeDir, `${CLAUDE_1}.jsonl`);
    writeFileSync(transcript, '');
    // The production pieces: Claude file bridge with the live hand-off check the bridge command installs.
    const handoff = claudeHandoff(registry, CLAUDE_1, me.cid);
    const claude = new NativeClaudeConversation(join(bridgeDir, 'bridge'), CLAUDE_1, () => {}, bridgeDir, handoff);
    const state = { transcriptPath: transcript, lastMessageId: null, status: 'idle' as const, ready: true, correlations: {}, finished: [] } as any;
    await claude.pulse(state);
    const locator = registry.participant(me.name)!;
    const conversation = new NativeConversation({ id: me.name, cid: me.cid, harness: 'claude', directory: mkdtempSync(join(home, 'conv-')),
      connected: () => true, native: claude, identityFence: nativeIdentityFence(registry, locator.harness, locator.nativeId) });
    try {
      await conversation.submitPromptV2({ commandId: 'answer-1', text: 'Owner answer', actorBrowserSession: 'b', source: 'owner_admin_console', expectedIdentityCid: me.cid });
      // Rebound after queueing, before the plugin picks it up: not handed off, and still pending.
      const original = bound.get(CLAUDE_1);
      bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT });
      expect((await claude.pulse(state)).command).toBeUndefined();
      expect((await claude.pulse(state)).command).toBeUndefined();
      // Rebound while the hand-off verification's connection is being cleaned up: the claim already happened inside the
      // verified commit (before cleanup), so the hand-off is attributed to the identity that was live when it was claimed.
      bound.set(CLAUDE_1, original);
      const seen: string[] = [];
      hold.closed = () => {
        const queued = readdirSync(join(bridgeDir, 'bridge')).filter(name => name.startsWith('input-'))
          .map(name => JSON.parse(readFileSync(join(bridgeDir, 'bridge', name), 'utf8')).claimed === true);
        seen.push(`claimed=${queued.every(Boolean)}`);
        bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT });
      };
      expect((await claude.pulse(state)).command).toMatchObject({ text: 'Owner answer' });
      expect(seen).toEqual(['claimed=true']);
      hold.closed = undefined;
      // Now rebound: a second queued answer is not handed off.
      bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT });
      await claude.submit('second answer', 'client-2');
      expect((await claude.pulse(state)).command).toBeUndefined();
      bound.set(CLAUDE_1, original);
      expect((await claude.pulse(state)).command).toMatchObject({ text: 'second answer' });
      expect((await claude.pulse(state)).command).toBeUndefined();
    } finally { conversation.close(); }
  });

  it('delivers an Owner answer only while the native conversation is live-bound to the question\'s author', async () => {
    const { registry, bound } = fixture();
    await registry.authorize();
    await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1);
    const mcp = await connectAs(registry, { CLAUDE_CODE_SESSION_ID: CLAUDE_1 });
    const question = (key: string) => ({ kind: 'question', title: `Pick ${key}`, body: 'Which?', request_key: key,
      interaction: { mode: 'single', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] } });
    const first = (await mcp.call('fleet_status_publish', question('one'))).structuredContent.status;
    const second = (await mcp.call('fleet_status_publish', question('two'))).structuredContent.status;
    await mcp.close();
    const me = registry.list()[0];
    const locator = registry.participant(me.name)!;
    const directory = mkdtempSync(join(home, 'conv-'));
    const sent: Array<{ text: string; statusId?: string }> = [];
    const native = {
      read: async () => ({ status: 'idle' as const, queued: [], messages: [], feedReplies: true }),
      submit: async (text: string, _clientId: string, feedReply?: { origin: { statusId: string } }) =>
        { sent.push({ text, statusId: feedReply?.origin.statusId }); },
    };
    // One conversation instance for the whole test, with the production fence; its recorded CID never changes.
    const conversation = new NativeConversation({ id: me.name, cid: me.cid, harness: 'claude', directory, connected: () => true, native,
      identityFence: nativeIdentityFence(registry, locator.harness, locator.nativeId) });
    const conversations = new NativeConversations();
    (conversations as any).registry = registry;
    let managedRole: any;
    const port = deliveryPort({
      repository: { get: async (id: string) => id === managedRole?.id ? managedRole : undefined, stateDir: () => undefined } as any,
      session: async () => conversation as any,
      nativeParticipantCid: name => conversations.verifiedCid(name),
    });
    const answers = new StatusAnswerService(port);
    try {
      expect((await conversation.describe()).features).toContain('identity_bound_prompts');
      const answered = await answers.answer(first.status_id, { expectedRevision: first.revision, submissionId: 'submission-1', selection: ['a'] }, 'browser');
      expect(answered.answer?.delivery).toMatchObject({ state: 'delivered' });
      expect(sent).toEqual([{ text: expect.stringContaining(first.status_id), statusId: first.status_id }]);
      await answers.retry(first.status_id, 'browser');
      expect(sent).toHaveLength(1);

      // The session is rebound to another identity while its registry row and conversation stay as they were.
      const original = bound.get(CLAUDE_1);
      bound.set(CLAUDE_1, { ...original, address: OTHER_AGENT });
      expect(registry.list()[0].cid).toBe(me.cid);
      expect(await conversations.verifiedCid(me.name)).toBeUndefined();
      const refused = await answers.answer(second.status_id, { expectedRevision: second.revision, submissionId: 'submission-2', selection: ['b'] }, 'browser');
      expect(refused.answer?.delivery.state).toBe('not_delivered');
      // Even a caller that skips the CID lookup cannot admit: the conversation's own fence checks the live binding.
      await expect(conversation.submitPromptV2({ commandId: 'direct-1', text: 't', actorBrowserSession: 'b', source: 'owner_admin_console', expectedIdentityCid: me.cid }))
        .rejects.toThrow(/identity_mismatch/);
      expect(sent).toHaveLength(1);

      // Restored binding: the Owner's Try again delivers once.
      bound.set(CLAUDE_1, original);
      expect((await answers.retry(second.status_id, 'browser')).answer?.delivery.state).toBe('delivered');
      expect(sent.map(prompt => prompt.statusId)).toEqual([first.status_id, second.status_id]);

      // A conversation without a live fence never claims identity-bound admission.
      const unfenced = new NativeConversation({ id: me.name, cid: me.cid, harness: 'claude', directory: mkdtempSync(join(home, 'conv-')), connected: () => true, native });
      expect((await unfenced.describe()).features).not.toContain('identity_bound_prompts');
      await expect(unfenced.submitPromptV2({ commandId: 'x', text: 't', actorBrowserSession: 'b', source: 'owner_admin_console', expectedIdentityCid: me.cid }))
        .rejects.toMatchObject({ code: 'capability_unavailable' });
      unfenced.close();
      expect(sent).toHaveLength(2);

      // A managed role reusing the participant's name never receives it.
      managedRole = { id: me.name };
      expect(await port.identityCid(me.name)).toBeUndefined();
    } finally { conversation.close(); }
  });

  it('resolves a joined session as a Telegram target from the registry\'s own address (producer to resolver)', async () => {
    const { registry, bound } = fixture();
    await registry.authorize();
    expect(await registry.start('claude', CLAUDE_1, undefined, CLAUDE_1)).toBe(true);
    const me = registry.list()[0];
    const original = bound.get(CLAUDE_1), { name, address } = original;
    // The producer's actual representation, written by the real join: the full Ours address, never a bare CID.
    expect(me.cid).toBe(address);
    expect(me.cid).toBe(`${agentId(name)}@${principalCid}`);
    expect(me.cid).not.toMatch(/^[A-Fa-f0-9]{64}$/);
    // The production consumer chain: NativeConversations.verifiedCid over that registry, then the Telegram resolver.
    const conversations = new NativeConversations();
    (conversations as any).registry = registry;
    const resolve = telegramTargetResolver(conversations, () => { throw Error('not an agent target'); });
    const expected = { kind: 'session', id: me.name, peerAgentId: agentId(name), peerCid: principalCid.toUpperCase(), label: me.title || 'Claude Code session' };
    expect(await resolve({ kind: 'session', id: me.name })).toEqual(expected);

    // The daemon reports the same address with an upper-case Principal CID: still the same participant.
    bound.set(CLAUDE_1, { ...original, address: `${agentId(name)}@${principalCid.toUpperCase()}` });
    expect(await resolve({ kind: 'session', id: me.name })).toEqual(expected);

    // Rebound to another identity while the registry row stays: retryable refusal, never the recorded or another CID.
    bound.set(CLAUDE_1, { ...original, address: agentId('another-agent') + '@' + '8'.repeat(64) });
    await expect(resolve({ kind: 'session', id: me.name })).rejects.toMatchObject({ code: 'capability_unavailable' });
    bound.delete(CLAUDE_1);
    await expect(resolve({ kind: 'session', id: me.name })).rejects.toMatchObject({ code: 'capability_unavailable' });
    bound.set(CLAUDE_1, original);
    expect(await resolve({ kind: 'session', id: me.name })).toEqual(expected);

    // Not taking part: a saved session id must be resumed first; any other name is unknown.
    await expect(resolve({ kind: 'session', id: CLAUDE_2 })).rejects.toMatchObject({ code: 'prerequisite_unavailable' });
    await expect(resolve({ kind: 'session', id: 'session-not-here' })).rejects.toMatchObject({ code: 'role_not_found' });
  });
});
