import type { Exec } from '../exec.js';

/**
 * What `launchctl print` said about a job, parsed ONCE so that the questions
 * asked of it cannot drift apart. They are not the same question:
 *
 * - `liveness` asks "does this role's context still exist" — a loaded job counts,
 *   including one waiting between KeepAlive restarts;
 * - `install` asks "did the job I just bootstrapped actually START" — for which a
 *   job that is loaded, not running, and has already exited once is a failure;
 * - a status must not call a job missing when the probe itself was refused;
 * - a release check needs the arguments launchd loaded, not the file on disk.
 *
 * On systemd one `ActiveState` answers the first two. Here the answers differ, so what
 * is shared is the READING of launchd's output, not its classification.
 */
export interface LaunchdJob {
  /** `launchctl print` exited 0 — the job is loaded in the domain. */
  loaded: boolean;
  /** launchd's own `state = …`, e.g. `running`, `waiting`, `not running`. */
  state?: string;
  /**
   * `last exit code|status|reason = …`. Present only once the program has RUN
   * and exited — which is what separates "died" from "has not started yet".
   */
  lastExit?: string;
  /** The process launchd runs for the job now. */
  pid?: number;
  /** The command launchd loaded, which a running process keeps even after its plist changed. */
  arguments?: string[];
  /** The domain has no such service: a definite negative, not a failed probe. */
  notFound: boolean;
  /** Why the probe itself could not be read, when it could not. */
  failure?: string;
  /** launchctl's own text for a loaded job. */
  text?: string;
}

/**
 * The spelling of the last-exit line is not stable across macOS releases
 * (`last exit code`, `last exit status`, `last exit reason`), so match the
 * family rather than one member. This is the load-bearing signal in
 * `classifyStart`, so it errs towards NOT matching: an unrecognised spelling
 * yields `unknown`, never a false failure.
 */
const LAST_EXIT_RE = /^\s*last exit (?:code|status|reason)\s*=\s*(.+?)\s*$/mi;
const STATE_RE = /^\s*state\s*=\s*(.+?)\s*$/m;
const PID_RE = /^\s*pid\s*=\s*([1-9]\d*)\s*$/m;
const ARGUMENTS_RE = /^\s*arguments\s*=\s*\{\n([\s\S]*?)\n\s*\}\s*$/m;

/** Read one job, e.g. `gui/501/network.ours.fleet`. Changes nothing. */
export async function readLaunchdJob(exec: Exec, target: string): Promise<LaunchdJob> {
  const label = target.split('/').at(-1)!;
  const r = await exec('launchctl', ['print', target]);
  if (r.code !== 0) return {
    loaded: false,
    notFound: /could not find service|no such process/i.test(`${r.stdout}\n${r.stderr}`),
    failure: `launchctl print ${label} failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`,
  };
  const pid = PID_RE.exec(r.stdout)?.[1];
  return {
    loaded: true,
    notFound: false,
    state: STATE_RE.exec(r.stdout)?.[1],
    lastExit: LAST_EXIT_RE.exec(r.stdout)?.[1],
    ...(pid ? { pid: Number(pid) } : {}),
    arguments: ARGUMENTS_RE.exec(r.stdout)?.[1].split('\n').map(line => line.trim()),
    text: r.stdout.trim(),
  };
}

/** The status text of a service: launchd's own, a definite absence, or an honest "unknown". */
export async function launchdStatus(exec: Exec, target: string): Promise<string> {
  const job = await readLaunchdJob(exec, target);
  if (job.loaded) return job.text!;
  return job.notFound ? `not loaded (${target.split('/').at(-1)})` : `unknown: ${job.failure}`;
}
