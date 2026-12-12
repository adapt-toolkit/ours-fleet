// Event-driven bridge between this Claude session and the local Ours Fleet.
//
// Nothing runs on a timer. One long-lived `claude-watch` child per session says "input" when the App queues a
// prompt (and keeps Fleet's heartbeat); the one-shot `claude-bridge` exchange runs only when something
// happened: the session started or joined, a turn started or ended, a message was appended, or input arrived.

let launcher = null;
let polling = false;
let again = false;
let turnActive = false;
let submitting = null;
let active = null;
let activeTurn = null;
let quietTurn = false;
let chatActivityAt;
const quietMessages = new Map();
const ordinaryPrompts = new Set();
let lastFailure = null;
const correlations = {};
const finished = [];
// Tool approvals Claude puts to the person in this session, by exact tool_use_id, shown read-only in the App. The App
// never answers them: the native prompt stays the only approver. An ask leaves when Claude runs the tool (approved) or
// the call ends without running (denied, interrupted or closed: no verdict is claimed for those).
const asks = {};
const permissionOutcomes = [];

// Run Fleet with the absolute Node and entry its participation hook was installed with. The session's PATH may
// resolve another `node` (an older system one) that Fleet refuses, which made every bridge call exit 1.
async function fleet($) {
  if (launcher) return launcher;
  const hooks = await $.settings.read({ key: 'hooks' }).catch(() => undefined);
  for (const entries of Object.values(hooks ?? {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : []) {
        if (hook?.type === 'command' && typeof hook.command === 'string' && Array.isArray(hook.args)
          && hook.args.length === 3 && hook.args[1] === 'participation' && hook.args[2] === 'hook') {
          launcher = [hook.command, hook.args[0]];
          return launcher;
        }
      }
    }
  }
  launcher = ['ours-fleet'];
  return launcher;
}

function failed($, text) {
  const reason = String(text ?? '').trim().split('\n').filter(Boolean).at(-1) || 'no detail';
  // One visible line per distinct failure; every occurrence goes to the debug log.
  $.ui.log(`Ours Fleet bridge: ${reason}`, { to: 'debug' });
  if (reason !== lastFailure) $.ui.log(`Ours Fleet could not exchange state with this session: ${reason}`);
  lastFailure = reason;
}

async function pulse($) {
  if (polling) { again = true; return; }
  polling = true;
  try {
    do {
      again = false;
      const id = await $.session.id();
      const info = await $.session.info();
      const tail = await $.session.messages({ last: 1 });
      if (!Array.isArray(tail)) return;
      const ready = !turnActive && submitting === null && active === null;
      const feedReplyMessages = [...quietMessages].slice(0, 100).map(([id, clientId]) => ({ id, clientId }));
      const ordinaryPromptIds = [...ordinaryPrompts].slice(0, 100);
      const response = await $.process.run([...await fleet($), 'participation', 'claude-bridge', id], {
        stdin: JSON.stringify({ transcriptPath: info.transcriptPath, lastMessageId: tail.at(-1)?.uuid ?? null,
          status: Object.keys(asks).length ? 'waiting' : turnActive ? 'busy' : 'idle', correlations, finished, ready,
          observesPermissions: true, permissions: Object.values(asks), permissionOutcomes,
          feedReplySupport: true, feedReplyMessages, ordinaryPromptIds,
          ...(quietMessages.size > feedReplyMessages.length || ordinaryPrompts.size > ordinaryPromptIds.length
            ? { feedReplyMore: true } : {}), chatActivityAt }),
        timeoutMs: 10000,
      });
      if (response.exitCode !== 0) { failed($, response.stderr || `exit code ${response.exitCode}`); return; }
      lastFailure = null;
      const { command, feedReplyReportAccepted } = JSON.parse(response.stdout);
      if (feedReplyReportAccepted) {
        for (const { id } of feedReplyMessages) quietMessages.delete(id);
        for (const id of ordinaryPromptIds) ordinaryPrompts.delete(id);
        if (quietMessages.size || ordinaryPrompts.size) again = true;
      }
      if (!command || submitting !== null || active !== null) continue;
      submitting = command;
      // Never claim terminal-local consent. The authenticated App Human supplies
      // these words; Claude keeps the plugin origin and its own native controls.
      $.prompt.submit({ text: command.text, asUser: true }).then(result => {
        if (result?.drop) { finished.push({ clientId: command.clientId, outcome: 'cancelled' }); void pulse($); }
        submitting = null;
      }, () => {
        finished.push({ clientId: command.clientId, outcome: 'failed' });
        submitting = null;
        void pulse($);
      });
    } while (again);
  } catch (error) {
    failed($, error?.message ?? error);
  } finally { polling = false; }
}

async function watch($) {
  const id = await $.session.id();
  const child = $.process.spawn({ argv: [...await fleet($), 'participation', 'claude-watch', id] });
  let buffer = '';
  for await (const piece of child) {
    if (piece.stream === 'stderr') { failed($, piece.text); continue; }
    if (piece.stream !== 'stdout') continue;
    buffer += piece.text;
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === 'joined' || line === 'input') void pulse($);
    }
  }
}

// A session the Claude desktop app runs. Claude sets CLAUDECODE=1 and CLAUDE_CODE_CHILD_SESSION=1 for the commands it
// runs, so a one-shot `claude -p` started from inside a desktop session inherits the desktop entrypoint but also these
// markers, and is excluded.
async function desktop($) {
  try {
    return (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop'
      && !(await $.env.get('CLAUDECODE')) && !(await $.env.get('CLAUDE_CODE_CHILD_SESSION'));
  } catch { return false; }
}

// The one headless runtime Fleet itself opened for this exact session from the App (an Agent SDK stream that stays
// open between turns). Fleet marks it with the session's own UUID and a Fleet-issued activation; any other SDK, -p or
// nested run, including one started from inside this session, is not admitted.
async function fleetHosted($) {
  try {
    const marked = await $.env.get('OURS_FLEET_HOSTED_SESSION');
    return !!marked && marked === await $.session.id() && !!(await $.env.get('OURS_NATIVE_ACTIVATION'))
      && !(await $.env.get('CLAUDECODE')) && !(await $.env.get('CLAUDE_CODE_CHILD_SESSION'));
  } catch { return false; }
}

// The tool and its target, never the full content (what the person is approving in the terminal).
function askTitle(tool, input) {
  const text = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const target = input && typeof input === 'object'
    ? text(input.command) || text(input.file_path) || text(input.notebook_path) || text(input.path) || text(input.url) || text(input.pattern) : '';
  const title = target ? `Claude wants to use ${tool}: ${target}` : `Claude wants to use ${tool}`;
  return title.length > 300 ? title.slice(0, 299) + '…' : title;
}

function settleAsk($, id, outcome) {
  if (typeof id !== 'string' || !asks[id]) return;
  delete asks[id];
  permissionOutcomes.push({ toolUseId: id, outcome });
  if (permissionOutcomes.length > 200) permissionOutcomes.splice(0, permissionOutcomes.length - 200);
  void pulse($);
}

export function register(on) {
  // Observe only: the verdict below is returned unchanged, so Claude's own prompt asks exactly as it would anyway.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e);
    try {
      if (verdict?.decision === 'ask' && e.approver === 'person' && typeof e.tool_use_id === 'string' && !asks[e.tool_use_id]) {
        asks[e.tool_use_id] = { toolUseId: e.tool_use_id, tool: String(e.tool), title: askTitle(e.tool, e.input), at: Date.now() };
        void pulse($);
      }
    } catch { /* observing never changes the decision */ }
    return verdict;
  });
  // Claude runs the exact call only after the person approved it.
  on('tool.run', ($, e, next) => { settleAsk($, e.tool_use_id, 'approved'); return next(e); });
  // A call that ends without running (refused in the terminal, interrupted, the session closing) retires its ask.
  on('tool.call', async ($, e, next) => {
    const id = e.tool_use_id;
    next.signal?.addEventListener?.('abort', () => settleAsk($, id, 'ended'), { once: true });
    try { return await next(e); } finally { settleAsk($, id, 'ended'); }
  });
  on('session.start', async ($, e, next) => {
    const started = await next(e);
    // The Claude desktop app drives a long-lived stream-json session that reports isInteractive false, yet accepts
    // queued turns like the terminal REPL, and so does the runtime Fleet hosts for an App resume. Other
    // non-interactive runs (-p, SDK) get no watcher. The watcher exits
    // with its Claude process, so the App sees the session as unreachable once the process is gone.
    if (e.isInteractive || await desktop($) || await fleetHosted($)) {
      void pulse($);
      void watch($).catch(error => failed($, `the Fleet watcher stopped (${error?.message ?? error})`));
    }
    return started;
  });
  on('session.append', ($, e, next) => {
    if (e.agentId === undefined) {
      const current = e.message.type === 'user' && e.origin.kind === 'plugin'
        && e.origin.name === 'ours-fleet-native' ? submitting : null;
      if (current) {
        correlations[e.uuid] = current.clientId;
        active = current.clientId;
        quietTurn = !!current.feedReply;
        if (quietTurn) quietMessages.set(e.uuid, active);
      }
      if (!current?.feedReply && e.door === 'prompt' && e.message.type === 'user' && !e.message.isMeta) {
        // Only an explicitly observed new ordinary prompt closes a Feed attribution fence.
        ordinaryPrompts.add(e.uuid);
        quietTurn = false;
      }
      const quietResponse = e.message.type === 'assistant' && e.origin.kind === 'model'
        && active && activeTurn !== null && quietTurn;
      if (quietResponse) quietMessages.set(e.uuid, active);
      else if (!current?.feedReply && !e.message.isMeta && (e.door === 'prompt' || e.door === 'response')
          && e.message.content.some(block => block.type === 'text' && block.text)) chatActivityAt = new Date().toISOString();
    }
    const result = next(e);
    if (e.agentId === undefined) void pulse($);
    return result;
  });
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      turnActive = true;
      if (active && activeTurn === null) activeTurn = e.turnId;
      void pulse($);
    }
    return next(e);
  });
  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      turnActive = false;
      if (active && activeTurn === e.turnId) {
        finished.push({ clientId: active, outcome: e.reason === 'aborted' ? 'cancelled' : e.reason === 'answer' ? 'completed' : 'failed' });
        active = null;
        activeTurn = null;
        quietTurn = false;
      }
      void pulse($);
    }
    return next(e);
  });
}
