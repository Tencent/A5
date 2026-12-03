// `_a5/meta/*` handler logic — daemon/session metadata.
//
// Aggregates a few read-only stats the welcome screen shows: the configured
// model + endpoint (api_key never leaves the daemon), per-source ACI item
// counts, the workspace path, and memory counts (user + workspace tiers).

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { HarnessServices } from '../../services.js';
import { workspaceFromAcpParams } from './workspace-ref.js';
import { xdgConfigA5 } from '../../daemon/xdg.js';
import { workspaceDir } from '../../workspace/index.js';

/**
 * Count memory markdown files under a memory root, recursively, excluding the
 * `MEMORY.md` index (storage shape). Best-effort: a missing root
 * counts as 0 rather than throwing — the MOTD must never hard-fail.
 */
async function countMemoryFiles(root: string): Promise<number> {
  let count = 0;
  // Track resolved real paths so a symlink cycle can't spin the recursion.
  const visited = new Set<string>();
  async function recurse(dir: string): Promise<void> {
    const real = await fs.realpath(dir).catch(() => dir);
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      // readdir's Dirent describes the link itself, so a symlinked subtree (or
      // a symlinked `.md`) reports neither isDirectory nor isFile. stat()
      // follows the link so memory behind symlinks is still counted.
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        const st = await fs.stat(full).catch(() => null);
        isDir = st?.isDirectory() ?? false;
        isFile = st?.isFile() ?? false;
      }
      if (isDir) {
        await recurse(full);
      } else if (isFile && e.name.endsWith('.md') && e.name !== 'MEMORY.md') {
        count += 1;
      }
    }
  }
  await recurse(root);
  return count;
}

export async function handleInfo(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);

  const model = services.config?.llm?.model ?? null;
  const endpoint = services.config?.llm?.endpoint ?? null;

  // ACI source counts — only if the workspace's runtime (and thus its ACI db)
  // is open. A dormant target reports no sources rather than lazy-opening one.
  let aciSources: Array<{ source: string; count: number }> = [];
  if (services.isWorkspaceOpen(ws.id)) {
    try {
      aciSources = services.aciFor(ws.id).context.countBySource({
        tombstoned: 'exclude',
      });
    } catch {
      aciSources = [];
    }
  }

  const [workspaceMemory, userMemory] = await Promise.all([
    countMemoryFiles(path.join(workspaceDir(ws.root), 'memory')),
    countMemoryFiles(path.join(xdgConfigA5(), 'memory')),
  ]);

  // Agent name/version are not returned here — the GUI reads those from the
  // `initialize` handshake's `agentInfo`. This endpoint is
  // purely the per-session dashboard stats.
  return {
    llm: { model, endpoint },
    workspace: { id: ws.id, root: ws.root, name: ws.name ?? null },
    aci_sources: aciSources,
    memory: { user: userMemory, workspace: workspaceMemory },
  };
}
