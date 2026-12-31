import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { stateRoot } from './paths.js';

/**
 * Detached Fleet workers (room provision/settle/delete/close, launched by
 * launchFleetWorker under systemd-run, launchctl or a detached spawn) run outside
 * the supervisor's member leases. Each one registers its pid here for its whole
 * run, and a state migration fences new ones out: the worker registers and then
 * checks the fence, while the migration writes the fence and then reads the
 * registrations, so at least one of them sees the other.
 */
export const FLEET_EXTERNAL_WORKER_ENV = 'OURS_FLEET_EXTERNAL_WORKER';
const registry = () => join(stateRoot(), 'supervisor', 'external-workers');
const fencePath = () => join(stateRoot(), 'supervisor', 'external-workers.fence');

/** Present from the first write of migrate-assistant until it completes, including across a crash. */
export const assistantMigrationJournalPath = () => join(stateRoot(), 'assistant-migration.json');

type Registration = { pid: number; operation: string; startedAt: number };
type Fence = { pid: number; reason: string; since: number };

function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return undefined; }
}
function createExclusive(path: string, value: unknown): boolean {
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
  try { writeSync(fd, JSON.stringify(value) + '\n'); } finally { closeSync(fd); }
  return true;
}

export class ExternalWorkerFencedError extends Error {
  constructor(readonly reason: string) { super(`Fleet is fenced for ${reason}; this worker did not start, run it again afterwards`); }
}

/** Why new Fleet work may not start now, if it may not: a live fence, or an unfinished migration. */
export function fleetAdmissionFence(): string | undefined {
  if (existsSync(fencePath())) {
    const fence = readJson<Fence>(fencePath());
    if (!fence || alive(fence.pid)) return fence?.reason ?? 'a migration';
  }
  if (existsSync(assistantMigrationJournalPath()))
    return 'an unfinished Assistant migration (run ours-fleet migrate-assistant --write to finish it)';
  return undefined;
}

export class FleetAdmissionFencedError extends Error {
  readonly code = 'FLEET_MAINTENANCE_FENCED';
  constructor(readonly reason: string, what: string) { super(`FLEET_MAINTENANCE_FENCED: ${what} did not start: Fleet is fenced for ${reason}`); }
}
/**
 * Admission check for every new Fleet runtime or worker: a member registration, an
 * Agent run, a watchdog scheduler, a detached worker. Refuses while a migration
 * holds the fence or its journal records an unfinished migration (a crash leaves
 * the journal, so admission stays closed until the migration is finished).
 */
export function assertFleetAdmission(what: string): void {
  const reason = fleetAdmissionFence();
  if (reason) throw new FleetAdmissionFencedError(reason, what);
}

/** Register this process as a running detached worker. Throws (unregistered) while a migration holds the fence. */
export function enterExternalWorker(operation: string): () => void {
  mkdirSync(registry(), { recursive: true, mode: 0o700 });
  const path = join(registry(), `${process.pid}-${randomUUID()}.json`);
  createExclusive(path, { pid: process.pid, operation, startedAt: Date.now() } satisfies Registration);
  const leave = () => { rmSync(path, { force: true }); };
  const reason = fleetAdmissionFence();
  if (reason) { leave(); throw new ExternalWorkerFencedError(reason); }
  process.once('exit', leave);
  return leave;
}

/**
 * Fence out new detached workers, then refuse if any registered worker is still
 * running. Returns the release; on refusal nothing is left behind. A fence whose
 * holder died (a crashed migration) is stale and replaced.
 */
export function fenceExternalWorkers(reason: string): { release: () => void } | { running: Registration[] } {
  mkdirSync(registry(), { recursive: true, mode: 0o700 });
  const ours: Fence = { pid: process.pid, reason, since: Date.now() };
  if (!createExclusive(fencePath(), ours)) {
    const held = readJson<Fence>(fencePath());
    if (held && alive(held.pid) && held.pid !== process.pid) return { running: [{ pid: held.pid, operation: held.reason, startedAt: held.since }] };
    rmSync(fencePath(), { force: true });
    if (!createExclusive(fencePath(), ours)) return { running: [{ pid: -1, operation: 'another fence', startedAt: Date.now() }] };
  }
  const release = () => {
    const held = readJson<Fence>(fencePath());
    if (held?.pid === process.pid && held.since === ours.since) rmSync(fencePath(), { force: true });
  };
  const running: Registration[] = [];
  for (const name of readdirSync(registry())) {
    if (!name.endsWith('.json')) continue;
    const entry = readJson<Registration>(join(registry(), name));
    if (entry && alive(entry.pid) && entry.pid !== process.pid) running.push(entry);
    else rmSync(join(registry(), name), { force: true }); // a worker that died without leaving
  }
  if (running.length) { release(); return { running }; }
  return { release };
}
