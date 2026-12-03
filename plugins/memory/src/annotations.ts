import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { Annotations } from '@a5/sdk';
import { memoryIdentityForRead } from '@a5/sdk/runtime';
import { parseFrontmatter } from './frontmatter.js';
import {
  lstatPathWithoutSymlinks,
  sameFileIdentity,
} from './path-safety.js';
import { safeJoin, type Scope } from './paths.js';

export const MEMORY_ANNOTATION_NAMESPACE = 'a5.memory/v1';

export interface MemoryIdentity {
  scope: Scope;
  path: string;
  contentDigest: string;
  memoryId?: string;
}

export interface MemorySnapshot extends MemoryIdentity {
  content: string;
  name: string;
  description?: string;
}

export function canonicalMemoryPath(relativePath: string): string {
  if (typeof relativePath !== 'string') {
    throw new Error('memory: path must be a string');
  }
  const posixInput = relativePath.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (
    relativePath.length === 0 ||
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    posixInput.split('/').includes('..')
  ) {
    throw new Error(`memory: invalid relative path — ${relativePath}`);
  }
  const normalized = path.posix.normalize(posixInput);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    throw new Error(`memory: path escapes memory root — ${relativePath}`);
  }
  return normalized;
}

export function memoryContentDigest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function memoryAnnotations(
  memories: MemoryIdentity[],
): Annotations {
  return {
    [MEMORY_ANNOTATION_NAMESPACE]: {
      memories: memories.map((memory) => ({
        scope: memory.scope,
        path: canonicalMemoryPath(memory.path),
        contentDigest: memory.contentDigest,
        ...(memory.memoryId ? { memoryId: memory.memoryId } : {}),
      })),
    },
  };
}

export async function readMemorySnapshot(
  root: string,
  scope: Scope,
  relativePath: string,
  options: { resolveIdentity?: boolean } = {},
): Promise<MemorySnapshot> {
  const canonicalPath = canonicalMemoryPath(relativePath);
  const full = safeJoin(root, canonicalPath);
  const pathStat = await lstatPathWithoutSymlinks(root, full);
  if (!pathStat.isFile()) {
    throw new Error(`memory: path is not a file — ${canonicalPath}`);
  }
  const handle = await fs.open(full, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    const identitiesMatch =
      pathStat.ino === 0 ||
      stat.ino === 0 ||
      sameFileIdentity(pathStat, stat);
    if (!stat.isFile() || !identitiesMatch) {
      throw new Error(`memory: file changed while opening — ${canonicalPath}`);
    }
    const bytes = await handle.readFile();
    // Preserve memory_read's historical tolerant UTF-8 behavior: malformed
    // byte sequences render with U+FFFD instead of turning an explicit read
    // into an error. The digest still covers the exact raw bytes.
    const content = bytes.toString('utf8');
    const frontmatter = parseFrontmatter(content);
    const contentDigest = memoryContentDigest(bytes);
    const memoryId = options.resolveIdentity === false ? undefined : await memoryIdentityForRead(root, canonicalPath, contentDigest);
    return {
      scope,
      path: canonicalPath,
      contentDigest,
      ...(memoryId ? { memoryId } : {}),
      content,
      name: frontmatter?.name ?? path.posix.basename(canonicalPath, '.md'),
      ...(frontmatter?.description !== undefined
        ? { description: frontmatter.description }
        : {}),
    };
  } finally {
    await handle.close();
  }
}

export function parseMemoryAnnotations(
  value: unknown,
): MemoryIdentity[] {
  if (!isPlainRecord(value)) return [];
  const namespace = value[MEMORY_ANNOTATION_NAMESPACE];
  if (!isPlainRecord(namespace) || !Array.isArray(namespace['memories'])) {
    return [];
  }
  const out: MemoryIdentity[] = [];
  for (const entry of namespace['memories']) {
    if (!isPlainRecord(entry)) return [];
    const scope = entry['scope'];
    const relativePath = entry['path'];
    const contentDigest = entry['contentDigest'];
    if (
      (scope !== 'workspace' && scope !== 'user') ||
      typeof relativePath !== 'string' ||
      typeof contentDigest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(contentDigest)
    ) {
      return [];
    }
    try {
      out.push({
        scope,
        path: canonicalMemoryPath(relativePath),
        contentDigest,
        ...(typeof entry['memoryId'] === 'string' ? { memoryId: entry['memoryId'] } : {}),
      });
    } catch {
      // Persisted histories are untrusted/legacy input. Ignore bad entries.
      return [];
    }
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
