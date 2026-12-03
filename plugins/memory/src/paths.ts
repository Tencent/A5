// Path resolution and file utilities for the memory plugin.

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import type { ToolCallContext } from '@a5/sdk';
import { getWorkspaceMeta, getSessionMeta, filterActiveMemoryPaths } from '@a5/sdk/runtime';
import { lstatPathWithoutSymlinksIfPresent } from './path-safety.js';

export type Scope = 'workspace' | 'user';

/** The workspace-scoped memory root for a resolved workspace root. */
export function workspaceMemoryDir(workspaceRootPath: string): string {
  return path.join(workspaceRootPath, '.a5/memory');
}

export async function resolveRoot(scope: Scope, ctx: ToolCallContext): Promise<string> {
  if (scope === 'workspace') {
    const root = await workspaceRoot(ctx);
    if (!root) {
      throw new Error('memory: no workspace mounted');
    }
    return workspaceMemoryDir(root);
  }
  return userMemoryDir();
}

/**
 * Resolve a context's workspace root by asking main to look the workspace up
 * by id (`findById`), NOT by reading a process-global env var. The
 * pluginHost serves multiple workspaces from one process, so a single global
 * path would cross-resolve once more than one workspace is mounted. Returns
 * `null` when the context carries no `workspace_id` or the id is unknown.
 */
export async function workspaceRoot(ctx: { workspace_id?: string }): Promise<string | null> {
  if (!ctx.workspace_id) return null;
  const meta = await getWorkspaceMeta(ctx.workspace_id);
  return meta?.root ?? null;
}

/**
 * Check if a session is interactive (not autonomous).
 * Prevents infinite spawn recursion: autonomous sessions ending should NOT
 * trigger another extraction spawn.
 *
 * Resolves the authoritative session `type` by id via main
 * (`getSessionMeta` → SessionManager.findMetaById, cache fast-path + disk
 * probe) instead of guessing from the on-disk `sessions/<type>/` layout.
 */
export async function isInteractiveSession(
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const meta = await getSessionMeta(workspaceId, sessionId);
  return meta?.type === 'interactive';
}

export function userMemoryDir(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  if (xdg) return path.join(xdg, 'a5', 'memory');
  return path.join(os.homedir(), '.config', 'a5', 'memory');
}

export function safeJoin(root: string, rel: string): string {
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`memory: path escape attempt — ${rel}`);
  }
  return full;
}

export async function listMarkdownTree(root: string, startDir: string): Promise<string[]> {
  const out: string[] = [];
  const startStat = await lstatPathWithoutSymlinksIfPresent(root, startDir);
  if (!startStat?.isDirectory()) return out;
  async function recurse(dir: string): Promise<void> {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { await recurse(full); continue; }
      if (e.isFile() && e.name.endsWith('.md')) {
        out.push(path.relative(root, full));
      }
    }
  }
  await recurse(startDir);
  return filterActiveMemoryPaths(root, out.sort());
}
