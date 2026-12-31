import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FleetError } from './application/errors.js';
import { AssistantLookupError, claudeNativeActivation, type NativeHarness, type NativeParticipation } from './native-participation.js';
import { StatusError } from './statuses/status-store.js';
import { registerStatusTools, type StatusToolExtra } from './statuses/status-tools.js';
import { VERSION } from './version.js';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const NATIVE_FLEET_INSTRUCTIONS = [
  'This terminal session can take part in Ours Fleet as its own Ours identity (a native participant).',
  'Its Fleet tools act only as that identity, resolved from this session by the host; there is no way to act as another agent.',
  'Publish a Fleet status only when the user asks for an App/Fleet status or explicitly requests status updates.',
  'Keep ordinary progress, answers and decisions in this native conversation; do not proactively replace chat with statuses',
  'or assume the user watches the App. Use fleet_status_publish (update, alert or question) and confirm its returned ID here.',
  'An answer to a question can arrive in this connected conversation and is readable with fleet_status_get.',
  'To reach the host Assistant, call fleet_assistant for its address, then use your Ours MCP send_message; replies arrive',
  'in your Ours inbox. Never use',
  'another agent\'s endpoint (for example `ours-fleet ours call <agent>`) to publish or send on your behalf.',
].join(' ');

/** Which native conversation is calling, from the host's own binding only (never from tool arguments). */
export function callingSession(extra: StatusToolExtra, env: NodeJS.ProcessEnv): { harness: NativeHarness; session: string } {
  const meta = extra._meta;
  if (meta && Object.hasOwn(meta, 'threadId')) {
    if (typeof meta.threadId !== 'string' || !UUID.test(meta.threadId))
      throw new StatusError('forbidden', 'native session metadata is invalid for this tool call; nothing was done');
    return { harness: 'codex', session: meta.threadId };
  }
  const claude = (env.CLAUDE_CODE_SESSION_ID ?? '').trim();
  if (!UUID.test(claude)) throw new StatusError('forbidden', 'this MCP server is not running inside a native Claude Code or Codex session; nothing was done');
  // A runtime Fleet hosts for one exact session is marked with that session's UUID; its tools never act for another.
  const hosted = env.OURS_FLEET_HOSTED_SESSION;
  if (hosted !== undefined && hosted !== claude)
    throw new StatusError('forbidden', 'this Fleet-hosted runtime belongs to another Claude session; nothing was done');
  return { harness: 'claude', session: claude };
}

const asStatusError = (error: unknown): never => {
  if (error instanceof FleetError) throw new StatusError('forbidden', error.message);
  throw error;
};

/**
 * Fleet tools for an ordinary Claude Code or Codex terminal session that joined native participation: statuses
 * attributed to the session's own participant identity and discovery of the host Assistant. Every call
 * re-verifies the calling session against the participation registry and its bound Ours identity.
 */
export function createNativeFleetMcpServer(registry: NativeParticipation, env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer({ name: 'ours-fleet', version: VERSION }, { instructions: NATIVE_FLEET_INSTRUCTIONS });
  const participant = async (extra: StatusToolExtra) => {
    const { harness, session } = callingSession(extra, env);
    const from = harness === 'claude' ? { activation: await claudeNativeActivation(env) } : undefined;
    return registry.verifiedSession(harness, session, from).catch(asStatusError);
  };
  registerStatusTools(server, async extra => {
    const self = await participant(extra);
    return {
      // The participant name is unique per session and routes an Owner's answer back to this conversation only.
      role: self.name, identityCid: self.cid, displayName: self.label,
      attachment: async () => { throw new Error('a terminal session has no Fleet file context for attachments'); },
      // Re-verified and held across the store write: a withdrawal, rebind or revocation that completed meanwhile
      // refuses the call before anything is written; one that starts meanwhile waits until the write is done.
      commit: work => registry.withVerifiedSession(self.harness, callingSession(extra, env).session, now => {
        if (now.cid !== self.cid || now.name !== self.name || now.generation !== self.generation)
          throw new StatusError('forbidden', 'this terminal session is no longer bound to its participant identity; nothing was done');
        return work();
      }).catch(error => { if (error instanceof StatusError) throw error; return asStatusError(error); }),
    };
  }, async () => () => {}, { native: true });

  server.registerTool('fleet_assistant', {
    description: 'Find the host Assistant: the agent Fleet runs as its Assistant in your own principal on this host\'s Ours daemon, '
      + 'plus your own participant identity. Contact it with your Ours MCP send_message using the returned address; its reply '
      + 'arrives in your Ours inbox and wakes this session.',
    inputSchema: {},
  }, async (_args, extra) => {
    const fail = (code: string, message: string) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ error: code, message }) }], isError: true });
    let found;
    try {
      const { harness, session } = callingSession(extra, env);
      const from = harness === 'claude' ? { activation: await claudeNativeActivation(env) } : undefined;
      found = await registry.assistant(harness, session, from);
    } catch (error) {
      if (error instanceof StatusError) return fail(error.code, error.message);
      if (error instanceof AssistantLookupError) return fail(error.code, error.message);
      if (error instanceof FleetError) return fail('forbidden', error.message);
      return fail('assistant_unavailable', 'the host Assistant could not be looked up on the Ours daemon; nothing was sent');
    }
    const { self, assistant } = found;
    const value = {
      assistant,
      you: { name: self.label, address: self.cid, harness: self.harness },
      contact: `Use your Ours MCP send_message with address "${assistant.address}". Replies arrive in your Ours inbox (get_messages) and wake this session.`,
    };
    return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value };
  });
  return server;
}
