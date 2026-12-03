// Symlink-safe path helpers for memory tools.
//
// `safeJoin()` provides lexical `..` containment. These helpers add the
// filesystem half of that boundary: no component below the memory root may be
// a symbolic link, so an apparently in-root path cannot redirect an operation
// elsewhere.

import * as path from 'node:path';
import { promises as fs, type Stats } from 'node:fs';

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function normalizedRoot(root: string): string {
  return path.resolve(root);
}

function relativeSegments(root: string, full: string): string[] {
  const absRoot = normalizedRoot(root);
  const absFull = path.resolve(full);
  const rel = path.relative(absRoot, absFull);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`memory: path escapes memory root — ${full}`);
  }
  return rel === '' ? [] : rel.split(path.sep);
}

function rejectSymlink(stat: Stats, full: string): void {
  if (stat.isSymbolicLink()) {
    throw new Error(`memory: symbolic links are not allowed in memory paths — ${full}`);
  }
}

async function checkedRootStat(root: string): Promise<Stats> {
  const stat = await fs.lstat(root);
  rejectSymlink(stat, root);
  if (!stat.isDirectory()) {
    throw new Error(`memory: memory root is not a directory — ${root}`);
  }
  return stat;
}

/**
 * Ensure a mutation root exists and that the root entry itself is not a
 * symlink. Creation is idempotent; all descendants are checked separately.
  */
export async function ensureSafeMemoryRoot(root: string): Promise<string> {
  const absRoot = normalizedRoot(root);
  await fs.mkdir(absRoot, { recursive: true });
  await checkedRootStat(absRoot);
  return absRoot;
}

/**
 * lstat an existing in-root path while rejecting a symlink at any component.
  */
export async function lstatPathWithoutSymlinks(
  root: string,
  full: string,
): Promise<Stats> {
  const absRoot = normalizedRoot(root);
  const segments = relativeSegments(absRoot, full);
  await checkedRootStat(absRoot);

  let current = absRoot;
  let currentStat = await fs.lstat(current);
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]!);
    currentStat = await fs.lstat(current);
    rejectSymlink(currentStat, current);
    if (i < segments.length - 1 && !currentStat.isDirectory()) {
      throw new Error(`memory: non-directory path component — ${current}`);
    }
  }
  return currentStat;
}

/**
 * Check an in-root path if it exists. Returns null at the first missing
 * component, but still rejects every existing symlink on the way there.
  */
export async function lstatPathWithoutSymlinksIfPresent(
  root: string,
  full: string,
): Promise<Stats | null> {
  const absRoot = normalizedRoot(root);
  const segments = relativeSegments(absRoot, full);
  try {
    await checkedRootStat(absRoot);
  } catch (error) {
    if (errno(error) === 'ENOENT') return null;
    throw error;
  }

  let current = absRoot;
  let currentStat = await fs.lstat(current);
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]!);
    try {
      currentStat = await fs.lstat(current);
    } catch (error) {
      if (errno(error) === 'ENOENT') return null;
      throw error;
    }
    rejectSymlink(currentStat, current);
    if (i < segments.length - 1 && !currentStat.isDirectory()) {
      throw new Error(`memory: non-directory path component — ${current}`);
    }
  }
  return currentStat;
}

/**
 * Create a target's missing parent directories one component at a time. The
 * lstat after every mkdir/EEXIST closes the common "recursive mkdir followed a
 * pre-existing symlink" escape.
  */
export async function ensureParentDirectoriesWithoutSymlinks(
  root: string,
  target: string,
): Promise<void> {
  const absRoot = await ensureSafeMemoryRoot(root);
  const parent = path.dirname(path.resolve(target));
  const segments = relativeSegments(absRoot, parent);

  let current = absRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      await fs.mkdir(current);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
    }
    const stat = await fs.lstat(current);
    rejectSymlink(stat, current);
    if (!stat.isDirectory()) {
      throw new Error(`memory: non-directory path component — ${current}`);
    }
  }
}

export function sameFileIdentity(a: Stats, b: Stats): boolean {
  // Some filesystems report inode 0 for every entry; treating that sentinel
  // as identity would falsely classify every memory as MEMORY.md.
  return a.ino !== 0 && b.ino !== 0 && a.dev === b.dev && a.ino === b.ino;
}
