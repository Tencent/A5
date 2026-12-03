// BM25 search index for memory files.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import MiniSearch from 'minisearch';
import { listMarkdownTree } from './paths.js';
import { parseFrontmatter } from './frontmatter.js';

// ── index cache ──────────────────────────────────────────────────────────

interface IndexEntry {
  index: MiniSearch;
  fileCount: number;
  /**
   * Metadata-only snapshot of every indexed file. User memory is shared by
   * per-workspace pluginHost processes, so another host cannot invalidate this
   * process's Map directly; comparing the disk snapshot on cache lookup keeps
   * cross-host moves/writes/deletes coherent without a daemon-global cache.
 */
  treeFingerprint: string;
}

export interface MemorySearchHit {
  path: string;
  score: number;
  name?: string;
  description?: string;
}

const indexCache = new Map<string, IndexEntry>();
// Per-root invalidation generation. Made memory tools dispatch
// concurrently, so a `memory_search` (getOrBuildIndex) can now interleave with a
// `memory_edit`/`memory_write`/`memory_move`/`memory_delete` (invalidateIndex). Without this guard, a build
// that starts before a concurrent write but finishes after it would publish a
// stale index AFTER the write's invalidate already ran — poisoning the cache
// until the next invalidate (search silently misses the just-written file).
// getOrBuildIndex captures the generation before its IO and only publishes if it
// is unchanged, so an interleaved invalidate forces a fresh rebuild next time.
const indexGen = new Map<string, number>();

export function invalidateIndex(root: string): void {
  indexCache.delete(root);
  indexGen.set(root, (indexGen.get(root) ?? 0) + 1);
}

interface MemoryTreeSnapshot {
  files: string[];
  fingerprint: string;
}

/**
 * A lightweight disk generation for the searchable tree. Path + inode +
 * size/mtime/ctime catches path-only moves (mtime is intentionally preserved),
 * atomic writes, deletes, and manual in-place edits without rereading bodies.
 */
async function snapshotSearchableTree(root: string): Promise<MemoryTreeSnapshot> {
  const files = (await listMarkdownTree(root, root))
    .filter((rel) => rel !== 'MEMORY.md');
  const parts: string[] = [];
  for (const rel of files) {
    const full = path.join(root, rel);
    try {
      const stat = await fs.lstat(full);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        parts.push(`${JSON.stringify(rel)}:not-file`);
        continue;
      }
      parts.push(
        `${JSON.stringify(rel)}:${stat.dev}:${stat.ino}:${stat.size}:` +
        `${stat.mtimeMs}:${stat.ctimeMs}`,
      );
    } catch (error) {
      parts.push(
        `${JSON.stringify(rel)}:missing:${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }
  return { files, fingerprint: parts.join('\n') };
}

// ── tokenizer ────────────────────────────────────────────────────────────

/**
 * Tokenize text for BM25 indexing/search.
 * Strips markdown formatting, splits on word boundaries, handles CJK via
 * character unigrams (no external segmenter needed).
 */
export function tokenizeText(text: string): string[] {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_~>|]/g, ' ');

  const tokens: string[] = [];
  const re = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const word = match[0].toLowerCase();
    if (/[一-鿿㐀-䶿]/.test(word)) {
      for (const ch of word) {
        if (/[一-鿿㐀-䶿]/.test(ch)) {
          tokens.push(ch);
        } else if (ch.length > 0) {
          tokens.push(ch);
        }
      }
    } else if (word.length > 1) {
      tokens.push(word);
    }
  }
  return tokens;
}

// ── helpers ──────────────────────────────────────────────────────────────

function stripFrontmatter(content: string): string {
  if (!content.startsWith('---')) return content;
  const endIdx = content.indexOf('\n---', 3);
  if (endIdx === -1) return content;
  return content.slice(endIdx + 4).trim();
}

// ── index builder ────────────────────────────────────────────────────────

/**
 * Build or retrieve a cached BM25 index for a given memory root directory.
 * Invalidated when memory files are written, moved, or deleted.
 */
export async function getOrBuildIndex(root: string): Promise<MiniSearch> {
  const genAtStart = indexGen.get(root) ?? 0;
  const before = await snapshotSearchableTree(root);
  const cached = indexCache.get(root);
  if (cached && cached.treeFingerprint === before.fingerprint) return cached.index;
  if (cached) indexCache.delete(root);

  const miniSearch = new MiniSearch({
    fields: ['name', 'description', 'body'],
    storeFields: ['name', 'description'],
    idField: 'path',
    tokenize: tokenizeText,
    searchOptions: {
      boost: { name: 2, description: 1.5 },
    },
  });

  const docs: Array<{ path: string; name: string; description: string; body: string }> = [];

  for (const rel of before.files) {
    const full = path.join(root, rel);
    try {
      const content = await fs.readFile(full, 'utf8');
      const fm = parseFrontmatter(content);
      const body = stripFrontmatter(content);
      docs.push({
        path: rel,
        name: fm?.name ?? path.basename(rel, '.md'),
        description: fm?.description ?? '',
        body,
      });
    } catch {
      // skip unreadable files
    }
  }

  miniSearch.addAll(docs);
  const after = await snapshotSearchableTree(root);
  // Publish only if neither this host nor another pluginHost changed the tree
  // while bodies were being read. This search still returns its own
  // point-in-time result; the next call rebuilds when the snapshots differ.
  if (
    (indexGen.get(root) ?? 0) === genAtStart &&
    before.fingerprint === after.fingerprint
  ) {
    indexCache.set(root, {
      index: miniSearch,
      fileCount: docs.length,
      treeFingerprint: after.fingerprint,
    });
  }
  return miniSearch;
}

export async function searchMemoryRoot(
  root: string,
  query: string,
  limit?: number,
): Promise<MemorySearchHit[]> {
  if (
    query.trim().length === 0 ||
    (limit !== undefined && limit <= 0)
  ) {
    return [];
  }
  const index = await getOrBuildIndex(root);
  const hits = index.search(query, { prefix: true, fuzzy: 0.2 }).map((hit) => ({
    path: hit.id as string,
    score: hit.score,
    name: (hit.name as string) || undefined,
    description: (hit.description as string) || undefined,
  }));
  return limit === undefined ? hits : hits.slice(0, limit);
}
