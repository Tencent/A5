// Single-instance lock via PID file
//
// Layout: $XDG_CONFIG_HOME/a5/harness.pid contains the PID as decimal text.
// Lifecycle:
//   - acquire(): O_EXCL atomic create (core/lockfile.ts) — concurrent cold starts can no
//     longer both see "no lock" and both win (TOCTOU). If the lock already exists: holder
//     alive → throw; dead/stale → serialized takeover. otherwise creates.
//   - release(): unlink (best-effort).
//   - On graceful shutdown lifecycle.ts calls release().
//   - On crash the file is left behind and the next start treats it as stale.

import * as path from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import { xdgConfigA5, ensureXdgA5Dir } from './xdg.js';
import { acquireExclusive, releaseExclusive } from '../lockfile.js';

const PID_FILENAME = 'harness.pid';
let heldLock: { path: string; dev: number; ino: number } | null = null;

export function pidFilePath(): string {
  return path.join(xdgConfigA5(), PID_FILENAME);
}

export interface AcquireResult {
  pid: number;
  /** True if we overwrote a stale lock left by a previously-crashed harness. */
  recoveredStale: boolean;
}

export class HarnessAlreadyRunningError extends Error {
  constructor(public readonly otherPid: number) {
    super(
      `A5 harness already running (pid=${otherPid}). ` +
        `Quit A5 or terminate that process before retrying.`,
    );
    this.name = 'HarnessAlreadyRunningError';
  }
}

export async function acquireLock(): Promise<AcquireResult> {
  await ensureXdgA5Dir();
  // O_EXCL atomic create + serialized stale-takeover (core/lockfile.ts). Replaces the old
  // read→check→writeFile, which let two concurrent cold starts both bind a daemon (review #160 comment 1: each daemon uses port 0, so neither EADDRINUSE-rejects the other).
  const lock = await acquireExclusive({
    lockPath: pidFilePath(),
    payload: String(process.pid),
    mode: 0o600,
    // 严格 PID 校验：只接受纯数字串，避免损坏锁文件 "12.5" 被 parseInt 截成 12 后误判活进程。
    isHeld: (content) => /^\d+$/.test(content) && isProcessAlive(Number(content)),
    conflictError: (content) => new HarnessAlreadyRunningError(Number(content)),
  });
  const lockPath = pidFilePath();
  const stat = lstatSync(lockPath);
  heldLock = { path: lockPath, dev: stat.dev, ino: stat.ino };
  return { pid: process.pid, recoveredStale: lock.recoveredStale };
}

export async function releaseLock(): Promise<void> {
  // 所有权校验：仅当锁仍是本进程 pid 才删（Hermes #4587）——崩溃残留 + 他人陈旧接管后，
  // 本进程迟到的 release 不会误删他人重建的锁。
  await releaseExclusive(pidFilePath(), String(process.pid));
  heldLock = null;
}

/**
 * Best-effort liveness check. `process.kill(pid, 0)` throws ESRCH when the
 * process does not exist, EPERM when it exists but we lack permission. EPERM
 * means a live process — treat as alive.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;
    return false;
  }
}

/** Proof of the same exclusion primitive used by pre-SQLite daemons. */
export function daemonLockHeldByThisProcess(): boolean {
  if (!heldLock || heldLock.path !== pidFilePath()) return false;
  try {
    const stat = lstatSync(heldLock.path);
    return stat.isFile() && stat.dev === heldLock.dev && stat.ino === heldLock.ino &&
      stat.size <= 32 && readFileSync(heldLock.path, 'utf8') === String(process.pid);
  } catch { return false; }
}
