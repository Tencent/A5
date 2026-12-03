import {
  memoryOverviewStatus,
  memoryBudgetError,
  MEMORY_STALE_OVERVIEW,
  adoptMemoryBeforeMutation,
  moveMemoryLifecycle,
  memoryLifecycleSnapshot,
  readArchivedMemory,
  readArchivedMemories,
  restoreMemory,
  setMemoryRetention,
  memoryDigest,
  getSessionMeta,
} from '@a5/sdk/runtime';
import {
  MEMORY_LIFECYCLE_TOOL,
  MEMORY_LIFECYCLE_INVALID,
  MEMORY_COMPACTION_REASON,
  MEMORY_COMPACTION_READ_ONLY,
} from './prompts.js';
// Memory plugin tool definitions.

import * as path from 'node:path';
import { constants as fsConstants, promises as fs, type Stats } from 'node:fs';
import { TextDecoder } from 'node:util';
import { annotated, type ToolCallContext } from '@a5/sdk';
import { defineTool } from '@a5/sdk/runtime';
import {
  buildMemoryEditMultipleMatchesError,
  MEMORY_DELETE_MD_ONLY,
  MEMORY_DELETE_TOOL,
  MEMORY_EDIT_EMPTY_OLD_STRING,
  MEMORY_EDIT_IDENTICAL_STRINGS,
  MEMORY_EDIT_INVALID_ARGUMENTS,
  MEMORY_EDIT_INVALID_UTF8,
  MEMORY_EDIT_MD_ONLY,
  MEMORY_EDIT_NO_MATCH,
  MEMORY_EDIT_SOURCE_NOT_FILE,
  MEMORY_EDIT_STALE_TARGET,
  MEMORY_EDIT_TOOL,
  MEMORY_LIST_TOOL,
  MEMORY_MOVE_DESTINATION_EXISTS,
  MEMORY_MOVE_MD_ONLY,
  MEMORY_MOVE_SAME_PATH,
  MEMORY_MOVE_SOURCE_NOT_FILE,
  MEMORY_MOVE_TOOL,
  MEMORY_MOVE_UNDERSTANDING_FORBIDDEN,
  MEMORY_READ_TOOL,
  MEMORY_SEARCH_TOOL,
  MEMORY_WRITE_TOOL,
  MEMORY_WRITE_MD_ONLY,
} from './prompts.js';
import { resolveRoot, safeJoin, listMarkdownTree, type Scope } from './paths.js';
import { invalidateIndex, searchMemoryRoot } from './search.js';
import { withMemoryMutationLock } from './mutation-lock.js';
import { recordCommittedExtractionChange } from './activity.js';
import {
  ensureParentDirectoriesWithoutSymlinks,
  lstatPathWithoutSymlinks,
  lstatPathWithoutSymlinksIfPresent,
  sameFileIdentity,
} from './path-safety.js';
import {
  canonicalMemoryPath,
  memoryAnnotations,
  readMemorySnapshot,
} from './annotations.js';

// ── types ────────────────────────────────────────────────────────────────

interface ReadArgs { scope: Scope; path: string; }
interface EditArgs {
  scope: Scope;
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}
interface WriteArgs { scope: Scope; path: string; content: string; }
interface MoveArgs { scope: Scope; from_path: string; to_path: string; }
interface DeleteArgs { scope: Scope; path: string; }
interface ListArgs { scope: Scope; dir?: string; }
interface SearchArgs { scope: Scope; query: string; limit?: number; }

interface ReadResult { scope: Scope; path: string; content: string; }
interface EditResult {
  scope: Scope;
  path: string;
  replacements: number;
  bytes: number;
  written_to: string;
}
interface WriteResult { scope: Scope; path: string; bytes: number; written_to: string; changed: boolean; }
interface MoveResult {
  scope: Scope;
  from_path: string;
  to_path: string;
  moved_from: string;
  moved_to: string;
}
interface DeleteResult { scope: Scope; path: string; deleted_from: string; }
interface ListResult { scope: Scope; files: string[]; }
interface SearchResult {
  scope: Scope;
  query: string;
  results: Array<{ path: string; score: number; name?: string }>;
}

// Per-call monotonic suffix for atomic-write temp files. Made tool
// dispatch concurrent, so two `memory_write` to the SAME path in one turn can
// now overlap; a temp name keyed only by path+pid would have both calls share
// one `<full>.<pid>.tmp` → clobbered content + an ENOENT on the second rename.
// `pid`+`seq` makes every in-flight temp distinct (pid disambiguates across
// pluginHost processes sharing a user-scope root, seq within this process).
// `seq++` is a single synchronous op, so concurrent writers never collide.
let writeSeq = 0;
const memoryUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface ExistingMemoryFile {
  bytes: Buffer;
  stat: Stats;
}

interface MemoryAtomicWriteOptions {
  abort?: AbortSignal;
  log: ToolCallContext['log'];
  scope: Scope;
  path: string;
  expected?: ExistingMemoryFile;
}

function serializeMemoryLogError(
  error: unknown,
  remainingCauseDepth = 3,
): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: String(error) };
  const code = (error as NodeJS.ErrnoException).code;
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(error.stack ? { stack: error.stack } : {}),
    ...(remainingCauseDepth > 0 && error.cause !== undefined
      ? {
          cause: serializeMemoryLogError(error.cause, remainingCauseDepth - 1),
        }
      : {}),
  };
}

function decodeMemoryText(bytes: Buffer): string {
  if (bytes.includes(0)) throw new Error(MEMORY_EDIT_INVALID_UTF8);
  try {
    return memoryUtf8Decoder.decode(bytes);
  } catch {
    throw new Error(MEMORY_EDIT_INVALID_UTF8);
  }
}

function encodeMemoryEditText(content: string): Buffer {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.includes(0) || bytes.toString('utf8') !== content) {
    throw new Error(MEMORY_EDIT_INVALID_UTF8);
  }
  return bytes;
}

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let cursor = 0;
  while (true) {
    const index = content.indexOf(needle, cursor);
    if (index === -1) return count;
    count += 1;
    cursor = index + needle.length;
  }
}

function replaceExact(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  let cursor = 0;
  let result = '';
  while (true) {
    const index = content.indexOf(oldString, cursor);
    if (index === -1) return result + content.slice(cursor);
    result += content.slice(cursor, index) + newString;
    cursor = index + oldString.length;
    if (!replaceAll) return result + content.slice(cursor);
  }
}

async function assertMemoryTargetUnchanged(
  root: string,
  full: string,
  expected: ExistingMemoryFile,
): Promise<void> {
  const current = await readMemoryFileForEdit(root, full, MEMORY_EDIT_STALE_TARGET);
  const identitiesMatch =
    expected.stat.ino === 0 ||
    current.stat.ino === 0 ||
    sameFileIdentity(expected.stat, current.stat);
  if (
    !identitiesMatch ||
    (current.stat.mode & 0o7777) !== (expected.stat.mode & 0o7777) ||
    !current.bytes.equals(expected.bytes)
  ) {
    throw new Error(MEMORY_EDIT_STALE_TARGET);
  }
}

async function readMemoryFileForEdit(
  root: string,
  full: string,
  unavailableError: string,
): Promise<ExistingMemoryFile> {
  const pathStat = await lstatPathWithoutSymlinksIfPresent(root, full);
  if (!pathStat?.isFile()) throw new Error(unavailableError);

  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(full, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') throw new Error(unavailableError);
    throw error;
  }
  try {
    const stat = await handle.stat();
    const identitiesMatch =
      pathStat.ino === 0 ||
      stat.ino === 0 ||
      sameFileIdentity(pathStat, stat);
    if (!stat.isFile() || !identitiesMatch) throw new Error(unavailableError);
    return { bytes: await handle.readFile(), stat };
  } finally {
    await handle.close();
  }
}

/** Publish one memory file atomically. The caller owns the root mutation lock. */
async function writeMemoryFileAtomic(
  root: string,
  full: string,
  content: string | Buffer,
  options: MemoryAtomicWriteOptions,
): Promise<number> {
  options.abort?.throwIfAborted();
  if (await aliasesUnderstandingFile(root, full)) {
    const status = memoryOverviewStatus(content.toString());
    if (status.overLimit) throw new Error(memoryBudgetError(status.tokens, status.limit));
  }
  await adoptMemoryBeforeMutation(root, Date.now(), path.relative(root, full));
  await ensureParentDirectoriesWithoutSymlinks(root, full);
  await lstatPathWithoutSymlinksIfPresent(root, full);
  options.abort?.throwIfAborted();
  const tmp = `${full}.${process.pid}.${writeSeq++}.tmp`;
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  try {
    await fs.writeFile(tmp, bytes, { flag: 'wx' });
    const handle = await fs.open(tmp, 'r+');
    try {
      if (options.expected) await handle.chmod(options.expected.stat.mode & 0o7777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // External writers do not honor the Memory lock, so edit rechecks the
    // source immediately before the only path-replacing step.
    await ensureParentDirectoriesWithoutSymlinks(root, full);
    if (options.expected) await assertMemoryTargetUnchanged(root, full, options.expected);
    options.abort?.throwIfAborted();
    await fs.rename(tmp, full);
  } catch (err) {
    try {
      await fs.unlink(tmp);
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        options.log('warn', 'Memory atomic-write temporary-file cleanup failed', {
          event: 'memory.atomic_write.cleanup_failed',
          scope: options.scope,
          path: options.path,
          temp_path: path.relative(root, tmp),
          error: serializeMemoryLogError(cleanupError),
          primary_error: serializeMemoryLogError(err),
        });
      }
    }
    throw err;
  }
  await adoptMemoryBeforeMutation(root, Date.now(), path.relative(root, full));
  return bytes.length;
}

/**
 * Remove directories left empty by a move, stopping at the memory root or at
 * the first non-empty directory. Empty directories are not part of the
 * markdown tree, so cleanup failure must not turn a successful file move into
 * a failed tool call.
 */
async function pruneEmptySourceDirs(root: string, startDir: string): Promise<void> {
  let current = startDir;
  while (current !== root && current.startsWith(root + path.sep)) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

async function aliasesUnderstandingFile(
  root: string,
  full: string,
  stat?: Stats | null,
): Promise<boolean> {
  if (path.relative(root, full).toLowerCase() === 'memory.md') return true;
  const understanding = path.join(root, 'MEMORY.md');
  const understandingStat = await lstatPathWithoutSymlinksIfPresent(root, understanding);
  const candidateStat =
    stat === undefined
      ? await lstatPathWithoutSymlinksIfPresent(root, full)
      : stat;
  return Boolean(
    understandingStat &&
    candidateStat &&
    sameFileIdentity(understandingStat, candidateStat),
  );
}

const overviewReads = new Map<string, string>();
export function releaseOverviewReads(sessionId: string): void {
  for (const key of overviewReads.keys()) if (key.startsWith(`${sessionId}:`)) overviewReads.delete(key);
}
async function guardCompactionOverview(root: string, full: string, ctx: ToolCallContext): Promise<void> {
  if (!await aliasesUnderstandingFile(root, full)) return;
  const session = await getSessionMeta(ctx.workspace_id, ctx.session_id);
  if (session?.spawner?.reason?.startsWith(MEMORY_COMPACTION_REASON)) throw new Error(MEMORY_COMPACTION_READ_ONLY);
}
function overviewKey(root: string, ctx: ToolCallContext): string { return `${ctx.session_id}:${root}`; }

// ── tool definitions ─────────────────────────────────────────────────────

export const memoryRead = defineTool<ReadArgs, ReadResult>({
  name: 'memory_read',
  ...MEMORY_READ_TOOL,
  handler: async ({ scope, path: rel }, ctx) => {
    const root = await resolveRoot(scope, ctx);
    const canonicalPath = canonicalMemoryPath(rel);
    const snapshot = await readMemorySnapshot(root, scope, canonicalPath);
    if (canonicalPath.toLowerCase() === 'memory.md') overviewReads.set(overviewKey(root, ctx), snapshot.contentDigest);
    const content: ReadResult = {
      scope,
      path: canonicalPath,
      content: snapshot.content,
    };
    return annotated(content, memoryAnnotations([snapshot]));
  },
});

export const memoryEdit = defineTool<EditArgs, EditResult>({
  name: 'memory_edit',
  ...MEMORY_EDIT_TOOL,
  handler: async ({ scope, path: rel, old_string, new_string, replace_all }, ctx) => {
    if (
      (scope !== 'workspace' && scope !== 'user') ||
      typeof rel !== 'string' ||
      typeof old_string !== 'string' ||
      typeof new_string !== 'string' ||
      (replace_all !== undefined && typeof replace_all !== 'boolean')
    ) {
      throw new Error(MEMORY_EDIT_INVALID_ARGUMENTS);
    }
    const root = await resolveRoot(scope, ctx);
    const full = safeJoin(root, rel);
    if (!full.endsWith('.md')) throw new Error(MEMORY_EDIT_MD_ONLY);
    if (old_string.length === 0) throw new Error(MEMORY_EDIT_EMPTY_OLD_STRING);
    if (old_string === new_string) throw new Error(MEMORY_EDIT_IDENTICAL_STRINGS);

    await guardCompactionOverview(root, full, ctx);
    return withMemoryMutationLock(root, async () => {
      const source = await readMemoryFileForEdit(root, full, MEMORY_EDIT_SOURCE_NOT_FILE);
      if (await aliasesUnderstandingFile(root, full) && overviewReads.get(overviewKey(root, ctx)) !== memoryDigest(source.bytes)) throw new Error(MEMORY_STALE_OVERVIEW);
      const content = decodeMemoryText(source.bytes);
      const occurrences = countOccurrences(content, old_string);
      if (occurrences === 0) throw new Error(MEMORY_EDIT_NO_MATCH);
      if (occurrences > 1 && replace_all !== true) {
        throw new Error(buildMemoryEditMultipleMatchesError(occurrences));
      }

      const replacements = replace_all === true ? occurrences : 1;
      const next = encodeMemoryEditText(replaceExact(
        content,
        old_string,
        new_string,
        replace_all === true,
      ));
      const bytes = await writeMemoryFileAtomic(root, full, next, {
        abort: ctx.abort,
        log: ctx.log,
        scope,
        path: rel,
        expected: {
          bytes: source.bytes,
          stat: source.stat,
        },
      });
      await recordCommittedExtractionChange(ctx, 'memory_edit', { scope, path: rel }, root);
      if (await aliasesUnderstandingFile(root, full)) overviewReads.set(overviewKey(root, ctx), memoryDigest(next));
      invalidateIndex(root);
      return {
        scope,
        path: rel,
        replacements,
        bytes,
        written_to: full,
      };
    }, ctx.abort);
  },
});

export const memoryWrite = defineTool<WriteArgs, WriteResult>({
  name: 'memory_write',
  ...MEMORY_WRITE_TOOL,
  handler: async ({ scope, path: rel, content }, ctx) => {
    const root = await resolveRoot(scope, ctx);
    const full = safeJoin(root, rel);
    if (!full.endsWith('.md')) {
      throw new Error(MEMORY_WRITE_MD_ONLY);
    }
    await guardCompactionOverview(root, full, ctx);
    return withMemoryMutationLock(root, async () => {
      const overview = await aliasesUnderstandingFile(root, full);
      let expected: ExistingMemoryFile | undefined;
      const existing = await lstatPathWithoutSymlinksIfPresent(root, full);
      if (existing) {
        const current = await readMemoryFileForEdit(root, full, MEMORY_EDIT_SOURCE_NOT_FILE);
        if (overview) {
          expected = current;
          if (overviewReads.get(overviewKey(root, ctx)) !== memoryDigest(current.bytes)) throw new Error(MEMORY_STALE_OVERVIEW);
        }
        if (current.bytes.equals(Buffer.from(content, 'utf8'))) {
          return { scope, path: rel, written_to: full, bytes: current.bytes.length, changed: false };
        }
      }
      const bytes = await writeMemoryFileAtomic(root, full, content, {
        abort: ctx.abort,
        expected,
        log: ctx.log,
        scope,
        path: rel,
      });
      await recordCommittedExtractionChange(ctx, 'memory_write', { scope, path: rel }, root);
      if (await aliasesUnderstandingFile(root, full)) overviewReads.set(overviewKey(root, ctx), memoryDigest(content));
      invalidateIndex(root);
      return {
        scope,
        path: rel,
        written_to: full,
        changed: true,
        bytes,
      };
    }, ctx.abort);
  },
});

export const memoryMove = defineTool<MoveArgs, MoveResult>({
  name: 'memory_move',
  ...MEMORY_MOVE_TOOL,
  handler: async ({ scope, from_path: fromPath, to_path: toPath }, ctx) => {
    const root = await resolveRoot(scope, ctx);
    const fullFrom = safeJoin(root, fromPath);
    const fullTo = safeJoin(root, toPath);

    return withMemoryMutationLock(root, async () => {
      if (!fullFrom.endsWith('.md') || !fullTo.endsWith('.md')) {
        throw new Error(MEMORY_MOVE_MD_ONLY);
      }
      if (fullFrom === fullTo) {
        throw new Error(MEMORY_MOVE_SAME_PATH);
      }
      // Do the lexical/case-folded root protection before any destination
      // directory creation, so a rejected MEMORY.md move has no side effects.
      if (
        path.relative(root, fullFrom).toLowerCase() === 'memory.md' ||
        path.relative(root, fullTo).toLowerCase() === 'memory.md'
      ) {
        throw new Error(MEMORY_MOVE_UNDERSTANDING_FORBIDDEN);
      }

      const sourceStat = await lstatPathWithoutSymlinks(root, fullFrom);
      if (!sourceStat.isFile()) {
        throw new Error(MEMORY_MOVE_SOURCE_NOT_FILE);
      }

      const destinationStat = await lstatPathWithoutSymlinksIfPresent(root, fullTo);
      if (
        await aliasesUnderstandingFile(root, fullFrom, sourceStat) ||
        await aliasesUnderstandingFile(root, fullTo, destinationStat)
      ) {
        throw new Error(MEMORY_MOVE_UNDERSTANDING_FORBIDDEN);
      }

      await ensureParentDirectoriesWithoutSymlinks(root, fullTo);
      ctx.abort?.throwIfAborted();
      await moveMemoryLifecycle(root, fromPath, toPath, ctx.abort);
      await recordCommittedExtractionChange(ctx, 'memory_move', { scope, from_path: fromPath, to_path: toPath }, root);
      await pruneEmptySourceDirs(root, path.dirname(fullFrom));
      invalidateIndex(root);

      return {
        scope,
        from_path: fromPath,
        to_path: toPath,
        moved_from: fullFrom,
        moved_to: fullTo,
      };
    }, ctx.abort);
  },
});

export const memoryDelete = defineTool<DeleteArgs, DeleteResult>({
  name: 'memory_delete',
  ...MEMORY_DELETE_TOOL,
  handler: async ({ scope, path: rel }, ctx) => {
    const root = await resolveRoot(scope, ctx);
    const full = safeJoin(root, rel);
    if (!full.endsWith('.md')) {
      throw new Error(MEMORY_DELETE_MD_ONLY);
    }
    return withMemoryMutationLock(root, async () => {
      await guardCompactionOverview(root, full, ctx);
      await lstatPathWithoutSymlinks(root, full);
      await adoptMemoryBeforeMutation(root, Date.now(), path.relative(root, full));
      ctx.abort?.throwIfAborted();
      await fs.unlink(full);
      await adoptMemoryBeforeMutation(root, Date.now(), path.relative(root, full));
      await recordCommittedExtractionChange(ctx, 'memory_delete', { scope, path: rel }, root);
      invalidateIndex(root);
      return { scope, path: rel, deleted_from: full };
    }, ctx.abort);
  },
});

export const memoryList = defineTool<ListArgs, ListResult>({
  name: 'memory_list',
  ...MEMORY_LIST_TOOL,
  handler: async ({ scope, dir = '' }, ctx) => {
    const root = await resolveRoot(scope, ctx);
    const startDir = safeJoin(root, dir);
    await lstatPathWithoutSymlinksIfPresent(root, startDir);
    const files = await listMarkdownTree(root, startDir);
    return { scope, files };
  },
});

export const memorySearch = defineTool<SearchArgs, SearchResult>({
  name: 'memory_search',
  ...MEMORY_SEARCH_TOOL,
  handler: async ({ scope, query, limit = 10 }, ctx) => {
    const root = await resolveRoot(scope, ctx);
    await lstatPathWithoutSymlinksIfPresent(root, root);
    const hits = await searchMemoryRoot(root, query, limit);
    const results = hits.map((hit) => ({
      path: hit.path,
      score: Math.round(hit.score * 1000) / 1000,
      name: hit.name,
    }));
    return { scope, query, results };
  },
});

export const memoryLifecycle = defineTool<{
  scope: Scope; action: 'list' | 'search' | 'read' | 'restore' | 'expire';
  id?: string; path?: string; query?: string; expires_at?: string | null;
}, unknown>({
  name: 'memory_lifecycle',
  ...MEMORY_LIFECYCLE_TOOL,
  handler: async (args, ctx) => {
    const root = await resolveRoot(args.scope, ctx);
    if (args.action === 'list' || args.action === 'search') {
      const query = args.query?.trim().toLowerCase() ?? '';
      if (args.action === 'search' && !query) throw new Error(MEMORY_LIFECYCLE_INVALID);
      const now = Date.now();
      const records = args.action === 'search'
        ? (await readArchivedMemories(root))
          .filter(({ record, content }) => `${record.path}\n${content}`.toLowerCase().includes(query))
          .map(({ record }) => record)
        : (await memoryLifecycleSnapshot(root)).filter(record => record.state === 'archived' ||
          (!record.protected && record.expires_at !== undefined && now >= record.expires_at));
      const results = records.map(record => ({
        id: record.id, path: record.path, state: record.state, archived_at: record.archived_at,
        reason: record.state === 'active' ? 'expired' : record.archive_reason,
      }));
      return { scope: args.scope, results };
    }
    if (args.action === 'read' && args.id) return readArchivedMemory(root, args.id);
    if (args.action === 'restore' && args.id) {
      const restored = await restoreMemory(root, args.id, args.path);
      invalidateIndex(root);
      return { scope: args.scope, path: restored, restored: true };
    }
    if (args.action === 'expire' && args.path && args.expires_at !== undefined) {
      const expires = args.expires_at === null ? null : Date.parse(args.expires_at);
      if (expires !== null && !Number.isFinite(expires)) throw new Error(MEMORY_LIFECYCLE_INVALID);
      await setMemoryRetention(root, args.path, { expires_at: expires }, false);
      return { scope: args.scope, path: args.path, expires_at: args.expires_at };
    }
    throw new Error(MEMORY_LIFECYCLE_INVALID);
  },
});
