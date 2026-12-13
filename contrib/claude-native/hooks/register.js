// Event-driven bridge between this Claude session and the local Ours Fleet.
//
// Nothing runs on a timer. One long-lived `claude-watch` child per session says "input" when the App queues a
// prompt (and keeps Fleet's heartbeat); the one-shot `claude-bridge` exchange runs only when something
// happened: the session started or joined, a turn started or ended, a message was appended, or input arrived.

let launcher = null;
// The Ours update control. This module's own version (its manifest, read from the directory Claude loaded it from),
// the version of the release the hook settings name now (the installer writes them for each release), and one
// Owner-requested reload of this session's plugins at a time. A failure is reported once, then cleared.
let loadedVersion;
let versions = { pluginVersion: null, installedPluginVersion: null };
let refreshingVersions = false;
let reloading = false;
let reloadFailure = null;
let polling = false;
let again = false;
let turnActive = false;
// The running main-loop turn's id: the only turn an App interrupt may end (fenced by Fleet and checked here).
let mainTurn = null;
// The App's Finish: handled once per request; a failed attempt is reported once in the next exchange.
const finishes = new Set();
let finishFailure = null;
// Where this session runs, for the App's wording (Claude app or a terminal); null until known.
let client = null;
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
// Tool approvals Claude puts to the person in this session. Claude's own (stock) prompt is shown and stays the person's;
// Ours answers the same prompt remotely, one decision for one request, whoever answers first.
// - Native path (the default). `tool.check` only records each person ask by its exact tool_use_id (`pending`) and
//   returns Claude's verdict untouched, so auto mode's classifier and every other mode decide as they would without
//   Ours. When Claude then shows its prompt, the `classic.PermissionRequest` hook races it (official: the hook runs
//   while the dialog is open) and binds to the one pending call with that tool and those arguments, which gives the
//   request its exact tool_use_id for retirement. The App's answer goes back through that same invocation (its own id,
//   `perm-<n>-<random>`, claimed first-wins in Fleet's decision file). Claude's "No" or an interruption aborts the
//   invocation; Claude's "Yes" runs the exact call, and `tool.run` for that tool_use_id retires the request.
// - Exact-ID fallback. A call whose tool and arguments equal another call still pending cannot be bound to a prompt
//   uniquely, so in a mode whose asks are the person's it is held at `tool.check` by its exact tool_use_id for one
//   decision (the App, or this terminal's Ours pane), as before. Nothing is ever allowed without a decision.
// - Asks from a rule, hook, setting or plugin, from a subagent, or under a ceiling stay read-only in the App.
const asks = {};
const permissionOutcomes = [];
// Held asks: tool_use_id -> { pane, title, decide(choice) }.
const held = new Map();
// Person asks seen at tool.check, by exact tool_use_id, until their call settles: { id, tool, input, ordinary, bound }.
const pending = new Map();
// Prompts Claude shows, mirrored to Ours while open: request id -> { id, tool, input, call, answered, by, done, winner, wakers }.
const open = new Map();
let requestSeq = 0;
// Calls that ran (by tool_use_id) until their tool.call settles.
const ran = new Set();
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

// The permission modes whose asks go to the person. Core's `tool.check` verdict `ask` means "put it to this mode's
// decider" and is reached before that decider runs (official mods events docs): in `auto` mode the decider is the
// classifier, so an `ask` there is not a question for the person and must never be held for one; `dontAsk` refuses and
// `bypassPermissions` never asks. Holding every `ask` regardless of mode was the Auto -> Manual -> Auto regression:
// every Auto session (new or switched back) still put the classifier's calls to the person in Ours.
const PERSON_MODES = new Set(['default', 'acceptEdits', 'plan']);
// The session's current permission mode, read when it is needed (the engine's own value, as it stands in the main
// conversation). Unknown (a host that serves none, or a failed read) reads as "not the person's": Claude's own prompt
// and verdict then stand unchanged, and nothing is held.
async function currentMode($) {
  try { return (await $.state.get({ plugin: 'engine', key: 'mode' }))?.value; } catch { return undefined; }
}
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

// Run Fleet with the absolute Node and entry its participation hook was installed with. The session's PATH may
// resolve another `node` (an older system one) that Fleet refuses, which made every bridge call exit 1.
async function hookLauncher($) {
  const hooks = await $.settings.read({ key: 'hooks' }).catch(() => undefined);
  for (const entries of Object.values(hooks ?? {})) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : []) {
        if (hook?.type === 'command' && typeof hook.command === 'string' && Array.isArray(hook.args)
          && hook.args.length === 3 && typeof hook.args[0] === 'string' && hook.args[1] === 'participation' && hook.args[2] === 'hook')
          return [hook.command, hook.args[0]];
      }
    }
  }
  return null;
}
async function fleet($) {
  if (launcher) return launcher;
  launcher = await hookLauncher($);
  // Not cached when absent: the installer writes these hook settings just after installing the plugin, and installing
  // loads the plugin into running sessions (S1), which may look first; the next call reads the settings again.
  return launcher ?? ['ours-fleet'];
}

const manifestVersion = async ($, path) => {
  try {
    const version = JSON.parse(String(await $.fs.read(path)))?.version;
    return typeof version === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(version) ? version : null;
  } catch { return null; }
};
// The version of the module that is actually running: its own manifest, never the installed one.
async function ownVersion($) {
  if (loadedVersion === undefined) {
    // Spelled exactly $.plugin.root: Claude validates how a module reaches $ and refuses other spellings.
    let root = null;
    try { root = $.plugin.root; } catch { root = null; }
    loadedVersion = typeof root === 'string' && root ? await manifestVersion($, `${root}/.claude-plugin/plugin.json`) : null;
  }
  return loadedVersion;
}
// The release the hook settings name now: <package>/dist/cli.js -> <package>/contrib/claude-native.
async function installedVersion($) {
  const current = await hookLauncher($);
  const pkg = current?.[1].replace(/\/[^/]+\/[^/]+$/, '');
  return pkg && pkg !== current[1] ? manifestVersion($, `${pkg}/contrib/claude-native/.claude-plugin/plugin.json`) : null;
}

// Read off the state-capture path (a report is never delayed by them); a change is reported by one more exchange, so
// a replacement module's version reaches Fleet without waiting for other activity.
async function refreshVersions($) {
  if (refreshingVersions) return;
  refreshingVersions = true;
  try {
    const next = { pluginVersion: await ownVersion($), installedPluginVersion: await installedVersion($) };
    const changed = next.pluginVersion !== versions.pluginVersion || next.installedPluginVersion !== versions.installedPluginVersion;
    versions = next;
    if (changed) void pulse($);
  } catch { /* reported as unknown */ } finally { refreshingVersions = false; }
}

// Fleet hands this session one Owner-requested reload, only while it is ready for App input (idle, nothing being
// submitted). Claude's own /reload-plugins runs it, queued by Claude until the session is idle and recorded in the
// transcript as a local command; the reloaded plugin starts a new watcher, whose version Fleet confirms.
function reload($) {
  if (reloading) return;
  reloading = true;
  $.command.run({ command: 'reload-plugins' }).then(() => { reloading = false; }, error => {
    reloading = false;
    reloadFailure = String(error?.message ?? error ?? 'reload failed').slice(0, 200) || 'reload failed';
    failed($, `the Ours update could not be applied in this session (${reloadFailure})`);
    void pulse($);
  });
}

// Finish from the App: end this session the way the person would. A running main-loop turn is ended first, then the
// built-in /exit runs (queued until the session is idle). Fleet confirms success only by the session actually ending.
async function finishSession($) {
  try {
    const commands = await $.command.list();
    if (!commands.some(c => c.name === 'exit' && c.source === 'builtin')) throw new Error('the built-in /exit command is unavailable in this session');
    if (turnActive && mainTurn) await $.turn.abort({ turnId: mainTurn }).catch(() => {});
    await $.command.run({ command: 'exit' });
  } catch (error) {
    finishFailure = String(error?.message ?? error ?? 'finish failed').slice(0, 200) || 'finish failed';
    void pulse($);
  }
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
      void refreshVersions($);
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
          interruptSupport: true, turnId: turnActive ? mainTurn : null,
          finishSupport: true, ...(finishFailure ? { finishFailure } : {}), ...(client ? { client } : {}),
          reloadSupport: true, ...versions,
          ...(reloadFailure ? { reloadFailure } : {}),
          ...(quietMessages.size > feedReplyMessages.length || ordinaryPrompts.size > ordinaryPromptIds.length
            ? { feedReplyMore: true } : {}), chatActivityAt }),
        timeoutMs: 10000,
      });
      if (response.exitCode !== 0) { failed($, response.stderr || `exit code ${response.exitCode}`); return; }
      lastFailure = null;
      const reportedFailure = reloadFailure;
      const reportedFinishFailure = finishFailure;
      const { command, feedReplyReportAccepted, reload: reloadNow, interrupt, finish } = JSON.parse(response.stdout);
      if (reportedFinishFailure && finishFailure === reportedFinishFailure) finishFailure = null;
      if (finish && typeof finish.requestId === 'string' && !finishes.has(finish.requestId)) {
        finishes.add(finish.requestId);
        void finishSession($);
      }
      // The App's one fixed interrupt: end the main-loop turn only if it is still the exact turn Fleet named.
      if (interrupt && typeof interrupt.turnId === 'string' && turnActive && interrupt.turnId === mainTurn)
        $.turn.abort({ turnId: mainTurn }).catch(() => {});
      if (reportedFailure && reloadFailure === reportedFailure) reloadFailure = null;
      if (reloadNow === true && !command && submitting === null && active === null) { reload($); continue; }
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
      // The first-wins decision file's winner for one request (an App-only answer included): applied to that exact
      // held request, whose pane wait is then closed. Rows for requests not held are ignored.
      else if (line.startsWith('decided ')) {
        let row; try { row = JSON.parse(line.slice('decided '.length)); } catch { row = undefined; }
        const item = row && held.get(row.toolUseId);
        if (item && !item.winner) { item.won(row); void $.ui.close({ id: item.pane }).catch(() => {}); }
        open.get(row?.toolUseId)?.won(row);
      }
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

function settleAsk($, id, outcome, decidedBy, extra = {}) {
  if (typeof id !== 'string' || !asks[id]) return;
  delete asks[id];
  permissionOutcomes.push({ toolUseId: id, outcome, ...(decidedBy ? { decidedBy } : {}), ...extra });
  if (permissionOutcomes.length > 200) permissionOutcomes.splice(0, permissionOutcomes.length - 200);
  void pulse($);
}

// Who decided a request this session answered, until the call settles: 'app' or 'terminal'.
const decidedBy = new Map();
// The decision this session applied to a request (allow or deny), until the call settles. A call that ends without
// running after a deny was refused by that decision, whatever shape the engine gives its result: Claude Code 2.1.341
// settles its own permission denial without the hook-style `deny` (N8 C2), so the shape alone cannot say it.
const appliedDecision = new Map();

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
  const item = { pane, title: asks[id]?.title ?? `Claude wants to use ${e.tool}`, pending: undefined, winner: undefined, wakers: new Set() };
  // Wakes every wait of this hold that is racing for it: the winner arrived (watcher or pane close) or the request
  // was interrupted.
  item.nudge = () => { for (const wake of [...item.wakers]) wake(); };
  // Any wait of this hold, ended early by a nudge. The wait itself is not cancelled (process.run takes no signal); a
  // Fleet waiter returns as soon as the decision file has a winner, and a backoff sleep ends on its own.
  const race = work => {
    let wake;
    const woken = new Promise(resolve => { wake = () => resolve({ woken: true }); item.wakers.add(wake); });
    return Promise.race([work, woken]).finally(() => item.wakers.delete(wake));
  };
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
    // A parked hold retries now; a running Fleet waiter returns by itself once the decision file has a winner.
    item.wakePark?.();
  };
  // The one durable winner, as Fleet's first-wins decision file holds it for this exact request, reported by the
  // session's claude-watch child. Only such a row decides (or the Fleet waiter's own row); a pane's close value never
  // does: a ui.open hook may answer or rewrite it, so it is not proof of the decision file.
  item.won = row => {
    if (item.winner || row?.toolUseId !== id || !['allow', 'deny', 'native'].includes(row.decision)) return;
    item.winner = row;
    item.nudge();
  };
  held.set(id, item);
  const aborted = () => {
    item.nudge();
    void $.process.run([...launch, 'participation', 'claude-permission-decide', session, id, 'native', '--ended'], { timeoutMs: 4_000 }).catch(() => undefined);
  };
  next.signal?.addEventListener?.('abort', aborted, { once: true });
  // The hold waits on its own pane's close (`wait`): the official contract stops the hook's clock for it as for
  // $.ui.ask, and the 20-minute $-call limit on tool.check does not count meanwhile; an aborted turn or an unload closes
  // it. An App-only decision reaches the hold through the session's claude-watch child (see watch), which applies the
  // decision file's winner and then closes the pane, so it completes with no terminal action and no other activity. Where no surface places panes it answers at once (isPlaced false) and the Fleet
  // waiter loop below is the only wait (then the hook's limits apply as they stand). The pane wait only keeps the
  // hold's lifetime; whatever value its close carries is ignored.
  const paneWait = Promise.resolve()
    .then(() => $.ui.open({ id: pane, title: 'Ours approval', focus: true, closeOnEscape: true, wait: true }))
    .then(result => result, () => ({ isPlaced: false }));
  let placed = false;
  try { placed = !!(await $.ui.panes())?.find?.(row => row.id === pane)?.isPlaced; } catch { placed = false; }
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
      if (item.winner) { outcome = item.winner; break; }
      // A pane choice not yet recorded is claimed again before waiting; the waiter then returns the winner.
      if (item.pending) await claim(item.pending);
      if (item.winner) { outcome = item.winner; break; }
      let row;
      try {
        // While a choice is pending, wait in short slices so its claim is retried promptly.
        const slice = item.pending ? RETRY_MS[0] : WAIT_SLICE_MS;
        const result = await race($.process.run([...launch, 'participation', 'claude-permission-wait', session, id, '--timeout-ms', String(slice)],
          { timeoutMs: slice + 15_000 }));
        if (result?.woken) continue;
        if (result.exitCode === 0) row = JSON.parse(result.stdout.trim().split('\n').at(-1) || '{}');
      } catch { row = undefined; }
      if (row?.toolUseId === id && row.decision === 'native' && row.by === 'timeout') {
        if (!item.pending) { failures = 0; reconnecting(false); }
        continue;
      }
      // The decision file's winner, or `ended`: Fleet's answer that this session no longer takes part (withdrawn, or
      // Claude exiting), so there is no App to answer and Claude's own prompt takes over.
      if (row?.toolUseId === id && ['allow', 'deny', 'native'].includes(row.decision)) { outcome = item.winner ?? row; break; }
      // A waiter that failed outright is retried; nothing was decided.
      if (failures === 0) $.ui.log(placed
        ? 'Ours: lost the connection to Ours App for this approval; reconnecting. You can still answer it in the Ours pane.'
        : 'Ours: lost the connection to Ours App for this approval; reconnecting.');
      reconnecting(true);
      const wait = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)];
      try {
        // A sleep that could not run its wait (any nonzero exit) is treated like one that could not start, so a
        // failing waiter is never retried without the backoff in between.
        const slept = await race($.process.run(['sleep', String(wait / 1000)], { timeoutMs: wait + 5_000 }));
        if (!slept?.woken && slept?.exitCode !== 0) throw new Error('sleep did not complete');
      } catch {
        // No child process could start: wait on the clock instead. This spends the hook's own budget; the hold still
        // never ends by itself (the engine's budget, an interruption or a decision does).
        try { await race($.clock.sleep(wait, { signal: next.signal })); }
        catch {
          // Interrupted, or the clock cannot wait either. Then the hold parks instead of retrying at once: still held,
          // answerable and reported reconnecting. Nothing is decided here; no busy loop. A winner reported by the
          // session's claude-watch child (an App-only answer) ends it and is applied directly; so do its abort, a choice
          // in its Ours pane and its pane's close. The next engine event in this session wakes it for one more waiter
          // attempt. While its pane wait is open the hook's clock stands still (official contract); with no pane
          // (no surface) this park spends the hook's own time, and the hook's limits apply.
          if (!next.signal?.aborted && !item.winner) {
            if (!item.parkedLogged) { item.parkedLogged = true; $.ui.log('Ours: cannot wait between reconnect attempts here; an answer in Ours App or in the Ours pane still applies.'); }
            await new Promise(resolve => {
              const wake = () => {
                parked.delete(wake); item.wakers.delete(wake); item.wakePark = undefined;
                next.signal?.removeEventListener?.('abort', wake);
                resolve();
              };
              parked.add(wake); item.wakers.add(wake); item.wakePark = wake;
              next.signal?.addEventListener?.('abort', wake, { once: true });
              // A new pane choice or a winner nudges it; a choice already pending is retried at the next wake.
              if (next.signal?.aborted || item.winner) wake();
            });
          }
        }
      }
    }
  } finally {
    next.signal?.removeEventListener?.('abort', aborted);
    item.nudge();
    held.delete(id);
    // Closing an id that is not open is left alone (official contract), so this is safe after any pane close.
    try { await $.ui.close({ id: pane }); } catch { /* no surface */ }
    void paneWait;
  }
  if (asks[id]) {
    if (outcome.decision === 'allow' || outcome.decision === 'deny') asks[id].decided = outcome.by === 'app' ? 'app' : 'terminal';
    // Claude's prompt takes over: by the person's choice, or because the session no longer takes part in Ours.
    // A switch to a mode whose asks are not the person's (`mode`) is named as such, never as the person's choice.
    else if (!next.signal?.aborted) asks[id].handedBack = outcome.by === 'ended' ? 'ended' : item.modeHandBack ? 'mode' : 'person';
    delete asks[id].answerable;
    delete asks[id].reconnecting;
  }
  void pulse($);
  if (next.signal?.aborted) return verdict;
  if (outcome.decision === 'allow' || outcome.decision === 'deny') {
    const by = outcome.by === 'app' ? 'app' : 'terminal';
    decidedBy.set(id, by);
    appliedDecision.set(id, outcome.decision);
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

// Arguments in one canonical form (keys sorted), so equal arguments compare equal however they were built.
function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canon(value[key])]));
  return value;
}
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
// Retires one open request once: reported with how it left, and its wait (if any) woken.
function retire($, item, outcome, by, extra) {
  if (item.done) return;
  item.done = true;
  open.delete(item.id);
  for (const wake of [...item.wakers]) wake();
  settleAsk($, item.id, outcome, by, extra);
}
// Unbound prompts (several identical calls pending, auto mode) cannot be tied to the call that settles. When the last
// pending call with their tool and arguments settles, none of them can still be open in Claude: all are retired. One
// the App answered is reported unattributed (the App's answer was sent; whose answer Claude applied is unknown), never
// as the App's decision; one nobody answered here ended. Before that, nothing is claimed for any of them.
function settleUnbound($, tool, input, exceptId) {
  const left = [...pending.values()].some(row => row.id !== exceptId && !row.bound && row.tool === tool && same(row.input, input));
  if (left) return;
  for (const item of [...open.values()])
    if (!item.call && item.tool === tool && same(item.input, input))
      retire($, item, 'ended', undefined, item.answered ? { unattributed: true } : {});
}
// Wait for the first decision on one request: Fleet's decision file for its id (the App's answer), reported by the
// Fleet waiter or the session's claude-watch child. Ends early, deciding nothing, when the request is retired (Claude's
// prompt answered it) or the invocation is aborted. A failing waiter keeps the request open
// (reported reconnecting) and is retried with a backoff; no infrastructure fault decides anything.
async function decision($, item, next) {
  const session = await $.session.id();
  const launch = await fleet($);
  const id = item.id;
  const race = work => {
    let wake;
    const woken = new Promise(resolve => { wake = () => resolve({ woken: true }); item.wakers.add(wake); });
    return Promise.race([work, woken]).finally(() => item.wakers.delete(wake));
  };
  const stop = () => item.done || !!next.signal?.aborted;
  const reconnecting = on => {
    if (!asks[id] || !!asks[id].reconnecting === on) return;
    if (on) asks[id].reconnecting = true; else delete asks[id].reconnecting;
    void pulse($);
  };
  for (let failures = 0; !stop();) {
    if (item.winner) return item.winner;
    let row;
    try {
      const result = await race($.process.run([...launch, 'participation', 'claude-permission-wait', session, id, '--timeout-ms', String(WAIT_SLICE_MS)],
        { timeoutMs: WAIT_SLICE_MS + 15_000 }));
      if (result?.woken) continue;
      if (result.exitCode === 0) row = JSON.parse(result.stdout.trim().split('\n').at(-1) || '{}');
    } catch { row = undefined; }
    if (row?.toolUseId === id && row.decision === 'native' && row.by === 'timeout') { failures = 0; reconnecting(false); continue; }
    // The decision file's winner, or `ended`: this session no longer takes part in Ours, so only Claude's prompt is left.
    if (row?.toolUseId === id && ['allow', 'deny', 'native'].includes(row.decision)) return item.winner ?? row;
    if (failures === 0) $.ui.log('Ours: lost the connection to Ours App for this approval; reconnecting. Claude\'s own prompt still works.');
    reconnecting(true);
    const wait = RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)];
    try {
      const slept = await race($.process.run(['sleep', String(wait / 1000)], { timeoutMs: wait + 5_000 }));
      if (!slept?.woken && slept?.exitCode !== 0) throw new Error('sleep did not complete');
    } catch {
      try { await race($.clock.sleep(wait, { signal: next.signal })); }
      catch {
        // Neither can wait: park, woken by the abort, a winner, the retirement or the next engine event. No busy loop.
        if (!stop() && !item.winner) await new Promise(resolve => {
          const wake = () => { parked.delete(wake); item.wakers.delete(wake); next.signal?.removeEventListener?.('abort', wake); resolve(); };
          parked.add(wake); item.wakers.add(wake);
          next.signal?.addEventListener?.('abort', wake, { once: true });
          if (stop() || item.winner) wake();
        });
      }
    }
  }
  return item.winner;
}
// A read-only request waits only for its retirement or the invocation's abort.
const settled = (item, next) => new Promise(resolve => {
  if (item.done || next.signal?.aborted) return resolve(undefined);
  item.wakers.add(resolve);
  next.signal?.addEventListener?.('abort', () => resolve(undefined), { once: true });
});

// One prompt Claude shows the person, mirrored to Ours while it stays open.
async function mirror($, e, next) {
  const tool = String(e.tool_name);
  const id = `perm-${++requestSeq}-${Math.random().toString(36).slice(2, 10)}`;
  // The pending call this prompt is about: the one person ask still unbound with this tool and these arguments. A
  // second identical ordinary ask never reaches the native path in a person mode (it is held by its exact id), so in
  // those modes there is at most one. Several (identical asks in auto mode that its classifier then put to the
  // person) leave the prompt unbound: answerable by its own invocation, retired by its abort or the turn's end.
  const candidates = e.agent_id ? [] : [...pending.values()].filter(row => !row.bound && row.tool === tool && same(row.input, e.tool_input));
  const call = candidates.length === 1 ? candidates[0] : undefined;
  const answerable = candidates.length > 0 && candidates.every(row => row.ordinary);
  const item = { id, tool, input: e.tool_input, call: call?.id, answered: undefined, by: undefined, done: false, winner: undefined, wakers: new Set() };
  if (call) call.bound = item;
  item.won = row => {
    if (item.winner || item.done || row?.toolUseId !== id || !['allow', 'deny', 'native'].includes(row.decision)) return;
    item.winner = row;
    for (const wake of [...item.wakers]) wake();
  };
  open.set(id, item);
  asks[id] = { toolUseId: id, tool, title: askTitle(tool, e.tool_input), at: Date.now(), ...(answerable ? { answerable: true } : {}) };
  void pulse($);
  // Claude's "No" or an interruption: the invocation is aborted, and the request ends with it.
  const aborted = () => retire($, item, 'ended');
  next.signal?.addEventListener?.('abort', aborted, { once: true });
  try {
    const outcome = answerable ? await decision($, item, next) : undefined;
    if (!outcome && !item.done && !next.signal?.aborted) await settled(item, next);
    if (outcome && (outcome.decision === 'allow' || outcome.decision === 'deny') && !item.done && !next.signal?.aborted) {
      item.answered = outcome.decision;
      item.by = outcome.by === 'app' ? 'app' : 'terminal';
      if (asks[id]) { asks[id].decided = item.by; delete asks[id].answerable; delete asks[id].reconnecting; }
      void pulse($);
      // An unbound request is settled with its group (see settleUnbound), never as this decision's outcome.
      return outcome.decision === 'allow'
        ? { decision: { behavior: 'allow' } }
        : { decision: { behavior: 'deny', message: item.by === 'app' ? 'Denied in Ours App' : 'Denied' } };
    }
    if (outcome?.decision === 'native' && !item.done && asks[id]) {
      // This session left Ours: only Claude's prompt answers it now.
      asks[id].handedBack = 'ended';
      delete asks[id].answerable; delete asks[id].reconnecting;
      void pulse($);
      await settled(item, next);
    }
    return next(e);
  } finally {
    next.signal?.removeEventListener?.('abort', aborted);
  }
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
      // The hand-back returns Claude's own verdict, so what follows is this session's permission mode: a prompt in
      // manual mode, the mode's own decision in auto mode (N8b). The label says that, not "prompt".
      Text({ children: ["Let Claude decide uses this session's permission settings."] }),
      Button({ key: 'allow', label: 'Allow once', hotkey: 'a', onPress: () => item.decide('allow') }),
      Button({ key: 'deny', label: 'Deny', hotkey: 'd', onPress: () => item.decide('deny') }),
      Button({ key: 'native', label: 'Let Claude decide', hotkey: 'c', onPress: () => item.decide('native') }),
    ] });
  });
  // Every person ask is recorded by its exact tool_use_id and its verdict returned untouched (the native path): auto
  // mode's classifier and every other mode decide as without Ours. Only an ordinary ask whose tool and arguments equal
  // another call still pending, in a mode whose asks are the person's, is held here by its exact id for one decision
  // (App or this terminal's Ours pane), since its prompt could not be bound uniquely.
  on('tool.check', async ($, e, next) => {
    wakeParked();
    const verdict = await next(e);
    const id = e.tool_use_id;
    try {
      if (verdict?.decision !== 'ask' || e.approver !== 'person' || typeof id !== 'string' || asks[id] || pending.has(id)) return verdict;
      // Asks from a rule, hook, setting or plugin, from a subagent, or with an approval ceiling stay Claude's alone.
      const ordinary = !e.agentId && !e.op && !e.ceiling && !e.isCeilingUnread
        && !verdict.rule && !verdict.hook && !verdict.setting && !verdict.plugin;
      const tool = String(e.tool);
      const twin = [...pending.values()].some(row => row.tool === tool && same(row.input, e.input));
      if (!ordinary || !twin || !PERSON_MODES.has(await currentMode($))) {
        if (!e.agentId) pending.set(id, { id, tool, input: e.input, ordinary, bound: undefined });
        return verdict;
      }
      asks[id] = { toolUseId: id, tool, title: askTitle(e.tool, e.input), at: Date.now(), answerable: true };
      void pulse($);
      const result = await hold($, e, id, verdict, next);
      // Handed back to Claude's prompt (Claude's own verdict returned): that prompt is recorded too, as the person's
      // alone, so it can never bind to the other call with the same arguments.
      if (result === verdict && !pending.has(id)) pending.set(id, { id, tool, input: e.input, ordinary: false, bound: undefined });
      return result;
    } catch { return verdict; }
  });
  // Every prompt Claude shows the person, mirrored to Ours while it is open (see `mirror`).
  on('classic.PermissionRequest', ($, e, next) => { wakeParked(); return mirror($, e, next); });
  // A switch to a mode whose asks are not the person's (Manual -> Auto) hands every held ask back to Claude, through the
  // same first-wins decision file as the pane's "Let Claude decide": Claude's verdict then goes to the new mode's
  // decider. A decision already recorded (App or pane) stands, since the claim only settles the first.
  on('state.set', { plugin: 'engine', key: 'mode' }, async ($, e, next) => {
    const result = await next(e);
    wakeParked();
    if (!PERSON_MODES.has(e.value)) for (const item of [...held.values()]) {
      if (!item.pending) item.modeHandBack = true;
      void item.decide('native');
    }
    return result;
  });
  // Claude runs the exact call only after the person approved it.
  on('tool.run', ($, e, next) => {
    wakeParked();
    const id = e.tool_use_id;
    ran.add(id);
    // A mirrored prompt bound to this exact call: approved, by the App if it allowed it, else in Claude's prompt.
    const item = pending.get(id)?.bound;
    if (item) retire($, item, 'approved', item.answered === 'allow' ? item.by : 'terminal');
    settleAsk($, id, 'approved', decidedBy.get(id));
    return next(e);
  });
  // A call that ends without running (refused in the terminal, interrupted, the session closing) retires its ask.
  on('tool.call', async ($, e, next) => {
    wakeParked();
    const id = e.tool_use_id;
    // tool.run settles an allowed call as approved before it runs, so an ask still open here did not run. The decision
    // this session recorded is the only authority for how it settles, however the call then ends (any result shape, a
    // rejection, an abort): a recorded deny refused it, and anything else (a recorded allow another hook or rule then
    // refused, or no recorded decision) ended without running.
    const settleOpen = () => {
      // A mirrored prompt bound to this exact call that never ran: denied by the App's deny, else ended (refused in
      // Claude's prompt or interrupted, when the abort did not already retire it).
      const item = !ran.has(id) ? pending.get(id)?.bound : undefined;
      if (item) retire($, item, item.answered === 'deny' ? 'denied' : 'ended', item.answered === 'deny' ? item.by : undefined);
      if (decidedBy.has(id) && appliedDecision.get(id) === 'deny') settleAsk($, id, 'denied', decidedBy.get(id));
      else settleAsk($, id, 'ended');
    };
    next.signal?.addEventListener?.('abort', settleOpen, { once: true });
    try {
      return await next(e);
    } finally {
      settleOpen();
      decidedBy.delete(id); appliedDecision.delete(id);
      const row = pending.get(id);
      pending.delete(id); ran.delete(id);
      if (row && !row.bound) settleUnbound($, row.tool, row.input, id);
    }
  });
  on('session.start', async ($, e, next) => {
    const started = await next(e);
    // The Claude desktop app drives a long-lived stream-json session that reports isInteractive false, yet accepts
    // queued turns like the terminal REPL, and so does the runtime Fleet hosts for an App resume. Other
    // non-interactive runs (-p, SDK) get no watcher. The watcher exits
    // with its Claude process, so the App sees the session as unreachable once the process is gone.
    const inApp = await desktop($);
    if (e.isInteractive || inApp || await fleetHosted($)) {
      client = inApp ? 'claude-app' : e.isInteractive ? 'terminal' : null;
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
      mainTurn = e.turnId;
      if (active && activeTurn === null) activeTurn = e.turnId;
      void pulse($);
    }
    return next(e);
  });
  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) {
      turnActive = false;
      mainTurn = null;
      // No mirrored prompt outlives its turn: one still open now is retired as ended rather than left answerable.
      for (const item of [...open.values()]) retire($, item, 'ended', undefined, item.answered ? { unattributed: true } : {});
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
