import type {
  PermissionRule,
  ScheduledTaskTrigger,
  ScheduledTaskWorkspaceStateView,
} from '@a5/sdk';
import type { DelegatedPermissionAuthority } from '../../permissions/types.js';
import { SCHEDULED_TASK_ACTIONS } from './prompts.js';

/** Legacy in-process grant-review metadata, ignored by new task creation. */
export const SCHEDULED_TASK_PERMISSION_AUTHORITIES: unique symbol = Symbol(
  'a5.scheduled_task.permission_authorities',
);

export type SchedulerTaskScope =
  | { kind: 'workspace'; workspace_id: string }
  | { kind: 'global' };

export type SchedulerTaskRef =
  | {
      kind: 'core_proposal';
      workspace_id: string;
      operation: 'close_aci_epoch' | 'drain_capacity' | 'analyze' | 'expire_sweep';
    }
  | {
      kind: 'plugin_adaptive';
      scope: SchedulerTaskScope;
      owner: { kind: 'plugin' };
      plugin: string;
      task_id: string;
    }
  | {
      kind: 'agent_calendar';
      scope: SchedulerTaskScope;
      owner: { kind: 'user'; user_id: 'local' };
      task_id: ScheduledAgentTaskId;
    };

export type ScheduledAgentTaskId = `task_${string}`;
export type ScheduledAgentRunId = `run_${string}`;

export type ScheduledAgentTaskScope =
  | { kind: 'workspace'; workspace_id: string }
  | { kind: 'global'; anchor_workspace_id: string };

export type ScheduledAgentSchedule =
  | { kind: 'once'; run_at: string }
  | { kind: 'interval'; every_ms: number; anchor_at?: string }
  | { kind: 'cron'; expression: string; timezone: string };

export interface ScheduledAgentGrant {
  pattern: string;
  rationale?: string;
}

export type ScheduledAgentTaskActor =
  | { kind: 'user'; client: 'gui' | 'tui' | 'other_acp' }
  | { kind: 'assistant'; session_id: string; tool_use_id: string };

export interface ScheduledAgentTask {
  schema_version: 1;
  id: ScheduledAgentTaskId;
  owner: { kind: 'user'; user_id: 'local' };
  scope: ScheduledAgentTaskScope;
  name: string;
  description?: string;
  prompt: string;
  schedule: ScheduledAgentSchedule;
  enabled: boolean;
  permission_grants: ScheduledAgentGrant[];
  permission_denies?: PermissionRule[];
  inherited_permissions?: boolean;
  /** Absent on legacy tasks, whose grants retain frozen compatibility. */
  permission_authorities?: DelegatedPermissionAuthority[];
  overlap_policy: 'skip' | 'queue_one';
  misfire_policy: 'run_once' | 'skip';
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: ScheduledAgentTaskActor;
  updated_by: ScheduledAgentTaskActor;
}

export type ScheduledAgentRunStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'skipped';

export interface ScheduledAgentRunRecord {
  schema_version: 1;
  id: ScheduledAgentRunId;
  task_scope: 'workspace' | 'global';
  task_owner: 'user';
  task_id: ScheduledAgentTaskId;
  execution_workspace_id: string;
  task_revision: number;
  trigger: 'schedule' | 'manual' | 'misfire' | 'pending';
  scheduled_for: string;
  occurrence_key: string;
  task_snapshot: {
    scope: ScheduledAgentTaskScope;
    name: string;
    prompt: string;
    schedule: ScheduledAgentSchedule;
    permission_grants: ScheduledAgentGrant[];
    permission_denies?: PermissionRule[];
    inherited_permissions?: boolean;
    permission_authorities?: DelegatedPermissionAuthority[];
    overlap_policy: ScheduledAgentTask['overlap_policy'];
    misfire_policy: ScheduledAgentTask['misfire_policy'];
  };
  status: ScheduledAgentRunStatus;
  queued_at: string;
  started_at?: string;
  finished_at?: string;
  session_id?: string;
  stop_reason?: string;
  error?: { code: string; message: string; retryable: boolean };
  output_preview?: string;
  /**
   * True when `output_preview` is a truncation of a longer final text
   * . Absent on records written before this field existed — treat
   * absence as "not truncated", since without a full-output reference there is
   * nowhere to read more from anyway.
 */
  output_truncated?: boolean;
  /**
   * Workspace-relative path to the verbatim full final text, **resolved against
   * `execution_workspace_id`** — not against whoever queries the run. Projections
   * must therefore qualify it with its workspace rather than handing it out bare;
   * see {@link ScheduledAgentRunFullOutputLink}.
 */
  full_output_path?: string;
  skipped_reason?: 'misfire' | 'overlap' | 'task_disabled' | 'rate_limit';
  coalesced_occurrence_count?: number;
}

export interface ScheduledAgentStateEntry {
  kind: 'agent_calendar';
  owner: 'user';
  task_id: ScheduledAgentTaskId;
  revision: number;
  schedule_fingerprint: string;
  next_run_at?: string;
  completed_once?: boolean;
  active_run_id?: ScheduledAgentRunId;
  pending_due_at?: string;
  /** Preserves run_now identity while a queue_one slot waits behind an active run. */
  pending_manual_key?: string;
  pending_coalesced_count?: number;
  last_claimed_at?: string;
}

export interface PluginAdaptiveStateEntry {
  kind: 'plugin_adaptive';
  owner: 'plugin';
  plugin: string;
  task_id: string;
  registration_fingerprint: string;
  last_polled_at?: string;
  next_poll_after_at?: string;
  workspaces: Record<string, PluginAdaptiveWorkspaceState>;
  active_run_ids?: string[];
}

export type PluginAdaptiveLastRun = import('@a5/sdk').PluginAdaptiveLastRun;

export interface PluginAdaptiveWorkspaceState
  extends ScheduledTaskWorkspaceStateView {
  /** Latest source-durable result for this workspace; not exposed to probes. */
  last_run?: PluginAdaptiveLastRun;
}

export interface ScopedScheduledTaskStateFile {
  version: 2;
  scope: SchedulerTaskScope;
  entries: Record<string, ScheduledAgentStateEntry | PluginAdaptiveStateEntry>;
}

export interface ScheduledTaskIndex {
  version: 1;
  entries: Record<string, {
    ref: SchedulerTaskRef;
    definition_fingerprint: string;
    next_wake_at?: string;
    active_run_ids?: string[];
    pending_due_at?: string;
    execution_workspace_id?: string;
  }>;
}

export interface ScheduledAgentTaskSummary {
  id: ScheduledAgentTaskId;
  name: string;
  description?: string;
  scope: 'workspace' | 'global';
  execution_workspace_id: string;
  enabled: boolean;
  revision: number;
  status: ScheduledAgentTaskStatus;
  schedule: ScheduledAgentSchedule;
  next_run_at?: string;
  last_run?: ScheduledAgentRunSummary;
}

export type ScheduledAgentTaskStatus =
  | 'active'
  | 'paused'
  | 'completed'
  | 'invalid'
  | 'invalid_anchor'
  | 'deleted';

export interface ScheduledOccurrenceView {
  instant: string;
  display_time: string;
  timezone: string;
}

/**
 * Where a truncated run's verbatim full output lives.
 *
 * The path is workspace-relative, and `read` resolves such paths against the
 * *calling* session's workspace — so a global task's result, queried from a
 * different workspace, must not be handed out as a bare path: it would name a
 * file the caller cannot open, or worse, a different file that happens to exist.
 * `readable_here` states plainly whether this caller can dereference it, and
 * `workspace_id` preserves the provenance either way. Mirrors the existing
 * `session_link` shape on the run view.
 */
export interface ScheduledAgentRunFullOutputLink {
  /** The workspace the path resolves against — the run's execution workspace. */
  workspace_id: string;
  /** Workspace-relative path to the verbatim full final text. */
  path: string;
  /** True only when the querying session's workspace is `workspace_id`. */
  readable_here: boolean;
}

export interface ScheduledAgentRunSummary {
  id: ScheduledAgentRunId;
  task_id: ScheduledAgentTaskId;
  status: ScheduledAgentRunStatus;
  trigger: ScheduledAgentRunRecord['trigger'];
  scheduled_for: string;
  queued_at: string;
  started_at?: string;
  finished_at?: string;
  session_id?: string;
  output_preview?: string;
  /** See {@link ScheduledAgentRunRecord.output_truncated}. */
  output_truncated?: boolean;
  /** Workspace-qualified reference to the full final text. */
  full_output_link?: ScheduledAgentRunFullOutputLink;
  /** Which workspace actually ran this occurrence — a global task may be queried from elsewhere. */
  execution_workspace_id: string;
  skipped_reason?: ScheduledAgentRunRecord['skipped_reason'];
  error?: ScheduledAgentRunRecord['error'];
}

export interface ScheduledAgentTaskView extends ScheduledAgentTask {
  task_scope: 'workspace' | 'global';
  execution_workspace_id: string;
  status: ScheduledAgentTaskStatus;
  next_run_at?: string;
  next_occurrences: ScheduledOccurrenceView[];
  active_run_id?: ScheduledAgentRunId;
  pending_due_at?: string;
  last_run?: ScheduledAgentRunSummary;
}

export interface ScheduledAgentRunView extends ScheduledAgentRunRecord {
  session_link?: {
    workspace_id: string;
    session_id: string;
    read_only: true;
  };
}

export type ScheduledTaskAction = (typeof SCHEDULED_TASK_ACTIONS)[number];

export const SCHEDULED_TASK_READ_ACTIONS: ReadonlySet<string> = new Set([
  'list',
  'get',
  'list_runs',
  'get_run',
]);

export const SCHEDULED_TASK_MUTATION_ACTIONS: ReadonlySet<string> = new Set(
  SCHEDULED_TASK_ACTIONS.filter(
    (action) => !SCHEDULED_TASK_READ_ACTIONS.has(action),
  ),
);

export interface ScheduledTaskCreateInput {
  name: string;
  description?: string;
  prompt: string;
  schedule: ScheduledAgentSchedule;
  enabled?: boolean;
  overlap_policy?: 'skip' | 'queue_one';
  misfire_policy?: 'run_once' | 'skip';
  anchor_workspace_id?: string;
}

export interface ScheduledTaskPatchInput {
  name?: string;
  description?: string | null;
  prompt?: string;
  schedule?: ScheduledAgentSchedule;
  overlap_policy?: 'skip' | 'queue_one';
  misfire_policy?: 'run_once' | 'skip';
  anchor_workspace_id?: string;
}

export interface ScheduledTaskCommandInput {
  action: ScheduledTaskAction;
  task_scope?: 'workspace' | 'global';
  /** Owner workspace for workspace scope; current/anchor workspace for global create. */
  workspace_id?: string;
  task_id?: string;
  run_id?: string;
  expected_revision?: number;
  create?: ScheduledTaskCreateInput;
  patch?: ScheduledTaskPatchInput;
  enabled?: boolean;
  cursor?: string;
  limit?: number;
  client_request_id?: string;
  actor: ScheduledAgentTaskActor;
  /** Optional GUI source, validated in the execution workspace. */
  source_session_id?: string;
  /** Cannot arrive over JSON; populated by the permission runtime. */
  [SCHEDULED_TASK_PERMISSION_AUTHORITIES]?: DelegatedPermissionAuthority[];
}

export type ScheduledTaskCommandResult =
  | { action: 'list'; tasks: ScheduledAgentTaskSummary[]; next_cursor?: string }
  | {
      action: 'get' | 'create' | 'update' | 'set_enabled';
      task: ScheduledAgentTaskView;
    }
  | { action: 'delete'; deleted: true; task_id: string }
  | {
      action: 'run_now';
      accepted: boolean;
      status: 'queued' | 'running' | 'already_pending' | 'rejected';
      run_id?: string;
      reason?: string;
    }
  | { action: 'list_runs'; runs: ScheduledAgentRunSummary[]; next_cursor?: string }
  | { action: 'get_run'; run: ScheduledAgentRunView }
  | {
      action: 'cancel_run';
      cancelled: boolean;
      run_id: string;
      status: string;
    };

export interface EnqueueScheduledAgentTaskInput {
  workspaceId: string;
  taskScope: 'workspace' | 'global';
  taskOwner: 'user';
  taskId: string;
  taskName: string;
  taskRevision: number;
  runId: string;
  scheduledFor: string;
  initialMessages: import('@a5/sdk').LLMMessage[];
  /** Clean user-visible seed text; excludes the model-only unattended envelope. */
  initialMessageDisplayText: string;
  permissionCeiling: PermissionRule[];
  permissionAuthorities?: DelegatedPermissionAuthority[];
  inheritedPermissions?: boolean;
  awaitCompletion: true;
  abort?: AbortSignal;
  /** Persist the accepted session id while the durable run remains queued. */
  onAccepted?: (sessionId: string) => Promise<void>;
  /** Transition the durable run to running after an execution slot is acquired. */
  onStarted?: (sessionId: string) => Promise<void>;
}

export interface ScheduledTaskDomainErrorShape {
  code: string;
  retryable: boolean;
  message: string;
  details?: Record<string, unknown>;
}

export class ScheduledTaskDomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable = false,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ScheduledTaskDomainError';
  }

  toJSON(): ScheduledTaskDomainErrorShape {
    return {
      code: this.code,
      retryable: this.retryable,
      message: this.message,
      ...(Object.keys(this.details).length > 0 ? { details: this.details } : {}),
    };
  }
}
