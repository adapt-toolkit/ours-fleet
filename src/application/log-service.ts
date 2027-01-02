import { lstatSync, readFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Exec } from '../exec.js';
import { realExec } from '../exec.js';
import { agentDir, logsRoot } from '../paths.js';
import type { SupervisorBackend } from '../supervisor/types.js';
import { ROLE_NAME_RE } from '../config.js';
import { FleetError } from './errors.js';
import type { LogPage, LogRecord } from './types.js';

const STANDARD_REDACTIONS: RegExp[] = [
  /("(?:authorization|(?:[\w-]*[_-])?(?:api[_-]?key|token|secret|password)|botToken|accessToken|refreshToken|capability)"\s*:\s*")(?:[^"\\]|\\.)*(?="|$)/gi,
  /\b(authorization\s*:\s*(?:bearer|basic)\s+)[^\s]+/gi,
  /\b((?:(?:[\w-]*[_-])?(?:api[_-]?key|token|secret|password)|botToken|accessToken|refreshToken|capability)\s*[=:]\s*)[^\s,;]+/gi,
  // The type (RSA, EC, …) is optional. A block whose end or beginning was cut off is removed up to the edge of the text.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /^[\s\S]*-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bours_[A-Za-z0-9_-]{16,}\b/g,
];

export function redactLogLine(input: string, patterns: RegExp[] = []): {
  text: string; redactionApplied: boolean;
} {
  let text = input.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 16 * 1024);
  const before = text;
  for (const pattern of [...STANDARD_REDACTIONS, ...patterns.slice(0, 20)])
    text = text.replace(pattern, (_match, prefix?: unknown) => `${typeof prefix === 'string' ? prefix : ''}[REDACTED]`);
  return { text, redactionApplied: text !== before };
}

const PEM_MARKER = /-----(BEGIN|END) ([A-Z0-9 ]*)-----/g;
const isPrivate = (type: string) => /(?:^| )PRIVATE KEY$/.test(type);
/** What can stand on a line inside a key, apart from a header. Also single words, so this is used only inside a known key. */
const KEY_BODY = /^\s*[A-Za-z0-9+/=]*\s*$/;
const KEY_HEADER = /(?:^|\s)(?:Proc-Type|DEK-Info): /;
/** Key material that is recognizable alone, also after a prefix. A digest in hexadecimal is not. */
const KEY_MATERIAL = /(?:^|\s)(?![0-9a-fA-F]+\s*$)[A-Za-z0-9+/]{40,}={0,2}\s*$/;
/** The short last line of a key, right after its material: whole groups of base64, and not a lower-case word. */
const KEY_REST = /^\s*(?=.*[A-Z0-9+/=])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\s*$/;
const KEY_HIDDEN = { text: '[REDACTED]', redactionApplied: true };

/** What a log puts before each line, such as a time and a program. Its numbers change from line to line. */
function withoutPrefix(line: string, prefix: string): string {
  const shape = prefix.trimEnd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\d+/g, '\\d+');
  return shape ? line.replace(new RegExp(`^${shape}(?=\\s|$)`), '') : line;
}

/**
 * `redactLogLine` for consecutive lines of one log. A key runs over many lines, and a line from its middle
 * cannot always be recognized alone.
 * - `known`: after the first line or a header of a key. Everything that can belong to it is hidden.
 * - `suspected`: another line came in between, or the log is read from somewhere in the middle. Only lines that
 *   look like key material by themselves are hidden, and a short last line right after them.
 */
export function logLineRedactor(): typeof redactLogLine {
  let state: 'known' | 'suspected' | 'none' = 'suspected', prefix = '', begun = false, afterMaterial = false;
  return (line, patterns) => {
    const rest = afterMaterial;
    afterMaterial = false;
    const marker = [...line.matchAll(PEM_MARKER)].at(-1);
    if (marker) {
      begun = state === 'known' || marker[1] === 'BEGIN';
      state = marker[1] === 'BEGIN' && isPrivate(marker[2]!) ? 'known' : 'none';
      prefix = line.slice(0, marker.index).split('\n').at(-1)!;
      return redactLogLine(line, patterns);
    }
    if (state === 'none') return redactLogLine(line, patterns);
    const header = KEY_HEADER.exec(line);
    if (header) {
      if (state !== 'known') prefix = line.slice(0, header.index);
      state = 'known'; begun = true;
      return KEY_HIDDEN;
    }
    if (state === 'known' && KEY_BODY.test(withoutPrefix(line, prefix))) return KEY_HIDDEN;
    const material = KEY_MATERIAL.exec(line);
    if (material) {
      if (!begun) prefix = line.slice(0, material.index);
      begun = afterMaterial = true;
      return KEY_HIDDEN;
    }
    if (rest && KEY_REST.test(withoutPrefix(line, prefix))) return KEY_HIDDEN;
    state = begun ? 'suspected' : 'none';
    return redactLogLine(line, patterns);
  };
}

/** The same for lines that are all there: the end of a key also tells what came before it. */
export function redactLogLines(lines: readonly string[]): Array<ReturnType<typeof redactLogLine>> {
  const redactLine = logLineRedactor(), result = lines.map(line => redactLine(line));
  for (const [end, line] of lines.entries()) {
    const marker = [...line.matchAll(PEM_MARKER)][0];
    if (marker?.[1] !== 'END' || !isPrivate(marker[2]!)) continue;
    const prefix = line.slice(0, marker.index);
    // Right before the end everything that can belong to the key is hidden. Further up, past a message that came in
    // between, it is the short last line of the key if it is still missing, and key material.
    let direct = true, last = true;
    for (let at = end - 1; at >= 0 && lines[at]!.search(PEM_MARKER) < 0; at--) {
      const text = withoutPrefix(lines[at]!, prefix), material = KEY_MATERIAL.test(lines[at]!) || KEY_HEADER.test(lines[at]!);
      direct &&= material || KEY_BODY.test(text);
      if (direct || material || (last && KEY_REST.test(text))) result[at] = KEY_HIDDEN;
      if (material) last = false;
    }
  }
  return result;
}

export interface RoleLogSource { tail(limit: number, cursor?: string): Promise<LogPage> }

const MONITOR_STREAM_HICCUP = /^monitor degraded:\s*stream hiccup\s*\((.+)\)\s*$/;

/**
 * Presentation-only compaction for noisy historical monitor transport hiccups.
 * Exact reason and adjacency are part of the key: a different or intervening
 * record always starts a new run. Source journal/file records are untouched.
 */
export function compactMonitorStreamHiccups(records: LogRecord[]): LogRecord[] {
  const result: LogRecord[] = [];
  for (let index = 0; index < records.length;) {
    const first = records[index];
    const match = MONITOR_STREAM_HICCUP.exec(first.text);
    if (!match) {
      result.push(first);
      index++;
      continue;
    }
    const reason = match[1];
    let end = index + 1;
    while (end < records.length) {
      const candidate = MONITOR_STREAM_HICCUP.exec(records[end].text);
      if (!candidate || candidate[1] !== reason) break;
      end++;
    }
    if (end - index === 1) {
      result.push(first);
    } else {
      const last = records[end - 1];
      result.push({
        at: first.at,
        text: 'monitor degraded: stream hiccup',
        cursor: last.cursor,
        redactionApplied: records.slice(index, end).some(record => record.redactionApplied),
        compacted: {
          kind: 'monitor_stream_hiccup', reason, count: end - index,
          firstAt: first.at, lastAt: last.at,
        },
      });
    }
    index = end;
  }
  return result;
}

export function roleLogArgs(backend: SupervisorBackend, roleId: string, follow: boolean, temporary = false) {
  if (!ROLE_NAME_RE.test(roleId)) throw new FleetError('invalid_request', 'invalid role id');
  // Both the Fleet parent and the detached temporary runner write this file.
  // Backend logsArgs addresses a permanent role (or its tmux pane).
  if (temporary) return {
    cmd: 'tail', args: [...(follow ? ['-f'] : ['-n', '200']), join(agentDir(roleId, true), 'supervisor.log')],
  };
  return backend.logsArgs(roleId, follow);
}

export class StructuredLogService {
  private readonly cursorKey = randomBytes(32);
  constructor(
    private readonly backend: SupervisorBackend,
    private readonly exec: Exec = realExec,
  ) {}

  source(roleId: string, temporary = false): RoleLogSource {
    if (!ROLE_NAME_RE.test(roleId)) throw new FleetError('invalid_request', 'invalid role id');
    return { tail: (limit, cursor) => this.tail(roleId, temporary, limit, cursor) };
  }

  private async tail(roleId: string, temporary: boolean, requested: number, cursor?: string): Promise<LogPage> {
    const limit = Math.min(Math.max(requested, 1), 1_000);
    const source = roleLogArgs(this.backend, roleId, false, temporary);
    const args = { cmd: source.cmd, args: [...source.args] };
    const count = args.args.indexOf('-n');
    if (count >= 0) args.args[count + 1] = String(limit);
    if (args.cmd === 'journalctl') args.args.push('-o', 'json', '--no-pager', '-n', String(limit));
    if (!['journalctl', 'tail', 'tmux'].includes(args.cmd))
      throw new FleetError('capability_unavailable', 'log backend is unsupported');
    const result = await this.exec(args.cmd, args.args);
    if (result.code !== 0)
      throw new FleetError('backend_failure', `log query failed with exit ${result.code}`);
    const lines = result.stdout.split(/\r?\n/).filter(Boolean).slice(-limit);
    const parsed = lines.map((line): { at?: string; text: string } => {
      if (args.cmd === 'journalctl') {
        try {
          const json = JSON.parse(line) as { MESSAGE?: unknown; __REALTIME_TIMESTAMP?: unknown; __CURSOR?: unknown };
          const micros = typeof json.__REALTIME_TIMESTAMP === 'string' ? Number(json.__REALTIME_TIMESTAMP) : NaN;
          return {
            text: typeof json.MESSAGE === 'string' ? json.MESSAGE : line,
            at: Number.isFinite(micros) ? new Date(micros / 1000).toISOString() : undefined,
          };
        } catch { /* preserve the bounded raw line */ }
      }
      return { text: line };
    });
    const redacted = redactLogLines(parsed.map(item => item.text));
    const records = compactMonitorStreamHiccups(parsed.map(({ at }, index): LogRecord => ({
      at, ...redacted[index]!, cursor: this.cursor(`${roleId}:${index}:${lines[index]!.length}`),
    })));
    return {
      records, nextCursor: records.at(-1)?.cursor,
      truncated: lines.length >= limit || Boolean(cursor && !this.validCursor(cursor)),
    };
  }

  private cursor(value: string): string {
    const body = Buffer.from(value).toString('base64url');
    const tag = createHmac('sha256', this.cursorKey).update(body).digest('base64url').slice(0, 16);
    return `${body}.${tag}`;
  }
  private validCursor(cursor: string): boolean {
    const [body, tag] = cursor.split('.');
    return Boolean(body && tag && this.cursor(Buffer.from(body, 'base64url').toString()).split('.')[1] === tag);
  }
}

/** Bounded launchd file reader used by tests and diagnostics. */
export function readKnownRoleLog(roleId: string, limit = 200): LogPage {
  if (!ROLE_NAME_RE.test(roleId)) throw new FleetError('invalid_request', 'invalid role id');
  const path = join(logsRoot(), `${roleId}.log`);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024)
      throw new Error('unsafe or oversized log file');
    const records = redactLogLines(readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit));
    return { records, truncated: stat.size > 512 * 1024 };
  } catch (error) {
    throw new FleetError('backend_failure', `could not read role log: ${(error as Error).message}`);
  }
}
