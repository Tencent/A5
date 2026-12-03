// Run a promise-returning function with a hard deadline.
//
// Returns a discriminated union so callers handle timeout without catching
// throws (cleaner than Promise.race + bespoke sentinel errors).
//
// Timeout does NOT cancel the underlying work; it just means the caller stops
// waiting. Callers that need cancellation should accept an AbortSignal.

import { waitWithAbort } from './abort.js';

export type TimeoutOutcome<T> =
  | { kind: 'value'; value: T }
  | { kind: 'timeout' };

export async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
): Promise<TimeoutOutcome<T>> {
  if (timeoutMs <= 0) {
    const value = await fn();
    return { kind: 'value', value };
  }
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<TimeoutOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
    timer.unref?.();
  });
  try {
    const value = await Promise.race<TimeoutOutcome<T>>([
      fn().then((v): TimeoutOutcome<T> => ({ kind: 'value', value: v })),
      timeoutPromise,
    ]);
    return value;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Wait for either fulfillment or rejection without leaking the rejection. */
export async function settlesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  const outcome = await runWithTimeout(
    () => promise.then(ignoreSettlement, ignoreSettlement),
    timeoutMs,
  );
  return outcome.kind === 'value';
}

function ignoreSettlement(): void {}

/** FIFO serializer whose failures are returned to callers without poisoning the tail. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(ignoreValue, ignoreValue);
    return run;
  }

  async drain(): Promise<void> {
    // Work completing during the await may enqueue a follow-up operation.
    while (true) {
      const sampled = this.tail;
      await sampled;
      if (sampled === this.tail) return;
    }
  }
}

/** Independent FIFO serializers keyed by an identity such as session or file. */
export class KeyedSerialQueue<Key> {
  private readonly tails = new Map<Key, Promise<void>>();

  run<T>(key: Key, fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const previous = this.tails.get(key) ?? Promise.resolve();
    let entered = false;
    const execute = (): Promise<T> | T => {
      signal?.throwIfAborted();
      entered = true;
      return fn();
    };
    const run = previous.then(execute, execute);
    const tail = run.then(ignoreValue, ignoreValue);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return waitWithAbort(run, signal, () => !entered);
  }
}

function ignoreValue(): void {}
