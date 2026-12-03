// Cleanup registry — graceful shutdown helper:
//   - Each subsystem registers a named teardown function on startup.
//   - On shutdown the orchestrator runs all teardowns with `Promise.allSettled`
//     so one failing teardown does NOT block the others.
//   - Teardowns are started concurrently. Reverse registration order is kept
//     only for deterministic invocation/failure reporting.

export type CleanupFn = () => void | Promise<void>;

interface Entry {
  name: string;
  fn: CleanupFn;
}

export interface RunCleanupsOptions {
  /** Entries omitted from this shutdown pass are still removed from registry. */
  skip?: ReadonlySet<string>;
  /** Shared absolute wall-clock deadline for the complete cleanup batch. */
  deadline?: number;
}

export interface CleanupFailure {
  name: string;
  error: unknown;
}

export class CleanupTimeoutError extends Error {
  constructor(public readonly pending: string[]) {
    super(`cleanup deadline reached with pending entries: ${pending.join(', ')}`);
    this.name = 'CleanupTimeoutError';
  }
}

const entries: Entry[] = [];

/**
 * Register a teardown function. Returns a deregister handle in case the
 * subsystem wants to cancel its own cleanup (rarely needed).
 */
export function registerCleanup(name: string, fn: CleanupFn): () => void {
  const entry: Entry = { name, fn };
  entries.push(entry);
  return () => {
    const idx = entries.indexOf(entry);
    if (idx !== -1) entries.splice(idx, 1);
  };
}

/**
 * Start every non-skipped cleanup immediately. Failures are collected without
 * blocking peers, and the whole batch shares one absolute deadline.
 */
export async function runCleanups(
  opts: RunCleanupsOptions = {},
): Promise<CleanupFailure[]> {
  const ordered = [...entries]
    .reverse()
    .filter((entry) => !opts.skip?.has(entry.name));
  entries.length = 0;
  const pending = new Set(ordered);
  const failures: CleanupFailure[] = [];
  const tasks = ordered.map(async (entry) => {
    try {
      await entry.fn();
    } catch (error) {
      failures.push({ name: entry.name, error });
    } finally {
      pending.delete(entry);
    }
  });
  const settled = Promise.allSettled(tasks);
  if (opts.deadline === undefined) {
    await settled;
    return failures;
  }

  const remaining = Math.max(0, opts.deadline - Date.now());
  let timer: NodeJS.Timeout | undefined;
  const completed = await Promise.race([
    settled.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), remaining);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (!completed) {
    failures.push({
      name: 'cleanup-registry',
      error: new CleanupTimeoutError([...pending].map((entry) => entry.name)),
    });
    // `settled` remains observed so late cleanup rejections never become
    // unhandled while the process is exiting.
    void settled;
  }
  return failures;
}

/** Test-only — clear the registry without running cleanups. */
export function _resetForTests(): void {
  entries.length = 0;
}
