import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ArtifactStore, artifactDirectory } from '../src/file-delivery/store.js';
import { ConversationEventStore } from '../src/session/conversation-store.js';
import { statusToolBinding } from '../src/agent-ours/service.js';
import { publishStatus } from '../src/statuses/status-store.js';
import { buildWebServer } from '../src/web/server.js';
import { WebAuth } from '../src/web/auth.js';
import { TrustedDeviceStore } from '../src/web/device-store.js';

// A status keeps its files: they come from the agent's own delivered conversation files, and are served
// for as long as the status lists them, also after the agent's session is replaced.
const linuxIt = it.skipIf(process.platform !== 'linux');
const CID = 'A'.repeat(64);
const binding = { sessionGeneration: 'g', acpSessionId: 'actual', turnId: 't' };
const signal = () => new AbortController().signal;
let previous: string | undefined, root: string, stateDir: string;
beforeEach(() => {
  previous = process.env.OURS_FLEET_HOME;
  root = mkdtempSync(join(tmpdir(), 'status-attachments-'));
  process.env.OURS_FLEET_HOME = root;
  mkdirSync(join(root, '.ours-fleet'), { recursive: true });
  stateDir = join(root, 'role');
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, '.session-id'), randomUUID());
});
afterEach(() => {
  if (previous === undefined) delete process.env.OURS_FLEET_HOME; else process.env.OURS_FLEET_HOME = previous;
  rmSync(root, { recursive: true, force: true });
});

async function deliver(name: string, mime: string, bytes: string, published = true) {
  const file = await new ArtifactStore(stateDir).copy({ size: Buffer.byteLength(bytes), body: new Blob([bytes]).stream(), close: async () => {} }, name, mime, binding, signal());
  if (published) {
    const conversation = new ConversationEventStore(join(stateDir, '.conversation'), { roleId: 'helper' });
    conversation.append({ kind: 'file.attached', source: 'agent', ...binding, payload: { attachment: file } });
    conversation.close();
  }
  return file;
}

async function owner() {
  const boundary = { origin: 'http://127.0.0.1:49274', host: '127.0.0.1:49274' };
  mkdirSync(join(root, 'auth'), { recursive: true });
  const auth = new WebAuth(boundary.origin, boundary.host, Date.now, new TrustedDeviceStore(join(root, 'auth')));
  const server = await buildWebServer({} as any, boundary, { auth });
  const exchange = await server.app.inject({ method: 'POST', url: '/api/v1/auth/exchange', headers: { host: boundary.host, origin: boundary.origin, authorization: `Bootstrap ${server.auth.bootstrapSecret}` } });
  const cookie = ([] as string[]).concat(exchange.headers['set-cookie'] ?? []).map(v => v.split(';')[0]).join('; ');
  const headers = { host: boundary.host, origin: boundary.origin, cookie };
  return {
    get: (url: string, signedIn = true) => server.app.inject({ method: 'GET', url, headers: signedIn ? headers : { host: boundary.host, origin: boundary.origin } }),
    close: () => server.app.close(),
  };
}

describe('status attachments', () => {
  linuxIt('resolve only files the agent actually sent in its conversation', async () => {
    const sent = await deliver('photo.jpg', 'image/jpeg', 'jpeg-bytes');
    const unpublished = await deliver('draft.md', 'text/markdown', '# draft', false);
    const resolve = statusToolBinding({ name: 'helper' } as any, stateDir, CID).attachment;
    expect(await resolve(sent.id)).toEqual({ id: sent.id, name: 'photo.jpg', media_type: 'image/jpeg', size: 10, sha256: sent.sha256 });
    await expect(resolve(unpublished.id)).rejects.toThrow('ARTIFACT_NOT_PUBLISHED');
    await expect(resolve(randomUUID())).rejects.toThrow();
  });

  linuxIt('are served while the status lists them, also after the session is replaced, and never otherwise', async () => {
    const photo = await deliver('photo.jpg', 'image/jpeg', 'jpeg-bytes');
    const other = await deliver('other.txt', 'text/plain', 'not attached');
    const resolve = statusToolBinding({ name: 'helper' } as any, stateDir, CID).attachment;
    const status = publishStatus({ identityCid: CID, role: 'helper' }, { kind: 'update', title: 'Look', body: '', attachments: [await resolve(photo.id)] }).status;
    const web = await owner();
    try {
      const url = `/api/v1/statuses/${status.status_id}/attachments/${photo.id}`;
      const read = await web.get(url);
      expect(read.statusCode).toBe(200);
      expect(read.body).toBe('jpeg-bytes');
      expect(read.headers['content-type']).toBe('application/octet-stream');
      expect(read.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(read.headers['x-content-type-options']).toBe('nosniff');
      expect(String(read.headers['content-disposition'])).toContain("filename*=UTF-8''photo.jpg");
      expect((await web.get(url, false)).statusCode).toBe(401);
      // A file the status does not list, and an unknown status, are not served through it.
      expect((await web.get(`/api/v1/statuses/${status.status_id}/attachments/${other.id}`)).statusCode).toBe(404);
      expect((await web.get(`/api/v1/statuses/st_missing/attachments/${photo.id}`)).statusCode).toBe(404);

      // A fresh session changes the incarnation: the role's current store no longer holds the file,
      // but the status still serves it.
      const before = artifactDirectory(stateDir);
      writeFileSync(join(stateDir, '.session-id'), randomUUID());
      expect(artifactDirectory(stateDir)).not.toBe(before);
      const after = await web.get(url);
      expect(after.statusCode).toBe(200);
      expect(after.body).toBe('jpeg-bytes');

      // Changed or removed bytes are never served.
      chmodSync(join(before, `${photo.id}.data`), 0o600);
      writeFileSync(join(before, `${photo.id}.data`), 'tampered!!');
      expect((await web.get(url)).statusCode).toBe(404);
      unlinkSync(join(before, `${photo.id}.data`));
      expect((await web.get(url)).statusCode).toBe(404);
    } finally { await web.close(); }
  });

  linuxIt('a superseding question serves its own attachments, and the replaced one keeps its own', async () => {
    const first = await deliver('a.png', 'image/png', 'png-a');
    const second = await deliver('b.png', 'image/png', 'png-b');
    const resolve = statusToolBinding({ name: 'helper' } as any, stateDir, CID).attachment;
    const who = { identityCid: CID, role: 'helper' };
    const ask = { kind: 'question', body: '', interaction: { mode: 'text' } };
    const v1 = publishStatus(who, { ...ask, title: 'Which?', attachments: [await resolve(first.id)] }).status;
    const v2 = publishStatus(who, { ...ask, title: 'Which one now?', supersedes: v1.status_id, attachments: [await resolve(second.id)] }).status;
    const web = await owner();
    try {
      expect((await web.get(`/api/v1/statuses/${v2.status_id}/attachments/${second.id}`)).body).toBe('png-b');
      expect((await web.get(`/api/v1/statuses/${v2.status_id}/attachments/${first.id}`)).statusCode).toBe(404);
      expect((await web.get(`/api/v1/statuses/${v1.status_id}/attachments/${first.id}`)).body).toBe('png-a');
    } finally { await web.close(); }
  });
});
