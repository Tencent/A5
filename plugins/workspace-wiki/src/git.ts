import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { devNull } from 'node:os';
import * as path from 'node:path';
import { envInt } from './env.js';
import { WIKI_IGNORED_SOURCE_ROOT_FILES } from './source-format.js';
import { currentWikiGitSignal } from './operation-signal.js';
export { currentWikiGitSignal, withWikiGitSignal } from './operation-signal.js';
import {
  buildWikiGitCommandFailedError,
  buildWikiGitObjectIdError,
  buildWikiGitPathError,
  buildWikiGitTerminationError,
  WIKI_MODEL_ERROR,
} from './prompts.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 250;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const WIKI_GIT_TIMEOUT_MS = envInt(
  'A5_WIKI_GIT_TIMEOUT_MS',
  DEFAULT_TIMEOUT_MS,
);
export const WIKI_GIT_KILL_GRACE_MS = envInt(
  'A5_WIKI_GIT_KILL_GRACE_MS',
  DEFAULT_KILL_GRACE_MS,
);
export const WIKI_GIT_MAX_OUTPUT_BYTES = envInt(
  'A5_WIKI_GIT_MAX_OUTPUT_BYTES',
  DEFAULT_MAX_OUTPUT_BYTES,
);

/**
 * Process-wide Git policy for A5-owned repositories. Command-specific argv is
 * always appended to this fixed prefix and is never interpreted by a shell.
  */
const CONTROLLED_GIT_ARGS = [
  '-c', 'user.name=A5 Workspace Wiki',
  '-c', 'user.email=workspace-wiki@a5.local',
  '-c', 'commit.gpgSign=false',
  '-c', 'tag.gpgSign=false',
  '-c', 'core.hooksPath=',
  '-c', 'core.pager=cat',
  '-c', 'color.ui=false',
  '-c', 'credential.helper=',
  '-c', 'core.askPass=',
  '-c', 'advice.detachedHead=false',
] as const;

export type WikiGitErrorKind =
  | 'spawn_failed'
  | 'command_failed'
  | 'aborted'
  | 'timed_out'
  | 'output_limit';

export interface WikiGitErrorDetails {
  kind: WikiGitErrorKind;
  argv: readonly string[];
  cwd: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  cause?: unknown;
}

/** A structured, bounded diagnostic for a failed controlled Git command. */
export class WikiGitError extends Error {
  override name = 'WikiGitError';
  readonly kind: WikiGitErrorKind;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly terminationSignal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, details: WikiGitErrorDetails) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.kind = details.kind;
    this.argv = [...details.argv];
    this.cwd = details.cwd;
    this.exitCode = details.exitCode ?? null;
    this.terminationSignal = details.signal ?? null;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
  }
}

export interface WikiGitCommandResult {
  argv: readonly string[];
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutBytes: Buffer;
  stderrBytes: Buffer;
}

export interface WikiGitCommandOptions {
  /** Private index for staging immutable, preflighted external source bytes. */
  indexFile?: string;
  /** Explicit repository metadata directory. */
  gitDir?: string;
  /**
   * With gitDir, pass an explicit --work-tree. Without gitDir, run inside the
   * standard repository worktree and let `.git` identify the repository.
    */
  workTree?: string;
  cwd?: string;
  input?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface WikiGitOperationOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

function absolutePath(value: string, label: string): string {
  if (!value || value.includes('\0')) {
    throw new Error(buildWikiGitPathError(label));
  }
  return path.resolve(value);
}

function controlledEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith('GIT_')
      || key === 'PAGER'
      || key === 'GCM_INTERACTIVE'
      || key === 'SSH_ASKPASS'
    ) continue;
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GCM_INTERACTIVE: 'Never',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    LC_ALL: 'C',
  };
}

function commandLocation(options: WikiGitCommandOptions): {
  cwd: string;
  repositoryArgs: string[];
} {
  const gitDir = options.gitDir
    ? absolutePath(options.gitDir, 'repository')
    : undefined;
  const workTree = options.workTree
    ? absolutePath(options.workTree, 'worktree')
    : undefined;
  const explicitCwd = options.cwd
    ? absolutePath(options.cwd, 'working directory')
    : undefined;
  if (!gitDir && workTree && explicitCwd && explicitCwd !== workTree) {
    throw new Error(WIKI_MODEL_ERROR.gitWorktreeCwdMismatch);
  }
  const repositoryArgs: string[] = [];
  if (gitDir) repositoryArgs.push(`--git-dir=${gitDir}`);
  if (gitDir && workTree) repositoryArgs.push(`--work-tree=${workTree}`);
  return {
    cwd: explicitCwd ?? workTree ?? (gitDir ? path.dirname(gitDir) : process.cwd()),
    repositoryArgs,
  };
}

function positiveBoundedInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}

async function runGitAllowing(
  commandArgs: readonly string[],
  options: WikiGitCommandOptions,
  acceptedExitCodes: ReadonlySet<number>,
): Promise<WikiGitCommandResult> {
  for (const arg of commandArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Error(WIKI_MODEL_ERROR.gitArgumentInvalid);
    }
  }
  const { cwd, repositoryArgs } = commandLocation(options);
  const argv = [...CONTROLLED_GIT_ARGS, ...repositoryArgs, ...commandArgs];
  const timeoutMs = positiveBoundedInteger(options.timeoutMs, WIKI_GIT_TIMEOUT_MS);
  const maxOutputBytes = positiveBoundedInteger(
    options.maxOutputBytes,
    WIKI_GIT_MAX_OUTPUT_BYTES,
  );
  const requestSignal = options.signal ?? currentWikiGitSignal();

  if (requestSignal?.aborted) {
    throw new WikiGitError(WIKI_MODEL_ERROR.gitCommandAborted, {
      kind: 'aborted', argv, cwd,
    });
  }

  return new Promise<WikiGitCommandResult>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('git', argv, {
        cwd,
        env: {
          ...controlledEnvironment(),
          ...(options.indexFile ? { GIT_INDEX_FILE: absolutePath(options.indexFile, 'index') } : {}),
        },
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (cause) {
      reject(new WikiGitError(WIKI_MODEL_ERROR.gitSpawnFailed, {
        kind: 'spawn_failed', argv, cwd, cause,
      }));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let capturedBytes = 0;
    let settled = false;
    let terminationKind: Extract<WikiGitErrorKind, 'aborted' | 'timed_out' | 'output_limit'> | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const output = (): Pick<
      WikiGitCommandResult,
      'stdout' | 'stderr' | 'stdoutBytes' | 'stderrBytes'
    > => {
      const stdoutBytes = Buffer.concat(stdoutChunks);
      const stderrBytes = Buffer.concat(stderrChunks);
      return {
        stdout: stdoutBytes.toString('utf8'),
        stderr: stderrBytes.toString('utf8'),
        stdoutBytes,
        stderrBytes,
      };
    };
    const signalProcessTree = (signal: NodeJS.Signals): void => {
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
          // Fall through to the direct child as the best available cleanup.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // The force-settle path below is authoritative even if signaling loses
        // a race with process exit or the platform rejects the signal.
      }
    };
    const capture = (chunks: Buffer[], chunk: Buffer): void => {
      const remaining = maxOutputBytes - capturedBytes;
      if (remaining > 0) {
        const kept = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
        chunks.push(Buffer.from(kept));
        capturedBytes += kept.byteLength;
      }
      if (chunk.byteLength > remaining) terminate('output_limit');
    };

    child.stdout.on('data', (chunk: Buffer) => capture(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => capture(stderrChunks, chunk));
    child.stdin.on('error', () => { /* close/exit supplies the canonical result */ });

    const timeout = setTimeout(() => terminate('timed_out'), timeoutMs);
    timeout.unref();
    const onAbort = (): void => terminate('aborted');
    requestSignal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = (): void => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      requestSignal?.removeEventListener('abort', onAbort);
    };

    const rejectTermination = (): void => {
      if (settled || !terminationKind) return;
      settled = true;
      signalProcessTree('SIGKILL');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      cleanup();
      const captured = output();
      reject(new WikiGitError(buildWikiGitTerminationError(terminationKind), {
        kind: terminationKind,
        argv,
        cwd,
        exitCode: child.exitCode,
        signal: child.signalCode,
        ...captured,
      }));
    };

    function terminate(
      kind: Extract<WikiGitErrorKind, 'aborted' | 'timed_out' | 'output_limit'>,
    ): void {
      if (settled || terminationKind) return;
      terminationKind = kind;
      signalProcessTree('SIGTERM');
      forceKillTimer = setTimeout(rejectTermination, WIKI_GIT_KILL_GRACE_MS);
      forceKillTimer.unref();
    }

    child.once('error', (cause) => {
      if (settled) return;
      settled = true;
      cleanup();
      const captured = output();
      reject(new WikiGitError(WIKI_MODEL_ERROR.gitSpawnFailed, {
        kind: 'spawn_failed', argv, cwd, ...captured, cause,
      }));
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const captured = output();
      if (terminationKind) {
        // The direct child may exit while descendants still hold inherited
        // pipes. Kill the process group before settling so they cannot outlive
        // the command lane.
        signalProcessTree('SIGKILL');
        reject(new WikiGitError(buildWikiGitTerminationError(terminationKind), {
          kind: terminationKind,
          argv,
          cwd,
          exitCode: code,
          signal,
          ...captured,
        }));
        return;
      }
      if (code === null || !acceptedExitCodes.has(code)) {
        reject(new WikiGitError(
          buildWikiGitCommandFailedError(code),
          {
            kind: 'command_failed',
            argv,
            cwd,
            exitCode: code,
            signal,
            ...captured,
          },
        ));
        return;
      }
      resolve({ argv, cwd, exitCode: code, ...captured });
    });

    child.stdin.end(options.input);
  });
}

/** Run one controlled system-Git command and require exit code zero. */
export function runWikiGit(
  args: readonly string[],
  options: WikiGitCommandOptions = {},
): Promise<WikiGitCommandResult> {
  return runGitAllowing(args, options, new Set([0]));
}

function repositoryOptions(
  repoDir: string,
  options: WikiGitOperationOptions,
): WikiGitCommandOptions {
  return { gitDir: absolutePath(repoDir, 'repository'), ...options };
}

function assertObjectId(oid: string, label: string): string {
  const normalized = oid.toLocaleLowerCase('en-US');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(normalized)) {
    throw new Error(buildWikiGitObjectIdError(label));
  }
  return normalized;
}

function assertDirectRef(ref: string): void {
  if (
    !ref.startsWith('refs/')
    || ref.endsWith('/')
    || ref.endsWith('.')
    || ref.includes('..')
    || ref.includes('@{')
    || /[\u0000-\u0020\u007f~^:?*[\\]/.test(ref)
    || ref.split('/').some((part) =>
      !part || part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw new Error(WIKI_MODEL_ERROR.gitRefInvalid);
  }
}

function assertResolvableRef(ref: string): void {
  if (ref !== 'HEAD') assertDirectRef(ref);
}

function assertBranchName(branch: string): void {
  assertDirectRef(`refs/heads/${branch}`);
}

/** Initialize (or verify) an A5-owned bare repository. */
export async function initBareGitRepository(
  repoDir: string,
  options: WikiGitOperationOptions & { initialBranch?: string } = {},
): Promise<void> {
  const repository = absolutePath(repoDir, 'repository');
  const initialBranch = options.initialBranch ?? 'main';
  assertBranchName(initialBranch);
  await runWikiGit(
    ['init', '--bare', `--initial-branch=${initialBranch}`, repository],
    options,
  );
  const verified = await runWikiGit(
    ['rev-parse', '--is-bare-repository'],
    repositoryOptions(repository, options),
  );
  if (verified.stdout.trim() !== 'true') {
    throw new WikiGitError(WIKI_MODEL_ERROR.gitRepositoryNotBare, {
      kind: 'command_failed',
      argv: verified.argv,
      cwd: verified.cwd,
      exitCode: verified.exitCode,
      stdout: verified.stdout,
      stderr: verified.stderr,
    });
  }
}

/** Initialize (or verify) an A5-owned standard repository with a root worktree. */
export async function initGitRepository(
  worktreeDir: string,
  options: WikiGitOperationOptions & { initialBranch?: string } = {},
): Promise<void> {
  const worktree = absolutePath(worktreeDir, 'worktree');
  const initialBranch = options.initialBranch ?? 'main';
  assertBranchName(initialBranch);
  await runWikiGit(
    ['init', `--initial-branch=${initialBranch}`, worktree],
    options,
  );
  const repoDir = path.join(worktree, '.git');
  const verified = await runWikiGit(
    ['rev-parse', '--is-bare-repository'],
    repositoryOptions(repoDir, options),
  );
  if (verified.stdout.trim() !== 'false') {
    throw new WikiGitError(WIKI_MODEL_ERROR.gitRepositoryMissingWorktree, {
      kind: 'command_failed',
      argv: verified.argv,
      cwd: verified.cwd,
      exitCode: verified.exitCode,
      stdout: verified.stdout,
      stderr: verified.stderr,
    });
  }
}

/** Resolve a full ref (or HEAD) to its exact commit id; missing refs return null. */
export async function resolveGitRef(
  repoDir: string,
  ref: string,
  options: WikiGitOperationOptions = {},
): Promise<string | null> {
  assertResolvableRef(ref);
  const result = await runGitAllowing(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    repositoryOptions(repoDir, options),
    new Set([0, 1]),
  );
  if (result.exitCode === 1) return null;
  return assertObjectId(result.stdout.trim(), 'resolved');
}

export type WikiGitRefCasResult =
  | { updated: true; oid: string }
  | { updated: false; expectedOid: string | null; actualOid: string | null };

/**
 * Move one direct ref only if it still has expectedOldOid. A normal stale-ref
 * race is returned as data; repository/IO failures remain WikiGitError.
  */
export async function updateGitRefCas(
  repoDir: string,
  ref: string,
  newOid: string,
  expectedOldOid: string | null,
  options: WikiGitOperationOptions = {},
): Promise<WikiGitRefCasResult> {
  assertDirectRef(ref);
  const next = assertObjectId(newOid, 'new');
  const expected = expectedOldOid === null
    ? null
    : assertObjectId(expectedOldOid, 'expected');
  try {
    await runWikiGit(
      ['update-ref', '--no-deref', ref, next, expected ?? ''],
      repositoryOptions(repoDir, options),
    );
    return { updated: true, oid: next };
  } catch (error) {
    if (!(error instanceof WikiGitError) || error.kind !== 'command_failed') throw error;
    const actual = await resolveGitRef(repoDir, ref, options);
    if (actual !== expected) {
      return { updated: false, expectedOid: expected, actualOid: actual };
    }
    throw error;
  }
}

/** Test commit ancestry without treating the ordinary false result as failure. */
export async function isGitAncestor(
  repoDir: string,
  ancestorOid: string,
  descendantOid: string,
  options: WikiGitOperationOptions = {},
): Promise<boolean> {
  const ancestor = assertObjectId(ancestorOid, 'ancestor');
  const descendant = assertObjectId(descendantOid, 'descendant');
  const result = await runGitAllowing(
    ['merge-base', '--is-ancestor', ancestor, descendant],
    repositoryOptions(repoDir, options),
    new Set([0, 1]),
  );
  return result.exitCode === 0;
}

/** Test membership in the published first-parent chain, not any merged ancestry. */
export async function isGitFirstParentAncestor(
  repoDir: string,
  ancestorOid: string,
  descendantOid: string,
  options: WikiGitOperationOptions = {},
): Promise<boolean> {
  const ancestor = assertObjectId(ancestorOid, 'ancestor');
  const descendant = assertObjectId(descendantOid, 'descendant');
  const result = await runWikiGit(
    ['rev-list', '--first-parent', descendant],
    repositoryOptions(repoDir, options),
  );
  return result.stdout.split(/\r?\n/u).includes(ancestor);
}

/** Rebuild the Wiki root worktree from one commit. Runtime state lives outside it. */
export async function resetGitWorktree(
  repoDir: string,
  worktreeDir: string,
  commitOid: string,
  options: WikiGitOperationOptions = {},
): Promise<void> {
  const worktree = absolutePath(worktreeDir, 'worktree');
  const commit = assertObjectId(commitOid, 'worktree target');
  const location = {
    gitDir: absolutePath(repoDir, 'repository'),
    workTree: worktree,
    cwd: worktree,
    ...options,
  };
  await runWikiGit(['clean', '-ffd'], location);
  await runWikiGit(['checkout', '--force', 'main'], location);
  await runWikiGit(['reset', '--hard', commit], location);
  await runWikiGit(['clean', '-ffd'], location);
}

/** Check out a controlled branch, optionally recreating it at an exact commit. */
export async function checkoutGitBranch(
  worktreeDir: string,
  branch: string,
  startPoint?: string,
  options: WikiGitOperationOptions = {},
): Promise<void> {
  assertBranchName(branch);
  const args = ['checkout', '--force'];
  if (startPoint) {
    args.push('-B', branch, assertObjectId(startPoint, 'branch start'));
  } else {
    args.push(branch);
  }
  await runWikiGit(args, { cwd: absolutePath(worktreeDir, 'worktree'), ...options });
}

/** Delete one internal branch ref if it exists. */
export async function deleteGitRef(
  repoDir: string,
  ref: string,
  options: WikiGitOperationOptions = {},
): Promise<void> {
  assertDirectRef(ref);
  await runGitAllowing(
    ['update-ref', '-d', ref],
    repositoryOptions(repoDir, options),
    new Set([0]),
  );
}

/** Stage only the controlled Wiki source subset after callers have completed
 * the pre-object source-tree validation. */
export async function stageWikiSource(
  worktreeDir: string,
  options: WikiGitCommandOptions = {},
): Promise<void> {
  await runWikiGit(
    [
      'rm', '--cached', '--ignore-unmatch', '--',
      '.gitignore', ...WIKI_IGNORED_SOURCE_ROOT_FILES,
    ],
    { cwd: absolutePath(worktreeDir, 'worktree'), ...options },
  );
  await runWikiGit(
    ['add', '--all', '--', 'wiki-format.json', 'pages'],
    { cwd: absolutePath(worktreeDir, 'worktree'), ...options },
  );
}

export async function writeGitIndexTree(
  repoDir: string,
  options: WikiGitOperationOptions = {},
): Promise<string> {
  const result = await runWikiGit(
    ['write-tree'],
    repositoryOptions(repoDir, options),
  );
  return assertObjectId(result.stdout.trim(), 'index tree');
}

/** Commit the staged Wiki source in the controlled root worktree. */
export async function commitWikiWorktree(
  worktreeDir: string,
  message: string,
  options: WikiGitOperationOptions & { allowEmpty?: boolean } = {},
): Promise<string> {
  if (!message.trim() || message.includes('\0')) {
    throw new Error(WIKI_MODEL_ERROR.gitCommitMessageInvalid);
  }
  const args = ['commit', '--no-verify', '--no-gpg-sign'];
  if (options.allowEmpty) args.push('--allow-empty');
  args.push('-m', message);
  await runWikiGit(args, { cwd: absolutePath(worktreeDir, 'worktree'), ...options });
  const result = await runWikiGit(
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    { cwd: absolutePath(worktreeDir, 'worktree'), ...options },
  );
  return assertObjectId(result.stdout.trim(), 'commit');
}

/** Write one Git tree as a commit with explicit parents without moving refs. */
export async function createGitCommitTree(input: {
  repoDir: string;
  treeOid: string;
  parents: string[];
  message: string;
  options?: WikiGitOperationOptions;
}): Promise<string> {
  const tree = assertObjectId(input.treeOid, 'tree');
  if (!input.message.trim() || input.message.includes('\0')) {
    throw new Error(WIKI_MODEL_ERROR.gitCommitMessageInvalid);
  }
  const args = ['commit-tree', tree];
  for (const parent of input.parents) {
    args.push('-p', assertObjectId(parent, 'parent'));
  }
  const result = await runWikiGit(
    args,
    {
      ...repositoryOptions(input.repoDir, input.options ?? {}),
      input: input.message.endsWith('\n') ? input.message : `${input.message}\n`,
    },
  );
  return assertObjectId(result.stdout.trim(), 'commit-tree');
}

/** Resolve the tree object owned by one exact commit. */
export async function resolveGitTree(
  repoDir: string,
  commitOid: string,
  options: WikiGitOperationOptions = {},
): Promise<string> {
  const commit = assertObjectId(commitOid, 'commit');
  const result = await runWikiGit(
    ['rev-parse', '--verify', `${commit}^{tree}`],
    repositoryOptions(repoDir, options),
  );
  return assertObjectId(result.stdout.trim(), 'tree');
}

/** Read one blob from an exact commit without lossy UTF-8 decoding. */
export async function readGitFileBytes(
  repoDir: string,
  commitOid: string,
  relativePath: string,
  options: WikiGitOperationOptions = {},
): Promise<Buffer> {
  const commit = assertObjectId(commitOid, 'commit');
  if (
    !relativePath
    || relativePath.startsWith('/')
    || relativePath.includes('\0')
    || relativePath.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error(WIKI_MODEL_ERROR.gitSourcePathInvalid);
  }
  const result = await runWikiGit(
    ['show', `${commit}:${relativePath}`],
    repositoryOptions(repoDir, options),
  );
  return result.stdoutBytes;
}

export interface WikiGitTreeEntry {
  mode: string;
  type: string;
  object: string;
  path: string;
}

/** List exact leaf entries so callers can reject symlinks and gitlinks. */
export async function listGitTreeEntries(
  repoDir: string,
  commitOid: string,
  options: WikiGitOperationOptions = {},
): Promise<WikiGitTreeEntry[]> {
  const commit = assertObjectId(commitOid, 'commit');
  const result = await runWikiGit(
    ['ls-tree', '-r', '-z', commit],
    repositoryOptions(repoDir, options),
  );
  return result.stdout.split('\0').filter(Boolean).map((record) => {
    const match = /^(\d{6}) ([a-z]+) ([0-9a-f]+)\t(.+)$/u.exec(record);
    if (!match) throw new Error(WIKI_MODEL_ERROR.gitTreeEntryInvalid);
    return {
      mode: match[1]!,
      type: match[2]!,
      object: match[3]!,
      path: match[4]!,
    };
  });
}

/** First-parent integration timestamps for one page path, newest first. */
export async function gitPageHistoryTimes(
  repoDir: string,
  commitOid: string,
  pageId: string,
  options: WikiGitOperationOptions = {},
): Promise<string[]> {
  const commit = assertObjectId(commitOid, 'commit');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(pageId)) {
    throw new Error(WIKI_MODEL_ERROR.gitHistoryPageIdInvalid);
  }
  const result = await runWikiGit(
    [
      'log',
      '--first-parent',
      '--format=%cI',
      commit,
      '--',
      `pages/${pageId}.md`,
    ],
    repositoryOptions(repoDir, options),
  );
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export async function gitCommitCount(
  repoDir: string,
  ref: string,
  options: WikiGitOperationOptions = {},
): Promise<number> {
  assertResolvableRef(ref);
  const result = await runWikiGit(
    ['rev-list', '--count', ref],
    repositoryOptions(repoDir, options),
  );
  const count = Number(result.stdout.trim());
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(WIKI_MODEL_ERROR.gitHistoryCountInvalid);
  }
  return count;
}

export async function gitCommitTime(
  repoDir: string,
  commitOid: string,
  options: WikiGitOperationOptions = {},
): Promise<string> {
  const commit = assertObjectId(commitOid, 'commit');
  const result = await runWikiGit(
    ['show', '-s', '--format=%cI', commit],
    repositoryOptions(repoDir, options),
  );
  const value = result.stdout.trim();
  if (!value || Number.isNaN(Date.parse(value))) {
    throw new Error(WIKI_MODEL_ERROR.gitCommitTimeInvalid);
  }
  return value;
}

/** Create a portable bundle containing the canonical Wiki history. */
export async function createGitBundle(
  repoDir: string,
  destination: string,
  options: WikiGitOperationOptions = {},
): Promise<void> {
  await runWikiGit(
    ['bundle', 'create', absolutePath(destination, 'bundle'), 'refs/heads/main'],
    repositoryOptions(repoDir, options),
  );
}

export async function verifyGitBundle(
  repoDir: string,
  bundle: string,
  options: WikiGitOperationOptions = {},
): Promise<void> {
  await runWikiGit(
    ['bundle', 'verify', absolutePath(bundle, 'bundle')],
    repositoryOptions(repoDir, options),
  );
}
