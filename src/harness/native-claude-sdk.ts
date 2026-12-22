import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { FleetError } from '../application/errors.js';
import { resolveBundledAcpAgent } from './acp-agent.js';
import { executableOnPath } from './codex-runtime.js';

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk');
const execute = promisify(execFile);
export const NATIVE_CLAUDE_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const nativeClaudeProfileDirectory = () => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
const claudeEnvironment = () => {
  // A Fleet started from inside a Claude session must not mark its hosted runtimes as nested Claude children.
  const { CLAUDECODE: _nested, CLAUDE_CODE_CHILD_SESSION: _child, CLAUDE_CODE_ENTRYPOINT: _entry, ...env } = process.env;
  return { ...env, CLAUDE_CONFIG_DIR: nativeClaudeProfileDirectory() };
};

export type ClaudeLiveSession = { id: string; cwd?: string; title?: string; timestamp: number; pid?: number };
export type ClaudeArchiveSession = { id: string; cwd?: string; title?: string; timestamp: number };
export type ClaudeTextMessage = { id: string; role: 'user' | 'assistant'; text: string; at?: string };
/** A Fleet-held native runtime: the exact session, reopened without any model turn, accepting input via its plugin. */
export type ClaudeHostRequest = {
  id: string; cwd: string; activation: string; signal: AbortSignal;
  /** Bounds only the startup (process, initialization and the session's own start hook), never the idle lifetime. */
  startupMs?: number;
  /** Called once the runtime is initialized with verified permissions, before Fleet reports it ready. */
  started: (pid?: number) => Promise<void>;
  /**
   * Who answers the runtime's tool approvals (asks its permission settings did not settle): the App, through Fleet.
   * Without it, or when it fails, every ask is denied.
   */
  permission?: (ask: { toolUseID: string; toolName: string; title?: string; signal: AbortSignal }) => Promise<'allow' | 'deny'>;
};
export type ClaudeHostedRuntime = { pid?: number; ended: Promise<{ failed?: string }>; stop: () => void };
/** Marks the one Claude process Fleet hosts for a session; the ours-fleet-native plugin admits only that process. */
export const FLEET_HOSTED_SESSION_ENV = 'OURS_FLEET_HOSTED_SESSION';
/** One row of Claude's own model list; `resolvedModel` is the exact ID an alias stands for. */
export type ClaudeOfferedModel = { value: string; resolvedModel?: string; displayName: string; supportedEffortLevels?: string[] };
export interface NativeClaudeTransport {
  live(): Promise<ClaudeLiveSession[]>;
  archive(offset: number, limit: number, includeProgrammatic?: boolean): Promise<ClaudeArchiveSession[]>;
  session(id: string): Promise<ClaudeArchiveSession | undefined>;
  transcript(id: string, cwd: string | undefined, limit: number): Promise<ClaudeTextMessage[]>;
  host(request: ClaudeHostRequest): Promise<ClaudeHostedRuntime>;
}

/** What the Owner approves, when Claude sends no prompt sentence: the tool and its target, never the full content. */
export function permissionTitle(toolName: string, input: Record<string, unknown>): string {
  const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const clip = (value: string, max = 300) => value.length > max ? value.slice(0, max - 1) + '…' : value;
  const target = text(input.command) || text(input.file_path) || text(input.notebook_path) || text(input.path) || text(input.url) || text(input.pattern);
  return clip(target ? `Claude wants to use ${toolName}: ${target}` : `Claude wants to use ${toolName}`);
}

function sessionMetadata(row: SDKSessionInfo): ClaudeArchiveSession {
  return { id: row.sessionId, cwd: row.cwd, title: row.customTitle ?? row.summary, timestamp: row.lastModified };
}

/** Interact with the installed Claude profile through documented Claude CLI and Agent SDK APIs. */
export class InstalledNativeClaude implements NativeClaudeTransport {
  private sdkPromise?: Promise<ClaudeSdk>;

  private sdk() {
    if (!this.sdkPromise) this.sdkPromise = (async () => {
      const { manifestPath } = resolveBundledAcpAgent('@agentclientprotocol/claude-agent-acp', 'claude-agent-acp', 'claude-agent-acp');
      if (!manifestPath) throw new FleetError('capability_unavailable', 'The bundled Claude Agent SDK is unavailable');
      const path = createRequire(manifestPath).resolve('@anthropic-ai/claude-agent-sdk');
      return import(pathToFileURL(path).href) as Promise<ClaudeSdk>;
    })().catch(() => {
      this.sdkPromise = undefined;
      throw new FleetError('capability_unavailable', 'The bundled Claude Agent SDK is unavailable');
    });
    return this.sdkPromise;
  }

  private executable() {
    try { return executableOnPath('claude', process.env); }
    catch { throw new FleetError('capability_unavailable', 'An installed Claude Code CLI is required'); }
  }

  /** Ask the runtime which models it offers. No prompt is sent, and no settings, hooks, tools or MCP servers are loaded. */
  async offeredModels(executable: string, env: NodeJS.ProcessEnv, budgetMs = 15_000): Promise<ClaudeOfferedModel[]> {
    const sdk = await this.sdk();
    const { CLAUDECODE: _nested, CLAUDE_CODE_CHILD_SESSION: _child, CLAUDE_CODE_ENTRYPOINT: _entry, ...clean } = env;
    const abortController = new AbortController();
    const closed = new Promise<void>(resolve => abortController.signal.addEventListener('abort', () => resolve(), { once: true }));
    let expire!: (error: Error) => void;
    const expired = new Promise<never>((_, reject) => { expire = reject; });
    const timer = setTimeout(() => expire(new Error('Claude Code did not list its models in time')), budgetMs);
    try {
      const query = sdk.query({ prompt: (async function* (): AsyncGenerator<SDKUserMessage> { await closed; })(),
        options: { cwd: homedir(), env: clean, abortController, pathToClaudeCodeExecutable: executable,
          settingSources: [], persistSession: false, tools: [], mcpServers: {}, strictMcpConfig: true } });
      return await Promise.race([query.supportedModels(), expired]);
    } finally { clearTimeout(timer); abortController.abort(); }
  }

  async live(): Promise<ClaudeLiveSession[]> {
    try {
      const { stdout } = await execute(this.executable(), ['agents', '--json'], {
        cwd: homedir(), env: claudeEnvironment(), timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      });
      const rows: unknown = JSON.parse(stdout);
      if (!Array.isArray(rows)) throw new Error('Invalid Claude session roster');
      return rows.flatMap(row => {
        if (!row || typeof row.sessionId !== 'string' || !NATIVE_CLAUDE_UUID.test(row.sessionId)
            || !['interactive', 'background'].includes(row.kind)) return [];
        return [{ id: row.sessionId, title: typeof row.name === 'string' ? row.name : undefined,
          cwd: typeof row.cwd === 'string' && isAbsolute(row.cwd) ? row.cwd : undefined,
          timestamp: typeof row.startedAt === 'number' && Number.isFinite(row.startedAt) ? row.startedAt : 0,
          pid: Number.isSafeInteger(row.pid) && row.pid > 0 ? row.pid as number : undefined }];
      });
    } catch { throw new FleetError('capability_unavailable', 'This Claude Code CLI could not provide its active session roster'); }
  }

  async archive(offset: number, limit: number, includeProgrammatic = false): Promise<ClaudeArchiveSession[]> {
    return (await (await this.sdk()).listSessions({ offset, limit, includeProgrammatic }))
      .filter(row => NATIVE_CLAUDE_UUID.test(row.sessionId)).map(sessionMetadata);
  }

  async session(id: string) {
    const row = await (await this.sdk()).getSessionInfo(id);
    return row?.sessionId === id ? sessionMetadata(row) : undefined;
  }

  async transcript(id: string, cwd: string | undefined, limit: number): Promise<ClaudeTextMessage[]> {
    const rows = await (await this.sdk()).getSessionMessages(id, cwd ? { dir: cwd } : undefined);
    const messages: ClaudeTextMessage[] = [];
    let remaining = 128 * 1024;
    for (let i = rows.length - 1; i >= 0 && messages.length < limit && remaining > 0; i--) {
      const row = rows[i];
      if (row.session_id !== id || !row.uuid || row.parent_tool_use_id || row.parent_agent_id
          || (row.type !== 'user' && row.type !== 'assistant')) continue;
      const message = row.message as { content?: unknown } | undefined;
      const content = message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : '';
      if (!text) continue;
      const display = text.slice(0, Math.min(remaining, 32 * 1024));
      remaining -= display.length;
      const at = (row as { timestamp?: unknown }).timestamp;
      messages.push({ id: row.uuid, role: row.type, text: display, ...(typeof at === 'string' ? { at } : {}) });
    }
    return messages.reverse();
  }

  async host(request: ClaudeHostRequest): Promise<ClaudeHostedRuntime> {
    const sdk = await this.sdk();
    const executable = this.executable();
    const cwd = realpathSync(request.cwd);
    const abortController = new AbortController();
    const stop = () => abortController.abort();
    request.signal.throwIfAborted();
    request.signal.addEventListener('abort', stop, { once: true });
    // No message is ever yielded here: App input reaches the session only through its plugin bridge, as for any
    // joined session. The stream stays open until Fleet stops the runtime, so the process stays chat-ready.
    const closed = new Promise<void>(resolve => abortController.signal.addEventListener('abort', () => resolve(), { once: true }));
    const input = async function* (): AsyncGenerator<SDKUserMessage> { await closed; };
    let startedHook!: () => void, wrongSession!: (reason: string) => void;
    const sessionStarted = new Promise<void>((resolve, reject) => { startedHook = resolve; wrongSession = reject; });
    sessionStarted.catch(() => {});
    const query = sdk.query({
      prompt: input(),
      options: {
        cwd, resume: request.id, forkSession: false, abortController, pathToClaudeCodeExecutable: executable,
        settingSources: ['user', 'project', 'local'],
        env: { ...claudeEnvironment(), OURS_NATIVE_ACTIVATION: request.activation, [FLEET_HOSTED_SESSION_ENV]: request.id },
        allowDangerouslySkipPermissions: false,
        // Only asks the session's own permission settings left open reach here; the App answers each exact tool call once.
        canUseTool: async (toolName, input, options) => {
          const refused = { behavior: 'deny' as const, toolUseID: options.toolUseID,
            message: 'Claude required approval that cannot be granted from the Ours App. Open the session in Claude Code to continue.' };
          if (!request.permission) return refused;
          let decision: 'allow' | 'deny';
          try {
            decision = await request.permission({ toolUseID: options.toolUseID, toolName,
              title: options.title?.trim() || permissionTitle(toolName, input), signal: options.signal });
          } catch { return refused; }
          return decision === 'allow' ? { behavior: 'allow' as const, updatedInput: input, toolUseID: options.toolUseID }
            : { behavior: 'deny' as const, toolUseID: options.toolUseID, message: 'The Owner denied this in the Ours App.' };
        },
        hooks: {
          SessionStart: [{ hooks: [async event => {
            if (event.session_id !== request.id) wrongSession('Claude opened a different session than the one selected');
            else startedHook();
            return {};
          }] }],
          // Every turn, whatever submitted it, must belong to the exact session and directory.
          UserPromptSubmit: [{ onFailure: 'block', hooks: [async event => {
            if (event.hook_event_name !== 'UserPromptSubmit' || event.session_id !== request.id || realpathSync(event.cwd) !== cwd)
              return { decision: 'block', reason: 'The exact Claude session could not be verified' };
            return {};
          }] }],
        },
      },
    });
    const startup = setTimeout(stop, request.startupMs ?? 60_000);
    startup.unref();
    // Drain from the start: the session's own start events (and its start hook) prove which session Claude opened.
    const ended = (async () => {
      let failed: string | undefined;
      try {
        for await (const event of query) {
          const session = (event as { session_id?: unknown }).session_id;
          if (typeof session !== 'string') continue;
          if (session === request.id) startedHook();
          else { wrongSession('Claude opened a different session than the one selected'); failed = 'Claude opened a different session than the one selected'; break; }
        }
      } catch { if (!abortController.signal.aborted) failed = 'The Claude session stopped unexpectedly.'; }
      finally {
        request.signal.removeEventListener('abort', stop);
        stop();
        query.close();
      }
      return failed ? { failed } : {};
    })();
    let pid: number | undefined;
    try {
      const initialized = await query.initializationResult() as { pid?: number; current_permission_mode?: string; hooks_applied?: boolean };
      if (initialized.current_permission_mode === 'bypassPermissions' || initialized.hooks_applied !== true)
        throw new FleetError('capability_unavailable', 'Claude cannot resume this session with verified permissions');
      pid = initialized.pid;
      await Promise.race([sessionStarted, closed.then(() => { throw new FleetError('capability_unavailable', 'Claude did not start the selected session in time'); })]);
      await request.started(pid);
      request.signal.throwIfAborted();
    } catch (error) {
      clearTimeout(startup);
      stop();
      await ended;
      throw error;
    } finally { clearTimeout(startup); }
    return { pid, ended, stop };
  }
}
