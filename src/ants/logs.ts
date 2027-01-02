import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stateRoot } from '../paths.js';
import { clean, type CollectDeps } from './collect.js';
import { tailOf } from './ledger.js';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const PROBLEM = /\b(?:error|failed|failure|fatal|panic|refused|denied|timed out|unavailable|unhealthy|held down|degraded|crash(?:ed)?|abrupt(?:ly)?|unhandled|uncaught|exception|[A-Z]\w*Error|ERR_\w+|ECONN\w+|ETIMEDOUT|EPIPE|ENOENT|EACCES|EADDRINUSE|EHOSTUNREACH|ENOSPC)\b/i;
/** Words of trouble in a line that says there was none. */
const FINE = /"(?:failure|error)"\s*:\s*(?:null|false|"")|\b(?:0|no|without) (?:errors?|failures?|failed)\b/gi;
/** Notices of a browser that an agent started, about the sound system and thread priorities of the desktop. */
const HARMLESS = /^(?:pw\.\w+: |Failed to apply scheduling attributes to thread )/;
export const isProblem = (line: string) => PROBLEM.test(line.replace(FINE, ''));

export interface LogLine { text: string; at?: string; /** The log itself marks it as a warning or worse. */ marked?: boolean }
/** Problem lines of several logs. The same one again and again, apart from numbers and ids, is one entry with a count. */
export class Problems {
  private readonly kinds = new Map<string, { count: number; source: string; line: string; at?: string; who: Set<string> }>();
  /** `who`: the agent it happened to, if the same problem of several agents is one. */
  add(source: string, lines: readonly LogLine[], who?: string): void {
    for (const [index, { text, at, marked }] of lines.entries()) {
      // A line of a stack trace belongs to the error above it.
      if (/^\s+at /.test(text) || HARMLESS.test(text) || !(marked || isProblem(text))) continue;
      const trace = lines.slice(index + 1, index + 3).map(line => line.text).filter(line => /^\s+at /.test(line));
      const line = [text, ...trace.map(item => item.trim())].join(' | ').replace(/\x1b\[[0-9;]*m/g, '');
      const key = `${source}: ${text.replace(/\x1b\[[0-9;]*m/g, '').replace(/[0-9a-f]{8,}/gi, '#').replace(/\d+/g, '#')}`.slice(0, 200), entry = this.kinds.get(key);
      const known = entry ?? { count: 0, source, line, who: new Set<string>() };
      this.kinds.set(key, { ...known, count: known.count + 1, who: who ? known.who.add(who) : known.who, ...(!at || !known.at || at >= known.at ? { line, ...(at ? { at } : {}) } : {}) });
    }
  }
  /** What is new to know: another problem, or the same one ten times as often. */
  get digest(): unknown[] { return [...this.kinds].map(([key, item]) => [key, String(item.count).length]).sort(); }
  get size(): number { return this.kinds.size; }
  lines(max = 30): string[] {
    const all = [...this.kinds.values()].sort((a, b) => b.count - a.count);
    return [...all.slice(0, max).map(item => `- ${item.count}x ${item.source}: ${clean(item.line, 400)}${item.who.size ? ` [in ${[...item.who].slice(0, 5).join(', ')}${item.who.size > 5 ? ` and ${item.who.size - 5} more` : ''}]` : ''}${item.at ? ` (last at ${item.at.slice(0, 19)}Z)` : ''}`),
      ...(all.length > max ? [`(${all.length - max} more kinds of problem lines left out)`] : [])];
  }
}

/** Since the last look, at most a day. Before the first one, the last hours: for logs whose lines carry times. */
export const logSince = (deps: CollectDeps, mark: string) => Math.max(deps.now - DAY, deps.marks?.[mark] ?? deps.now - 6 * HOUR);

/** What was written to a file since the last look. Nothing at the first one: its lines may be old. */
export function newLines(path: string, mark: string, deps: CollectDeps, marks: Record<string, number>): LogLine[] {
  let size = 0;
  try { size = statSync(path).size; } catch { /* not written yet */ }
  const part = tailOf(path, 128 * 1024, deps.marks?.[mark] ?? size);
  marks[mark] = part.size;
  return part.text.split('\n').filter(Boolean).map(text => ({ text }));
}
const filesIn = (dir: string, wanted: RegExp) => { try { return readdirSync(dir).filter(name => wanted.test(name)).sort(); } catch { return []; } };

/** Everything the Fleet services print. What a program prints itself has no level in the journal. */
export async function serviceJournal(deps: CollectDeps, marks: Record<string, number>, problems: Problems): Promise<void> {
  if (process.platform !== 'linux') return;
  const since = logSince(deps, 'journal:');
  const result = await deps.run('journalctl', ['--user', '-u', 'ours-fleet*', '--since', `@${Math.floor(since / 1000)}`, '-n', '5000', '-o', 'json',
    '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_USER_UNIT,USER_UNIT', '--no-pager', '-q']);
  // Not read: the next look starts at the same place.
  marks['journal:'] = result.code === 0 ? deps.now : since;
  if (result.code !== 0) return;
  const units = new Map<string, LogLine[]>();
  for (const line of result.stdout.split('\n')) {
    if (!line) continue;
    try {
      const item = JSON.parse(line) as { MESSAGE?: unknown; PRIORITY?: string; _SYSTEMD_USER_UNIT?: string; USER_UNIT?: string; __REALTIME_TIMESTAMP?: string };
      const text = typeof item.MESSAGE === 'string' ? item.MESSAGE : Array.isArray(item.MESSAGE) ? Buffer.from(item.MESSAGE as number[]).toString('utf8') : '';
      const unit = (item.USER_UNIT ?? item._SYSTEMD_USER_UNIT ?? 'ours-fleet').replace(/\.service$/, ''), at = Number(item.__REALTIME_TIMESTAMP) / 1000;
      if (!units.has(unit)) units.set(unit, []);
      units.get(unit)!.push({ text, marked: Number(item.PRIORITY ?? 6) <= 4, ...(Number.isFinite(at) ? { at: new Date(at).toISOString() } : {}) });
    } catch { /* a line that was cut */ }
  }
  for (const [unit, lines] of units) problems.add(unit, lines);
}
/** Fleet's own log files (macOS has no journal), and those of the Codex server it uses. */
export function serviceFiles(deps: CollectDeps, marks: Record<string, number>, problems: Problems): void {
  const folders = [[join(stateRoot(), 'logs'), /\.log$/, ''], [join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-daemon'), /\.stderr\.log$/, 'codex ']] as const;
  for (const [dir, wanted, label] of folders) for (const name of filesIn(dir, wanted))
    problems.add(`${label}${name.replace(/(?:\.stderr)?\.log$/, '')}`, newLines(join(dir, name), `file:${label}${name}`, deps, marks));
}

// ── The ours services and the agents' connection to them ───────────────────

const LABELS = ['com.docker.compose.project', 'com.docker.compose.project.working_dir', 'com.docker.compose.service', 'network.ours.instance-id', 'network.ours.installer-version'];
interface ContainerState { Status?: string; ExitCode?: number; OOMKilled?: boolean; StartedAt?: string; Health?: { Status?: string }; Healthcheck?: { Status?: string } }

/** State and logs of the containers that the ours installer made, in Docker or Podman. */
export async function containers(deps: CollectDeps, marks: Record<string, number>, problems: Problems): Promise<{ notes: string[]; versions: string[] }> {
  const notes: string[] = [], versions = new Set<string>(), seen = new Set<string>();
  for (const engine of ['docker', 'podman']) {
    const listed = await deps.run(engine, ['ps', '-a', '--no-trunc', '--format', ['{{.ID}}', ...LABELS.map(label => `{{.Label "${label}"}}`)].join('\t')]);
    const before = deps.marks?.[`engine:${engine}`];
    if (listed.code !== 0) {
      // Not installed, as on most hosts for one of the two, unless there were containers the last time.
      if (before) { marks[`engine:${engine}`] = before; notes.push(`- ${engine} does not answer, so nothing is known about the ${before} ours containers it had`); }
      continue;
    }
    const mine = listed.stdout.split('\n').map(line => line.split('\t').map(value => value.trim()))
      // An image passes its labels on. Only an installation has a folder too.
      .filter(([id, project, folder, , instance]) => id && !seen.has(id) && /^ours-/.test(project ?? '') && folder && (instance || /[/\\]runtime$/.test(folder)));
    if (!mine.length) continue;
    marks[`engine:${engine}`] = mine.length;
    for (const [id, project, , service, , version] of mine as string[][]) {
      seen.add(id!);
      if (version) versions.add(version);
      const name = `${project} ${service}`, inspected = await deps.run(engine, ['inspect', '--format', '{{json .State}}\t{{.RestartCount}}\t{{.HostConfig.RestartPolicy.Name}}', id!]);
      const [json = '', count = '0', policy = ''] = inspected.stdout.trim().split('\t');
      let state: ContainerState = {};
      try { state = JSON.parse(json) as ContainerState; } catch { /* removed in between */ continue; }
      const restarts = Number(count) || 0, mark = `restarts:${id}`, since = logSince(deps, `log:${id}`);
      const more = restarts - (deps.marks?.[mark] ?? (Date.parse(state.StartedAt ?? '') >= since ? 0 : restarts));
      marks[mark] = restarts;
      // A container without a restart rule does one job and ends.
      const lasting = !!policy && policy !== 'no', health = (state.Health ?? state.Healthcheck)?.Status;
      if (lasting && state.Status !== 'running') notes.push(`- ${name}: is ${clean(state.Status ?? 'unknown', 40)} with exit code ${Number(state.ExitCode)}, but should always run`);
      else if (health === 'unhealthy') notes.push(`- ${name}: runs, but its health check fails`);
      if (more > 0) notes.push(`- ${name}: was restarted ${more} times after it ended by itself, last at ${clean(state.StartedAt ?? '', 19)}Z`);
      if (state.OOMKilled) notes.push(`- ${name}: was ended because it used too much memory`);
      // What a service prints goes to both streams.
      const log = await deps.run('sh', ['-c', 'exec "$0" logs --timestamps --since "$1" --tail 3000 "$2" 2>&1', engine, new Date(since).toISOString(), id!]);
      marks[`log:${id}`] = log.code === 0 ? deps.now : since;
      if (log.code === 0) problems.add(name, log.stdout.split('\n').map(line => {
        const [, at, text] = /^(\d{4}-\d\d-\d\dT\S+) ?(.*)$/s.exec(line) ?? [], time = Date.parse(at ?? '');
        return { text: text ?? line, ...(Number.isFinite(time) ? { at: new Date(time).toISOString() } : {}) };
      }));
      else notes.push(`- ${name}: its log cannot be read`);
    }
  }
  return { notes, versions: [...versions] };
}

/** Errors that Claude Code noted about the ours tools of Fleet's agents. Its other sessions are left out. Codex keeps no such file. */
export function clientLogs(deps: CollectDeps, marks: Record<string, number>, problems: Problems): void {
  const since = logSince(deps, 'client:'), own = stateRoot().replace(/[^A-Za-z0-9]/g, '-');
  marks['client:'] = deps.now;
  const root = join(process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'claude-cli-nodejs');
  const files = filesIn(root, /./).filter(name => name.startsWith(`${own}-`)).flatMap(project => filesIn(join(root, project), /^mcp-logs-(?:.*-)?ours(?:-|$)/).flatMap(folder =>
    filesIn(join(root, project, folder), /\.jsonl$/).flatMap(file => {
      const path = join(root, project, folder, file);
      try { const at = statSync(path).mtimeMs; return at >= since ? [{ path, at, project }] : []; } catch { return []; }
    })));
  for (const { path, project } of files.sort((a, b) => b.at - a.at).slice(0, 60)) {
    const lines = tailOf(path, 64 * 1024).text.split('\n').flatMap(line => {
      if (!line.includes('"error"')) return [];
      try {
        const item = JSON.parse(line) as { error?: unknown; timestamp?: string };
        return typeof item.error === 'string' && Date.parse(item.timestamp ?? '') >= since
          // Whatever the program prints is an error to Claude Code, also that it is ready.
          ? [{ text: item.error.trim(), at: item.timestamp!, marked: !item.error.startsWith('Server stderr:') }] : [];
      } catch { return []; }
    });
    problems.add('ours tools', lines, project.slice(own.length + 1).replace(/^(?:agents|workspaces-tasks|tmp)-/, ''));
  }
}
