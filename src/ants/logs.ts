import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { redactLogLines } from '../application/log-service.js';
import { stateRoot } from '../paths.js';
import { clean, type CollectDeps } from './collect.js';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const PROBLEM = /\b(?:error|failed|failure|fatal|panic|refused|denied|timed out|unavailable|unhealthy|held down|degraded|crash(?:ed)?|abrupt(?:ly)?|unhandled|uncaught|exception|[A-Z]\w*Error|ERR_\w+|ECONN\w+|ETIMEDOUT|EPIPE|ENOENT|EACCES|EADDRINUSE|EHOSTUNREACH|ENOSPC)\b/i;
/** Words of trouble in a line that says there was none. */
const FINE = /"(?:failure|error)"\s*:\s*(?:null|false|"")|\b(?:0|no|without) (?:errors?|failures?|failed)\b/gi;
/** Notices of a browser that an agent started, about the sound system and thread priorities of the desktop. */
const HARMLESS = /^(?:pw\.\w+: |Failed to apply scheduling attributes to thread )/;
export const isProblem = (line: string) => PROBLEM.test(line.replace(FINE, ''));

export interface LogLine { text: string; at?: string; /** The log itself marks it as a warning or worse. */ marked?: boolean }
/** Without what changes each time. A status or exit code stays: it tells one problem from another. */
const fold = (text: string) => text.replace(/\b(HTTP|status|code)([ :=(/]*)(\d{1,3})\b/gi, (_all, name: string, between: string, code: string) => `${name}${between}${code.replace(/\d/g, digit => 'ghijklmnop'[Number(digit)]!)}`)
  .replace(/[0-9a-f]{8,}/gi, '#').replace(/\d+/g, '#');

/** Problem lines of several logs. The same one again and again, apart from numbers and ids, is one entry with a count. */
export class Problems {
  private readonly kinds = new Map<string, { count: number; source: string; line: string; at?: string; who: Set<string> }>();
  /** `who`: the agent it happened to, if the same problem of several agents is one. */
  add(from: string, lines: readonly LogLine[], who?: string): void {
    // All lines of a log together and before anything is picked from them: a key runs over many lines.
    const source = clean(from, 80), texts = redactLogLines(lines.map(line => line.text.replace(/\x1b\[[0-9;]*m/g, ''))).map(line => line.text);
    for (const [index, { at, marked }] of lines.entries()) {
      const text = texts[index]!;
      // A line of a stack trace belongs to the error above it.
      if (/^\s+at /.test(text) || text === '[REDACTED]' || HARMLESS.test(text) || !(marked || isProblem(text))) continue;
      const line = [text, ...texts.slice(index + 1, index + 3).filter(item => /^\s+at /.test(item)).map(item => item.trim())].join(' | ');
      const key = `${source}: ${fold(text)}`.slice(0, 200), known = this.kinds.get(key) ?? { count: 0, source, line, who: new Set<string>() };
      this.kinds.set(key, { ...known, count: known.count + 1, who: who ? known.who.add(clean(who, 80)) : known.who, ...(!at || !known.at || at >= known.at ? { line, ...(at ? { at } : {}) } : {}) });
    }
  }
  /** What is new to know: another problem, another agent that has it, or the same one ten times as often. */
  get digest(): unknown[] { return [...this.kinds].map(([key, item]) => [key, String(item.count).length, [...item.who].sort()]).sort(); }
  get size(): number { return this.kinds.size; }
  lines(max = 30): string[] {
    const all = [...this.kinds.values()].sort((a, b) => b.count - a.count);
    return [...all.slice(0, max).map(item => `- ${item.count}x ${item.source}: ${clean(item.line, 400)}${item.who.size ? ` [in ${[...item.who].slice(0, 5).join(', ')}${item.who.size > 5 ? ` and ${item.who.size - 5} more` : ''}]` : ''}${item.at ? ` (last at ${item.at.slice(0, 19)}Z)` : ''}`),
      ...(all.length > max ? [`(${all.length - max} more kinds of problem lines left out)`] : [])];
  }
}

/** Since the last look, at most a day. Before the first one, the last hours: for logs whose lines carry times. */
export const logSince = (deps: CollectDeps, mark: string) => Math.max(deps.now - DAY, deps.marks?.[mark] ?? deps.now - 6 * HOUR);

/** A file or folder itself. A link could lead to something else. */
const plain = (path: string, folder = false) => { try { const item = lstatSync(path); return (folder ? item.isDirectory() : item.isFile()) ? item : undefined; } catch { return undefined; } };
const filesIn = (dir: string, wanted: RegExp) => { try { return readdirSync(dir).filter(name => wanted.test(name)).sort(); } catch { return []; } };

const FILE_BYTES = 512 * 1024;
const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest().readUInt32BE(0);
/**
 * The complete lines that were written to a file since the last look. None at the first one, unless `whole`: its lines may be old.
 * Undefined when the file is there but cannot be read.
 */
export function newLines(path: string, mark: string, deps: CollectDeps, marks: Record<string, number>, whole = false): LogLine[] | undefined {
  const keep = (at: number, file?: number, before?: number) => Object.assign(marks, { [mark]: at }, file === undefined ? {} : { [`${mark}#file`]: file, [`${mark}#text`]: before });
  const last = deps.marks?.[mark] ?? (whole ? 0 : undefined), lastFile = deps.marks?.[`${mark}#file`], lastText = deps.marks?.[`${mark}#text`];
  // Not written yet. Once it is, all of it is new.
  if (!existsSync(path)) { keep(0); return []; }
  if (!plain(path)) return [];
  let fd: number;
  try { fd = openSync(path, 'r'); } catch { if (last !== undefined) keep(last, lastFile, lastText); return undefined; }
  try {
    const { size, ino } = fstatSync(fd);
    const read = (from: number, to: number) => { const bytes = Buffer.alloc(Math.max(0, to - from)); return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, from)); };
    const before = (at: number) => fingerprint(read(Math.max(0, at - 64), at));
    // Another file under the same name, or the same one written anew, starts at its beginning.
    const same = last !== undefined && last <= size && (lastFile === undefined || (lastFile === ino && lastText === before(last)));
    const from = last === undefined ? size : same ? last : 0, start = Math.max(last === undefined ? 0 : from, size - FILE_BYTES);
    const bytes = read(start, size), end = bytes.lastIndexOf(10) + 1;
    // A line that is still being written is for the next look, unless it has no end at all.
    const done = end || bytes.length < FILE_BYTES ? start + end : size;
    keep(done, ino, before(done));
    if (last === undefined) return [];
    const rows = bytes.subarray(0, end).toString('utf8').split('\n');
    return (start > from ? rows.slice(1) : rows).filter(Boolean).map(text => ({ text }));
  } catch { if (last !== undefined) keep(last, lastFile, lastText); return undefined; } finally { closeSync(fd); }
}

/** Everything the Fleet services print. What a program prints itself has no level in the journal. */
export async function serviceJournal(deps: CollectDeps, marks: Record<string, number>, problems: Problems): Promise<string[]> {
  if (process.platform !== 'linux') return [];
  const since = logSince(deps, 'journal:');
  const result = await deps.run('journalctl', ['--user', '-u', 'ours-fleet*', '--since', `@${Math.floor(since / 1000)}`, '-n', '5000', '-o', 'json',
    '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_USER_UNIT,USER_UNIT', '--no-pager', '-q']);
  if (result.code !== 0) {
    // The next look starts at the same place. A host that never had a journal is not a problem.
    if (deps.marks?.['journal:'] === undefined) return [];
    marks['journal:'] = deps.marks['journal:'];
    return ['- the journal of the Fleet services cannot be read any more'];
  }
  marks['journal:'] = deps.now;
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
  return [];
}
/** Fleet's own log files (macOS has no journal), and those of the Codex server it uses. */
export function serviceFiles(deps: CollectDeps, marks: Record<string, number>, problems: Problems): string[] {
  const notes: string[] = [];
  const folders = [[join(stateRoot(), 'logs'), /\.log$/, ''], [join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-daemon'), /\.stderr\.log$/, 'codex ']] as const;
  for (const [dir, wanted, label] of folders) for (const name of filesIn(dir, wanted))
{
    const source = `${label}${name.replace(/(?:\.stderr)?\.log$/, '')}`, lines = newLines(join(dir, name), `file:${label}${name}`, deps, marks);
    if (lines) problems.add(source, lines); else notes.push(`- ${clean(source, 80)}: its log cannot be read`);
  }
  return notes;
}

// ── The ours services and the agents' connection to them ───────────────────

const LABELS = ['com.docker.compose.project', 'com.docker.compose.project.working_dir', 'com.docker.compose.service', 'network.ours.instance-id', 'network.ours.installer-version', 'network.ours.installation-root'];
const SERVICES = ['daemon', 'messenger', 'gateway', 'cowork', 'telegram'];
/**
 * Whether the ours installer made this container. A name proves nothing, other software can start with ours- too:
 * it takes the installer's own labels, or for older installations its record in the folder that the container names.
 */
function isOurs([, project = '', folder = '', service = '', instance = '', , root = '']: readonly string[]): boolean {
  if (!project || !folder || !SERVICES.includes(service)) return false;
  if (instance || root) return !!instance && root === dirname(folder);
  try {
    const record = JSON.parse(readFileSync(join(dirname(folder), 'installation.json'), 'utf8')) as { project?: unknown; workDir?: unknown; instanceId?: unknown; services?: unknown };
    return record.project === project && record.workDir === folder && !!record.instanceId && Array.isArray(record.services) && record.services.includes(service);
  } catch { return false; }
}
interface ContainerState { Status?: string; ExitCode?: number; OOMKilled?: boolean; StartedAt?: string; Health?: { Status?: string }; Healthcheck?: { Status?: string } }

/** State and logs of the containers that the ours installer made, in Docker or Podman. */
export async function containers(deps: CollectDeps, marks: Record<string, number>, problems: Problems): Promise<{ notes: string[]; versions: string[] }> {
  const notes: string[] = [], versions = new Set<string>(), seen = new Set<string>();
  let lost = false;
  for (const engine of ['docker', 'podman']) {
    const listed = await deps.run(engine, ['ps', '-a', '--no-trunc', '--format', ['{{.ID}}', ...LABELS.map(label => `{{.Label "${label}"}}`)].join('\t')]);
    const before = deps.marks?.[`engine:${engine}`];
    if (listed.code !== 0) {
      // Not installed, as on most hosts for one of the two, unless there were containers the last time.
      if (before) { marks[`engine:${engine}`] = before; lost = true; notes.push(`- ${engine} does not answer, so nothing is known about the ${before} ours containers it had`); }
      continue;
    }
    const mine = listed.stdout.split('\n').map(line => line.split('\t').map(value => value.trim()))
      .filter(row => row[0] && !seen.has(row[0]) && isOurs(row));
    if (before && mine.length < before) notes.push(`- ${engine} has ${mine.length} ours containers, it had ${before} at the last look`);
    if (!mine.length) continue;
    marks[`engine:${engine}`] = mine.length;
    for (const [id, project, , service, , version] of mine as string[][]) {
      seen.add(id!);
      if (version) versions.add(version);
      const name = clean(`${project} ${service}`, 80), inspected = await deps.run(engine, ['inspect', '--format', '{{json .State}}\t{{.RestartCount}}\t{{.HostConfig.RestartPolicy.Name}}', id!]);
      const [json = '', count = '0', policy = ''] = inspected.stdout.trim().split('\t');
      let state: ContainerState = {};
      try { if (inspected.code !== 0) throw new Error(); state = JSON.parse(json) as ContainerState; } catch {
        for (const key of [`log:${id}`, `restarts:${id}`]) if (deps.marks?.[key] !== undefined) marks[key] = deps.marks[key]!;
        notes.push(`- ${name}: its state cannot be read`);
        continue;
      }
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
      if (log.code === 0) marks[`log:${id}`] = deps.now; else if (deps.marks?.[`log:${id}`] !== undefined) marks[`log:${id}`] = deps.marks[`log:${id}`]!;
      if (log.code === 0) problems.add(name, log.stdout.split('\n').map(line => {
        const [, at, text] = /^(\d{4}-\d\d-\d\dT\S+) ?(.*)$/s.exec(line) ?? [], time = Date.parse(at ?? '');
        return { text: text ?? line, ...(Number.isFinite(time) ? { at: new Date(time).toISOString() } : {}) };
      }));
      else notes.push(`- ${name}: its log cannot be read`);
    }
  }
  // Nobody knows which containers an engine has that does not answer: the next look goes on where the last good one was.
  if (lost) for (const [key, value] of Object.entries(deps.marks ?? {})) if (/^(?:log|restarts):/.test(key)) marks[key] ??= value;
  return { notes, versions: [...versions] };
}

const CLIENT_FILES = 60;
/** The names under which Fleet and the installer register the ours tools. */
const TOOLS = ['ours', 'ours-fleet', 'plugin-ours-network-ours'];
/** Errors that Claude Code noted about the ours tools in the work folders of these agents. Codex keeps no such file. */
export function clientLogs(agents: ReadonlyArray<{ name: string; dir: string }>, deps: CollectDeps, marks: Record<string, number>, problems: Problems): string[] {
  // A file's time can lag a little behind the clock, and a note is stamped before it is written. This is only for files
  // that were not read before, so nothing comes twice.
  const since = logSince(deps, 'client:') - 60_000, seen = new Set<string>(), notes = new Set<string>();
  marks['client:'] = deps.now;
  const root = join(process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'claude-cli-nodejs');
  if (!plain(root, true)) return [];
  const files = agents.flatMap(({ name, dir }) => {
    // Where the agent's sessions run: its own folder, unless its runner wrote down another one. Claude Code uses the real path.
    let cwd = dir;
    try { cwd = readFileSync(join(dir, '.cwd'), 'utf8').trim() || dir; } catch { /* its own folder */ }
    try { cwd = realpathSync(cwd); } catch { return []; }
    const project = join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'));
    if (seen.has(project) || !plain(project, true)) return [];
    seen.add(project);
    return TOOLS.map(tool => join(project, `mcp-logs-${tool}`)).filter(folder => plain(folder, true)).flatMap(folder => filesIn(folder, /\.jsonl$/).flatMap(file => {
      const path = join(folder, file), at = plain(path)?.mtimeMs ?? 0, mark = `client:${createHash('sha256').update(path).digest('hex').slice(0, 16)}`, known = deps.marks?.[mark] !== undefined;
      return at >= (known ? deps.now - DAY : since) ? [{ path, at, name, mark, known }] : [];
    }));
  }).sort((a, b) => b.at - a.at);
  for (const [index, { path, name, mark, known }] of files.entries()) {
    const lines = index < CLIENT_FILES ? newLines(path, mark, deps, marks, true) : undefined;
    if (!lines) {
      // All of it is still to be read, or what follows the last good look.
      for (const key of [mark, `${mark}#file`, `${mark}#text`]) if (deps.marks?.[key] !== undefined) marks[key] = deps.marks[key]!;
      if (index < CLIENT_FILES) { marks[mark] ??= 0; notes.add(`- ${clean(name, 80)}: what Claude Code noted about its ours tools cannot be read`); }
      continue;
    }
    problems.add('ours tools', lines.flatMap(({ text }) => {
      if (!text.includes('"error"')) return [];
      try {
        const item = JSON.parse(text) as { error?: unknown; timestamp?: string };
        // The position tells what is new. Only in a file that was not read before the time does.
        return typeof item.error === 'string' && Date.parse(item.timestamp ?? '') >= (known ? deps.now - DAY : since)
          // Whatever the program prints is an error to Claude Code, also that it is ready.
          ? [{ text: item.error.trim(), at: item.timestamp!, marked: !item.error.startsWith('Server stderr:') }] : [];
      } catch { return []; }
    }), name);
  }
  return [...notes];
}
