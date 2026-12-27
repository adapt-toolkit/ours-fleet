import { launchFleetWorker } from '../rooms-tasks/external-worker.js';

export function taskRoomWorkers(configPath?: string, binPath?: string) {
  function launch(group: string, operation: string, id: string, name: string) {
    const args = [group, operation, id];
    const label = name + '-' + id;
    return binPath === undefined
      ? launchFleetWorker(args, label, configPath)
      : launchFleetWorker(args, label, configPath, binPath);
  }
  return {
    closeRoom: (id: string) => launch('room', '_delete', id, 'room-delete'),
    settleTask: (id: string) => launch('task', '_settle', id, 'task-settle'),
    settleTaskDeletion: (id: string) => launch('task', '_settle_delete', id, 'task-delete'),
    provisionTask: (id: string) => launch('task', '_provision', id, 'task-provision'),
  };
}

export type TaskRoomWorkers = ReturnType<typeof taskRoomWorkers>;

type Observation = { settled: boolean; error_at?: string; error?: string };

// Admission is durable before dispatch. Messenger can acknowledge it before
// launching, and callers with a zero wait still observe synchronous completion.
export async function continueAccepted<T extends Observation>(input: {
  launch(): Promise<void>;
  observe(): T;
  recordFailure(message: string): Promise<unknown>;
  waitMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ snapshot: T; pending: boolean; error?: string }> {
  const prior = input.observe();
  if (prior.settled) return { snapshot: prior, pending: false };
  try {
    await input.launch();
  } catch (failure) {
    const error = failure instanceof Error ? failure.message : String(failure);
    await input.recordFailure(error).catch(() => {});
    const snapshot = input.observe();
    if (snapshot.settled) return { snapshot, pending: false };
    return { snapshot, pending: true, error };
  }

  const now = input.now ?? Date.now;
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + input.waitMs;
  for (;;) {
    const snapshot = input.observe();
    if (snapshot.settled) return { snapshot, pending: false };
    if (snapshot.error && snapshot.error_at !== prior.error_at)
      return { snapshot, pending: true, error: snapshot.error };
    const remaining = deadline - now();
    if (remaining <= 0) return { snapshot, pending: true };
    await sleep(Math.min(100, remaining));
  }
}
