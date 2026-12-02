let polling = false;
// Set by the first failed bridge operation: this session's pulse stops and is never retried.
let stopped = null;
let submitting = null;
let active = null;
let activeTurn = null;
const correlations = {};
const finished = [];

// The Ours plugin's server, or a directly configured "ours" server.
const OURS_SERVERS = ['plugin:ours.network:ours', 'ours'];

let oursServer = null;

async function oursCall($, tool, args) {
  let error = 'no connected Ours MCP server in this session';
  for (const server of oursServer ? [oursServer] : OURS_SERVERS) {
    try {
      const result = await $.mcp.call(server, tool, args);
      oursServer = server;
      return result;
    } catch (failure) {
      error = String(failure?.message ?? failure);
      if (!/no connected MCP/.test(error)) break;
    }
  }
  return { isError: true, content: [{ type: 'text', text: error }] };
}

/**
 * One read-only Ours tool the Fleet App asked for, run on this session's own MCP only while current_identity
 * still shows the participant's identity, and read again afterwards.
 */
async function answer($, request) {
  const identity = async () => (await oursCall($, 'current_identity', {}))?.content?.find(item => item.type === 'text')?.text;
  const before = await identity();
  const expected = request.expect;
  if (typeof expected?.name !== 'string' || typeof expected?.cid !== 'string' || !before?.startsWith(`Bound to "${expected.name}" (${expected.cid})`))
    return { id: request.id, value: { before, result: { isError: true, content: [] } } };
  const result = await oursCall($, request.tool, request.arguments ?? {});
  const after = await identity();
  return { id: request.id, value: { before, result: { isError: !!result?.isError, content: result?.content }, after } };
}

// One App read at a time, off the pulse, so normal input and state keep flowing. A failed read only
// fails that request (the App reports it); it never stops this session's participation.
const ANSWER_LIMIT = 900 * 1024; // under the bridge's 1 MiB input cap
let reading = false;
function failed(request, before, text) {
  return { id: request.id, value: { before, result: { isError: true, content: [{ type: 'text', text }] } } };
}
function serve($, bridge, request) {
  if (reading || !['list_contacts', 'list_history'].includes(request?.tool)) return;
  reading = true;
  (async () => {
    let reply;
    try { reply = await answer($, request); }
    catch (error) { reply = failed(request, undefined, `the read could not run in this session (${error?.message ?? error})`); }
    if (JSON.stringify(reply).length > ANSWER_LIMIT)
      reply = failed(request, reply.value.before, 'the result is too large to hand to Fleet; request a smaller history page');
    try {
      const response = await bridge({ reads: [reply] });
      if (response.exitCode !== 0 && reply.value.result.isError !== true)
        await bridge({ reads: [failed(request, reply.value.before, 'Fleet could not accept the result')] });
    } catch { /* the App's own deadline reports it */ }
  })().finally(() => { reading = false; });
}

async function currentIdentity($) {
  let error = 'no connected Ours MCP server in this session';
  for (const server of OURS_SERVERS) {
    try {
      const result = await $.mcp.call(server, 'current_identity', {});
      oursServer = server;
      const text = result?.content?.find(item => item.type === 'text')?.text;
      return result?.isError ? { error: text ?? 'current_identity failed' } : { text };
    } catch (failure) {
      if (!/no connected MCP/.test(String(failure?.message ?? failure))) return { error: String(failure?.message ?? failure) };
    }
  }
  return { error };
}

function stop($, reason) {
  stopped = `Ours Fleet participation stopped for this session: ${reason}. Fleet will not retry; fix the cause, then restart or resume this Claude session.`;
  try { $.ui.log(stopped); } catch {}
}

async function bridged($, run) {
  let response;
  try { response = await run(); } catch (error) { stop($, `the Fleet bridge could not run (${error?.message ?? error})`); return undefined; }
  if (response.exitCode !== 0) {
    const detail = String(response.stderr ?? '').trim().split('\n').at(-1) || `exit code ${response.exitCode}`;
    stop($, `the Fleet bridge failed (${detail})`);
    return undefined;
  }
  try { return JSON.parse(response.stdout); } catch { stop($, 'the Fleet bridge returned an unreadable reply'); return undefined; }
}

async function pulse($) {
  if (polling || stopped) return;
  polling = true;
  try {
    const id = await $.session.id();
    const info = await $.session.info();
    const tail = await $.session.messages({ last: 1 });
    if (!Array.isArray(tail)) return;
    const state = { transcriptPath: info.transcriptPath, lastMessageId: tail.at(-1)?.uuid ?? null, status: info.state?.status ?? 'busy', correlations, finished, ready: info.state?.status === 'idle' && submitting === null && active === null, canRead: !reading };
    const bridge = extra => $.process.run(['ours-fleet', 'participation', 'claude-bridge', id], {
      stdin: JSON.stringify({ ...state, ...extra }), timeoutMs: 10000,
    });
    let reply = await bridged($, () => bridge({}));
    if (!reply) return;
    if (reply.identity === 'required') {
      // Fleet joins only the identity this session already uses: read it through the session's own
      // Ours MCP connection with the read-only current_identity tool. Fleet decides once; no retry.
      reply = await bridged($, async () => bridge({ identity: await currentIdentity($) }));
      if (!reply) return;
    }
    if (reply.read) serve($, bridge, reply.read);
    const command = reply.command;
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
  } catch (error) {
    stop($, `the session state could not be read (${error?.message ?? error})`);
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
