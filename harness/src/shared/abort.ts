/**
 * Cancel observation of shared setup without cancelling its other consumers.
 * The underlying promise remains observed. Do not use this to detach running
 * mutations: their caller must await cancellation and cleanup instead.
 * Queues may retire only before entry by supplying canStopWaiting; the queued
 * operation must also check the signal before it enters.
  */
export function waitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  canStopWaiting: () => boolean = () => true,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const onAbort = (): void => {
      if (!canStopWaiting()) return;
      cleanup();
      reject(signal.reason);
    };
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}
