import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import MiniSearch from 'minisearch';
import { assertPathWithoutSymlink } from './paths.js';

export interface WikiMemorySearchHit {
  path: string;
  score: number;
  name?: string;
}

interface SearchIndexEntry {
  index: MiniSearch;
  treeFingerprint: string;
}

interface MemoryTreeSnapshot {
  files: string[];
  fingerprint: string;
}

const indexCache = new Map<string, SearchIndexEntry>();

/**
 * The Wiki source reader owns this read-only index. It deliberately reads the
 * canonical markdown tree instead of importing or calling the Memory plugin.
  */
export async function listMemoryMarkdownFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  try {
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return files;
  } catch {
    return files;
  }

  async function visit(dir: string): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        files.push(rel);
      }
    }
  }

  await visit(root);
  return files.sort();
}

async function snapshotMemoryTree(root: string): Promise<MemoryTreeSnapshot> {
  const files = await listMemoryMarkdownFiles(root);
  const parts: string[] = [];
  for (const rel of files) {
    try {
      const stat = await fs.lstat(path.join(root, rel));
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

function tokenizeText(text: string): string[] {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]+`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_~>|]/g, ' ');
  const tokens: string[] = [];
  const words = cleaned.match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const raw of words) {
    const word = raw.toLocaleLowerCase();
    if (/[\u3400-\u4dbf\u4e00-\u9fff]/u.test(word)) {
      tokens.push(...word);
    } else if (word.length > 1) {
      tokens.push(word);
    }
  }
  return tokens;
}

function frontmatter(content: string): { name?: string; description?: string } {
  if (!content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end < 0) return {};
  const result: { name?: string; description?: string } = {};
  const unquote = (value: string): string =>
    value.trim().replace(/^["']|["']$/g, '');
  for (const line of content.slice(4, end).split('\n')) {
    const name = line.trim().match(/^name:\s*(.+)/)?.[1];
    if (name) {
      result.name = unquote(name);
      continue;
    }
    const description = line.trim().match(/^description:\s*(.+)/)?.[1];
    if (description) result.description = unquote(description);
  }
  return result;
}

function bodyWithoutFrontmatter(content: string): string {
  if (!content.startsWith('---')) return content;
  const end = content.indexOf('\n---', 3);
  return end < 0 ? content : content.slice(end + 4).trim();
}

async function buildIndex(root: string): Promise<MiniSearch> {
  const before = await snapshotMemoryTree(root);
  const cached = indexCache.get(root);
  if (cached?.treeFingerprint === before.fingerprint) return cached.index;

  const index = new MiniSearch({
    fields: ['name', 'description', 'body'],
    storeFields: ['name'],
    idField: 'path',
    tokenize: tokenizeText,
    searchOptions: {
      boost: { name: 2, description: 1.5 },
    },
  });
  const documents: Array<{
    path: string;
    name: string;
    description: string;
    body: string;
  }> = [];
  for (const rel of before.files) {
    try {
      const file = await assertPathWithoutSymlink(root, path.join(root, rel));
      if (!(await fs.lstat(file)).isFile()) continue;
      const content = await fs.readFile(file, 'utf8');
      const metadata = frontmatter(content);
      documents.push({
        path: rel,
        name: metadata.name ?? path.posix.basename(rel, '.md'),
        description: metadata.description ?? '',
        body: bodyWithoutFrontmatter(content),
      });
    } catch {
      // A disappearing or unreadable memory is omitted from this point-in-time index.
    }
  }
  index.addAll(documents);

  const after = await snapshotMemoryTree(root);
  if (before.fingerprint === after.fingerprint) {
    indexCache.set(root, { index, treeFingerprint: after.fingerprint });
  }
  return index;
}

export async function searchMemoryRoot(
  root: string,
  query: string,
  limit: number,
): Promise<WikiMemorySearchHit[]> {
  if (!query.trim() || limit <= 0) return [];
  const index = await buildIndex(root);
  return index.search(query, { prefix: true, fuzzy: 0.2 })
    .slice(0, limit)
    .map((hit) => ({
      path: String(hit.id),
      score: hit.score,
      ...(typeof hit.name === 'string' && hit.name ? { name: hit.name } : {}),
    }));
}
