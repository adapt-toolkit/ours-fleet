import { it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleSessionControlAdapter } from '../src/application/session-control.js';

it.each(['conversationPage', 'conversationTail'] as const)(
  'discards older events if the retained binding changes during %s',
  async (method) => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-lease-'));
    try {
      mkdirSync(join(dir, '.conversation'));
      const marker = join(dir, '.acp-session-id');
      writeFileSync(marker, 'same');
      const events = ['earlier', 'current'].map((sessionGeneration, i) => ({
        schemaVersion: 1,
        seq: i + 1,
        eventId: String(i + 1),
        roleId: 'A',
        at: new Date().toISOString(),
        kind: 'message.chunk',
        sessionGeneration,
        acpSessionId: 'same',
        source: 'agent',
        payload: { content: { type: 'text', text: String(i) } },
      }));
      writeFileSync(
        join(dir, '.conversation/events-000001.jsonl'),
        events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      const live = {
        events: [events[1]],
        snapshot: {
          sessionGeneration: 'current',
          readiness: 'idle',
          queueDepth: 0,
          ledgerBarrier: 2,
          pendingPermissionIds: [],
        },
        hasMore: false,
      };
      let pages = 0;
      const control = new RoleSessionControlAdapter(dir, async (_, request) => {
        if (request.command === 'conversation_page' && ++pages === 2)
          writeFileSync(marker, 'replacement');
        return {
          id: 'x',
          ok: true,
          version: 1,
          result: request.command === 'snapshot' ? { backend: 'acp', sessionId: 'same' } : live,
        };
      });
      const result = await control[method]({});
      expect(result.events.map((event) => event.seq)).toEqual([2]);
      expect(pages).toBeGreaterThan(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.each(['conversationPage', 'conversationTail', 'retry failure'] as const)(
  'changes the binding again during the retry for %s',
  async (method) => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-retry-'));
    try {
      mkdirSync(join(dir, '.conversation'));
      const marker = join(dir, '.acp-session-id');
      writeFileSync(marker, 'first');
      const events = ['first', 'second', 'second'].map((acpSessionId, i) => ({
        schemaVersion: 1,
        seq: i + 1,
        eventId: String(i + 1),
        roleId: 'A',
        at: new Date().toISOString(),
        kind: 'message.chunk',
        sessionGeneration: ['g1', 'old', 'g2'][i],
        acpSessionId,
        source: 'agent',
        payload: { content: { type: 'text', text: String(i) } },
      }));
      writeFileSync(
        join(dir, '.conversation/events-000001.jsonl'),
        events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      );
      let pages = 0;
      const control = new RoleSessionControlAdapter(dir, async (_, request) => {
        if (request.command === 'conversation_page') {
          ++pages;
          if (pages === 2) writeFileSync(marker, 'second');
          if (pages === (method === 'conversationTail' ? 4 : 3)) writeFileSync(marker, 'third');
          if (method === 'retry failure' && pages === 3) throw new Error('retry unavailable');
        }
        const first = pages < 2;
        const live = {
          events: [events[first ? 0 : 2]],
          hasMore: false,
          snapshot: {
            sessionGeneration: first ? 'g1' : 'g2',
            readiness: 'idle',
            queueDepth: 0,
            ledgerBarrier: first ? 1 : 3,
            pendingPermissionIds: [],
          },
        };
        return {
          version: 1,
          id: 'x',
          ok: true,
          result:
            request.command === 'snapshot'
              ? { backend: 'acp', sessionId: first ? 'first' : 'second' }
              : live,
        };
      });
      if (method === 'retry failure') {
        await expect(control.conversationPage({})).rejects.toThrow();
        expect(pages).toBe(3);
      } else {
        const result = await control[method]({});
        expect(result.events.map((event) => event.seq)).toEqual([3]);
        expect(pages).toBe(method === 'conversationPage' ? 3 : 6);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
