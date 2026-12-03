import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  extractA5Error,
  type A5ErrorSource,
  type PermissionRule,
} from '@a5/sdk';
import type { WorkspaceManager } from '../../workspace/index.js';
import type {
  EnqueueScheduledAgentTaskInput,
  ScheduledAgentRunId,
  ScheduledAgentRunRecord,
  ScheduledAgentRunFullOutputLink,
  ScheduledAgentRunSummary,
  ScheduledAgentRunView,
  ScheduledAgentStateEntry,
  ScheduledAgentTask,
  ScheduledAgentTaskId,
  ScheduledAgentTaskStatus,
  ScheduledAgentTaskSummary,
  ScheduledAgentTaskView,
  ScheduledTaskCommandInput,
  ScheduledTaskCommandResult,
  ScheduledTaskIndex,
  SchedulerTaskRef,
} from '../agent/types.js';
import {
  SCHEDULED_TASK_MUTATION_ACTIONS,
  ScheduledTaskDomainError,
} from '../agent/types.js';
import type { DelegatedPermissionAuthority } from '../../permissions/types.js';
import { validateDelegatedPermissionAuthorities } from '../../permissions/delegation.js';
import {
  agentRefFor,
  agentTaskRef,
  canonicalTaskKey,
  sha256,
  stableJson,
  taskRefHash,
} from '../agent/identity.js';
import {
  renderScheduledTaskSeed,
  SCHEDULED_TASK_INHERITED_PERMISSIONS_MESSAGE,
  INHERITED_PERMISSION_UNAVAILABLE_MESSAGE,
  INHERITED_PERMISSION_SOURCE_ID_INVALID_MESSAGE,
} from '../../../prompts.js';
import {
  renderScheduledRunFailedMessage,
  SCHEDULED_TASK_ACTIONS,
  SCHEDULED_RUN_CANCELLED_BEFORE_DISPATCH_MESSAGE,
  SCHEDULED_RUN_CANCELLED_MESSAGE,
  SCHEDULED_RUN_INTERRUPTED_MESSAGE,
  SCHEDULED_RUN_TIMEOUT_MESSAGE,
  SCHEDULED_RUN_UNKNOWN_ERROR_MESSAGE,
} from '../agent/prompts.js';
import {
  DEFAULT_SCHEDULED_TASK_MIN_INTERVAL_MS,
  DEFAULT_SCHEDULED_TASK_MISFIRE_GRACE_MS,
  latestCronOccurrence,
  nextScheduleInstants,
  normalizeAndValidateSchedule,
  scheduleLocalLabel,
} from '../agent/schedule.js';
import {
  emptyState,
  ScopedScheduledTaskStore,
  type MaterializedPluginTask,
} from '../scoped-store.js';
import { atomicWriteJson } from '../../../shared/atomic-write.js';
import { envPositiveInt } from '../../../shared/env.js';
import { shortId } from '../../../shared/ids.js';
import {
  BASH_TOOL,
  FILE_MUTATION_PERMISSION_INPUT_SCHEMA,
  READ_TOOL,
  SCHEDULED_TASK_TOOL,
  SKILL_TOOL,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
} from '../../../prompts.js';
import {
  parsePattern,
  stableStringify,
} from '../../permissions/matcher.js';
import type { SchedulerWakeReason } from '../wakeup-queue.js';

const DEFAULT_MAX_PER_SCOPE = 100;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_HISTORY_LIMIT = 100;
/** Chars of a run's final text kept inline in its durable record. */
const DEFAULT_OUTPUT_PREVIEW_CHARS = 2_000;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60_000;
const IDEMPOTENCY_PRUNE_INTERVAL_MS = 60 * 60_000;
const ALL_ACTIONS: ReadonlySet<string> = new Set(SCHEDULED_TASK_ACTIONS);
const SCHEDULED_TASK_INPUT_SCHEMA =
  SCHEDULED_TASK_TOOL.input_schema as {
    properties?: Record<string, unknown>;
    $defs?: Record<string, unknown>;
  };

interface RuntimeTask {
  task: ScheduledAgentTask;
  store: ScopedScheduledTaskStore;
}

interface IdempotencyRecord {
  body_hash: string;
  result: ScheduledTaskCommandResult;
  created_at: string;
}

interface MutationJournalRecord {
  version: 1;
  ref: Extract<SchedulerTaskRef, { kind: 'agent_calendar' }>;
  action:
    | 'create'
    | 'update'
    | 'set_enabled'
    | 'delete'
    | 'run_now'
    | 'cancel_run';
  idempotency_key: string;
  body_hash: string;
  before_fingerprint?: string | null;
  after_fingerprint?: string | null;
  /** Rebuild the next occurrence from mutation time after a schedule update. */
  schedule_changed?: boolean;
  target_revision?: number;
  run_id?: ScheduledAgentRunId;
  scheduled_for?: string;
  active_run_id_before?: ScheduledAgentRunId;
  overlap_policy?: ScheduledAgentTask['overlap_policy'];
  cancel_was_actionable?: boolean;
  created_at: string;
}

interface ActiveDispatch {
  abort: AbortController;
  promise: Promise<void>;
}

interface ScheduledAgentCompletion {
  sessionId: string;
  finalText?: string | null;
  stopReason?: string;
}

export interface AgentCalendarAdapterDeps {
  workspaces: WorkspaceManager;
  globalStoreRoot: string;
  schedulerRoot: string;
  enqueueScheduledAgentTask?: (
    input: EnqueueScheduledAgentTaskInput,
  ) => Promise<{ sessionId: string; finalText?: string | null; stopReason?: string }>;
  cancelScheduledAgentTask?: (runId: string, reason: string) => Promise<boolean>;
  findScheduledSessionByRunId?: (
    workspaceId: string,
    runId: string,
  ) => Promise<{ id: string } | null>;
  persistRunNotification?: (run: ScheduledAgentRunRecord) => Promise<void>;
  /**
   * Persists a truncated run's COMPLETE final text beside its execution session
   * and returns the workspace-relative path. Best-effort: a
   * `null` return means the preview ships without a reference rather than with a
   * path that does not resolve.
 */
  persistFullRunOutput?: (
    workspaceId: string,
    sessionId: string,
    fullText: string,
  ) => Promise<string | null>;
  now?: () => number;
  log: (
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    message: string,
    fields: Record<string, unknown>,
  ) => Promise<void>;
  onChanged?: (
    event: 'task' | 'run',
    payload: Record<string, unknown>,
  ) => void;
  publishWake?: (
    ref: SchedulerTaskRef,
    dueAt: string | null,
    reason?: SchedulerWakeReason,
  ) => void;
  serializeWrite?: <T>(fn: () => Promise<T>) => Promise<T>;
  inheritPermissions?: (workspaceId: string, sourceSessionId?: string) => Promise<import('../../permissions/delegation.js').InheritedExecutionPermissions>;
  validateAutonomousPermissionCeiling?: (
    workspaceId: string,
    ceiling: PermissionRule[],
  ) => Promise<void>;
}

export class AgentCalendarAdapter {
  private readonly tasks = new Map<string, RuntimeTask>();
  private readonly loadedWorkspaceIds = new Set<string>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly recoveryPending = new Set<string>();
  private readonly now: () => number;
  private lastIdempotencyPruneAt = Number.NEGATIVE_INFINITY;
  private writeTail: Promise<void> = Promise.resolve();
  private indexWriteTail: Promise<void> = Promise.resolve();
  private notificationWriteTail: Promise<void> = Promise.resolve();
  private wakePublishTail: Promise<void> = Promise.resolve();
  private readonly activeDispatches = new Map<string, ActiveDispatch>();
  private stopped = false;

  constructor(private readonly deps: AgentCalendarAdapterDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  async initialize(): Promise<void> {
    await this.withWrite(async () => {
      await this.refreshAll();
      await this.pruneIdempotency(true);
      // Mutation WALs contain user intent and must win over derived queued-run
      // recovery. In particular, replay a committed cancel intent before a
      // queued run is eligible for dispatch.
      await this.recoverJournals();
      await this.recoverRuns();
      await this.markRecoveryPending();
    });
    this.rearm();
  }

  stopAccepting(): void {
    this.stopped = true;
  }

  async shutdown(): Promise<void> {
    this.stopAccepting();
    const dispatches = [...this.activeDispatches.entries()];
    for (const [, dispatch] of dispatches) {
      dispatch.abort.abort();
    }
    await Promise.allSettled(
      dispatches.map(([runId]) =>
        this.deps.cancelScheduledAgentTask?.(runId, 'scheduler_shutdown'),
      ),
    );
    await Promise.allSettled(
      dispatches.map(([, dispatch]) => dispatch.promise),
    );
    await this.writeTail.catch(() => undefined);
    await this.wakePublishTail.catch(() => undefined);
    for (const runtime of this.tasks.values()) {
      this.deps.publishWake?.(agentTaskRef(runtime.task), null);
    }
  }

  /** Called only by SchedulerService's daemon-global wakeup queue. */
  async handleWake(
    ref: SchedulerTaskRef,
    reason: SchedulerWakeReason,
  ): Promise<void> {
    if (this.stopped || ref.kind !== 'agent_calendar') return;
    const key = canonicalTaskKey(ref);
    const runtime = this.tasks.get(key);
    if (!runtime) return;
    const recovering = this.recoveryPending.has(key);
    const wakeReason = recovering ? 'recovery' : reason;
    await this.withWrite(async () => {
      if (await this.resumeQueuedActiveRun(runtime)) {
        this.recoveryPending.delete(key);
        return;
      }
      if (await this.planPending(runtime)) {
        const state = await runtime.store.readState();
        const entry = state.entries[taskRefHash(agentTaskRef(runtime.task))];
        if (
          entry?.kind !== 'agent_calendar' ||
          !entry.next_run_at ||
          Date.parse(entry.next_run_at) >= this.now()
        ) {
          this.recoveryPending.delete(key);
        }
        return;
      }
      this.recoveryPending.delete(key);
      await this.planDue(runtime, wakeReason);
    });
  }

  async command(input: ScheduledTaskCommandInput): Promise<ScheduledTaskCommandResult> {
    if (this.stopped) {
      throw new ScheduledTaskDomainError(
        'scheduled_task_unavailable',
        'scheduled task service is shutting down',
        true,
      );
    }
    this.validateCommandShape(input);
    const idempotencyKey = mutationIdempotencyKey(input);
    if (idempotencyKey) {
      const bodyHash = mutationBodyHash(input);
      return this.withWrite(async () => {
        await this.pruneIdempotency();
        const existing = await this.readIdempotency(idempotencyKey);
        if (existing) {
          if (existing.body_hash !== bodyHash) {
            throw new ScheduledTaskDomainError(
              'idempotency_conflict',
              'client_request_id was already used for a different mutation',
            );
          }
          return structuredClone(existing.result);
        }
        const recovered = await this.recoverMutationForInput(
          input,
          idempotencyKey,
          bodyHash,
        );
        if (recovered) return recovered;
        const result = await this.commandInner(input);
        const record = {
          body_hash: bodyHash,
          result: structuredClone(result),
          created_at: new Date(this.now()).toISOString(),
        };
        this.idempotency.set(idempotencyKey, record);
        await atomicWriteJson(this.idempotencyPath(idempotencyKey), record);
        await fs
          .unlink(this.mutationJournalPath(input))
          .catch(() => undefined);
        return result;
      });
    }
    if (SCHEDULED_TASK_MUTATION_ACTIONS.has(input.action)) {
      return this.withWrite(() => this.commandInner(input));
    }
    return this.commandInner(input);
  }

  private idempotencyPath(key: string): string {
    return path.join(
      this.deps.schedulerRoot,
      'idempotency',
      `${sha256(key)}.json`,
    );
  }

  private async readIdempotency(
    key: string,
  ): Promise<IdempotencyRecord | null> {
    const cached = this.idempotency.get(key);
    if (cached) {
      if (!this.isExpiredIdempotency(cached)) return cached;
      this.idempotency.delete(key);
      await fs.unlink(this.idempotencyPath(key)).catch(() => undefined);
      return null;
    }
    const file = this.idempotencyPath(key);
    const record = await fs
      .readFile(file, 'utf8')
      .then((raw) => JSON.parse(raw) as IdempotencyRecord)
      .catch(() => null);
    if (
      !record ||
      typeof record.body_hash !== 'string' ||
      typeof record.created_at !== 'string' ||
      !record.result
    ) {
      return null;
    }
    if (this.isExpiredIdempotency(record)) {
      await fs.unlink(file).catch(() => undefined);
      return null;
    }
    this.idempotency.set(key, record);
    return record;
  }

  private isExpiredIdempotency(record: IdempotencyRecord): boolean {
    const createdAt = Date.parse(record.created_at);
    return (
      !Number.isFinite(createdAt) ||
      this.now() - createdAt > IDEMPOTENCY_RETENTION_MS
    );
  }

  private async pruneIdempotency(force = false): Promise<void> {
    const now = this.now();
    if (
      !force &&
      now >= this.lastIdempotencyPruneAt &&
      now - this.lastIdempotencyPruneAt < IDEMPOTENCY_PRUNE_INTERVAL_MS
    ) {
      return;
    }
    this.lastIdempotencyPruneAt = now;
    for (const [key, record] of this.idempotency) {
      if (this.isExpiredIdempotency(record)) this.idempotency.delete(key);
    }

    const directory = path.join(this.deps.schedulerRoot, 'idempotency');
    const names = await fs.readdir(directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(directory, name);
      const record = await fs
        .readFile(file, 'utf8')
        .then((raw) => JSON.parse(raw) as IdempotencyRecord)
        .catch(() => null);
      if (
        !record ||
        typeof record.body_hash !== 'string' ||
        typeof record.created_at !== 'string' ||
        !record.result ||
        this.isExpiredIdempotency(record)
      ) {
        await fs.unlink(file).catch(() => undefined);
      }
    }
  }

  async verifyClaim(input: {
    taskScope: 'workspace' | 'global';
    workspaceId: string;
    taskId: string;
    taskRevision: number;
    runId: string;
  }): Promise<{
    task: ScheduledAgentTask;
    run: ScheduledAgentRunRecord;
    permissionCeiling: PermissionRule[];
    permissionAuthorities?: DelegatedPermissionAuthority[];
    inheritedPermissions?: boolean;
  }> {
    const store = await this.storeForCommandScope(
      input.taskScope,
      input.workspaceId,
    );
    const task = await store.readUserTask(input.taskId);
    const run = await store.readUserRun(input.runId);
    const currentExecutionWorkspaceId =
      task?.scope.kind === 'workspace'
        ? task.scope.workspace_id
        : task?.scope.anchor_workspace_id;
    if (
      !task ||
      !run ||
      run.task_revision !== input.taskRevision ||
      run.task_id !== task.id ||
      run.execution_workspace_id !== input.workspaceId ||
      currentExecutionWorkspaceId !== run.execution_workspace_id ||
      run.task_scope !== input.taskScope ||
      grantsWereRemoved(
        run.task_snapshot.permission_grants,
        task.permission_grants,
      ) ||
      !['queued', 'running'].includes(run.status)
    ) {
      throw notFound('scheduled run claim no longer matches its task');
    }
    return {
      task,
      run,
      permissionCeiling: executionCeiling(run.task_snapshot),
      inheritedPermissions: run.task_snapshot.inherited_permissions,
      ...(run.task_snapshot.permission_authorities
        ? {
            permissionAuthorities:
              structuredClone(run.task_snapshot.permission_authorities),
          }
        : {}),
    };
  }

  /** Build the semantic, read-only review shown before an AI mutation. */
  async previewCommand(
    input: ScheduledTaskCommandInput,
  ): Promise<Record<string, unknown>> {
    if (!SCHEDULED_TASK_MUTATION_ACTIONS.has(input.action)) {
      throw invalid('semantic preview is only available for mutations');
    }
    this.validateCommandShape(input);
    const action = input.action;
    const requestedScope = input.task_scope ?? 'workspace';
    const store = await this.storeForCommandScope(
      requestedScope,
      input.workspace_id,
    );
    let task: ScheduledAgentTask | null = null;
    let run: ScheduledAgentRunView | null = null;
    if (action === 'cancel_run') {
      run = await this.requireRunView(store, requireRunId(input), input.workspace_id);
      task = await store.readUserTask(run.task_id);
    } else if (action !== 'create') {
      task = await this.requireTask(store, requireTaskId(input));
    }

    const now = this.now();
    const create = action === 'create' ? input.create : undefined;
    const patch = action === 'update' ? input.patch : undefined;
    const scope = task?.scope.kind ?? requestedScope;
    const beforeGrants = task?.permission_grants.map((grant) => grant.pattern) ?? [];
    const proposedGrants = task?.permission_grants ?? [];
    const normalizedAfterGrants = normalizeGrants(proposedGrants);
    const validatesToolSurface =
      action === 'create' ||
      action === 'run_now' ||
      (action === 'update' && patch?.anchor_workspace_id !== undefined) ||
      (action === 'set_enabled' && input.enabled === true);
    if (validatesToolSurface && !task?.inherited_permissions) {
      validateCanonicalPermissionGrants(normalizedAfterGrants);
    }
    const afterGrants = normalizedAfterGrants.map((grant) => grant.pattern);
    const beforeSet = new Set(beforeGrants);
    const afterSet = new Set(afterGrants);
    const scheduleInput = create?.schedule ?? patch?.schedule ?? task?.schedule;
    const schedule = scheduleInput
      ? normalizeAndValidateSchedule(
          scheduleInput,
          new Date(now).toISOString(),
          minIntervalMs(),
        )
      : undefined;
    const previewFrom =
      schedule?.kind === 'once'
        ? new Date(Math.min(now, Date.parse(schedule.run_at)) - 1).toISOString()
        : new Date(now).toISOString();
    const executionWorkspaceId =
      scope === 'workspace'
        ? (task?.scope.kind === 'workspace'
            ? task.scope.workspace_id
            : input.workspace_id)
        : action === 'create'
          ? input.workspace_id
          : patch?.anchor_workspace_id ??
            (task?.scope.kind === 'global'
              ? task.scope.anchor_workspace_id
              : input.workspace_id);
    if (validatesToolSurface && executionWorkspaceId) {
      await this.validateAutonomousPermissionCeiling(
        executionWorkspaceId,
        normalizedAfterGrants,
      );
    }
    const enabledBefore = task?.enabled;
    const enabledAfter =
      action === 'set_enabled'
        ? input.enabled
        : create?.enabled ?? enabledBefore ?? true;
    const willRunImmediately =
      action === 'run_now' ||
      Boolean(
        enabledAfter &&
          schedule?.kind === 'once' &&
          Date.parse(schedule.run_at) <= now &&
          (action === 'create' || action === 'update' || action === 'set_enabled'),
      );

    return {
      action,
      task_scope: scope,
      owner: 'user',
      global_singleton: scope === 'global',
      ...(task?.id ?? input.task_id ? { task_id: task?.id ?? input.task_id } : {}),
      ...(task ? { task_revision: task.revision } : {}),
      ...(run ? { run_id: run.id, run_status: run.status } : input.run_id ? { run_id: input.run_id } : {}),
      ...(patch?.name ?? task?.name ?? create?.name
        ? { task_name: patch?.name ?? task?.name ?? create?.name }
        : {}),
      ...(executionWorkspaceId
        ? { execution_workspace_id: executionWorkspaceId }
        : {}),
      ...(schedule
        ? {
            schedule,
            timezone: schedule.kind === 'cron' ? schedule.timezone : 'UTC',
            future_occurrences: nextScheduleInstants(
              schedule,
              previewFrom,
              3,
              true,
            ),
          }
        : {}),
      ...(create?.prompt ?? patch?.prompt ?? task?.prompt
        ? { prompt_preview: create?.prompt ?? patch?.prompt ?? task?.prompt }
        : {}),
      permission_grants: {
        before: beforeGrants,
        after: afterGrants,
        added: afterGrants.filter((pattern) => !beforeSet.has(pattern)),
        removed: beforeGrants.filter((pattern) => !afterSet.has(pattern)),
      },
      enabled: { before: enabledBefore ?? null, after: enabledAfter ?? null },
      overlap_policy: {
        before: task?.overlap_policy ?? null,
        after:
          create?.overlap_policy ?? patch?.overlap_policy ?? task?.overlap_policy ?? 'skip',
      },
      misfire_policy: {
        before: task?.misfire_policy ?? null,
        after:
          create?.misfire_policy ?? patch?.misfire_policy ?? task?.misfire_policy ?? 'run_once',
      },
      will_run_immediately: willRunImmediately,
      side_effect:
        action === 'run_now'
          ? 'Immediately claim and execute one unattended occurrence using the stored task grants.'
          : action === 'delete'
            ? 'Soft-delete the task, cancel its pending occurrence, and attempt to cancel its active run.'
            : action === 'cancel_run'
              ? 'Abort the queued/running occurrence; external side effects already completed are not rolled back.'
              : action === 'set_enabled' && enabledAfter
                ? 'Enable future scheduling; an overdue one-time task will run immediately.'
                : action === 'set_enabled'
                  ? 'Pause future scheduled occurrences without deleting history.'
                  : action === 'create'
                    ? 'Persist a new unattended automation with the reviewed task-scoped grants.'
                    : 'Persist the reviewed definition changes for future occurrences.',
    };
  }

  async materializePluginRegistration(
    task: MaterializedPluginTask,
  ): Promise<void> {
    await this.withWrite(async () => {
      // Enter the serialized write queue before the first async boundary so
      // shutdown cannot sample an idle tail while registration is suspended.
      const store = await this.storeForScope(task.scope);
      const ref: SchedulerTaskRef = {
        kind: 'plugin_adaptive',
        scope: task.scope,
        owner: { kind: 'plugin' },
        plugin: task.plugin,
        task_id: task.task_id,
      };
      const journalPath = path.join(
        this.deps.schedulerRoot,
        'journal',
        `registration_${taskRefHash(ref)}.json`,
      );
      await atomicWriteJson(journalPath, {
        version: 1,
        ref,
        registration_fingerprint: task.registration_fingerprint,
        target_scope: task.scope,
        created_at: new Date(this.now()).toISOString(),
      });
      await store.ensure();
      await store.writePluginTask(task);
      await fs.unlink(journalPath).catch(() => undefined);
    });
  }

  async reconcileWorkspace(
    workspaceId: string,
    mounted: boolean,
  ): Promise<void> {
    await this.withWrite(async () => {
      if (mounted && this.loadedWorkspaceIds.has(workspaceId)) {
        this.rearm();
        return;
      }
      for (const [key, runtime] of this.tasks) {
        if (
          runtime.task.scope.kind === 'workspace' &&
          runtime.task.scope.workspace_id === workspaceId
        ) {
          this.deps.publishWake?.(agentTaskRef(runtime.task), null);
          this.recoveryPending.delete(key);
          this.tasks.delete(key);
        }
      }
      if (mounted) {
        const workspace = await this.deps.workspaces.findById(workspaceId);
        if (workspace) {
          const store = new ScopedScheduledTaskStore(
            path.join(workspace.root, '.a5', 'scheduled-tasks'),
            { kind: 'workspace', workspace_id: workspace.id },
          );
          await this.loadStore(store);
          await this.recoverRuns(
            [...this.tasks.values()].filter((runtime) => runtime.store === store),
          );
          this.loadedWorkspaceIds.add(workspaceId);
        }
      } else {
        this.loadedWorkspaceIds.delete(workspaceId);
      }
      await this.writeIndex();
      this.rearm();
    });
  }

  private async commandInner(
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    const scope = input.task_scope ?? 'workspace';
    const store = await this.storeForCommandScope(scope, input.workspace_id);
    switch (input.action) {
      case 'list':
        return this.listTasks(store, input.cursor, input.limit);
      case 'get':
        return {
          action: 'get',
          task: await this.requireTaskView(store, requireTaskId(input)),
        };
      case 'create':
        return this.createTask(store, scope, input);
      case 'update':
        return this.updateTask(store, input);
      case 'set_enabled':
        return this.setEnabled(store, input);
      case 'delete':
        return this.deleteTask(store, input);
      case 'run_now':
        return this.runNow(store, input);
      case 'list_runs':
        return this.listRuns(
          store,
          requireTaskId(input),
          input.cursor,
          input.limit,
          input.workspace_id,
        );
      case 'get_run':
        return {
          action: 'get_run',
          run: await this.requireRunView(
            store,
            requireRunId(input),
            input.workspace_id,
          ),
        };
      case 'cancel_run':
        return this.cancelRun(store, input, requireRunId(input));
    }
  }

  private async listTasks(
    store: ScopedScheduledTaskStore,
    cursor?: string,
    limit?: number,
  ): Promise<ScheduledTaskCommandResult> {
    const tasks = await store.listUserTasks();
    const start = decodeCursor(cursor);
    const pageSize = normalizeLimit(limit);
    const page = tasks.slice(start, start + pageSize);
    const summaries: ScheduledAgentTaskSummary[] = [];
    for (const task of page) {
      try {
        summaries.push(await this.taskSummary(store, task));
      } catch (error) {
        await this.deps.log(
          'warn',
          'scheduled_task.invalid_record',
          String(error),
          { scope: store.scope, task_id: task.id },
        );
      }
    }
    const next = start + page.length;
    return {
      action: 'list',
      tasks: summaries,
      ...(next < tasks.length ? { next_cursor: String(next) } : {}),
    };
  }

  private async createTask(
    store: ScopedScheduledTaskStore,
    scope: 'workspace' | 'global',
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    const create = input.create!;
    if (
      !create.schedule ||
      typeof create.schedule !== 'object' ||
      Array.isArray(create.schedule)
    ) {
      throw invalid('create.schedule must be an object');
    }
    if (
      create.anchor_workspace_id !== undefined &&
      typeof create.anchor_workspace_id !== 'string'
    ) {
      throw invalid('anchor_workspace_id must be a string');
    }
    const tasks = await store.listUserTasks();
    if (tasks.length >= maxPerScope()) {
      throw new ScheduledTaskDomainError(
        'scheduled_task_limit_reached',
        `scheduled task limit reached for ${scope} scope`,
      );
    }
    const now = new Date(this.now()).toISOString();
    const taskScope =
      scope === 'workspace'
        ? { kind: 'workspace' as const, workspace_id: input.workspace_id! }
        : {
            kind: 'global' as const,
            anchor_workspace_id:
              create.anchor_workspace_id ?? input.workspace_id!,
          };
    await this.requireMountedWorkspace(
      taskScope.kind === 'workspace'
        ? taskScope.workspace_id
        : taskScope.anchor_workspace_id,
    );
    const executionWorkspaceId = taskScope.kind === 'workspace' ? taskScope.workspace_id : taskScope.anchor_workspace_id;
    const inherited = await this.inheritPermissions(input, executionWorkspaceId);
    const permissionGrants = inherited.ceiling.filter((rule) => rule.effect === 'allow').map((rule) => ({ pattern: rule.pattern }));
    const permissionDenies = inherited.ceiling.filter((rule) => rule.effect === 'deny');
    const permissionAuthorities = inherited.authorities;
    const task: ScheduledAgentTask = {
      schema_version: 1,
      id: `task_${shortId()}`,
      owner: { kind: 'user', user_id: 'local' },
      scope: taskScope,
      name: create.name,
      ...(create.description !== undefined
        ? { description: create.description }
        : {}),
      prompt: create.prompt,
      schedule: normalizeAndValidateSchedule(
        create.schedule,
        now,
        minIntervalMs(),
      ),
      enabled: create.enabled ?? true,
      permission_grants: permissionGrants,
      permission_denies: permissionDenies,
      inherited_permissions: true,
      permission_authorities: permissionAuthorities,
      overlap_policy: create.overlap_policy ?? 'skip',
      misfire_policy: create.misfire_policy ?? 'run_once',
      revision: 1,
      created_at: now,
      updated_at: now,
      created_by: input.actor,
      updated_by: input.actor,
    };
    this.validateTask(task);
    await this.validateAutonomousPermissionCeiling(
      taskScope.kind === 'workspace'
        ? taskScope.workspace_id
        : taskScope.anchor_workspace_id,
      task.permission_grants,
    );
    await this.beginMutationJournal(
      input,
      agentTaskRef(task),
      null,
      task,
      task.revision,
    );
    await store.ensure();
    await store.writeUserTask(task);
    await this.ensureState(store, task, true);
    this.installRuntime(store, task);
    await this.writeIndex();
    this.rearm();
    this.emitTaskChanged(task, 'created');
    await this.domainLog('info', 'scheduled_task.created', task, {});
    return { action: 'create', task: await this.taskView(store, task) };
  }

  private async updateTask(
    store: ScopedScheduledTaskStore,
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    const current = await this.requireTask(store, requireTaskId(input));
    this.assertRevision(current, input.expected_revision);
    const patch = input.patch!;
    if (
      patch.schedule !== undefined &&
      (typeof patch.schedule !== 'object' || Array.isArray(patch.schedule))
    ) {
      throw invalid('patch.schedule must be an object');
    }
    if (
      patch.anchor_workspace_id !== undefined &&
      typeof patch.anchor_workspace_id !== 'string'
    ) {
      throw invalid('anchor_workspace_id must be a string');
    }
    const updatedAt = new Date(this.now()).toISOString();
    const nextScope =
      current.scope.kind === 'global' && patch.anchor_workspace_id !== undefined
        ? { ...current.scope, anchor_workspace_id: patch.anchor_workspace_id }
        : current.scope;
    if (nextScope.kind === 'global') {
      await this.requireMountedWorkspace(nextScope.anchor_workspace_id);
    }
    const anchorChanged = current.scope.kind === 'global' && nextScope.kind === 'global' &&
      current.scope.anchor_workspace_id !== nextScope.anchor_workspace_id;
    const inherited = anchorChanged ? await this.inheritPermissions(input, nextScope.anchor_workspace_id) : undefined;
    const nextPermissionGrants = inherited ? inherited.ceiling.filter((rule) => rule.effect === 'allow').map((rule) => ({ pattern: rule.pattern })) : current.permission_grants;
    const nextPermissionAuthorities = inherited?.authorities ?? current.permission_authorities;
    const nextPermissionDenies = inherited ? inherited.ceiling.filter((rule) => rule.effect === 'deny') : current.permission_denies;
    const next: ScheduledAgentTask = {
      ...current,
      scope: nextScope,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description === null
        ? withoutDescription(current)
        : patch.description !== undefined
          ? { description: patch.description }
          : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      ...(patch.schedule !== undefined
        ? {
            schedule: normalizeAndValidateSchedule(
              patch.schedule,
              updatedAt,
              minIntervalMs(),
            ),
          }
        : {}),
      permission_grants: nextPermissionGrants,
      permission_denies: nextPermissionDenies,
      inherited_permissions: inherited ? true : current.inherited_permissions,
      ...(nextPermissionAuthorities !== undefined
        ? { permission_authorities: nextPermissionAuthorities }
        : {}),
      ...(patch.overlap_policy !== undefined
        ? { overlap_policy: patch.overlap_policy }
        : {}),
      ...(patch.misfire_policy !== undefined
        ? { misfire_policy: patch.misfire_policy }
        : {}),
      revision: current.revision + 1,
      updated_at: updatedAt,
      updated_by: input.actor,
    };
    if (patch.description === null) delete next.description;
    const scheduleChanged =
      patch.schedule !== undefined &&
      stableJson(next.schedule) !== stableJson(current.schedule);
    this.validateTask(next);
    if (!next.inherited_permissions) validateCanonicalPermissionGrants(next.permission_grants);
    if (anchorChanged) {
      await this.validateAutonomousPermissionCeiling(
        next.scope.kind === 'workspace'
          ? next.scope.workspace_id
          : next.scope.anchor_workspace_id,
        next.permission_grants,
      );
    }
    await this.beginMutationJournal(
      input,
      agentTaskRef(next),
      current,
      next,
      next.revision,
    );
    await store.writeUserTask(next);
    await this.ensureState(store, next, scheduleChanged);
    this.installRuntime(store, next);
    this.recoveryPending.delete(canonicalTaskKey(agentTaskRef(next)));
    if (
      current.scope.kind === 'global' &&
      next.scope.kind === 'global' &&
      current.scope.anchor_workspace_id !== next.scope.anchor_workspace_id
    ) {
      await this.cancelActiveForTask(store, next, 'anchor_changed');
    }
    await this.writeIndex();
    this.rearm();
    this.emitTaskChanged(next, 'updated');
    await this.domainLog('info', 'scheduled_task.updated', next, {});
    return { action: 'update', task: await this.taskView(store, next) };
  }

  private async setEnabled(
    store: ScopedScheduledTaskStore,
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    const current = await this.requireTask(store, requireTaskId(input));
    this.assertRevision(current, input.expected_revision);
    const next: ScheduledAgentTask = {
      ...current,
      enabled: input.enabled!,
      revision: current.revision + 1,
      updated_at: new Date(this.now()).toISOString(),
      updated_by: input.actor,
    };
    await this.beginMutationJournal(
      input,
      agentTaskRef(next),
      current,
      next,
      next.revision,
    );
    await store.writeUserTask(next);
    await this.ensureState(store, next, false);
    if (!next.enabled) {
      const state = await store.readState();
      const key = taskRefHash(agentTaskRef(next));
      const entry = state.entries[key];
      if (entry?.kind === 'agent_calendar' && entry.pending_due_at) {
        delete entry.pending_due_at;
        delete entry.pending_manual_key;
        delete entry.pending_coalesced_count;
        state.entries[key] = entry;
        await store.writeState(state);
      }
    }
    this.installRuntime(store, next);
    this.recoveryPending.delete(canonicalTaskKey(agentTaskRef(next)));
    await this.writeIndex();
    this.rearm();
    this.emitTaskChanged(next, 'enabled');
    await this.domainLog('info', 'scheduled_task.enabled', next, {
      enabled: next.enabled,
    });
    return { action: 'set_enabled', task: await this.taskView(store, next) };
  }

  private async deleteTask(
    store: ScopedScheduledTaskStore,
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    const task = await this.requireTask(store, requireTaskId(input));
    this.assertRevision(task, input.expected_revision);
    const deletedAt = new Date(this.now()).toISOString();
    await this.beginMutationJournal(
      input,
      agentTaskRef(task),
      task,
      null,
      task.revision + 1,
    );
    await this.cancelActiveForTask(store, task, 'task_deleted');
    await store.softDeleteUserTask(task, deletedAt);
    const state = await store.readState();
    delete state.entries[taskRefHash(agentTaskRef(task))];
    await store.writeState(state);
    const key = canonicalTaskKey(agentTaskRef(task));
    this.recoveryPending.delete(key);
    this.tasks.delete(key);
    this.deps.publishWake?.(agentTaskRef(task), null);
    await this.writeIndex();
    this.rearm();
    this.emitTaskChanged(task, 'deleted');
    await this.domainLog('info', 'scheduled_task.deleted', task, {});
    return { action: 'delete', deleted: true, task_id: task.id };
  }

  private async runNow(
    store: ScopedScheduledTaskStore,
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    const task = await this.requireTask(store, requireTaskId(input));
    if (input.expected_revision !== undefined) {
      this.assertRevision(task, input.expected_revision);
    }
    const scheduledFor = new Date(this.now()).toISOString();
    const state = await store.readState();
    const entry = await this.stateEntry(store, task, state);
    const identity = runIdentity(
      task,
      entry.schedule_fingerprint,
      scheduledFor,
      input.client_request_id!,
    );
    const active = entry.active_run_id
      ? await store.readUserRun(entry.active_run_id)
      : null;
    const activeRunIdBefore =
      active && ['queued', 'running'].includes(active.status)
        ? active.id
        : undefined;
    await this.beginRunMutationJournal(input, agentTaskRef(task), {
      run_id: identity.runId,
      scheduled_for: scheduledFor,
      ...(activeRunIdBefore ? { active_run_id_before: activeRunIdBefore } : {}),
      overlap_policy: task.overlap_policy,
    });
    const result = await this.claim(
      store,
      task,
      scheduledFor,
      'manual',
      input.client_request_id!,
    );
    return {
      action: 'run_now',
      accepted: result.accepted,
      status: result.status,
      ...(result.runId ? { run_id: result.runId } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  }

  private async listRuns(
    store: ScopedScheduledTaskStore,
    taskId: ScheduledAgentTaskId,
    cursor?: string,
    limit?: number,
    callerWorkspaceId?: string,
  ): Promise<ScheduledTaskCommandResult> {
    const runs = await store.listUserRuns(taskId);
    const start = decodeCursor(cursor);
    const pageSize = normalizeLimit(limit);
    const page = runs
      .slice(start, start + pageSize)
      .map((run) => runSummary(run, callerWorkspaceId));
    const next = start + page.length;
    return {
      action: 'list_runs',
      runs: page,
      ...(next < runs.length ? { next_cursor: String(next) } : {}),
    };
  }

  private async cancelRun(
    store: ScopedScheduledTaskStore,
    input: ScheduledTaskCommandInput,
    runId: ScheduledAgentRunId,
  ): Promise<ScheduledTaskCommandResult> {
    const run = await store.readUserRun(runId);
    if (!run) throw notFound(`scheduled run not found: ${runId}`);
    const actionable = ['queued', 'running'].includes(run.status);
    await this.beginRunMutationJournal(
      input,
      agentRefFor(run.task_id, store.scope),
      { run_id: runId, cancel_was_actionable: actionable },
    );
    if (!actionable) {
      return {
        action: 'cancel_run',
        cancelled: false,
        run_id: runId,
        status: run.status,
      };
    }
    const next: ScheduledAgentRunRecord = {
      ...run,
      status: 'cancelled',
      finished_at: new Date(this.now()).toISOString(),
      error: {
        code: 'scheduled_task_cancelled',
        message: 'cancelled by user',
        retryable: false,
      },
    };
    // The durable cancellation is the commit point. If the daemon exits after
    // this write but before the in-memory abort, recovery must still observe
    // the user's cancellation instead of re-enqueueing the queued run.
    await store.writeUserRun(next);
    this.activeDispatches.get(runId)?.abort.abort();
    const cancelled =
      (await this.deps
        .cancelScheduledAgentTask?.(runId, 'user_cancelled')
        .catch(async (error) => {
          await this.deps.log(
            'warn',
            'scheduled_task.cancel.dispatch_failed',
            String(error),
            { task_id: next.task_id, run_id: next.id },
          );
          return false;
        })) ?? false;
    if (!cancelled) await this.clearActiveRun(store, next);
    const task = await store.readUserTask(next.task_id);
    if (task) {
      await this.enforceHistoryLimit(store, task.id);
      await this.domainLog('info', 'scheduled_task.run.cancelled', task, {
        run_id: next.id,
      });
    }
    await this.persistRunNotificationSafely(next);
    this.emitRunChanged(next);
    return {
      action: 'cancel_run',
      cancelled: true,
      run_id: runId,
      status: next.status,
    };
  }

  private async claim(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    scheduledFor: string,
    trigger: ScheduledAgentRunRecord['trigger'],
    manualKey?: string,
    coalescedOccurrenceCount?: number,
  ): Promise<{
    accepted: boolean;
    status: 'queued' | 'running' | 'already_pending' | 'rejected';
    runId?: ScheduledAgentRunId;
    reason?: string;
  }> {
    const stateFile = await store.readState();
    const stateKey = taskRefHash(agentTaskRef(task));
    const entry = await this.stateEntry(store, task, stateFile);
    if (trigger !== 'manual' && !task.enabled) {
      return { accepted: false, status: 'rejected', reason: 'task_disabled' };
    }
    const fingerprint = entry.schedule_fingerprint;
    const { occurrenceKey, runId } = runIdentity(
      task,
      fingerprint,
      scheduledFor,
      manualKey,
    );
    const existing = await store.readUserRun(runId);
    if (existing) {
      if (['queued', 'running'].includes(existing.status)) {
        entry.active_run_id = existing.id;
      } else if (entry.active_run_id === existing.id) {
        delete entry.active_run_id;
      }
      if (trigger === 'pending') {
        delete entry.pending_due_at;
        delete entry.pending_manual_key;
        delete entry.pending_coalesced_count;
      } else if (trigger === 'schedule' || trigger === 'misfire') {
        this.advanceAutomaticOccurrence(entry, task, scheduledFor);
      }
      stateFile.entries[stateKey] = entry;
      await store.writeState(stateFile);
      try {
        await this.writeIndex();
      } catch (error) {
        this.scheduleClaimRecovery(task);
        throw error;
      }
      this.rearm();
      if (existing.status === 'queued' && !existing.session_id) {
        this.startDispatch(store, task, existing);
      }
      return trigger === 'manual'
        ? { accepted: true, status: 'queued', runId }
        : {
            accepted: ['queued', 'running', 'completed'].includes(existing.status),
            status: existing.status === 'running' ? 'running' : 'queued',
            runId,
          };
    }
    if (entry.active_run_id) {
      const active = await store.readUserRun(entry.active_run_id);
      if (active && ['queued', 'running'].includes(active.status)) {
        if (task.overlap_policy === 'queue_one') {
          entry.pending_coalesced_count = entry.pending_due_at
            ? (entry.pending_coalesced_count ?? 0) + 1
            : 0;
          entry.pending_due_at = scheduledFor;
          if (trigger === 'manual' && manualKey !== undefined) {
            entry.pending_manual_key = manualKey;
          } else {
            delete entry.pending_manual_key;
          }
          if (trigger !== 'manual') {
            this.advanceAutomaticOccurrence(entry, task, scheduledFor);
          }
          stateFile.entries[stateKey] = entry;
          await store.writeState(stateFile);
          await this.writeIndex();
          this.rearm();
          return { accepted: true, status: 'already_pending', runId: active.id };
        }
        if (trigger !== 'manual') {
          await this.recordSkippedOccurrence(
            store,
            stateFile,
            stateKey,
            entry,
            task,
            scheduledFor,
            trigger,
            occurrenceKey,
            runId,
            'overlap',
            coalescedOccurrenceCount,
          );
        }
        return {
          accepted: false,
          status: 'rejected',
          reason: 'scheduled_task_in_flight',
        };
      }
      delete entry.active_run_id;
    }
    if (
      (trigger === 'schedule' || trigger === 'misfire') &&
      entry.last_claimed_at &&
      Date.parse(scheduledFor) - Date.parse(entry.last_claimed_at) < minIntervalMs()
    ) {
      await this.recordSkippedOccurrence(
        store,
        stateFile,
        stateKey,
        entry,
        task,
        scheduledFor,
        trigger,
        occurrenceKey,
        runId,
        'rate_limit',
        coalescedOccurrenceCount,
      );
      return {
        accepted: false,
        status: 'rejected',
        runId,
        reason: 'scheduled_task_rate_limited',
      };
    }

    const executionWorkspaceId =
      task.scope.kind === 'workspace'
        ? task.scope.workspace_id
        : task.scope.anchor_workspace_id;
    await this.requireMountedWorkspace(executionWorkspaceId);
    const now = new Date(this.now()).toISOString();
    const run: ScheduledAgentRunRecord = {
      schema_version: 1,
      id: runId,
      task_scope: task.scope.kind,
      task_owner: 'user',
      task_id: task.id,
      execution_workspace_id: executionWorkspaceId,
      task_revision: task.revision,
      trigger,
      scheduled_for: scheduledFor,
      occurrence_key: occurrenceKey,
      task_snapshot: {
        scope: structuredClone(task.scope),
        name: task.name,
        prompt: task.prompt,
        schedule: structuredClone(task.schedule),
        permission_grants: structuredClone(task.permission_grants),
        permission_denies: structuredClone(task.permission_denies ?? []),
        inherited_permissions: task.inherited_permissions,
        ...(task.permission_authorities
          ? {
              permission_authorities:
                structuredClone(task.permission_authorities),
            }
          : {}),
        overlap_policy: task.overlap_policy,
        misfire_policy: task.misfire_policy,
      },
      status: 'queued',
      queued_at: now,
      ...(coalescedOccurrenceCount && coalescedOccurrenceCount > 0
        ? { coalesced_occurrence_count: coalescedOccurrenceCount }
        : {}),
    };
    const journalPath = path.join(
      this.deps.schedulerRoot,
      'journal',
      `claim_${runId}.json`,
    );
    await atomicWriteJson(journalPath, {
      version: 1,
      ref: agentTaskRef(task),
      run_id: runId,
      occurrence_key: occurrenceKey,
      schedule_fingerprint: fingerprint,
      created_at: now,
    });
    await store.writeUserRun(run);
    entry.active_run_id = runId;
    if (trigger === 'schedule' || trigger === 'misfire') {
      entry.last_claimed_at = scheduledFor;
    }
    if (trigger === 'pending') {
      delete entry.pending_due_at;
      delete entry.pending_manual_key;
      delete entry.pending_coalesced_count;
    }
    if (trigger === 'schedule' || trigger === 'misfire') {
      this.advanceAutomaticOccurrence(entry, task, scheduledFor);
    }
    stateFile.entries[stateKey] = entry;
    await store.writeState(stateFile);
    try {
      await this.writeIndex();
    } catch (error) {
      this.scheduleClaimRecovery(task);
      throw error;
    }
    await fs.unlink(journalPath).catch(() => undefined);
    // Once every durable projection is committed, dispatch before optional
    // notification/logging work so telemetry failures cannot strand the run.
    this.startDispatch(store, task, run);
    this.rearm();
    this.emitRunChanged(run);
    await this.domainLog('info', 'scheduled_task.occurrence.claimed', task, {
      run_id: run.id,
      trigger,
      scheduled_for: scheduledFor,
    });
    await this.domainLog('info', 'scheduled_task.run.queued', task, {
      run_id: run.id,
      trigger,
    });
    return { accepted: true, status: 'queued', runId };
  }

  private scheduleClaimRecovery(task: ScheduledAgentTask): void {
    this.deps.publishWake?.(
      agentTaskRef(task),
      new Date(this.now() + minIntervalMs()).toISOString(),
      'recovery',
    );
  }

  private advanceAutomaticOccurrence(
    entry: ScheduledAgentStateEntry,
    task: ScheduledAgentTask,
    scheduledFor: string,
  ): void {
    if (task.schedule.kind === 'once') {
      entry.completed_once = true;
      delete entry.next_run_at;
      return;
    }
    const next = nextScheduleInstants(task.schedule, scheduledFor, 1)[0];
    if (next) entry.next_run_at = next.instant;
    else delete entry.next_run_at;
  }

  private async recordSkippedOccurrence(
    store: ScopedScheduledTaskStore,
    stateFile: Awaited<ReturnType<ScopedScheduledTaskStore['readState']>>,
    stateKey: string,
    entry: ScheduledAgentStateEntry,
    task: ScheduledAgentTask,
    scheduledFor: string,
    trigger: ScheduledAgentRunRecord['trigger'],
    occurrenceKey: string,
    runId: ScheduledAgentRunId,
    reason: NonNullable<ScheduledAgentRunRecord['skipped_reason']>,
    coalescedOccurrenceCount?: number,
  ): Promise<void> {
    const now = new Date(this.now()).toISOString();
    const executionWorkspaceId =
      task.scope.kind === 'workspace'
        ? task.scope.workspace_id
        : task.scope.anchor_workspace_id;
    const skipped: ScheduledAgentRunRecord = {
      schema_version: 1,
      id: runId,
      task_scope: task.scope.kind,
      task_owner: 'user',
      task_id: task.id,
      execution_workspace_id: executionWorkspaceId,
      task_revision: task.revision,
      trigger,
      scheduled_for: scheduledFor,
      occurrence_key: occurrenceKey,
      task_snapshot: {
        scope: structuredClone(task.scope),
        name: task.name,
        prompt: task.prompt,
        schedule: structuredClone(task.schedule),
        permission_grants: structuredClone(task.permission_grants),
        permission_denies: structuredClone(task.permission_denies ?? []),
        inherited_permissions: task.inherited_permissions,
        ...(task.permission_authorities
          ? {
              permission_authorities:
                structuredClone(task.permission_authorities),
            }
          : {}),
        overlap_policy: task.overlap_policy,
        misfire_policy: task.misfire_policy,
      },
      status: 'skipped',
      queued_at: now,
      finished_at: now,
      skipped_reason: reason,
      ...(coalescedOccurrenceCount && coalescedOccurrenceCount > 0
        ? { coalesced_occurrence_count: coalescedOccurrenceCount }
        : {}),
    };
    await store.writeUserRun(skipped);
    this.advanceAutomaticOccurrence(entry, task, scheduledFor);
    stateFile.entries[stateKey] = entry;
    await store.writeState(stateFile);
    await this.writeIndex();
    this.rearm();
    this.emitRunChanged(skipped);
    await this.enforceHistoryLimit(store, task.id);
    await this.domainLog('info', 'scheduled_task.occurrence.skipped', task, {
      run_id: runId,
      scheduled_for: scheduledFor,
      reason,
    });
  }

  private startDispatch(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    run: ScheduledAgentRunRecord,
  ): void {
    if (this.activeDispatches.has(run.id)) return;
    const abort = new AbortController();
    const promise = this.dispatch(store, task, run, abort).finally(() => {
      this.activeDispatches.delete(run.id);
    });
    this.activeDispatches.set(run.id, { abort, promise });
    void promise.catch(() => {
      // dispatch persists and logs its own terminal result.
    });
  }

  private async dispatch(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    claimed: ScheduledAgentRunRecord,
    abortController: AbortController,
  ): Promise<void> {
    const workspaceId = claimed.execution_workspace_id;
    let timeout: NodeJS.Timeout | null = null;
    let transient = false;
    let run = claimed;
    try {
      await this.deps.workspaces.pin(workspaceId, {
        owner: 'scheduler-transient',
      });
      transient = true;
      await this.deps.log(
        'info',
        'scheduled_task.workspace.transient_activated',
        `transiently activated ${workspaceId}`,
        { workspace_id: workspaceId, task_id: task.id, run_id: run.id },
      );
      if (abortController.signal.aborted) {
        throw new ScheduledTaskDomainError(
          'scheduled_task_cancelled',
          SCHEDULED_RUN_CANCELLED_BEFORE_DISPATCH_MESSAGE,
        );
      }
      const enqueue = this.deps.enqueueScheduledAgentTask;
      if (!enqueue) {
        throw new ScheduledTaskDomainError(
          'scheduled_task_enqueue_failed',
          'scheduled autonomous runner is unavailable',
          true,
        );
      }
      const result = await enqueue({
        workspaceId,
        taskScope: claimed.task_scope,
        taskOwner: 'user',
        taskId: claimed.task_id,
        taskName: claimed.task_snapshot.name,
        taskRevision: claimed.task_revision,
        runId: run.id,
        scheduledFor: run.scheduled_for,
        initialMessages: [
          {
            role: 'user',
            content: renderScheduledTaskSeed({
              taskId: claimed.task_id,
              taskName: claimed.task_snapshot.name,
              runId: run.id,
              scheduledFor: run.scheduled_for,
              currentTime: new Date(this.now()).toISOString(),
              prompt: claimed.task_snapshot.prompt,
            }),
          },
        ],
        initialMessageDisplayText: claimed.task_snapshot.prompt,
        permissionCeiling: executionCeiling(claimed.task_snapshot),
        inheritedPermissions: claimed.task_snapshot.inherited_permissions,
        ...(claimed.task_snapshot.permission_authorities
          ? {
              permissionAuthorities:
                structuredClone(claimed.task_snapshot.permission_authorities),
            }
          : {}),
        awaitCompletion: true,
        abort: abortController.signal,
        onAccepted: async (sessionId) => {
          await this.withWrite(async () => {
            const persisted = await store.readUserRun(run.id);
            if (persisted?.status === 'cancelled') {
              run = persisted;
              return;
            }
            run = {
              ...run,
              session_id: sessionId,
            };
            await store.writeUserRun(run);
          });
          this.emitRunChanged(run);
        },
        onStarted: async (sessionId) => {
          timeout ??= setTimeout(() => abortController.abort(), runTimeoutMs());
          await this.withWrite(async () => {
            const persisted = await store.readUserRun(run.id);
            if (persisted?.status === 'cancelled') {
              run = persisted;
              return;
            }
            run = {
              ...run,
              status: 'running',
              session_id: sessionId,
              started_at: run.started_at ?? new Date(this.now()).toISOString(),
            };
            await store.writeUserRun(run);
          });
          this.emitRunChanged(run);
          await this.domainLog('info', 'scheduled_task.run.started', task, {
            run_id: run.id,
            session_id: sessionId,
          });
        },
      });
      const persistedAfterCompletion = await this.withWrite(() =>
        store.readUserRun(run.id),
      );
      const outputProjection =
        persistedAfterCompletion?.status === 'cancelled'
          ? {}
          : await this.projectRunOutput(task, run, result);
      run =
        persistedAfterCompletion?.status === 'cancelled'
          ? persistedAfterCompletion
          : finalizeAutonomousResult(
              run,
              result,
              this.now(),
              abortController.signal.aborted,
              this.stopped,
              outputProjection,
            );
      await this.domainLog(
        run.status === 'failed' ? 'error' : 'info',
        `scheduled_task.run.${run.status}`,
        task,
        {
          run_id: run.id,
          session_id: result.sessionId,
          ...(run.error ? scheduledRunErrorLogFields(run.error) : {}),
        },
      );
    } catch (error) {
      const caughtError = normalizeScheduledRunRejection(error);
      const persistedAfterError = await this.withWrite(() =>
        store.readUserRun(run.id),
      ).catch(async (readError) => {
        await this.deps
          .log(
            'error',
            'scheduled_task.run.read_after_error_failed',
            String(readError),
            {
              task_id: task.id,
              run_id: run.id,
              original_error: caughtError,
            },
          )
          .catch(() => undefined);
        return null;
      });
      let terminalError: NormalizedScheduledRunError | undefined;
      if (persistedAfterError?.status === 'cancelled') {
        run = persistedAfterError;
      } else {
        const timeoutTriggered = abortController.signal.aborted;
        terminalError = this.stopped
          ? {
              code: 'scheduled_task_interrupted',
              message: SCHEDULED_RUN_INTERRUPTED_MESSAGE,
              retryable: true,
              source: 'harness',
            }
          : timeoutTriggered
            ? {
                code: 'scheduled_task_run_timeout',
                message: SCHEDULED_RUN_TIMEOUT_MESSAGE,
                retryable: true,
                source: 'harness',
              }
            : caughtError;
        run = {
          ...run,
          status: this.stopped ? 'interrupted' : 'failed',
          finished_at: new Date(this.now()).toISOString(),
          error: scheduledRunErrorRecord(terminalError),
        };
      }
      const logSource = terminalError?.source ?? 'harness';
      await this.domainLog(
        run.status === 'cancelled' ? 'info' : 'error',
        `scheduled_task.run.${run.status}`,
        task,
        {
          run_id: run.id,
          ...(run.error
            ? scheduledRunErrorLogFields(run.error, logSource)
            : {}),
        },
      );
    } finally {
      if (timeout) clearTimeout(timeout);
      try {
        await this.withWrite(async () => {
          const persisted = await store.readUserRun(run.id);
          if (persisted?.status === 'cancelled') run = persisted;
          await store.writeUserRun(run);
          await this.clearActiveRun(store, run);
          await this.enforceHistoryLimit(store, task.id);
        });
      } catch (error) {
        await this.deps.log(
          'error',
          'scheduled_task.finalize.failed',
          String(error),
          { task_id: task.id, run_id: run.id },
        );
      }
      await this.persistRunNotificationSafely(run);
      this.emitRunChanged(run);
      if (transient) {
        await this.deps.workspaces
          .unpin(workspaceId, { owner: 'scheduler-transient' })
          .catch(async (error) => {
            await this.deps.log(
              'warn',
              'scheduled_task.workspace.transient_release_failed',
              String(error),
              { workspace_id: workspaceId, task_id: task.id, run_id: run.id },
            );
          });
        await this.deps.log(
          'info',
          'scheduled_task.workspace.transient_released',
          `released transient activation ${workspaceId}`,
          { workspace_id: workspaceId, task_id: task.id, run_id: run.id },
        );
      }
    }
  }

  private async clearActiveRun(
    store: ScopedScheduledTaskStore,
    run: ScheduledAgentRunRecord,
  ): Promise<void> {
    const task = await store.readUserTask(run.task_id);
    if (!task) return;
    const state = await store.readState();
    const stateKey = taskRefHash(agentTaskRef(task));
    const entry = state.entries[stateKey];
    if (!entry || entry.kind !== 'agent_calendar') return;
    if (entry.active_run_id !== run.id) return;
    delete entry.active_run_id;
    const pending = entry.pending_due_at;
    state.entries[stateKey] = entry;
    await store.writeState(state);
    try {
      await this.writeIndex();
    } catch (error) {
      this.scheduleClaimRecovery(task);
      throw error;
    }
    this.rearm();
    if (pending && task.enabled && !this.stopped) {
      void this.withWrite(() => this.claimCurrentPending(store, task.id)).catch(
        async (error) => {
          await this.deps.log(
            'error',
            'scheduled_task.pending.failed',
            String(error),
            { task_id: task.id, pending_due_at: pending },
          );
        },
      );
    }
  }

  /**
   * A pending claim is deliberately queued after the active-run finalizer.
   * Re-read both definition and state inside that queued write: delete,
   * disable, or update may have committed while the callback was waiting.
 */
  private async claimCurrentPending(
    store: ScopedScheduledTaskStore,
    taskId: ScheduledAgentTaskId,
  ): Promise<boolean> {
    const task = await store.readUserTask(taskId);
    if (!task?.enabled || this.stopped) return false;
    const state = await store.readState();
    const entry = state.entries[taskRefHash(agentTaskRef(task))];
    if (
      entry?.kind !== 'agent_calendar' ||
      entry.active_run_id ||
      !entry.pending_due_at ||
      Date.parse(entry.pending_due_at) > this.now()
    ) {
      return false;
    }
    await this.claim(
      store,
      task,
      entry.pending_due_at,
      'pending',
      entry.pending_manual_key,
      entry.pending_coalesced_count,
    );
    return true;
  }

  /**
   * Resume a durable queue_one occurrence that no longer has an active run.
   * This is primarily the graceful-shutdown recovery path: shutdown preserves
   * pending_due_at, while the interrupted active run is finalized before the
   * daemon exits.
 */
  private async planPending(runtime: RuntimeTask): Promise<boolean> {
    return this.claimCurrentPending(runtime.store, runtime.task.id);
  }

  /** Recover a claim whose run/state commit succeeded before index/dispatch. */
  private async resumeQueuedActiveRun(runtime: RuntimeTask): Promise<boolean> {
    const state = await runtime.store.readState();
    const entry = state.entries[taskRefHash(agentTaskRef(runtime.task))];
    if (entry?.kind !== 'agent_calendar' || !entry.active_run_id) return false;
    if (this.activeDispatches.has(entry.active_run_id)) return false;
    const run = await runtime.store.readUserRun(entry.active_run_id);
    if (!run || run.status !== 'queued' || run.session_id) return false;
    const task = await runtime.store.readUserTask(run.task_id);
    if (!task) return false;
    try {
      await this.writeIndex();
    } catch (error) {
      this.scheduleClaimRecovery(task);
      throw error;
    }
    await fs
      .unlink(
        path.join(
          this.deps.schedulerRoot,
          'journal',
          `claim_${run.id}.json`,
        ),
      )
      .catch(() => undefined);
    this.startDispatch(runtime.store, task, run);
    this.rearm();
    return true;
  }

  private async planDue(
    runtime: RuntimeTask,
    wakeReason: SchedulerWakeReason,
  ): Promise<void> {
    const task = await runtime.store.readUserTask(runtime.task.id);
    if (!task || !task.enabled) return;
    const state = await runtime.store.readState();
    const key = taskRefHash(agentTaskRef(task));
    const entry = state.entries[key];
    if (!entry || entry.kind !== 'agent_calendar' || !entry.next_run_at) return;
    const now = this.now();
    if (Date.parse(entry.next_run_at) > now) return;
    const workspaceId =
      task.scope.kind === 'workspace'
        ? task.scope.workspace_id
        : task.scope.anchor_workspace_id;
    if (!(await this.deps.workspaces.findById(workspaceId))) {
      this.deps.publishWake?.(agentTaskRef(task), null);
      await this.writeIndex();
      return;
    }
    let scheduledFor = entry.next_run_at;
    let trigger: ScheduledAgentRunRecord['trigger'] = 'schedule';
    let coalesced = 0;
    const latenessMs = now - Date.parse(scheduledFor);
    const isMisfire =
      latenessMs > 0 &&
      (wakeReason === 'recovery' || latenessMs > misfireGraceMs());
    if (isMisfire) {
      const latest = latestDueOccurrence(task, scheduledFor, now);
      scheduledFor = latest.scheduledFor;
      coalesced = latest.coalesced;
      if (task.misfire_policy === 'skip') {
        const { occurrenceKey, runId } = runIdentity(
          task,
          entry.schedule_fingerprint,
          scheduledFor,
        );
        await this.recordSkippedOccurrence(
          runtime.store,
          state,
          key,
          entry,
          task,
          scheduledFor,
          'misfire',
          occurrenceKey,
          runId,
          'misfire',
          coalesced,
        );
        return;
      }
      trigger = 'misfire';
    }
    await this.claim(
      runtime.store,
      task,
      scheduledFor,
      trigger,
      undefined,
      coalesced,
    );
  }

  private async refreshAll(): Promise<void> {
    this.tasks.clear();
    this.loadedWorkspaceIds.clear();
    const global = new ScopedScheduledTaskStore(this.deps.globalStoreRoot, {
      kind: 'global',
    });
    await this.loadStore(global);
    const workspaces = await this.deps.workspaces.list();
    for (const workspace of workspaces) {
      await this.loadStore(
        new ScopedScheduledTaskStore(
          path.join(workspace.root, '.a5', 'scheduled-tasks'),
          { kind: 'workspace', workspace_id: workspace.id },
        ),
      );
      this.loadedWorkspaceIds.add(workspace.id);
    }
    await this.writeIndex();
  }

  private async markRecoveryPending(): Promise<void> {
    this.recoveryPending.clear();
    const now = this.now();
    for (const [key, runtime] of this.tasks) {
      if (!runtime.task.enabled) continue;
      const state = await runtime.store.readState();
      const entry = state.entries[taskRefHash(agentTaskRef(runtime.task))];
      if (
        entry?.kind === 'agent_calendar' &&
        entry.next_run_at &&
        Date.parse(entry.next_run_at) < now
      ) {
        this.recoveryPending.add(key);
      }
    }
  }

  private async loadStore(store: ScopedScheduledTaskStore): Promise<void> {
    await store.pruneDeleted(this.now());
    const tasks = await store.listUserTasks();
    let state = await store.readState().catch(async (error) => {
      await this.deps.log(
        'warn',
        'scheduled_task.state.rebuilt',
        String(error),
        { scope: store.scope },
      );
      const rebuilt = emptyState(store.scope);
      await store.writeState(rebuilt);
      return rebuilt;
    });
    const liveKeys = new Set(
      tasks.map((task) => taskRefHash(agentTaskRef(task))),
    );
    let pruned = false;
    for (const [key, entry] of Object.entries(state.entries)) {
      if (entry.kind === 'agent_calendar' && !liveKeys.has(key)) {
        delete state.entries[key];
        pruned = true;
      }
    }
    if (pruned) {
      await store.writeState(state);
      state = await store.readState();
    }
    for (const task of tasks) {
      try {
        this.validateTask(task);
        normalizeAndValidateSchedule(
          task.schedule,
          task.created_at,
          minIntervalMs(),
        );
        await this.ensureState(store, task, false);
        this.installRuntime(store, task);
      } catch (error) {
        this.tasks.delete(canonicalTaskKey(agentTaskRef(task)));
        await this.deps.log(
          'warn',
          'scheduled_task.invalid_record',
          String(error),
          { scope: store.scope, task_id: task.id },
        );
      }
    }
  }

  private async beginMutationJournal(
    input: ScheduledTaskCommandInput,
    ref: Extract<SchedulerTaskRef, { kind: 'agent_calendar' }>,
    before: ScheduledAgentTask | null,
    after: ScheduledAgentTask | null,
    targetRevision: number,
  ): Promise<string> {
    const idempotencyKey = mutationIdempotencyKey(input);
    if (!idempotencyKey) {
      throw invalid('client_request_id is required for journaled mutations');
    }
    const file = this.mutationJournalPath(input);
    const record: MutationJournalRecord = {
      version: 1,
      ref,
      action: input.action as MutationJournalRecord['action'],
      idempotency_key: idempotencyKey,
      body_hash: mutationBodyHash(input),
      before_fingerprint: before ? sha256(stableJson(before)) : null,
      after_fingerprint: after ? sha256(stableJson(after)) : null,
      ...(before && after
        ? {
            schedule_changed:
              stableJson(before.schedule) !== stableJson(after.schedule),
          }
        : {}),
      target_revision: targetRevision,
      created_at: new Date(this.now()).toISOString(),
    };
    await atomicWriteJson(file, record);
    return file;
  }

  private async beginRunMutationJournal(
    input: ScheduledTaskCommandInput,
    ref: Extract<SchedulerTaskRef, { kind: 'agent_calendar' }>,
    details: Pick<
      MutationJournalRecord,
      | 'run_id'
      | 'scheduled_for'
      | 'active_run_id_before'
      | 'overlap_policy'
      | 'cancel_was_actionable'
    >,
  ): Promise<void> {
    const idempotencyKey = mutationIdempotencyKey(input);
    if (!idempotencyKey) {
      throw invalid('client_request_id is required for journaled mutations');
    }
    const record: MutationJournalRecord = {
      version: 1,
      ref,
      action: input.action as 'run_now' | 'cancel_run',
      idempotency_key: idempotencyKey,
      body_hash: mutationBodyHash(input),
      ...details,
      created_at: new Date(this.now()).toISOString(),
    };
    await atomicWriteJson(this.mutationJournalPath(input), record);
  }

  private mutationJournalPath(input: ScheduledTaskCommandInput): string {
    const idempotencyKey = mutationIdempotencyKey(input);
    // A client request id identifies one logical mutation. Keeping the path
    // independent of the action also catches retries that accidentally reuse
    // the id with a different body or operation.
    const id = sha256(idempotencyKey ?? 'non-idempotent').slice(0, 32);
    return path.join(
      this.deps.schedulerRoot,
      'journal',
      `mutation_${id}.json`,
    );
  }

  private async recoverMutationForInput(
    input: ScheduledTaskCommandInput,
    idempotencyKey: string,
    bodyHash: string,
  ): Promise<ScheduledTaskCommandResult | null> {
    const file = this.mutationJournalPath(input);
    const journal = await this.readMutationJournal(file);
    if (!journal) return null;
    if (
      journal.idempotency_key !== idempotencyKey ||
      journal.body_hash !== bodyHash
    ) {
      throw new ScheduledTaskDomainError(
        'idempotency_conflict',
        'client_request_id was already used for a different mutation',
      );
    }
    const result = await this.recoverMutationResult(journal);
    if (!result) {
      await fs.unlink(file).catch(() => undefined);
      return null;
    }
    await this.persistRecoveredIdempotency(journal, result);
    await fs.unlink(file).catch(() => undefined);
    return structuredClone(result);
  }

  private async recoverJournals(): Promise<void> {
    const journalDir = path.join(this.deps.schedulerRoot, 'journal');
    const names = await fs.readdir(journalDir).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const name of names) {
      const file = path.join(journalDir, name);
      if (/^mutation_[A-Za-z0-9._-]+\.json$/.test(name)) {
        const journal = await this.readMutationJournal(file);
        if (!journal) {
          await fs.unlink(file).catch(() => undefined);
          continue;
        }
        const existing = await this.readIdempotency(journal.idempotency_key);
        if (existing) {
          await fs.unlink(file).catch(() => undefined);
          continue;
        }
        const result = await this.recoverMutationResult(journal);
        if (result) {
          await this.persistRecoveredIdempotency(journal, result);
        }
        await fs.unlink(file).catch(() => undefined);
        continue;
      }
      if (
        /^claim_run_[A-Za-z0-9._-]+\.json$/.test(name) ||
        /^registration_[A-Za-z0-9._-]+\.json$/.test(name)
      ) {
        await fs.unlink(file).catch(() => undefined);
      }
    }
  }

  private async readMutationJournal(
    file: string,
  ): Promise<MutationJournalRecord | null> {
    const value = await fs
      .readFile(file, 'utf8')
      .then((raw) => JSON.parse(raw) as Partial<MutationJournalRecord>)
      .catch(() => null);
    if (
      value?.version !== 1 ||
      value.ref?.kind !== 'agent_calendar' ||
      ![
        'create',
        'update',
        'set_enabled',
        'delete',
        'run_now',
        'cancel_run',
      ].includes(
        String(value.action),
      ) ||
      typeof value.idempotency_key !== 'string' ||
      typeof value.body_hash !== 'string' ||
      typeof value.created_at !== 'string' ||
      (value.schedule_changed !== undefined &&
        typeof value.schedule_changed !== 'boolean')
    ) {
      return null;
    }
    if (
      ['create', 'update', 'set_enabled', 'delete'].includes(
        String(value.action),
      ) &&
      (value.before_fingerprint === undefined ||
        value.after_fingerprint === undefined ||
        typeof value.target_revision !== 'number')
    ) {
      return null;
    }
    if (
      value.action === 'run_now' &&
      (typeof value.run_id !== 'string' ||
        typeof value.scheduled_for !== 'string' ||
        (value.active_run_id_before !== undefined &&
          typeof value.active_run_id_before !== 'string') ||
        !['skip', 'queue_one'].includes(String(value.overlap_policy)))
    ) {
      return null;
    }
    if (
      value.action === 'cancel_run' &&
      (typeof value.run_id !== 'string' ||
        typeof value.cancel_was_actionable !== 'boolean')
    ) {
      return null;
    }
    return value as MutationJournalRecord;
  }

  private async recoverMutationResult(
    journal: MutationJournalRecord,
  ): Promise<ScheduledTaskCommandResult | null> {
    const store = await this.storeForScope(journal.ref.scope).catch(() => null);
    if (!store) return null;
    if (journal.action === 'run_now') {
      if (journal.active_run_id_before) {
        if (journal.overlap_policy === 'queue_one') {
          const state = await store.readState();
          const entry = state.entries[taskRefHash(journal.ref)];
          const pendingWasClaimed = (
            await store.listUserRuns(journal.ref.task_id)
          ).some(
            (run) =>
              run.trigger === 'pending' &&
              run.scheduled_for === journal.scheduled_for,
          );
          if (
            (entry?.kind !== 'agent_calendar' ||
              entry.pending_due_at !== journal.scheduled_for) &&
            !pendingWasClaimed
          ) {
            return null;
          }
          return {
            action: 'run_now',
            accepted: true,
            status: 'already_pending',
            run_id: journal.active_run_id_before,
          };
        }
        return {
          action: 'run_now',
          accepted: false,
          status: 'rejected',
          reason: 'scheduled_task_in_flight',
        };
      }
      const run = await store.readUserRun(journal.run_id!);
      if (!run) return null;
      return {
        action: 'run_now',
        accepted: true,
        status: 'queued',
        run_id: run.id,
      };
    }
    if (journal.action === 'cancel_run') {
      let run = await store.readUserRun(journal.run_id!);
      if (!run) return null;
      if (!journal.cancel_was_actionable) {
        return {
          action: 'cancel_run',
          cancelled: false,
          run_id: run.id,
          status: run.status,
        };
      }
      if (['queued', 'running'].includes(run.status)) {
        run = {
          ...run,
          status: 'cancelled',
          finished_at: new Date(this.now()).toISOString(),
          error: {
            code: 'scheduled_task_cancelled',
            message: 'cancelled by user',
            retryable: false,
          },
        };
        await store.writeUserRun(run);
        await this.clearActiveRun(store, run);
        await this.persistRunNotificationSafely(run);
        this.emitRunChanged(run);
      }
      if (run.status !== 'cancelled') {
        return {
          action: 'cancel_run',
          cancelled: false,
          run_id: run.id,
          status: run.status,
        };
      }
      return {
        action: 'cancel_run',
        cancelled: true,
        run_id: run.id,
        status: run.status,
      };
    }
    const task = await store.readUserTask(journal.ref.task_id);
    if (journal.action === 'delete') {
      if (task) return null;
      return {
        action: 'delete',
        deleted: true,
        task_id: journal.ref.task_id,
      };
    }
    if (
      !task ||
      journal.after_fingerprint === null ||
      sha256(stableJson(task)) !== journal.after_fingerprint
    ) {
      return null;
    }
    const scheduleChanged = journal.schedule_changed === true;
    const journalCreatedMs = Date.parse(journal.created_at);
    await this.ensureState(
      store,
      task,
      scheduleChanged,
      scheduleChanged && Number.isFinite(journalCreatedMs)
        ? journalCreatedMs
        : undefined,
    );
    this.installRuntime(store, task);
    await this.writeIndex();
    const view = await this.taskView(store, task);
    return journal.action === 'create'
      ? { action: 'create', task: view }
      : journal.action === 'update'
        ? { action: 'update', task: view }
        : { action: 'set_enabled', task: view };
  }

  private async persistRecoveredIdempotency(
    journal: MutationJournalRecord,
    result: ScheduledTaskCommandResult,
  ): Promise<void> {
    const record: IdempotencyRecord = {
      body_hash: journal.body_hash,
      result: structuredClone(result),
      created_at: journal.created_at,
    };
    this.idempotency.set(journal.idempotency_key, record);
    await atomicWriteJson(
      this.idempotencyPath(journal.idempotency_key),
      record,
    );
  }

  private installRuntime(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
  ): void {
    this.tasks.set(canonicalTaskKey(agentTaskRef(task)), { store, task });
  }

  private async recoverRuns(
    runtimes: Iterable<RuntimeTask> = this.tasks.values(),
  ): Promise<void> {
    for (const runtime of runtimes) {
      const runs = await runtime.store.listUserRuns(runtime.task.id);
      for (const persistedRun of runs) {
        let run = persistedRun;
        if (!['queued', 'running'].includes(run.status)) {
          await this.persistRunNotificationSafely(run);
          await this.clearActiveRun(runtime.store, run);
          continue;
        }
        const currentWorkspaceId =
          runtime.task.scope.kind === 'workspace'
            ? runtime.task.scope.workspace_id
            : runtime.task.scope.anchor_workspace_id;
        const executionChanged =
          run.execution_workspace_id !== currentWorkspaceId;
        const permissionsRevoked = grantsWereRemoved(
          run.task_snapshot.permission_grants,
          runtime.task.permission_grants,
        );
        if (
          ['queued', 'running'].includes(run.status) &&
          (executionChanged || permissionsRevoked)
        ) {
          const cancelled: ScheduledAgentRunRecord = {
            ...run,
            status: 'cancelled',
            finished_at: new Date(this.now()).toISOString(),
            error: {
              code: executionChanged
                ? 'scheduled_task_anchor_changed'
                : 'scheduled_task_permission_revoked',
              message: executionChanged
                ? 'execution anchor changed before recovery'
                : 'task permissions were narrowed before recovery',
              retryable: false,
            },
          };
          await runtime.store.writeUserRun(cancelled);
          await this.clearActiveRun(runtime.store, cancelled);
          await this.persistRunNotificationSafely(cancelled);
          this.emitRunChanged(cancelled);
          continue;
        }
        if (
          (run.status === 'queued' || run.status === 'running') &&
          !run.session_id
        ) {
          let recoveredSession: { id: string } | null = null;
          let sessionLookupSucceeded = false;
          try {
            recoveredSession =
              (await this.deps.findScheduledSessionByRunId?.(
                run.execution_workspace_id,
                run.id,
              )) ?? null;
            sessionLookupSucceeded = true;
          } catch (error) {
            await this.deps
              .log(
                'warn',
                'scheduled_task.recovery.session_lookup_failed',
                String(error),
                {
                  task_id: runtime.task.id,
                  run_id: run.id,
                  workspace_id: run.execution_workspace_id,
                },
              )
              .catch(() => undefined);
          }
          if (recoveredSession) {
            run = { ...run, session_id: recoveredSession.id };
            await runtime.store.writeUserRun(run);
          } else if (sessionLookupSucceeded && run.status === 'running') {
            run = { ...run, status: 'queued' };
            delete run.started_at;
            await runtime.store.writeUserRun(run);
          } else if (!sessionLookupSucceeded) {
            const interrupted: ScheduledAgentRunRecord = {
              ...run,
              status: 'interrupted',
              finished_at: new Date(this.now()).toISOString(),
              error: {
                code: 'scheduled_task_interrupted',
                message:
                  'could not verify scheduled session state after daemon restart',
                retryable: true,
              },
            };
            await runtime.store.writeUserRun(interrupted);
            await this.clearActiveRun(runtime.store, interrupted);
            await this.persistRunNotificationSafely(interrupted);
            this.emitRunChanged(interrupted);
            continue;
          }
        }
        if (run.status === 'queued' && !run.session_id) {
          await this.reconcileClaimState(
            runtime.store,
            runtime.task,
            run,
          );
          this.startDispatch(runtime.store, runtime.task, run);
          continue;
        }
        if (
          run.status === 'running' ||
          (run.status === 'queued' && run.session_id)
        ) {
          const interrupted: ScheduledAgentRunRecord = {
            ...run,
            status: 'interrupted',
            finished_at: new Date(this.now()).toISOString(),
            error: {
              code: 'scheduled_task_interrupted',
              message: 'daemon restarted while the scheduled run was active',
              retryable: false,
            },
          };
          await runtime.store.writeUserRun(interrupted);
          await this.clearActiveRun(runtime.store, interrupted);
          await this.persistRunNotificationSafely(interrupted);
          this.emitRunChanged(interrupted);
        }
      }
    }
  }

  private async reconcileClaimState(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    run: ScheduledAgentRunRecord,
  ): Promise<void> {
    const state = await store.readState();
    const key = taskRefHash(agentTaskRef(task));
    const entry = await this.stateEntry(store, task, state);
    entry.active_run_id = run.id;
    entry.last_claimed_at = run.queued_at;
    if (
      run.trigger !== 'manual' &&
      (!entry.next_run_at ||
        Date.parse(entry.next_run_at) <= Date.parse(run.scheduled_for))
    ) {
      this.advanceAutomaticOccurrence(entry, task, run.scheduled_for);
    }
    state.entries[key] = entry;
    await store.writeState(state);
    await this.writeIndex();
  }

  private async enforceHistoryLimit(
    store: ScopedScheduledTaskStore,
    taskId: ScheduledAgentTaskId,
  ): Promise<void> {
    const runs = await store.listUserRuns(taskId);
    const keep = scheduledTaskHistoryLimit();
    for (const run of runs.slice(keep)) {
      if (['queued', 'running'].includes(run.status)) continue;
      await store.archiveUserRun(run.id);
    }
  }

  private async ensureState(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    resetSchedule: boolean,
    resetAtMs?: number,
  ): Promise<ScheduledAgentStateEntry> {
    const state = await store.readState();
    const key = taskRefHash(agentTaskRef(task));
    const fingerprint = sha256(stableJson(task.schedule));
    const current = state.entries[key];
    let entry: ScheduledAgentStateEntry;
    if (
      current?.kind === 'agent_calendar' &&
      !resetSchedule &&
      current.schedule_fingerprint === fingerprint
    ) {
      entry = {
        ...current,
        revision: task.revision,
      };
    } else {
      const base =
        task.schedule.kind === 'once'
          ? Math.min(Date.parse(task.created_at), Date.parse(task.schedule.run_at))
          : resetSchedule
            ? (resetAtMs ?? this.now())
            : Date.parse(task.created_at);
      const first = nextScheduleInstants(
        task.schedule,
        new Date(base - 1).toISOString(),
        1,
      )[0];
      entry = {
        kind: 'agent_calendar',
        owner: 'user',
        task_id: task.id,
        revision: task.revision,
        schedule_fingerprint: fingerprint,
        ...(first ? { next_run_at: first.instant } : {}),
        ...(current?.kind === 'agent_calendar' && current.active_run_id
          ? { active_run_id: current.active_run_id }
          : {}),
      };
    }
    state.entries[key] = entry;
    await store.writeState(state);
    return entry;
  }

  private async stateEntry(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    state?: Awaited<ReturnType<ScopedScheduledTaskStore['readState']>>,
  ): Promise<ScheduledAgentStateEntry> {
    state ??= await store.readState();
    const value = state.entries[taskRefHash(agentTaskRef(task))];
    if (value?.kind === 'agent_calendar') return value;
    return this.ensureState(store, task, false);
  }

  private rearm(reason: SchedulerWakeReason = 'occurrence'): void {
    if (this.stopped) return;
    this.wakePublishTail = this.wakePublishTail
      .catch(() => undefined)
      .then(() => this.publishAllWakes(reason))
      .catch(async (error) => {
        await this.deps.log(
          'error',
          'scheduler.wakeup.arm_failed',
          String(error),
          {},
        );
      });
  }

  private async publishAllWakes(reason: SchedulerWakeReason): Promise<void> {
    for (const [key, runtime] of this.tasks) {
      const state = await runtime.store.readState();
      const entry = state.entries[taskRefHash(agentTaskRef(runtime.task))];
      const executionWorkspaceId =
        runtime.task.scope.kind === 'workspace'
          ? runtime.task.scope.workspace_id
          : runtime.task.scope.anchor_workspace_id;
      const anchorValid = Boolean(
        await this.deps.workspaces.findById(executionWorkspaceId),
      );
      const pendingWakeAt =
        entry?.kind === 'agent_calendar' && !entry.active_run_id
          ? entry.pending_due_at
          : undefined;
      const automaticWakeAt =
        entry?.kind === 'agent_calendar' ? entry.next_run_at : undefined;
      const nextWakeAt = earliestInstant(pendingWakeAt, automaticWakeAt);
      this.deps.publishWake?.(
        agentTaskRef(runtime.task),
        anchorValid &&
          runtime.task.enabled &&
          nextWakeAt
          ? nextWakeAt
          : null,
        pendingWakeAt && nextWakeAt === pendingWakeAt
          ? 'pending'
          : this.recoveryPending.has(key)
            ? 'recovery'
            : reason,
      );
    }
  }

  private async taskSummary(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
  ): Promise<ScheduledAgentTaskSummary> {
    const view = await this.taskView(store, task);
    return {
      id: view.id,
      name: view.name,
      ...(view.description ? { description: view.description } : {}),
      scope: view.task_scope,
      execution_workspace_id: view.execution_workspace_id,
      enabled: view.enabled,
      revision: view.revision,
      status: view.status,
      schedule: view.schedule,
      ...(view.next_run_at ? { next_run_at: view.next_run_at } : {}),
      ...(view.last_run ? { last_run: view.last_run } : {}),
    };
  }

  private async requireTaskView(
    store: ScopedScheduledTaskStore,
    taskId: ScheduledAgentTaskId,
  ): Promise<ScheduledAgentTaskView> {
    return this.taskView(store, await this.requireTask(store, taskId));
  }

  private async taskView(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    callerWorkspaceId?: string,
  ): Promise<ScheduledAgentTaskView> {
    const state = await store.readState();
    const entry = state.entries[taskRefHash(agentTaskRef(task))];
    const agentState = entry?.kind === 'agent_calendar' ? entry : undefined;
    const runs = await store.listUserRuns(task.id);
    const anchorValid =
      task.scope.kind === 'workspace' ||
      Boolean(await this.deps.workspaces.findById(task.scope.anchor_workspace_id));
    const status: ScheduledAgentTaskStatus = !anchorValid
      ? 'invalid_anchor'
      : !task.enabled
        ? 'paused'
        : agentState?.completed_once
          ? 'completed'
          : 'active';
    const previewFrom =
      agentState?.next_run_at &&
      Date.parse(agentState.next_run_at) < this.now()
        ? new Date(Date.parse(agentState.next_run_at) - 1).toISOString()
        : new Date(this.now()).toISOString();
    const nextOccurrences = nextScheduleInstants(task.schedule, previewFrom, 3, true);
    return {
      ...task,
      task_scope: task.scope.kind,
      execution_workspace_id:
        task.scope.kind === 'workspace'
          ? task.scope.workspace_id
          : task.scope.anchor_workspace_id,
      status,
      next_occurrences: nextOccurrences,
      ...(agentState?.next_run_at
        ? { next_run_at: agentState.next_run_at }
        : {}),
      ...(agentState?.active_run_id
        ? { active_run_id: agentState.active_run_id }
        : {}),
      ...(agentState?.pending_due_at
        ? { pending_due_at: agentState.pending_due_at }
        : {}),
      ...(runs[0] ? { last_run: runSummary(runs[0], callerWorkspaceId) } : {}),
    };
  }

  private async requireRunView(
    store: ScopedScheduledTaskStore,
    runId: ScheduledAgentRunId,
    callerWorkspaceId?: string,
  ): Promise<ScheduledAgentRunView> {
    const run = await store.readUserRun(runId);
    if (!run) throw notFound(`scheduled run not found: ${runId}`);
    const fullOutput = fullOutputLink(run, callerWorkspaceId);
    return {
      ...run,
      // The persisted path is relative to the EXECUTION workspace; spreading it
      // verbatim would hand a cross-workspace caller a path `read` resolves
      // against their own root. Replace it with the qualified
      // link so provenance survives and readability is stated, not implied.
      full_output_path: undefined,
      ...(fullOutput ? { full_output_link: fullOutput } : {}),
      ...(run.session_id
        ? {
            session_link: {
              workspace_id: run.execution_workspace_id,
              session_id: run.session_id,
              read_only: true,
            } as const,
          }
        : {}),
    };
  }

  private async requireTask(
    store: ScopedScheduledTaskStore,
    taskId: ScheduledAgentTaskId,
  ): Promise<ScheduledAgentTask> {
    const task = await store.readUserTask(taskId);
    if (!task) throw notFound(`scheduled task not found: ${taskId}`);
    return task;
  }

  private async storeForCommandScope(
    scope: 'workspace' | 'global',
    workspaceId?: string,
  ): Promise<ScopedScheduledTaskStore> {
    if (scope === 'global') {
      if (workspaceId !== undefined) await this.requireMountedWorkspace(workspaceId);
      return new ScopedScheduledTaskStore(this.deps.globalStoreRoot, {
        kind: 'global',
      });
    }
    if (!workspaceId) {
      throw new ScheduledTaskDomainError(
        'scheduled_task_invalid',
        'workspace_id is required for workspace scope',
      );
    }
    const workspace = await this.deps.workspaces.findById(workspaceId);
    if (!workspace) throw notFound(`workspace not found: ${workspaceId}`);
    return new ScopedScheduledTaskStore(
      path.join(workspace.root, '.a5', 'scheduled-tasks'),
      { kind: 'workspace', workspace_id: workspace.id },
    );
  }

  private async storeForScope(
    scope: { kind: 'workspace'; workspace_id: string } | { kind: 'global' },
  ): Promise<ScopedScheduledTaskStore> {
    return scope.kind === 'global'
      ? this.storeForCommandScope('global')
      : this.storeForCommandScope('workspace', scope.workspace_id);
  }

  private async requireMountedWorkspace(workspaceId: string): Promise<void> {
    if (!(await this.deps.workspaces.findById(workspaceId))) {
      throw notFound(`workspace not found: ${workspaceId}`);
    }
  }

  private validateCommandShape(input: ScheduledTaskCommandInput): void {
    if (!ALL_ACTIONS.has(input.action)) {
      throw invalidScheduledTaskFieldType(
        'action',
        input.action,
        `unsupported scheduled task action: ${String(input.action)}`,
      );
    }
    if (
      input.task_scope !== undefined &&
      input.task_scope !== 'workspace' &&
      input.task_scope !== 'global'
    ) {
      throw invalidScheduledTaskFieldType(
        'task_scope',
        input.task_scope,
        'task_scope must be workspace or global',
      );
    }
    for (const payload of [input.create, input.patch]) {
      if (payload && typeof payload === 'object' && 'permission_grants' in payload) {
        throw invalid(SCHEDULED_TASK_INHERITED_PERMISSIONS_MESSAGE);
      }
    }
    if (input.source_session_id !== undefined && (typeof input.source_session_id !== 'string' || !input.source_session_id)) {
      throw invalid(INHERITED_PERMISSION_SOURCE_ID_INVALID_MESSAGE);
    }
    const taskActions = new Set(['get', 'update', 'set_enabled', 'delete', 'run_now']);
    if (taskActions.has(input.action) && !input.task_id) {
      throw invalid('task_id is required');
    }
    if (input.action === 'create' && input.create === undefined) {
      throw invalid('create payload is required');
    }
    if (
      input.action === 'create' &&
      (input.create === null ||
        typeof input.create !== 'object' ||
        Array.isArray(input.create))
    ) {
      throw invalidScheduledTaskFieldType(
        'create',
        input.create,
        'create payload must be an object',
      );
    }
    if (input.action === 'update' && input.patch === undefined) {
      throw invalid('patch is required');
    }
    if (
      input.action === 'update' &&
      (input.patch === null ||
        typeof input.patch !== 'object' ||
        Array.isArray(input.patch))
    ) {
      throw invalidScheduledTaskFieldType(
        'patch',
        input.patch,
        'patch must be an object',
      );
    }
    if (
      input.action === 'update' &&
      input.patch &&
      Object.keys(input.patch).length === 0
    ) {
      throw invalid('patch must contain at least one field');
    }
    if (
      ['update', 'set_enabled', 'delete'].includes(input.action) &&
      (!Number.isInteger(input.expected_revision) ||
        (input.expected_revision ?? 0) < 1)
    ) {
      throw invalidScheduledTaskFieldType(
        'expected_revision',
        input.expected_revision,
        'expected_revision must be a positive integer',
      );
    }
    if (input.action === 'set_enabled' && typeof input.enabled !== 'boolean') {
      throw invalidScheduledTaskFieldType(
        'enabled',
        input.enabled,
        'enabled must be a boolean',
      );
    }
    if (['get_run', 'cancel_run'].includes(input.action) && !input.run_id) {
      throw invalid('run_id is required');
    }
    if (
      SCHEDULED_TASK_MUTATION_ACTIONS.has(input.action) &&
      (typeof input.client_request_id !== 'string' ||
        input.client_request_id.length === 0)
    ) {
      throw invalid('client_request_id is required for mutations');
    }
  }

  private validateTask(task: ScheduledAgentTask): void {
    if (typeof task.name !== 'string') {
      throw invalid('name must be a string');
    }
    const nameLength = [...task.name.trim()].length;
    if (
      nameLength < 1 ||
      nameLength > 80 ||
      /[\u0000-\u001F\u007F]/.test(task.name)
    ) {
      throw invalid('name must contain 1-80 visible characters');
    }
    if (
      task.description !== undefined &&
      (typeof task.description !== 'string' ||
        [...task.description].length > 400)
    ) {
      throw invalid('description must be a string of at most 400 characters');
    }
    if (
      typeof task.prompt !== 'string' ||
      !task.prompt.trim() ||
      [...task.prompt].length > 20_000
    ) {
      throw invalid('prompt must contain 1-20000 characters');
    }
    if (typeof task.enabled !== 'boolean') {
      throw invalid('enabled must be a boolean');
    }
    if (!Array.isArray(task.permission_grants)) {
      throw invalid('permission_grants must be an array');
    }
    if (
      task.permission_authorities !== undefined
      && !Array.isArray(task.permission_authorities)
    ) {
      throw invalid('permission_authorities must be an array');
    }
    if (!['skip', 'queue_one'].includes(task.overlap_policy)) {
      throw invalid('overlap_policy must be skip or queue_one');
    }
    if (!['run_once', 'skip'].includes(task.misfire_policy)) {
      throw invalid('misfire_policy must be run_once or skip');
    }
    for (const grant of task.permission_grants) {
      if (!grant || typeof grant.pattern !== 'string') {
        throw invalid('each permission grant must contain a pattern string');
      }
      const pattern = grant.pattern.trim();
      if (
        !pattern ||
        pattern === '*' ||
        pattern === '**' ||
        /^scheduled_task\(/.test(pattern) ||
        /^request_user_input\(/.test(pattern)
      ) {
        throw invalid(`permission grant is not allowed: ${grant.pattern}`);
      }
      if (
        grant.rationale !== undefined &&
        (typeof grant.rationale !== 'string' ||
          [...grant.rationale].length > 200)
      ) {
        throw invalid(
          'permission grant rationale must be a string of at most 200 characters',
        );
      }
    }
    if (task.permission_authorities !== undefined) {
      try {
        validateDelegatedPermissionAuthorities(
          executionCeiling(task),
          task.permission_authorities,
        );
      } catch {
        throw invalid('permission_authorities do not match permission_grants');
      }
    }
  }

  private async inheritPermissions(input: ScheduledTaskCommandInput, workspaceId: string): Promise<import('../../permissions/delegation.js').InheritedExecutionPermissions> {
    if (!this.deps.inheritPermissions) throw invalid(INHERITED_PERMISSION_UNAVAILABLE_MESSAGE);
    const sourceSessionId = input.actor.kind === 'assistant'
      ? input.actor.session_id : input.source_session_id;
    return this.deps.inheritPermissions(workspaceId, sourceSessionId);
  }

  private async validateAutonomousPermissionCeiling(
    workspaceId: string,
    grants: ScheduledAgentTask['permission_grants'],
  ): Promise<void> {
    if (!this.deps.validateAutonomousPermissionCeiling) return;
    try {
      await this.deps.validateAutonomousPermissionCeiling(
        workspaceId,
        grants.map((grant) => ({
          effect: 'allow',
          pattern: grant.pattern,
        })),
      );
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : String(error));
    }
  }

  private assertRevision(
    task: ScheduledAgentTask,
    expectedRevision: number | undefined,
  ): void {
    if (task.revision === expectedRevision) return;
    throw new ScheduledTaskDomainError(
      'scheduled_task_revision_conflict',
      `scheduled task revision conflict: expected ${expectedRevision}, actual ${task.revision}`,
      true,
      {
        task_id: task.id,
        expected_revision: expectedRevision,
        actual_revision: task.revision,
      },
    );
  }

  private async cancelActiveForTask(
    store: ScopedScheduledTaskStore,
    task: ScheduledAgentTask,
    reason: string,
  ): Promise<void> {
    const state = await store.readState();
    const entry = state.entries[taskRefHash(agentTaskRef(task))];
    if (entry?.kind !== 'agent_calendar' || !entry.active_run_id) return;
    this.activeDispatches.get(entry.active_run_id)?.abort.abort();
    const cancelled =
      (await this.deps.cancelScheduledAgentTask?.(
        entry.active_run_id,
        reason,
      )) ?? false;
    const run = await store.readUserRun(entry.active_run_id);
    if (!run || !['queued', 'running'].includes(run.status)) return;
    const next: ScheduledAgentRunRecord = {
      ...run,
      status: 'cancelled',
      finished_at: new Date(this.now()).toISOString(),
      error: {
        code: 'scheduled_task_cancelled',
        message: reason,
        retryable: false,
      },
    };
    await store.writeUserRun(next);
    if (!cancelled) await this.clearActiveRun(store, next);
    await this.persistRunNotificationSafely(next);
    this.emitRunChanged(next);
  }

  private async writeIndex(): Promise<void> {
    const run = this.indexWriteTail.then(
      () => this.writeIndexInner(),
      () => this.writeIndexInner(),
    );
    this.indexWriteTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async writeIndexInner(): Promise<void> {
    const indexPath = path.join(this.deps.schedulerRoot, 'task-index.json');
    let index: ScheduledTaskIndex = { version: 1, entries: {} };
    try {
      const parsed = JSON.parse(await fs.readFile(indexPath, 'utf8')) as ScheduledTaskIndex;
      if (parsed.version === 1 && parsed.entries) index = parsed;
    } catch {
      // Missing/corrupt index is a rebuildable cache.
    }
    for (const [key, value] of Object.entries(index.entries)) {
      if (value.ref.kind === 'agent_calendar') delete index.entries[key];
    }
    for (const runtime of this.tasks.values()) {
      const state = await runtime.store.readState();
      const ref = agentTaskRef(runtime.task);
      const entry = state.entries[taskRefHash(ref)];
      if (entry?.kind !== 'agent_calendar') continue;
      const executionWorkspaceId =
        runtime.task.scope.kind === 'workspace'
          ? runtime.task.scope.workspace_id
          : runtime.task.scope.anchor_workspace_id;
      const anchorValid = Boolean(
        await this.deps.workspaces.findById(executionWorkspaceId),
      );
      const shouldIndex =
        anchorValid && Boolean(runtime.task.enabled && entry.next_run_at) ||
        Boolean(entry.active_run_id || entry.pending_due_at);
      if (!shouldIndex) continue;
      index.entries[taskRefHash(ref)] = {
        ref,
        definition_fingerprint: sha256(stableJson(runtime.task)),
        ...(entry.next_run_at ? { next_wake_at: entry.next_run_at } : {}),
        ...(entry.active_run_id
          ? { active_run_ids: [entry.active_run_id] }
          : {}),
        ...(entry.pending_due_at
          ? { pending_due_at: entry.pending_due_at }
          : {}),
        execution_workspace_id: executionWorkspaceId,
      };
    }
    await atomicWriteJson(indexPath, index);
  }

  private emitTaskChanged(task: ScheduledAgentTask, status: string): void {
    this.deps.onChanged?.('task', {
      task_scope: task.scope.kind,
      owner: 'user',
      ...(task.scope.kind === 'workspace'
        ? { workspace_id: task.scope.workspace_id }
        : {}),
      execution_workspace_id:
        task.scope.kind === 'workspace'
          ? task.scope.workspace_id
          : task.scope.anchor_workspace_id,
      task_id: task.id,
      revision: task.revision,
      status,
      changed_at: new Date(this.now()).toISOString(),
    });
  }

  private emitRunChanged(run: ScheduledAgentRunRecord): void {
    this.deps.onChanged?.('run', {
      task_scope: run.task_scope,
      owner: 'user',
      ...(run.task_scope === 'workspace'
        ? { workspace_id: run.execution_workspace_id }
        : {}),
      execution_workspace_id: run.execution_workspace_id,
      task_id: run.task_id,
      run_id: run.id,
      status: run.status,
      changed_at: new Date(this.now()).toISOString(),
    });
  }

  private async persistRunNotification(
    run: ScheduledAgentRunRecord,
  ): Promise<void> {
    const write = this.notificationWriteTail.then(
      () => this.persistRunNotificationInner(run),
      () => this.persistRunNotificationInner(run),
    );
    this.notificationWriteTail = write.then(() => undefined, () => undefined);
    await write;
  }

  private async persistRunNotificationInner(
    run: ScheduledAgentRunRecord,
  ): Promise<void> {
    if (!this.deps.persistRunNotification) return;
    await this.deps.persistRunNotification(run);
  }

  private async persistRunNotificationSafely(
    run: ScheduledAgentRunRecord,
  ): Promise<void> {
    await this.persistRunNotification(run).catch(async (error) => {
      await this.deps
        .log(
          'warn',
          'scheduled_task.notification.failed',
          String(error),
          {
            task_id: run.task_id,
            run_id: run.id,
            workspace_id: run.execution_workspace_id,
          },
        )
        .catch(() => undefined);
    });
  }

  private async domainLog(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    task: ScheduledAgentTask,
    fields: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.log(level, event, `${event}: ${task.id}`, {
      adapter: 'agent_calendar',
      scheduler_scope: task.scope.kind,
      owner: 'user',
      task_id: task.id,
      revision: task.revision,
      execution_workspace_id:
        task.scope.kind === 'workspace'
          ? task.scope.workspace_id
          : task.scope.anchor_workspace_id,
      ...fields,
    });
  }

  private withWrite<T>(fn: () => Promise<T>): Promise<T> {
    if (this.deps.serializeWrite) return this.deps.serializeWrite(fn);
    const run = this.writeTail.then(fn, fn);
    this.writeTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Build the record's output projection, persisting the full final text first
   * when the preview truncates it.
   *
   * `output_truncated` and `full_output_path` are only ever set together with an
   * actual truncation, so an untruncated preview keeps the record shape it always
   * had. When persistence is unavailable or fails we still declare
   * `output_truncated: true` — the model should know its preview is partial even
   * when we cannot offer it the rest.
 */
  private async projectRunOutput(
    task: ScheduledAgentTask,
    run: ScheduledAgentRunRecord,
    result: ScheduledAgentCompletion,
  ): Promise<ScheduledRunOutputProjection> {
    const full = result.finalText;
    if (!full) return {};
    const maxChars = outputPreviewChars();
    if (full.length <= maxChars) return { output_preview: full };

    const projection: ScheduledRunOutputProjection = {
      output_preview: full.slice(0, maxChars),
      output_truncated: true,
    };
    if (!this.deps.persistFullRunOutput || !result.sessionId) return projection;

    try {
      const path = await this.deps.persistFullRunOutput(
        run.execution_workspace_id,
        result.sessionId,
        full,
      );
      if (path) projection.full_output_path = path;
    } catch (error) {
      await this.domainLog(
        'warn',
        'scheduled_task.run.full_output_persist_failed',
        task,
        {
          run_id: run.id,
          session_id: result.sessionId,
          error_message: error instanceof Error ? error.message : String(error),
        },
      ).catch(() => undefined);
    }
    return projection;
  }
}

/**
 * Qualify a run's persisted output path with the workspace it resolves against
 * . `callerWorkspaceId` is the querying session's workspace; when
 * it is unknown we refuse to claim readability rather than guess.
 */
function fullOutputLink(
  run: ScheduledAgentRunRecord,
  callerWorkspaceId?: string,
): ScheduledAgentRunFullOutputLink | undefined {
  if (!run.full_output_path) return undefined;
  return {
    workspace_id: run.execution_workspace_id,
    path: run.full_output_path,
    readable_here: callerWorkspaceId === run.execution_workspace_id,
  };
}

function runSummary(
  run: ScheduledAgentRunRecord,
  callerWorkspaceId?: string,
): ScheduledAgentRunSummary {
  const fullOutput = fullOutputLink(run, callerWorkspaceId);
  return {
    id: run.id,
    task_id: run.task_id,
    status: run.status,
    trigger: run.trigger,
    scheduled_for: run.scheduled_for,
    queued_at: run.queued_at,
    execution_workspace_id: run.execution_workspace_id,
    ...(run.started_at ? { started_at: run.started_at } : {}),
    ...(run.finished_at ? { finished_at: run.finished_at } : {}),
    ...(run.session_id ? { session_id: run.session_id } : {}),
    ...(run.output_preview ? { output_preview: run.output_preview } : {}),
    ...(run.output_truncated ? { output_truncated: run.output_truncated } : {}),
    ...(fullOutput ? { full_output_link: fullOutput } : {}),
    ...(run.skipped_reason ? { skipped_reason: run.skipped_reason } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}

interface NormalizedScheduledRunError {
  code: string;
  message: string;
  retryable: boolean;
  source: A5ErrorSource;
}

function normalizeScheduledRunRejection(
  error: unknown,
): NormalizedScheduledRunError {
  if (error instanceof ScheduledTaskDomainError) {
    return {
      code: error.code,
      message: error.message || SCHEDULED_RUN_UNKNOWN_ERROR_MESSAGE,
      retryable: error.retryable,
      source: 'harness',
    };
  }

  const a5Error = extractA5Error(error);
  if (a5Error) {
    return {
      code: a5Error.code,
      message: a5Error.message || SCHEDULED_RUN_UNKNOWN_ERROR_MESSAGE,
      retryable: a5Error.retryable,
      source: a5Error.source,
    };
  }

  if (error instanceof Error) {
    return {
      code: 'scheduled_task_enqueue_failed',
      message: error.message || SCHEDULED_RUN_UNKNOWN_ERROR_MESSAGE,
      retryable: true,
      source: 'harness',
    };
  }

  const primitiveMessage =
    typeof error === 'string' ||
    typeof error === 'number' ||
    typeof error === 'bigint' ||
    typeof error === 'boolean'
      ? String(error).trim()
      : '';
  return {
    code: 'scheduled_task_enqueue_failed',
    message: primitiveMessage || SCHEDULED_RUN_UNKNOWN_ERROR_MESSAGE,
    retryable: true,
    source: 'harness',
  };
}

function scheduledRunErrorRecord(
  error: NormalizedScheduledRunError,
): NonNullable<ScheduledAgentRunRecord['error']> {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
  };
}

function scheduledRunErrorLogFields(
  error: NonNullable<ScheduledAgentRunRecord['error']>,
  source: A5ErrorSource = 'harness',
): Record<string, unknown> {
  return {
    error_message: error.message,
    error: { ...error, source },
  };
}

/**
 * How a run's final text is projected into its durable record.
 * Resolved by the caller because persisting the full text is async, while
 * {@link finalizeAutonomousResult} stays a pure status mapper.
 */
interface ScheduledRunOutputProjection {
  output_preview?: string;
  output_truncated?: boolean;
  full_output_path?: string;
}

function finalizeAutonomousResult(
  run: ScheduledAgentRunRecord,
  result: ScheduledAgentCompletion,
  now: number,
  timeoutTriggered: boolean,
  stopped: boolean,
  output: ScheduledRunOutputProjection = {},
): ScheduledAgentRunRecord {
  const common = {
    ...run,
    session_id: result.sessionId,
    finished_at: new Date(now).toISOString(),
    ...(result.stopReason ? { stop_reason: result.stopReason } : {}),
    ...output,
  };
  if (stopped) {
    return {
      ...common,
      status: 'interrupted',
      error: {
        code: 'scheduled_task_interrupted',
        message: SCHEDULED_RUN_INTERRUPTED_MESSAGE,
        retryable: true,
      },
    };
  }
  if (timeoutTriggered) {
    return {
      ...common,
      status: 'failed',
      error: {
        code: 'scheduled_task_run_timeout',
        message: SCHEDULED_RUN_TIMEOUT_MESSAGE,
        retryable: true,
      },
    };
  }
  if (result.stopReason === 'cancelled') {
    return {
      ...common,
      status: 'cancelled',
      error: {
        code: 'scheduled_task_cancelled',
        message: SCHEDULED_RUN_CANCELLED_MESSAGE,
        retryable: false,
      },
    };
  }
  if (
    result.stopReason === 'end_turn' ||
    result.stopReason === 'max_tokens' ||
    result.stopReason === 'stop_sequence'
  ) {
    return { ...common, status: 'completed' };
  }
  return {
    ...common,
    status: 'failed',
    error: {
      code: 'scheduled_task_run_failed',
      message: renderScheduledRunFailedMessage(result.stopReason),
      retryable: true,
    },
  };
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined) return 50;
  if (!Number.isInteger(limit) || limit < 1) throw invalid('limit must be positive');
  return Math.min(limit, 100);
}

function decodeCursor(cursor?: string): number {
  if (cursor === undefined) return 0;
  const value = Number(cursor);
  if (!Number.isInteger(value) || value < 0) throw invalid('invalid cursor');
  return value;
}

function requireTaskId(input: ScheduledTaskCommandInput): ScheduledAgentTaskId {
  if (!input.task_id?.startsWith('task_')) throw invalid('invalid task_id');
  return input.task_id as ScheduledAgentTaskId;
}

function requireRunId(input: ScheduledTaskCommandInput): ScheduledAgentRunId {
  if (!input.run_id?.startsWith('run_')) throw invalid('invalid run_id');
  return input.run_id as ScheduledAgentRunId;
}

function mutationIdempotencyKey(input: ScheduledTaskCommandInput): string | null {
  if (!SCHEDULED_TASK_MUTATION_ACTIONS.has(input.action)) return null;
  return `${input.actor.kind}:${input.client_request_id}`;
}

function mutationBodyHash(input: ScheduledTaskCommandInput): string {
  return sha256(stableJson({ ...input, actor: input.actor }));
}

function runIdentity(
  task: ScheduledAgentTask,
  scheduleFingerprint: string,
  scheduledFor: string,
  manualKey?: string,
): {
  occurrenceKey: string;
  runId: ScheduledAgentRunId;
} {
  const occurrenceIdentity =
    manualKey !== undefined
      ? `manual:${manualKey}`
      : task.schedule.kind === 'cron'
        ? scheduleLocalLabel(task.schedule, scheduledFor)
        : new Date(Date.parse(scheduledFor)).toISOString();
  const occurrenceKey = sha256(
    `${canonicalTaskKey(agentTaskRef(task))}\n${scheduleFingerprint}\n${occurrenceIdentity}`,
  );
  return {
    occurrenceKey,
    runId: `run_${sha256(
      `${canonicalTaskKey(agentTaskRef(task))}\n${occurrenceKey}`,
    ).slice(0, 32)}` as ScheduledAgentRunId,
  };
}

function latestDueOccurrence(
  task: ScheduledAgentTask,
  firstDueAt: string,
  now: number,
): { scheduledFor: string; coalesced: number } {
  if (task.schedule.kind === 'once') {
    return { scheduledFor: firstDueAt, coalesced: 0 };
  }
  if (task.schedule.kind === 'interval') {
    const elapsed = Math.max(0, now - Date.parse(firstDueAt));
    const coalesced = Math.floor(elapsed / task.schedule.every_ms);
    return {
      scheduledFor: new Date(
        Date.parse(firstDueAt) + coalesced * task.schedule.every_ms,
      ).toISOString(),
      coalesced,
    };
  }
  const latest = latestCronOccurrence(
    task.schedule.expression,
    task.schedule.timezone,
    firstDueAt,
    now,
  );
  return {
    scheduledFor: latest.instant,
    coalesced: Math.max(0, latest.occurrenceCount - 1),
  };
}

function grantsWereRemoved(
  before: ScheduledAgentTask['permission_grants'],
  after: ScheduledAgentTask['permission_grants'],
): boolean {
  const next = new Set(after.map((grant) => grant.pattern));
  return before.some((grant) => !next.has(grant.pattern));
}

function normalizeGrants(
  value: ScheduledAgentTask['permission_grants'],
): ScheduledAgentTask['permission_grants'] {
  if (!Array.isArray(value)) {
    throw invalid('permission_grants must be an array');
  }
  return value.map((grant) => {
    if (
      !grant ||
      typeof grant !== 'object' ||
      typeof grant.pattern !== 'string'
    ) {
      throw invalid('each permission grant must contain a pattern string');
    }
    return {
      pattern: grant.pattern.trim(),
      ...(grant.rationale !== undefined
        ? { rationale: grant.rationale }
        : {}),
    };
  });
}

const PERMISSION_TOOL_NAME = /^[A-Za-z0-9_.:-]+$/;
const KNOWN_PERMISSION_TOOL_INPUT_SCHEMAS: Readonly<
  Record<string, unknown>
> = {
  bash: BASH_TOOL.input_schema,
  edit: FILE_MUTATION_PERMISSION_INPUT_SCHEMA,
  read: READ_TOOL.input_schema,
  skill: SKILL_TOOL.input_schema,
  web_fetch: WEB_FETCH_TOOL.input_schema,
  web_search: WEB_SEARCH_TOOL.input_schema,
  write: FILE_MUTATION_PERMISSION_INPUT_SCHEMA,
};

type PermissionGrantErrorReason =
  | 'invalid_pattern'
  | 'invalid_tool_name'
  | 'invalid_tool_arguments'
  | 'tool_arguments_schema_mismatch'
  | 'non_canonical_serialization';

function validateCanonicalPermissionGrants(
  grants: ScheduledAgentTask['permission_grants'],
): void {
  for (const grant of grants) {
    const submitted = grant.pattern.trim();
    let parsed: ReturnType<typeof parsePattern>;
    try {
      parsed = parsePattern(submitted);
    } catch {
      throw invalidPermissionGrant(submitted, 'invalid_pattern');
    }

    if (!PERMISSION_TOOL_NAME.test(parsed.tool)) {
      throw invalidPermissionGrant(submitted, 'invalid_tool_name');
    }

    // A bare tool name and the permission runtime's explicit whole-tool
    // wildcards are canonical permission rules without a concrete args object.
    if (
      parsed.argPattern === undefined ||
      parsed.argPattern === '*' ||
      parsed.argPattern === '**'
    ) {
      continue;
    }

    let args: unknown;
    try {
      args = JSON.parse(parsed.argPattern);
    } catch {
      throw invalidPermissionGrant(
        submitted,
        'invalid_tool_arguments',
        parsed.tool,
      );
    }
    if (
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args)
    ) {
      throw invalidPermissionGrant(
        submitted,
        'invalid_tool_arguments',
        parsed.tool,
      );
    }

    const toolInputSchema =
      KNOWN_PERMISSION_TOOL_INPUT_SCHEMAS[parsed.tool];
    if (
      toolInputSchema !== undefined &&
      !matchesJsonSchema(args, toolInputSchema)
    ) {
      throw invalidPermissionGrant(
        submitted,
        'tool_arguments_schema_mismatch',
        parsed.tool,
      );
    }

    const canonicalPattern = `${parsed.tool}(${stableStringify(args)})`;
    if (submitted !== canonicalPattern) {
      throw invalidPermissionGrant(
        submitted,
        'non_canonical_serialization',
        parsed.tool,
      );
    }
  }
}

function invalidPermissionGrant(
  submittedPattern: string,
  reason: PermissionGrantErrorReason,
  toolName?: string,
): ScheduledTaskDomainError {
  const toolInputSchema = toolName
    ? KNOWN_PERMISSION_TOOL_INPUT_SCHEMAS[toolName]
    : undefined;
  const requiredFormat = toolName
    ? `${toolName}(<stable JSON object matching tool_input_schema>)`
    : '<actual available tool name>(<stable JSON object matching that tool input schema>)';
  const reasonMessage =
    reason === 'invalid_tool_name'
      ? 'the submitted tool name is not valid'
      : reason === 'invalid_tool_arguments'
        ? 'the submitted tool arguments are not a JSON object'
        : reason === 'tool_arguments_schema_mismatch'
          ? 'the submitted tool arguments do not match tool_input_schema'
          : reason === 'non_canonical_serialization'
            ? 'the submitted tool arguments are not serialized in stable key order'
            : 'the submitted permission pattern is not valid';
  return invalid(
    `permission grant ${JSON.stringify(
      submittedPattern,
    )} is invalid: ${reasonMessage}; required format is ${requiredFormat}`,
    {
      submitted_pattern: submittedPattern,
      reason,
      ...(toolName ? { tool_name: toolName } : {}),
      required_format: requiredFormat,
      ...(toolInputSchema !== undefined
        ? { tool_input_schema: toolInputSchema }
        : {}),
    },
  );
}

function matchesJsonSchema(value: unknown, schemaValue: unknown): boolean {
  if (
    !schemaValue ||
    typeof schemaValue !== 'object' ||
    Array.isArray(schemaValue)
  ) {
    return true;
  }
  const schema = schemaValue as {
    type?: unknown;
    const?: unknown;
    enum?: unknown;
    oneOf?: unknown;
    anyOf?: unknown;
    allOf?: unknown;
    properties?: unknown;
    required?: unknown;
    additionalProperties?: unknown;
    items?: unknown;
  };

  if (
    schema.const !== undefined &&
    stableStringify(value) !== stableStringify(schema.const)
  ) {
    return false;
  }
  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some(
      (entry) => stableStringify(entry) === stableStringify(value),
    )
  ) {
    return false;
  }
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.filter((entry) => matchesJsonSchema(value, entry)).length !== 1
  ) {
    return false;
  }
  if (
    Array.isArray(schema.anyOf) &&
    !schema.anyOf.some((entry) => matchesJsonSchema(value, entry))
  ) {
    return false;
  }
  if (
    Array.isArray(schema.allOf) &&
    !schema.allOf.every((entry) => matchesJsonSchema(value, entry))
  ) {
    return false;
  }

  const acceptedTypes = Array.isArray(schema.type)
    ? schema.type
    : schema.type === undefined
      ? []
      : [schema.type];
  if (
    acceptedTypes.length > 0 &&
    !acceptedTypes.some(
      (type) =>
        typeof type === 'string' &&
        jsonValueMatchesSchemaType(value, type),
    )
  ) {
    return false;
  }

  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const record = value as Record<string, unknown>;
    const properties =
      schema.properties &&
      typeof schema.properties === 'object' &&
      !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    if (
      Array.isArray(schema.required) &&
      schema.required.some(
        (field) =>
          typeof field === 'string' &&
          !Object.prototype.hasOwnProperty.call(record, field),
      )
    ) {
      return false;
    }
    for (const [field, fieldValue] of Object.entries(record)) {
      const propertySchema = properties[field];
      if (
        propertySchema !== undefined &&
        !matchesJsonSchema(fieldValue, propertySchema)
      ) {
        return false;
      }
      if (
        propertySchema === undefined &&
        schema.additionalProperties === false
      ) {
        return false;
      }
    }
  }

  if (
    Array.isArray(value) &&
    schema.items !== undefined &&
    !value.every((entry) => matchesJsonSchema(entry, schema.items))
  ) {
    return false;
  }
  return true;
}

function jsonValueMatchesSchemaType(value: unknown, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      );
    case 'integer':
      return Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    default:
      return typeof value === type;
  }
}

function invalidScheduledTaskFieldType(
  field: string,
  value: unknown,
  message: string,
): ScheduledTaskDomainError {
  const expectedSchema =
    field === 'create' || field === 'patch'
      ? SCHEDULED_TASK_INPUT_SCHEMA.$defs?.[field]
      : SCHEDULED_TASK_INPUT_SCHEMA.properties?.[field];
  return invalid(message, {
    reason: 'invalid_field_type',
    tool_name: 'scheduled_task',
    field,
    received_type: jsonValueType(value),
    ...(expectedSchema !== undefined
      ? { expected_schema: expectedSchema }
      : {}),
    tool_input_schema: SCHEDULED_TASK_TOOL.input_schema,
  });
}

function jsonValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function withoutDescription(
  _task: ScheduledAgentTask,
): Record<string, never> {
  return {};
}

function minIntervalMs(): number {
  return envOrDefault(
    'A5_SCHEDULED_TASK_MIN_INTERVAL_MS',
    DEFAULT_SCHEDULED_TASK_MIN_INTERVAL_MS,
  );
}

function misfireGraceMs(): number {
  return envOrDefault(
    'A5_SCHEDULED_TASK_MISFIRE_GRACE_MS',
    DEFAULT_SCHEDULED_TASK_MISFIRE_GRACE_MS,
  );
}

function maxPerScope(): number {
  return envOrDefault('A5_SCHEDULED_TASK_MAX_PER_SCOPE', DEFAULT_MAX_PER_SCOPE);
}

function runTimeoutMs(): number {
  return envOrDefault('A5_SCHEDULED_TASK_RUN_TIMEOUT_MS', DEFAULT_RUN_TIMEOUT_MS);
}

export function scheduledTaskHistoryLimit(): number {
  return envOrDefault('A5_SCHEDULED_TASK_HISTORY_LIMIT', DEFAULT_HISTORY_LIMIT);
}

function outputPreviewChars(): number {
  return envOrDefault(
    'A5_SCHEDULED_TASK_OUTPUT_PREVIEW_CHARS',
    DEFAULT_OUTPUT_PREVIEW_CHARS,
  );
}

function envOrDefault(name: string, fallback: number): number {
  return envPositiveInt(name) ?? fallback;
}

function earliestInstant(
  left: string | undefined,
  right: string | undefined,
): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(left) <= Date.parse(right) ? left : right;
}

function invalid(
  message: string,
  details: Record<string, unknown> = {},
): ScheduledTaskDomainError {
  return new ScheduledTaskDomainError(
    'scheduled_task_invalid',
    message,
    false,
    details,
  );
}

function notFound(message: string): ScheduledTaskDomainError {
  return new ScheduledTaskDomainError('scheduled_task_not_found', message);
}

function executionCeiling(task: Pick<ScheduledAgentTask, 'permission_grants' | 'permission_denies'>): PermissionRule[] {
  return [...task.permission_grants.map((grant) => ({ effect: 'allow' as const, pattern: grant.pattern })), ...(task.permission_denies ?? [])];
}
