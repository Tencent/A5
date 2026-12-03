// Service discovery file
//
// `$XDG_CONFIG_HOME/a5/harness.json`, mode 0o600, written after the ACP TCP
// server binds and the OS assigns a port.
//
// Atomic write: tmp → fsync → rename. Removed on graceful
// shutdown.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { xdgConfigA5, ensureXdgA5Dir } from './xdg.js';
import { acquireExclusive } from '../lockfile.js';
import { envPositiveInt } from '../../shared/env.js';

const HARNESS_JSON = 'harness.json';
const HARNESS_JSON_MUTATION_LOCK = 'harness.json.mutation.lock';
const DEFAULT_MUTATION_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_MUTATION_LOCK_RETRY_MS = 10;

export interface HarnessDiscovery {
  /** Always `tcp://127.0.0.1:<port>` in v0. */
  endpoint: string;
  /** Discovery auth token. */
  token?: string;
  pid: number;
  /** Unique daemon generation used to fence delayed discovery cleanup. */
  daemon_instance_id?: string;
  /** Product version of the backend that published this record. */
  agent_version?: string;
  /** Startup mode. Bootstrap exposes config recovery only. */
  runtime_mode?: 'bootstrap' | 'full';
  /** Public config readiness snapshot; never contains config values or secrets. */
  config_state?: 'missing' | 'placeholder' | 'invalid' | 'valid';
  /** ISO 8601 startup timestamp. */
  started_at: string;
}

export function harnessJsonPath(): string {
  return path.join(xdgConfigA5(), HARNESS_JSON);
}

export async function writeHarnessJson(info: HarnessDiscovery): Promise<void> {
  await withDiscoveryMutationLock(async () => {
    const final = harnessJsonPath();
    const tmp = `${final}.${process.pid}.tmp`;
    const body = JSON.stringify(info, null, 2) + '\n';
    await fs.writeFile(tmp, body, { mode: 0o600, encoding: 'utf8' });
    const handle = await fs.open(tmp, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, final);
  });
}

export type HarnessDiscoveryFence = Pick<
  HarnessDiscovery,
  'pid' | 'started_at'
> & { daemon_instance_id?: string; token?: string };

/**
 * Remove discovery only when it still belongs to the expected daemon.
 *
 * Both publication and removal hold the same short-lived cross-process lock,
 * so the ownership read and unlink cannot race a replacement's atomic rename.
 * New daemons fence by `daemon_instance_id`; the full legacy fingerprint keeps stale
 * cleanup safe while upgrading records written before that field existed.
 */
export async function removeHarnessJson(
  expected: string | HarnessDiscoveryFence,
  options: DiscoveryMutationOptions = {},
): Promise<boolean> {
  return withDiscoveryMutationLock(async () => {
    let current: HarnessDiscovery;
    try {
      current = parseHarnessDiscovery(
        await fs.readFile(harnessJsonPath(), 'utf8'),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      if (error instanceof SyntaxError) {
        // Atomic publication means malformed JSON cannot be an in-progress
        // writer. It is invalid authority, so remove it while holding the same
        // mutation lock instead of leaving an unreadable permanent record.
        await fs.unlink(harnessJsonPath());
        return true;
      }
      throw error;
    }
    if (!matchesFence(current, expected)) return false;
    await fs.unlink(harnessJsonPath());
    return true;
  }, options);
}

export async function readHarnessJson(): Promise<HarnessDiscovery | null> {
  try {
    const raw = await fs.readFile(harnessJsonPath(), 'utf8');
    return parseHarnessDiscovery(raw);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (e instanceof SyntaxError) {
      await removeCorruptHarnessJson();
      return null;
    }
    throw e;
  }
}

function parseHarnessDiscovery(raw: string): HarnessDiscovery {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('harness.json must contain an object');
  }
  return parsed as HarnessDiscovery;
}

async function removeCorruptHarnessJson(): Promise<boolean> {
  return withDiscoveryMutationLock(async () => {
    let raw: string;
    try {
      raw = await fs.readFile(harnessJsonPath(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    try {
      parseHarnessDiscovery(raw);
      return false;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await fs.unlink(harnessJsonPath());
      return true;
    }
  });
}

function matchesFence(
  current: HarnessDiscovery,
  expected: string | HarnessDiscoveryFence,
): boolean {
  if (typeof expected === 'string') {
    return current.daemon_instance_id === expected;
  }
  if (expected.daemon_instance_id && current.daemon_instance_id) {
    return current.daemon_instance_id === expected.daemon_instance_id;
  }
  return (
    current.pid === expected.pid &&
    current.token === expected.token &&
    current.started_at === expected.started_at
  );
}

class DiscoveryMutationConflictError extends Error {
  override name = 'DiscoveryMutationConflictError';
}

export interface DiscoveryMutationOptions {
  timeoutMs?: number;
  retryMs?: number;
}

async function withDiscoveryMutationLock<T>(
  fn: () => Promise<T>,
  options: DiscoveryMutationOptions = {},
): Promise<T> {
  await ensureXdgA5Dir();
  const lockPath = path.join(xdgConfigA5(), HARNESS_JSON_MUTATION_LOCK);
  const timeoutMs =
    options.timeoutMs ??
    envPositiveInt('A5_DISCOVERY_MUTATION_LOCK_TIMEOUT_MS') ??
    DEFAULT_MUTATION_LOCK_TIMEOUT_MS;
  const retryMs =
    options.retryMs ??
    envPositiveInt('A5_DISCOVERY_MUTATION_LOCK_RETRY_MS') ??
    DEFAULT_MUTATION_LOCK_RETRY_MS;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      // `acquireExclusive` has its own stale-recovery sentinel wait. Bind that
      // inner wait to this operation's remaining budget instead of letting its
      // independent 5s default overrun a short shutdown/crash deadline.
      const recoverTimeoutMs = Math.max(1, deadline - Date.now());
      const lock = await acquireExclusive({
        lockPath,
        payload: String(process.pid),
        mode: 0o600,
        recoverTimeoutMs,
        isHeld: (content) =>
          /^\d+$/.test(content) && isProcessAlive(Number(content)),
        conflictError: () => new DiscoveryMutationConflictError(),
      });
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    } catch (error) {
      if (!(error instanceof DiscoveryMutationConflictError) || Date.now() >= deadline) {
        throw error;
      }
      const remaining = Math.max(1, deadline - Date.now());
      await new Promise((resolve) => setTimeout(resolve, Math.min(retryMs, remaining)));
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
