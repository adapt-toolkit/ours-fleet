import { FleetError } from '../application/errors.js';

const busy = () => new FleetError('prerequisite_unavailable', 'Channel source unavailable.');
type Waiter = { id: string; start: () => void };

// A short queue is shared across tabs. Leave the last part of the HTTP budget
// for a responsive source waiting behind three unresponsive supervisors.
export function channelReads() {
  const active = new Set<string>();
  const waiting: Waiter[] = [];
  function drain() {
    while (active.size < 3) {
      const n = waiting.findIndex((entry) => !active.has(entry.id));
      if (n < 0) return;
      waiting.splice(n, 1)[0].start();
    }
  }
  return function run<T>(
    id: string,
    read: (signal: AbortSignal) => Promise<T>,
    foreground = false,
  ): Promise<T> {
    if (waiting.length >= 48) return Promise.reject(busy());
    return new Promise<T>((resolve, reject) => {
      const deadline = Date.now() + 2850;
      const waiter = {
        id,
        start() {
          clearTimeout(queueTimer);
          active.add(id);
          const controller = new AbortController();
          const { signal } = controller;
          let timer: ReturnType<typeof setTimeout>;
          const expired = new Promise<never>((_, fail) => {
            timer = setTimeout(
              () => {
                controller.abort();
                fail(busy());
              },
              Math.min(2300, deadline - Date.now()),
            );
          });
          Promise.race([read(signal), expired])
            .then(resolve, (error) =>
              reject(error instanceof FleetError && error.code === 'conflict' ? error : busy()),
            )
            .finally(() => {
              clearTimeout(timer);
              active.delete(id);
              drain();
            });
        },
      };
      const queueTimer = setTimeout(() => {
        const index = waiting.indexOf(waiter);
        if (index !== -1) waiting.splice(index, 1);
        reject(busy());
      }, 2850);
      if (foreground) waiting.unshift(waiter);
      else waiting.push(waiter);
      drain();
    });
  };
}
