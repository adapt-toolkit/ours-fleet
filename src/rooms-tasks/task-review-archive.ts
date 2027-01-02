/**
 * To review packages written by a Fleet that still had them. Nothing creates, changes or announces one any more; the
 * text and files stay with the task, uncut, and can be read and saved with `ours-fleet task review-package`.
 */
import { closeSync, constants, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTaskFile } from './task-progress.js';
import { getTask, listTasks, reviewRevision } from './task-state.js';
import { TASK_TERMINAL_STATES, type TaskRecord, type TaskReview } from './types.js';

const empty = (review: TaskReview | undefined) => !review || (!review.markdown.trim() && !review.artifacts.length);

/** The stored package without internal keys; undefined when there is none or it was cleared. */
export function archivedReview(taskId: string): TaskReview | undefined {
  const review = getTask(taskId).review;
  if (!review || empty(review)) return undefined;
  const { request: _request, telegram_only: _telegram, ...visible } = review;
  return { ...visible, revision: reviewRevision(review), artifacts: review.artifacts.map(({ request_key: _key, ...file }) => file) };
}

/** Unfinished missions that still hold a package: what it asks must be asked again as a question. */
export const openArchivedReviews = (): TaskRecord[] =>
  listTasks().filter(task => !TASK_TERMINAL_STATES.includes(task.state) && !empty(task.review));

/** Save every stored file into an existing directory; refuses to replace a file. Returns the written paths. */
export async function saveArchivedReview(taskId: string, directory: string): Promise<string[]> {
  const review = archivedReview(taskId), used = new Set<string>(), written: string[] = [];
  const save = (wanted: string, bytes: string | Buffer) => {
    // Two files of one package may have the same name.
    let name = wanted;
    for (let copy = 2; used.has(name.toLowerCase()); copy++) name = `${copy}-${wanted}`;
    used.add(name.toLowerCase());
    const path = join(directory, name);
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    written.push(path);
  };
  if (!review) return written;
  if (review.markdown.trim()) save('review.md', review.markdown);
  for (const artifact of review.artifacts) save(artifact.name, (await readTaskFile(taskId, artifact.id)).bytes);
  return written;
}
