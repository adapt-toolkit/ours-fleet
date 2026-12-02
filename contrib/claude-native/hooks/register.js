let polling = false;
let submitting = null;
let active = null;
let activeTurn = null;
const correlations = {};
const finished = [];

async function pulse($) {
  if (polling) return;
  polling = true;
  try {
    const id = await $.session.id();
    const info = await $.session.info();
    const tail = await $.session.messages({ last: 1 });
    if (!Array.isArray(tail)) return;
    const response = await $.process.run(['ours-fleet', 'participation', 'claude-bridge', id], {
      stdin: JSON.stringify({ transcriptPath: info.transcriptPath, lastMessageId: tail.at(-1)?.uuid ?? null, status: info.state?.status ?? 'busy', correlations, finished, ready: info.state?.status === 'idle' && submitting === null && active === null }),
      timeoutMs: 5000,
    });
    if (response.exitCode !== 0) return;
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
