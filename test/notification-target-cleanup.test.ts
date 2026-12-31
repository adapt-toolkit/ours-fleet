import { expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  retireNotificationTarget, drainNotificationTargetCleanup, hasPendingNotificationTargetCleanup,
} from '../src/notifications/target-cleanup.js';

const config = {origin: 'http://127.0.0.1:1/notifications', token: 'fixture-producer'};
const target = {kind: 'agent' as const, agentId: 'deleted-agent'};
const directory = () => {
  mkdirSync('.test-artifacts', {recursive:true});
  return mkdtempSync(join('.test-artifacts','target-cleanup-'));
};

it('retains a removal marker until the local outbox is retired, without contacting the inbox', async () => {
  const dir = directory();
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected network request'));
  try {
    await retireNotificationTarget(target, config, dir);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]),'utf8'))).toEqual({target});
    await drainNotificationTargetCleanup(async () => { throw Error('local outbox busy'); }, dir);
    expect(hasPendingNotificationTargetCleanup(dir)).toBe(true);
    const retire = vi.fn(async () => {});
    await drainNotificationTargetCleanup(retire, dir);
    expect(retire).toHaveBeenCalledWith(target);
    expect(readdirSync(dir)).toHaveLength(0);
    expect(request).not.toHaveBeenCalled();
  } finally { request.mockRestore(); }
});

it('treats a pre-upgrade deletion retry as local retirement even behind obsolete and malformed rows', async () => {
  const dir = directory();
  const urls = Array.from({length: 33}, (_, i) => ({url: '/fleet/chats?chat=old-' + i}));
  const obsolete = [null, {}, ...urls, {target: {...target, agentId: '../other'}}, {target, extra: true}];
  for (const [i, value] of obsolete.entries())
    writeFileSync(join(dir,i.toString(16).padStart(64,'0')+'.json'),JSON.stringify(value));
  writeFileSync(join(dir, 'f'.repeat(64)+'.json'), JSON.stringify({target}));
  const retire = vi.fn(async () => {});
  await drainNotificationTargetCleanup(retire, dir);
  expect(retire).toHaveBeenCalledTimes(1);
  expect(retire).toHaveBeenCalledWith(target);
  expect(readdirSync(dir)).toHaveLength(obsolete.length);
  expect(hasPendingNotificationTargetCleanup(dir)).toBe(false);
});
