// Workspace meta schema.
//
// `.a5/workspace.json` lives at the workspace root and is the source of truth
// for portable per-workspace metadata. The runtime-only `root` is derived from
// the file's location and is never persisted. Atomic-write only.
// `fs.watch` invalidate lands in Phase 4+ when external edits
// matter; v0 main process is the single writer.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWriteJson } from '../../shared/atomic-write.js';

export interface WorkspaceMeta {
  id: string;                   // UUID v4 (assigned at first mount)
  name: string;                 // human-readable; defaults to basename(root)
  root: string;                 // runtime-only absolute path, derived on read
  created_at: string;           // ISO 8601
  last_active_at: string;       // ISO 8601
  a5_version: string;           // a5 version that created this workspace
  active_plugins: string[];     // plugin names participating in the next session
  // v0 ACP Bearer token. Reserved field; not used yet (Phase 1 transport is
  // loopback-only). Phase 5+ binds an auth method to this.
  hardcoded_token?: string;
}

interface WorkspaceMetaFile {
  id: string;
  name: string;
  created_at: string;
  last_active_at: string;
  a5_version: string;
  active_plugins: string[];
  hardcoded_token?: string;
}

export const WORKSPACE_DIRNAME = '.a5';
export const WORKSPACE_META_FILENAME = 'workspace.json';

export function workspaceDir(root: string): string {
  return path.join(root, WORKSPACE_DIRNAME);
}

export function workspaceMetaPath(root: string): string {
  return path.join(workspaceDir(root), WORKSPACE_META_FILENAME);
}

export async function readWorkspaceMeta(
  root: string,
): Promise<WorkspaceMeta | null> {
  try {
    const raw = await fs.readFile(workspaceMetaPath(root), 'utf8');
    const persisted = JSON.parse(raw) as WorkspaceMetaFile;
    return { ...persisted, root: path.resolve(root) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function writeWorkspaceMeta(meta: WorkspaceMeta): Promise<void> {
  const persisted: WorkspaceMetaFile = {
    id: meta.id,
    name: meta.name,
    created_at: meta.created_at,
    last_active_at: meta.last_active_at,
    a5_version: meta.a5_version,
    active_plugins: meta.active_plugins,
    ...(meta.hardcoded_token === undefined
      ? {}
      : { hardcoded_token: meta.hardcoded_token }),
  };
  await atomicWriteJson(workspaceMetaPath(meta.root), persisted);
}

/**
 * Ensure all standard `.a5/` subdirectories exist.
 * Idempotent. Called on mount + ensures upgrade-friendliness as more dirs
 * are added in later phases.
 */
export async function ensureWorkspaceDirs(root: string): Promise<void> {
  const base = workspaceDir(root);
  const subdirs = [
    base,
    path.join(base, 'aci'),
    path.join(base, 'sessions', 'interactive'),
    path.join(base, 'sessions', 'autonomous'),
    path.join(base, 'sessions', '.deleted'),
    path.join(base, 'logs'),
    path.join(base, 'memory'),
    path.join(base, 'proposals', 'inbox'),
    path.join(base, 'proposals', 'archived'),
    path.join(base, 'plugins'),
  ];
  for (const d of subdirs) {
    await fs.mkdir(d, { recursive: true });
  }
}
