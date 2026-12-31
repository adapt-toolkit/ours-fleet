import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite } from './agent-ours/state.js';
import { codexToolFields, toolItem } from './session/codex-app-server.js';
import type { BoundedJson } from './session/conversation-types.js';

/**
 * What an ordinary native Codex thread is saying right now, before Codex persists it.
 *
 * Codex's `thread/read` rebuilds turns from persisted history (rust-v0.166.0 thread_processor.rs read_thread_view →
 * apply_thread_read_store_fields), so an agent message still streaming is absent until it completes. The serve-codex
 * worker's own `thread/resume` subscription receives the live notifications (`item/started`,
 * `item/agentMessage/delta`, `item/completed`, `turn/started`, `turn/completed`); this records the agent messages of
 * the running turn from them, as Codex streamed them, for the conversation to show before they are persisted.
 *
 * Tool calls are recorded too, as Codex reports them started and completed (title, status, bounded input and final
 * output; no streamed output). Only provider-visible agent text and tool items: no reasoning, no fabricated text. Bounded per message, per turn and across every
 * projection of the process (MAX_LIVE_TOTAL). A turn's record stays after it completes (persisted history may show it
 * later) and is replaced when the next turn starts; it is cleared whenever the connection that observed it starts or
 * ends.
 */
export type CodexLiveMessage = {
  /** Codex's own item id for the message (the live id; persisted history may name it differently). */
  id: string;
  text: string;
  /** Set once Codex completed the item: its exact final text. */
  final?: true;
  /** The text was cut at MAX_TEXT. */
  truncated?: true;
  /** Set with `final`: sha256 of Codex's exact final text (whole, even when `text` was cut), for pairing. */
  sha256?: string;
};
/** A tool call of the running turn as Codex last reported it (started, then completed): its own id; no streamed output. */
export type CodexLiveTool = { id: string; title: string; status?: string; kind?: string; rawInput?: BoundedJson; rawOutput?: BoundedJson };
export type CodexLive = { threadId: string; turnId: string; messages: CodexLiveMessage[]; tools?: CodexLiveTool[] };

export const MAX_LIVE_MESSAGES = 20;
export const MAX_LIVE_TEXT = 64 * 1024;
export const MAX_LIVE_TOOLS = 50;
/** A tool row's title (a command line can be long) is cut to this many characters, live and persisted. */
export const MAX_TOOL_TITLE = 1024;
export const toolTitle = (title: string) => (title.length <= MAX_TOOL_TITLE ? title : title.slice(0, MAX_TOOL_TITLE - 1) + '…');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** Live text held at once by every projection of this process together; past it, streamed text is cut. */
export const MAX_LIVE_TOTAL = 8 * 1024 * 1024;
const FLUSH_MS = 250;
/** Live text each projection holds now. */
const held = new Map<CodexLiveProjection, number>();
const heldTotal = () => { let total = 0; for (const size of held.values()) total += size; return total; };

const livePath = (directory: string) => join(directory, 'codex-live.json');
const string = (value: unknown) => (typeof value === 'string' ? value : undefined);

export class CodexLiveProjection {
  private state: CodexLive | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(readonly directory: string, readonly threadId: string, private readonly flushMs = FLUSH_MS) {}

  /** A notification from the worker's subscription; anything not about this thread's agent messages is ignored. */
  observe(method: string | undefined, params: Record<string, unknown>): void {
    if (params.threadId !== this.threadId) return;
    switch (method) {
      case 'turn/started': {
        const turnId = string((params.turn as Record<string, unknown> | undefined)?.id);
        if (turnId) this.replace({ threadId: this.threadId, turnId, messages: [] });
        return;
      }
      case 'turn/completed': {
        // Persisted history may show the turn's messages only later: the record stays (finals keep their exact text,
        // anything unfinished keeps what was streamed) until the next turn starts or this connection ends.
        const turnId = string((params.turn as Record<string, unknown> | undefined)?.id);
        if (this.state && (!turnId || turnId === this.state.turnId)) this.flush();
        return;
      }
      case 'item/started': {
        const item = params.item as Record<string, unknown> | undefined;
        const id = string(item?.id);
        if (item && id && item.type !== 'agentMessage') { this.tool(item, id, params); return; }
        if (item?.type !== 'agentMessage' || !id) return;
        const live = this.turn(params);
        if (!live || live.messages.some(message => message.id === id) || live.messages.length >= MAX_LIVE_MESSAGES) return;
        const initial = string(item.text) ?? '';
        const room = Math.max(0, MAX_LIVE_TOTAL - heldTotal());
        live.messages.push({ ...bounded({ id, text: initial.slice(0, room) }), ...(initial.length > room ? { truncated: true as const } : {}) });
        this.changed();
        return;
      }
      case 'item/agentMessage/delta': {
        const id = string(params.itemId);
        const delta = string(params.delta);
        const message = id && this.state?.messages.find(row => row.id === id);
        if (!message || message.final || delta === undefined || !delta) return;
        if (this.state?.turnId !== string(params.turnId) && params.turnId !== undefined) return;
        const room = MAX_LIVE_TOTAL - heldTotal();
        const added = delta.length <= room ? delta : delta.slice(0, Math.max(0, room));
        Object.assign(message, bounded({ ...message, text: message.text + added }));
        if (added.length < delta.length) message.truncated = true;
        this.changed();
        return;
      }
      case 'item/completed': {
        const item = params.item as Record<string, unknown> | undefined;
        const id = string(item?.id);
        if (item && id && item.type !== 'agentMessage') { this.tool(item, id, params); return; }
        const message = item?.type === 'agentMessage' && id ? this.state?.messages.find(row => row.id === id) : undefined;
        if (!message) return;
        // The exact final text, so the persisted message that replaces this one can be matched without guessing.
        const room = MAX_LIVE_TOTAL - heldTotal() + message.text.length;
        const exact = string(item!.text) ?? message.text;
        const final = bounded({ id: message.id, text: exact.length <= room ? exact : message.text });
        message.text = final.text;
        message.final = true;
        message.sha256 = sha256(exact);
        if (final.truncated || exact.length > room) message.truncated = true;
        else delete message.truncated;
        this.changed();
        return;
      }
    }
  }

  /** A tool item Codex started or completed: recorded as Codex reports it, under its own id, within the bounds. */
  private tool(item: Record<string, unknown>, id: string, params: Record<string, unknown>): void {
    const tool = toolItem(item);
    if (!tool) return;
    // A command can complete after a newer turn started (Codex routes it by its own turn id): persisted history shows
    // it in its turn; the running turn's record is left as it is.
    const turnId = string(params.turnId);
    if (this.state && turnId && turnId !== this.state.turnId) return;
    const live = this.turn(params);
    if (!live) return;
    const row: CodexLiveTool = { id, title: toolTitle(tool.title), ...(tool.status ? { status: tool.status } : {}),
      ...(typeof item.type === 'string' ? { kind: item.type } : {}), ...codexToolFields(item) };
    const tools = live.tools ?? (live.tools = []);
    const at = tools.findIndex(entry => entry.id === id);
    if (at < 0 && tools.length >= MAX_LIVE_TOOLS) return;
    // Past the process-wide bound the row keeps its (bounded) title and status, without its input or output; a row
    // that does not fit even so is not recorded (persisted history still shows it).
    const room = MAX_LIVE_TOTAL - heldTotal() + (at < 0 ? 0 : toolSize(tools[at]!));
    const minimal: CodexLiveTool = { id, title: row.title, ...(row.status ? { status: row.status } : {}), ...(row.kind ? { kind: row.kind } : {}) };
    const kept = toolSize(row) <= room ? row : toolSize(minimal) <= room ? minimal : undefined;
    if (!kept) return;
    if (at < 0) tools.push(kept); else tools[at] = kept;
    this.changed();
  }

  /** The connection that observed the turn started or ended: nothing it saw is kept. */
  reset(): void {
    this.state = undefined;
    held.delete(this);
    this.write();
  }

  /** Writes now any change still waiting for its throttle. */
  flush(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.write();
  }

  private turn(params: Record<string, unknown>): CodexLive | undefined {
    const turnId = string(params.turnId);
    if (!turnId) return this.state;
    // A turn this connection joined mid-way (no turn/started seen): its messages from now on are still shown.
    if (this.state?.turnId !== turnId) this.replace({ threadId: this.threadId, turnId, messages: [] });
    return this.state;
  }

  private replace(next: CodexLive): void {
    this.state = next;
    this.changed();
  }

  private changed(): void {
    held.set(this, this.state ? this.state.messages.reduce((size, message) => size + message.text.length, 0)
      + (this.state.tools ?? []).reduce((size, tool) => size + toolSize(tool), 0) : 0);
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.write(); }, this.flushMs);
    this.timer.unref?.();
  }

  private write(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const path = livePath(this.directory);
    try {
      if (this.state) atomicPrivateWrite(path, this.state);
      else if (existsSync(path)) rmSync(path, { force: true });
    } catch { /* the live record is best effort: persisted history stays authoritative */ }
  }
}

const toolSize = (tool: CodexLiveTool) => JSON.stringify(tool).length;

function bounded(message: CodexLiveMessage): CodexLiveMessage {
  const keep = { ...(message.final ? { final: true as const } : {}), ...(message.sha256 ? { sha256: message.sha256 } : {}) };
  if (message.text.length <= MAX_LIVE_TEXT) return { id: message.id, text: message.text, ...keep };
  return { id: message.id, text: message.text.slice(0, MAX_LIVE_TEXT), truncated: true, ...keep };
}

/** The live record for `threadId`, or nothing (absent, unreadable, or about another thread). */
export function readCodexLive(directory: string, threadId: string): CodexLive | undefined {
  try {
    const value = JSON.parse(readFileSync(livePath(directory), 'utf8')) as CodexLive;
    if (value?.threadId !== threadId || typeof value.turnId !== 'string' || !Array.isArray(value.messages)) return undefined;
    const tools = Array.isArray(value.tools) ? value.tools.filter(t => typeof t?.id === 'string' && typeof t.title === 'string').slice(0, MAX_LIVE_TOOLS) : [];
    return { threadId, turnId: value.turnId, messages: value.messages.filter(m => typeof m?.id === 'string' && typeof m.text === 'string')
      .slice(0, MAX_LIVE_MESSAGES), ...(tools.length ? { tools } : {}) };
  } catch { return undefined; }
}

/**
 * Which persisted message each streamed one became, kept on disk so a reload or a restart never shows both. `shown`:
 * the live messages already put in the conversation, with the text they were last shown with.
 */
type LiveAliases = { aliases: Record<string, string>; shown: Record<string, { text: string; final?: true; sha256?: string; after?: string | null }> };
const MAX_ALIASES = 500;
const aliasPath = (directory: string) => join(directory, 'codex-live-aliases.json');

function readAliases(directory: string): LiveAliases {
  try {
    const value = JSON.parse(readFileSync(aliasPath(directory), 'utf8')) as LiveAliases;
    if (value && typeof value.aliases === 'object' && typeof value.shown === 'object') return value;
  } catch { /* none yet */ }
  return { aliases: {}, shown: {} };
}

/** The tail of a record, keeping its newest entries. */
const keepNewest = <T>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).slice(-MAX_ALIASES));

export type LiveConversationMessage = { id: string; role: 'user' | 'assistant'; text: string };

/**
 * The conversation as persisted history gives it, with the running turn's streamed agent messages added.
 *
 * A streamed message keeps its live id for good: once Codex persists it, the persisted message is shown under that
 * same id (an alias), never as a second row. Matching is one-to-one and by order, never by guess: the streamed messages
 * first shown after the same persisted message are paired, in the order Codex started them, with the assistant
 * messages persisted after it, in order. A pair holds only for a message whose completion was heard, and only if the
 * persisted text is exactly its final text (by sha256, so a final cut for display still pairs); the first message that
 * does not pair stops pairing for that group,
 * so identical texts are never merged out of order. An unpaired streamed message is shown as Codex last sent it while
 * its live record lasts. Every text shown is Codex's own.
 */
export function withCodexLive<M extends LiveConversationMessage>(directory: string, threadId: string, persisted: M[],
  make: (id: string, text: string, turnId: string) => M): M[] {
  const live = readCodexLive(directory, threadId);
  const state = readAliases(directory);
  let changed = false;
  // The persisted message last before a live one was first shown: only later ones can be what it became.
  const last = persisted.at(-1)?.id ?? null;
  for (const message of live?.messages ?? []) {
    if (!message.text) continue;
    const before = state.shown[message.id];
    if (!before || before.text !== message.text || !!before.final !== !!message.final || before.sha256 !== message.sha256) {
      state.shown[message.id] = { text: message.text, ...(message.final ? { final: true as const } : {}),
        ...(message.final && message.sha256 ? { sha256: message.sha256 } : {}), after: before ? before.after ?? null : last };
      changed = true;
    }
  }
  const aliased = new Set(Object.values(state.aliases));
  // Group the shown messages by the persisted message they followed, keeping their order.
  const groups = new Map<string | null, string[]>();
  for (const [liveId, shown] of Object.entries(state.shown)) {
    const key = shown.after ?? null;
    groups.set(key, [...(groups.get(key) ?? []), liveId]);
  }
  for (const [after, ids] of groups) {
    const from = after === null ? 0 : persisted.findIndex(m => m.id === after) + 1;
    if (after !== null && from === 0) continue;
    const following = persisted.slice(from).filter(m => m.role === 'assistant');
    for (let k = 0; k < ids.length && k < following.length; k++) {
      const liveId = ids[k]!, shown = state.shown[liveId]!, candidate = following[k]!;
      if (state.aliases[candidate.id] === liveId) continue;
      if (aliased.has(liveId) || state.aliases[candidate.id]) break;
      // Only a message whose completion was heard pairs, and only with exactly its final text: a message never
      // completed (still streaming, or its connection or turn ended first) never pairs, whatever it began with.
      if (!shown.final || !shown.sha256 || sha256(candidate.text) !== shown.sha256) break;
      state.aliases[candidate.id] = liveId;
      aliased.add(liveId);
      changed = true;
    }
  }
  if (changed) {
    state.aliases = keepNewest(state.aliases);
    state.shown = keepNewest(state.shown);
    try { atomicPrivateWrite(aliasPath(directory), state); } catch { /* best effort: shown again next read */ }
  }
  const messages = persisted.map(m => (state.aliases[m.id] ? { ...m, id: state.aliases[m.id]! } : m));
  // Streamed messages not yet persisted (or not yet paired) are shown as Codex last sent them, while their record lasts.
  for (const message of live?.messages ?? [])
    if (message.text && !aliased.has(message.id)) messages.push(make(message.id, message.text, live!.turnId));
  return messages;
}

/**
 * The tool calls persisted history gives, with the running turn's live ones not persisted yet. Codex names a tool call
 * by its own id both live and in persisted history (rust-v0.166.0: core tools/events.rs → ItemStarted/Completed →
 * protocol v2/item.rs; thread_history.rs uses those same items or legacy_events.rs call_id → item_builders.rs).
 * The persisted form of the same provider id wins; unequal ids are never matched by content.
 */
export function withCodexLiveTools<T extends { id: string }>(directory: string, threadId: string, persisted: T[],
  make: (tool: CodexLiveTool, turnId: string) => T): T[] {
  const ids = new Set(persisted.map(tool => tool.id));
  const live = readCodexLive(directory, threadId);
  // Only live rows go through make; persisted rows are returned exactly as history gives them.
  return [...persisted, ...(live?.tools ?? []).filter(tool => !ids.has(tool.id)).map(tool => make(tool, live!.turnId))];
}
