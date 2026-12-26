import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { atomicPrivateWrite, RuntimeJournal, binderKey } from './state.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function check(value: unknown): asserts value {
  if (!value) throw Error('INVALID_RUNTIME_HANDOFF');
}
function read(path: string) {
  check(lstatSync(path).isFile());
  return JSON.parse(readFileSync(path, 'utf8'));
}
function sync(dir: string) {
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export const handoffPath = (dir: string) => join(dir, 'successor.json');

// Called under the identity lease. Keep instance.json in place until the
// complete archive is durable. A restart can then enter using either id.
export function handoff(journal: RuntimeJournal, checkpoint: (step: string) => void) {
  const dir = journal.privateDir;
  const intent = handoffPath(dir);
  const path = join(dir, 'instance.json');
  const current = read(path);
  if (!existsSync(intent)) {
    const state = journal.read();
    if (state?.phase !== 'RELEASED') throw Error('PREDECESSOR_NOT_RELEASED');
    check(
      uuid.test(state.instance) &&
        state.instance === current.instance &&
        !existsSync(join(dir, 'retired-' + state.instance)),
    );
    atomicPrivateWrite(intent, { before: current, instance: randomUUID() });
    checkpoint('intent');
  }
  const { before, instance } = read(intent);
  check(
    uuid.test(before.instance) &&
      uuid.test(instance) &&
      instance !== before.instance &&
      typeof before.temporary === 'boolean' &&
      before.temporary === current.temporary &&
      before.role === current.role &&
      (current.instance === before.instance || current.instance === instance),
  );
  const archive = join(dir, 'retired-' + before.instance);
  if (!existsSync(archive)) mkdirSync(archive, { mode: 0o700 });
  check(lstatSync(archive).isDirectory());
  sync(dir);
  checkpoint('archive');
  const archivedState = join(archive, 'state.json');
  const state = existsSync(archivedState) ? new RuntimeJournal(archive).read() : journal.read();
  check(
    state?.phase === 'RELEASED' &&
      state.instance === before.instance &&
      (state.lifetime === 'temporary') === before.temporary &&
      dir.endsWith(binderKey(state.daemon, state.name)),
  );
  const archivedInstance = join(archive, 'instance.json');
  if (!existsSync(archivedInstance)) atomicPrivateWrite(archivedInstance, before);
  check(JSON.stringify(read(archivedInstance)) === JSON.stringify(before));
  checkpoint('instance');
  for (const name of ['owner', 'state']) {
    const source = join(dir, name + '.json'),
      destination = join(archive, name + '.json');
    check(existsSync(source) !== existsSync(destination));
    check(read(existsSync(source) ? source : destination).instance === before.instance);
    if (existsSync(source)) renameSync(source, destination);
    sync(archive);
    sync(dir);
    checkpoint(name);
  }
  const pin = join(dir, 'identity-pin.json');
  if (before.temporary && existsSync(pin)) unlinkSync(pin);
  checkpoint('pin');
  atomicPrivateWrite(path, {
    instance,
    role: before.role,
    temporary: before.temporary,
    ...(!before.temporary && !state.room && !state.admissionIntent
      ? { predecessor: before.instance }
      : {}),
  });
  checkpoint('activate');
  unlinkSync(intent);
  sync(dir);
  checkpoint('complete');
  return instance as string;
}
