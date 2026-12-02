let polling = false;
let submitting = null;
let active = null;
let activeTurn = null;
const correlations = {};
const finished = [];

// The Ours plugin's server, or a directly configured "ours" server.
const OURS_SERVERS = ['plugin:ours.network:ours', 'ours'];

async function currentIdentity($) {
  let error = 'no connected Ours MCP server in this session';
  for (const server of OURS_SERVERS) {
    try {
      const result = await $.mcp.call(server, 'current_identity', {});
      const text = result?.content?.find(item => item.type === 'text')?.text;
      return result?.isError ? { error: text ?? 'current_identity failed' } : { text };
    } catch (failure) {
      if (!/no connected MCP/.test(String(failure?.message ?? failure))) return { error: String(failure?.message ?? failure) };
    }
  }
  return { error };
}

async function pulse($) {
  if (polling) return;
  polling = true;
  try {
    const id = await $.session.id();
    const info = await $.session.info();
    const tail = await $.session.messages({ last: 1 });
    if (!Array.isArray(tail)) return;
    const state = { transcriptPath: info.transcriptPath, lastMessageId: tail.at(-1)?.uuid ?? null, status: info.state?.status ?? 'busy', correlations, finished, ready: info.state?.status === 'idle' && submitting === null && active === null };
    const bridge = extra => $.process.run(['ours-fleet', 'participation', 'claude-bridge', id], {
      stdin: JSON.stringify({ ...state, ...extra }), timeoutMs: 10000,
    });
    let response = await bridge({});
    if (response.exitCode !== 0) return;
    if (JSON.parse(response.stdout).identity === 'required') {
      // Fleet joins only the identity this session already uses: read it through the session's own
      // Ours MCP connection with the read-only current_identity tool. Fleet decides once; no retry.
      response = await bridge({ identity: await currentIdentity($) });
      if (response.exitCode !== 0) return;
    }
    const command = JSON.parse(response.stdout).command;
    if (!command || submitting !== null || active !== null) return;
    submitting = command.clientId;
    // Never claim terminal-local consent. The authenticated PWA Human supplies
    // these words; Claude keeps the plugin origin and its own native controls.
    $.prompt.submit({ text: command.text, asUser: true }).then(result => {
      if (result?.drop) finished.push({ clientId: command.clientId, outcome: 'cancelled' });
      submitting = null;
    }, () => {
      finished.push({ clientId: command.clientId, outcome: 'failed' });
      submitting = null;
    });
  } finally { polling = false; }
}

export function register(on) {
  on('session.start', ($, e, next) => {
    if (e.isInteractive) $.clock.every(1000, () => pulse($));
    return next(e);
  });
  on('session.append', ($, e, next) => {
    if (submitting && e.agentId === undefined && e.message.type === 'user' && e.origin.kind === 'plugin' && e.origin.name === 'ours-fleet-native') {
      correlations[e.uuid] = submitting;
      active = submitting;
    }
    return next(e);
  });
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined && active && activeTurn === null) activeTurn = e.turnId;
    return next(e);
  });
  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined && active && activeTurn === e.turnId) {
      finished.push({ clientId: active, outcome: e.isAborted ? 'cancelled' : e.reason === 'answer' ? 'completed' : 'failed' });
      active = null;
      activeTurn = null;
    }
    return next(e);
  });
}
