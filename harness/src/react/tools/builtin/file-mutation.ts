import { createHash } from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';
import {
  A5ErrorCode,
  type A5Error,
} from '@a5/sdk';
import { memoryBudgetError, memoryOverviewStatus } from '@a5/sdk/runtime';
import { xdgConfigA5 } from '../../../core/daemon/xdg.js';
import type { Session } from '../../../core/session/index.js';
import { createFileMutationTempPath } from '../../../shared/file-mutation-temp.js';
import { KeyedSerialQueue } from '../../../shared/with-timeout.js';
import {
  renderFileMutationCleanupError,
  renderFileMutationError,
  type FileMutationErrorReason,
} from '../../../prompts.js';

const snapshotsBySession = new WeakMap<Session, Map<string, string>>();
const mutationQueue = new KeyedSerialQueue<string>();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class FileMutationFailure extends Error {
  constructor(
    readonly reason: FileMutationErrorReason | 'memory_overview_budget',
    readonly details: Record<string, unknown> = {},
  ) {
    super(reason);
    this.name = 'FileMutationFailure';
  }
}

export interface ExistingTextTarget {
  content: string;
  digest: string;
  mode: number;
}

export function resolveFileToolPath(session: Session, inputPath: string): string {
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new FileMutationFailure('invalid_path');
  }
  return path.resolve(session.workspace.root, inputPath);
}

/**
 * Relative read paths are workspace capabilities, including after symlink
 * resolution. Absolute paths remain available to explicitly-authorized tools,
 * but a relative path must never use `..` or an in-workspace symlink to escape
 * the workspace root.
 */
export async function resolveContainedReadToolPath(
  session: Session,
  inputPath: string,
): Promise<string> {
  const absPath = resolveFileToolPath(session, inputPath);
  if (path.isAbsolute(inputPath)) return absPath;
  const [workspaceRoot, target] = await Promise.all([
    fs.realpath(session.workspace.root),
    fs.realpath(absPath),
  ]);
  const relative = path.relative(workspaceRoot, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new FileMutationFailure('outside_workspace', {
      workspace_root: workspaceRoot,
      resolved: target,
    });
  }
  return target;
}

/** Read and snapshot the complete file even when read() later returns a slice. */
export async function readTextAndSnapshot(
  session: Session,
  absPath: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    return snapshotReadTextBytes(session, absPath, await fs.readFile(absPath, { signal }));
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') await clearFileSnapshot(session, absPath);
    throw error;
  }
}

export function snapshotReadTextBytes(session: Session, absPath: string, bytes: Buffer): string {
  recordSnapshot(session, absPath, bytes);
  return bytes.toString('utf8');
}

/** Activate a verified explicit-input digest once its content reaches the model. */
export function acceptReadSnapshot(session: Session, absPath: string, revision: string): void {
  let snapshots = snapshotsBySession.get(session);
  if (!snapshots) {
    snapshots = new Map<string, string>();
    snapshotsBySession.set(session, snapshots);
  }
  snapshots.set(snapshotKey(absPath), revision.slice('sha256:'.length));
}

/** Bind explicit file input to the exact bytes read, also used for PDF inputs. */
function verifyReadFileIdentity(
  bytes: Buffer,
  expected?: { size: number; revision: string },
): void {
  if (expected && (bytes.length !== expected.size || `sha256:${sha256(bytes)}` !== expected.revision)) {
    throw new FileMutationFailure('stale_snapshot');
  }
}

/** Explicit attachments must remain the same regular inode during the read. */
export async function readExplicitFileBytes(
  absPath: string,
  expected: { size: number; revision: string },
  signal?: AbortSignal,
  workspaceRoot?: string,
): Promise<Buffer> {
  const selected = await fs.lstat(absPath, { bigint: true });
  if (!selected.isFile() || selected.isSymbolicLink()) throw new FileMutationFailure('stale_snapshot');
  const canonical = await fs.realpath(absPath);
  if (workspaceRoot) {
    const root = await fs.realpath(workspaceRoot);
    const relative = path.relative(root, canonical);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new FileMutationFailure('outside_workspace', { workspace_root: root, resolved: canonical });
    }
    const contained = await fs.lstat(canonical, { bigint: true });
    if (contained.dev !== selected.dev || contained.ino !== selected.ino) throw new FileMutationFailure('stale_snapshot');
  }
  const handle = await fs.open(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== selected.dev || opened.ino !== selected.ino) throw new FileMutationFailure('stale_snapshot');
    const bytes = await handle.readFile({ signal });
    const after = await handle.stat({ bigint: true });
    const named = await fs.lstat(absPath, { bigint: true });
    if (await fs.realpath(absPath) !== canonical || !named.isFile() || named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino ||
        after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      throw new FileMutationFailure('stale_snapshot');
    }
    verifyReadFileIdentity(bytes, expected);
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function clearFileSnapshot(
  session: Session,
  absPath: string,
): Promise<void> {
  const snapshots = snapshotsBySession.get(session);
  if (!snapshots) return;
  snapshots.delete(snapshotKey(absPath));
  try {
    snapshots.delete(snapshotKey(await fs.realpath(absPath)));
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error;
    try {
      const canonicalParent = await fs.realpath(path.dirname(absPath));
      snapshots.delete(snapshotKey(path.join(canonicalParent, path.basename(absPath))));
    } catch (parentError) {
      if (errnoOf(parentError) !== 'ENOENT') throw parentError;
    }
  }
}

export function withFileMutationLock<T>(
  absPath: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return mutationQueue.run(snapshotKey(absPath), fn);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    // Only queued work can settle early. Once execution starts, the caller
    // waits for atomicWriteText's cancellation checks and temp-file cleanup.
    void mutationQueue.run(snapshotKey(absPath), async () => {
      signal.removeEventListener('abort', onAbort);
      signal.throwIfAborted();
      return fn();
    }).then(resolve, reject);
  });
}

/**
 * Load a target inside its mutation lock and enforce the session read fence.
 * Missing targets are returned only for write's create path.
 */
export async function loadTextTargetForMutation(
  session: Session,
  absPath: string,
  allowMissing: boolean,
): Promise<ExistingTextTarget | null> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(absPath);
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error;
    if ((await snapshotForTarget(session, absPath, true)) !== undefined) {
      throw new FileMutationFailure('stale_snapshot');
    }
    if (allowMissing) return null;
    throw new FileMutationFailure('not_found');
  }

  assertMutableRegularFile(stat);

  let bytes: Buffer;
  try {
    bytes = await fs.readFile(absPath);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') {
      throw new FileMutationFailure('stale_snapshot');
    }
    throw error;
  }
  const content = decodeUtf8Text(bytes);
  const digest = sha256(bytes);
  const expected = await snapshotForTarget(session, absPath);
  if (expected === undefined) throw new FileMutationFailure('read_required');
  if (expected !== digest) throw new FileMutationFailure('stale_snapshot');

  return {
    content,
    digest,
    mode: stat.mode & 0o7777,
  };
}

/**
 * Commit a UTF-8 string through a unique same-directory temporary file.
 * The second target check narrows the external-writer race while the temp file
 * is being flushed; rename remains the atomic publication point.
 */
export async function atomicWriteText(
  session: Session,
  absPath: string,
  content: string,
  previous: ExistingTextTarget | null,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const bytes = encodeUtf8Text(content);
  await assertMemoryOverviewBudget(session, absPath, content);
  signal?.throwIfAborted();
  const parent = path.dirname(absPath);
  await fs.mkdir(parent, { recursive: true });

  const tempPath = createFileMutationTempPath(absPath);
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let renamed = false;
  let primaryError: unknown;
  let failed = false;
  try {
    handle = await fs.open(tempPath, 'wx', 0o666);
    await handle.writeFile(bytes);
    if (previous !== null) await handle.chmod(previous.mode);
    await handle.sync();
    await handle.close();
    handle = null;

    await assertTargetStillMatches(absPath, previous);
    await assertMemoryOverviewBudget(session, absPath, content);
    signal?.throwIfAborted();
    await fs.rename(tempPath, absPath);
    renamed = true;
    recordSnapshot(session, absPath, bytes);
  } catch (error) {
    primaryError = error;
    failed = true;
  }

  const cleanupErrors: unknown[] = [];
  if (handle !== null) {
    try {
      await handle.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (!renamed) {
    try {
      await fs.rm(tempPath, { force: true });
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [...(failed ? [primaryError] : []), ...cleanupErrors],
      renderFileMutationCleanupError({
        path: absPath,
        tempPath,
        primaryFailed: failed,
      }),
    );
  }
  if (failed) throw primaryError;
  return bytes.length;
}

export function toFileToolError(
  error: unknown,
  input: {
    tool: 'read' | 'edit' | 'write';
    path: string;
    resolved?: string;
  },
): A5Error {
  if (error instanceof FileMutationFailure) {
    const invalidArgs =
      error.reason === 'empty_old_string' ||
      error.reason === 'identical_strings' ||
      error.reason === 'invalid_arguments' ||
      error.reason === 'invalid_path' ||
      error.reason === 'memory_overview_budget';
    return {
      code: error.reason === 'not_found'
        ? A5ErrorCode.TOOL_NOT_FOUND
        : invalidArgs
          ? A5ErrorCode.TOOL_INVALID_ARGS
          : A5ErrorCode.TOOL_EXECUTION_FAILED,
      source: 'tool',
      retryable: false,
      message: error.reason === 'memory_overview_budget'
        ? memoryBudgetError(Number(error.details['tokens']), Number(error.details['limit']))
        : renderFileMutationError({
            tool: input.tool,
            path: input.path,
            reason: error.reason,
            ...(typeof error.details['occurrences'] === 'number'
              ? { occurrences: error.details['occurrences'] as number }
              : {}),
          }),
      details: {
        path: input.path,
        ...(input.resolved ? { resolved: input.resolved } : {}),
        reason: error.reason,
        ...error.details,
      },
    };
  }

  const errno = errnoOf(error);
  return {
    code: errno === 'ENOENT'
      ? A5ErrorCode.TOOL_NOT_FOUND
      : A5ErrorCode.TOOL_EXECUTION_FAILED,
    source: 'tool',
    retryable: false,
    message: error instanceof Error ? error.message : String(error),
    details: {
      path: input.path,
      ...(input.resolved ? { resolved: input.resolved } : {}),
      errno,
    },
  };
}

/** Generic file tools share the two canonical overview budgets. */
async function assertMemoryOverviewBudget(
  session: Session,
  absPath: string,
  content: string,
): Promise<void> {
  const status = memoryOverviewStatus(content);
  if (!status.overLimit) return;
  const target = await canonicalMutationPath(absPath);
  const overviews = await Promise.all([
    canonicalMutationPath(path.join(session.workspace.root, '.a5/memory/MEMORY.md')),
    canonicalMutationPath(path.join(xdgConfigA5(), 'memory/MEMORY.md')),
  ]);
  if (overviews.includes(target)) {
    throw new FileMutationFailure('memory_overview_budget', {
      tokens: status.tokens,
      limit: status.limit,
    });
  }
}

/** Resolve existing ancestors too, so first writes cannot bypass via aliases. */
async function canonicalMutationPath(absPath: string): Promise<string> {
  let current = path.resolve(absPath);
  const missing: string[] = [];
  while (true) {
    try {
      return path.join(await fs.realpath(current), ...missing.reverse());
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT' || path.dirname(current) === current) throw error;
      missing.push(path.basename(current));
      current = path.dirname(current);
    }
  }
}

function decodeUtf8Text(bytes: Uint8Array): string {
  if (bytes.includes(0)) {
    throw new FileMutationFailure('binary');
  }
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    throw new FileMutationFailure('invalid_utf8');
  }
}

function encodeUtf8Text(content: string): Buffer {
  if (content.includes('\0')) throw new FileMutationFailure('binary');
  const bytes = Buffer.from(content, 'utf8');
  // Buffer replaces lone UTF-16 surrogates with U+FFFD. Reject that lossy
  // conversion instead of silently writing content different from the input.
  if (bytes.toString('utf8') !== content) {
    throw new FileMutationFailure('invalid_utf8');
  }
  return bytes;
}

function assertMutableRegularFile(
  stat: Awaited<ReturnType<typeof fs.lstat>>,
): void {
  if (stat.isSymbolicLink()) throw new FileMutationFailure('symlink');
  if (stat.isDirectory()) throw new FileMutationFailure('directory');
  if (!stat.isFile()) throw new FileMutationFailure('not_regular_file');
}

async function assertTargetStillMatches(
  absPath: string,
  previous: ExistingTextTarget | null,
): Promise<void> {
  if (previous === null) {
    try {
      await fs.lstat(absPath);
      throw new FileMutationFailure('stale_snapshot');
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return;
      throw error;
    }
  }

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(absPath);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') {
      throw new FileMutationFailure('stale_snapshot');
    }
    throw error;
  }
  assertMutableRegularFile(stat);
  const bytes = await fs.readFile(absPath).catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') {
      throw new FileMutationFailure('stale_snapshot');
    }
    throw error;
  });
  if (sha256(bytes) !== previous.digest) {
    throw new FileMutationFailure('stale_snapshot');
  }
}

function snapshotFor(session: Session, absPath: string): string | undefined {
  return snapshotsBySession.get(session)?.get(snapshotKey(absPath));
}

/**
 * Contained reads resolve symlinks and platform path aliases before recording
 * their snapshot, while edit/write initially resolve the user path lexically.
 * Fall back to the canonical target so aliases such as macOS `/var` →
 * `/private/var` still refer to the same read fence.
 */
async function snapshotForTarget(
  session: Session,
  absPath: string,
  allowMissing = false,
): Promise<string | undefined> {
  const direct = snapshotFor(session, absPath);
  if (direct !== undefined) return direct;
  try {
    return snapshotFor(session, await fs.realpath(absPath));
  } catch (error) {
    if (errnoOf(error) !== 'ENOENT') throw error;
    if (!allowMissing) throw new FileMutationFailure('stale_snapshot');
    // The target may have been deleted after read. Canonicalize its existing
    // parent so platform aliases such as macOS `/var` → `/private/var` still
    // locate the snapshot recorded by the contained-read path.
    try {
      const canonicalParent = await fs.realpath(path.dirname(absPath));
      return snapshotFor(session, path.join(canonicalParent, path.basename(absPath)));
    } catch (parentError) {
      if (errnoOf(parentError) === 'ENOENT') return undefined;
      throw parentError;
    }
  }
}

function recordSnapshot(
  session: Session,
  absPath: string,
  bytes: Uint8Array,
): void {
  let snapshots = snapshotsBySession.get(session);
  if (!snapshots) {
    snapshots = new Map<string, string>();
    snapshotsBySession.set(session, snapshots);
  }
  snapshots.set(snapshotKey(absPath), sha256(bytes));
}

function snapshotKey(absPath: string): string {
  return path.resolve(absPath);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function errnoOf(error: unknown): string {
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return 'UNKNOWN';
}
