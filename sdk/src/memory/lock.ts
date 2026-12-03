// Cross-process serialization for memory-tree mutations.
//
// Every active workspace has its own pluginHost process, while user memory is
// shared by all of them. A process-local promise queue is therefore necessary
// for fairness but insufficient for correctness: write/move/delete also need a
// filesystem lock that every pluginHost can observe.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const LOCK_WAIT_TIMEOUT_MS = 30_000;
const LOCK_POLL_MS = 20;
// Longer than one caller's wait timeout, so no contender can mistake a merely
// delayed mkdir→owner.json creator for an abandoned lock during that attempt.
const OWNER_INITIALIZATION_GRACE_MS = 60_000;

interface LockOwner {
  pid: number;
  token: string;
  created_at_ms: number;
}

const mutationTails = new Map<string, Promise<void>>();

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function waitForPrevious(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const onAbort = (): void => { cleanup(); reject(signal.reason); };
    promise.then(() => { cleanup(); resolve(); }, (error) => { cleanup(); reject(error); });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

function lockDirFor(root: string): string {
  // Keep coordination artifacts beside, rather than inside, the memory root:
  // autodream owns a git repository at the root and must never commit a lock.
  return `${root}.mutation.lock`;
}

async function readOwner(ownerPath: string): Promise<LockOwner | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(ownerPath, 'utf8')) as Partial<LockOwner>;
    if (
      Number.isInteger(parsed.pid) &&
      (parsed.pid ?? 0) > 0 &&
      typeof parsed.token === 'string' &&
      typeof parsed.created_at_ms === 'number'
    ) {
      return parsed as LockOwner;
    }
  } catch {
    // A creator can be between mkdir(lockDir) and writing owner.json. The
    // directory mtime/grace check below distinguishes that from an abandoned
    // half-created lock.
  }
  return null;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errno(error) !== 'ESRCH';
  }
}

async function removeKnownLockFiles(lockDir: string): Promise<boolean> {
  const ownerPath = path.join(lockDir, 'owner.json');
  try {
    await fs.unlink(ownerPath);
  } catch (error) {
    if (errno(error) !== 'ENOENT') return false;
  }
  try {
    await fs.rmdir(lockDir);
    return true;
  } catch (error) {
    return errno(error) === 'ENOENT';
  }
}

/**
 * Recover a lock whose owner died, or a creator that died before owner.json
 * was written. A live owner is never preempted: callers time out instead of
 * stealing its lock and allowing overlapping mutations.
  */
async function recoverAbandonedLock(lockDir: string): Promise<boolean> {
  let lockStat;
  try {
    lockStat = await fs.lstat(lockDir);
  } catch (error) {
    return errno(error) === 'ENOENT';
  }
  if (!lockStat.isDirectory() || lockStat.isSymbolicLink()) return false;

  const owner = await readOwner(path.join(lockDir, 'owner.json'));
  const ageMs = Date.now() - lockStat.mtimeMs;
  if (!owner) {
    if (ageMs < OWNER_INITIALIZATION_GRACE_MS) return false;
    return removeKnownLockFiles(lockDir);
  }
  if (processIsAlive(owner.pid)) return false;
  return removeKnownLockFiles(lockDir);
}

async function acquireFilesystemLock(root: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  signal?.throwIfAborted();
  const lockDir = lockDirFor(root);
  const ownerPath = path.join(lockDir, 'owner.json');
  const token = `${process.pid}-${randomUUID()}`;
  const startedAt = Date.now();

  await fs.mkdir(path.dirname(lockDir), { recursive: true });

  while (true) {
    signal?.throwIfAborted();
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
      const owner: LockOwner = {
        pid: process.pid,
        token,
        created_at_ms: Date.now(),
      };
      try {
        await fs.writeFile(ownerPath, JSON.stringify(owner), {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });
      } catch (error) {
        await removeKnownLockFiles(lockDir);
        throw error;
      }

      return async () => {
        // Never remove a lock that has been recovered/re-acquired by someone
        // else. This also makes release idempotent.
        const current = await readOwner(ownerPath);
        if (current?.token !== token) return;
        const removed = await removeKnownLockFiles(lockDir);
        if (!removed) {
          throw new Error(`memory: failed to release mutation lock for ${root}`);
        }
      };
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
    }

    if (await recoverAbandonedLock(lockDir)) continue;
    if (Date.now() - startedAt >= LOCK_WAIT_TIMEOUT_MS) {
      throw new Error(`memory: timed out waiting for mutation lock for ${root}`);
    }
    await delay(LOCK_POLL_MS, undefined, { signal });
  }
}

/**
 * Serialize all write/move/delete operations for one memory root. The promise
 * queue avoids a thundering herd within one pluginHost; the sidecar lock
 * directory provides the actual cross-process exclusion.
  */
export async function withMemoryMutationLock<T>(
  root: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const key = path.resolve(root);
  const previous = mutationTails.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const slot = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const tail = previous
    .catch(() => { /* a prior caller already received its error */ })
    .then(() => slot);
  mutationTails.set(key, tail);

  let releaseFilesystem: (() => Promise<void>) | null = null;
  try {
    await waitForPrevious(previous.catch(() => { /* do not poison later operations */ }), signal);
    signal?.throwIfAborted();
    releaseFilesystem = await acquireFilesystemLock(key, signal);
    signal?.throwIfAborted();
    return await operation();
  } finally {
    try {
      if (releaseFilesystem) await releaseFilesystem();
    } finally {
      releaseQueue();
      void tail.finally(() => {
        if (mutationTails.get(key) === tail) mutationTails.delete(key);
      });
    }
  }
}
