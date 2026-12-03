import * as path from 'node:path';
import { constants as fsConstants, promises as fs } from 'node:fs';

const LEGACY_SHIM = path.join('.a5', 'aci', 'aci');

/**
 * The generated shim is ~100 bytes. A larger file at this path is not ours, and
 * refusing to read it keeps a swapped-in payload from being slurped into memory.
 */
const MAX_SHIM_BYTES = 4096;

const SHIM_COMMAND =
  /^exec ('(?:[^']|'\\'')*') --enable-source-maps ('(?:[^']|'\\'')*') "\$@"$/;

/**
 * Retires the workspace-local `aci` command shim. Remove only the
 * exact generated shell shape; an unrelated user file at the same path is
 * preserved.
 *
 * POSIX has no "unlink only if the content still matches", so the check and the
 * removal cannot be made one atomic step. What we can do is prove the content
 * and the inode identity came from the *same* object: the shape check reads
 * through a single `O_NOFOLLOW` descriptor, and the final `lstat` confirms the
 * path still resolves to that descriptor's inode immediately before `rm`.
 * Re-reading by path (as an earlier revision did) proves nothing — each path
 * resolution can land on a different object.
 */
export async function retireLegacyWorkspaceAciShim(
  workspaceRoot: string,
): Promise<boolean> {
  const file = path.join(workspaceRoot, LEGACY_SHIM);

  // O_NOFOLLOW rejects a symlink at the final component in `open()` itself, so
  // there is no lstat→open window in which the path can become a link.
  const handle = await fs
    .open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
    .catch((error: NodeJS.ErrnoException) => {
      // ENOENT/ENOTDIR: nothing there. ELOOP: a symlink, so not our shim.
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP') {
        return null;
      }
      throw error;
    });
  if (!handle) return false;

  let opened: Awaited<ReturnType<typeof handle.stat>>;
  let content: string;
  try {
    opened = await handle.stat();
    if (!opened.isFile() || opened.size > MAX_SHIM_BYTES) return false;
    content = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }

  if (!isGeneratedShim(content)) return false;

  // The validated bytes belong to `opened`; only remove the path while it still
  // names that same inode.
  const current = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (
    !current ||
    !current.isFile() ||
    current.dev !== opened.dev ||
    current.ino !== opened.ino
  ) {
    return false;
  }

  await fs.rm(file, { force: true });
  return true;
}

function isGeneratedShim(content: string): boolean {
  const lines = content.split('\n');
  if (lines.length !== 3 || lines[0] !== '#!/bin/sh' || lines[2] !== '') {
    return false;
  }
  const command = SHIM_COMMAND.exec(lines[1] ?? '');
  if (!command) return false;
  const cliPath = parseShellSingleQuoted(command[2]!);
  return !!cliPath && cliPath.replaceAll('\\', '/').endsWith('/aci/cli.js');
}

function parseShellSingleQuoted(value: string): string | null {
  if (!value.startsWith("'") || !value.endsWith("'")) return null;
  return value.slice(1, -1).replaceAll("'\\''", "'");
}
