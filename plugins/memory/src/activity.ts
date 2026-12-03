// Source-owned Activity projection for the memory extraction subagent.
//
// The extraction subagent writes memory silently at the end of every
// foreground turn. Without a projection the user never learns what was saved
// and has no entry point into those files.
//
// Scope of this first version, deliberately narrow:
//
//   - ONE terminal row per parent turn, published only when the extraction run
//     actually committed at least one memory change. A run that saved nothing
//     produces no row at all.
//   - No `running` state. The sidebar badge counts non-terminal units, so a
//     running row would twitch the badge on every single turn and then vanish.
//   - Foreground main-agent writes never produce a row: extraction is skipped
//     for those turns anyway,forbids inventing a fake
//     background activity for work the user already watched happen inline.
//
// Records are persisted by the Memory source and bounded per workspace.

import * as path from 'node:path';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { SemanticActivityWorkUnitV1, ToolCallContext } from '@a5/sdk';
import { getSessionMeta, notifyActivityChanged } from '@a5/sdk/runtime';
import { MemoryActivityStore, retainRecentExtraction, logMemoryActivityError } from './activity-store.js';
import { workspaceMemoryDir, userMemoryDir, type Scope } from './paths.js';
import { lstatPathWithoutSymlinksIfPresent } from './path-safety.js';
import { envPositiveInt } from './env.js';

/**
 * Activity authority for memory extraction, owning the extraction subagent.
 */
const AUTHORITY = 'rfc0031';

/** Upper bound on memory refs carried as an Activity target. */
const MAX_TARGET_ITEMS = 8;

/** `validateUnit` rejects an `identity.id` longer than this. */
const MAX_IDENTITY_ID_LENGTH = 240;

export type MemoryMutationToolName =
  | 'memory_write'
  | 'memory_edit'
  | 'memory_move'
  | 'memory_delete';

export interface MemoryExtractionChange {
  scope: Scope;
  path: string;
  /** True once the file no longer exists, so it must not become a target. */
  removed: boolean;
}

export interface MemoryExtractionActivityRecord {
  workspaceId: string;
  parentSessionId: string;
  turnId: string;
  runId?: string;
  startedAt: string;
  changedAt: string;
  /** Logical snapshot order; wall-clock adjustments cannot choose older facts. */
  revision: number;
  finishedAt?: string;
  /** First-write order, de-duplicated on `${scope}:${path}`. */
  changes: MemoryExtractionChange[];
}

interface ActiveExtraction {
  record: MemoryExtractionActivityRecord;
  children: Set<string>;
  changed: boolean;
}

// A parent turn owns the facts; execution sessions are only its observers.
// Multiple overlapping children must not maintain competing copies.
const active = new Map<string, ActiveExtraction>();
const activeTurns = new Map<string, ActiveExtraction>();

function extractionKey(record: Pick<MemoryExtractionActivityRecord, 'workspaceId' | 'parentSessionId' | 'turnId'>): string {
  return `${record.workspaceId}\0${record.parentSessionId}\0${record.turnId}`;
}

const stores = new Map<string, MemoryActivityStore>();
const initializing = new Map<string, Promise<void>>();

/** Restore before accepting writes or providing the first Activity snapshot. */
export function initializeExtractionActivity(workspaceId: string, root: string): Promise<void> {
  const existing = initializing.get(workspaceId);
  if (existing) return existing;
  const store = new MemoryActivityStore(workspaceId, root);
  const initialization = store.load().then(async (records) => {
    // Persist restart convergence/expiry before publishing the restored facts.
    if (records !== null) await store.save(records);
    stores.set(workspaceId, store);
  }).catch((error) => {
    if (initializing.get(workspaceId) === initialization) initializing.delete(workspaceId);
    throw error;
  });
  initializing.set(workspaceId, initialization);
  return initialization;
}

export async function checkpointExtractionActivity(childSessionId: string): Promise<void> {
  const group = active.get(childSessionId);
  if (!group?.changed) return;
  await saveExtractionActivity(group.record.workspaceId);
}

async function saveExtractionActivity(workspaceId: string): Promise<void> {
  const store = stores.get(workspaceId);
  if (!store) throw new Error('Memory Activity storage is unavailable');
  const records = retainRecentExtraction([
    ...[...activeTurns.values()]
      .filter((group) => group.changed && group.record.workspaceId === workspaceId)
      .map((group) => group.record),
  ]);
  const prior = store.committedRecords().filter((record) => record.finishedAt)
    .map((record) => `${extractionKey(record)}:${record.revision}`).join('|');
  await store.save(records);
  const next = store.committedRecords().filter((record) => record.finishedAt)
    .map((record) => `${extractionKey(record)}:${record.revision}`).join('|');
  if (prior !== next) notifyActivityChanged({ workspace_id: workspaceId });
}

function changeKey(scope: Scope, memoryPath: string): string {
  return `${scope}:${memoryPath}`;
}

function isScope(value: unknown): value is Scope {
  return value === 'workspace' || value === 'user';
}

/**
 * Resolves a tool argument to the same wire path the GUI will match against,
 * or null when the argument escapes the memory root.
 *
 * This performs the same computation as the write and browse paths rather
 * than re-deriving their rules: `safeJoin`'s `path.resolve` + containment
 * check against the *real* scope root, then `path.relative` + POSIX
 * separators exactly as `_a5/memory/browse`'s `wirePath` does. Anything the
 * tools accepted must be recorded, and spelled the way the browse response
 * spells it — otherwise the Activity link is missing or dead.
 *
 * Consequences worth stating: an absolute path that lands inside the root is
 * accepted (the tools accept it), and a backslash stays a literal filename
 * character on POSIX — `notes\saved.md` is one file, not a directory.
 */
function normalizedPath(root: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const full = path.resolve(root, value);
  if (full === root || !full.startsWith(root + path.sep)) return null;
  const relative = path.relative(root, full).split(path.sep).join('/');
  return relative.length > 0 ? relative : null;
}

function upsertChange(
  record: MemoryExtractionActivityRecord,
  scope: Scope,
  memoryPath: string,
  removed: boolean,
): void {
  record.changedAt = new Date().toISOString();
  record.revision += 1;
  delete record.finishedAt;
  const key = changeKey(scope, memoryPath);
  const existing = record.changes.find(
    (change) => changeKey(change.scope, change.path) === key,
  );
  if (existing) {
    // Keep first-write order; a later write revives a previously removed path.
    existing.removed = removed;
    return;
  }
  record.changes.push({ scope, path: memoryPath, removed });
}

/** Registers a spawned extraction run so its memory writes can be attributed. */
export function beginExtractionActivity(input: {
  workspaceId: string;
  parentSessionId: string;
  turnId: string;
  childSessionId: string;
  runId?: string;
}): void {
  if (active.has(input.childSessionId)) return;
  const key = extractionKey(input);
  let group = activeTurns.get(key);
  if (!group) {
    const previous = stores.get(input.workspaceId)?.getRecord(input.parentSessionId, input.turnId);
    const now = new Date().toISOString();
    group = {
      record: {
        workspaceId: input.workspaceId,
        parentSessionId: input.parentSessionId,
        turnId: input.turnId,
        ...(input.runId ? { runId: input.runId } : {}),
        startedAt: previous?.startedAt ?? now,
        changedAt: previous?.changedAt ?? now,
        revision: previous?.revision ?? 0,
        changes: structuredClone(previous?.changes ?? []),
      },
      children: new Set(),
      changed: false,
    };
    activeTurns.set(key, group);
  }
  group.children.add(input.childSessionId);
  active.set(input.childSessionId, group);
}

/** True when `childSessionId` belongs to a live extraction run. */
export function isExtractionActivityChild(childSessionId: string): boolean {
  return active.has(childSessionId);
}

/**
 * Records one successful memory mutation performed by an extraction run.
 * Callers must have already checked that the tool result was `ok`.
 *
 * `roots` carries the same per-scope memory roots the tools resolved through
 * `resolveRoot`, so a path is interpreted exactly as it was written.
 */
export function recordExtractionMemoryChange(
  childSessionId: string,
  toolName: MemoryMutationToolName,
  toolArgs: Record<string, unknown>,
  roots: Record<Scope, string>,
): void {
  const group = active.get(childSessionId);
  if (!group) return;
  const record = group.record;
  const scope = toolArgs['scope'];
  if (!isScope(scope)) return;
  const root = roots[scope];
  if (!root) return;

  if (toolName === 'memory_move') {
    const from = normalizedPath(root, toolArgs['from_path']);
    const to = normalizedPath(root, toolArgs['to_path']);
    if (!to) return;
    if (from) {
      const fromKey = changeKey(scope, from);
      record.changes = record.changes.filter(
        (change) => changeKey(change.scope, change.path) !== fromKey,
      );
    }
    group.changed = true;
    upsertChange(record, scope, to, false);
    return;
  }

  const target = normalizedPath(root, toolArgs['path']);
  if (!target) return;
  group.changed = true;
  upsertChange(record, scope, target, toolName === 'memory_delete');
}

/**
 * Closes out an extraction run. Publishes a bounded recent record only when
 * the run actually changed memory; either way the live entry is dropped.
 *
 * A run that failed after writing still publishes — the files really are on
 * disk, so "Memory updated" remains honest. That is also why there is no
 * `failed` row: a run that saved nothing is simply invisible.
 */
export async function finishExtractionActivity(
  childSessionId: string,
): Promise<MemoryExtractionActivityRecord | null> {
  const group = active.get(childSessionId);
  if (!group) return null;
  active.delete(childSessionId);
  group.children.delete(childSessionId);
  if (group.children.size > 0) return null;
  const key = extractionKey(group.record);
  if (!group.changed) {
    activeTurns.delete(key);
    return null;
  }
  group.record.finishedAt = new Date().toISOString();
  group.record.revision += 1;
  const completed = structuredClone(group.record);
  try {
    await saveExtractionActivity(completed.workspaceId);
    // A duplicate child may attach during the asynchronous disk commit.
    // Its next mutation belongs to this same work unit and defers publication.
    if (group.children.size > 0 || group.record.revision !== completed.revision) return null;
    return completed;
  } finally {
    if (group.children.size === 0 && group.record.revision === completed.revision) {
      activeTurns.delete(key);
    }
  }
}

/** Bounded recent published records for one workspace, oldest first. */
export function recentExtractionActivity(
  workspaceId: string,
): MemoryExtractionActivityRecord[] {
  return retainRecentExtraction(stores.get(workspaceId)?.committedRecords() ?? [])
    .filter((record) => {
      const group = activeTurns.get(extractionKey(record));
      return record.finishedAt && !(group?.changed && group.children.size > 0);
    });
}

/** Test seam — clears all in-memory extraction Activity state. */
export function resetExtractionActivity(): void {
  active.clear();
  activeTurns.clear();
  stores.clear();
  initializing.clear();
}

function summarize(changes: readonly MemoryExtractionChange[]): string {
  const saved = changes.filter((change) => !change.removed).length;
  const removed = changes.length - saved;
  const savedText = `${saved} ${saved === 1 ? 'memory' : 'memories'}`;
  const removedText = `${removed} ${removed === 1 ? 'memory' : 'memories'}`;
  if (saved > 0 && removed > 0) {
    return `Saved ${savedText} and removed ${removedText} from this conversation.`;
  }
  if (saved > 0) return `Saved ${savedText} from this conversation.`;
  return `Removed ${removedText} from this conversation.`;
}

/**
 * Pure projection from extraction records to Activity Work Units. Exported so
 * `harness/scripts/rfc0051-plugin-activity-smoke.mjs` can test it without
 * starting a pluginHost.
 */
export function projectMemoryExtractionActivity(
  workspaceId: string,
  records: readonly MemoryExtractionActivityRecord[],
): SemanticActivityWorkUnitV1[] {
  const units: SemanticActivityWorkUnitV1[] = [];
  for (const record of records) {
    if (record.workspaceId !== workspaceId) continue;
    if (record.changes.length === 0 || !record.finishedAt) continue;

    const id = `memory-extraction:${record.parentSessionId}:${record.turnId}`;
    // Fail closed rather than emit a unit Core would reject wholesale.
    if (id.length > MAX_IDENTITY_ID_LENGTH) continue;

    const summary = summarize(record.changes);
    const items = record.changes
      .filter((change) => !change.removed)
      .slice(0, MAX_TARGET_ITEMS)
      .map((change) => ({ scope: change.scope, path: change.path }));

    units.push({
      schema_version: 1,
      workspace_id: workspaceId,
      identity: { authority: AUTHORITY, id },
      kind: 'memory_extraction',
      title: 'Memory updated',
      display: {
        title: { code: 'activity.memoryUpdated' },
        summary: { code: 'activity.memoryChanges', params: {
          saved: record.changes.filter(change => !change.removed).length,
          removed: record.changes.filter(change => change.removed).length,
        } },
        outcome: { code: 'activity.memoryChanges', params: {
          saved: record.changes.filter(change => !change.removed).length,
          removed: record.changes.filter(change => change.removed).length,
        } },
      },
      summary,
      // Always terminal: the row is published only once the run has closed.
      state: 'completed',
      outcome: { code: 'updated', summary },
      started_at: record.startedAt,
      ...(record.finishedAt ? { finished_at: record.finishedAt } : {}),
      ...(record.runId ? { lifecycle_run_id: record.runId } : {}),
      // A delete-only run has no navigable ref, and `validTarget` requires a
      // non-empty item list.
      ...(items.length > 0 ? { target: { kind: 'memory' as const, items } } : {}),
      ...(record.changes.some((change) => change.removed)
        ? { removed_memories: record.changes.filter((change) => change.removed)
          .slice(0, MAX_TARGET_ITEMS).map((change) => ({ scope: change.scope, path: change.path })) }
        : {}),
      durability: 'source_durable',
    });
  }
  return units;
}

/** Revalidate navigation against current files without rewriting historical facts. */
export async function loadMemoryExtractionActivity(
  workspaceId: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<SemanticActivityWorkUnitV1[]> {
  const units = projectMemoryExtractionActivity(workspaceId, recentExtractionActivity(workspaceId));
  const roots = { workspace: workspaceMemoryDir(workspaceRoot), user: userMemoryDir() };
  const refs = new Map<string, { scope: Scope; path: string }>();
  for (const unit of units) {
    if (unit.target?.kind === 'memory') {
      for (const item of unit.target.items) refs.set(changeKey(item.scope, item.path), item);
    }
  }
  const available = new Set<string>();
  const pending = [...refs.entries()];
  let cursor = 0;
  const concurrency = envPositiveInt('A5_MEMORY_ACTIVITY_READ_CONCURRENCY', 8);
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
    while (cursor < pending.length) {
      signal?.throwIfAborted();
      const [key, item] = pending[cursor++]!;
      try {
        const file = path.join(roots[item.scope], item.path);
        const stat = await lstatPathWithoutSymlinksIfPresent(roots[item.scope], file);
        if (stat?.isFile()) {
          await fs.access(file, fsConstants.R_OK);
          available.add(key);
        }
      } catch (error) {
        logMemoryActivityError('memory.activity.target_unavailable', error, workspaceId);
      }
    }
  }));
  signal?.throwIfAborted();
  for (const unit of units) {
    if (unit.target?.kind !== 'memory') continue;
    const items = unit.target.items.filter((item) => available.has(changeKey(item.scope, item.path)));
    const missing = unit.target.items.filter((item) => !available.has(changeKey(item.scope, item.path)));
    if (items.length > 0) unit.target = { kind: 'memory', items };
    else delete unit.target;
    if (missing.length > 0) unit.unavailable_memories = missing;
  }
  return units;
}

/**
 * Called immediately after a successful filesystem mutation, while the Memory
 * root lock is still held. Activity order follows commits, never delayed IPC
 * post-tool callbacks. Persistence failures must not undo a successful tool.
 */
export async function recordCommittedExtractionChange(
  ctx: ToolCallContext,
  toolName: MemoryMutationToolName,
  args: Record<string, unknown>,
  root: string,
): Promise<void> {
  // Invalidation changes availability of existing links, never creates a row.
  notifyActivityChanged({ workspace_id: ctx.workspace_id });
  if (active.size === 0) return;
  try {
    let extractionSessionId = ctx.session_id;
    if (!active.has(extractionSessionId)) {
      // Permits one level of delegation. The daemon supplies the
      // direct parent identity; do not infer it from names or trace text.
      const session = await getSessionMeta(ctx.workspace_id, ctx.session_id);
      if (session?.workspace_id !== ctx.workspace_id || session.type !== 'autonomous' ||
        session.spawner?.kind !== 'subagent' || !session.spawner.parent_session_id) return;
      extractionSessionId = session.spawner.parent_session_id;
    }
    if (active.get(extractionSessionId)?.record.workspaceId !== ctx.workspace_id) return;
    recordExtractionMemoryChange(extractionSessionId, toolName, args, { workspace: root, user: root });
    await checkpointExtractionActivity(extractionSessionId);
  } catch (error) {
    logMemoryActivityError('memory.activity.checkpoint_failed', error, ctx.workspace_id, ctx.session_id);
  }
}
