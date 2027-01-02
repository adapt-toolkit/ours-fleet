/**
 * Task Progress: the append-only log of a mission's milestones and its result, each entry optionally with files.
 *
 * Entries live in the task record and change only under the task lock. File bytes live in Fleet's private per-task
 * store, outside the agent-writable workspace: they stay readable after the mission ended and are removed with the
 * task. The store also holds the files of To review packages written by an earlier Fleet (`task-review-archive.ts`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stateRoot } from '../paths.js';
import { MAX_FILE_BYTES, openDirectory } from '../file-delivery/reader.js';
import { contributionUnread, getTask, TaskStateError, updateTaskContribution } from './task-state.js';
import { assertWorkspacePresent } from './workspace.js';
import type {
  TaskContributionAuthor, TaskProgressEntry, TaskRecord, TaskReview, TaskFile,
} from './types.js';

/**
 * Maximum length of a new Progress entry, in Unicode code points of the exact
 * submitted text (no normalization or trimming). A combining sequence or a
 * joined emoji counts as each of its code points. Stored entries are not
 * re-checked, so older, longer entries still read and display.
 */
export const PROGRESS_TEXT_MAX = 400;
export const PROGRESS_MAX_ENTRIES = 200;
/** Further places only a result entry may use, so a full log never stops a mission from reporting its outcome. */
export const PROGRESS_RESULT_RESERVE = 20;
export const PROGRESS_MAX_FILES = 10;
export const PROGRESS_FILE_MAX_BYTES = MAX_FILE_BYTES;
/** Stored bytes per task, including copies not yet referenced. */
const REVIEW_STORE_MAX_BYTES = 200 * 1024 * 1024;
const REVIEW_STORE_MAX_FILES = 40;
/** An unreferenced copy older than this belongs to a failed or abandoned attach. */
const ORPHAN_AGE_MS = 10 * 60 * 1000;
const REQUEST_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const TASK_ID = /^[0-9a-z]{9}[0-9a-f]{8}$/;
const ARTIFACT_ID = /^[a-f0-9-]{36}$/;

/** Types a browser can open safely from a blob; everything else is download-only. */
const MIME_BY_EXTENSION: Record<string, string> = {
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain',
  '.json': 'application/json', '.csv': 'text/csv', '.diff': 'text/x-diff', '.patch': 'text/x-diff',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.html': 'text/html', '.svg': 'image/svg+xml',
};

export class TaskProgressError extends Error {
  constructor(readonly code: 'invalid_request' | 'idempotency_conflict' | 'limit_exceeded' | 'conflict' | 'not_found', message: string) {
    super(message);
  }
}

function assertTaskId(taskId: string): void {
  if (!TASK_ID.test(taskId)) throw new TaskStateError('invalid task ID: expected the canonical 17-character lowercase ID');
}

/**
 * Retry keys are scoped to the author: an agent by its authenticated identity
 * CID (stable across MCP and CLI), or by role name when no CID is known; the
 * local operator by surface.
 */
function authorKey(author: TaskContributionAuthor): string {
  if (author.kind !== 'agent') return `local_control:${author.surface}`;
  return author.identity_cid ? `agent-cid:${author.identity_cid}` : `agent:${author.role}`;
}

function checkRequestKey(requestKey: string | undefined): void {
  if (requestKey !== undefined && !REQUEST_KEY.test(requestKey))
    throw new TaskProgressError('invalid_request', 'request_key must be 1-128 characters of letters, digits, ".", "_", ":" or "-"');
}

export function fileMime(name: string): string {
  return MIME_BY_EXTENSION[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

export function checkFileName(name: string): string {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 240 || /[/\\\x00-\x1f\x7f]/.test(name)
      || name === '.' || name === '..' || name.trim() !== name)
    throw new TaskProgressError('invalid_request', 'file name must be 1-240 bytes without slashes, control characters or surrounding spaces');
  return name;
}

// ── Progress ───────────────────────────────────────────────────────────

export function listTaskProgress(taskId: string): TaskProgressEntry[] {
  assertTaskId(taskId);
  return getTask(taskId).progress ?? [];
}

/** Browser snapshot: entry bodies and their saved read state come from one task record. */
export function taskProgressSnapshot(taskId: string): Array<Omit<TaskProgressEntry, 'request_key'> & { unread: boolean }> {
  assertTaskId(taskId);
  const task = getTask(taskId);
  const reads = task.contribution_reads;
  const seen = new Set(reads?.progress_read);
  return (task.progress ?? []).map(entry => ({
    ...publicProgressEntry(entry), unread: !!reads && !seen.has(entry.id),
  }));
}

/** Progress length in Unicode code points: a character outside the BMP counts once, not as two UTF-16 units. */
export function progressTextLength(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return length;
}

/** A file to copy into the private store. */
export type ProgressFile = { name: string; source: Source };

/** Every stored file the task record still names: those of Progress entries and of an earlier To review package. */
export const referencedFiles = (task: Pick<TaskRecord, 'progress' | 'review'>): TaskFile[] =>
  [...(task.progress ?? []).flatMap(entry => entry.files ?? []), ...(task.review?.artifacts ?? [])];

/**
 * Append one milestone. Text is kept exactly as written; whitespace-only text is
 * rejected. A retry with the same author-scoped request_key returns the original
 * entry; the same key with different text or files is a conflict.
 */
export function appendTaskProgress(taskId: string, input: {
  text: string; author: TaskContributionAuthor; requestKey?: string;
  /** The mission's outcome. It may use the reserved places of a full log. */
  result?: boolean;
  /** Files already in the store; the entry is what makes them part of the task. */
  files?: TaskFile[];
}): { entry: TaskProgressEntry; replayed: boolean } {
  checkEntry(taskId, input);
  return updateTaskContribution<{ entry: TaskProgressEntry; replayed: boolean }>(taskId, task => {
    const progress = task.progress ?? [];
    const previous = replayOf(progress, input);
    if (previous) {
      if (!sameEntry(previous, input))
        throw new TaskProgressError('idempotency_conflict', 'request_key was already used for a different progress entry');
      return { value: { entry: previous, replayed: true }, changed: false };
    }
    const limit = PROGRESS_MAX_ENTRIES + (input.result ? PROGRESS_RESULT_RESERVE : 0);
    if (progress.length >= limit)
      throw new TaskProgressError('limit_exceeded', `task progress is limited to ${limit} entries`
        + (input.result ? '' : `; the mission's result can still be added as a result entry`));
    const entry: TaskProgressEntry = {
      id: randomUUID(), at: new Date().toISOString(), author: input.author, text: input.text,
      ...(input.result ? { result: true as const } : {}),
      ...(input.files?.length ? { files: input.files } : {}),
      ...(input.requestKey ? { request_key: input.requestKey } : {}),
    };
    task.progress = [...progress, entry];
    return { value: { entry, replayed: false }, changed: true };
  });
}

type EntryInput = { text: string; author: TaskContributionAuthor; requestKey?: string; result?: boolean; files?: ReadonlyArray<Pick<TaskFile, 'name' | 'sha256'>> };
function checkEntry(taskId: string, input: EntryInput): void {
  assertTaskId(taskId);
  if (typeof input.text !== 'string' || !input.text.trim())
    throw new TaskProgressError('invalid_request', 'progress text is required');
  const length = progressTextLength(input.text);
  if (length > PROGRESS_TEXT_MAX)
    throw new TaskProgressError('invalid_request', `progress text is ${length} Unicode characters (code points); the maximum is ${PROGRESS_TEXT_MAX}. `
      + 'Nothing was saved. Keep one fact per entry and shorten it, or record distinct facts as separate entries. Longer material belongs in an attached file.');
  checkRequestKey(input.requestKey);
}
const replayOf = (progress: TaskProgressEntry[], input: EntryInput) => input.requestKey
  ? progress.find(entry => entry.request_key === input.requestKey && sameAuthor(entry.author, input.author)) : undefined;
const sameEntry = (entry: TaskProgressEntry, input: EntryInput) => entry.text === input.text && !!entry.result === !!input.result
  && JSON.stringify((entry.files ?? []).map(file => [file.name, file.sha256])) === JSON.stringify((input.files ?? []).map(file => [file.name, file.sha256]));

/**
 * Append one entry with files: copy each into the private store, then commit the entry that names them under the task
 * lock; any failure removes the copies. A retry with the same request_key is compared by content and stores nothing.
 */
export async function appendTaskProgressWithFiles(taskId: string, input: {
  text: string; author: TaskContributionAuthor; requestKey?: string; result?: boolean; files: ProgressFile[]; signal?: AbortSignal;
  /** Test seam: runs after the bytes are durable, before the entry references them. */
  beforeCommit?(stored: TaskFile[]): void;
}): Promise<{ entry: TaskProgressEntry; replayed: boolean }> {
  const open = [...input.files], { files: _files, ...rest } = input;
  const stored: TaskFile[] = [];
  let dir: string | undefined;
  try {
    checkEntry(taskId, rest);
    dir = progressStoreDirectory(taskId);
    if (input.files.length > PROGRESS_MAX_FILES)
      throw new TaskProgressError('limit_exceeded', `a progress entry holds at most ${PROGRESS_MAX_FILES} files`);
    for (const file of input.files) {
      checkFileName(file.name);
      if (!Number.isSafeInteger(file.source.size) || file.source.size < 0 || file.source.size > PROGRESS_FILE_MAX_BYTES)
        throw new TaskProgressError('limit_exceeded', 'progress files are limited to 20 MiB');
    }
    if (replayOf(getTask(taskId).progress ?? [], rest)) {
      const seen: Array<Pick<TaskFile, 'name' | 'sha256'>> = [];
      while (open.length) {
        const file = open.shift()!;
        seen.push({ name: file.name, sha256: (await consume(file.source, input.signal, () => {})).sha256 });
      }
      return updateTaskContribution(taskId, task => {
        const entry = replayOf(task.progress ?? [], rest)!;
        if (!sameEntry(entry, { ...rest, files: seen }))
          throw new TaskProgressError('idempotency_conflict', 'request_key was already used for a different progress entry');
        return { value: { entry, replayed: true }, changed: false };
      });
    }
    while (open.length) {
      const file = open.shift()!;
      const copy = await copyIntoStore(taskId, dir, file.source, input.signal);
      stored.push({ id: copy.id, name: file.name, mime: fileMime(file.name), size: copy.size, sha256: copy.sha256,
        added_at: new Date().toISOString(), added_by: input.author });
    }
    input.beforeCommit?.(stored);
    const result = appendTaskProgress(taskId, { ...rest, files: stored });
    // The same call committed meanwhile: its copies are the entry's, these are spare.
    if (result.replayed) for (const file of stored) removeStoredFile(dir, file.id);
    return result;
  } catch (error) {
    for (const file of open) await file.source.close();
    for (const file of stored) try { removeStoredFile(dir!, file.id); } catch { /* the sweep removes it later */ }
    throw error;
  }
}

// ── File store ──────────────────────────────────────────────

export const progressStoreRoot = () => join(stateRoot(), 'task-review-artifacts');
export function progressStoreDirectory(taskId: string): string {
  assertTaskId(taskId);
  return join(progressStoreRoot(), taskId);
}

function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
    throw new TaskProgressError('conflict', 'task file store is not a private directory');
}

/** Remove copies no record references once they are old enough to be abandoned. */
function sweepOrphans(dir: string, referenced: ReadonlySet<string>, now = Date.now()): { files: number; bytes: number } {
  let files = 0, bytes = 0;
  for (const name of readdirSync(dir)) {
    const match = /^([a-f0-9-]{36})\.(data|part)$/.exec(name);
    const path = join(dir, name), stat = lstatSync(path);
    if (match && !referenced.has(match[1]!) && now - stat.mtimeMs > ORPHAN_AGE_MS && stat.isFile()) {
      unlinkSync(path); continue;
    }
    files++; bytes += stat.size;
  }
  return { files, bytes };
}

/** A file being read; `verify` fails when it changed since it was opened. */
export type Source = { size: number; body: ReadableStream<Uint8Array>; close(): Promise<void>; verify?(): Promise<void> };
type Stored = { id: string; size: number; sha256: string };

const changed = () => new TaskProgressError('conflict', 'the file changed while it was being copied');

/** Read the whole source once, bounded by its declared size, then confirm it did not change. */
async function consume(source: Source, signal: AbortSignal | undefined, sink: (chunk: Uint8Array, offset: number) => void): Promise<{ size: number; sha256: string }> {
  const reader = source.body.getReader();
  try {
    const hash = createHash('sha256'); let size = 0;
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.length > source.size) throw changed();
      hash.update(chunk.value); sink(chunk.value, size);
      size += chunk.value.length;
    }
    if (size !== source.size) throw changed();
    await source.verify?.();
    return { size, sha256: hash.digest('hex') };
  } finally {
    await reader.cancel().catch(() => {});
    await source.close();
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

interface Reservation { id: string; fd: number; dir: number }
const inDir = (dir: number, name: string) => `/proc/self/fd/${dir}/${name}`;

/**
 * Admit one copy under the task lock: the task exists and is not being
 * deleted, the quota holds, and the reservation is made at once by creating
 * the partial file at its declared size in the pinned store directory. A
 * deletion accepted later removes the whole store; this copy then only writes
 * into an unlinked directory and its commit is refused.
 */
function reserveCopy(taskId: string, dir: string, size: number): Reservation {
  return updateTaskContribution(taskId, task => {
    privateDirectory(progressStoreRoot()); privateDirectory(dir);
    const pinned = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(pinned), named = lstatSync(dir);
      if (opened.dev !== named.dev || opened.ino !== named.ino) throw new TaskProgressError('conflict', 'task file store moved');
      const used = sweepOrphans(inDir(pinned, ''), new Set(referencedFiles(task).map(file => file.id)));
      if (used.files >= REVIEW_STORE_MAX_FILES || used.bytes + size > REVIEW_STORE_MAX_BYTES)
        throw new TaskProgressError('limit_exceeded', 'the file store of this task is full (200 MiB or 40 files)');
      const id = randomUUID();
      const fd = openSync(inDir(pinned, `${id}.part`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { ftruncateSync(fd, size); } catch (error) { closeSync(fd); unlinkSync(inDir(pinned, `${id}.part`)); throw error; }
      return { value: { id, fd, dir: pinned }, changed: false };
    } catch (error) { closeSync(pinned); throw error; }
  });
}

/**
 * Copy into the pinned store, then make the bytes durable before any record
 * can reference them: file fsync, rename, then fsync of the store directory
 * and of the directories that may have been created for it.
 */
async function copyIntoStore(taskId: string, dir: string, source: Source, signal?: AbortSignal): Promise<Stored> {
  let reservation: Reservation | undefined;
  try {
    reservation = reserveCopy(taskId, dir, source.size);
    const target = reservation;
    const digest = await consume(source, signal, (chunk, at) => {
      let offset = 0;
      while (offset < chunk.length) {
        const written = writeSync(target.fd, chunk, offset, chunk.length - offset, at + offset);
        if (!written) throw new Error('short file write');
        offset += written;
      }
    });
    fchmodSync(target.fd, 0o400); fsyncSync(target.fd);
    renameSync(inDir(target.dir, `${target.id}.part`), inDir(target.dir, `${target.id}.data`));
    fsyncSync(target.dir);
    syncDirectory(progressStoreRoot()); syncDirectory(stateRoot());
    return { id: target.id, ...digest };
  } catch (error) {
    if (reservation) {
      for (const name of [`${reservation.id}.part`, `${reservation.id}.data`])
        try { unlinkSync(inDir(reservation.dir, name)); } catch { /* absent, or removed with the store */ }
    }
    throw error;
  } finally {
    if (reservation) { closeSync(reservation.fd); closeSync(reservation.dir); }
    else await source.close();
  }
}

function removeStoredFile(dir: string, id: string): void {
  try { unlinkSync(join(dir, `${id}.data`)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function sameAuthor(a: TaskContributionAuthor, b: TaskContributionAuthor): boolean {
  return authorKey(a) === authorKey(b);
}

/** Bytes of a stored file, integrity-checked; only the owning task can name it. */
export async function readTaskFile(taskId: string, fileId: string): Promise<{ file: TaskFile; bytes: Buffer }> {
  assertTaskId(taskId);
  const artifact = ARTIFACT_ID.test(fileId) ? referencedFiles(getTask(taskId)).find(item => item.id === fileId) : undefined;
  if (!artifact) throw new TaskProgressError('not_found', 'file not found');
  const root = await openDirectory(progressStoreDirectory(taskId)).catch(() => {
    throw new TaskProgressError('not_found', 'file is no longer stored');
  });
  try {
    let fd: number;
    try { fd = openSync(`/proc/self/fd/${root.fd}/${artifact.id}.data`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { throw new TaskProgressError('not_found', 'file is no longer stored'); }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size !== artifact.size)
        throw new TaskProgressError('conflict', 'stored file failed its integrity check');
      const bytes = readFileSync(fd);
      if (bytes.length !== artifact.size || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256)
        throw new TaskProgressError('conflict', 'stored file failed its integrity check');
      return { file: artifact, bytes };
    } finally { closeSync(fd); }
  } finally { await root.close(); }
}

/** Task deletion: remove every stored file of the task. */
export function deleteTaskFileStore(taskId: string): void {
  const dir = progressStoreDirectory(taskId);
  let stat;
  try { stat = lstatSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`unsafe task file store ${dir}`);
  rmSync(dir, { recursive: true, force: true });
}

// ── Sources ────────────────────────────────────────────────────────────

/** True when `path` names an entry strictly inside `root`, compared by path components. */
export function insideDirectory(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** The task's owned workspace, validated against its ownership marker. */
export function taskWorkspaceRoot(task: TaskRecord): string {
  if (!task.workspace) throw new TaskProgressError('invalid_request', `task ${task.task_id} has no owned workspace`);
  if (task.workspace_removal)
    throw new TaskProgressError('invalid_request', `the working files of task ${task.task_id} were removed, so no file can be attached from them`);
  assertWorkspacePresent(task.workspace, 'task', task.task_id);
  return task.workspace.path;
}

/** Identity and change times of an opened file; any difference means it changed or was replaced. */
async function fingerprint(file: FileHandle): Promise<string> {
  const stat = await file.stat({ bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':');
}

async function fileStream(file: FileHandle, size: number): Promise<Source> {
  const opened = await fingerprint(file);
  const verify = async () => { if (await fingerprint(file) !== opened) throw changed(); };
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await file.close(); } };
  let position = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await verify();
      const buffer = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, size - position + 1)));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (!bytesRead) { controller.close(); return; }
      position += bytesRead;
      controller.enqueue(buffer.subarray(0, bytesRead));
    },
  });
  return { size, body, close, verify };
}

/**
 * Open a file inside the task workspace in this process's own OS context (the
 * CLI). Every component below the pinned workspace is opened without
 * following symlinks; the file must be one regular, singly-linked file.
 */
export async function openTaskWorkspaceFile(task: TaskRecord, input: string, cwd = process.cwd()): Promise<Source & { name: string }> {
  const root = taskWorkspaceRoot(task);
  if (typeof input !== 'string' || !input || input.length > 4096 || /[\x00-\x1f]/.test(input))
    throw new TaskProgressError('invalid_request', 'invalid file path');
  if (input.split(/[\\/]/).includes('..'))
    throw new TaskProgressError('invalid_request', 'the file path must not contain ".." components');
  const absolute = resolve(cwd, input);
  if (!insideDirectory(root, absolute))
    throw new TaskProgressError('invalid_request', `files must be inside the task workspace ${root}`);
  const parts = relative(root, absolute).split(sep);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let dir = await openDirectory(root);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = await open(`/proc/self/fd/${dir.fd}/${part}`, flags | constants.O_DIRECTORY).catch(() => {
        throw new TaskProgressError('invalid_request', 'the file path must not pass through symlinks or missing directories');
      });
      await dir.close(); dir = next;
    }
    const file = await open(`/proc/self/fd/${dir.fd}/${parts.at(-1)}`, flags).catch((error: NodeJS.ErrnoException) => {
      throw new TaskProgressError('invalid_request', error.code === 'ELOOP' ? 'the file must not be a symlink' : 'file not found or not readable');
    });
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new TaskProgressError('invalid_request', 'only regular files can be attached');
      if (stat.nlink !== 1) throw new TaskProgressError('invalid_request', 'hard-linked files cannot be attached');
      if (stat.size > PROGRESS_FILE_MAX_BYTES) throw new TaskProgressError('limit_exceeded', 'files are limited to 20 MiB');
      return { ...await fileStream(file, stat.size), name: basename(absolute) };
    } catch (error) { await file.close(); throw error; }
  } finally { await dir.close(); }
}

/** Size of the store, for diagnostics and tests. */
export function progressStoreFiles(taskId: string): string[] {
  try { return readdirSync(progressStoreDirectory(taskId)).sort(); } catch { return []; }
}

/** Wire shapes: retry keys stay internal. */
export type PublicProgressEntry = Omit<TaskProgressEntry, 'request_key'>;
export function publicProgressEntry(entry: TaskProgressEntry): PublicProgressEntry {
  const { request_key: _key, ...rest } = entry;
  return rest;
}

/**
 * Compact summary for list and detail payloads; bodies are fetched separately. The review fields describe an empty
 * package: an App from before To review was removed still reads them.
 */
export function taskContributionSummary(task: TaskRecord): {
  progress_count: number; progress_unread: number; review_unread: false;
  review: { has_markdown: false; artifact_count: 0; revision: 0 };
} {
  return {
    progress_count: task.progress?.length ?? 0, progress_unread: contributionUnread(task).progress,
    review_unread: false, review: { has_markdown: false, artifact_count: 0, revision: 0 },
  };
}
