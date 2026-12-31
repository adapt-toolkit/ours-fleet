import { expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { provision } from '../agent-chat-fixture.js';
import { buildWebServer } from '../../src/web/server.js';
import { writeMember, memberPath } from '../../src/supervisor/catalog.js';
import { publishFleetResourceCommit } from '../../src/application/resource-observer.js';
it('sends an opaque change on source removal without opening any contact or message', async () => {
  const { home, first } = await provision();
  const browser = { id: 'browser', absoluteExpiresAt: Date.now() + 60000 };
  const auth = {
    shutdown() {},
    validateBoundary() {},
    authenticate() {
      return browser;
    },
    sessionValid() {
      return true;
    },
    bindTransport() {
      return () => {};
    },
  };
  const web = await buildWebServer(
    {
      resourceScope: {
        paths: [home],
        roots: [home],
        watch: () => Object.assign(new EventEmitter(), { close() {} }),
      },
    } as any,
    { origin: 'http://127.0.0.1', host: '127.0.0.1' },
    { auth: auth as any },
  );
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 9000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const address = await web.app.listen({ host: '127.0.0.1', port: 0 });
    reader = (
      await fetch(address + '/api/v1/resource-events', { signal: abort.signal })
    ).body!.getReader();
    let text = '';
    const decoder = new TextDecoder();
    const frames = () =>
      text
        .split('\n\n')
        .filter((block) => block.startsWith('event: resource\n'))
        .map((block) => JSON.parse(block.split('data: ')[1]));
    const until = async (predicate: () => boolean) => {
      while (!predicate()) {
        const next = await reader!.read();
        if (next.done) throw Error('unexpected close');
        text += decoder.decode(next.value, { stream: true });
      }
    };
    await until(() => text.includes('resource-connection'));
    const connection = JSON.parse(text.split('data: ')[1].split('\n')[0]);
    const register = await fetch(address + '/api/v1/resource-subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connectionId: connection.connectionId,
        viewId: 'access',
        subscriptionEpoch: 1,
        descriptor: { viewId: 'access', resource: 'channel-access' },
      }),
    });
    expect(register.status).toBe(200);
    const binding = (await register.json()) as any;
    await until(() => frames().some((frame) => ['ready', 'resync'].includes(frame.kind)));
    expect(frames().some((frame) => frame.kind === 'resync')).toBe(false);

    const revisions = () =>
      frames()
        .filter((f) => f.kind === 'snapshot')
        .map((f) => f.payload);
    const initial = revisions()[0];
    expect(initial).toEqual({ revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const index = (await (await fetch(address + '/api/v1/channels/sources')).json()) as {
      accessRevision: string;
    };
    expect(index.accessRevision).toBe(initial.revision);
    const baseline = async () =>
      fetch(address + '/api/v1/channel-access', {
        headers: {
          'X-Resource-Connection': connection.connectionId,
          'X-Resource-View': 'access',
          'X-Resource-Epoch': '1',
          'X-Resource-Baseline': binding.baselineId,
        },
      });
    expect(await (await baseline()).json()).toEqual(initial);
    writeMember({ ...first.member, desired: 'stopped' });
    publishFleetResourceCommit(memberPath(first.member.key));
    await until(() => revisions().length > 1);
    expect(revisions().at(-1)).not.toEqual(initial);
    expect((await baseline()).status).toBe(409);
    expect(text).not.toMatch(/Analyst|Reader|identity|contacts/);
  } finally {
    clearTimeout(timeout);
    abort.abort();
    await reader?.cancel().catch(() => {});
    await web.close();
  }
}, 15000);
