import { agentId } from './fixtures/agent-id.mjs';
import { expect, afterEach, beforeEach, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentDir, stateRoot } from '../src/paths.js';
import { openChat } from '../src/assistant-chat/store.js';
import { activateChat, chatConfig, verifiedChatBinding, type ManagedRuntime } from '../src/assistant-chat/binding.js';
import { publish, registerChatTools } from '../src/assistant-chat/tools.js';
import { publishStatus, editLinked, recordAnswer, findStatus, closeStatus, statusSeen, recoverPersonalCards } from '../src/statuses/status-store.js';
import { StatusAnswerService } from '../src/statuses/status-answers.js';
let home: string, runtime: ManagedRuntime; const cid = agentId('Assistant') + '@' + 'a'.repeat(64);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'zzpc-')); vi.stubEnv('OURS_FLEET_ASSISTANT_CHAT','1');vi.stubEnv('OURS_FLEET_HOME', home);
  const dir = agentDir('Assistant'); mkdirSync(join(dir, '.ours-bridge'), { recursive: true });
  writeFileSync(join(dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid, generation: 2, capability: 'test' }));
  runtime = { role: 'Assistant', dir, cid, generation: 2, capability: 'test', task: false };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
const enable = () => { activateChat(runtime); return { identityCid: cid, role: 'Assistant', personal: verifiedChatBinding(runtime)! }; };
const upd = (k: string) => ({ kind: 'update', title: 'T', body: 'b', request_key: k });
const q = (k: string) => ({ ...upd(k), kind: 'question', interaction: { mode: 'text' } });
const db = () => join(stateRoot(), 'assistant-chat', 'chat.db');
it('A answer while chat index is unavailable', async () => {
  const a = enable(), s = publishStatus(a, q('q1')).status; let sent = 0;
  const svc = new StatusAnswerService({ identityCid: async () => cid, submit: async () => { sent++; return { promptId: 'p' }; } });
  renameSync(db(), db() + '.away');
  const inp = { expectedRevision: 1, submissionId: 'submission1', text: 'yes' };
  let r = 'ok'; try { await svc.answer(s.status_id, inp, 'x'); } catch (e: any) { r = 'THROW ' + e.message; }
  expect(r).toBe('ok');expect(sent).toBe(1);
  renameSync(db() + '.away', db());
  try { const z = await svc.answer(s.status_id, inp, 'x'); r = 'ok ' + z.answer!.delivery.state; } catch (e: any) { r = 'THROW ' + e.message; }
  expect(sent).toBe(1);
});
it('A2 answer while index is locked', () => {
  const a = enable(), s = publishStatus(a, q('q1')).status, hold = openChat(stateRoot());
  hold.db.exec('BEGIN IMMEDIATE');
  try{expect(recordAnswer(s.status_id,{expectedRevision:1,submissionId:'submission1',text:'yes'}).status.answer?.text).toBe('yes')}finally{hold.db.exec('ROLLBACK');hold.close()}

});
it('B/F old unread + read all; cursor 0', () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const a = enable(), sc = a.personal.scope; publish(a.personal, { request_key: 'old', text: 'old' });
  vi.setSystemTime(new Date('2026-12-10T00:00:00Z')); publish(a.personal, { request_key: 'new', text: 'new' });
  const s = openChat(stateRoot());
  expect(s.changes(sc,'0').reset).toBe(true);
  s.seen(sc,[],+s.summary(sc).cursor);expect(s.summary(sc).unread).toBe(0);s.close();
});
it('C restore from backup', () => {
  const a = enable(); publish(a.personal, { request_key: 'm1', text: '1' });
  const s = openChat(stateRoot()); s.backup(join(home, 'b.db')); s.close();
  publish(a.personal, { request_key: 'm2', text: '2' }); publishStatus(a, upd('c1'));
  for (const x of ['', '-wal', '-shm']) rmSync(db() + x, { force: true }); copyFileSync(join(home, 'b.db'), db());
  recoverPersonalCards(cid);
  expect(publish(a.personal,{request_key:'n1',text:'one'}).seq).toBe(4);
});
it('D tool errors', async () => {
  const a = enable(), h: any = {}; registerChatTools({ registerTool: (n: string, _d: unknown, f: unknown) => { h[n] = f; } } as any, () => a.personal, async () => () => {}, async () => { throw Error('x'); });
  const s = publishStatus(a, upd('c1')).status, e = { status_id: s.status_id, title: 'T2', body: 'x' };
  await h.fleet_assistant_edit_card({ ...e, request_key: 'e1', expected_revision: 1 });
  expect((await h.fleet_assistant_edit_card({...e,request_key:'e2',expected_revision:1})).content[0].text).toContain('revision 2');
  expect((await h.fleet_assistant_edit_card({...e,title:'changed',request_key:'e3',expected_revision:2})).content[0].text).toContain('retry after');
});
it('E edits growth', () => {
  const a = enable(), s = publishStatus(a, upd('c1')).status; let t = Date.now(), rev = 1; const f = join(stateRoot(), 'statuses', s.author.identity_cid, s.status_id + '.json');
  for (let i = 0; i < 30; i++) { t += 6000; rev = editLinked(a.personal, { status_id: s.status_id, request_key: 'progress-edit-' + i, expected_revision: rev, title: 'T' + i, body: 'b' }, new Date(t)).revision!; }
  expect(statSync(f).size).toBeLessThan(4096);expect(editLinked(a.personal,{status_id:s.status_id,request_key:'progress-edit-0',expected_revision:1,title:'T0',body:'b'}).revision).toBe(2);
}, 60000);
it('G close hides unseen alert; H cid change; I start without db', () => {
  const a = enable(), s = publishStatus(a, { ...upd('al'), kind: 'alert' }).status;
  closeStatus(a,s.status_id,'done');expect(statusSeen(findStatus(s.status_id)!)).toBe(false);
  const old = chatConfig()!; const c2 = agentId('Assistant') + '@' + 'b'.repeat(64);
  writeFileSync(join(runtime.dir, '.ours-bridge', 'descriptor.json'), JSON.stringify({ cid: c2, generation: 2, capability: 'test' }));
  activateChat({...runtime,cid:c2});expect(readFileSync(join(runtime.dir,'.personal-chat.json'),'utf8')).toContain(old.scope);
  rmSync(db());expect(()=>activateChat({...runtime,cid:c2})).not.toThrow();
});
