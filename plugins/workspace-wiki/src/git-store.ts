import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import type {
  WikiEditTransactionV1,
  WikiRunFile,
  WikiSourcePage,
  WikiTransactionActor,
  WikiHistoryEntry,
  WorkspaceWikiCurrent,
  WorkspaceWikiManifest,
  WorkspaceWikiManifestV2,
  WorkspaceWikiPage,
} from './schemas.js';
import { WIKI_OVERVIEW_PAGE_ID } from './schemas.js';
import {
  checkoutGitBranch,
  commitWikiWorktree,
  createGitBundle,
  createGitCommitTree,
  deleteGitRef,
  gitCommitCount,
  gitCommitTime,
  gitPageHistoryTimes,
  initBareGitRepository,
  initGitRepository,
  isGitAncestor,
  isGitFirstParentAncestor,
  listGitTreeEntries,
  readGitFileBytes,
  resolveGitRef,
  resolveGitTree,
  runWikiGit,
  stageWikiSource,
  updateGitRefCas,
  verifyGitBundle,
  WikiGitError,
  withWikiGitSignal,
  writeGitIndexTree,
} from './git.js';
import {
  backupsRoot,
  currentPath,
  generationDir,
  safeWithin,
  wikiGitRepoPath,
  wikiRoot,
  localUserWorktreePath,
  wikiRuntimeRoot,
  publicationWorktreePath,
  userWorktreePath,
  validationWorktreePath,
  assertPageId,
  assertPathWithoutSymlink,
  assertWikiTransactionId,
} from './paths.js';
import {
  WIKI_IGNORED_SOURCE_ROOT_FILES,
  loadWikiSourceCommit,
  loadWikiSourceTree,
  toWikiSourcePage,
  writeWikiSourceTree,
} from './source-format.js';
import { withProcessLock } from './locks.js';
import { atomicWriteJson, durableAppendText, syncDirectory } from './durability.js';
import {
  WIKI_GENERATED_OVERVIEW_BODY,
  WIKI_GENERATED_OVERVIEW_SUMMARY,
  buildWikiGeneratedOverviewTitle,
  buildWikiLocalCheckpointMessage,
  buildWikiReleasePreparationError,
  buildWikiReleasePublishError,
  buildWikiUnsafeLegacyFileError,
  buildWikiWriterMigrationError,
  WIKI_MODEL_ERROR,
  WIKI_SHARED_WORKING_BRANCH_MISSING_ERROR,
  WIKI_MERGE_ABORT_FAILED_ERROR,
  WIKI_MERGE_STATE_CHECK_FAILED_ERROR,
} from './prompts.js';
import { validateWikiProvenance } from './provenance.js';
import { onWikiPublicationCommitted, onWikiPublicationRollback, publishWikiSnapshot, withWikiPublicationOperation } from './publication.js';
import { validateWikiPages } from './validation.js';
import { logWikiCleanupFailure, safeWikiLog, toWikiLogError } from './diagnostics.js';

/** main is published; Agents share drafts, external editors have their own tree. */
export const WIKI_MAIN_REF = 'refs/heads/main';
export const WIKI_WORKSPACE_BRANCH = 'a5/workspace';
export const WIKI_WORKSPACE_REF = `refs/heads/${WIKI_WORKSPACE_BRANCH}`;
export const WIKI_LOCAL_USER_BRANCH = 'a5/local-user';
export const WIKI_LOCAL_USER_REF = `refs/heads/${WIKI_LOCAL_USER_BRANCH}`;
const LEGACY_AGENT_RETRY_REF = 'refs/heads/a5/agent-retry';
const LEGACY_USER_EDIT_REF = 'refs/heads/a5/user-edit';
const WRITER_REF_PREFIX = 'refs/heads/a5/writer/';
const USER_REF_PREFIX = 'refs/heads/a5/user/';
const RELEASE_REF_PREFIX = 'refs/heads/a5/release/';
const PUBLICATION_REF_PREFIX = 'refs/heads/a5/publication/';

interface LegacyCurrent {
  current: WorkspaceWikiCurrent | null;
  manifest: WorkspaceWikiManifest | null;
}

interface ActiveTransaction extends WikiEditTransactionV1 {
  workspaceRoot: string;
}

const transactions = new Map<string, ActiveTransaction>();
const initializedWorkspaces = new Set<string>();

/** Pre-object source validation failed, so the dirty tree must be discarded
 * rather than written to Git. Storage/Git failures use their original error
 * type and must stop cleanup before any hard reset. */
class UnsafeWikiWorkingTreeError extends Error {
  override name = 'UnsafeWikiWorkingTreeError';

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class WikiEditBaseNotCanonicalError extends Error {
  override name = 'WikiEditBaseNotCanonicalError';

  constructor() {
    super(WIKI_MODEL_ERROR.editBaseNotCanonical);
  }
}

export interface GitWikiCurrent {
  current: { version: 2; source_commit: string; published_at: string } | null;
  manifest: WorkspaceWikiManifestV2 | null;
}

interface CurrentViewCacheEntry {
  view: GitWikiCurrent;
}

const currentViewCache = new Map<string, CurrentViewCacheEntry>();
const currentViewCacheEpoch = new Map<string, number>();

function currentViewCacheKey(workspaceRoot: string, workspaceId: string): string {
  return `${path.resolve(wikiGitRepoPath(workspaceRoot))}\u0000${workspaceId}`;
}

function invalidateCurrentViewCache(workspaceRoot: string, workspaceId: string): void {
  const key = currentViewCacheKey(workspaceRoot, workspaceId);
  currentViewCache.delete(key);
  currentViewCacheEpoch.set(key, (currentViewCacheEpoch.get(key) ?? 0) + 1);
}

export interface BeginGitWikiTransactionInput {
  workspaceRoot: string;
  workspaceId: string;
  transactionId: string;
  actor: WikiTransactionActor;
  reason?: string;
  /** Optional canonical Published Source base for shared transaction callers. */
  baseSourceCommit?: string;
}

export interface FinishGitWikiTransactionInput {
  workspaceRoot: string;
  workspaceId: string;
  transactionId: string;
  actor: WikiTransactionActor;
  reason?: string;
  restorationOf?: string;
}

export interface FinishGitWikiTransactionResult {
  status: 'published' | 'no_change';
  sourceCommit: string;
  releaseBranch?: string;
  workspaceUnchanged?: boolean;
}

export interface GitWikiReleaseSnapshot {
  transactionId: string;
  releaseId: string;
  releaseBranch: string;
  releaseRef: string;
  candidateCommit: string;
  localUserCommit?: string;
}

function transactionKey(workspaceRoot: string, transactionId: string): string {
  return `${path.resolve(workspaceRoot)}\u0000${transactionId}`;
}

function now(): string {
  return new Date().toISOString();
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function logPostPublishCleanupFailure(input: {
  workspaceId: string;
  transactionId: string;
  error: unknown;
}): void {
  logWikiCleanupFailure({
    event: 'workspace_wiki.git.post_publish_cleanup_failed',
    message: 'Wiki publish succeeded but special-ref cleanup failed',
    scope: 'workspace_wiki.git.release_ref_cleanup',
    error: input.error,
    fields: {
      workspace_id: input.workspaceId,
      transaction_id: input.transactionId,
    },
  });
}

async function logGitCleanup(input: {
  operation: string;
  scope: string;
  workspaceId: string;
  transactionId: string;
  resource?: string;
  cleanup: () => Promise<unknown>;
}): Promise<void> {
  try {
    // A cancelled operation still owns its temporary resources until cleanup
    // finishes. Keep the normal Git budgets, but detach the run's Stop signal.
    await withWikiGitSignal(undefined, input.cleanup);
  } catch (error) {
    logWikiCleanupFailure({
      event: 'workspace_wiki.git.cleanup_failed',
      message: 'Failed to clean a Workspace Wiki Git resource',
      scope: input.scope,
      error,
      fields: {
        operation: input.operation,
        workspace_id: input.workspaceId,
        transaction_id: input.transactionId,
        ...(input.resource ? { resource: input.resource } : {}),
      },
    });
  }
}

async function abortMergeAfterFailure(input: {
  cwd: string;
  workspaceId: string;
  transactionId: string;
  primaryError: unknown;
}): Promise<void> {
  try {
    await withWikiGitSignal(undefined, () =>
      runWikiGit(['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { cwd: input.cwd }));
  } catch (stateError) {
    if (stateError instanceof WikiGitError && stateError.exitCode === 1) return;
    logWikiCleanupFailure({
      event: 'workspace_wiki.git.merge_state_check_failed',
      message: 'Failed to inspect an unsuccessful Workspace Wiki merge',
      scope: 'workspace_wiki.git.merge_state_check',
      error: stateError,
      fields: {
        workspace_id: input.workspaceId,
        transaction_id: input.transactionId,
        worktree: input.cwd,
      },
    });
    throw new Error(WIKI_MERGE_STATE_CHECK_FAILED_ERROR, {
      cause: new AggregateError([input.primaryError, stateError]),
    });
  }
  try {
    await withWikiGitSignal(undefined, () =>
      runWikiGit(['merge', '--abort'], { cwd: input.cwd }));
  } catch (cleanupError) {
    logWikiCleanupFailure({
      event: 'workspace_wiki.git.merge_abort_failed',
      message: 'Failed to abort an unsuccessful Workspace Wiki merge',
      scope: 'workspace_wiki.git.merge_abort',
      error: cleanupError,
      fields: {
        workspace_id: input.workspaceId,
        transaction_id: input.transactionId,
        worktree: input.cwd,
      },
    });
    throw new Error(WIKI_MERGE_ABORT_FAILED_ERROR, {
      cause: new AggregateError([input.primaryError, cleanupError]),
    });
  }
}

async function readJson<T>(boundary: string, file: string): Promise<T | null> {
  try {
    const target = await assertPathWithoutSymlink(boundary, file);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(WIKI_MODEL_ERROR.metadataPathNotRegular);
    }
    return JSON.parse(await fs.readFile(target, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isGitObjectId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

async function loadCommit(
  repoDir: string,
  commit: string,
  workspaceId: string,
): Promise<Awaited<ReturnType<typeof loadWikiSourceCommit>>> {
  return loadWikiSourceCommit({
    repoDir,
    commitOid: commit,
    expectedWorkspaceId: workspaceId,
    readFile: readGitFileBytes,
    listEntries: listGitTreeEntries,
  });
}

async function commitView(input: {
  workspaceId: string;
  commit: string;
  repoDir: string;
}): Promise<GitWikiCurrent> {
  const source = await loadCommit(input.repoDir, input.commit, input.workspaceId);
  validateWikiPages(source.pages);
  const pages: WorkspaceWikiPage[] = [];
  for (const page of source.pages) {
    const history = await gitPageHistoryTimes(
      input.repoDir,
      input.commit,
      page.id,
    );
    const updated = history[0] ?? now();
    const created = history.at(-1) ?? updated;
    pages.push({ ...clone(page), created_at: created, updated_at: updated });
  }
  const publishedAt = await gitCommitTime(input.repoDir, input.commit);
  return {
    current: { version: 2, source_commit: input.commit, published_at: publishedAt },
    manifest: {
      version: 2,
      cache_schema_version: 1,
      workspace_id: input.workspaceId,
      source_commit: input.commit,
      published_at: publishedAt,
      page_count: pages.length,
      active_page_count: pages.filter((page) => !page.archived_at).length,
      page_checksums: source.page_checksums,
      pages,
    },
  };
}

async function legacyCurrent(workspaceRoot: string): Promise<LegacyCurrent> {
  const root = wikiRoot(workspaceRoot);
  const current = await readJson<WorkspaceWikiCurrent>(root, currentPath(root));
  if (!current) return { current: null, manifest: null };
  const manifest = await readJson<WorkspaceWikiManifest>(
    root,
    path.join(generationDir(root, current.generation_id), 'manifest.json'),
  );
  if (!manifest) throw new Error(WIKI_MODEL_ERROR.currentManifestMissing);
  return { current, manifest };
}

function validateLegacyCurrent(legacy: LegacyCurrent, workspaceId: string): void {
  if (!legacy.current && !legacy.manifest) return;
  if (
    !legacy.current
    || !legacy.manifest
    || legacy.current.version !== 1
    || legacy.manifest.version !== 1
    || legacy.manifest.workspace_id !== workspaceId
    || legacy.manifest.generation_id !== legacy.current.generation_id
  ) {
    throw new Error(WIKI_MODEL_ERROR.currentMetadataInvalid);
  }
}

function baselinePages(legacy: LegacyCurrent): WikiSourcePage[] {
  if (legacy.manifest) return legacy.manifest.pages.map(toWikiSourcePage);
  return [{
    id: WIKI_OVERVIEW_PAGE_ID,
    title: buildWikiGeneratedOverviewTitle(),
    summary: WIKI_GENERATED_OVERVIEW_SUMMARY,
    body_markdown: WIKI_GENERATED_OVERVIEW_BODY,
    tags: [], aliases: [], links: [], citations: [], provenance_refs: [],
  }];
}

async function initializeRepository(input: {
  workspaceRoot: string;
  workspaceId: string;
}): Promise<void> {
  const root = wikiRoot(input.workspaceRoot);
  const legacy = await legacyCurrent(input.workspaceRoot);
  validateLegacyCurrent(legacy, input.workspaceId);
  const pages = baselinePages(legacy);
  validateWikiPages(pages);
  const a5Root = path.join(input.workspaceRoot, '.a5');
  const prepared = safeWithin(a5Root, path.join(a5Root, `.wiki-git-${process.pid}-${randomUUID()}`));
  const displaced = safeWithin(a5Root, path.join(a5Root, `.wiki-legacy-${process.pid}-${randomUUID()}`));
  let movedLegacy = false;
  try {
    await fs.mkdir(prepared, { recursive: true });
    await initGitRepository(prepared);
    await writeWikiSourceTree({ sourceRoot: prepared, workspaceId: input.workspaceId, pages });
    await loadWikiSourceTree(prepared, input.workspaceId);
    await stageWikiSource(prepared);
    const baseline = await commitWikiWorktree(prepared, [
      'A5 Workspace Wiki baseline', '', 'A5-Wiki-Actor: migration',
      `A5-Wiki-Workspace: ${input.workspaceId}`,
    ].join('\n'));
    await checkoutGitBranch(prepared, WIKI_WORKSPACE_BRANCH, baseline);
    try {
      await fs.rename(root, displaced);
      movedLegacy = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await fs.rename(prepared, root);
    if (movedLegacy) {
      await fs.rm(displaced, { recursive: true, force: true });
      movedLegacy = false;
    }
  } catch (error) {
    await logGitCleanup({
      operation: 'directory_remove',
      scope: 'workspace_wiki.git.migration_prepared_cleanup',
      workspaceId: input.workspaceId,
      transactionId: 'migration',
      resource: prepared,
      cleanup: () => fs.rm(prepared, { recursive: true, force: true }),
    });
    if (movedLegacy) {
      await logGitCleanup({
        operation: 'directory_restore',
        scope: 'workspace_wiki.git.migration_rollback',
        workspaceId: input.workspaceId,
        transactionId: 'migration',
        resource: displaced,
        cleanup: () => fs.rename(displaced, root),
      });
    }
    throw error;
  }
}

async function worktreeDirty(root: string): Promise<boolean> {
  const result = await runWikiGit([
    'status', '--porcelain=v1', '--untracked-files=all', '--', '.',
    ...WIKI_IGNORED_SOURCE_ROOT_FILES.map((file) => `:(top,exclude)${file}`),
  ], { cwd: root });
  return result.stdout !== '';
}

async function assertLocalUserWorktree(workspaceRoot: string): Promise<string> {
  const root = await assertPathWithoutSymlink(workspaceRoot, localUserWorktreePath(workspaceRoot));
  const marker = await fs.lstat(path.join(root, '.git'));
  if (!marker.isFile() || marker.isSymbolicLink()) throw new Error(WIKI_MODEL_ERROR.localUserWorktreeUnsafe);
  const common = await runWikiGit(['rev-parse', '--git-common-dir'], { cwd: root });
  const branch = await runWikiGit(['symbolic-ref', 'HEAD'], { cwd: root });
  if (
    await fs.realpath(path.resolve(root, common.stdout.trim())) !== await fs.realpath(wikiGitRepoPath(workspaceRoot))
    || branch.stdout.trim() !== WIKI_LOCAL_USER_REF
  ) throw new Error(WIKI_MODEL_ERROR.localUserWorktreeUnsafe);
  return root;
}

async function ensureLocalUserWorktree(workspaceRoot: string): Promise<void> {
  const root = await assertPathWithoutSymlink(workspaceRoot, localUserWorktreePath(workspaceRoot));
  try {
    await fs.lstat(root);
    await assertLocalUserWorktree(workspaceRoot);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // An existing directory with missing metadata is user-owned, not a slot
    // that initialization may replace.
    try {
      await fs.lstat(root);
      throw new Error(WIKI_MODEL_ERROR.localUserWorktreeUnsafe);
    } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing;
    }
  }
  const repoDir = wikiGitRepoPath(workspaceRoot);
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (!main) throw new Error(WIKI_MODEL_ERROR.mainBranchMissing);
  const user = await resolveGitRef(repoDir, WIKI_LOCAL_USER_REF);
  await runWikiGit(['worktree', 'prune', '--expire=now'], { gitDir: repoDir });
  await runWikiGit(user
    ? ['worktree', 'add', root, WIKI_LOCAL_USER_BRANCH]
    : ['worktree', 'add', '-b', WIKI_LOCAL_USER_BRANCH, root, main], { gitDir: repoDir });
  await assertLocalUserWorktree(workspaceRoot);
}

async function localUserChangesPending(workspaceRoot: string, main: string): Promise<boolean> {
  const root = await assertLocalUserWorktree(workspaceRoot);
  const repoDir = wikiGitRepoPath(workspaceRoot);
  const user = await resolveGitRef(repoDir, WIKI_LOCAL_USER_REF);
  if (!user) throw new Error(WIKI_MODEL_ERROR.localUserBranchMissing);
  return await worktreeDirty(root) || !await isGitAncestor(repoDir, user, main);
}

/** Fast-forward clean local files only; a new external save is left intact. */
async function synchronizeLocalUserWorktree(workspaceRoot: string): Promise<void> {
  const root = localUserWorktreePath(workspaceRoot);
  await withProcessLock(`local-user:${path.resolve(root)}`, async () => {
    await assertLocalUserWorktree(workspaceRoot);
    const repoDir = wikiGitRepoPath(workspaceRoot);
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    const user = await resolveGitRef(repoDir, WIKI_LOCAL_USER_REF);
    if (!main || !user) throw new Error(WIKI_MODEL_ERROR.localUserBranchMissing);
    if (main === user || await worktreeDirty(root) || !await isGitAncestor(repoDir, user, main)) return;
    // Unlike reset/checkout --force, Git refuses an overlapping external edit
    // that arrived after the dirty check.
    await runWikiGit(['merge', '--ff-only', main], { cwd: root });
  });
}

/** Caller owns the shared mutation lock. Local files are checkpointed without
 * rewriting them, then merged into the latest Agent tree before freezing. */
async function mergeLocalUserChanges(input: FinishGitWikiTransactionInput): Promise<string | null> {
  const root = localUserWorktreePath(input.workspaceRoot);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const user = await withProcessLock(`local-user:${path.resolve(root)}`, async () => {
    await assertLocalUserWorktree(input.workspaceRoot);
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    if (!main) throw new Error(WIKI_MODEL_ERROR.mainBranchMissing);
    if (!await localUserChangesPending(input.workspaceRoot, main)) return null;
    const source = await loadWikiSourceTree(root, input.workspaceId, { captureSourceFiles: true });
    // Git reads only captured, preflighted bytes. A save after preflight must
    // neither change this checkpoint nor introduce an unchecked Git object.
    const runtime = await assertPathWithoutSymlink(input.workspaceRoot, wikiRuntimeRoot(wikiRoot(input.workspaceRoot)));
    await fs.mkdir(runtime, { recursive: true });
    const captured = await fs.mkdtemp(path.join(runtime, 'local-source-'));
    let tree: string;
    try {
      await fs.mkdir(path.join(captured, 'pages'));
      for (const [file, bytes] of Object.entries(source.source_files!)) {
        await fs.writeFile(path.join(captured, file), bytes);
      }
      const options = { gitDir: repoDir, workTree: captured, indexFile: path.join(captured, '.index') };
      await runWikiGit(['read-tree', '--empty'], options);
      await stageWikiSource(captured, options);
      tree = (await runWikiGit(['write-tree'], options)).stdout.trim();
    } finally {
      await fs.rm(captured, { recursive: true, force: true });
    }
    let commit = await resolveGitRef(repoDir, WIKI_LOCAL_USER_REF);
    if (!commit) throw new Error(WIKI_MODEL_ERROR.localUserBranchMissing);
    if (tree !== await resolveGitTree(repoDir, commit)) {
      const candidate = await createGitCommitTree({
        repoDir, treeOid: tree, parents: [commit],
        message: buildWikiLocalCheckpointMessage(input.transactionId),
      });
      const updated = await updateGitRefCas(repoDir, WIKI_LOCAL_USER_REF, candidate, commit);
      if (!updated.updated) throw new Error(WIKI_MODEL_ERROR.localUserWorktreeUnsafe);
      commit = candidate;
    }
    // Refresh the index without writing any source file. A later save remains
    // dirty against this exact checkpoint, even if the caller is cancelled.
    await withWikiGitSignal(undefined, () => runWikiGit(['read-tree', commit!], { cwd: root }));
    return commit;
  });
  if (!user) return null;
  const shared = wikiRoot(input.workspaceRoot);
  const workspace = await checkpointSharedWorkspace({
    root: shared, repoDir, workspaceId: input.workspaceId,
    actor: input.actor, transactionId: input.transactionId, reason: input.reason,
  });
  if (await isGitAncestor(repoDir, user, workspace)) return user;
  try {
    await runWikiGit(['merge', '--no-ff', '--no-commit', user], { cwd: shared });
    await loadWikiSourceTree(shared, input.workspaceId);
    await stageWikiSource(shared);
    await commitWikiWorktree(shared, integrationMessage({ ...input, actor: 'gui' }));
  } catch (error) {
    await abortMergeAfterFailure({
      cwd: shared, workspaceId: input.workspaceId,
      transactionId: input.transactionId, primaryError: error,
    });
    if (error instanceof WikiGitError && error.kind === 'command_failed' && error.exitCode === 1 && error.argv.includes('merge')) {
      throw new Error(WIKI_MODEL_ERROR.localUserMergeConflict, { cause: error });
    }
    throw error;
  }
  return user;
}

async function ensureGitSourceExcludes(repoDir: string): Promise<void> {
  const excludeFile = safeWithin(repoDir, path.join(repoDir, 'info', 'exclude'));
  let existing = '';
  try {
    const safe = await assertPathWithoutSymlink(repoDir, excludeFile);
    existing = await fs.readFile(safe, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lines = new Set(existing.split(/\r?\n/u));
  const missing = WIKI_IGNORED_SOURCE_ROOT_FILES
    .map((file) => `/${file}`)
    .filter((pattern) => !lines.has(pattern));
  if (missing.length === 0) return;
  await durableAppendText(
    repoDir,
    excludeFile,
    `${existing && !existing.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`,
  );
}

async function checkoutWorkspace(root: string, commit: string): Promise<void> {
  await checkoutGitBranch(root, WIKI_WORKSPACE_BRANCH);
  await runWikiGit(['reset', '--hard', commit], { cwd: root });
  await runWikiGit(['clean', '-ffd'], { cwd: root });
}

function releaseIdentity(transactionId: string): { id: string; branch: string; ref: string } {
  assertWikiTransactionId(transactionId);
  // Keep enough room for the UUID under the storage-id limit even when a job
  // id itself is at the maximum accepted length.
  const id = `${transactionId.slice(0, 100)}-${randomUUID()}`;
  const branch = `a5/release/${id}`;
  return { id, branch, ref: `refs/heads/${branch}` };
}

async function checkpointSharedWorkspace(input: {
  root: string;
  repoDir: string;
  workspaceId: string;
  actor: WikiTransactionActor;
  transactionId: string;
  reason?: string;
}): Promise<string> {
  // The shared mutation lock must be held by the caller. Only the pre-object
  // parser runs here; whole-Wiki/provenance validation belongs to a frozen
  // release in the publication lane.
  await loadWikiSourceTree(input.root, input.workspaceId);
  await stageWikiSource(input.root);
  const tree = (await runWikiGit(['write-tree'], { cwd: input.root })).stdout.trim();
  let workspaceCommit = await resolveGitRef(input.repoDir, WIKI_WORKSPACE_REF);
  if (!workspaceCommit) throw new Error(WIKI_SHARED_WORKING_BRANCH_MISSING_ERROR);
  if (tree !== await resolveGitTree(input.repoDir, workspaceCommit)) {
    workspaceCommit = await commitWikiWorktree(input.root, [
      'A5 Workspace Wiki shared checkpoint',
      '',
      `A5-Wiki-Actor: ${input.actor}`,
      `A5-Wiki-Transaction: ${input.transactionId}`,
      ...(input.reason ? [`A5-Wiki-Reason: ${input.reason}`] : []),
    ].join('\n'));
  }
  return workspaceCommit;
}

async function migrateLegacyWriterRef(
  repoDir: string,
  legacyRef: string,
  label: string,
): Promise<void> {
  const commit = await resolveGitRef(repoDir, legacyRef);
  if (!commit) return;
  const preferredRef = `${WRITER_REF_PREFIX}migrated-${label}`;
  const preferredCommit = await resolveGitRef(repoDir, preferredRef);
  const migratedRef = preferredCommit && preferredCommit !== commit
    ? `${preferredRef}-${commit.slice(0, 12)}`
    : preferredRef;
  const migratedCommit = await resolveGitRef(repoDir, migratedRef);
  if (!migratedCommit) {
    const moved = await updateGitRefCas(repoDir, migratedRef, commit, null);
    if (!moved.updated) {
      throw new Error(buildWikiWriterMigrationError(label, 'failed'));
    }
  } else if (migratedCommit !== commit) {
    throw new Error(buildWikiWriterMigrationError(label, 'diverged'));
  }
  await deleteGitRef(repoDir, legacyRef);
}

async function migrateLegacyOperationalFile(root: string, name: string): Promise<void> {
  const source = safeWithin(root, path.join(root, '.runtime', name));
  let sourceStat: import('node:fs').Stats;
  try {
    sourceStat = await fs.lstat(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error(buildWikiUnsafeLegacyFileError(name));
  }
  const destination = safeWithin(root, path.join(wikiRuntimeRoot(root), name));
  try {
    await fs.lstat(destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const destinationParent = path.dirname(destination);
  await assertPathWithoutSymlink(root, destinationParent);
  await fs.mkdir(destinationParent, { recursive: true });
  await assertPathWithoutSymlink(root, destinationParent);
  await fs.rename(source, destination);
}

async function storeWorkingTreeOnRef(input: {
  root: string;
  repoDir: string;
  parent: string;
  ref: string;
  actor: WikiTransactionActor;
  transactionId: string;
  reason?: string;
}): Promise<string | null> {
  // Pre-object parsing rejects unsafe paths, malformed UTF-8, and secrets. We
  // retain ordinary whole-Wiki validation failures for a later agent retry.
  try {
    await loadWikiSourceTree(input.root);
  } catch (error) {
    throw new UnsafeWikiWorkingTreeError(error);
  }
  await stageWikiSource(input.root);
  const tree = (await runWikiGit(['write-tree'], { cwd: input.root })).stdout.trim();
  if (tree === await resolveGitTree(input.repoDir, input.parent)) return null;
  const candidate = await createGitCommitTree({
    repoDir: input.repoDir,
    treeOid: tree,
    parents: [input.parent],
    message: [
      'A5 Workspace Wiki editing checkpoint',
      '',
      `A5-Wiki-Actor: ${input.actor}`,
      `A5-Wiki-Transaction: ${input.transactionId}`,
      ...(input.reason ? [`A5-Wiki-Reason: ${input.reason}`] : []),
    ].join('\n'),
  });
  await runWikiGit(['update-ref', input.ref, candidate], { gitDir: input.repoDir });
  return candidate;
}

interface RegisteredWorktree {
  path: string;
  branch?: string;
}

function parseRegisteredWorktrees(output: string): RegisteredWorktree[] {
  const records: RegisteredWorktree[] = [];
  let current: RegisteredWorktree | undefined;
  for (const field of output.split('\0')) {
    if (!field) {
      if (current) records.push(current);
      current = undefined;
      continue;
    }
    if (field.startsWith('worktree ')) {
      if (current) records.push(current);
      current = { path: field.slice('worktree '.length) };
    } else if (current && field.startsWith('branch ')) {
      current.branch = field.slice('branch '.length);
    }
  }
  if (current) records.push(current);
  return records;
}

/** Migrate a v0.1 per-writer worktree left registered by an older pluginHost. */
async function recoverOrphanWriterWorktrees(root: string, repoDir: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const physicalRoot = await fs.realpath(root);
  const listed = await runWikiGit(
    ['worktree', 'list', '--porcelain', '-z'],
    { cwd: root },
  );
  for (const registered of parseRegisteredWorktrees(listed.stdout)) {
    if (!registered.branch?.startsWith(WRITER_REF_PREFIX)) continue;
    const transactionId = registered.branch.slice(WRITER_REF_PREFIX.length);
    assertWikiTransactionId(transactionId);
    const legacyWriters = path.join(wikiRuntimeRoot(root), 'writers');
    const expectedPath = safeWithin(legacyWriters, path.join(legacyWriters, transactionId));
    const physicalExpectedPath = path.join(
      physicalRoot,
      path.relative(resolvedRoot, path.resolve(expectedPath)),
    );
    if (
      path.resolve(registered.path) !== path.resolve(expectedPath)
      && path.resolve(registered.path) !== physicalExpectedPath
    ) {
      throw new Error(WIKI_MODEL_ERROR.writerWorktreePathUnexpected);
    }
    let worktreeExists = true;
    try {
      const stat = await fs.lstat(await assertPathWithoutSymlink(root, expectedPath));
      if (!stat.isDirectory()) {
        throw new Error(WIKI_MODEL_ERROR.writerWorktreeNotDirectory);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') worktreeExists = false;
      else throw error;
    }
    if (!worktreeExists) continue;
    if (await worktreeDirty(expectedPath)) {
      try {
        const parent = await resolveGitRef(repoDir, registered.branch);
        if (!parent) throw new Error(WIKI_MODEL_ERROR.orphanWriterBranchMissing);
        await storeWorkingTreeOnRef({
          root: expectedPath,
          repoDir,
          parent,
          ref: registered.branch,
          actor: 'maintenance',
          transactionId,
          reason: 'plugin_host_recovery',
        });
      } catch (error) {
        if (!(error instanceof UnsafeWikiWorkingTreeError)) throw error;
      }
    }
    await runWikiGit(
      ['worktree', 'remove', '--force', expectedPath],
      { cwd: root },
    );
  }
}

/** Preserve a crashed GUI edit on its user branch, then release its worktree. */
async function recoverOrphanUserWorktrees(root: string, repoDir: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const physicalRoot = await fs.realpath(root);
  const listed = await runWikiGit(['worktree', 'list', '--porcelain', '-z'], { cwd: root });
  for (const registered of parseRegisteredWorktrees(listed.stdout)) {
    if (!registered.branch?.startsWith(USER_REF_PREFIX)) continue;
    const transactionId = registered.branch.slice(USER_REF_PREFIX.length);
    assertWikiTransactionId(transactionId);
    const expectedPath = userWorktreePath(root, transactionId);
    const physicalExpectedPath = path.join(
      physicalRoot,
      path.relative(resolvedRoot, path.resolve(expectedPath)),
    );
    if (
      path.resolve(registered.path) !== path.resolve(expectedPath)
      && path.resolve(registered.path) !== physicalExpectedPath
    ) {
      throw new Error(WIKI_MODEL_ERROR.userWorktreePathUnexpected);
    }
    let worktreeExists = true;
    try {
      const stat = await fs.lstat(await assertPathWithoutSymlink(root, expectedPath));
      if (!stat.isDirectory()) throw new Error(WIKI_MODEL_ERROR.userWorktreeNotDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') worktreeExists = false;
      else throw error;
    }
    if (!worktreeExists) continue;
    if (await worktreeDirty(expectedPath)) {
      try {
        const parent = await resolveGitRef(repoDir, registered.branch);
        if (!parent) throw new Error(WIKI_MODEL_ERROR.orphanUserBranchMissing);
        await storeWorkingTreeOnRef({
          root: expectedPath,
          repoDir,
          parent,
          ref: registered.branch,
          actor: 'gui',
          transactionId,
          reason: 'plugin_host_recovery',
        });
      } catch (error) {
        if (!(error instanceof UnsafeWikiWorkingTreeError)) throw error;
      }
    }
    await runWikiGit(['worktree', 'remove', '--force', expectedPath], { cwd: root });
  }
}

async function recoverOrphanReleaseWorktrees(root: string, repoDir: string): Promise<void> {
  const listed = await runWikiGit(['worktree', 'list', '--porcelain', '-z'], { cwd: root });
  for (const registered of parseRegisteredWorktrees(listed.stdout)) {
    const release = registered.branch?.startsWith(RELEASE_REF_PREFIX)
      ? registered.branch.slice(RELEASE_REF_PREFIX.length)
      : undefined;
    const publication = registered.branch?.startsWith(PUBLICATION_REF_PREFIX)
      ? registered.branch.slice(PUBLICATION_REF_PREFIX.length)
      : undefined;
    const id = release ?? publication;
    if (!id) continue;
    assertWikiTransactionId(id);
    const expected = release
      ? validationWorktreePath(root)
      : publicationWorktreePath(root);
    const registeredPath = path.resolve(registered.path);
    const logicalExpected = path.resolve(expected);
    let physicalExpected = path.dirname(expected);
    try {
      physicalExpected = await fs.realpath(physicalExpected);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (
      registeredPath !== logicalExpected
      && registeredPath !== path.join(physicalExpected, path.basename(expected))
    ) {
      throw new Error(WIKI_MODEL_ERROR.releaseWorktreePathUnexpected);
    }
    await runWikiGit(['worktree', 'remove', '--force', expected], { cwd: root });
    await deleteGitRef(repoDir, registered.branch!);
  }
  for (const prefix of [RELEASE_REF_PREFIX, PUBLICATION_REF_PREFIX]) {
    const refs = await runWikiGit(
      ['for-each-ref', '--format=%(refname)', prefix],
      { gitDir: repoDir },
    );
    for (const ref of refs.stdout.split(/\r?\n/u).filter(Boolean)) {
      await deleteGitRef(repoDir, ref);
    }
  }
}

async function recoverRoot(input: { workspaceRoot: string; workspaceId: string }): Promise<void> {
  const root = wikiRoot(input.workspaceRoot);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (!main) throw new Error(WIKI_MODEL_ERROR.mainBranchMissing);
  let workspace = await resolveGitRef(repoDir, WIKI_WORKSPACE_REF);
  if (!workspace) {
    const created = await updateGitRefCas(repoDir, WIKI_WORKSPACE_REF, main, null);
    if (!created.updated) throw new Error(WIKI_MODEL_ERROR.workspaceChangedDuringRecovery);
    workspace = main;
  }
  for (const name of ['state.json']) {
    await migrateLegacyOperationalFile(root, name);
  }
  await fs.rm(path.join(root, '.runtime'), { recursive: true, force: true });
  if (await worktreeDirty(root)) {
    try {
      await storeWorkingTreeOnRef({
        root, repoDir, parent: workspace,
        ref: WIKI_WORKSPACE_REF,
        actor: 'maintenance',
        transactionId: `recovered-${randomUUID()}`,
        reason: 'plugin_host_recovery',
      });
      workspace = await resolveGitRef(repoDir, WIKI_WORKSPACE_REF) ?? workspace;
    } catch (error) {
      if (!(error instanceof UnsafeWikiWorkingTreeError)) throw error;
    }
  }
  await checkoutGitBranch(root, WIKI_WORKSPACE_BRANCH, workspace);
  await recoverOrphanWriterWorktrees(root, repoDir);
  await recoverOrphanUserWorktrees(root, repoDir);
  await recoverOrphanReleaseWorktrees(root, repoDir);
  await runWikiGit(['worktree', 'prune', '--expire=now'], { cwd: root });
  await migrateLegacyWriterRef(repoDir, LEGACY_AGENT_RETRY_REF, 'agent-retry');
  await migrateLegacyWriterRef(repoDir, LEGACY_USER_EDIT_REF, 'user-edit');
  await deleteGitRef(repoDir, 'refs/a5/published');
  const legacyFailedRefs = await runWikiGit(
    ['for-each-ref', '--format=%(refname)', 'refs/a5/failed'],
    { gitDir: repoDir },
  );
  for (const ref of legacyFailedRefs.stdout.split(/\r?\n/).filter(Boolean)) {
    await deleteGitRef(repoDir, ref);
  }

  const source = await loadCommit(repoDir, workspace, input.workspaceId);
  await writeWikiSourceTree({ sourceRoot: root, workspaceId: input.workspaceId, pages: source.pages });
  await stageWikiSource(root);
  const normalizedTree = await writeGitIndexTree(repoDir);
  if (normalizedTree !== await resolveGitTree(repoDir, workspace)) {
    const normalized = await createGitCommitTree({
      repoDir,
      treeOid: normalizedTree,
      parents: [workspace],
      message: 'A5 Workspace Wiki storage normalization\n\nA5-Wiki-Actor: migration',
    });
    const updated = await updateGitRefCas(repoDir, WIKI_WORKSPACE_REF, normalized, workspace);
    if (!updated.updated) throw new Error(WIKI_MODEL_ERROR.workspaceChangedDuringNormalization);
    await checkoutWorkspace(root, normalized);
  } else {
    await checkoutWorkspace(root, workspace);
  }
}

export async function ensureGitWikiStorage(input: {
  workspaceRoot: string;
  workspaceId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const a5Root = path.join(input.workspaceRoot, '.a5');
  await assertPathWithoutSymlink(input.workspaceRoot, a5Root);
  await fs.mkdir(a5Root, { recursive: true });
  await assertPathWithoutSymlink(input.workspaceRoot, a5Root);
  const workspaceKey = path.resolve(input.workspaceRoot);
  await withProcessLock(`git-storage:${workspaceKey}`, async () => {
    const repoDir = wikiGitRepoPath(input.workspaceRoot);
    let repositoryExists = false;
    try {
      const stat = await fs.lstat(repoDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(WIKI_MODEL_ERROR.gitRepositoryUnsafe);
      }
      repositoryExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!repositoryExists) await initializeRepository(input);
    await ensureGitSourceExcludes(repoDir);
    if (!initializedWorkspaces.has(workspaceKey)) {
      await recoverRoot(input);
      await ensureLocalUserWorktree(input.workspaceRoot);
      await synchronizeLocalUserWorktree(input.workspaceRoot);
      initializedWorkspaces.add(workspaceKey);
    }
  }, { signal: input.signal });
}

export async function recoverGitWikiStorage(input: {
  workspaceRoot: string;
  workspaceId: string;
}): Promise<void> {
  await ensureGitWikiStorage(input);
  const workspaceKey = path.resolve(input.workspaceRoot);
  await withProcessLock(`git-storage:${workspaceKey}`, async () => {
    if ([...transactions.values()].some(
      (transaction) => path.resolve(transaction.workspaceRoot) === workspaceKey,
    )) {
      throw new Error(WIKI_MODEL_ERROR.recoveryEditActive);
    }
    await recoverRoot(input);
    initializedWorkspaces.add(workspaceKey);
  });
}

export async function gitWikiStorageStatus(input: {
  workspaceRoot: string;
  workspaceId: string;
  signal?: AbortSignal;
}): Promise<{
  storageMode: 'writable' | 'repair_required';
  main: string;
  published: string;
  pendingUpdate: boolean;
  localChanges: boolean;
}> {
  try {
    await ensureGitWikiStorage(input);
    const repoDir = wikiGitRepoPath(input.workspaceRoot);
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    if (!main) throw new Error(WIKI_MODEL_ERROR.mainBranchMissing);
    const workspace = await resolveGitRef(repoDir, WIKI_WORKSPACE_REF);
    if (!workspace) throw new Error(WIKI_SHARED_WORKING_BRANCH_MISSING_ERROR);
    const pendingUpdate = await worktreeDirty(wikiRoot(input.workspaceRoot))
      || !await isGitAncestor(repoDir, workspace, main);
    const localChanges = await localUserChangesPending(input.workspaceRoot, main);
    return {
      storageMode: 'writable',
      main,
      published: main,
      pendingUpdate,
      localChanges,
    };
  } catch (error) {
    input.signal?.throwIfAborted();
    const scope = 'workspace_wiki.git.storage_status';
    safeWikiLog('error', 'workspace_wiki.git.storage_status_failed', WIKI_MODEL_ERROR.storageStatusFailed,
      { workspace_id: input.workspaceId, scope }, toWikiLogError(error, scope));
    return { storageMode: 'repair_required', main: '', published: '', pendingUpdate: false, localChanges: false };
  }
}

async function loadGitWikiCurrentView(input: {
  workspaceRoot: string;
  workspaceId: string;
  signal?: AbortSignal;
}): Promise<GitWikiCurrent> {
  await ensureGitWikiStorage(input);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const cacheKey = currentViewCacheKey(input.workspaceRoot, input.workspaceId);
  const cached = currentViewCache.get(cacheKey);
  if (cached) return cached.view;
  const epoch = currentViewCacheEpoch.get(cacheKey) ?? 0;
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (!main) return { current: null, manifest: null };
  const view = await commitView({
    workspaceId: input.workspaceId,
    commit: main,
    repoDir,
  });
  if ((currentViewCacheEpoch.get(cacheKey) ?? 0) === epoch) {
    currentViewCache.set(cacheKey, { view });
  }
  return view;
}

export async function loadGitWikiCurrent(input: {
  workspaceRoot: string;
  workspaceId: string;
  signal?: AbortSignal;
}): Promise<GitWikiCurrent> {
  return clone(await loadGitWikiCurrentView(input));
}

/** Read one page without cloning the full cached Wiki projection. */
export async function loadGitWikiCurrentPage(input: {
  workspaceRoot: string;
  workspaceId: string;
  pageId: string | undefined;
  signal?: AbortSignal;
}): Promise<{
  current: GitWikiCurrent['current'];
  page: WorkspaceWikiPage | null;
}> {
  const view = await loadGitWikiCurrentView(input);
  return {
    current: clone(view.current),
    page: clone(view.manifest?.pages.find((page) => page.id === input.pageId) ?? null),
  };
}

export async function loadGitWikiVersion(input: {
  workspaceRoot: string;
  workspaceId: string;
  sourceCommit: string;
  signal?: AbortSignal;
}): Promise<GitWikiCurrent> {
  await ensureGitWikiStorage(input);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (
    !main
    || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(input.sourceCommit)
    || !(await isGitFirstParentAncestor(repoDir, input.sourceCommit, main))
  ) {
    throw new WikiEditBaseNotCanonicalError();
  }
  return commitView({ workspaceId: input.workspaceId, commit: input.sourceCommit, repoDir });
}

export async function beginGitWikiTransaction(
  input: BeginGitWikiTransactionInput,
): Promise<WikiEditTransactionV1> {
  assertWikiTransactionId(input.transactionId);
  await ensureGitWikiStorage(input);
  const workspaceKey = path.resolve(input.workspaceRoot);
  return withProcessLock(`git-transactions:${workspaceKey}`, async () => {
    const key = transactionKey(input.workspaceRoot, input.transactionId);
    if (transactions.has(key)) {
      throw new Error(WIKI_MODEL_ERROR.editTransactionExists);
    }
    const repoDir = wikiGitRepoPath(input.workspaceRoot);
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    if (!main) throw new Error(WIKI_MODEL_ERROR.mainBranchMissing);

    if (input.baseSourceCommit && !(await isGitFirstParentAncestor(repoDir, input.baseSourceCommit, main))) {
      throw new Error(WIKI_MODEL_ERROR.editBaseNotCanonical);
    }
    const workspace = await resolveGitRef(repoDir, WIKI_WORKSPACE_REF);
    if (!workspace) throw new Error(WIKI_SHARED_WORKING_BRANCH_MISSING_ERROR);
    const root = wikiRoot(input.workspaceRoot);

    const timestamp = now();
    const transaction: ActiveTransaction = {
      version: 1,
      transaction_id: input.transactionId,
      workspace_id: input.workspaceId,
      actor: input.actor,
      base_main: main,
      base_published: main,
      worktree_path: root,
      started_at: timestamp,
      updated_at: timestamp,
      ...(input.reason ? { reason: input.reason } : {}),
      workspaceRoot: input.workspaceRoot,
    };
    transactions.set(key, transaction);
    return clone(transaction);
  });
}

export async function loadGitWikiTransaction(
  workspaceRoot: string,
  transactionId: string,
): Promise<WikiEditTransactionV1> {
  const transaction = transactions.get(transactionKey(workspaceRoot, transactionId));
  if (!transaction) throw new Error(WIKI_MODEL_ERROR.editTransactionMissing);
  return clone(transaction);
}

export function hasGitWikiTransaction(
  workspaceRoot: string,
  transactionId: string,
): boolean {
  return transactions.has(transactionKey(workspaceRoot, transactionId));
}

function forgetTransaction(transaction: ActiveTransaction): void {
  transactions.delete(transactionKey(transaction.workspaceRoot, transaction.transaction_id));
}

function integrationMessage(input: FinishGitWikiTransactionInput): string {
  return [
    input.actor === 'gui' ? 'A5 Workspace Wiki user save' : 'A5 Workspace Wiki release',
    '',
    `A5-Wiki-Actor: ${input.actor}`,
    `A5-Wiki-Transaction: ${input.transactionId}`,
    ...(input.reason ? [`A5-Wiki-Reason: ${input.reason}`] : []),
    ...(input.restorationOf ? [`A5-Wiki-Restoration-Of: ${input.restorationOf}`] : []),
  ].join('\n');
}

async function snapshotWorkspace(
  transaction: ActiveTransaction,
  request: FinishGitWikiTransactionInput,
): Promise<GitWikiReleaseSnapshot> {
  const repoDir = wikiGitRepoPath(request.workspaceRoot);
  const worktree = transaction.worktree_path;
  const localUserCommit = await mergeLocalUserChanges(request);
  const workspaceCommit = await checkpointSharedWorkspace({
    root: worktree,
    repoDir,
    workspaceId: request.workspaceId,
    actor: request.actor,
    transactionId: request.transactionId,
    reason: request.reason,
  });
  const release = releaseIdentity(request.transactionId);
  onWikiPublicationRollback(() => deleteGitRef(repoDir, release.ref));
  const created = await updateGitRefCas(repoDir, release.ref, workspaceCommit, null);
  if (!created.updated) throw new Error(WIKI_MODEL_ERROR.releaseSnapshotExists);
  return {
    transactionId: request.transactionId,
    releaseId: release.id,
    releaseBranch: release.branch,
    releaseRef: release.ref,
    candidateCommit: workspaceCommit,
    ...(localUserCommit ? { localUserCommit } : {}),
  };
}

async function validateReleaseWorktree(input: {
  worktree: string;
  workspaceRoot: string;
  workspaceId: string;
}): Promise<void> {
  const source = await loadWikiSourceTree(input.worktree, input.workspaceId);
  validateWikiPages(source.pages);
  await validateWikiProvenance({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    pages: source.pages,
  });
}

async function temporaryWorktreeRegistered(root: string, worktree: string): Promise<boolean> {
  const physicalPath = path.join(await fs.realpath(root), path.relative(root, worktree));
  const listed = await runWikiGit(['worktree', 'list', '--porcelain', '-z'], { cwd: root });
  return parseRegisteredWorktrees(listed.stdout).some((registered) =>
    path.resolve(registered.path) === path.resolve(worktree)
    || path.resolve(registered.path) === physicalPath);
}

async function temporaryWorktreeSlotAvailable(root: string, worktree: string): Promise<boolean> {
  try {
    await fs.lstat(worktree);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return !await temporaryWorktreeRegistered(root, worktree);
}

/** The publication lane owns a previously empty slot even if add was killed
 * before Git returned, including a directory not yet registered with Git. */
async function removeTemporaryWorktree(root: string, worktree: string): Promise<void> {
  const safe = await assertPathWithoutSymlink(root, worktree);
  if (await temporaryWorktreeRegistered(root, safe)) {
    // Git locks an in-progress add. Its process has stopped and this lane owns
    // the slot, so the second force also retires that initialization lock.
    await runWikiGit(['worktree', 'remove', '--force', '--force', safe], { cwd: root });
  } else {
    await fs.rm(safe, { recursive: true, force: true });
  }
}

async function integrateReleaseSnapshot(
  request: FinishGitWikiTransactionInput,
  snapshot: GitWikiReleaseSnapshot,
): Promise<FinishGitWikiTransactionResult> {
  const repoDir = wikiGitRepoPath(request.workspaceRoot);
  const root = wikiRoot(request.workspaceRoot);
  const runtimeRoot = await assertPathWithoutSymlink(root, wikiRuntimeRoot(root));
  await fs.mkdir(runtimeRoot, { recursive: true });
  const validationWorktree = await assertPathWithoutSymlink(root, validationWorktreePath(root));
  const publicationWorktree = await assertPathWithoutSymlink(root, publicationWorktreePath(root));
  const publicationBranch = `a5/publication/${snapshot.releaseId}`;
  const publicationRef = `refs/heads/${publicationBranch}`;
  let validationOwned = false;
  let publicationOwned = false;
  let mergeAttempted = false;
  try {
    validationOwned = await temporaryWorktreeSlotAvailable(root, validationWorktree);
    await runWikiGit(
      ['worktree', 'add', '--force', validationWorktree, snapshot.releaseBranch],
      { cwd: root },
    );
    validationOwned = true;
    await validateReleaseWorktree({
      worktree: validationWorktree,
      workspaceRoot: request.workspaceRoot,
      workspaceId: request.workspaceId,
    });
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    if (!main) throw new Error(WIKI_MODEL_ERROR.mainBranchMissing);
    if (
      await isGitAncestor(repoDir, snapshot.candidateCommit, main)
      || (await resolveGitTree(repoDir, snapshot.candidateCommit) === await resolveGitTree(repoDir, main)
        && (!snapshot.localUserCommit || await isGitAncestor(repoDir, snapshot.localUserCommit, main)))
    ) {
      return { status: 'no_change', sourceCommit: main };
    }
    publicationOwned = await temporaryWorktreeSlotAvailable(root, publicationWorktree);
    await runWikiGit(
      ['worktree', 'add', '--force', '-b', publicationBranch, publicationWorktree, main],
      { cwd: root },
    );
    publicationOwned = true;
    mergeAttempted = true;
    await runWikiGit(
      ['merge', '--no-ff', '--no-commit', snapshot.candidateCommit],
      { cwd: publicationWorktree },
    );
    const merged = await loadWikiSourceTree(publicationWorktree, request.workspaceId);
    validateWikiPages(merged.pages);
    await validateWikiProvenance({
      workspaceRoot: request.workspaceRoot,
      workspaceId: request.workspaceId,
      pages: merged.pages,
    });
    await stageWikiSource(publicationWorktree);
    const mergeCommit = await commitWikiWorktree(publicationWorktree, integrationMessage(request));
    let casRejected = false;
    // Register before launching CAS: Git may move main and then be cancelled
    // before its close event. Restore only our own value, while still owning
    // the publication lane; never overwrite another writer's ref.
    onWikiPublicationRollback(async () => {
      if (casRejected) return;
      try {
        const current = await resolveGitRef(repoDir, WIKI_MAIN_REF);
        if (current === main) return;
        if (current !== mergeCommit) throw new Error(WIKI_MODEL_ERROR.mainChangedDuringRollback);
        const restored = await updateGitRefCas(repoDir, WIKI_MAIN_REF, main, mergeCommit);
        if (!restored.updated) throw new Error(WIKI_MODEL_ERROR.mainChangedDuringRollback);
      } finally {
        invalidateCurrentViewCache(request.workspaceRoot, request.workspaceId);
      }
    });
    const updated = await updateGitRefCas(repoDir, WIKI_MAIN_REF, mergeCommit, main);
    casRejected = !updated.updated;
    if (!updated.updated) throw new Error(WIKI_MODEL_ERROR.mainChangedDuringRelease);
    invalidateCurrentViewCache(request.workspaceRoot, request.workspaceId);
    return { status: 'published', sourceCommit: mergeCommit };
  } catch (error) {
    if (mergeAttempted) {
      await abortMergeAfterFailure({
        cwd: publicationWorktree,
        workspaceId: request.workspaceId,
        transactionId: request.transactionId,
        primaryError: error,
      });
    }
    throw error;
  } finally {
    if (publicationOwned) {
      await logGitCleanup({
        operation: 'worktree_remove',
        scope: 'workspace_wiki.git.publication_worktree_cleanup',
        workspaceId: request.workspaceId,
        transactionId: request.transactionId,
        resource: publicationWorktree,
        cleanup: () => removeTemporaryWorktree(root, publicationWorktree),
      });
    }
    await logGitCleanup({
      operation: 'ref_delete',
      scope: 'workspace_wiki.git.publication_ref_cleanup',
      workspaceId: request.workspaceId,
      transactionId: request.transactionId,
      resource: publicationRef,
      cleanup: () => deleteGitRef(repoDir, publicationRef),
    });
    if (validationOwned) {
      await logGitCleanup({
        operation: 'worktree_remove',
        scope: 'workspace_wiki.git.validation_worktree_cleanup',
        workspaceId: request.workspaceId,
        transactionId: request.transactionId,
        resource: validationWorktree,
        cleanup: () => removeTemporaryWorktree(root, validationWorktree),
      });
    }
  }
}

export async function finishGitWikiTransaction(
  input: FinishGitWikiTransactionInput,
): Promise<FinishGitWikiTransactionResult> {
  return withWikiPublicationOperation(async () => {
    const root = wikiRoot(input.workspaceRoot);
    const snapshot = await withProcessLock(`staging:${path.resolve(root)}`, () =>
      prepareGitWikiRelease(input));
    return publishGitWikiRelease(input, snapshot);
  });
}

export async function prepareGitWikiRelease(
  input: FinishGitWikiTransactionInput,
): Promise<GitWikiReleaseSnapshot> {
  const key = transactionKey(input.workspaceRoot, input.transactionId);
  const transaction = transactions.get(key);
  if (!transaction) throw new Error(WIKI_MODEL_ERROR.editTransactionMissing);
  if (transaction.workspace_id !== input.workspaceId || transaction.actor !== input.actor) {
    throw new Error(WIKI_MODEL_ERROR.transactionIdentityMismatch);
  }
  try {
    return await snapshotWorkspace(transaction, input);
  } catch (error) {
    throw new Error(
      buildWikiReleasePreparationError(
        WIKI_WORKSPACE_BRANCH,
        error instanceof Error ? error.message : String(error),
      ),
      { cause: error },
    );
  }
}

export async function publishGitWikiRelease(
  input: FinishGitWikiTransactionInput,
  snapshot: GitWikiReleaseSnapshot,
): Promise<FinishGitWikiTransactionResult> {
  return withWikiPublicationOperation(() => publishGitWikiReleaseInOperation(input, snapshot));
}

async function publishGitWikiReleaseInOperation(
  input: FinishGitWikiTransactionInput,
  snapshot: GitWikiReleaseSnapshot,
): Promise<FinishGitWikiTransactionResult> {
  const key = transactionKey(input.workspaceRoot, input.transactionId);
  const transaction = transactions.get(key);
  if (!transaction) throw new Error(WIKI_MODEL_ERROR.editTransactionMissing);
  if (
    snapshot.transactionId !== input.transactionId
  ) {
    throw new Error(WIKI_MODEL_ERROR.releaseSnapshotIdentityMismatch);
  }
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  try {
    const result = await publishWikiSnapshot(input.workspaceRoot, () =>
      integrateReleaseSnapshot(input, snapshot));
    onWikiPublicationCommitted(() => synchronizeLocalUserWorktree(input.workspaceRoot));
    const workspaceUnchanged = await releaseSnapshotMatchesWorkspace(
      input.workspaceRoot,
      snapshot,
    );
    return {
      ...result,
      releaseBranch: snapshot.releaseBranch,
      workspaceUnchanged,
    };
  } catch (error) {
    throw new Error(
      buildWikiReleasePublishError(
        snapshot.releaseBranch,
        error instanceof Error ? error.message : String(error),
      ),
      { cause: error },
    );
  } finally {
    await withWikiGitSignal(undefined, () => deleteGitRef(repoDir, snapshot.releaseRef)).catch((error) => {
      logPostPublishCleanupFailure({
        workspaceId: input.workspaceId,
        transactionId: input.transactionId,
        error,
      });
    });
  }
}

/** Compare the shared editing branch/worktree with one frozen release. */
export async function releaseSnapshotMatchesWorkspace(
  workspaceRoot: string,
  snapshot: GitWikiReleaseSnapshot,
): Promise<boolean> {
  const currentWorkspace = await resolveGitRef(
    wikiGitRepoPath(workspaceRoot),
    WIKI_WORKSPACE_REF,
  );
  return currentWorkspace === snapshot.candidateCommit
    && !await worktreeDirty(wikiRoot(workspaceRoot));
}

async function endTransaction(
  workspaceRoot: string,
  transactionId: string,
  preserve: boolean,
  reason: string,
): Promise<void> {
  const workspaceKey = path.resolve(workspaceRoot);
  const key = transactionKey(workspaceRoot, transactionId);
  const finish = async (): Promise<void> => withProcessLock(`git-transactions:${workspaceKey}`, async () => {
    const transaction = transactions.get(transactionKey(workspaceRoot, transactionId));
    if (!transaction) return;
    // Agent edits remain resumable after publication rollback. Restoration and
    // direct local-file application are internal invocations and must retire.
    if (transaction.actor !== 'restoration' && transaction.actor !== 'gui') {
      onWikiPublicationRollback(async () => { transactions.set(key, transaction); });
    }
    forgetTransaction(transaction);
  });
  await withWikiGitSignal(undefined, finish);
}

export async function abortGitWikiTransaction(
  workspaceRoot: string,
  transactionId: string,
  reason = 'aborted',
): Promise<void> {
  await endTransaction(workspaceRoot, transactionId, false, reason);
}

export async function failGitWikiTransaction(
  workspaceRoot: string,
  transactionId: string,
  error: string,
): Promise<void> {
  await endTransaction(workspaceRoot, transactionId, true, error);
}

export async function cleanupGitWikiTransaction(
  workspaceRoot: string,
  transactionId: string,
): Promise<void> {
  await endTransaction(workspaceRoot, transactionId, false, 'cleanup');
}

export async function exportGitWikiBackup(input: {
  workspaceRoot: string;
  workspaceId: string;
  destination: string;
}): Promise<{ path: string; historyCount: number }> {
  await ensureGitWikiStorage(input);
  const destination = path.resolve(input.destination);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await createGitBundle(wikiGitRepoPath(input.workspaceRoot), destination);
  return {
    path: destination,
    historyCount: await gitCommitCount(wikiGitRepoPath(input.workspaceRoot), WIKI_MAIN_REF),
  };
}

export async function inspectGitWikiBackup(input: {
  workspaceRoot: string;
  workspaceId: string;
  bundle: string;
}): Promise<{
  valid: boolean;
  error?: string;
  sourceWorkspaceId?: string;
  pageCount?: number;
  historyCount?: number;
}> {
  const tempRoot = path.join(
    wikiRuntimeRoot(wikiRoot(input.workspaceRoot)),
    `.backup-inspect-${process.pid}-${randomUUID()}`,
  );
  try {
    await ensureGitWikiStorage(input);
    const repoDir = path.join(tempRoot, 'repo.git');
    await fs.mkdir(tempRoot, { recursive: true });
    await initBareGitRepository(repoDir);
    await verifyGitBundle(repoDir, input.bundle);
    await runWikiGit(
      ['fetch', '--no-tags', path.resolve(input.bundle), `${WIKI_MAIN_REF}:${WIKI_MAIN_REF}`],
      { gitDir: repoDir },
    );
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    if (!main) throw new Error(WIKI_MODEL_ERROR.backupMainMissing);
    const source = await loadCommit(repoDir, main, input.workspaceId);
    validateWikiPages(source.pages);
    await validateWikiProvenance({
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      pages: source.pages,
    });
    return {
      valid: true,
      sourceWorkspaceId: source.metadata.workspace_id,
      pageCount: source.pages.length,
      historyCount: await gitCommitCount(repoDir, WIKI_MAIN_REF),
    };
  } catch (error) {
    return { valid: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

async function publishPagesAsRestoration(input: {
  workspaceRoot: string;
  workspaceId: string;
  pages: WikiSourcePage[];
  reason: string;
  restorationOf: string;
}): Promise<FinishGitWikiTransactionResult> {
  const transactionId = `restoration-${randomUUID()}`;
  const transaction = await beginGitWikiTransaction({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    transactionId,
    actor: 'restoration',
    reason: input.reason,
  });
  try {
    const request: FinishGitWikiTransactionInput = {
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      transactionId,
      actor: 'restoration',
      reason: input.reason,
      restorationOf: input.restorationOf,
    };
    const snapshot = await withProcessLock(
      `staging:${path.resolve(transaction.worktree_path)}`,
      async () => {
        await writeWikiSourceTree({
          sourceRoot: transaction.worktree_path,
          workspaceId: input.workspaceId,
          pages: input.pages,
        });
        return prepareGitWikiRelease(request);
      },
    );
    const result = await publishGitWikiRelease(request, snapshot);
    await cleanupGitWikiTransaction(input.workspaceRoot, transactionId);
    return result;
  } catch (error) {
    await logGitCleanup({
      operation: 'transaction_abort',
      scope: 'workspace_wiki.git.restoration_cleanup',
      workspaceId: input.workspaceId,
      transactionId,
      cleanup: () => abortGitWikiTransaction(
        input.workspaceRoot,
        transactionId,
        'restoration_failed',
      ),
    });
    throw error;
  }
}

export async function restoreGitWikiBackup(input: {
  workspaceRoot: string;
  workspaceId: string;
  bundle: string;
}): Promise<{ sourceCommit: string; safetyBackup: string }> {
  await ensureGitWikiStorage(input);
  const root = wikiRoot(input.workspaceRoot);
  const safetyBackup = path.join(
    backupsRoot(root),
    `pre-restore-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.bundle`,
  );
  await fs.mkdir(path.dirname(safetyBackup), { recursive: true });
  await createGitBundle(wikiGitRepoPath(input.workspaceRoot), safetyBackup);
  const tempRoot = path.join(wikiRuntimeRoot(root), `.backup-restore-${process.pid}-${randomUUID()}`);
  try {
    const repoDir = path.join(tempRoot, 'repo.git');
    await fs.mkdir(tempRoot, { recursive: true });
    await initBareGitRepository(repoDir);
    await verifyGitBundle(repoDir, input.bundle);
    await runWikiGit(
      ['fetch', '--no-tags', path.resolve(input.bundle), `${WIKI_MAIN_REF}:${WIKI_MAIN_REF}`],
      { gitDir: repoDir },
    );
    const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
    if (!main) throw new Error(WIKI_MODEL_ERROR.backupMainMissing);
    const source = await loadCommit(repoDir, main, input.workspaceId);
    validateWikiPages(source.pages);
    const result = await publishPagesAsRestoration({
      workspaceRoot: input.workspaceRoot,
      workspaceId: input.workspaceId,
      pages: source.pages,
      reason: `restore backup ${path.basename(input.bundle)}`,
      restorationOf: main,
    });
    return { sourceCommit: result.sourceCommit, safetyBackup };
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

export async function listGitWikiHistory(input: {
  workspaceRoot: string;
  workspaceId: string;
  cursor?: string;
  limit?: number;
}): Promise<{ entries: WikiHistoryEntry[]; nextCursor?: string }> {
  await ensureGitWikiStorage(input);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const offset = input.cursor && /^(?:0|[1-9]\d*)$/.test(input.cursor) ? Number(input.cursor) : 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(WIKI_MODEL_ERROR.historyCursorInvalid);
  }
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 20)));
  const result = await runWikiGit([
    'log', '--first-parent', `--skip=${offset}`, `--max-count=${limit + 1}`,
    '--format=%H%x1f%cI%x1f%B%x1e', WIKI_MAIN_REF,
  ], { gitDir: repoDir });
  const records = result.stdout.split('\x1e').map((value) => value.trim()).filter(Boolean);
  const entries: WikiHistoryEntry[] = [];
  for (const record of records.slice(0, limit)) {
    const [sourceCommit, committedAt, ...messageParts] = record.split('\x1f');
    if (!sourceCommit || !committedAt) continue;
    const message = messageParts.join('\x1f').trim();
    const actor = /^A5-Wiki-Actor:\s*(\S+)\s*$/m.exec(message)?.[1];
    const transactionId = /^A5-Wiki-Transaction:\s*(\S+)\s*$/m.exec(message)?.[1]
      ?? `baseline-${sourceCommit.slice(0, 12)}`;
    const reason = /^A5-Wiki-Reason:\s*(.+)\s*$/m.exec(message)?.[1];
    const restorationOf = /^A5-Wiki-Restoration-Of:\s*(\S+)\s*$/m.exec(message)?.[1];
    const changed = await runWikiGit(
      [
        'diff-tree', '--root', '-m', '--first-parent', '--no-commit-id',
        '--name-only', '-r', sourceCommit, '--', 'pages',
      ],
      { gitDir: repoDir },
    );
    entries.push({
      source_commit: sourceCommit,
      transaction_id: transactionId,
      actor: actor === 'gui' || actor === 'interactive_agent' || actor === 'maintenance'
        || actor === 'migration' || actor === 'restoration' ? actor : 'migration',
      committed_at: committedAt,
      summary: message.split(/\r?\n/, 1)[0] ?? 'Workspace Wiki update',
      changed_page_ids: changed.stdout.split(/\r?\n/)
        .filter((file) => /^pages\/[^/]+\.md$/u.test(file))
        .map((file) => path.basename(file, '.md')),
      ...(reason ? { reason } : {}),
      ...(restorationOf ? { restoration_of: restorationOf } : {}),
    });
  }
  return { entries, ...(records.length > limit ? { nextCursor: String(offset + limit) } : {}) };
}

export async function changedPageIdsForGitWikiVersion(input: {
  workspaceRoot: string;
  workspaceId: string;
  sourceCommit: string;
}): Promise<string[]> {
  await ensureGitWikiStorage(input);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (
    !main ||
    !(await isGitFirstParentAncestor(repoDir, input.sourceCommit, main))
  ) {
    return [];
  }
  const changed = await runWikiGit(
    [
      'diff-tree',
      '--root',
      '-m',
      '--first-parent',
      '--no-commit-id',
      '--name-only',
      '-r',
      input.sourceCommit,
      '--',
      'pages',
    ],
    { gitDir: repoDir },
  );
  return changed.stdout.split(/\r?\n/)
    .filter((file) => /^pages\/[^/]+\.md$/u.test(file))
    .map((file) => path.basename(file, '.md'));
}

export async function diffGitWikiHistory(input: {
  workspaceRoot: string;
  workspaceId: string;
  fromCommit: string;
  toCommit: string;
}): Promise<string> {
  await ensureGitWikiStorage(input);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (!main || !(await isGitFirstParentAncestor(repoDir, input.fromCommit, main))
    || !(await isGitFirstParentAncestor(repoDir, input.toCommit, main))) {
    throw new Error(WIKI_MODEL_ERROR.historyVersionNotCanonical);
  }
  const result = await runWikiGit([
    'diff', '--no-ext-diff', '--unified=3', input.fromCommit, input.toCommit,
    '--', 'wiki-format.json', 'pages',
  ], { gitDir: repoDir });
  return result.stdout;
}

export async function restoreGitWikiHistory(input: {
  workspaceRoot: string;
  workspaceId: string;
  sourceCommit: string;
  reason: string;
}): Promise<FinishGitWikiTransactionResult> {
  await ensureGitWikiStorage(input);
  const repoDir = wikiGitRepoPath(input.workspaceRoot);
  const main = await resolveGitRef(repoDir, WIKI_MAIN_REF);
  if (!main || !(await isGitFirstParentAncestor(repoDir, input.sourceCommit, main))) {
    throw new Error(WIKI_MODEL_ERROR.restorationVersionNotCanonical);
  }
  const historical = await loadCommit(repoDir, input.sourceCommit, input.workspaceId);
  validateWikiPages(historical.pages);
  return publishPagesAsRestoration({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    pages: historical.pages,
    reason: `${input.reason}; restored ${input.sourceCommit}`,
    restorationOf: input.sourceCommit,
  });
}

export async function legacyRunToGitWorktree(input: {
  workspaceRoot: string;
  workspaceId: string;
  transactionId: string;
  job: WikiRunFile['job'];
  actor?: WikiTransactionActor;
  baseSourceCommit?: string;
}): Promise<{ staging: string; run: WikiRunFile }> {
  const transaction = await beginGitWikiTransaction({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    transactionId: input.transactionId,
    actor: input.actor ?? 'maintenance',
    reason: input.job.trigger,
    ...(input.baseSourceCommit ? { baseSourceCommit: input.baseSourceCommit } : {}),
  });
  const run: WikiRunFile = {
    version: 1,
    job: input.job,
    workspace_id: input.workspaceId,
    base_main: transaction.base_main,
    base_published: transaction.base_published,
    observed_sources: [],
    issued_refs: {},
    started_at: transaction.started_at,
  };
  return { staging: transaction.worktree_path, run };
}
