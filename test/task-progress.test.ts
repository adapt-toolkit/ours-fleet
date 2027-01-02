import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { utimesSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync, ftruncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beginTaskDeletionIntent, createTask, getTask, tasksDir, activateTask, completeTask, reviewTask, acknowledgeTaskProgress, pendingTaskNotifications } from '../src/rooms-tasks/task-state.js';
import { acceptTaskDeletion, settleTaskDeletion } from '../src/rooms-tasks/deletion.js';
import {
  appendTaskProgress, appendTaskProgressWithFiles, listTaskProgress, openTaskWorkspaceFile, progressStoreDirectory, progressStoreFiles, readTaskFile,
  taskContributionSummary, taskProgressSnapshot, PROGRESS_MAX_ENTRIES, PROGRESS_MAX_FILES, PROGRESS_RESULT_RESERVE, PROGRESS_TEXT_MAX, type Source,
} from '../src/rooms-tasks/task-progress.js';
import { archivedReview, openArchivedReviews, saveArchivedReview } from '../src/rooms-tasks/task-review-archive.js';
import { storeLegacyReview } from './fixtures/legacy-review.js';

const developer = { kind: 'agent', role: 'dev-1', identity_cid: 'A'.repeat(64), surface: 'mcp' } as const;
const critic = { kind: 'agent', role: 'critic-1', surface: 'cli' } as const;
const operator = { kind: 'local_control', surface: 'cli' } as const;

let root: string;
let oldHome: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'task-review-test-'));
  oldHome = process.env.OURS_FLEET_HOME;
  process.env.OURS_FLEET_HOME = root;
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.OURS_FLEET_HOME;
  else process.env.OURS_FLEET_HOME = oldHome;
  rmSync(root, { recursive: true, force: true });
});

function task() { return createTask({ title: 'work', origin: { type: 'cli' } }); }
type Author = typeof developer | typeof critic | typeof operator;
async function withFiles(taskId: string, paths: string[], over: { text?: string; author?: Author; requestKey?: string; result?: boolean } = {}) {
  const files = [];
  for (const path of paths) { const source = await openTaskWorkspaceFile(getTask(taskId), path); files.push({ name: source.name, source }); }
  return appendTaskProgressWithFiles(taskId, { text: 'Report written', author: developer, ...over, files });
}
const add = (taskId: string, name: string, source: Source, beforeCommit?: () => void) =>
  appendTaskProgressWithFiles(taskId, { text: 'Report written', author: developer, files: [{ name, source }], beforeCommit });

describe('task progress', () => {
  it('snapshots exact per-ID reads without mutation and preserves legacy read semantics', async () => {
    const t = task();
    const first = appendTaskProgress(t.task_id, { text: 'old', author: developer, requestKey: 'private-retry-key' }).entry;
    const middle = appendTaskProgress(t.task_id, { text: 'middle', author: developer }).entry;
    const last = appendTaskProgress(t.task_id, { text: 'last', author: developer }).entry;
    await acknowledgeTaskProgress(t.task_id, [middle.id]);
    const before = getTask(t.task_id);
    const snapshot = taskProgressSnapshot(t.task_id);
    expect(snapshot.map(entry => [entry.id, entry.unread])).toEqual([[first.id, true], [middle.id, false], [last.id, true]]);
    expect(snapshot[0]).not.toHaveProperty('request_key');
    expect(getTask(t.task_id)).toEqual(before);
    // Old records predate tracking. Existing entries must not become new after upgrade.
    const path = join(tasksDir(), `${t.task_id}.json`);
    const legacy = { ...before };
    delete legacy.contribution_reads;
    writeFileSync(path, JSON.stringify(legacy));
    expect(taskProgressSnapshot(t.task_id).map(entry => entry.unread)).toEqual([false, false, false]);
    const fresh = appendTaskProgress(t.task_id, { text: 'after upgrade', author: developer }).entry;
    expect(taskProgressSnapshot(t.task_id).map(entry => [entry.id, entry.unread])).toEqual([
      [first.id, false], [middle.id, false], [last.id, false], [fresh.id, true],
    ]);
  });

  it('appends exact authored text in order with stable ids, authors and times', () => {
    const t = task();
    const first = appendTaskProgress(t.task_id, { text: '  Root cause found:\n\n    stale cache key\n', author: developer });
    const second = appendTaskProgress(t.task_id, { text: 'PR opened: https://example.test/pr/1', author: operator });
    const listed = listTaskProgress(t.task_id);
    expect(listed.map(entry => entry.text)).toEqual(['  Root cause found:\n\n    stale cache key\n', 'PR opened: https://example.test/pr/1']);
    expect(listed.map(entry => entry.author)).toEqual([developer, operator]);
    expect(new Set(listed.map(entry => entry.id)).size).toBe(2);
    expect(Date.parse(listed[0]!.at)).toBeLessThanOrEqual(Date.parse(listed[1]!.at));
    expect(first.replayed).toBe(false); expect(second.replayed).toBe(false);
    // The first new entry initializes the durable read boundary; lifecycle and other fields stay intact.
    expect(getTask(t.task_id)).toEqual({
      ...t, progress: listed, contribution_reads: { progress_read: [], review_revision: 0 },
      notification_events: [...t.notification_events!, ...listed.map(entry => ({
        eventId: `task:${t.task_id}:progress:${entry.id}`, taskId: t.task_id,
        title: `Progress: ${t.key} · work`, body: entry.text.trim(),
        target: { kind: 'task', taskId: t.task_id }, delivery: 'push-only',
      }))],
    });
  });

  it('rejects empty, oversized and malformed input without writing', () => {
    const t = task();
    expect(() => appendTaskProgress(t.task_id, { text: ' \n\t', author: developer })).toThrow(/required/);
    expect(() => appendTaskProgress(t.task_id, { text: 'x'.repeat(401), author: developer })).toThrow(/maximum/);
    expect(() => appendTaskProgress(t.task_id, { text: 'ok', requestKey: 'bad key', author: developer })).toThrow(/request_key/);
    expect(() => appendTaskProgress('../escape', { text: 'ok', author: developer })).toThrow(/invalid task ID/);
    expect(listTaskProgress(t.task_id)).toEqual([]);
    expect(getTask(t.task_id).progress).toBeUndefined();
  });

  it('limits new entries to 400 code points of the exact text, writing nothing when refused', () => {
    expect(PROGRESS_TEXT_MAX).toBe(400);
    const t = task();
    appendTaskProgress(t.task_id, { text: 'first', author: developer });
    const before = readFileSync(join(tasksDir(), `${t.task_id}.json`), 'utf8');
    const refused = [
      'x'.repeat(401),
      // Astral characters are two UTF-16 units but one code point each.
      '😀'.repeat(401),
      // A combining mark is its own code point: 399 + 'é' (e + U+0301) is 401.
      'x'.repeat(399) + 'e\u0301',
      // Whitespace counts as written; nothing is trimmed before counting.
      ` ${'x'.repeat(400)}`,
      'Готово. '.repeat(50) + 'x',
    ];
    for (const text of refused) {
      expect(() => appendTaskProgress(t.task_id, { text, author: developer, requestKey: 'long' }))
        .toThrow(/is 401 Unicode characters \(code points\); the maximum is 400\. Nothing was saved/);
    }
    // No entry, no retry key, no notification event and no read-state change.
    expect(readFileSync(join(tasksDir(), `${t.task_id}.json`), 'utf8')).toBe(before);
    const accepted = ['x'.repeat(400), '😀'.repeat(400), 'x'.repeat(398) + 'e\u0301', 'Готово. '.repeat(50), '👩‍💻'.repeat(133)];
    for (const text of accepted) expect(appendTaskProgress(t.task_id, { text, author: developer }).entry.text).toBe(text);
    // A joined emoji is several code points: 👩‍💻 is three, so 134 of them are 402.
    expect(() => appendTaskProgress(t.task_id, { text: '👩‍💻'.repeat(134), author: developer })).toThrow(/is 402 Unicode/);
    expect(listTaskProgress(t.task_id)).toHaveLength(1 + accepted.length);
  });

  it('keeps longer entries written before the limit readable and does not block new appends', () => {
    const t = task();
    appendTaskProgress(t.task_id, { text: 'seed', author: developer });
    const path = join(tasksDir(), `${t.task_id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const historical = 'h'.repeat(4_000);
    record.progress[0].text = historical;
    writeFileSync(path, JSON.stringify(record));
    expect(listTaskProgress(t.task_id)[0]!.text).toBe(historical);
    expect(taskProgressSnapshot(t.task_id)[0]!.text).toBe(historical);
    appendTaskProgress(t.task_id, { text: 'next', author: developer });
    expect(listTaskProgress(t.task_id).map(entry => entry.text)).toEqual([historical, 'next']);
  });

  it('replays author-scoped retry keys, refuses changed retries and checks replay before the cap', () => {
    const t = task();
    const original = appendTaskProgress(t.task_id, { text: 'Benchmark: 20x on the fixture only', requestKey: 'bench', author: developer });
    expect(appendTaskProgress(t.task_id, { text: 'Benchmark: 20x on the fixture only', requestKey: 'bench', author: developer }))
      .toEqual({ entry: original.entry, replayed: true });
    expect(() => appendTaskProgress(t.task_id, { text: 'different', requestKey: 'bench', author: developer })).toThrow(/different progress entry/);
    // Another author with the same key and text does not inherit the first author's entry.
    const other = appendTaskProgress(t.task_id, { text: 'Benchmark: 20x on the fixture only', requestKey: 'bench', author: critic });
    expect(other.replayed).toBe(false);
    expect(other.entry.author).toEqual(critic);
    for (let index = listTaskProgress(t.task_id).length; index < PROGRESS_MAX_ENTRIES; index++)
      appendTaskProgress(t.task_id, { text: `entry ${index}`, author: operator });
    expect(() => appendTaskProgress(t.task_id, { text: 'one more', author: operator })).toThrow(/limited to 200/);
    expect(appendTaskProgress(t.task_id, { text: 'Benchmark: 20x on the fixture only', requestKey: 'bench', author: developer }).replayed).toBe(true);
    expect(listTaskProgress(t.task_id)).toHaveLength(PROGRESS_MAX_ENTRIES);
  });

  it('keeps places for the result, so a full log never stops a mission from reporting its outcome', () => {
    const t = task();
    const path = join(tasksDir(), `${t.task_id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.progress = Array.from({ length: PROGRESS_MAX_ENTRIES }, (_, index) => ({ id: `e${index}`, at: '2026-12-30T10:00:00.000Z', author: operator, text: `entry ${index}` }));
    writeFileSync(path, JSON.stringify(record));
    expect(() => appendTaskProgress(t.task_id, { text: 'milestone', author: developer })).toThrow(/limited to 200 entries; the mission's result can still be added/);
    const result = appendTaskProgress(t.task_id, { text: 'Delivered: https://example.test/pr/9', author: developer, result: true, requestKey: 'result' });
    expect(result.entry).toMatchObject({ result: true });
    expect(taskProgressSnapshot(t.task_id).at(-1)).toMatchObject({ result: true, unread: true });
    // The flag belongs to the entry, so a retry without it is a different entry; the reserve has an end too.
    expect(() => appendTaskProgress(t.task_id, { text: 'Delivered: https://example.test/pr/9', author: developer, requestKey: 'result' })).toThrow(/different progress entry/);
    for (let index = 1; index < PROGRESS_RESULT_RESERVE; index++) appendTaskProgress(t.task_id, { text: `correction ${index}`, author: developer, result: true });
    expect(() => appendTaskProgress(t.task_id, { text: 'one more', author: developer, result: true })).toThrow(/limited to 220 entries$/);
    expect(appendTaskProgress(t.task_id, { text: 'Delivered: https://example.test/pr/9', author: developer, result: true, requestKey: 'result' }).replayed).toBe(true);
  });

  it('keeps every append from concurrent processes', async () => {
    const t = task();
    const module = resolve('dist/rooms-tasks/task-progress.js');
    const writers = Array.from({ length: 4 }, (_, writer) => new Promise<void>((done, fail) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        const { appendTaskProgress } = await import(${JSON.stringify(module)});
        for (let i = 0; i < 15; i++)
          appendTaskProgress(${JSON.stringify(t.task_id)}, { text: 'writer ${writer} entry ' + i, author: { kind: 'agent', role: 'writer-${writer}', surface: 'cli' } });
      `], { env: { ...process.env, OURS_FLEET_HOME: root }, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('exit', code => code === 0 ? done() : fail(new Error(stderr)));
    }));
    await Promise.all(writers);
    const progress = listTaskProgress(t.task_id);
    expect(progress).toHaveLength(60);
    expect(new Set(progress.map(entry => entry.id)).size).toBe(60);
    for (let writer = 0; writer < 4; writer++)
      expect(progress.filter(entry => entry.text.startsWith(`writer ${writer} `)).map(entry => entry.text))
        .toEqual(Array.from({ length: 15 }, (_, i) => `writer ${writer} entry ${i}`));
  });

  it('treats records written before this feature as having no progress', () => {
    const t = task();
    const path = join(tasksDir(), `${t.task_id}.json`);
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    delete legacy.progress; delete legacy.review; delete legacy.contribution_reads;
    writeFileSync(path, JSON.stringify(legacy));
    expect(listTaskProgress(t.task_id)).toEqual([]);
    expect(taskContributionSummary(getTask(t.task_id))).toEqual({ progress_count: 0, progress_unread: 0, review_unread: false, review: { has_markdown: false, artifact_count: 0, revision: 0 } });
    appendTaskProgress(t.task_id, { text: 'first milestone', author: developer });
    expect(taskContributionSummary(getTask(t.task_id))).toEqual({ progress_count: 1, progress_unread: 1, review_unread: false, review: { has_markdown: false, artifact_count: 0, revision: 0 } });
    expect(getTask(t.task_id).contribution_reads).toEqual({ progress_read: [], review_revision: 0 });
  });
});

describe('files of a progress entry', () => {
  it('keeps a document readable after the mission is closed and its workspace copy is gone, integrity-checked', async () => {
    const t = task();
    const spec = join(t.workspace!.path, 'docs', 'spec.md');
    mkdirSync(join(t.workspace!.path, 'docs'));
    writeFileSync(spec, '# Spec\n\nDetails'); writeFileSync(join(t.workspace!.path, 'data.csv'), 'a,b');
    const { entry } = await withFiles(t.task_id, [spec, join(t.workspace!.path, 'data.csv')], { result: true });
    expect(entry).toMatchObject({ text: 'Report written', result: true, author: developer,
      files: [{ name: 'spec.md', mime: 'text/markdown', size: 15, added_by: developer }, { name: 'data.csv', mime: 'text/csv', size: 3 }] });
    const [file] = entry.files!;
    rmSync(spec);
    activateTask(t.task_id); reviewTask(t.task_id); completeTask(t.task_id);
    expect(getTask(t.task_id).state).toBe('done');
    expect((await readTaskFile(t.task_id, file!.id)).bytes.toString()).toBe('# Spec\n\nDetails');
    // A fresh process sees the same durable file.
    const output = await new Promise<string>((done, fail) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        const { readTaskFile } = await import(${JSON.stringify(resolve('dist/rooms-tasks/task-progress.js'))});
        const { bytes } = await readTaskFile(${JSON.stringify(t.task_id)}, ${JSON.stringify(file!.id)});
        process.stdout.write(bytes.toString());
      `], { env: { ...process.env, OURS_FLEET_HOME: root }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('exit', code => code === 0 ? done(stdout) : fail(new Error(stderr)));
    });
    expect(output).toBe('# Spec\n\nDetails');
    // Tampered stored bytes are refused rather than served.
    const stored = join(progressStoreDirectory(t.task_id), `${file!.id}.data`);
    rmSync(stored); writeFileSync(stored, '# Spec\n\nChanged');
    await expect(readTaskFile(t.task_id, file!.id)).rejects.toThrow(/integrity/);
  });

  it('only reads regular files inside the task workspace', async () => {
    const t = task(), ws = t.workspace!.path;
    const outside = join(root, 'secret.txt');
    writeFileSync(outside, 'secret');
    const sibling = `${ws}-sibling`;
    mkdirSync(sibling); writeFileSync(join(sibling, 'file.txt'), 'sibling');
    writeFileSync(join(ws, 'ok.txt'), 'ok');
    symlinkSync(outside, join(ws, 'link.txt'));
    mkdirSync(join(ws, 'real')); writeFileSync(join(ws, 'real', 'inner.txt'), 'inner');
    symlinkSync(join(ws, 'real'), join(ws, 'linkdir'));
    symlinkSync(root, join(ws, 'escape'));
    linkSync(join(ws, 'ok.txt'), join(ws, 'hard.txt'));
    mkdirSync(join(ws, 'folder'));
    const refused = async (path: string, message: RegExp) =>
      expect(openTaskWorkspaceFile(getTask(t.task_id), path)).rejects.toThrow(message);
    await refused(outside, /inside the task workspace/);
    await refused(join(sibling, 'file.txt'), /inside the task workspace/);
    await refused(`${ws}/../secret.txt`, /"\.\." components/);
    await refused(`${ws}/real/../ok.txt`, /"\.\." components/);
    await refused(ws, /inside the task workspace/);
    await refused(join(ws, 'link.txt'), /symlink/);
    await refused(join(ws, 'linkdir', 'inner.txt'), /symlinks/);
    await refused(join(ws, 'escape', 'secret.txt'), /symlinks/);
    await refused(join(ws, 'hard.txt'), /hard-linked/);
    await refused(join(ws, 'folder'), /regular files/);
    await refused(join(ws, 'missing.txt'), /not found/);
    // Relative paths resolve from the caller's directory, then must be inside the workspace.
    const relative = await openTaskWorkspaceFile(getTask(t.task_id), 'real/inner.txt', ws);
    await relative.close();
    expect(relative.name).toBe('inner.txt');
  });

  it('replays a keyed entry with its files without another stored copy and refuses a changed retry', async () => {
    const t = task(), report = join(t.workspace!.path, 'report.pdf');
    writeFileSync(report, '%PDF-1.4 fixture');
    const first = await withFiles(t.task_id, [report], { requestKey: 'report' });
    expect(await withFiles(t.task_id, [report], { requestKey: 'report' })).toEqual({ entry: first.entry, replayed: true });
    expect(progressStoreFiles(t.task_id)).toEqual([`${first.entry.files![0]!.id}.data`]);
    for (const [paths, over] of [[[], {}], [[report, report], {}], [[report], { text: 'Other text' }], [[report], { result: true }]] as const)
      await expect(withFiles(t.task_id, [...paths], { requestKey: 'report', ...over })).rejects.toThrow(/different progress entry/);
    writeFileSync(report, '%PDF-1.4 changed');
    await expect(withFiles(t.task_id, [report], { requestKey: 'report' })).rejects.toThrow(/different progress entry/);
    expect(progressStoreFiles(t.task_id)).toHaveLength(1);
    // The same key from another author is a separate entry.
    const other = await withFiles(t.task_id, [report], { requestKey: 'report', author: critic });
    expect(other.replayed).toBe(false);
    expect((await readTaskFile(t.task_id, other.entry.files![0]!.id)).bytes.toString()).toBe('%PDF-1.4 changed');
    expect(listTaskProgress(t.task_id)).toHaveLength(2);
  });

  it('writes nothing when any file, the text or the number of files is refused', async () => {
    const t = task(), ok = join(t.workspace!.path, 'ok.txt');
    writeFileSync(ok, 'ok');
    await expect(withFiles(t.task_id, [ok], { text: 'x'.repeat(401) })).rejects.toThrow(/belongs in an attached file/);
    await expect(withFiles(t.task_id, Array(PROGRESS_MAX_FILES + 1).fill(ok))).rejects.toThrow(/at most 10 files/);
    const source = await openTaskWorkspaceFile(getTask(t.task_id), ok);
    await expect(add(t.task_id, '../x', source)).rejects.toThrow(/file name/);
    // The first file was copied already when the second one breaks.
    const broken: Source = { size: 5, body: new Blob(['no']).stream(), close: async () => {} };
    const good = await openTaskWorkspaceFile(getTask(t.task_id), ok);
    await expect(appendTaskProgressWithFiles(t.task_id, { text: 'two', author: developer, files: [{ name: 'ok.txt', source: good }, { name: 'b.txt', source: broken }] })).rejects.toThrow(/changed while/);
    expect(listTaskProgress(t.task_id)).toEqual([]);
    expect(progressStoreFiles(t.task_id)).toEqual([]);
  });

  it('does not let one task name another task\'s file', async () => {
    const a = task(), b = task();
    writeFileSync(join(a.workspace!.path, 'a.txt'), 'task a');
    const file = (await withFiles(a.task_id, [join(a.workspace!.path, 'a.txt')])).entry.files![0]!;
    await expect(readTaskFile(b.task_id, file.id)).rejects.toThrow(/not found/);
    await expect(readTaskFile(a.task_id, '../x')).rejects.toThrow(/not found/);
    // A file of another task's workspace is outside this task's workspace.
    await expect(openTaskWorkspaceFile(getTask(b.task_id), join(a.workspace!.path, 'a.txt'))).rejects.toThrow(/inside the task workspace/);
  });

  it('removes stored files with the task and refuses new ones once deletion is accepted', async () => {
    const t = task(), keep = task();
    writeFileSync(join(t.workspace!.path, 'spec.md'), 'spec');
    writeFileSync(join(keep.workspace!.path, 'keep.md'), 'keep');
    await withFiles(t.task_id, [join(t.workspace!.path, 'spec.md')]);
    await withFiles(keep.task_id, [join(keep.workspace!.path, 'keep.md')]);
    appendTaskProgress(t.task_id, { text: 'milestone', author: developer });
    const source = await openTaskWorkspaceFile(getTask(t.task_id), join(t.workspace!.path, 'spec.md'));
    await acceptTaskDeletion(t.task_id, operator);
    await expect(add(t.task_id, 'spec.md', source)).rejects.toThrow(/pending deletion/);
    expect(() => appendTaskProgress(t.task_id, { text: 'late', author: developer })).toThrow(/pending deletion/);
    await settleTaskDeletion({ taskId: t.task_id, cowork: () => ({ closeRoom: async () => {}, deleteRoom: async () => {} }) as any });
    expect(existsSync(progressStoreDirectory(t.task_id))).toBe(false);
    expect(progressStoreFiles(keep.task_id)).toHaveLength(1);
  });
});

describe('file copy safety', () => {
  it('rejects a source changed while it is read and keeps no bytes', async () => {
    const t = task(), path = join(t.workspace!.path, 'big.bin');
    writeFileSync(path, Buffer.alloc(3 * 1024 * 1024, 65));
    const source = await openTaskWorkspaceFile(getTask(t.task_id), path);
    const reader = source.body.getReader();
    let chunks = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await reader.read();
        if (next.done) { controller.close(); return; }
        // Change the file in place after the first chunk was read.
        if (++chunks === 1) { const fd = openSync(path, 'r+'); writeSync(fd, Buffer.from('B'), 0, 1, 3 * 1024 * 1024 - 1); closeSync(fd); }
        controller.enqueue(next.value);
      },
    });
    await expect(add(t.task_id, 'big.bin', { ...source, body }))
      .rejects.toThrow(/changed while it was being copied/);
    expect(listTaskProgress(t.task_id)).toEqual([]);
    expect(progressStoreFiles(t.task_id)).toEqual([]);
    // A change after the last read is caught by the final check too.
    const late = await openTaskWorkspaceFile(getTask(t.task_id), path);
    const lateReader = late.body.getReader();
    const lateBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await lateReader.read();
        if (next.done) { const fd = openSync(path, 'r+'); writeSync(fd, Buffer.from('C'), 0, 1, 0); closeSync(fd); controller.close(); return; }
        controller.enqueue(next.value);
      },
    });
    await expect(add(t.task_id, 'big.bin', { ...late, body: lateBody }))
      .rejects.toThrow(/changed while it was being copied/);
    expect(progressStoreFiles(t.task_id)).toEqual([]);
  });

  it('makes the bytes durable and complete before the record references them, and drops them if the commit fails', async () => {
    const t = task();
    writeFileSync(join(t.workspace!.path, 'spec.md'), '# Spec');
    const path = join(t.workspace!.path, 'spec.md');
    let seen: string[] = [];
    const { entry } = await add(t.task_id, 'spec.md', await openTaskWorkspaceFile(getTask(t.task_id), path), () => {
      seen = progressStoreFiles(t.task_id);
      const data = statSync(join(progressStoreDirectory(t.task_id), seen[0]!));
      expect(data.mode & 0o777).toBe(0o400);
      expect(data.size).toBe(6);
      expect(listTaskProgress(t.task_id)).toEqual([]);
    });
    expect(seen).toEqual([`${entry.files![0]!.id}.data`]);
    await expect(add(t.task_id, 'again.md', await openTaskWorkspaceFile(getTask(t.task_id), path), () => { throw new Error('crash before commit'); }))
      .rejects.toThrow(/crash before commit/);
    expect(progressStoreFiles(t.task_id)).toEqual(seen);
    expect(listTaskProgress(t.task_id)).toHaveLength(1);
    // Deletion accepted between the copy and the commit: nothing is added.
    await expect(add(t.task_id, 'late.md', await openTaskWorkspaceFile(getTask(t.task_id), path), () => { beginTaskDeletionIntent(t.task_id, operator); }))
      .rejects.toThrow(/pending deletion/);
    expect(progressStoreFiles(t.task_id)).toEqual(seen);
  });

  it('answers a keyed retry by content without another copy, even when the store is full, and never sweeps a file in use', async () => {
    const t = task(), stable = join(t.workspace!.path, 'stable.txt'), fresh = join(t.workspace!.path, 'new.txt');
    writeFileSync(stable, 'stable'); writeFileSync(fresh, 'new');
    const [legacy] = storeLegacyReview(t.task_id, 'Old package', { 'old.md': 'old' });
    const first = await withFiles(t.task_id, [stable], { requestKey: 'stable' });
    // A recent unreferenced reservation fills the quota.
    const part = join(progressStoreDirectory(t.task_id), '00000000-0000-4000-8000-000000000000.part');
    const fd = openSync(part, 'w', 0o600);
    ftruncateSync(fd, 200 * 1024 * 1024); closeSync(fd);
    await expect(withFiles(t.task_id, [fresh])).rejects.toThrow(/store of this task is full/);
    expect(await withFiles(t.task_id, [stable], { requestKey: 'stable' })).toEqual({ entry: first.entry, replayed: true });
    // Once it is old it is swept; files of entries and of an earlier package stay, however old.
    const old = new Date(Date.now() - 60 * 60_000);
    for (const name of progressStoreFiles(t.task_id)) utimesSync(join(progressStoreDirectory(t.task_id), name), old, old);
    const next = await withFiles(t.task_id, [fresh]);
    expect(progressStoreFiles(t.task_id)).toEqual([legacy!.id, first.entry.files![0]!.id, next.entry.files![0]!.id].map(id => `${id}.data`).sort());
  });

  it('scopes agent retry keys to the identity CID, falling back to the role name only without one', () => {
    const t = task();
    const a = { kind: 'agent', role: 'dev-1', identity_cid: 'A'.repeat(64), surface: 'mcp' } as const;
    const first = appendTaskProgress(t.task_id, { text: 'same', requestKey: 'k', author: a });
    // The same identity through the CLI replays.
    expect(appendTaskProgress(t.task_id, { text: 'same', requestKey: 'k', author: { ...a, surface: 'cli' } })).toEqual({ entry: first.entry, replayed: true });
    // A different identity reusing the role name does not inherit the entry.
    expect(appendTaskProgress(t.task_id, { text: 'same', requestKey: 'k', author: { ...a, identity_cid: 'B'.repeat(64) } }).replayed).toBe(false);
    const noCid = { kind: 'agent', role: 'dev-1', surface: 'cli' } as const;
    const fallback = appendTaskProgress(t.task_id, { text: 'same', requestKey: 'k', author: noCid });
    expect(fallback.replayed).toBe(false);
    expect(appendTaskProgress(t.task_id, { text: 'same', requestKey: 'k', author: noCid })).toEqual({ entry: fallback.entry, replayed: true });
    expect(listTaskProgress(t.task_id)).toHaveLength(3);
  });
});

describe('task lock', () => {
  const module = () => resolve('dist/rooms-tasks/task-progress.js');
  /** One writer process; resolves with its exit code. */
  function writer(taskId: string, text: string) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { appendTaskProgress } = await import(${JSON.stringify(module())});
      appendTaskProgress(${JSON.stringify(taskId)}, { text: ${JSON.stringify(text)}, author: { kind: 'local_control', surface: 'cli' } });
    `], { env: { ...process.env, OURS_FLEET_HOME: root }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = new Promise<number>(resolveExit => child.on('exit', code => resolveExit(code ?? -1)));
    return { done, stderr: () => stderr };
  }
  const lockDir = (taskId: string) => join(tasksDir(), '.locks', taskId);
  const settle = (ms: number) => new Promise(resolveWait => setTimeout(resolveWait, ms));
  // Read the stored record without the task lock, which these tests hold or break on purpose.
  const stored = (taskId: string): string[] =>
    (JSON.parse(readFileSync(join(tasksDir(), `${taskId}.json`), 'utf8')).progress ?? []).map((entry: { text: string }) => entry.text);

  it('waits for a lock directory whose owner file is not yet or no longer present instead of reclaiming it', async () => {
    // This is the state a lock passed through while it was being released, when the
    // previous release deleted its owner file before the directory.
    const t = task();
    mkdirSync(lockDir(t.task_id), { recursive: true });
    const blocked = writer(t.task_id, 'after the ownerless lock');
    await settle(1_000);
    expect(stored(t.task_id)).toEqual([]);
    rmSync(lockDir(t.task_id), { recursive: true, force: true });
    expect(await blocked.done).toBe(0);
    expect(stored(t.task_id)).toEqual(['after the ownerless lock']);
  });

  it('waits for a live foreign owner and reclaims only a dead or long-abandoned one', async () => {
    const t = task(), dir = lockDir(t.task_id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ token: 'foreign', pid: process.pid }));
    const blocked = writer(t.task_id, 'after the live owner');
    await settle(1_000);
    expect(stored(t.task_id)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    expect(await blocked.done).toBe(0);

    // An owner process that has exited no longer holds the lock.
    const exited = spawn(process.execPath, ['-e', '']);
    const deadPid = await new Promise<number>(resolveExit => exited.on('exit', () => resolveExit(exited.pid!)));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ token: 'dead', pid: deadPid }));
    expect(await writer(t.task_id, 'after the dead owner').done).toBe(0);

    // An ownerless directory left for longer than a claim can take is abandoned.
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(dir, old, old);
    expect(await writer(t.task_id, 'after the abandoned lock').done).toBe(0);
    expect(stored(t.task_id)).toEqual(['after the live owner', 'after the dead owner', 'after the abandoned lock']);
    expect(existsSync(dir)).toBe(false);
  });

  it('never reclaims a live claimer paused right after publishing its lock, and keeps both appends when it resumes', async () => {
    const t = task(), lock = lockDir(t.task_id);
    // A stops itself the moment its lock exists (after mkdir or link of the lock path),
    // before anything else, as a descheduled claimer would.
    const pauseAfterClaim = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      for (const name of ['mkdirSync', 'linkSync', 'renameSync']) {
        const original = fs[name];
        fs[name] = function (...args) {
          const result = original.apply(this, args);
          if (args[name === 'mkdirSync' ? 0 : 1] === ${JSON.stringify(lock)}) process.kill(process.pid, 'SIGSTOP');
          return result;
        };
      }
      syncBuiltinESMExports();
    `;
    const paused = spawn(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(pauseAfterClaim)}`, '--input-type=module', '-e', `
      const { appendTaskProgress } = await import(${JSON.stringify(module())});
      appendTaskProgress(${JSON.stringify(t.task_id)}, { text: 'paused claimer', author: { kind: 'local_control', surface: 'cli' } });
    `], { env: { ...process.env, OURS_FLEET_HOME: root }, stdio: ['ignore', 'ignore', 'inherit'] });
    const pausedDone = new Promise<number>(resolveExit => paused.on('exit', code => resolveExit(code ?? -1)));
    try {
      for (let waited = 0; !existsSync(lock); waited += 20) {
        if (waited > 10_000) throw new Error('paused claimer never took the lock');
        await settle(20);
      }
      const blocked = writer(t.task_id, 'second writer');
      let finished = false;
      void blocked.done.then(() => { finished = true; });
      await settle(7_000);
      expect(finished).toBe(false);
      paused.kill('SIGCONT');
      expect(await pausedDone).toBe(0);
      expect(await blocked.done).toBe(0);
      expect(stored(t.task_id)).toEqual(['paused claimer', 'second writer']);
    } finally {
      paused.kill('SIGCONT');
    }
  }, 30_000);

  it('releases without ever exposing a half-removed lock, so heavy contention keeps every append', async () => {
    const t = task();
    const writers = Array.from({ length: 8 }, (_, index) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        const { appendTaskProgress } = await import(${JSON.stringify(module())});
        for (let i = 0; i < 20; i++)
          appendTaskProgress(${JSON.stringify(t.task_id)}, { text: 'w${index}-' + i, author: { kind: 'local_control', surface: 'cli' } });
      `], { env: { ...process.env, OURS_FLEET_HOME: root }, stdio: ['ignore', 'ignore', 'inherit'] });
      return new Promise<number>(resolveExit => child.on('exit', code => resolveExit(code ?? -1)));
    });
    expect(await Promise.all(writers)).toEqual(Array(8).fill(0));
    expect(stored(t.task_id)).toHaveLength(160);
  }, 60_000);
});

describe('To review packages of an earlier Fleet', () => {
  it('stay with the task uncut and can be read and saved, but are not counted or announced', async () => {
    const t = task(), long = `# Result\n\n${'long '.repeat(9_000)}`;
    storeLegacyReview(t.task_id, long, { 'report.md': 'first', '2:report.md': 'second', 'review.md': 'named like the text' },
      { notification_events: [{ eventId: `task:${t.task_id}:review:3`, taskId: t.task_id, title: 'To review updated', body: 'x', target: { kind: 'task', taskId: t.task_id }, delivery: 'push-only' }] });
    expect(taskContributionSummary(getTask(t.task_id))).toEqual({ progress_count: 0, progress_unread: 0, review_unread: false, review: { has_markdown: false, artifact_count: 0, revision: 0 } });
    // A push that was still queued is not sent any more, and the next change drops it.
    expect(pendingTaskNotifications().flatMap(item => item.events).filter(event => event.eventId.includes(':review:'))).toEqual([]);
    appendTaskProgress(t.task_id, { text: 'next', author: developer });
    expect(getTask(t.task_id).notification_events!.map(event => event.eventId).filter(id => id.includes(':review:'))).toEqual([]);
    const review = archivedReview(t.task_id)!;
    expect(review.markdown).toBe(long);
    expect(JSON.stringify(review)).not.toContain('private');
    const out = join(root, 'out'); mkdirSync(out);
    expect(await saveArchivedReview(t.task_id, out)).toEqual(['review.md', 'report.md', '2-report.md', '2-review.md'].map(name => join(out, name)));
    expect(['review.md', 'report.md', '2-report.md', '2-review.md'].map(name => readFileSync(join(out, name), 'utf8'))).toEqual([long, 'first', 'second', 'named like the text']);
    // Nothing that is already there is replaced.
    await expect(saveArchivedReview(t.task_id, out)).rejects.toThrow(/EEXIST/);
  });

  it('lists the unfinished missions that still hold one, and none that was cleared or has ended', () => {
    const waiting = task(), cleared = task(), ended = task(); task();
    storeLegacyReview(waiting.task_id, 'Choose A or B');
    storeLegacyReview(cleared.task_id, '');
    activateTask(ended.task_id); reviewTask(ended.task_id); completeTask(ended.task_id);
    storeLegacyReview(ended.task_id, 'Accepted long ago');
    expect(openArchivedReviews().map(item => item.task_id)).toEqual([waiting.task_id]);
    expect(archivedReview(cleared.task_id)).toBeUndefined();
  });
});
