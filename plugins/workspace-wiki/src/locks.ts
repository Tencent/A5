import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { pluginLog } from '@a5/sdk/runtime';
import { serializeWikiLogError } from './diagnostics.js';
import { envInt } from './env.js';
import { currentWikiGitSignal } from './git.js';

export const WIKI_FILE_LOCK_WAIT_MS = envInt('A5_WIKI_FILE_LOCK_WAIT_MS', 30_000);
const FILE_LOCK_STALE_MS = envInt('A5_WIKI_FILE_LOCK_STALE_MS', 30_000);
const FILE_LOCK_POLL_MS = 10;
const FILE_LOCK_HEARTBEAT_MS = Math.max(10, Math.floor(FILE_LOCK_STALE_MS / 3));
const OWNER_PREFIX = '.owner-';
const processTails = new Map<string, Promise<void>>();

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export interface WikiLockOptions {
  signal?: AbortSignal;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

function waitAbortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return waitAbortable(new Promise((resolve) => setTimeout(resolve, ms)), signal);
}

function ownerIsAlive(owner: string): boolean {
  const pid = Number(/^\.owner-(\d+)-/.exec(owner)?.[1]);
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return code(error) === 'EPERM';
  }
}

async function removeEmpty(dir: string): Promise<boolean> {
  try {
    await fs.rmdir(dir);
    return true;
  } catch (error) {
    if (code(error) === 'ENOENT') return true;
    if (code(error) === 'ENOTEMPTY') return false;
    throw error;
  }
}

async function unlinkClaim(file: string): Promise<boolean> {
  try {
    await fs.unlink(file);
    return true;
  } catch (error) {
    if (code(error) === 'ENOENT') return false;
    throw error;
  }
}

async function discardPreparedClaim(dir: string, ownerFile: string): Promise<void> {
  await unlinkClaim(ownerFile).catch(() => false);
  await removeEmpty(dir).catch(() => false);
}

async function statOrNull(file: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (code(error) === 'ENOENT') return null;
    throw error;
  }
}

/** Remove only a stale owner's exact claim; a successor has a different name. */
async function recoverStaleLock(lockDir: string): Promise<boolean> {
  const lockStat = await statOrNull(lockDir);
  if (!lockStat) return true;
  if (lockStat.isSymbolicLink()) {
    throw new Error('workspace_wiki: unsafe metadata lock symlink');
  }
  if (!lockStat.isDirectory()) {
    throw new Error('workspace_wiki: metadata lock is not a directory');
  }
  let entries: string[];
  try {
    entries = await fs.readdir(lockDir);
  } catch (error) {
    if (code(error) === 'ENOENT') return true;
    throw error;
  }
  if (entries.length === 0) {
    return Date.now() - lockStat.mtimeMs > FILE_LOCK_STALE_MS
      ? removeEmpty(lockDir)
      : false;
  }
  if (entries.length !== 1 || !entries[0]!.startsWith(OWNER_PREFIX)) return false;
  const owner = entries[0]!;
  const ownerFile = path.join(lockDir, owner);
  const stat = await statOrNull(ownerFile);
  if (!stat || Date.now() - stat.mtimeMs <= FILE_LOCK_STALE_MS || ownerIsAlive(owner)) return false;
  if (!(await unlinkClaim(ownerFile))) return false;
  return removeEmpty(lockDir);
}

function logLockError(event: string, message: string, lockDir: string, error: unknown): void {
  pluginLog('warn', event, message, {
    lock: path.basename(lockDir),
    scope: 'workspace_wiki.lock.cleanup',
    error: serializeWikiLogError(error),
  });
}

/** Serialize concurrent staging mutations inside one pluginHost. */
export async function withProcessLock<T>(
  key: string,
  fn: () => Promise<T>,
  options: WikiLockOptions = {},
): Promise<T> {
  options = { signal: options.signal ?? currentWikiGitSignal() };
  const previous = processTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => current);
  processTails.set(key, tail);
  try {
    await waitAbortable(previous.catch(() => {}), options.signal);
    throwIfAborted(options.signal);
    return await fn();
  } finally {
    release();
    // A waiter may abort before `previous` settles. Keep its already-resolved
    // tail chained behind the live holder until the chain actually drains;
    // deleting it synchronously would let a later caller bypass the holder.
    void tail.then(() => {
      if (processTails.get(key) === tail) processTails.delete(key);
    });
  }
}

/**
 * Cross-process metadata lock with a unique owner claim and heartbeat. Both
 * stale recovery and release remove that exact claim before rmdir, so an old
 * holder cannot delete a later holder's non-empty lock directory.
  */
export async function withFileLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  options: WikiLockOptions = {},
): Promise<T> {
  options = { signal: options.signal ?? currentWikiGitSignal() };
  throwIfAborted(options.signal);
  await fs.mkdir(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + WIKI_FILE_LOCK_WAIT_MS;
  const owner = `${OWNER_PREFIX}${process.pid}-${randomUUID()}`;
  const ownerFile = path.join(lockDir, owner);
  while (true) {
    throwIfAborted(options.signal);
    // Build the owner claim completely in a unique sibling directory, then
    // rename the populated directory into place. A waiter can therefore never
    // observe/reclaim the acquisition's pre-owner empty-directory window.
    const preparedDir = `${lockDir}.claim-${process.pid}-${randomUUID()}`;
    const preparedOwnerFile = path.join(preparedDir, owner);
    try {
      await fs.mkdir(preparedDir, { mode: 0o700 });
      await fs.writeFile(preparedOwnerFile, '', { flag: 'wx', mode: 0o600 });
      await fs.rename(preparedDir, lockDir);
    } catch (error) {
      await discardPreparedClaim(preparedDir, preparedOwnerFile);
      if (code(error) !== 'EEXIST' && code(error) !== 'ENOTEMPTY') throw error;
      if (await recoverStaleLock(lockDir)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`workspace_wiki: timed out waiting for metadata lock ${path.basename(lockDir)}`);
      }
      await delay(
        FILE_LOCK_POLL_MS + Math.floor(Math.random() * FILE_LOCK_POLL_MS),
        options.signal,
      );
      continue;
    }
    break;
  }

  let releasing = false;
  let heartbeatFailed = false;
  const heartbeat = setInterval(() => {
    const timestamp = new Date();
    void fs.utimes(ownerFile, timestamp, timestamp).catch((error) => {
      if (releasing || heartbeatFailed) return;
      heartbeatFailed = true;
      logLockError('workspace_wiki.lock.heartbeat_failed', 'Wiki metadata lock heartbeat failed', lockDir, error);
    });
  }, FILE_LOCK_HEARTBEAT_MS);
  heartbeat.unref();

  try {
    throwIfAborted(options.signal);
    return await fn();
  } finally {
    releasing = true;
    clearInterval(heartbeat);
    try {
      if (await unlinkClaim(ownerFile)) await removeEmpty(lockDir);
    } catch (error) {
      logLockError('workspace_wiki.lock.release_failed', 'Wiki metadata lock release failed', lockDir, error);
    }
  }
}
