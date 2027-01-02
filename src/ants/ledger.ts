import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConversationEventV1 } from '../session/conversation-types.js';
import { readPin } from '../subscriptions/store.js';
import { redactJson } from './redact.js';

/**
 * The recent end of an agent's session, from Fleet's own conversation record.
 * It has one format for every harness, and turns that Fleet keeps internal are
 * already redacted in it. Only the newest bytes are read, never a whole history.
 */
const MAX_BYTES = 6 * 1024 * 1024;

export interface ToolCall { name: string; input: string; status: string; output: string; bytes: number; at: string;
  /** Fingerprint of the whole call, to recognize it when it is run again. */
  command?: string;
  /** What the agent told somebody with it. */
  said?: string }
export interface Turn {
  id: string;
  at: string;
  /** Undefined while it runs. */
  endedAt?: string;
  sources: string[];
  /**
   * The Owner's own conversation with this agent, or a turn whose beginning was not read, so that it may be one.
   * Another agent must never see it.
   */
  personal: boolean;
  prompts: string[];
  text: string;
  tools: ToolCall[];
  outcome?: string;
  errors: string[];
  /** Calls to the model as far as the harness reported them, and the context each of them read. */
  context: number[];
}
export interface ContextPoint { at: string; used: number; size: number; session?: string }
export interface Session {
  turns: Turn[];
  context: ContextPoint[];
  /** Where `context` comes from. */
  contextSource: 'Fleet\'s session record' | 'the Codex session file' | 'none';
  lastAt?: string;
  /** Nothing older than this was read. Undefined when everything was. */
  from?: string;
}

/** The last `bytes` of a file, from the start of a line. */
export function tailOf(path: string, bytes: number, from = 0): { text: string; size: number; cut: boolean } {
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { return { text: '', size: 0, cut: false }; }
  try {
    const size = fstatSync(fd).size, start = Math.max(from > size ? 0 : from, size - bytes), buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start), text = buffer.toString('utf8', 0, read);
    const cut = start > 0 && start !== from;
    return { text: cut ? text.slice(text.indexOf('\n') + 1) : text, size, cut };
  } catch { return { text: '', size: 0, cut: false }; } finally { closeSync(fd); }
}

function events(dir: string, since: number): { events: ConversationEventV1[]; cut: boolean } {
  const folder = join(dir, '.conversation');
  let names: string[] = [];
  try { names = readdirSync(folder).filter(name => /^events-\d+\.jsonl$/.test(name)).sort(); } catch { /* no session yet */ }
  const parts: ConversationEventV1[][] = [];
  let left = MAX_BYTES, cut = false;
  for (const name of names.reverse()) {
    if (left <= 0) { cut = true; break; }
    const path = join(folder, name);
    // A segment that was last written before the period has nothing to say about it.
    try { if (statSync(path).mtimeMs < since) { cut = true; break; } } catch { continue; }
    const part = tailOf(path, left);
    left -= Math.min(part.size, left);
    cut ||= part.cut;
    parts.push(part.text.split('\n').flatMap(line => {
      // Cheap first: text pieces are most of the lines, and old ones are not needed.
      if (!line) return [];
      try { return [JSON.parse(line) as ConversationEventV1]; } catch { return []; }
    }));
  }
  return { events: parts.reverse().flat(), cut };
}

/** The beginning of a value, with credentials removed before it is cut. */
const words = (value: unknown, max: number): string => {
  if (value === undefined || value === null) return '';
  return redactJson(value).replace(/\s+/g, ' ').trim().slice(0, max);
};
type Payload = Record<string, any>;
/** What an agent says to others goes through these tools, not through its final text. */
const SPEAKS = /(?:^|_|\.)(?:send_message|fleet_assistant_publish|fleet_status_publish|fleet_task_progress_append|fleet_task_review_set|fleet_reminder_create)$/;
function spoken(name: string, json: Payload): string | undefined {
  // Codex wraps the arguments of a tool server's call.
  const input = (json.arguments ?? json) as Payload, text = [input.title, input.text ?? input.body ?? input.note ?? input.markdown].filter(item => typeof item === 'string' && item);
  const tool = [name, json.tool].map(String).find(item => SPEAKS.test(item));
  return tool && text.length ? `${tool.replace(/^.*(?:__|\.)/, '')}: ${words(text.join('. '), 900)}` : undefined;
}
/** A result is told at the end of an output as often as at its beginning. */
const both = (text: string, max: number) => text.length > max ? `${text.slice(0, Math.floor(max / 2))} […] ${text.slice(-Math.floor(max / 2))}` : text;
function content(payload: Payload, max: number): string {
  if (payload.rawOutput?.json !== undefined) return both(words(payload.rawOutput.json, 1_000_000), max);
  return both(words((payload.content as Array<{ content?: { text?: string; truncated?: boolean } }> | undefined)?.map(item => `${item.content?.text ?? ''}${item.content?.truncated ? ' […]' : ''}`).join(' '), 1_000_000), max);
}

/** Turns that were active after `since`, oldest first. */
export function readSession(dir: string, since: number): Session {
  const source = events(dir, since);
  const turns = new Map<string, Turn>(), admitted = new Map<string, { personal: boolean; source: string; text: string }>();
  const open = new Map<string, ToolCall>(), messages = new Map<string, string>();
  const context: ContextPoint[] = [];
  for (const event of source.events) {
    const payload = event.payload as Payload;
    if (event.kind === 'usage.updated' && payload.used > 0) {
      const last = context.at(-1);
      if (last?.used !== payload.used || last?.session !== event.acpSessionId)
        context.push({ at: event.at, used: payload.used, size: payload.size, ...(event.acpSessionId ? { session: event.acpSessionId } : {}) });
    }
    if (event.kind === 'prompt.admitted' && event.promptId) {
      admitted.set(event.promptId, {
        personal: event.personalChat === true, source: event.source ?? 'unknown',
        // The text of a start is Fleet's own and always the same.
        text: payload.external || event.source === 'startup' ? '' : words(payload.displayText?.text ?? payload.text?.text, 1_200),
      });
      continue;
    }
    const id = event.turnId ?? event.promptId;
    if (!id) continue;
    let turn = turns.get(id);
    // Without the very first prompt nobody can tell whose turn it was, whatever joined it later.
    const begins = event.kind === 'prompt.started' && (event.promptId === id || payload.batch?.index === 0);
    if (!turn) turns.set(id, turn = { id, at: event.at, sources: [], personal: !begins, prompts: [], text: '', tools: [], errors: [], context: [] });
    switch (event.kind) {
      case 'prompt.started': {
        // One turn can answer several prompts, also some that joined later. One private prompt makes all of it private.
        const prompt = event.promptId ? admitted.get(event.promptId) : undefined;
        turn.sources.push(prompt?.source ?? 'unknown');
        turn.personal ||= prompt?.personal ?? true;
        if (prompt?.text) turn.prompts.push(prompt.text);
        break;
      }
      case 'message.chunk': case 'message.replace': {
        if (payload.role !== 'assistant' || payload.content?.redacted || typeof payload.content?.text !== 'string') break;
        if (turn.text && messages.get(id) !== event.messageId) turn.text += '\n';
        messages.set(id, event.messageId ?? '');
        turn.text += payload.content.text;
        break;
      }
      case 'tool.upsert': {
        const key = `${id}\0${event.toolCallId}`;
        let call = open.get(key);
        if (!call || payload.snapshot) {
          open.set(key, call = { name: '', input: '', status: 'pending', output: '', bytes: 0, at: event.at });
          turn.tools.push(call);
        }
        if (payload.title) call.name = words(payload.title, 200);
        if (payload.rawInput?.json && Object.keys(payload.rawInput.json as object).length) {
          call.input = words(payload.rawInput.json.command ?? payload.rawInput.json, 600);
          call.command = createHash('sha256').update(JSON.stringify({ ...payload.rawInput.json, description: undefined })).digest('hex');
          const said = spoken(call.name, payload.rawInput.json);
          if (said) call.said = said;
        }
        if (payload.status) call.status = payload.status;
        if (['completed', 'failed'].includes(payload.status)) {
          const exit = event.adapterMeta?.find(item => item.namespace === 'terminal_exit')?.value as { exit_code?: number } | undefined;
          call.output = content(payload, 250) || (exit ? `exit code ${exit.exit_code}` : '');
          call.bytes = payload.rawOutput?.bytes ?? 0;
        }
        break;
      }
      case 'usage.updated':
        if (payload.used > 0 && turn.context.at(-1) !== payload.used) turn.context.push(payload.used);
        break;
      case 'error': turn.errors.push(words(payload.message, 300)); break;
      case 'turn.completed':
        turn.endedAt = event.at; turn.outcome = payload.outcome;
        break;
    }
  }
  const recent = [...turns.values()].filter(turn => {
    if (!turn.sources.length) turn.sources.push('unknown');
    return Date.parse(turn.endedAt ?? turn.tools.at(-1)?.at ?? turn.at) >= since;
  });
  const first = source.events[0]?.at, last = source.events.at(-1)?.at;
  const points = context.filter(point => Date.parse(point.at) >= since);
  const codex = points.length ? [] : codexContext(dir, since);
  return {
    turns: recent, context: points.length ? points : codex,
    contextSource: points.length ? 'Fleet\'s session record' : codex.length ? 'the Codex session file' : 'none',
    ...(last ? { lastAt: last } : {}), ...(source.cut && first && Date.parse(first) > since ? { from: first } : {}),
  };
}

// ── Native Codex sessions report no usage to Fleet; Codex writes it down itself ───

const threads = new Map<string, string>();
function codexFile(home: string, thread: string): string | undefined {
  const known = threads.get(thread);
  if (known) return known;
  const down = (dir: string, depth: number): string | undefined => {
    let names: string[] = [];
    try { names = readdirSync(dir).sort().reverse(); } catch { return undefined; }
    if (!depth) { const name = names.find(item => item.startsWith('rollout-') && item.endsWith(`-${thread}.jsonl`)); return name && join(dir, name); }
    for (const name of names) { const found = /^\d+$/.test(name) ? down(join(dir, name), depth - 1) : undefined; if (found) return found; }
    return undefined;
  };
  const found = down(join(home, 'sessions'), 3);
  if (found) threads.set(thread, found);
  return found;
}
function codexContext(dir: string, since: number): ContextPoint[] {
  const pin = readPin(dir, 'codex');
  if (!pin) return [];
  let thread = '';
  try { thread = readFileSync(join(dir, '.session-id'), 'utf8').trim(); } catch { /* not started yet */ }
  const path = /^[0-9a-f-]{36}$/.test(thread) ? codexFile(pin.home ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'), thread) : undefined;
  if (!path) return [];
  const points: ContextPoint[] = [];
  for (const line of tailOf(path, 2 * 1024 * 1024).text.split('\n')) {
    if (!line.includes('"token_count"')) continue;
    try {
      const event = JSON.parse(line) as { timestamp: string; payload?: { type?: string; info?: { last_token_usage?: { input_tokens?: number; output_tokens?: number }; model_context_window?: number } } };
      const info = event.payload?.type === 'token_count' ? event.payload.info : undefined;
      const used = (info?.last_token_usage?.input_tokens ?? 0) + (info?.last_token_usage?.output_tokens ?? 0);
      if (used && info?.model_context_window && Date.parse(event.timestamp) >= since && points.at(-1)?.used !== used)
        points.push({ at: event.timestamp, used, size: info.model_context_window, session: thread });
    } catch { /* a line still being written */ }
  }
  return points;
}

/** Times the context became much smaller within one session, which means that the harness summarized it. It does not say so itself. */
export const compactions = (points: readonly ContextPoint[]): ContextPoint[] => points.filter((point, at) => {
  const before = points[at - 1];
  return !!before && before.session === point.session && before.used > 50_000 && point.used < before.used * 0.6;
});
/** How much the context grew without a break up to now: since the last summary or new session, at most over `windowMs`. */
export function growth(points: readonly ContextPoint[], windowMs: number): { tokens: number; ms: number } | undefined {
  const last = points.at(-1);
  if (!last) return undefined;
  let from = last;
  for (const point of [...points].reverse()) {
    if (point.session !== last.session || point.used * 0.6 > from.used || Date.parse(last.at) - Date.parse(point.at) > windowMs) break;
    from = point;
  }
  return { tokens: last.used - from.used, ms: Date.parse(last.at) - Date.parse(from.at) };
}
/** What one turn read: every call to the model reads the whole context again, mostly from the cache. */
export function turnCost(dir: string, promptId: string, startedAt: number): { calls: number; read: number } | undefined {
  const session = readSession(dir, startedAt), turn = session.turns.find(item => item.id === promptId);
  if (!turn) return undefined;
  const end = Date.parse(turn.endedAt ?? new Date(Date.now()).toISOString());
  const context = turn.context.length ? turn.context
    : session.context.filter(point => Date.parse(point.at) >= Date.parse(turn.at) && Date.parse(point.at) <= end).map(point => point.used);
  return context.length ? { calls: context.length, read: context.reduce((sum, used) => sum + used, 0) } : undefined;
}
