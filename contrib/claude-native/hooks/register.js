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
// The session's own settings as Claude reports them, for the App to show (read-only here: changing them stays with
// the terminal). The model is `$.session.model()`; the permission mode is the engine's; effort is only what the last
// main-loop model request actually used (absent until one ran, or on a model without effort).
let observedEffort = null;
// The slash commands Claude lists for this session (`$.command.list()`), refreshed when the session starts and after
// each main-loop turn. The App offers the ones it can run remotely; each run goes through `$.command.run`.
let commandCatalog = null;
// App-requested command runs, by Fleet's request id: run once, their result reported until Fleet stops asking.
const commandRuns = new Map();
const commandResults = [];
// Tool approvals Claude puts to the person in this session. Claude's own (stock) prompt is always shown and stays the
// person's; this plugin draws no prompt and holds no call for a human answer. Ours answers the same prompt remotely:
// one decision for one request, whoever answers first.
// - `tool.check` records each person ask by its exact tool_use_id (`pending`) and returns Claude's verdict untouched,
//   so auto mode's classifier and every other mode decide as without Ours.
// - When Claude shows its prompt, the `classic.PermissionRequest` hook races it (official: the hook runs while the
//   dialog is open) and binds to the one pending call with that tool and those arguments, which gives the request its
//   exact tool_use_id. The App's answer goes back through that same invocation (its own id `perm-<n>-<random>`,
//   claimed first-wins in Fleet's decision file). Claude's "No" or an interruption aborts the invocation; Claude's
//   "Yes" runs the exact call, and `tool.run` for that tool_use_id retires the request.
// - Binding is unique by construction: a call whose tool and arguments equal a call still in flight waits at
//   `tool.check` (scheduling only: nothing is asked or shown, and its own check has not run yet) until that call
//   settles, so two identical prompts are never open at once.
// - Asks from a rule, hook, setting or plugin, from a subagent, or under a ceiling stay read-only in the App.
const asks = {};
const permissionOutcomes = [];
// Person asks seen at tool.check, by exact tool_use_id, until their call settles: { id, tool, input, ordinary, bound }.
const pending = new Map();
// Prompts Claude shows, mirrored to Ours while open: request id -> { id, tool, input, call, answered, by, done, winner, wakers }.
const open = new Map();
let requestSeq = 0;
// Calls that ran (by tool_use_id) until their tool.call settles.
const ran = new Set();
// Calls inside their `tool.call` (by tool_use_id), so an admission is only ever taken where its release is certain.
const calling = new Set();
// Admitted calls, from the start of their check to the end of their call, by tool_use_id: { tool, input, done,
// release }. A later call with the same tool and arguments waits for the earlier one to settle before its check runs.
const inflight = new Map();
// Waits parked because neither a child process nor the clock could wait between waiter retries. Each is woken (never
// polled) by its own abort signal, its request's retirement or winner, or the next engine event in this session.
const parked = new Set();
function wakeParked() { for (const wake of [...parked]) wake(); }
// Each Fleet waiter runs at most this long (a $.process.run is capped at ten minutes); the plugin re-arms it, so a
// mirrored request stays answerable from the App while Claude's prompt is open. A waiter that fails is an
// infrastructure fault, not a choice: the request stays answerable (shown as reconnecting) and the waiter is retried
// with a backoff. Claude's own prompt keeps working throughout; no infrastructure fault decides anything.
const WAIT_SLICE_MS = 9 * 60_000;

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

async function sessionSettings($) {
  const settings = {};
  try { const model = await $.session.model(); if (typeof model === 'string' && model) settings.model = model.slice(0, 200); } catch { /* unknown */ }
  try {
    const mode = (await $.state.get({ plugin: 'engine', key: 'mode' }))?.value;
    if (typeof mode === 'string' && mode) settings.mode = mode.slice(0, 64);
  } catch { /* unknown */ }
  if (observedEffort) settings.effort = observedEffort;
  return settings;
}
async function refreshCommands($) {
  try {
    const listed = await $.command.list();
    commandCatalog = (Array.isArray(listed) ? listed : []).slice(0, 300).map(c => ({
      name: String(c.name).slice(0, 100), description: String(c.description ?? '').slice(0, 300), source: String(c.source ?? ''),
      ...(typeof c.plugin === 'string' ? { plugin: c.plugin.slice(0, 100) } : {}) }));
  } catch { commandCatalog = null; }
}
// One App-requested command: run once through Claude's own command path (queued by Claude until the session is idle),
// then its result is reported. Output text is the command's transcript line; none (a panel, a prompt for the model)
// is reported as such, never as the command having applied anything.
function runCommand($, run) {
  if (!run || typeof run.id !== 'string' || typeof run.command !== 'string' || commandRuns.has(run.id)) return;
  commandRuns.set(run.id, 'running');
  const done = result => {
    commandRuns.set(run.id, 'done');
    commandResults.push({ id: run.id, ...result });
    if (commandResults.length > 20) commandResults.splice(0, commandResults.length - 20);
    void refreshCommands($).finally(() => pulse($));
  };
  const args = typeof run.args === 'string' ? run.args.trim() : '';
  // A command that also saves a default (/model, /effort) is read back from Claude's settings files afterwards.
  // /effort saves a default only for a level (max is this session only; auto and status save nothing documented).
  const saves = DEFAULT_KEYS[run.command] && args && (run.command !== 'effort' || /^(low|medium|high|xhigh)$/i.test(args))
    ? run.command : undefined;
  // /model: the session's model read right before and right after this run (both correlated with this command).
  const readModel = async () => { try { const m = await $.session.model(); return typeof m === 'string' && m ? m.slice(0, 200) : undefined; } catch { return undefined; } };
  void (async () => {
    const before = saves ? await readSources($) : undefined;
    const prior = run.command === 'model' ? await readModel() : undefined;
    let result;
    try {
      const out = await $.command.run({ command: run.command, ...(args ? { args } : {}) });
      result = { state: 'done', ...(typeof out?.text === 'string' && out.text ? { text: out.text.slice(0, 8000) } : {}) };
    } catch (error) {
      done({ state: 'failed', error: String(error?.message ?? error ?? 'failed').slice(0, 300) });
      return;
    }
    // The session's model read right after this run completed: the readback correlated with this command, not whatever
    // a later report says (the terminal may change it meanwhile). Effort has no session reader in this API (it is only
    // seen per turn), so an /effort run carries no readback of its own and the App never confirms it from a turn.
    if (run.command === 'model') {
      if (prior) result.prior = prior;
      const after = await readModel();
      if (after) result.after = after;
    }
    if (saves) result.saved = await savedDefault($, saves, args, before, saves === 'effort' ? await readModel() : undefined);
    done(result);
  })();
}

// Where a command's saved default is kept: the settings files Claude writes (`$.settings.read({ source })`), read before
// and after the run. `model` for /model. The effort key is not declared by the 2.1.341 types, so a top-level key naming
// effort is read, and only its exact value counts (below).
const DEFAULT_KEYS = { model: key => key === 'model', effort: key => /effort/i.test(key) };
const WRITABLE_SOURCES = ['user', 'project', 'local'];
async function readSources($) {
  const out = {};
  for (const source of WRITABLE_SOURCES) {
    try { out[source] = await $.settings.read({ source }); } catch { out[source] = undefined; }
  }
  return out;
}
const sameValue = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
/**
 * The value a settings entry holds for this command, exactly: a string (`"model": "sonnet"`, `"effortLevel": "high"`),
 * or, for effort kept per model, only the entry of the session's own model. Any other shape holds nothing provable.
 * Never a substring: "xhigh" does not hold "high", and another model's entry does not hold this one's.
 */
function holds(command, value, wanted, model) {
  if (sameValue(value, wanted)) return true;
  if (command === 'effort' && model && value && typeof value === 'object' && !Array.isArray(value))
    return Object.entries(value).some(([key, v]) => sameValue(key, model) && sameValue(v, wanted));
  return false;
}
/**
 * confirmed: a settings file holds exactly the requested value under the command's key (changed by the run, or already
 * so); unchanged: every file was read and none holds it; unconfirmed: a file could not be read before or after.
 */
export async function savedDefault($, command, wanted, before, model) {
  const match = DEFAULT_KEYS[command];
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) { try { await $.clock.sleep(1000); } catch { /* read again at once */ } }
    const after = await readSources($);
    let unreadable = false, changed, held;
    for (const source of WRITABLE_SOURCES) {
      const now = after[source], was = before?.[source];
      if (!now || typeof now !== 'object' || !was || typeof was !== 'object') { unreadable = true; continue; }
      for (const key of Object.keys(now).filter(match)) {
        if (!holds(command, now[key], wanted, model)) continue;
        const row = { source, key: key.slice(0, 64) };
        if (JSON.stringify(now[key]) !== JSON.stringify(was[key])) changed ??= row; else held ??= row;
      }
    }
    if (changed) return { state: 'confirmed', ...changed };
    if (held) return { state: 'confirmed', already: true, ...held };
    if (unreadable) return { state: 'unconfirmed' };
  }
  return { state: 'unchanged' };
}

// A chosen suggestion with a settings-file destination is read back from that file once its call settled: the rule,
// folder or mode it named is (confirmed) or is not (unchanged) there; unreadable is unconfirmed. A session or run
// destination is written to no file (`session`).
const SOURCE_OF = { userSettings: 'user', projectSettings: 'project', localSettings: 'local' };
const fullRule = r => (typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
async function savedSuggestion($, entry) {
  const source = SOURCE_OF[entry?.destination];
  if (!source) return { saved: 'session' };
  let permissions;
  try { permissions = (await $.settings.read({ source }))?.permissions ?? {}; } catch { return { saved: 'unconfirmed' }; }
  const has = (list, value) => Array.isArray(list) && list.includes(value);
  const rules = Array.isArray(entry.rules) ? entry.rules.map(fullRule) : [], dirs = Array.isArray(entry.directories) ? entry.directories : [];
  const ok = entry.type === 'addRules' || entry.type === 'replaceRules' ? rules.every(r => has(permissions[entry.behavior], r))
    : entry.type === 'removeRules' ? rules.every(r => !has(permissions[entry.behavior], r))
      : entry.type === 'addDirectories' ? dirs.every(d => has(permissions.additionalDirectories, d))
        : entry.type === 'removeDirectories' ? dirs.every(d => !has(permissions.additionalDirectories, d))
          : entry.type === 'setMode' ? permissions.defaultMode === entry.mode : false;
  return { saved: ok ? 'confirmed' : 'unchanged' };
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
          settings: await sessionSettings($), commandSupport: true,
          ...(commandCatalog ? { commands: commandCatalog } : {}), commandResults,
          ...(reloadFailure ? { reloadFailure } : {}),
          ...(quietMessages.size > feedReplyMessages.length || ordinaryPrompts.size > ordinaryPromptIds.length
            ? { feedReplyMore: true } : {}), chatActivityAt }),
        timeoutMs: 10000,
      });
      if (response.exitCode !== 0) { failed($, response.stderr || `exit code ${response.exitCode}`); return; }
      lastFailure = null;
      const reportedFailure = reloadFailure;
      const reportedFinishFailure = finishFailure;
      const { command, feedReplyReportAccepted, reload: reloadNow, interrupt, finish, run } = JSON.parse(response.stdout);
      runCommand($, run);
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
      // mirrored request. Rows for requests not open here are ignored.
      else if (line.startsWith('decided ')) {
        let row; try { row = JSON.parse(line.slice('decided '.length)); } catch { row = undefined; }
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
  // The App's chosen suggestion ran: its outcome is reported with what its destination file now holds (the request
  // stays shown as answered meanwhile; one bounded settings read).
  if (outcome === 'approved' && item.chosen) {
    void savedSuggestion($, item.chosen)
      .catch(() => ({ saved: 'unconfirmed' }))
      .then(saved => settleAsk($, item.id, outcome, by, { ...extra, ...saved, where: item.chosen.destination }));
    return;
  }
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

// Claude's own suggested permission changes for one request (`permission_suggestions`), one choice per received entry:
// choosing it echoes exactly that frozen entry as `updatedPermissions`. The API exposes the entries, not Claude's
// dialog buttons, labels or order, so the App derives each label from the entry's own type and destination. An entry
// this cannot describe exactly is not offered (Claude's prompt still has it).
const ALWAYS_DESTINATIONS = ['session', 'localSettings', 'projectSettings', 'userSettings', 'cliArg'];
const RULE_BEHAVIORS = ['allow', 'deny', 'ask'];
const ruleText = r => (r && typeof r.toolName === 'string' && r.toolName
  ? (typeof r.ruleContent === 'string' && r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName).slice(0, 300) : undefined);
function suggestionView(u) {
  if (!u || !ALWAYS_DESTINATIONS.includes(u.destination)) return undefined;
  const list = (values, text) => {
    if (!Array.isArray(values) || !values.length || values.length > 20) return undefined;
    const out = values.map(text);
    return out.every(Boolean) ? out : undefined;
  };
  if (u.type === 'addRules' || u.type === 'replaceRules' || u.type === 'removeRules') {
    if (!RULE_BEHAVIORS.includes(u.behavior)) return undefined;
    const items = list(u.rules, ruleText);
    if (!items) return undefined;
    // A change rides only on an allow (a deny takes no `updatedPermissions`), so an added ask or deny rule, which would
    // read as blocking while it lets this call run, is left to Claude's prompt.
    if (u.type === 'addRules') return u.behavior === 'allow' ? { type: 'addRules', items, destination: u.destination } : undefined;
    return { type: 'update', change: u.type, behavior: u.behavior, items, destination: u.destination };
  }
  if (u.type === 'addDirectories' || u.type === 'removeDirectories') {
    const items = list(u.directories, d => (typeof d === 'string' && d ? d.slice(0, 300) : undefined));
    if (!items) return undefined;
    return u.type === 'addDirectories' ? { type: 'addDirectories', items, destination: u.destination }
      : { type: 'update', change: u.type, items, destination: u.destination };
  }
  // A switch to bypassing permissions is never offered from the App; Claude's prompt keeps it.
  if (u.type === 'setMode' && typeof u.mode === 'string' && /^[A-Za-z]{1,40}$/.test(u.mode) && u.mode !== 'bypassPermissions')
    return { type: 'setMode', items: [u.mode], destination: u.destination };
  return undefined;
}
function suggestionChoices(suggestions) {
  if (!Array.isArray(suggestions) || !suggestions.length) return undefined;
  const views = [], frozen = [];
  for (const u of suggestions.slice(0, 8)) {
    const view = suggestionView(u);
    if (!view) continue;
    views.push(view);
    frozen.push(JSON.parse(JSON.stringify(u)));
  }
  return views.length ? { views, frozen, hidden: suggestions.length > views.length } : undefined;
}

// One prompt Claude shows the person, mirrored to Ours while it stays open.
async function mirror($, e, next) {
  const tool = String(e.tool_name);
  const id = `perm-${++requestSeq}-${Math.random().toString(36).slice(2, 10)}`;
  // The pending call this prompt is about: the one person ask still unbound with this tool and these arguments.
  // Admission (see `admit`) keeps identical calls from being in flight together, so there is at most one. Should
  // several ever be found anyway, the prompt stays unbound and read-only: nothing here can tell which call it is.
  const candidates = e.agent_id ? [] : [...pending.values()].filter(row => !row.bound && row.tool === tool && same(row.input, e.tool_input));
  const call = candidates.length === 1 ? candidates[0] : undefined;
  const answerable = !!call && call.ordinary;
  const always = answerable ? suggestionChoices(e.permission_suggestions) : undefined;
  const item = { id, tool, input: e.tool_input, call: call?.id, answered: undefined, by: undefined, done: false, winner: undefined, wakers: new Set(), always: always?.frozen };
  if (call) call.bound = item;
  item.won = row => {
    if (item.winner || item.done || row?.toolUseId !== id || !['allow', 'deny', 'native'].includes(row.decision)) return;
    item.winner = row;
    for (const wake of [...item.wakers]) wake();
  };
  open.set(id, item);
  // An answerable request offers the App: once, each of Claude's own suggested changes (exactly as received), deny with
  // an optional note for Claude (a deny's message is what Claude reads), or deny and stop (Claude's interrupt). `more`: some suggestion could not be shown.
  asks[id] = { toolUseId: id, tool, title: askTitle(tool, e.tool_input), at: Date.now(),
    ...(answerable ? { answerable: true, feedback: true, stop: true, ...(always ? { suggestions: always.views } : {}),
      ...(always?.hidden || (!always && Array.isArray(e.permission_suggestions) && e.permission_suggestions.length) ? { more: true } : {}) } : {}) };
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
      // A chosen suggestion applies exactly that one frozen entry of this request; anything else is this call only.
      const chosen = Number.isInteger(outcome.suggestion) && item.always ? item.always[outcome.suggestion] : undefined;
      if (chosen && outcome.decision === 'allow') item.chosen = chosen;
      return outcome.decision === 'allow'
        ? { decision: { behavior: 'allow', ...(chosen ? { updatedPermissions: [chosen] } : {}) } }
        : { decision: { behavior: 'deny', ...(outcome.stop === true ? { interrupt: true } : {}), message: typeof outcome.message === 'string' && outcome.message.trim()
          ? outcome.message.trim().slice(0, 1000) : item.by === 'app' ? 'Denied in Ours App' : 'Denied' } };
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

// Admission: a call whose tool and arguments equal a call still in flight waits, before its own check runs, until that
// call settles. Waiting is scheduling only: nothing is asked or shown, and the call's own check (auto mode's classifier
// included) runs afterwards as usual. The wait runs inside $.process.run sleeps, so the hook's budget stands still;
// it ends early when the earlier call settles or this call is aborted.
async function admit($, e, id, next) {
  let release;
  const done = new Promise(resolve => { release = resolve; });
  const before = [...inflight.values()].filter(row => row.tool === String(e.tool) && same(row.input, e.input));
  inflight.set(id, { tool: String(e.tool), input: e.input, done, release });
  for (const row of before) {
    while (!row.settled && !next.signal?.aborted) {
      let wake;
      const woken = new Promise(resolve => { wake = resolve; });
      next.signal?.addEventListener?.('abort', wake, { once: true });
      void row.done.then(wake);
      const slept = await Promise.race([woken.then(() => 'woken'), $.process.run(['sleep', '5'], { timeoutMs: 10_000 })
        .then(() => 'slept', () => $.clock.sleep(5_000, { signal: next.signal }).then(() => 'slept')).catch(() => 'failed')]);
      // Neither a child process nor the clock can wait here: wait on the release or the abort alone. No busy loop.
      if (slept === 'failed') await woken;
      next.signal?.removeEventListener?.('abort', wake);
    }
  }
}
function release(id) {
  const row = inflight.get(id);
  if (!row) return;
  inflight.delete(id);
  row.settled = true;
  row.release();
}

export function register(on) {
  // Identical calls are admitted one at a time (scheduling only; see the header), then every person ask is recorded
  // by its exact tool_use_id and its verdict returned untouched.
  on('tool.check', async ($, e, next) => {
    wakeParked();
    const id = e.tool_use_id;
    if (typeof id === 'string' && !e.op && calling.has(id) && !inflight.has(id)) await admit($, e, id, next);
    const verdict = await next(e);
    try {
      // Only a call inside its own `tool.call` is recorded, so its row is always removed when that call settles (a
      // `$.tool.check` dry run executes nothing and records nothing).
      if (verdict?.decision !== 'ask' || e.approver !== 'person' || typeof id !== 'string' || !calling.has(id) || pending.has(id) || e.agentId || next.signal?.aborted) return verdict;
      // Asks from a rule, hook, setting or plugin, or with an approval ceiling stay Claude's alone (read-only here).
      const ordinary = !e.op && !e.ceiling && !e.isCeilingUnread && !verdict.rule && !verdict.hook && !verdict.setting && !verdict.plugin;
      pending.set(id, { id, tool: String(e.tool), input: e.input, ordinary, bound: undefined });
    } catch { /* recording is best effort; the verdict stands */ }
    return verdict;
  });
  // Every prompt Claude shows the person, mirrored to Ours while it is open (see `mirror`).
  on('classic.PermissionRequest', ($, e, next) => { wakeParked(); return mirror($, e, next); });
  // Claude runs a call only after it was allowed: by the App through this plugin, or in Claude's own prompt.
  on('tool.run', ($, e, next) => {
    wakeParked();
    const id = e.tool_use_id;
    ran.add(id);
    // The mirrored prompt bound to this exact call: approved, by the App if it allowed it, else in Claude's prompt.
    const item = pending.get(id)?.bound;
    if (item) retire($, item, 'approved', item.answered === 'allow' ? item.by : 'terminal');
    return next(e);
  });
  // A call that ends without running: its bound prompt is denied by the App's deny, else ended (refused in Claude's
  // prompt or interrupted, when the abort did not already retire it). Its admission is released for any identical
  // call waiting behind it.
  on('tool.call', async ($, e, next) => {
    wakeParked();
    const id = e.tool_use_id;
    const settleOpen = () => {
      const item = !ran.has(id) ? pending.get(id)?.bound : undefined;
      if (item) retire($, item, item.answered === 'deny' ? 'denied' : 'ended', item.answered === 'deny' ? item.by : undefined);
    };
    next.signal?.addEventListener?.('abort', settleOpen, { once: true });
    if (typeof id === 'string') calling.add(id);
    try {
      return await next(e);
    } finally {
      settleOpen();
      const row = pending.get(id);
      pending.delete(id); ran.delete(id);
      if (row && !row.bound) settleUnbound($, row.tool, row.input, id);
      calling.delete(id);
      release(id);
    }
  });
  // The effort the main loop's model request actually uses (observed, never set here).
  // turn.step streams: Claude Code loads the plugin only when this hook is an async generator that passes the stream on.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) observedEffort = e.effort === undefined ? null : String(e.effort).slice(0, 32);
    return yield* next(e);
  });
  on('session.start', async ($, e, next) => {
    const started = await next(e);
    void refreshCommands($);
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
  on('session.append', async ($, e, next) => {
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
    // The watermark names the transcript's last stored row: report only once Claude has stored this one (a report
    // before then names the row before it, and nothing may follow until the next append or turn end).
    const result = await next(e);
    if (e.agentId === undefined && !result?.deny) void pulse($);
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
      void refreshCommands($);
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
