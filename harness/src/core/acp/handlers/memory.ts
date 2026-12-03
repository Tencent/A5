// `_a5/memory/*` — structured, user-editable memory browsing for the GUI
//
// Memory remains markdown-on-disk and plugin-owned. These handlers expose the
// existing workspace + user trees without inventing a second persisted model.
// Writes use the same sidecar-lock protocol as plugin-memory, then verify an
// expected content hash under that lock before atomically replacing the file.

import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs, type Stats } from 'node:fs';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  withMemoryLifecycleSnapshot,
  memoryOverviewStatus,
  memoryBudgetError,
  readArchivedMemories,
  restoreMemory,
  setMemoryRetention,
  type MemoryLifecycleRecord,
} from '@a5/sdk/runtime';
import type { HarnessServices } from '../../services.js';
import { xdgConfigA5 } from '../../daemon/xdg.js';
import { workspaceDir } from '../../workspace/index.js';
import { workspaceFromAcpParams } from './workspace-ref.js';

type MemoryScope = 'workspace' | 'user';

interface MemoryDocument {
  id: string;
  scope: MemoryScope;
  path: string;
  name: string;
  description?: string;
  content: string;
  updated_at: string;
  etag: string;
  understanding: boolean;
  token_budget?: { tokens: number; limit: number; trigger: number; target: number };
  lifecycle?: { id: string; policy_revision: number; protected: boolean; expires_at?: number; last_used_at: number };
}

function lifecycleMetadata(record: MemoryLifecycleRecord): NonNullable<MemoryDocument['lifecycle']> {
  return {
    id: record.id,
    policy_revision: record.policy_revision ?? 0,
    protected: record.protected,
    expires_at: record.expires_at,
    last_used_at: record.last_used_at,
  };
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function memoryRoot(scope: MemoryScope, workspaceRoot: string): string {
  return scope === 'workspace'
    ? path.join(workspaceDir(workspaceRoot), 'memory')
    : path.join(xdgConfigA5(), 'memory');
}

function parseScope(value: unknown): MemoryScope {
  if (value !== 'workspace' && value !== 'user') {
    throw RequestError.invalidParams({
      field: 'scope',
      reason: 'expected workspace|user',
    });
  }
  return value;
}

/**
 * Wire paths always use `/`, even on platforms whose native separator differs.
 * Returned paths can therefore be used as stable document ids by the GUI.
 */
function wirePath(root: string, full: string): string {
  return path.relative(root, full).split(path.sep).join('/');
}

function resolveMemoryPath(root: string, rel: string): string {
  if (!rel || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) {
    throw RequestError.invalidParams({
      field: 'path',
      reason: 'expected a relative markdown path',
    });
  }
  const segments = rel.split('/');
  if (segments.some((segment) =>
    !segment || segment === '.' || segment === '..' || segment.includes('\0')
  )) {
    throw RequestError.invalidParams({
      field: 'path',
      reason: 'invalid memory path segment',
    });
  }
  if (!rel.endsWith('.md')) {
    throw RequestError.invalidParams({
      field: 'path',
      reason: 'memory documents must end in .md',
    });
  }
  const full = path.resolve(root, ...segments);
  const relative = path.relative(path.resolve(root), full);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw RequestError.invalidParams({ field: 'path', reason: 'path escapes memory root' });
  }
  return full;
}

function rejectSymlink(stat: Stats, full: string): void {
  if (stat.isSymbolicLink()) {
    throw RequestError.invalidParams({
      field: 'path',
      reason: `symbolic links are not editable memory paths: ${full}`,
    });
  }
}

async function lstatWithoutSymlinks(root: string, full: string): Promise<Stats> {
  const rootStat = await fs.lstat(root);
  rejectSymlink(rootStat, root);
  if (!rootStat.isDirectory()) {
    throw RequestError.invalidParams({ field: 'scope', reason: 'memory root is not a directory' });
  }
  const relative = path.relative(root, full);
  let current = root;
  let stat = rootStat;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    stat = await fs.lstat(current);
    rejectSymlink(stat, current);
  }
  return stat;
}

function etag(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function frontmatter(content: string): { name?: string; description?: string } {
  if (!content.startsWith('---')) return {};
  const end = content.indexOf('\n---', 3);
  if (end < 0) return {};
  const out: { name?: string; description?: string } = {};
  const unquote = (value: string): string =>
    value.trim().replace(/^["']|["']$/g, '');
  for (const line of content.slice(4, end).split('\n')) {
    const name = line.trim().match(/^name:\s*(.+)$/)?.[1];
    if (name) out.name = unquote(name);
    const description = line.trim().match(/^description:\s*(.+)$/)?.[1];
    if (description) out.description = unquote(description);
  }
  return out;
}

async function readDocument(
  root: string,
  scope: MemoryScope,
  full: string,
  stat?: Stats,
): Promise<MemoryDocument> {
  const rel = wirePath(root, full);
  const fileStat = stat ?? await lstatWithoutSymlinks(root, full);
  if (!fileStat.isFile()) {
    throw RequestError.invalidParams({ field: 'path', reason: 'memory path is not a file' });
  }
  const content = await fs.readFile(full, 'utf8');
  const metadata = frontmatter(content);
  const understanding = rel.toLowerCase() === 'memory.md';
  return {
    id: `${scope}:${rel}`,
    scope,
    path: rel,
    name: metadata.name ??
      (understanding ? 'Memory overview' : path.posix.basename(rel, '.md')),
    ...(metadata.description ? { description: metadata.description } : {}),
    content,
    updated_at: fileStat.mtime.toISOString(),
    etag: etag(content),
    understanding,
    ...(understanding ? { token_budget: memoryOverviewStatus(content) } : {}),
  };
}

async function browseScope(
  root: string,
  scope: MemoryScope,
): Promise<MemoryDocument[]> {
  return withMemoryLifecycleSnapshot(root, async records => {
    let rootStat: Stats;
    try {
      rootStat = await fs.lstat(root);
    } catch (error) {
      if (errno(error) === 'ENOENT') return [];
      throw error;
    }
    // A symlinked memory root is not traversed. Returning an error makes the
    // unsafe configuration visible instead of silently reading outside scope.
    rejectSymlink(rootStat, root);
    if (!rootStat.isDirectory()) return [];

    const documents: MemoryDocument[] = [];
    const activeByPath = new Map(records.filter(record => record.state === 'active')
      .map(record => [record.path, record]));
    const now = Date.now();
    async function visit(dir: string): Promise<void> {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          await visit(full);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const rel = wirePath(root, full);
          const record = activeByPath.get(rel);
          if (rel.toLowerCase() !== 'memory.md' && (!record ||
              (!record.protected && record.expires_at !== undefined && now >= record.expires_at))) continue;
          const stat = await fs.lstat(full);
          const document = await readDocument(root, scope, full, stat);
          if (record) document.lifecycle = lifecycleMetadata(record);
          documents.push(document);
        }
      }
    }
    await visit(root);
    return documents;
  });
}

export async function handleBrowse(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const [workspace, user] = await Promise.all([
    browseScope(memoryRoot('workspace', ws.root), 'workspace'),
    browseScope(memoryRoot('user', ws.root), 'user'),
  ]);
  return {
    workspace_id: ws.id,
    documents: [...workspace, ...user],
  };
}

export async function handleUpdate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const scope = parseScope(params['scope']);
  const rel = params['path'];
  const content = params['content'];
  const expectedEtag = params['expected_etag'];
  if (typeof rel !== 'string') {
    throw RequestError.invalidParams({ field: 'path', reason: 'required string' });
  }
  if (typeof content !== 'string') {
    throw RequestError.invalidParams({ field: 'content', reason: 'required string' });
  }
  if (typeof expectedEtag !== 'string' || !/^[a-f0-9]{64}$/.test(expectedEtag)) {
    throw RequestError.invalidParams({
      field: 'expected_etag',
      reason: 'required sha256 string',
    });
  }

  const root = memoryRoot(scope, ws.root);
  const full = resolveMemoryPath(root, rel);
  const document = await withMemoryLifecycleSnapshot(root, async records => {
    const stat = await lstatWithoutSymlinks(root, full);
    if (!stat.isFile()) {
      throw RequestError.invalidParams({ field: 'path', reason: 'memory path is not a file' });
    }
    const current = await fs.readFile(full, 'utf8');
    if (etag(current) !== expectedEtag) {
      throw RequestError.internalError({
        reason: 'memory_edit_conflict',
        scope,
        path: rel,
      });
    }

    if (rel.toLowerCase() === 'memory.md') {
      const budget = memoryOverviewStatus(content);
      if (budget.overLimit) throw RequestError.invalidParams({
        reason: 'memory_overview_budget', tokens: budget.tokens, limit: budget.limit,
        message: memoryBudgetError(budget.tokens, budget.limit),
      });
    }
    const tmp = `${full}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(tmp, 'wx', stat.mode & 0o777);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      // External editors do not honor our root lock. Recheck both the opened
      // file identity and bytes after the slow write/fsync and before replace.
      const latestStat = await lstatWithoutSymlinks(root, full);
      const latest = await fs.readFile(full, 'utf8');
      if ((stat.ino !== 0 && latestStat.ino !== 0 &&
          (stat.ino !== latestStat.ino || stat.dev !== latestStat.dev)) ||
          latestStat.mode !== stat.mode || etag(latest) !== expectedEtag) {
        throw RequestError.internalError({ reason: 'memory_edit_conflict', scope, path: rel });
      }
      await fs.rename(tmp, full);
    } catch (error) {
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
    const updated = await readDocument(root, scope, full);
    const record = records.find(record => record.state === 'active' && record.path === rel);
    if (record) updated.lifecycle = lifecycleMetadata(record);
    return updated;
  });

  return {
    workspace_id: ws.id,
    document,
  };
}

export async function handleLifecycle(services: HarnessServices, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const scope = parseScope(params['scope']);
  const root = memoryRoot(scope, ws.root);
  const action = params['action'];
  if (action === 'list') {
    const memories = await readArchivedMemories(root);
    return { documents: memories.map(({ record, content }) => ({
      ...record, content, ...frontmatter(content),
    })) };
  }
  if (action === 'restore' && typeof params['id'] === 'string') {
    const rel = await restoreMemory(root, params['id'], typeof params['path'] === 'string' ? params['path'] : undefined);
    return { restored: true, path: rel };
  }
  if (action === 'policy' && typeof params['path'] === 'string') {
    const expected = params['expected_etag'];
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw RequestError.invalidParams({ field: 'expected_etag' });
    const expectedId = params['expected_memory_id'];
    const expectedRevision = params['expected_policy_revision'];
    if (typeof expectedId !== 'string' || !/^[a-f0-9-]{36}$/.test(expectedId)) {
      throw RequestError.invalidParams({ field: 'expected_memory_id' });
    }
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw RequestError.invalidParams({ field: 'expected_policy_revision' });
    }
    const protection = params['protected'];
    const expiry = params['expires_at'];
    if ((protection !== undefined && typeof protection !== 'boolean') || (expiry !== undefined && expiry !== null && typeof expiry !== 'number')) throw RequestError.invalidParams({ field: 'policy' });
    const record = await setMemoryRetention(root, params['path'], {
      ...(typeof protection === 'boolean' ? { protected: protection } : {}),
      ...(expiry === null || typeof expiry === 'number' ? { expires_at: expiry } : {}),
    }, true, `sha256:${expected}`, { id: expectedId, revision: expectedRevision });
    return { ok: true, lifecycle: lifecycleMetadata(record) };
  }
  throw RequestError.invalidParams({ field: 'action', reason: 'expected list|restore|policy' });
}
