// Memory-owned durable Activity facts; the shared projection owns display limits.
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { activityHistoryPolicy, isActivityTimestamp, type A5Error } from '@a5/sdk';
import { pluginLog } from '@a5/sdk/runtime';
import type { MemoryExtractionActivityRecord, MemoryExtractionChange } from './activity.js';
import {
  ensureParentDirectoriesWithoutSymlinks,
  lstatPathWithoutSymlinksIfPresent,
} from './path-safety.js';

export class MemoryActivityStore {
  private realRoot?: string;
  private pending: Promise<void> = Promise.resolve();
  private desired: MemoryExtractionActivityRecord[] = [];
  private committed: MemoryExtractionActivityRecord[] = [];

  constructor(
    private readonly workspaceId: string,
    private readonly workspaceRoot: string,
  ) {}

  private async paths(): Promise<{ root: string; file: string }> {
    // Mounts may use a symlink. Resolve only the mounted root, then keep the
    // existing no-symlink checks for every component below that boundary.
    const root = this.realRoot ??= await fs.realpath(this.workspaceRoot);
    return { root, file: path.join(root, '.a5/activity/memory-extraction.json') };
  }

  async load(): Promise<MemoryExtractionActivityRecord[] | null> {
    const { root, file } = await this.paths();
    const stat = await lstatPathWithoutSymlinksIfPresent(root, file);
    if (!stat) return null;
    if (!stat.isFile()) throw new Error('Memory Activity snapshot must be a regular file');
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!isRecord(value) || value['version'] !== 1 ||
      value['workspace_id'] !== this.workspaceId || !Array.isArray(value['records'])) {
      throw new Error('Invalid Memory Activity snapshot');
    }
    const records = value['records'].map((record) => validateRecord(record, this.workspaceId));
    // A host restart cannot resume extraction. Keep only its committed changes,
    // with the last mutation time rather than manufacturing a new completion time.
    this.desired = retainRecentExtraction(records.map((record) => ({
      ...record,
      finishedAt: record.finishedAt ?? record.changedAt,
      revision: record.revision + (record.finishedAt ? 0 : 1),
    })));
    return structuredClone(this.desired);
  }

  /** The reader sees only snapshots whose atomic write actually succeeded. */
  committedRecords(): MemoryExtractionActivityRecord[] {
    return structuredClone(this.committed);
  }

  /** A retry inherits facts awaiting persistence as well as committed facts. */
  getRecord(parentSessionId: string, turnId: string): MemoryExtractionActivityRecord | undefined {
    const record = this.desired.find((item) => item.parentSessionId === parentSessionId && item.turnId === turnId);
    return record ? structuredClone(record) : undefined;
  }

  save(records: MemoryExtractionActivityRecord[]): Promise<void> {
    // Keep terminal knowledge even when its physical write fails; otherwise
    // the last running checkpoint is exempt from retention forever.
    this.desired = retainRecentExtraction([...this.desired, ...records]);
    const snapshot = structuredClone(this.desired);
    const write = this.pending.then(async () => {
      // Queue immutable desired snapshots so later successful writes also
      // carry facts from a failed earlier save.
      const records = retainRecentExtraction(snapshot);
      const { root, file } = await this.paths();
      await ensureParentDirectoriesWithoutSymlinks(root, file);
      await lstatPathWithoutSymlinksIfPresent(root, file);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(JSON.stringify({
            version: 1,
            workspace_id: this.workspaceId,
            records,
          }) + '\n');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(temporary, file);
        const directory = await fs.open(path.dirname(file), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
        this.committed = structuredClone(records);
      } finally {
        await fs.rm(temporary, { force: true }).catch((error) => {
          logMemoryActivityError('memory.activity.cleanup_failed', error, this.workspaceId);
        });
      }
    });
    // A rejected write must not poison the queue. The caller logs the failure.
    this.pending = write.catch(() => undefined);
    return write;
  }
}

/** One record per parent turn, newest facts win; active changes are never evicted. */
export function retainRecentExtraction(
  records: readonly MemoryExtractionActivityRecord[],
  now = Date.now(),
): MemoryExtractionActivityRecord[] {
  const { maxAgeMs, limit } = activityHistoryPolicy();
  const byTurn = new Map<string, MemoryExtractionActivityRecord>();
  for (const record of records) {
    if (record.changes.length === 0) continue;
    const key = `${record.workspaceId}\0${record.parentSessionId}\0${record.turnId}`;
    const previous = byTurn.get(key);
    if (!previous || record.revision >= previous.revision) {
      byTurn.set(key, structuredClone(record));
    }
  }
  const active = [...byTurn.values()].filter((record) => !record.finishedAt);
  const completed = [...byTurn.values()]
    .filter((record) => record.finishedAt && Date.parse(record.finishedAt) >= now - maxAgeMs)
    .sort((a, b) => Date.parse(b.finishedAt!) - Date.parse(a.finishedAt!) ||
      a.parentSessionId.localeCompare(b.parentSessionId) || a.turnId.localeCompare(b.turnId))
    .slice(0, limit)
    .reverse();
  return [...completed, ...active];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

function timestamp(value: unknown): value is string {
  return isActivityTimestamp(value);
}

function validateRecord(value: unknown, workspaceId: string): MemoryExtractionActivityRecord {
  if (!isRecord(value) || value['workspaceId'] !== workspaceId ||
    !text(value['parentSessionId']) || !text(value['turnId']) ||
    `memory-extraction:${value['parentSessionId']}:${value['turnId']}`.length > 240 ||
    (value['runId'] !== undefined && !text(value['runId'])) ||
    !timestamp(value['startedAt']) || !timestamp(value['changedAt']) ||
    (value['revision'] !== undefined &&
      (typeof value['revision'] !== 'number' || !Number.isSafeInteger(value['revision']) || value['revision'] < 0)) ||
    (value['finishedAt'] !== undefined && !timestamp(value['finishedAt'])) ||
    !Array.isArray(value['changes']) || value['changes'].length === 0) {
    throw new Error('Invalid Memory Activity record');
  }
  const changes = value['changes'].map((change: unknown): MemoryExtractionChange => {
    if (!isRecord(change) || (change['scope'] !== 'user' && change['scope'] !== 'workspace') ||
      !text(change['path']) || path.isAbsolute(change['path']) ||
      change['path'].split('/').some((part) => part === '..' || part === '.' || part === '') ||
      typeof change['removed'] !== 'boolean') {
      throw new Error('Invalid Memory Activity change');
    }
    return { scope: change['scope'], path: change['path'], removed: change['removed'] };
  });
  return {
    workspaceId,
    parentSessionId: value['parentSessionId'],
    turnId: value['turnId'],
    ...(value['runId'] ? { runId: value['runId'] as string } : {}),
    startedAt: value['startedAt'],
    changedAt: value['changedAt'],
    revision: typeof value['revision'] === 'number' ? value['revision'] : 0,
    ...(value['finishedAt'] ? { finishedAt: value['finishedAt'] as string } : {}),
    changes,
  };
}

/** Keep persistence errors out of Activity copy while preserving their causes in logs. */
export function logMemoryActivityError(
  event: string,
  error: unknown,
  workspaceId: string,
  sessionId?: string,
): void {
  const serialized = activityError(error);
  pluginLog('error', event, serialized.message, {
    scope: 'memory.activity',
    workspace_id: workspaceId,
    ...(sessionId ? { session_id: sessionId } : {}),
  }, serialized);
}

function activityError(error: unknown, depth = 0): A5Error {
  return {
    code: 'source.replay_failed',
    source: 'plugin',
    retryable: false,
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof Error ? { details: { stack: error.stack } } : {}),
    ...(error instanceof Error && error.cause !== undefined && depth < 2
      ? { cause: activityError(error.cause, depth + 1) }
      : {}),
  };
}
