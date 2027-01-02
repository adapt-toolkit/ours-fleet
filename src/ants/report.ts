import { formatDuration } from '../duration.js';
import { SEVERITIES, type Severity } from './config.js';
import {
  activeRound, readJournal, type DismissReason, type Finding, type HeldReason, type JournalEntry, type OutcomeResult, type SkipReason, type Tokens,
} from './state.js';

type Entry<T extends JournalEntry['type']> = Extract<JournalEntry, { type: T }>;
export type FindingState = OutcomeResult | 'unanswered' | HeldReason | 'waiting' | 'handed_over';
export interface ReportFinding {
  id: string; at: string; ant: string; recipient: string; severity: Severity; title: string; evidence: string;
  state: FindingState; reason?: DismissReason; criticalConfirmed?: boolean; comment?: string;
  /** False when it was found before the period and only handed over or answered in it. */
  isNew: boolean;
  /** Turns with it, and whether the agent's answer came, within the period. */
  turns: number; answered: boolean;
}
export interface AntTotals {
  ant: string; rounds: number; /** Ended without a model: nothing new, or found by the script alone. */ unchanged: number; script: number; failed: number; paused: number; interrupted: number; findings: number;
  tokens: Tokens; costUsd: number; durationMs: number; models: string[];
}
export interface AntsReport {
  from: string; to: string;
  ants: AntTotals[];
  skips: Partial<Record<SkipReason, number>>;
  findings: ReportFinding[];
  /** Findings and turns handed to each agent in the period. */
  recipients: Array<{ recipient: string; findings: number; turns: number; toldOwner: number;
    /** Tokens of context that the agent read in those turns, and for how many turns that is known. */
    read: number; measured: number }>;
  /** Percentage points each window was seen to move during rounds, and in how many rounds that could be seen. Other agents' work is in it. */
  usageMoved: Record<'fiveHour' | 'weekly', { points: number; rounds: number }>;
  errors: Array<{ at: string; ant: string; error: string }>;
  damagedLines: number;
}

const TOLD = new Set<FindingState>(['told_owner', 'acted_and_told']);
const SENT = (item: ReportFinding) => item.turns > 0;
export const reachedOwner = (item: ReportFinding) => item.answered && TOLD.has(item.state);
/** A note is handed over and answered within days, so its beginning is never further back than this. */
const LOOK_BACK_MS = 7 * 86_400_000;

export function buildReport(from: number, to: number): AntsReport {
  // Hand-overs and answers count when they happened, also for a finding made before the period.
  const { entries: read, damaged } = readJournal(from - LOOK_BACK_MS);
  const entries = read.filter(entry => Date.parse(entry.at) < to);
  const within = (entry: JournalEntry) => Date.parse(entry.at) >= from;
  const inside = entries.filter(within);
  const rounds = inside.filter((entry): entry is Entry<'round'> => entry.type === 'round');
  const ended = new Set(read.flatMap(entry => entry.type === 'round' ? [entry.round] : []));
  // Fleet stopped abruptly during these. The one that runs now, if any, is not among them.
  const running = activeRound()?.at;
  const interrupted = inside.filter((entry): entry is Entry<'start'> => entry.type === 'start' && !ended.has(entry.round)
    && !(running && entry.at >= running));
  const ants = new Map<string, AntTotals>();
  const totals = (ant: string): AntTotals => {
    const total = ants.get(ant) ?? {
      ant, rounds: 0, unchanged: 0, script: 0, failed: 0, paused: 0, interrupted: 0, findings: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, durationMs: 0, models: [],
    };
    ants.set(ant, total);
    return total;
  };
  for (const entry of interrupted) { const total = totals(entry.ant); total.rounds++; total.interrupted++; }
  const moved: AntsReport['usageMoved'] = { fiveHour: { points: 0, rounds: 0 }, weekly: { points: 0, rounds: 0 } };
  for (const round of rounds) {
    const total = totals(round.ant);
    if (round.status === 'unchanged') { total.unchanged++; continue; }
    if (round.status === 'script') { total.script++; total.findings += round.findings; continue; }
    total.rounds++;
    if (round.status === 'error' || round.status === 'timeout') total.failed++;
    if (round.status === 'paused' || round.status === 'stopped') total.paused++;
    total.findings += round.findings;
    total.durationMs += round.durationMs;
    total.costUsd += round.costUsd ?? 0;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) total.tokens[key] += round.tokens?.[key] ?? 0;
    if (!total.models.includes(round.model)) total.models.push(round.model);
    for (const key of ['fiveHour', 'weekly'] as const) {
      const before = round.usageBefore?.[key], after = round.usageAfter?.[key];
      // A lower value afterwards means the window was reset in between: nothing to compare.
      if (before === undefined || after === undefined || after < before) continue;
      moved[key].rounds++;
      moved[key].points = Math.round((moved[key].points + after - before) * 10) / 10;
    }
  }
  const findings = new Map<string, ReportFinding>();
  for (const entry of entries) {
    if (entry.type === 'finding') {
      const item: Finding = entry.finding;
      findings.set(item.id, {
        id: item.id, at: entry.at, ant: item.ant, recipient: item.recipient, severity: item.severity,
        title: item.title, evidence: item.evidence, state: 'waiting', isNew: within(entry), turns: 0, answered: false,
      });
    } else if (entry.type === 'held') {
      const item = findings.get(entry.finding);
      if (item) item.state = entry.reason;
    } else if (entry.type === 'delivery') {
      for (const id of entry.findings) {
        const item = findings.get(id);
        if (!item) continue;
        item.state = 'handed_over';
        if (within(entry)) item.turns++;
      }
    } else if (entry.type === 'outcome') {
      const item = findings.get(entry.finding);
      if (item) Object.assign(item, {
        state: entry.result, answered: within(entry), ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.critical !== undefined ? { criticalConfirmed: entry.critical } : {}), ...(entry.note ? { comment: entry.note } : {}),
      });
    }
  }
  const all = [...findings.values()].filter(item => item.isNew || item.turns || item.answered);
  const deliveries = inside.filter((entry): entry is Entry<'delivery'> => entry.type === 'delivery');
  const costs = inside.filter((entry): entry is Entry<'turn'> => entry.type === 'turn');
  const skips: AntsReport['skips'] = {};
  for (const entry of inside) if (entry.type === 'skip') skips[entry.reason] = (skips[entry.reason] ?? 0) + 1;
  return {
    from: new Date(from).toISOString(), to: new Date(to).toISOString(),
    ants: [...ants.values()].sort((a, b) => a.ant.localeCompare(b.ant)), skips, findings: all,
    recipients: [...new Set([...deliveries.map(entry => entry.recipient), ...all.filter(reachedOwner).map(item => item.recipient)])].sort().map(recipient => {
      const own = all.filter(item => item.recipient === recipient);
      return {
        recipient, findings: own.filter(SENT).length, toldOwner: own.filter(reachedOwner).length,
        turns: deliveries.filter(entry => entry.recipient === recipient).length,
        read: costs.filter(entry => entry.recipient === recipient).reduce((sum, entry) => sum + entry.read, 0),
        measured: costs.filter(entry => entry.recipient === recipient).length,
      };
    }),
    usageMoved: moved,
    errors: rounds.filter(round => round.error && round.status !== 'paused').map(round => ({ at: round.at, ant: round.ant, error: round.error! })),
    damagedLines: damaged,
  };
}

const count = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value);
const minute = (at: string) => `${at.slice(0, 16).replace('T', ' ')}Z`;
const STATE_TEXT: Record<FindingState, string> = {
  acted: 'handled by the agent', told_owner: 'told the Owner', acted_and_told: 'handled and told the Owner',
  planned: 'agent plans to handle it', dismissed: 'dismissed', unanswered: 'seen, no answer recorded', waiting: 'waiting to be handed over',
  below_severity: 'not sent: below min_severity', duplicate: 'not sent: already raised', expired: 'not sent in time', undelivered: 'not delivered',
  withdrawn: 'not sent: its ant was switched off or reassigned', memory_full: 'not sent: too many findings remembered',
  settled: 'not sent: answered or settled before the hand-over', about_checks: 'not sent: about these checks themselves', incomplete: 'not sent: the input was incomplete',
  handed_over: 'handed over, no answer yet',
};
const SKIP_TEXT: Record<SkipReason, string> = {
  usage: 'subscription window nearly used', usage_unknown: 'subscription usage unknown',
  rounds_per_day: 'daily round limit', not_configured: 'not configured',
};

export function renderReport(report: AntsReport, options: { all?: boolean } = {}): string {
  const lines = [`Ants report: ${minute(report.from)} to ${minute(report.to)} (UTC)`, ''];
  const sum = (pick: (item: AntTotals) => number) => report.ants.reduce((total, item) => total + pick(item), 0);
  const sent = report.findings.filter(SENT), told = report.findings.filter(reachedOwner), fresh = report.findings.filter(item => item.isNew);
  const useful = report.findings.filter(item => item.answered && ['acted', 'told_owner', 'acted_and_told', 'planned'].includes(item.state));
  const answered = report.findings.filter(item => item.answered && item.state !== 'unanswered');
  const rounds = report.ants.reduce((total, item) => total + item.rounds, 0);
  const moved = (['fiveHour', 'weekly'] as const).map(key => {
    const { points, rounds: seen } = report.usageMoved[key], name = key === 'fiveHour' ? '5h window' : 'weekly window';
    return seen ? `${name} +${points} points (seen in ${seen} of ${rounds} rounds)` : `${name} not seen`;
  });
  const turns = report.recipients.reduce((total, item) => total + item.turns, 0), measured = report.recipients.reduce((total, item) => total + item.measured, 0);
  const read = report.recipients.reduce((total, item) => total + item.read, 0);
  const critical = report.findings.filter(item => item.severity === 'critical' || item.criticalConfirmed);
  if (!report.ants.length && !report.findings.length) lines.push('No rounds in this period.');
  else {
    lines.push('Summary',
      `  Rounds with the model: ${sum(item => item.rounds)} (${sum(item => item.failed)} failed, ${sum(item => item.paused)} cut short, ${sum(item => item.interrupted)} lost when Fleet stopped); ${sum(item => item.unchanged)} more ended after the scripted check: nothing new${sum(item => item.script) ? `; in ${sum(item => item.script)} the script alone found something` : ''}`,
      `  New findings: ${fresh.length}; handed to agents: ${sent.length}; reached the Owner: ${told.length}`,
      `  Useful (handled, told or planned): ${useful.length} of ${answered.length} answered${answered.length ? ` (${Math.round(100 * useful.length / answered.length)}%)` : ''}`,
      `  Critical: ${critical.length} reported, ${critical.filter(item => item.criticalConfirmed).length} confirmed by the agent`,
      `  Tokens: ${count(sum(item => item.tokens.input + item.tokens.cacheWrite))} new input, ${count(sum(item => item.tokens.cacheRead))} from cache, ${count(sum(item => item.tokens.output))} output`,
      `  Hand-over turns of the agents: ${turns}${measured ? `; ${count(read)} tokens of context read in ${measured} of them, mostly from cache${sent.length ? `, about ${count(Math.round(read / measured * turns / sent.length))} for each finding` : ''}` : '; their tokens were not reported'}`,
      `  Subscription, observed movement during rounds: ${moved.join('; ')}. Work of other agents at the same time is included`, '');
    lines.push('By ant', '  name | rounds | without a model | failed | findings | useful | tokens in/cache/out | average time | model');
    for (const item of report.ants) {
      const own = useful.filter(finding => finding.ant === item.ant).length;
      lines.push(`  ${item.ant} | ${item.rounds} | ${item.unchanged + item.script} | ${item.failed} | ${item.findings} | ${own} | `
        + `${count(item.tokens.input + item.tokens.cacheWrite)}/${count(item.tokens.cacheRead)}/${count(item.tokens.output)} | `
        + `${item.rounds > item.interrupted ? formatDuration(item.durationMs / (item.rounds - item.interrupted)) : '-'} | ${item.models.join(', ') || '-'}`);
    }
    lines.push('', 'By recipient', ...(report.recipients.length
      ? report.recipients.map(item => `  ${item.recipient}: ${item.findings} findings in ${item.turns} turns; ${item.toldOwner} reached the Owner${item.measured ? `; ${count(item.read)} tokens of context read` : ''}`)
      : ['  nothing was handed over']));
    const results = new Map<string, number>();
    for (const item of report.findings) {
      const label = `${STATE_TEXT[item.state]}${item.reason ? ` (${item.reason.replace('_', ' ')})` : ''}`;
      results.set(label, (results.get(label) ?? 0) + 1);
    }
    if (results.size) lines.push('', 'What happened to the findings', ...[...results].sort((a, b) => b[1] - a[1]).map(([label, total]) => `  ${total} ${label}`));
  }
  const skips = Object.entries(report.skips) as Array<[SkipReason, number]>;
  if (skips.length) lines.push('', 'Times looking was held back', ...skips.map(([reason, total]) => `  ${total} ${SKIP_TEXT[reason]}`));
  const describe = (item: ReportFinding) => [
    `  ${minute(item.at)} [${item.severity}] ${item.title}`,
    `    ${item.id}, ${item.ant} -> ${item.recipient}: ${STATE_TEXT[item.state]}${item.reason ? ` (${item.reason.replace('_', ' ')})` : ''}`
      + `${item.criticalConfirmed ? ', confirmed critical' : ''}${item.comment ? `. ${item.comment}` : ''}`,
    `    evidence: ${item.evidence.replace(/\s+/g, ' ').slice(0, 200)}`,
  ];
  if (critical.length) lines.push('', 'Critical', ...critical.flatMap(describe));
  const rest = report.findings.filter(item => !critical.includes(item) && (options.all || SENT(item)))
    .sort((a, b) => SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) || b.at.localeCompare(a.at));
  const shown = options.all ? rest : rest.slice(0, 20);
  if (shown.length) lines.push('', options.all ? 'Other findings' : 'Handed to agents', ...shown.flatMap(describe));
  if (rest.length > shown.length) lines.push(`  ... ${rest.length - shown.length} more; use --all`);
  if (report.errors.length) lines.push('', 'Errors', ...report.errors.slice(-10).map(item => `  ${minute(item.at)} ${item.ant}: ${item.error}`));
  if (report.damagedLines) lines.push('', `${report.damagedLines} damaged journal lines were left out.`);
  lines.push('', '"Reached the Owner", "useful" and "confirmed" are the receiving agent\'s own statements.');
  return lines.join('\n');
}
