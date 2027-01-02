import { describe, expect, it, vi } from 'vitest';
import { agentDir, logsRoot } from '../../src/paths.js';
import { makeFleetBackend } from '../../src/supervisor/fleet.js';
import { StructuredLogService, logLineRedactor, readKnownRoleLog, redactLogLine, redactLogLines } from '../../src/application/log-service.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('per-member structured logs under the shared parent', () => {
  it.each(['linux', 'darwin'] as const)('reads only the requested member file on %s and preserves redaction/limit', async platform => {
    const query = vi.fn(async (command: string, args: string[]) => {
      expect(command).toBe('tail');
      expect(args).toEqual(['-n', '2', join(agentDir('PersonalAssistant'), 'supervisor.log')]);
      return { code: 0, stdout: 'older\nPersonalAssistant own output\ntoken=fixture-private-value\n', stderr: '' };
    });
    const logs = new StructuredLogService(makeFleetBackend(query, platform), query);
    const page = await logs.source('PersonalAssistant').tail(2);
    expect(page.records.map(record => record.text)).toEqual(['PersonalAssistant own output', 'token=[REDACTED]']);
    expect(page.records[1].redactionApplied).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(page)).not.toContain('fixture-private-value');
  });
});

it('redacts quoted and prefixed credentials and keeps bare secrets free of replacement offsets', () => {
  const text = JSON.stringify({ authorization:'Bearer private value', access_token:'private', botToken:'private', capability:'private' });
  expect(redactLogLine(text).text).toBe(JSON.stringify({ authorization:'[REDACTED]', access_token:'[REDACTED]', botToken:'[REDACTED]', capability:'[REDACTED]' }));
  expect(redactLogLine('API_KEY=private ours_1234567890123456').text).toBe('API_KEY=[REDACTED] [REDACTED]');
});

describe('private keys in logs', () => {
  const body = ['CANARY'.repeat(10) + 'AAAA', 'CANARY'.repeat(10) + 'BBBB', 'CANARYshor=='];
  const key = (type: string) => [`-----BEGIN ${type}PRIVATE KEY-----`, ...body, `-----END ${type}PRIVATE KEY-----`];
  const byLine = (lines: string[]) => { const redact = logLineRedactor(); return lines.map(line => redact(line).text); };

  it.each(['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED '])('removes a "%sPRIVATE KEY" block from one text and from single lines', type => {
    expect(redactLogLine(['before', ...key(type), 'after'].join('\n')).text).toBe('before\n[REDACTED]\nafter');
    expect(redactLogLine(JSON.stringify({ file: key(type).join('\n'), exit: 0 })).text).toBe('{"file":"[REDACTED]","exit":0}');
    expect(byLine(['before', ...key(type), 'after'])).toEqual(['before', ...Array(5).fill('[REDACTED]'), 'after']);
  });

  it('removes a block whose beginning or end is missing', () => {
    const [begin, end] = [key('').slice(0, -1), key('').slice(1)];
    for (const part of [begin, end]) {
      expect(redactLogLine(part.join('\n')).text).toBe('[REDACTED]');
      expect(byLine(part).join()).not.toContain('CANARY');
    }
    expect(byLine([...begin, 'agent started: pid 7', 'ready'])).toEqual([...Array(4).fill('[REDACTED]'), 'agent started: pid 7', 'ready']);
  });

  const prefixed = (lines: string[]) => lines.map((line, at) => `Jan 02 08:55:${10 + at} sample app[42]: ${line}`);
  const encrypted = [key('RSA ')[0]!, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-256-CBC,CANARY', '', ...key('RSA ').slice(1)];
  it.each([
    ['a key after a prefix', prefixed(key(''))],
    ['an encrypted key', encrypted],
    ['an encrypted key after a prefix', prefixed(encrypted)],
    ['an encrypted key after a prefix, its blank line trimmed', prefixed(encrypted).map(line => line.trimEnd())],
    ['an encrypted key from its header on', encrypted.slice(2)],
    ['the same after a prefix', prefixed(encrypted.slice(1))],
    ['a key from its middle on, after a prefix', prefixed(key('').slice(1))],
    ['a key from its middle on, after a message', prefixed(['agent: still here', ...Array(8).fill(body[0]!), ...key('').slice(-2)])],
    ['a key with a message in between', [...key('').slice(0, 2), 'agent: still here', body[1]!, key('').at(-1)!]],
    ['a key from its middle on with messages in between', [body[0]!, 'agent: still here', body[1]!, 'agent: and here', body[0]!, key('').at(-1)!]],
  ])('removes %s while following', (_name, lines) => {
    expect(byLine(lines).join('\n')).not.toContain('CANARY');
  });

  it('uses the end of a key for the lines before it when all lines are there', () => {
    for (const lines of [key('').slice(-2), key('').slice(-3), [...key('').slice(0, 2), 'agent: still here', ...key('').slice(-2)]])
      for (const log of [lines, prefixed(lines)]) expect(redactLogLines(log).map(item => item.text).join('\n')).not.toContain('CANARY');
  });

  it('stops suspecting a key some time after the start and after the last of it', () => {
    const notice = Array(200).fill('agent: still here'), line = 'Q'.repeat(64);
    expect(byLine([...notice.slice(1), line])).toEqual([...notice.slice(1), '[REDACTED]']);
    expect(byLine([...notice, line])).toEqual([...notice, line]);
    expect(byLine([line, ...notice, line])).toEqual(['[REDACTED]', ...notice, line]);
  });

  it('looks past messages for the rest of a key that ends on the page, and keeps them', () => {
    const notice = 'agent: still here', hidden = '[REDACTED]';
    for (const wrap of [(lines: string[]) => lines, prefixed]) {
      const log = wrap(['ready', notice, body[0]!, body[1]!, notice, body[2]!, notice, key('').at(-1)!, 'done']);
      expect(redactLogLines(log).map(item => item.text)).toEqual(log.map((line, at) => [2, 3, 5, 7].includes(at) ? hidden : line));
    }
    // A page that is cut at both ends of a key has neither its first nor its last line.
    const cut = prefixed([notice, body[0]!, notice, body[1]!, body[0]!]);
    expect(redactLogLines(cut).map(item => item.text)).toEqual([cut[0], hidden, cut[2], hidden, hidden]);
    // A public key is a boundary: what comes before it belongs to something else.
    const other = ['-----BEGIN PUBLIC KEY-----', 'Q'.repeat(64), '-----END PUBLIC KEY-----'];
    expect(redactLogLines([notice, ...other, body[0]!, key('').at(-1)!]).map(item => item.text)).toEqual([notice, ...other, hidden, hidden]);
  });

  it('hides no ordinary lines after something that only looks like a key', () => {
    const notices = ['ready', 'stopped', 'restarting'];
    expect(byLine(['0'.repeat(40), ...notices])).toEqual(['0'.repeat(40), ...notices]);
    expect(byLine(['Q'.repeat(64), ...notices])).toEqual(['[REDACTED]', ...notices]);
    expect(byLine([key('')[0]!, 'agent: no key here', ...notices])).toEqual(['[REDACTED]', 'agent: no key here', ...notices]);
    expect(redactLogLines(['ready', ...key(''), ...notices]).map(item => item.text)).toEqual(['ready', ...Array(5).fill('[REDACTED]'), ...notices]);
  });

  it('leaves public keys, certificates and ordinary lines alone', () => {
    const lines = ['ready', '-----BEGIN CERTIFICATE-----', 'Q'.repeat(64), '-----END CERTIFICATE-----', '-----BEGIN PUBLIC KEY-----', 'Q'.repeat(64), '-----END PUBLIC KEY-----', 'the PRIVATE KEY is missing', 'done'];
    expect(redactLogLines(lines).map(item => item.text)).toEqual(lines);
    expect(byLine(lines)).toEqual(lines);
    expect(redactLogLine(lines.join('\n'))).toEqual({ text: lines.join('\n'), redactionApplied: false });
  });

  it('reads whole logs without them', async () => {
    const query = vi.fn(async () => ({ code: 0, stdout: ['older', ...key(''), 'newer'].join('\n'), stderr: '' }));
    const page = await new StructuredLogService(makeFleetBackend(query, 'linux'), query).source('PersonalAssistant').tail(20);
    expect(page.records.map(record => record.text)).toEqual(['older', ...Array(5).fill('[REDACTED]'), 'newer']);
    mkdirSync(logsRoot(), { recursive: true });
    writeFileSync(join(logsRoot(), 'KeyReader.log'), ['older', ...key('EC '), 'newer'].join('\n'));
    expect(readKnownRoleLog('KeyReader').records.map(record => record.text)).toEqual(['older', ...Array(5).fill('[REDACTED]'), 'newer']);
  });
});
