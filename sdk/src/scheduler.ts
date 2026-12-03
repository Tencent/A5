// @a5/sdk/scheduler — adaptive plugin scheduler types.
// Plugin authors describe `scheduled_tasks` in their PluginManifest. The
// daemon-global SchedulerService (one instance per daemon process) owns *when* to actually fire each task. Plugins ONLY
// describe cadence + provide `probe(ctx)` and `run(ctx)` handlers.
// Scheduled tasks are daemon-global: the daemon scheduler
// dedups by (plugin, task_id). A single poll iteration covers workspaces
// selected by `workspace_selector`, but every probe / run still dispatches
// to the *target workspace's own pluginHost*.
// Three triggers:
//   - 'manual': user-initiated; bypasses idle/safety gates and failure cooldown
//   - 'idle': satisfied when probe returns needs_run AND quiet-after-interactive +
//                min_since_last_run gates are clear
//   - 'safety': satisfied when probe returns needs_run AND min_since_last_run gate
//                is clear; ignores quiet-after-interactive (保底触发)
// Single-flight:
//   When `execution.single_flight = true`, scheduler holds one task-level lock
//   shared by manual / idle / safety. manual hitting an in-flight run is
//   queued (FIFO) and returned `status: 'queued'` rather than dropped.
//   idle / safety hitting in-flight are skipped (avoid unbounded buildup).
// Transient pin:
//   `activation_required: 'transient_pin'` (default) lets scheduler temporarily
//   activate dormant workspaces via WorkspaceSupervisor.pin/unpin. The user
//   never sees an extra state — the workspace appears dormant before and
//   (usually) after, unless the user explicitly activates it during the run.

import type { SemanticRebuildStatusView } from './aci.js';

/** Trigger source for a single run dispatch. */
export type ScheduledTaskTrigger = 'manual' | 'idle' | 'safety';

/**
 * Selector controlling which workspaces a daemon scheduled-task poll covers.
 */
export type ScheduledTaskWorkspaceSelector = 'all' | 'active';

/**
 * Dormant-workspace handling policy:
 *   - 'transient_pin' (default): scheduler calls `WorkspaceSupervisor.pin(id)`
 *     before dispatching probe / run, and `unpin(id)` afterwards. If the user
 *     activates the workspace mid-run, scheduler refrains from auto-unpin.
 *   - 'active_only': only run for workspaces that are already active; dormant
 *     workspaces are skipped entirely (no transient pin attempt).
 */
export type ScheduledTaskActivationRequired = 'transient_pin' | 'active_only';

export interface ScheduledTaskTriggers {
  manual?: { enabled: boolean };
  idle?: {
    enabled: boolean;
    /** No new interactive session within this window (ms). */
    quiet_after_interactive_ms: number;
    /** Minimum gap between consecutive runs (ms). */
    min_since_last_run_ms: number;
  };
  safety?: {
    enabled: boolean;
    /** Saftey-net minimum interval (ms). */
    min_since_last_run_ms: number;
  };
}

/** Serial execution: one run per (plugin, task_id) at a time, batching all due workspaces. */
export interface ScheduledTaskExecutionSerial {
  allow_parallel: false;
  mode: 'serial_batch';
  /**
   * When true, scheduler holds one task-level in-flight lock shared by
   * manual / idle / safety; manual that arrives during in-flight is FIFO-queued
   * (returned `status: 'queued'`), idle / safety are skipped.
 */
  single_flight?: boolean;
}

/** Parallel execution: one independent dispatch per workspace, capped concurrency. */
export interface ScheduledTaskExecutionParallel {
  allow_parallel: true;
  mode: 'parallel_workspace';
  max_concurrent_workspaces: number;
  /**
   * When true, only one batch is allowed globally even in parallel mode.
   * Additional manual / idle / safety arrivals follow the same queue / skip rule
   * as serial single-flight.
 */
  single_flight?: boolean;
}

export type ScheduledTaskExecution =
  | ScheduledTaskExecutionSerial
  | ScheduledTaskExecutionParallel;

export interface ScheduledTaskPolicy {
  /** Which workspaces the daemon should ask this task to consider. Default 'all'. */
  workspace_selector?: ScheduledTaskWorkspaceSelector;
  /** Regular poll cadence (ms). */
  poll_interval_ms: number;
  /** Lower bound on poll interval (defense). Default 60_000. */
  min_poll_interval_ms?: number;
  triggers: ScheduledTaskTriggers;
  execution: ScheduledTaskExecution;
  /** Failure cooldown for idle/safety (ms). manual ignores this. */
  failure_cooldown_ms?: number;
  /** Default 'transient_pin'. See type doc above. */
  activation_required?: ScheduledTaskActivationRequired;
}

/** One scheduled-task registration record carried in PluginManifest. */
export interface ScheduledTaskRegistration {
  /** Plugin-local task id; routed via (plugin, task_id) by daemon scheduler. */
  id: string;
  policy: ScheduledTaskPolicy;
  /** Soft per-call timeout for probe/run dispatches (ms). Default 30 minutes. */
  timeout_ms?: number;
  /** Run dispatch override. 0 disables only the outer run wait timeout. */
  run_timeout_ms?: number;
}

/** Per-workspace state slice exposed to plugin probe via ctx.state.workspaces[id]. */
export interface ScheduledTaskWorkspaceStateView {
  last_run_started_at?: string;
  last_run_completed_at?: string;
  last_success_at?: string;
  last_failure_at?: string;
  last_interactive_session_at?: string;
  /** Increments each interactive session spawn after last_success_at. */
  interactive_sessions_since_success?: number;
  consecutive_failures?: number;
}

export interface PluginAdaptiveLastRun {
  run_id: string;
  trigger: ScheduledTaskTrigger;
  status: 'completed' | 'failed' | 'skipped';
  started_at: string;
  finished_at: string;
  error_message?: string;
}

export interface ScheduledTaskPublicStatus {
  registered: boolean;
  plugin: string;
  task_id: string;
  workspace_id: string;
  in_flight: boolean;
  run_id?: string;
  trigger?: ScheduledTaskTrigger;
  queued: boolean;
  queue_position?: number;
  workspace: ScheduledTaskWorkspaceStateView;
  last_run?: PluginAdaptiveLastRun;
}

/** Read-only state snapshot scheduler hands to plugin probes. */
export interface ScheduledTaskStateView {
  last_polled_at?: string;
  next_poll_after_at?: string;
  workspaces: Record<string, ScheduledTaskWorkspaceStateView>;
}

export interface ScheduledTaskProbeContext {
  task_id: string;
  workspace_ids: string[];
  /** ISO 8601 instant `Date.now()` was sampled. */
  now: string;
  /** Read-only state snapshot. Plugins MUST NOT mutate. */
  state: ScheduledTaskStateView;
}

/** Plugin probe result per workspace. */
export interface ScheduledWorkspaceCandidate {
  workspace_id: string;
  /** Plugin's verdict — does this workspace have work worth processing? */
  needs_run: boolean;
}

export interface ScheduledTaskProbeResult {
  /** Subset of `ctx.workspace_ids`; usually only entries with needs_run=true. */
  candidates: ScheduledWorkspaceCandidate[];
  /** Optional advisory back-off for this task's next poll (ms). */
  next_poll_after_ms?: number;
}

export interface ScheduledTaskRunContext {
  task_id: string;
  trigger: ScheduledTaskTrigger;
  run_id: string;
  /** ISO 8601 instant scheduler decided to dispatch this run. */
  now: string;
  /** Optional manual-trigger metadata supplied by the daemon caller. */
  metadata?: Record<string, unknown>;
  workspaces: Array<{
    workspace_id: string;
    candidate: ScheduledWorkspaceCandidate;
  }>;
}

export interface ScheduledTaskWorkspaceResult {
  status: 'ok' | 'skipped' | 'failed';
  completed_at?: string;
  error_message?: string;
}

export interface ScheduledTaskRunResult {
  status: 'ok' | 'partial' | 'skipped' | 'failed';
  workspace_results: Record<string, ScheduledTaskWorkspaceResult>;
  /** Optional advisory back-off for this task's next poll (ms). */
  next_poll_after_ms?: number;
}

export type ScheduledTaskProbeHandler = (
  ctx: ScheduledTaskProbeContext,
) => Promise<ScheduledTaskProbeResult> | ScheduledTaskProbeResult;

export type ScheduledTaskRunHandler = (
  ctx: ScheduledTaskRunContext,
) => Promise<ScheduledTaskRunResult> | ScheduledTaskRunResult;

export interface ScheduledTaskStatusContext {
  task_id: string;
  workspace_id: string;
  now: string;
}

export type ScheduledTaskStatusResult = {
  kind: 'semantic_rebuild';
  state: SemanticRebuildStatusView;
};

export type ScheduledTaskStatusHandler = (
  ctx: ScheduledTaskStatusContext,
) => Promise<ScheduledTaskStatusResult> | ScheduledTaskStatusResult;

export interface ScheduledTaskRequestContext {
  task_id: string;
  workspace_id: string;
  now: string;
  metadata?: Record<string, unknown>;
}

export interface ScheduledTaskRequestResult {
  accepted: boolean;
  request_id: string;
  added: boolean;
}

/** Persist user-requested task work in the plugin's own authority before scheduling it. */
export type ScheduledTaskRequestHandler = (
  ctx: ScheduledTaskRequestContext,
) => Promise<ScheduledTaskRequestResult> | ScheduledTaskRequestResult;
