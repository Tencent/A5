// Frontmatter parsing utilities for memory files.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { listMarkdownTree } from './paths.js';

// Frontmatter fields:
//   name        — short title (required; the manifest key)
//   description — one-line relevance hint the prefetch agent + Recent memory rank against
export interface Frontmatter {
  name: string;
  description?: string;
}

export interface FrontmatterEntry {
  path: string;
  name: string;
  description?: string;
  /** File mtime in ms — used to pick the most-recently-updated memories for the prompt. */
  mtime: number;
}

/**
 * Parse YAML frontmatter from a markdown file's content.
 * Returns null if there is no frontmatter block or no `name` field.
 */
export function parseFrontmatter(content: string): Frontmatter | null {
  if (!content.startsWith('---')) return null;
  const endIdx = content.indexOf('\n---', 3);
  if (endIdx === -1) return null;
  const block = content.slice(4, endIdx);

  let name = '';
  let description: string | undefined;

  const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, '');
  for (const line of block.split('\n')) {
    const trimmed = line.trim();
    const nameMatch = trimmed.match(/^name:\s*(.+)/);
    if (nameMatch?.[1]) { name = unquote(nameMatch[1]); continue; }
    const descMatch = trimmed.match(/^description:\s*(.+)/);
    if (descMatch?.[1]) { description = unquote(descMatch[1]); continue; }
  }

  if (!name) return null;
  return { name, description };
}

/**
 * Scan all.md files in a memory directory and extract frontmatter summaries.
 */
export async function gatherFrontmatterSummaries(memRoot: string): Promise<FrontmatterEntry[]> {
  const entries: FrontmatterEntry[] = [];
  const files = await listMarkdownTree(memRoot, memRoot);
  for (const rel of files) {
    if (rel === 'MEMORY.md') continue;
    const full = path.join(memRoot, rel);
    try {
      const handle = await fs.open(full, 'r');
      try {
        const buf = Buffer.alloc(500);
        const { bytesRead } = await handle.read(buf, 0, 500, 0);
        const head = buf.toString('utf8', 0, bytesRead);
        const fm = parseFrontmatter(head);
        if (fm) {
          const { mtimeMs } = await handle.stat();
          entries.push({ path: rel, name: fm.name, description: fm.description, mtime: mtimeMs });
        }
      } finally {
        await handle.close();
      }
    } catch {
      // skip unreadable files
    }
  }
  return entries;
}
