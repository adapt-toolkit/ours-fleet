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
// Tool approvals Claude puts to the person in this session, by exact tool_use_id. An ordinary ask is held open for one
// decision: from the App (delivered by Fleet for this exact id) or from the person in this terminal's Ours pane, whichever
// comes first. Choosing Claude's own prompt or an interruption hands it back to Claude unchanged (no infrastructure fault does); nothing is
// ever allowed without a decision. Other asks (rules, hooks, subagents) stay read-only in the App.
const asks = {};
const permissionOutcomes = [];
// Held asks: tool_use_id -> { pane, title, decide(choice) }.
const held = new Map();
// Holds parked because neither a child process nor the clock could wait between waiter retries. Each is woken (never
// polled) by its own abort signal, a choice in its Ours pane, or the next engine event in this session.
const parked = new Set();
function wakeParked() { for (const wake of [...parked]) wake(); }
// Each Fleet waiter runs at most this long (a $.process.run is capped at ten minutes); the plugin re-arms it, so a
// held request stays answerable until someone decides. A waiter that fails is an infrastructure fault, not a choice:
// the request stays held for the App (shown as reconnecting) and the waiter is retried with a backoff, for as long as
// the call lasts. Only the person's explicit choice of Claude's prompt, Fleet's answer that the session left Ours, or
// an interruption hands it back to Claude. No infrastructure fault does.
const WAIT_SLICE_MS = 9 * 60_000;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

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
          observesPermissions: true, answersPermissions: true, permissions: Object.values(asks), permissionOutcomes,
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

function settleAsk($, id, outcome, decidedBy) {
  if (typeof id !== 'string' || !asks[id]) return;
  delete asks[id];
  permissionOutcomes.push({ toolUseId: id, outcome, ...(decidedBy ? { decidedBy } : {}) });
  if (permissionOutcomes.length > 200) permissionOutcomes.splice(0, permissionOutcomes.length - 200);
  void pulse($);
}

// Who decided a request this session answered, until the call settles: 'app' or 'terminal'.
const decidedBy = new Map();

// Hold one exact request open until the first decision. There is one authority: Fleet's decision file for this exact
// request, claimed first-wins (the App's answer, or the person's choice in this terminal's Ours pane). The waiter
// returns whichever decision holds that file; the plugin applies only that. Allow and deny are returned to Claude as
// that decision. `native` (the person chose Claude's own prompt: the pane's button, or closing the pane) returns
// Claude's verdict unchanged, so Claude asks in its own prompt, and the ask is marked handed back.
//
// Faults never end the hold and never create a second authority:
// - A failing waiter: the ask is reported as reconnecting (the App keeps its Allow/Deny; an App decision is claimed
//   durably and applied once a waiter runs again) and the waiter is retried with a backoff.
// - A pane choice whose claim failed or timed out (it may or may not have been recorded): it is kept as pending and the
//   claim is retried. It is applied only through the waiter, so an earlier durable decision (say an App deny) stands.
// The waits run inside $.process.run, so the hook's budget stands still meanwhile. The pane and the App presentation
// are both retired before returning.
async function hold($, e, id, verdict, next) {
  const session = await $.session.id();
  const launch = await fleet($);
  const pane = 'ours-approval-' + createHashlessId(id);
  const item = { pane, title: asks[id]?.title ?? `Claude wants to use ${e.tool}`, pending: undefined };
  // Claim the person's choice in Fleet's decision file. Exit 0 (claimed) or 3 (another decision already stands) both
  // settle the attempt: the waiter then reports the one decision that holds. Anything else leaves it pending.
  const claim = async choice => {
    const result = await $.process.run([...launch, 'participation', 'claude-permission-decide', session, id, choice], { timeoutMs: 10_000 })
      .catch(() => undefined);
    const settled = !!result && (result.exitCode === 0 || result.exitCode === 3);
    if (settled && item.pending === choice) item.pending = undefined;
    return settled;
  };
  item.decide = async choice => {
    // Only the first choice in the pane counts; later presses cannot replace a pending one.
    if (item.pending) return;
    item.pending = choice;
    await claim(choice);
    item.wake?.();
  };
  held.set(id, item);
  const aborted = () => {
    void $.process.run([...launch, 'participation', 'claude-permission-decide', session, id, 'native', '--ended'], { timeoutMs: 4_000 }).catch(() => undefined);
  };
  next.signal?.addEventListener?.('abort', aborted, { once: true });
  let placed = false;
  try { placed = !!(await $.ui.open({ id: pane, title: 'Ours approval', focus: true, closeOnEscape: true }))?.isPlaced; }
  catch { placed = false; }
  void pulse($);
  const reconnecting = on => {
    if (!asks[id] || !!asks[id].reconnecting === on) return;
    if (on) asks[id].reconnecting = true; else delete asks[id].reconnecting;
    void pulse($);
  };
  let outcome = { decision: 'native', by: 'ended' };
  try {
    if (!placed) $.ui.log('Ours: this approval is waiting for your answer in Ours App.');
    for (let failures = 0; !next.signal?.aborted;) {
      // A pane choice not yet recorded is claimed again before waiting; the waiter then returns the winner.
      if (item.pending) await claim(item.pending);
      let row;
      try {
        // While a choice is pending, wait in short slices so its claim is retried promptly.
        const slice = item.pending ? RETRY_MS[0] : WAIT_SLICE_MS;
        const result = await $.process.run([...launch, 'participation', 'claude-permission-wait', session, id, '--timeout-ms', String(slice)],
          { timeoutMs: slice + 15_000 });
        if (result.exitCode === 0) row = JSON.parse(result.stdout.trim().split('\n').at(-1) || '{}');
      } catch { row = undefined; }
      if (row?.toolUseId === id && row.decision === 'native' && row.by === 'timeout') {
        if (!item.pending) { failures = 0; reconnecting(false); }
        continue;
      }
      // The decision file's winner, or `ended`: Fleet's answer that this session no longer takes part (withdrawn, or
      // Claude exiting), so there is no App to answer and Claude's own prompt takes over.
      if (row?.toolUseId === id && ['allow', 'deny', 'native'].includes(row.decision)) { outcome = row; break; }
      // A waiter that failed outright is retried; nothing was decided.
      if (failures === 0) $.ui.log(placed
        ? 'Ours: lost the connection to Ours App for this approval; reconnecting. You can still answer it in the Ours pane.'
        : 'Ours: lost the connection to Ours App for this approval; reconnecting.');
      reconnecting(true);
      const wait = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)];
      try {
        // A sleep that could not run its wait (any nonzero exit) is treated like one that could not start, so a
        // failing waiter is never retried without the backoff in between.
        const slept = await $.process.run(['sleep', String(wait / 1000)], { timeoutMs: wait + 5_000 });
        if (slept?.exitCode !== 0) throw new Error('sleep did not complete');
      } catch {
        // No child process could start: wait on the clock instead. This spends the hook's own budget; the hold still
        // never ends by itself (the engine's budget, an interruption or a decision does).
        try { await $.clock.sleep(wait, { signal: next.signal }); }
        catch {
          // Interrupted, or the clock cannot wait either. Then the hold parks instead of retrying at once: still held,
          // answerable and reported reconnecting (an App answer is recorded durably in Fleet's first-wins decision file
          // and applied when the waiter runs again). Nothing is decided here; no busy loop. It wakes on its abort, a
          // choice in its Ours pane, or the next engine event in this session, then runs the waiter once more.
          if (!next.signal?.aborted) {
            if (!item.parkedLogged) { item.parkedLogged = true; $.ui.log('Ours: cannot wait between reconnect attempts here; trying again at the next activity in this session. You can still answer in the Ours pane.'); }
            await new Promise(resolve => {
              const wake = () => {
                parked.delete(wake); item.wake = undefined;
                next.signal?.removeEventListener?.('abort', wake);
                resolve();
              };
              parked.add(wake); item.wake = wake;
              next.signal?.addEventListener?.('abort', wake, { once: true });
              // A new pane choice wakes it from item.decide; a choice already pending is retried at the next wake.
              if (next.signal?.aborted) wake();
            });
          }
        }
      }
    }
  } finally {
    next.signal?.removeEventListener?.('abort', aborted);
    item.wake?.();
    held.delete(id);
    try { await $.ui.close({ id: pane }); } catch { /* already closed or no surface */ }
  }
  if (asks[id]) {
    if (outcome.decision === 'allow' || outcome.decision === 'deny') asks[id].decided = outcome.by === 'app' ? 'app' : 'terminal';
    // Claude's prompt takes over: by the person's choice, or because the session no longer takes part in Ours.
    else if (!next.signal?.aborted) asks[id].handedBack = outcome.by === 'ended' ? 'ended' : 'person';
    delete asks[id].answerable;
    delete asks[id].reconnecting;
  }
  void pulse($);
  if (next.signal?.aborted) return verdict;
  if (outcome.decision === 'allow' || outcome.decision === 'deny') {
    const by = outcome.by === 'app' ? 'app' : 'terminal';
    decidedBy.set(id, by);
    const where = by === 'app' ? 'in Ours App' : 'in the Ours approval pane';
    return outcome.decision === 'allow'
      ? { decision: 'allow', reason: `Allowed once ${where}` }
      : { decision: 'deny', reason: `Denied ${where}` };
  }
  return verdict;
}

// Pane ids allow 1-64 letters, digits, `_` and `-`; a tool_use_id may hold dots or exceed that.
function createHashlessId(id) {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_');
  return safe.length <= 50 ? safe : safe.slice(0, 25) + safe.slice(-25);
}

export function register(on) {
  // Closing a held request's pane (its close mark or Escape) is choosing Claude's own prompt, never a verdict.
  on('ui.close', async ($, e, next) => {
    wakeParked();
    const item = [...held.values()].find(row => row.pane === e.id);
    if (item && e.origin?.kind === 'person') await item.decide('native');
    return next(e);
  });
  // The terminal's Ours pane for a held request: one explicit choice, or Claude's own prompt.
  on('ui.render', { component: 'Pane' }, ($, e, next) => {
    const ask = [...held.entries()].find(([, item]) => item.pane === e.requestId);
    if (!ask) return next(e);
    const [, item] = ask;
    const { Box, Text, Button } = $.ui.resolve(e);
    return Box({ flexDirection: 'column', children: [
      Text({ children: [item.title] }),
      Text({ children: ['You can also answer this in Ours App. The first answer counts.'] }),
      Button({ key: 'allow', label: 'Allow once', hotkey: 'a', onPress: () => item.decide('allow') }),
      Button({ key: 'deny', label: 'Deny', hotkey: 'd', onPress: () => item.decide('deny') }),
      Button({ key: 'native', label: "Use Claude's prompt", hotkey: 'c', onPress: () => item.decide('native') }),
    ] });
  });
  // An ordinary ask to the person is held for one decision (App or this terminal's Ours pane). Every other verdict,
  // and every ask that is not ordinary, is returned unchanged.
  on('tool.check', async ($, e, next) => {
    wakeParked();
    const verdict = await next(e);
    const id = e.tool_use_id;
    let ordinary = false;
    try {
      if (verdict?.decision === 'ask' && e.approver === 'person' && typeof id === 'string' && !asks[id]) {
        // Asks from a rule, hook, setting or plugin, from a subagent, or with an approval ceiling keep Claude's own prompt.
        ordinary = !e.agentId && !e.op && !e.ceiling && !e.isCeilingUnread
          && !verdict.rule && !verdict.hook && !verdict.setting && !verdict.plugin;
        asks[id] = { toolUseId: id, tool: String(e.tool), title: askTitle(e.tool, e.input), at: Date.now(), ...(ordinary ? { answerable: true } : {}) };
        void pulse($);
      }
    } catch { ordinary = false; }
    if (!ordinary) return verdict;
    return hold($, e, id, verdict, next);
  });
  // Claude runs the exact call only after the person approved it.
  on('tool.run', ($, e, next) => { wakeParked(); settleAsk($, e.tool_use_id, 'approved', decidedBy.get(e.tool_use_id)); return next(e); });
  // A call that ends without running (refused in the terminal, interrupted, the session closing) retires its ask.
  on('tool.call', async ($, e, next) => {
    wakeParked();
    const id = e.tool_use_id;
    next.signal?.addEventListener?.('abort', () => settleAsk($, id, 'ended'), { once: true });
    try {
      const result = await next(e);
      if (result?.deny && decidedBy.has(id)) settleAsk($, id, 'denied', decidedBy.get(id));
      return result;
    } finally { settleAsk($, id, 'ended'); decidedBy.delete(id); }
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
