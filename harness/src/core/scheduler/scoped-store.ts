import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import type {
  SchedulerTaskScope,
  ScopedScheduledTaskStateFile,
  ScheduledAgentRunRecord,
  ScheduledAgentTask,
} from './agent/types.js';
import { ScheduledTaskDomainError } from './agent/types.js';

export interface MaterializedPluginTask {
  schema_version: 1;
  kind: 'plugin_adaptive';
  owner: 'plugin';
  scope: SchedulerTaskScope;
  plugin: string;
  task_id: string;
  registration_fingerprint: string;
  registration: unknown;
  materialized_at: string;
}

const DELETED_RETENTION_MS = 30 * 24 * 60 * 60_000;

export class ScopedScheduledTaskStore {
  constructor(
    readonly root: string,
    readonly scope: SchedulerTaskScope,
  ) {}

  async ensure(): Promise<void> {
    await Promise.all([
      fs.mkdir(path.join(this.root, 'tasks', 'user'), { recursive: true }),
      fs.mkdir(path.join(this.root, 'tasks', 'plugin'), { recursive: true }),
      fs.mkdir(path.join(this.root, 'deleted', 'user'), { recursive: true }),
      fs.mkdir(path.join(this.root, 'deleted', 'plugin'), { recursive: true }),
      fs.mkdir(path.join(this.root, 'runs', 'user'), { recursive: true }),
      fs.mkdir(path.join(this.root, 'runs', 'plugin'), { recursive: true }),
    ]);
  }

  async listUserTasks(): Promise<ScheduledAgentTask[]> {
    const dir = path.join(this.root, 'tasks', 'user');
    const names = await readDirJson(dir);
    const tasks: ScheduledAgentTask[] = [];
    for (const name of names) {
      const value = await readJson(path.join(dir, name)).catch(() => null);
      if (isScheduledAgentTask(value)) tasks.push(withoutLegacyNotify(value));
    }
    return tasks.sort((left, right) => left.created_at.localeCompare(right.created_at));
  }

  async readUserTask(taskId: string): Promise<ScheduledAgentTask | null> {
    safeId(taskId, 'task_id');
    const value = await readJson(this.userTaskPath(taskId));
    if (value === null) return null;
    if (!isScheduledAgentTask(value)) {
      throw corrupt(`invalid scheduled task record: ${taskId}`);
    }
    return withoutLegacyNotify(value);
  }

  async writeUserTask(task: ScheduledAgentTask): Promise<void> {
    safeId(task.id, 'task_id');
    await atomicWriteJson(this.userTaskPath(task.id), task);
  }

  async softDeleteUserTask(task: ScheduledAgentTask, deletedAt: string): Promise<void> {
    safeId(task.id, 'task_id');
    const suffix = deletedAt.replace(/[:.]/g, '-');
    const target = path.join(
      this.root,
      'deleted',
      'user',
      `${task.id}.${suffix}.json`,
    );
    await atomicWriteJson(target, { ...task, deleted_at: deletedAt });
    await fs.unlink(this.userTaskPath(task.id)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async writePluginTask(task: MaterializedPluginTask): Promise<void> {
    safeId(task.plugin, 'plugin');
    safeId(task.task_id, 'task_id');
    await atomicWriteJson(this.pluginTaskPath(task.plugin, task.task_id), task);
  }

  async writePluginRun(
    plugin: string,
    runId: string,
    record: Record<string, unknown>,
  ): Promise<void> {
    safeId(plugin, 'plugin');
    safeId(runId, 'run_id');
    await atomicWriteJson(
      path.join(this.root, 'runs', 'plugin', plugin, `${runId}.json`),
      record,
    );
  }

  async readState(): Promise<ScopedScheduledTaskStateFile> {
    const value = await readJson(path.join(this.root, 'state.json'));
    if (value === null) return emptyState(this.scope);
    if (!isStateFile(value, this.scope)) {
      throw corrupt(`invalid scoped scheduler state: ${this.root}`);
    }
    return value;
  }

  async writeState(state: ScopedScheduledTaskStateFile): Promise<void> {
    await atomicWriteJson(path.join(this.root, 'state.json'), state);
  }

  async readUserRun(runId: string): Promise<ScheduledAgentRunRecord | null> {
    safeId(runId, 'run_id');
    const value = await readJson(this.userRunPath(runId));
    if (value === null) return null;
    if (!isScheduledAgentRun(value)) {
      throw corrupt(`invalid scheduled run record: ${runId}`);
    }
    return withoutLegacyRunNotify(value);
  }

  async writeUserRun(run: ScheduledAgentRunRecord): Promise<void> {
    safeId(run.id, 'run_id');
    await atomicWriteJson(this.userRunPath(run.id), run);
  }

  async listUserRuns(taskId?: string): Promise<ScheduledAgentRunRecord[]> {
    if (taskId !== undefined) safeId(taskId, 'task_id');
    const dir = path.join(this.root, 'runs', 'user');
    const names = await readDirJson(dir);
    const runs: ScheduledAgentRunRecord[] = [];
    for (const name of names) {
      const value = await readJson(path.join(dir, name)).catch(() => null);
      if (!isScheduledAgentRun(value)) continue;
      if (taskId !== undefined && value.task_id !== taskId) continue;
      try {
        runs.push(withoutLegacyRunNotify(value));
      } catch {
        // A single malformed record must not prevent other tasks/scopes from
        // recovering. readUserRun() still reports a targeted corrupt error.
      }
    }
    return runs.sort((left, right) => right.queued_at.localeCompare(left.queued_at));
  }

  async archiveUserRun(runId: string): Promise<void> {
    safeId(runId, 'run_id');
    const target = path.join(
      this.root,
      'runs',
      'archive',
      'user',
      `${runId}.json`,
    );
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(this.userRunPath(runId), target).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );
  }

  async pruneDeleted(now = Date.now()): Promise<void> {
    const root = path.join(this.root, 'deleted');
    for (const file of await listJsonRecursive(root)) {
      const value = await readJson(file).catch(() => null);
      if (!value || typeof value !== 'object') continue;
      const deletedAt = (value as { deleted_at?: unknown }).deleted_at;
      if (
        typeof deletedAt === 'string' &&
        now - Date.parse(deletedAt) > DELETED_RETENTION_MS
      ) {
        await fs.unlink(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
  }

  private userTaskPath(taskId: string): string {
    return path.join(this.root, 'tasks', 'user', `${taskId}.json`);
  }

  private pluginTaskPath(plugin: string, taskId: string): string {
    return path.join(this.root, 'tasks', 'plugin', plugin, `${taskId}.json`);
  }

  private userRunPath(runId: string): string {
    return path.join(this.root, 'runs', 'user', `${runId}.json`);
  }
}

export function emptyState(scope: SchedulerTaskScope): ScopedScheduledTaskStateFile {
  return { version: 2, scope: structuredClone(scope), entries: {} };
}

async function readJson(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readDirJson(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function listJsonRecursive(dir: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsonRecursive(target)));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      files.push(target);
    }
  }
  return files;
}

function safeId(value: string, label: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value === '.' || value === '..') {
    throw new ScheduledTaskDomainError(
      'scheduled_task_invalid',
      `${label} contains invalid path characters`,
    );
  }
}

function isScheduledAgentTask(value: unknown): value is ScheduledAgentTask {
  if (!value || typeof value !== 'object') return false;
  const task = value as Partial<ScheduledAgentTask>;
  return (
    task.schema_version === 1 &&
    typeof task.id === 'string' &&
    task.id.startsWith('task_') &&
    task.owner?.kind === 'user' &&
    (task.scope?.kind === 'workspace' || task.scope?.kind === 'global') &&
    typeof task.name === 'string' &&
    typeof task.prompt === 'string' &&
    typeof task.revision === 'number'
  );
}

function isScheduledAgentRun(value: unknown): value is ScheduledAgentRunRecord {
  if (!value || typeof value !== 'object') return false;
  const run = value as Partial<ScheduledAgentRunRecord>;
  return (
    run.schema_version === 1 &&
    typeof run.id === 'string' &&
    run.id.startsWith('run_') &&
    (run.task_scope === 'workspace' || run.task_scope === 'global') &&
    run.task_owner === 'user' &&
    typeof run.task_id === 'string' &&
    run.task_id.startsWith('task_') &&
    typeof run.execution_workspace_id === 'string' &&
    Number.isInteger(run.task_revision) &&
    ['schedule', 'manual', 'misfire', 'pending'].includes(String(run.trigger)) &&
    typeof run.scheduled_for === 'string' &&
    typeof run.occurrence_key === 'string' &&
    isScheduledRunTaskSnapshot(run.task_snapshot) &&
    [
      'queued',
      'running',
      'completed',
      'failed',
      'cancelled',
      'interrupted',
      'skipped',
    ].includes(String(run.status)) &&
    typeof run.queued_at === 'string' &&
    (run.started_at === undefined || typeof run.started_at === 'string') &&
    (run.finished_at === undefined || typeof run.finished_at === 'string') &&
    (run.session_id === undefined || typeof run.session_id === 'string') &&
    (run.output_preview === undefined || typeof run.output_preview === 'string') &&
    (run.output_truncated === undefined || typeof run.output_truncated === 'boolean') &&
    (run.full_output_path === undefined || typeof run.full_output_path === 'string') &&
    (run.error === undefined || isScheduledRunError(run.error))
  );
}

function isScheduledRunError(
  value: unknown,
): value is NonNullable<ScheduledAgentRunRecord['error']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const error = value as Record<string, unknown>;
  return (
    typeof error['code'] === 'string' &&
    typeof error['message'] === 'string' &&
    typeof error['retryable'] === 'boolean'
  );
}

function isScheduledRunTaskSnapshot(
  value: unknown,
): value is ScheduledAgentRunRecord['task_snapshot'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const snapshot = value as Partial<ScheduledAgentRunRecord['task_snapshot']>;
  const scope = snapshot.scope;
  const schedule = snapshot.schedule;
  return (
    Boolean(
      scope &&
        typeof scope === 'object' &&
        ((scope.kind === 'workspace' && typeof scope.workspace_id === 'string') ||
          (scope.kind === 'global' &&
            typeof scope.anchor_workspace_id === 'string')),
    ) &&
    typeof snapshot.name === 'string' &&
    typeof snapshot.prompt === 'string' &&
    isScheduledRunSchedule(schedule) &&
    Array.isArray(snapshot.permission_grants) &&
    snapshot.permission_grants.every(
      (grant) =>
        Boolean(grant) &&
        typeof grant === 'object' &&
        typeof grant.pattern === 'string',
    ) &&
    ['skip', 'queue_one'].includes(String(snapshot.overlap_policy)) &&
    ['run_once', 'skip'].includes(String(snapshot.misfire_policy))
  );
}

function isScheduledRunSchedule(
  schedule: ScheduledAgentRunRecord['task_snapshot']['schedule'] | undefined,
): boolean {
  if (!schedule || typeof schedule !== 'object') return false;
  if (schedule.kind === 'once') return typeof schedule.run_at === 'string';
  if (schedule.kind === 'interval') {
    return (
      Number.isInteger(schedule.every_ms) &&
      schedule.every_ms > 0 &&
      (schedule.anchor_at === undefined || typeof schedule.anchor_at === 'string')
    );
  }
  return (
    schedule.kind === 'cron' &&
    typeof schedule.expression === 'string' &&
    typeof schedule.timezone === 'string'
  );
}

function withoutLegacyNotify(task: ScheduledAgentTask): ScheduledAgentTask {
  const { notify: _legacyNotify, ...current } = task as ScheduledAgentTask & {
    notify?: unknown;
  };
  return current;
}

function withoutLegacyRunNotify(
  run: ScheduledAgentRunRecord,
): ScheduledAgentRunRecord {
  const { notify: _legacyNotify, ...taskSnapshot } = run.task_snapshot as
    ScheduledAgentRunRecord['task_snapshot'] & { notify?: unknown };
  return {
    ...run,
    task_snapshot: taskSnapshot,
  };
}

function isStateFile(
  value: unknown,
  expectedScope: SchedulerTaskScope,
): value is ScopedScheduledTaskStateFile {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<ScopedScheduledTaskStateFile>;
  if (state.version !== 2 || !state.entries || typeof state.entries !== 'object') {
    return false;
  }
  if (state.scope?.kind !== expectedScope.kind) return false;
  return !(
    expectedScope.kind === 'workspace' &&
    state.scope.kind === 'workspace' &&
    state.scope.workspace_id !== expectedScope.workspace_id
  );
}

function corrupt(message: string): ScheduledTaskDomainError {
  return new ScheduledTaskDomainError(
    'scheduled_task_store_corrupt',
    message,
    false,
  );
}
