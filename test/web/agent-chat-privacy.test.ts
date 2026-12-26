import '../../src/harness/codex.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeV2Fixture } from '../v2-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { WebAuth } from '../../src/web/auth.js';
import { TrustedDeviceStore } from '../../src/web/device-store.js';
import { captureChatPopulation } from '../../src/assistant-chat/population.js';
import { agentDir, defaultConfigPath } from '../../src/paths.js';
import { registerMember } from '../../src/supervisor/catalog.js';
const boundary = { origin: 'http://127.0.0.1:49271', host: '127.0.0.1:49271' };
const marker = 'PRIVATE-AGENT-TRANSCRIPT';
let server: Awaited<ReturnType<typeof buildWebServer>>, home: string;
let headers: Record<string, string>;
const attach = vi.fn(async ({ onClose }: { onClose: () => void }) => {
  onClose();
  return { close() {} };
});
const read = vi.fn(async () => ({ text: marker }));
const request = (url: string, method: 'GET' | 'POST' = 'GET', payload?: any, custom = headers) =>
  server.app.inject({ url: '/api/v1' + url, method, headers: custom, payload });
const add = () => registerMember({ kind: 'permanent', dir: agentDir('A'), name: 'A' });
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'privacy-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  read.mockClear();
  attach.mockClear();
  captureChatPopulation();
  writeV2Fixture(defaultConfigPath(), { roles: { A: { harness: 'codex', session: 'acp' } } });
  const dir = agentDir('A');
  mkdirSync(join(dir, '.conversation'), { recursive: true });
  writeFileSync(
    join(dir, '.conversation', 'events-000001.jsonl'),
    JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      at: '1',
      kind: 'message.replace',
      messageId: '1',
      payload: { role: 'assistant', content: { type: 'text', text: marker } },
    }) + '\n',
  );
  const role = {
    id: 'A',
    lifetime: 'permanent',
    configured: true,
    stateHealth: 'present',
    configuredBackend: 'acp',
    detectedBackend: 'acp',
    compatibility: { compatible: true },
    problems: [],
  };
  const auth = new WebAuth(
    boundary.origin,
    boundary.host,
    Date.now,
    new TrustedDeviceStore(join(home, 'web')),
  );
  server = await buildWebServer(
    {
      repository: { list: async () => [role], get: async () => role, stateDir: () => dir },
      query: {
        list: async () => [{ role, status: {}, capabilities: {} }],
        detail: async () => ({ role, status: {}, capabilities: {} }),
      },
      session: async () => ({
        recentOutput: read,
        readFileReference: read,
        conversationPage: read,
        followConversation: attach,
        describe: async () => ({ features: [] }),
      }),
      logs: { source: () => ({ tail: read }) },
    } as any,
    boundary,
    { auth },
  );
  const exchange = await request('/auth/exchange', 'POST', undefined, {
    ...boundary,
    authorization: 'Bootstrap ' + auth.bootstrapSecret,
  });
  headers = {
    ...boundary,
    cookie: ([] as string[])
      .concat(exchange.headers['set-cookie'] ?? [])
      .map((x) => x.split(';')[0])
      .join('; '),
    'x-csrf-token': exchange.json().csrfToken,
  };
});
afterEach(async () => {
  await server?.close();
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});
it('blocks all legacy sources while a newly created personal agent is pending', async () => {
  await add();
  for (const path of [
    'output',
    'logs',
    'conversation',
    'conversation?search=secret',
    'attachments/old',
    'artifacts/old',
  ]) {
    const reply = await request('/roles/A/' + path);
    expect(reply.statusCode, path).toBe(403);
    expect(reply.body).not.toContain(marker);
  }
  expect((await request('/roles/A/files/read', 'POST', {})).statusCode).toBe(403);
  for (const route of ['model-settings','native-settings','native-commands']) {
    expect((await request('/roles/A/'+route, 'POST', {})).statusCode).toBe(403);
  }
  expect(read).not.toHaveBeenCalled();
  const previews = await request('/previews?ids=A');
  expect(previews.statusCode).toBe(200);
  expect(previews.body).not.toContain(marker);
  expect((await request('/previews?ids=A&activityOnly=true')).body).not.toContain('"at":"1"');
});
it('does not disclose a late legacy output after enrollment', async () => {
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>((ok) => {
    started = ok;
  });
  read.mockImplementationOnce(async () => {
    started();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { text: marker };
  });
  const late = request('/roles/A/output').then((result) => result);
  await wait;
  await add();
  release();
  const result = await late;
  expect(result.statusCode).toBe(403);
  expect(result.body).not.toContain(marker);
});
it('does not change mode for an unauthenticated caller or without owner CSRF', async () => {
  await add();
  const path = '/agents/A/personal/mode';
  const body = { action: 'legacy', confirmPrivateTranscript: true };
  expect((await request(path, 'POST', body, boundary)).statusCode).toBe(401);
  expect(
    (await request(path, 'POST', body, { ...boundary, cookie: headers.cookie })).statusCode,
  ).toBe(403);
  expect((await request('/roles/A/output')).statusCode).toBe(403);
});

it('requires explicit consent and exact revisions and hides a running journal before restart', async () => {
  const { writeMember } = await import('../../src/supervisor/catalog.js');
  const { randomUUID } = await import('node:crypto');
  const { member } = await add();
  // A pre-enrollment member has neither a private scope nor a scoped reply grant.
  const legacy = { ...member, personalScope: undefined, personalText: undefined, generation: randomUUID() };
  expect(() => writeMember({ ...legacy, personalText: true })).toThrow('FLEET_MEMBER_INVALID_RECORD');
  writeMember(legacy);
  const path = '/agents/A/personal/mode';
  const settings = await request(path);
  expect(settings.statusCode).toBe(200);
  const previous = settings.json();
  expect(previous.mode).toBe('legacy');
  expect(previous.restartRequired).toBe(true);
  expect((await request('/roles/A/output')).body).toContain(marker);
  const body = { action: 'enable', revision: previous.revision, instance: previous.instance };
  expect((await request(path, 'POST', body)).statusCode).toBe(409);
  const submit = () => request(path, 'POST', { ...body, acknowledgeRestart: true });
  const answers = await Promise.all([submit(), submit()]);
  expect(answers.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  const updated = answers.find((x) => x.statusCode === 200)!.json();
  expect(updated.mode).toBe('pending');
  const list = await request('/roles');
  expect(list.json().roles[0].agentChat).toEqual({ mode: 'pending' });
  expect(list.body).not.toContain(member.incarnation);
  expect((await request('/roles/A/output')).statusCode).toBe(403);
  const revert = { action: 'legacy', revision: updated.revision, instance: updated.instance };
  expect((await request(path, 'POST', revert)).statusCode).toBe(409);
  expect(
    (await request(path, 'POST', { ...revert, confirmPrivateTranscript: true })).statusCode,
  ).toBe(200);
  expect((await request('/roles/A/output')).body).toContain(marker);
});

it('rechecks access when an old conversation frame resumes after backpressure', async () => {
  const { Writable } = await import('node:stream');
  const { ConversationStreamWriter } = await import('../../src/web/conversation-stream.js');
  const { privateTranscriptBlocked } = await import('../../src/assistant-chat/binding.js');
  const sent: string[] = [];
  let release!: () => void;
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      sent.push(chunk.toString());
      release = callback;
    },
  });
  const closed = vi.fn();
  const writer = new ConversationStreamWriter(output, closed, () => !privateTranscriptBlocked('A'));
  writer.send('ledger', { text: 'Already visible' });
  writer.send('ledger', { text: marker });
  await add();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  expect(sent.join('')).not.toContain(marker);
  expect(closed).toHaveBeenCalled();
  writer.close();
});
it('prevents a verified managed caller from enabling legacy access to private activity', async () => {
  const caller = await import('../../src/fleet-caller.js');
  const { setChatPreference, chatPreference } = await import('../../src/assistant-chat/mode.js');
  const { agentChatSettings, changeChatSettings } =
    await import('../../src/assistant-chat/agent-scope.js');
  await add();
  const initial = agentChatSettings('A'),
    assistant = chatPreference();
  const mock = vi
    .spyOn(caller, 'verifiedFleetCaller')
    .mockReturnValue({ caller: 'A', stateDir: agentDir('A') });
  try {
    expect(() => setChatPreference('legacy', true)).toThrow(/Owner/);
    expect(() =>
      changeChatSettings('A', { ...initial, action: 'legacy', confirmPrivateTranscript: true }),
    ).toThrow(/Owner/);
    expect(chatPreference()).toEqual(assistant);
    expect(agentChatSettings('A')).toEqual(initial);
  } finally {
    mock.mockRestore();
  }
});

it('does not attach legacy voice after chat enrollment during session discovery', async () => {
  read.mockImplementationOnce(async () => {
    await add();
    return { text: marker, snapshot: { sessionGeneration: 'same' } };
  });
  const response = await request('/roles/A/live-presence', 'POST', {
    expectedSessionGeneration: 'same',
  });
  expect(attach).not.toHaveBeenCalled();
  expect(response.statusCode).toBe(403);
});

it('discards a file read started before enrollment including its attachment headers', async () => {
  read.mockImplementationOnce(async () => {
    await add();
    return {
      text: marker,
      name: marker + '.txt',
      data: Buffer.from(marker).toString('base64'),
      size: Buffer.byteLength(marker),
      mime: 'text/plain',
    };
  });
  const reply = await request('/roles/A/files/read', 'POST', {
    path: 'file.txt',
    sourceBackend: 'acp',
    sourceSessionId: 'one',
    expectedSessionGeneration: 'same',
  });
  expect(read).toHaveBeenCalledOnce();
  expect(reply.statusCode).toBe(403);
  expect(reply.body).not.toContain(marker);
  expect(reply.headers['content-disposition']).toBeUndefined();
});
