import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { parseDocument } from 'yaml';
import { replaceFileAtomically } from '../atomic-file.js';
import { loadConfig } from '../config.js';
import { formatDuration, parseDuration } from '../duration.js';
import { antsConfigPath, antsRoot, CONFIG_TEMPLATE, ITSELF, parseAntsConfig, scriptOnly, readAntsConfig, type AntsConfig } from './config.js';
import { antInstances } from './instances.js';
import { dueAt, runRound } from './rounds.js';
import { buildReport, renderReport } from './report.js';
import { activeRound, readJournal, readState } from './state.js';
import { activeClaudeProfile, readUsage, sampleOf, usageGate } from './usage.js';

function write(content: string): void {
  parseAntsConfig(content);
  mkdirSync(antsRoot(), { recursive: true, mode: 0o700 });
  replaceFileAtomically(antsConfigPath(), content, 0o600);
}
function setEnabled(enabled: boolean): void {
  const document = parseDocument(existsSync(antsConfigPath()) ? readFileSync(antsConfigPath(), 'utf8') : CONFIG_TEMPLATE);
  if (document.errors.length) throw new Error(`${antsConfigPath()}: ${document.errors[0]!.message.split('\n')[0]}`);
  document.set('enabled', enabled);
  write(document.toString({ lineWidth: 0 }));
}
function required(): AntsConfig {
  const current = readAntsConfig();
  if (current.state === 'absent') throw new Error('not set up yet; run: ours-fleet ants init');
  if (current.state === 'invalid') throw new Error(`${antsConfigPath()}: ${current.error}`);
  return current.config;
}
function unknownRecipients(config: AntsConfig, configuration?: string): string[] {
  const names = new Set(loadConfig(configuration).roles.map(role => role.name));
  return [...new Set(config.ants.filter(ant => ant.enabled).map(ant => ant.recipient))].filter(name => name !== ITSELF && !names.has(name));
}

export function renderStatus(configuration?: string, now = Date.now()): string {
  const current = readAntsConfig();
  if (current.state === 'absent') return 'Ants: off (not set up). Start with: ours-fleet ants init';
  if (current.state === 'invalid') return `Ants: off, the configuration is invalid.\n${antsConfigPath()}: ${current.error}`;
  const { config } = current, state = readState(), view = readUsage(activeClaudeProfile(), now);
  const usage = sampleOf(view), gate = usageGate(view, config.limits.pauseAt, now), running = activeRound();
  const day = (at: string) => now - Date.parse(at) < 86_400_000;
  const lines = [
    `Ants: ${config.enabled ? 'on' : 'off'} (${antsConfigPath()})`,
    `Rounds in 24 hours: ${state.rounds.filter(day).length} of ${config.limits.roundsPerDay}; findings sent: ${state.sent.filter(item => day(item.at)).length} (limit ${config.limits.findingsPerDay}); waiting: ${state.pending.length}`,
    `Subscription: 5h window ${usage.fiveHour ?? '?'}% (pause at ${config.limits.pauseAt.fiveHour}%), weekly ${usage.weekly ?? '?'}% (pause at ${config.limits.pauseAt.weekly}%)`
      + `${gate.state === 'over' ? ' - paused now' : gate.state === 'unknown' ? ' - no fresh data' : ''}`,
    ...(running ? [`Running now: ${running.ant}, since ${running.at}`] : []),
  ];
  const ants = antInstances(config), asking = ants.filter(ant => ant.enabled && !scriptOnly(ant.kind));
  const spent = readJournal(now - 86_400_000).entries.flatMap(entry => entry.type === 'round' && entry.tokens ? [entry.tokens] : []);
  const k = (value: number) => `${Math.round(value / 1000)}k`;
  lines.push(`Ants now: ${ants.filter(ant => ant.enabled).length}. At most ${Math.min(config.limits.roundsPerDay, Math.round(asking.reduce((sum, ant) => sum + 86_400_000 / ant.intervalMs, 0)))} rounds a day ask the model; those with nothing new do not.`,
    `Tokens of rounds in 24 hours: ${k(spent.reduce((sum, item) => sum + item.input + item.cacheWrite, 0))} new input, ${k(spent.reduce((sum, item) => sum + item.cacheRead, 0))} from cache, ${k(spent.reduce((sum, item) => sum + item.output, 0))} output`);
  for (const ant of ants) {
    const own = state.ants[ant.name], due = dueAt(ant, state);
    lines.push(`- ${ant.name}: ${ant.enabled ? `every ${formatDuration(ant.intervalMs)}` : 'off'}, ${scriptOnly(ant.kind) ? 'script only' : `${ant.model} (${ant.effort})`} -> ${ant.recipient}`
      + `; last ${own?.lastAt ?? 'never'}${config.enabled && ant.enabled ? `; next ${due <= now ? 'when the agent is running' : new Date(due).toISOString()}` : ''}`
      + `${own?.lastSkip ? `; held back: ${own.lastSkip}` : ''}${own?.lastError ? `; last error: ${own.lastError}` : ''}`);
  }
  for (const name of unknownRecipients(config, configuration)) lines.push(`WARNING: recipient '${name}' is not a configured agent, so its ants never run.`);
  return lines.join('\n');
}

export function registerAntsCommands(program: Command, fail: (error: unknown) => never): void {
  const ants = program.command('ants').description('experimental background checks that report to an agent (off by default)');
  const act = (work: () => void | Promise<void>) => async () => { try { await work(); } catch (error) { fail(error); } };
  const configured = (command: Command) => command.option('-c, --configuration <file>', 'manifest (default: ~/fleet.yaml; documents under ~/fleet/)');

  ants.command('init').description('write the host configuration file, switched off').action(act(() => {
    if (existsSync(antsConfigPath())) { console.log(`already there: ${antsConfigPath()}`); return; }
    write(CONFIG_TEMPLATE);
    console.log(`written: ${antsConfigPath()} (off)`);
  }));
  configured(ants.command('enable').description('switch on; running agents notice within a minute'))
    .action(async (options: { configuration?: string }) => {
      try {
        const current = readAntsConfig();
        if (current.state === 'invalid') throw new Error(`${antsConfigPath()}: ${current.error}`);
        const config = current.state === 'ok' ? current.config : parseAntsConfig(CONFIG_TEMPLATE);
        const unknown = unknownRecipients(config, options.configuration);
        if (unknown.length) throw new Error(`not a configured agent: ${unknown.join(', ')}; fix 'recipient' in ${antsConfigPath()}`);
        setEnabled(true);
        console.log(renderStatus(options.configuration));
      } catch (error) { fail(error); }
    });
  ants.command('disable').description('switch off; a running round is ended within a minute').action(act(() => {
    if (!existsSync(antsConfigPath())) { console.log('Ants: off (not set up)'); return; }
    setEnabled(false);
    console.log(`Ants: off. The journal stays in ${antsRoot()}`);
  }));
  configured(ants.command('status').description('configuration, limits, last and next rounds'))
    .action((options: { configuration?: string }) => { try { console.log(renderStatus(options.configuration)); } catch (error) { fail(error); } });
  ants.command('report').description('rounds, findings, what agents did with them, and use of the subscription')
    .option('--since <duration>', 'length of the period that ends now, e.g. 24h or 7d', '7d')
    .option('--all', 'list every finding, also those that were not sent')
    .option('--json', 'machine-readable output')
    .action((options: { since: string; all?: boolean; json?: boolean }) => {
      try {
        const now = Date.now();
        const report = buildReport(now - parseDuration(options.since, { name: '--since', minMs: 60_000 }), now);
        console.log(options.json ? JSON.stringify(report, null, 2) : renderReport(report, options));
      } catch (error) { fail(error); }
    });
  ants.command('run <name>').description('one round now, in the foreground; needs ants to be on')
    .action(async (name: string) => {
      try {
        const config = required();
        const ant = antInstances(config).find(item => item.name === name);
        if (!ant) throw new Error(`no ant '${name}'; there are: ${antInstances(config).map(item => item.name).join(', ')}`);
        if (!config.enabled) throw new Error('ants are off; run: ours-fleet ants enable');
        if (!ant.enabled) throw new Error(`'${name}' is switched off in ${antsConfigPath()}`);
        const abort = new AbortController();
        const stop = () => abort.abort();
        process.once('SIGINT', stop); process.once('SIGTERM', stop);
        const watch = setInterval(() => {
          const now = readAntsConfig();
          if (now.state !== 'ok' || !now.config.enabled || !antInstances(now.config).some(item => item.name === name && item.enabled)) stop();
        }, 2_000);
        try {
          const outcome = await runRound(ant, config, { now: Date.now, log: line => console.log(line), signal: abort.signal }, { manual: true });
          if (outcome.state === 'busy') throw new Error('another round is running');
          if (outcome.state === 'skipped') throw new Error(`not run: ${outcome.reason}${outcome.detail ? ` (${outcome.detail})` : ''}`);
          if (outcome.state === 'stopped') throw new Error('stopped');
          if (outcome.state === 'unchanged') { console.log('nothing to look at, or nothing new; no model was asked'); return; }
          if (outcome.state === 'done' && outcome.result.status !== 'ok') throw new Error(`round ${outcome.result.status}: ${outcome.result.error ?? 'no details'}`);
          console.log(`${outcome.state === 'done' ? `${outcome.result.findings.length} reported` : 'found by the script, no model was asked'}, ${outcome.accepted.length} to hand over`);
          for (const finding of outcome.accepted) console.log(`[${finding.severity}] ${finding.title}\n  ${finding.detail}\n  evidence: ${finding.evidence}`);
        } finally { clearInterval(watch); process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      } catch (error) { fail(error); }
    });
}
