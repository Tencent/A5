// git-backed memory baseline helpers.
//
// Each `.a5/memory/` (workspace) and `~/.config/a5/memory/` (user) is a
// dedicated git repository owned by autodream. We use it as the "baseline"
// truth for what has changed since the last nightly consolidation pass:
//
//   - `ensureMemoryGitRepo` initializes the repo on first use and seeds
//     a baseline commit (so HEAD is never undefined when we diff).
//   - `gitHasChangesSince` answers "has anything except MEMORY.md changed
//     since <baseline>?" for the W/U gating.
//   - `gitCommitAll` snapshots the post-LLM state with a sequenced message
//     so that audit / cross-ws inspection is straightforward.
//
// All git invocations go through child_process.spawn — never shell strings —
// and inject a fixed identity via `-c user.name / -c user.email` so we don't
// touch the user's global gitconfig.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';

const GIT_IDENTITY: string[] = [
  '-c', 'user.name=autodream',
  '-c', 'user.email=autodream@a5.local',
  '-c', 'commit.gpgsign=false',
];

// MEMORY.md is the holistic-understanding doc the consolidate agents rewrite
// themselves; it is excluded from drift detection so those self-edits
// don't re-trigger the cycle.
const MEMORY_UNDERSTANDING_FILE = 'MEMORY.md';
const GITIGNORE_BODY = '# autodream-managed memory store\n.DS_Store\n';
const ensureRepoInFlight = new Map<string, Promise<void>>();

export interface GitRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run `git <args>` in `cwd`. Resolves on any exit code; never rejects on non-zero. */
function runGit(cwd: string, args: string[]): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', [...GIT_IDENTITY, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function ensureGit(cwd: string, args: string[], context: string): Promise<GitRunResult> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) {
    throw new Error(
      `autodream git ${context} failed (code=${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

async function isGitRepo(memDir: string): Promise<boolean> {
  return pathExists(path.join(memDir, '.git'));
}

/**
 * Make sure `memDir` exists and is a git repo with at least one commit.
 * Idempotent — safe to call every nightly tick.
 */
export function ensureMemoryGitRepo(memDir: string): Promise<void> {
  const key = path.resolve(memDir);
  const existing = ensureRepoInFlight.get(key);
  if (existing) return existing;

  const pending = ensureMemoryGitRepoOnce(key).finally(() => {
    if (ensureRepoInFlight.get(key) === pending) ensureRepoInFlight.delete(key);
  });
  ensureRepoInFlight.set(key, pending);
  return pending;
}

/**
 * Probe and a just-arrived manual run can ask the same pluginHost to ensure a
 * repository concurrently. Serialize that critical section per memory root so
 * their `git add/commit` processes never contend on `.git/index.lock`.
 */
async function ensureMemoryGitRepoOnce(memDir: string): Promise<void> {
  await fs.mkdir(memDir, { recursive: true });

  const gitignorePath = path.join(memDir, '.gitignore');
  if (!(await pathExists(gitignorePath))) {
    await fs.writeFile(gitignorePath, GITIGNORE_BODY, 'utf8');
  }

  if (await isGitRepo(memDir)) {
    // Repo exists: confirm HEAD resolves. If the repo somehow has no
    // commits yet, seed a baseline now so future diffs have something to
    // compare against.
    const headCheck = await runGit(memDir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (headCheck.code === 0) return;
  } else {
    await ensureGit(memDir, ['init', '-q', '-b', 'main'], 'init');
  }

  await ensureGit(memDir, ['add', '-A'], 'add');
  // `--allow-empty` so a brand-new empty memory dir still gets a baseline.
  await ensureGit(
    memDir,
    ['commit', '-q', '--allow-empty', '-m', 'autodream baseline'],
    'baseline-commit',
  );
}

/** Resolve current HEAD SHA for `memDir`. Throws if not a repo. */
export async function gitHeadSha(memDir: string): Promise<string> {
  const result = await ensureGit(memDir, ['rev-parse', 'HEAD'], 'rev-parse');
  return result.stdout.trim();
}

/** Host-owned inspection for user-only U; the Agent receives no shell grant. */
export async function gitMemoryChanges(memDir: string, baseline: string): Promise<string[]> {
  const files = new Set<string>();
  for (const args of [
    ['diff', '--name-only', '-z', baseline, '--', '.'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ]) {
    const result = await ensureGit(memDir, args, 'user-memory-changes');
    for (const file of result.stdout.split('\0')) {
      if (file && file !== '.gitignore') files.add(file);
    }
  }
  return [...files].sort();
}

export interface GitNetNewBodyItems {
  net_new_items: number;
  independent_items: number;
  derived_items: number;
  derived_from: string[];
}

/**
 * Net new durable memory body files in one committed range. Renames are zero;
 * host-recorded session attribution splits derived enrichment from independent
 * workspace knowledge.
 */
export async function gitNetNewBodyItems(
  memDir: string,
  from: string,
  to: string,
  derivedFromByPath: ReadonlyMap<string, readonly string[]> = new Map(),
): Promise<GitNetNewBodyItems> {
  const diff = await ensureGit(
    memDir,
    ['diff', '--name-status', '--find-renames', `${from}..${to}`],
    'diff-name-status',
  );
  let additions = 0;
  let deletions = 0;
  let derivedAdditions = 0;
  const derivedFrom = new Set<string>();
  for (const line of diff.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [status, ...paths] = line.split('\t');
    const target = paths.at(-1)?.trim() ?? '';
    if (!target || target === MEMORY_UNDERSTANDING_FILE || target === '.gitignore') continue;
    if (status?.startsWith('A') || status?.startsWith('C')) {
      additions += 1;
      const attribution = derivedFromByPath.get(target) ?? [];
      if (attribution.length > 0) {
        derivedAdditions += 1;
        for (const evidenceId of attribution) derivedFrom.add(evidenceId);
      }
    } else if (status?.startsWith('D')) deletions += 1;
  }
  const net = Math.max(0, additions - deletions);
  // Dedup/delete consumes derived additions first, minimizing false readiness.
  const derivedItems = Math.min(net, derivedAdditions);
  return {
    net_new_items: net,
    independent_items: net - derivedItems,
    derived_items: derivedItems,
    derived_from: [...derivedFrom].sort(),
  };
}

/**
 * Git's well-known "empty tree" object SHA. Every git repo recognizes it
 * without needing a real commit, so it can stand in as a synthetic baseline
 * for "diff against nothing". Used by the upgrade-path consolidate so that
 * pre-existing body files (committed as part of `ensureMemoryGitRepo`'s
 * baseline) still get diffed/consolidated on the first nightly W after
 * upgrading to v0.11+.
 */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';



/**
 * Does `memDir` have any body file in the *working tree* — including
 * untracked / unstaged ones — other than `MEMORY.md` or `.gitignore`?
 *
 * This is what "is there any change since last commit?" really means for
 * the first-run / no-baseline path. `gitHasTrackedBodyFiles` only inspects
 * what was already committed at HEAD, so it misses the very common case
 * where `ensureMemoryGitRepo` seeded an empty baseline and body files were
 * dropped into the dir afterwards (still untracked). Those files would
 * never appear in any `baseline..HEAD` diff because they aren't in *any*
 * commit yet, but they absolutely DO represent drift from the last
 * commit's snapshot — which is what the W/U gating cares about.
 *
 * Implementation: `ls-files` for tracked entries + `ls-files
 * --others --exclude-standard` for untracked. Both filtered to skip
 * `MEMORY.md` (consolidate self-edit) and `.gitignore`.
 */
export async function gitHasBodyFilesInWorktree(memDir: string): Promise<boolean> {
  const isBody = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (trimmed === MEMORY_UNDERSTANDING_FILE) return false;
    if (trimmed === '.gitignore') return false;
    return true;
  };

  // Tracked body files at HEAD.
  const tracked = await ensureGit(memDir, ['ls-files'], 'ls-files');
  if (tracked.stdout.split('\n').some(isBody)) return true;

  // Untracked body files in the working tree (respecting.gitignore).
  const untracked = await ensureGit(
    memDir,
    ['ls-files', '--others', '--exclude-standard'],
    'ls-files-others',
  );
  if (untracked.stdout.split('\n').some(isBody)) return true;

  return false;
}

/**
 * Are there any changes (staged, unstaged, untracked, or already committed
 * after `baseline`) — *excluding* MEMORY.md changes?
 *
 * MEMORY.md is excluded because the nightly consolidate agents themselves
 * rewrite that index; counting it as "memory drift" would re-trigger the
 * spawn forever. Only body-file drift counts as "real" change.
 */
export async function gitHasChangesSince(
  memDir: string,
  baseline: string | null,
): Promise<boolean> {
  const exclude = `:(exclude)${MEMORY_UNDERSTANDING_FILE}`;

  // 1. Working-tree status (modified + untracked), excluding MEMORY.md.
  const status = await ensureGit(
    memDir,
    ['status', '--porcelain', '--', '.', exclude],
    'status',
  );
  if (status.stdout.trim().length > 0) return true;

  // 2. Already-committed history beyond baseline. Skip if we have no
  //    baseline (caller should have seeded it via ensureMemoryGitRepo /
  //    bootstrap, but be defensive).
  if (baseline) {
    const range = `${baseline}..HEAD`;
    const log = await ensureGit(
      memDir,
      ['log', range, '--name-only', '--pretty=format:', '--', '.', exclude],
      'log-range',
    );
    if (log.stdout.split('\n').some((line) => line.trim().length > 0)) {
      return true;
    }
  }

  return false;
}

/**
 * Stage everything and commit with `autodream <date> #<n> <suffix?>`.
 * Returns the new HEAD SHA. If there is nothing to commit, returns the
 * existing HEAD (no empty commit is created).
 */
export async function gitCommitAll(
  memDir: string,
  date: string,
  suffix?: string,
): Promise<string> {
  await ensureGit(memDir, ['add', '-A'], 'add');

  // Anything to commit?
  const diff = await runGit(memDir, ['diff', '--cached', '--quiet']);
  if (diff.code === 0) {
    return gitHeadSha(memDir);
  }

  // Sequence number: count prior commits matching the prefix for this date.
  const prefix = `autodream ${date} #`;
  // grep is a fixed-string regex anchor — the `#` is not regex-special.
  const grep = await runGit(
    memDir,
    ['log', '--oneline', `--grep=^${escapeForGitGrep(prefix)}`],
    // (no `--` here — we're searching messages, not paths)
  );
  const priorCount = grep.code === 0
    ? grep.stdout.split('\n').filter((l) => l.trim().length > 0).length
    : 0;
  const seq = priorCount + 1;

  const message = suffix
    ? `${prefix}${seq} ${suffix}`
    : `${prefix}${seq}`;
  await ensureGit(memDir, ['commit', '-q', '-m', message], 'commit');
  return gitHeadSha(memDir);
}

/**
 * git's `--grep=` argument is a POSIX BRE/ERE depending on flags; we don't
 * pass `-E`, so it's BRE. The characters that need escaping for our prefix
 * are `.` `*` `[` `]` `\` `^` `$`. We control the input (date is YYYY-MM-DD),
 * but defensive-escape anyway so future callers that pass user data are safe.
 */
function escapeForGitGrep(s: string): string {
  return s.replace(/[.*[\]\\^$]/g, (c) => `\\${c}`);
}
