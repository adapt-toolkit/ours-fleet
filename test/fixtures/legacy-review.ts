import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { progressStoreDirectory } from '../../src/rooms-tasks/task-progress.js';
import { tasksDir } from '../../src/rooms-tasks/task-state.js';
import type { TaskFile } from '../../src/rooms-tasks/types.js';

/** A To review package exactly as the last Fleet that wrote them left it: in the task record and the private store. */
export function storeLegacyReview(taskId: string, markdown: string, files: Record<string, string> = {}, over: object = {}): TaskFile[] {
  const path = join(tasksDir(), `${taskId}.json`), record = JSON.parse(readFileSync(path, 'utf8'));
  const author = { kind: 'agent', role: 'dev-1', surface: 'mcp' } as const, at = '2026-12-30T10:00:00.000Z';
  const dir = progressStoreDirectory(taskId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const artifacts = Object.entries(files).map(([name, text]) => {
    const id = randomUUID();
    writeFileSync(join(dir, `${id}.data`), text, { mode: 0o400 });
    return { id, name: name.replace(/^\d+:/, ''), mime: 'text/markdown', size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), added_at: at, added_by: author, request_key: 'private' };
  });
  record.review = { revision: 3, request: 1, markdown, updated_at: at, updated_by: author, artifacts };
  record.contribution_reads = { progress_read: [], review_revision: 0 };
  Object.assign(record, over);
  writeFileSync(path, JSON.stringify(record, null, 2));
  return artifacts;
}
