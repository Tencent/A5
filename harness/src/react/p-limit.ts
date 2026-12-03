// Minimal promise concurrency limiter.
//
// `pLimit(n)` returns a runner that wraps async thunks so at most `n` run
// concurrently; excess calls queue and start as slots free. No third-party
// dependency — the engine's parallel tool-execution fan-out (`executeTool`)
// is the only caller, and pulling in `p-limit` from npm for ~25 lines isn't
// worth the supply-chain surface in an offline-packaged product.
//
// Semantics:
//   - FIFO: queued thunks start in the order `run()` was called.
//   - A thunk that throws (sync or async) rejects its own promise and still
//     frees its slot — one failing tool never wedges the limiter.
//   - The returned promise settles with the thunk's own resolution/rejection,
//     so callers see results 1:1 (engine relies on this for `tool_result`
//     order preservation).

export type LimitedRunner = <T>(fn: () => Promise<T>) => Promise<T>;

export function pLimit(concurrency: number): LimitedRunner {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `pLimit concurrency must be a positive integer, got ${concurrency}`,
    );
  }

  let active = 0;
  const queue: Array<() => void> = [];

  const drain = (): void => {
    if (active >= concurrency) return;
    const run = queue.shift();
    if (run) run();
  };

  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = (): void => {
        active++;
        // `Promise.resolve().then(fn)` normalizes a synchronous throw from
        // `fn` into a rejection so the `finally` slot-release still runs.
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active--;
            drain();
          });
      };
      queue.push(run);
      drain();
    });
}
