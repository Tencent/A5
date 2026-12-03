import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { getWorkspaceMeta } from '@a5/sdk/runtime';

export async function workspaceRoot(workspaceId: string): Promise<string | null> {
  const meta = await getWorkspaceMeta(workspaceId);
  return meta?.root ?? null;
}

export async function requireWorkspaceRoot(workspaceId: string): Promise<string> {
  const root = await workspaceRoot(workspaceId);
  if (!root) throw new Error(`workspace_wiki: workspace unavailable ${workspaceId}`);
  return root;
}

export function wikiRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.a5', 'wiki');
}

export function wikiGitRepoPath(workspaceRoot: string): string {
  return path.join(wikiRoot(workspaceRoot), '.git');
}

/** Persistent external-editor worktree, isolated from Agent drafts. */
export function localUserWorktreePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.a5', 'wiki-user');
}

/** Process state and release worktrees live inside Git metadata. */
export function wikiRuntimeRoot(root: string): string {
  return path.join(root, '.git', 'a5-runtime');
}

export function runtimeRunsRoot(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'runs');
}

export function runtimeLocksRoot(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'locks');
}

export function runRecordLockPath(root: string): string {
  return path.join(runtimeLocksRoot(root), 'run-record.lock');
}

/** The publication lane reuses one validation worktree per workspace. */
export function validationWorktreePath(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'validation');
}

/** The publication lane reuses one main-integration worktree per workspace. */
export function publicationWorktreePath(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'publication');
}

export function userWorktreesRoot(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'users');
}

export function userWorktreePath(root: string, transactionId: string): string {
  assertWikiTransactionId(transactionId);
  const users = userWorktreesRoot(root);
  return safeWithin(users, path.join(users, transactionId));
}

const wikiRootInitializations = new Map<string, Promise<string>>();

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDirectory(
  workspaceRoot: string,
  directory: string,
): Promise<void> {
  const target = await assertPathWithoutSymlink(workspaceRoot, directory);
  try {
    await fs.mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await fs.lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('workspace_wiki: metadata directory is unsafe');
  }
  // Persist the directory entry in its parent. This is intentionally done
  // even when the directory already existed: it may have been created by the
  // workspace mount immediately before this pluginHost started, without an
  // intervening crash-durability boundary.
  await syncDirectory(path.dirname(target));
}

/** Create the plugin-owned root and durably persist every relevant directory. */
export function ensureWikiRoot(workspaceRoot: string): Promise<string> {
  const boundary = path.resolve(workspaceRoot);
  const existing = wikiRootInitializations.get(boundary);
  if (existing) return existing;
  const initializing = (async () => {
    const a5Root = path.join(boundary, '.a5');
    await ensureDirectory(boundary, a5Root);
    const root = wikiRoot(boundary);
    await ensureDirectory(boundary, root);
    return assertPathWithoutSymlink(boundary, root);
  })().catch((error) => {
    wikiRootInitializations.delete(boundary);
    throw error;
  });
  wikiRootInitializations.set(boundary, initializing);
  return initializing;
}

/** Resolve the Wiki root while preserving the workspace as the filesystem
 * boundary. Checking from `workspaceRoot` is important: checking from the Wiki
 * root alone cannot see a symlinked `.a5` parent. */
export async function safeWikiRoot(workspaceRoot: string): Promise<string> {
  return assertPathWithoutSymlink(workspaceRoot, wikiRoot(workspaceRoot));
}

export function generationsRoot(root: string): string { return path.join(root, 'generations'); }
export function generationDir(root: string, generationId: string): string {
  assertGenerationId(generationId);
  const generations = generationsRoot(root);
  return safeWithin(generations, path.join(generations, generationId));
}
export function currentPath(root: string): string { return path.join(root, 'current.json'); }
export function backupsRoot(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'backups');
}
export function statePath(root: string): string {
  return path.join(wikiRuntimeRoot(root), 'state.json');
}
export function manifestPath(dir: string): string { return path.join(dir, 'manifest.json'); }
export function pagesDir(dir: string): string { return path.join(dir, 'pages'); }
export function pagePath(dir: string, pageId: string): string {
  assertPageId(pageId);
  const pages = pagesDir(dir);
  return safeWithin(pages, path.join(pages, `${pageId}.md`));
}

function assertStorageId(
  kind: 'job' | 'generation' | 'transaction',
  id: string,
): void {
  if (
    Buffer.byteLength(id, 'utf8') > 160 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)
  ) {
    throw new Error(`workspace_wiki: invalid ${kind} id`);
  }
}

export function assertWikiJobId(id: string): void {
  assertStorageId('job', id);
}

export function assertGenerationId(id: string): void {
  assertStorageId('generation', id);
}

export function assertWikiTransactionId(id: string): void {
  assertStorageId('transaction', id);
}

/** Page ids double as filenames. Unicode letters/numbers keep non-English
 * workspaces readable; the byte cap leaves room for the `.md` suffix on common
 * filesystems whose component limit is 255 bytes. */
export function assertPageId(id: string): void {
  if (
    Buffer.byteLength(id, 'utf8') > 120 ||
    !/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(id)
  ) {
    throw new Error('workspace_wiki: invalid page id');
  }
}

export function safeWithin(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root);
  const full = path.resolve(candidate);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('workspace_wiki: path escapes workspace');
  }
  return full;
}

/**
 * Reject an existing symlink at any component between root and candidate.
 * Missing suffixes are allowed so callers can validate a path before mkdir.
 * This complements safeWithin's lexical check at destructive filesystem
 * boundaries where an in-range symlink could otherwise redirect traversal.
  */
export async function assertPathWithoutSymlink(
  root: string,
  candidate: string,
): Promise<string> {
  let current = path.resolve(root);
  const target = safeWithin(current, candidate);
  const segments = path.relative(current, target).split(path.sep).filter(Boolean);
  for (const segment of ['', ...segments]) {
    if (segment) current = path.join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        throw new Error('workspace_wiki: unsafe storage path symlink');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target;
      throw error;
    }
  }
  return target;
}
