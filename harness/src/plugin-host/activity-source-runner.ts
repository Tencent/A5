export type ActivitySourceDeadlineOutcome<T> =
  | { kind: 'value'; value: T }
  | { kind: 'timeout' };

/**
 * Run one Activity provider with its own abortable deadline.
 *
 * The returned timeout outcome is emitted only after the provider's signal has
 * been aborted. Providers that ignore cancellation may continue internally,
 * but their promise remains observed by `Promise.race` and cannot block or
 * accumulate as an unhandled rejection in the request path.
  */
export async function runActivitySourceWithDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  requestSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<ActivitySourceDeadlineOutcome<T>> {
  requestSignal?.throwIfAborted();
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onRequestAbort: (() => void) | undefined;
  let timedOut = false;
  let requestAbortReason: unknown;

  let providerPromise: Promise<T>;
  try {
    providerPromise = Promise.resolve(run(controller.signal));
  } catch (error) {
    providerPromise = Promise.reject(error);
  }
  const work = providerPromise
    .then(
      (value): ActivitySourceDeadlineOutcome<T> => {
        if (timedOut) return { kind: 'timeout' };
        if (requestAbortReason !== undefined) throw requestAbortReason;
        return { kind: 'value', value };
      },
      (error): ActivitySourceDeadlineOutcome<T> => {
        if (timedOut) return { kind: 'timeout' };
        if (requestAbortReason !== undefined) throw requestAbortReason;
        throw error;
      },
    );
  const candidates: Array<Promise<ActivitySourceDeadlineOutcome<T>>> = [
    work,
  ];

  if (timeoutMs > 0) {
    candidates.push(new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new DOMException('Activity source timed out', 'TimeoutError'),
        );
        resolve({ kind: 'timeout' });
      }, timeoutMs);
    }));
  }

  if (requestSignal) {
    candidates.push(new Promise((_resolve, reject) => {
      onRequestAbort = () => {
        requestAbortReason =
          requestSignal.reason ??
          new DOMException('Activity request cancelled', 'AbortError');
        controller.abort(requestAbortReason);
        reject(requestAbortReason);
      };
      requestSignal.addEventListener('abort', onRequestAbort, { once: true });
    }));
  }

  try {
    return await Promise.race(candidates);
  } finally {
    if (timer) clearTimeout(timer);
    if (requestSignal && onRequestAbort) {
      requestSignal.removeEventListener('abort', onRequestAbort);
    }
  }
}
