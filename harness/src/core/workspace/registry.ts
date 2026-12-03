// Global workspace registry — `$XDG_CONFIG_HOME/a5/workspaces.json`.
//
// Tracks the set of workspaces the user has mounted so the GUI can show a
// picker. NOT part of the `.a5/` tree. Added as
// a pragmatic v0 cross-workspace state file; v1 may move to a SQLite catalog.
//
// Format:
//   { entries: [{ id, root }], active_ids: string[] }
//
// Legacy format:
//   { entries: [{ id, root }], current_id: string | null }
//
// Single writer = main process; atomic write convention.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { xdgConfigA5, ensureXdgA5Dir } from '../daemon/xdg.js';
import { atomicWriteJson } from '../../shared/atomic-write.js';

const REGISTRY_FILENAME = 'workspaces.json';

export interface WorkspaceRegistryEntry {
  id: string;
  root: string;
}

export interface WorkspaceRegistry {
  entries: WorkspaceRegistryEntry[];
  active_ids: string[];
}

interface LegacyWorkspaceRegistry {
  entries: WorkspaceRegistryEntry[];
  current_id: string | null;
}

export function registryPath(): string {
  return path.join(xdgConfigA5(), REGISTRY_FILENAME);
}

function dedupe(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => id !== ''))];
}

function normalizeRegistry(
  raw: WorkspaceRegistry | LegacyWorkspaceRegistry,
): WorkspaceRegistry {
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  if ('active_ids' in raw) {
    return {
      entries,
      active_ids: dedupe(Array.isArray(raw.active_ids) ? raw.active_ids : []),
    };
  }
  return {
    entries,
    active_ids:
      typeof raw.current_id === 'string' && raw.current_id !== ''
        ? [raw.current_id]
        : [],
  };
}

export async function readRegistry(): Promise<WorkspaceRegistry> {
  try {
    const raw = await fs.readFile(registryPath(), 'utf8');
    const parsed = JSON.parse(raw) as WorkspaceRegistry | LegacyWorkspaceRegistry;
    const reg = normalizeRegistry(parsed);
    if (!('active_ids' in parsed)) {
      await writeRegistry(reg);
    }
    return reg;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entries: [], active_ids: [] };
    }
    throw e;
  }
}

export async function writeRegistry(reg: WorkspaceRegistry): Promise<void> {
  await ensureXdgA5Dir();
  await atomicWriteJson(registryPath(), {
    entries: reg.entries,
    active_ids: dedupe(reg.active_ids),
  });
}
