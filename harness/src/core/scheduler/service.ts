// SchedulerService — daemon-global authority for plugin adaptive and
// user-owned calendar Agent tasks.
//
// This is the implementation. The service:
//   - is a SINGLE instance per daemon process (decoupled from workspace
//     lifecycle); plugin modules still load per-workspace, but every task
//     they declare in `manifest.scheduled_tasks` registers to *this* service
//     via `registerPluginTasks(workspaceId, bridge, manifest)`.
//   - polls every registered task on its `poll_interval_ms` cadence; per
//     poll, it dispatches `host/probe_scheduled_task` to the *target
//     workspace's own pluginHost bridge* (no cross-workspace bridge sharing).
//   - if a target workspace is currently dormant and the task's
//     `activation_required === 'transient_pin'` (default), the service calls
//     `WorkspaceSupervisor.pin(id)` to bring it active just for probe / run,
//     then `unpin(id)` afterward. If the user explicitly activates that
//     workspace mid-run, the service refrains from unpinning (it inspects
//     the current active set immediately before unpinning to avoid yanking
//     the workspace away from the user).
//   - applies idle / safety / manual trigger gates on top of plugin probe
//     output. Plugin owns the "is there work to do" decision (`needs_run`);
//     scheduler owns the "is it time" decision (last-run / quiet-after-
//     interactive / failure cooldown).
//   - when a task declares `execution.single_flight = true`, scheduler holds
//     a single (plugin, task_id) in-flight lock shared by manual / idle /
//     safety. manual hitting an in-flight run is queued FIFO and returned
//     `status: 'queued'`; idle / safety hitting in-flight are skipped.
//   - migrates state v1 into the unified global scoped store; user
//     tasks use the same state/index codec under their owner namespace.
//
// Things this file deliberately does NOT do:
//   - countdown / setInterval-style timers (the legacy mode is gone).
//   - per-tick env-var games. Each dispatch goes through `PluginHostBridge`
//     for the target workspace, which already binds workspace identity.
//   - workspace catch-up logic — `WorkspaceSupervisor.pin` already does that.
//
// WorkspaceManager now tracks user and scheduler-transient owners with
// reference counts, so overlapping plugin/Agent leases cannot tear down one
// another and a mid-run user activation survives the transient release.
// AND no user-driven activation happened in the meantime (we track the
// initial-active set per pin).

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { EventEmitter } from 'node:events';
import type {
  PermissionRule,
  PluginManifest,
  ScheduledTaskActivationRequired,
  ScheduledTaskPolicy,
  PluginAdaptiveLastRun,
  ScheduledTaskProbeResult,
  ScheduledTaskRegistration,
  ScheduledTaskPublicStatus,
  ScheduledTaskRunResult,
  ScheduledTaskStateView,
  ScheduledTaskTrigger,
  ScheduledTaskWorkspaceStateView,
  ScheduledWorkspaceCandidate,
} from '@a5/sdk';
import type { PluginHostBridge } from '../plugin-host/bridge.js';
import type { LogWriter } from '../logging/index.js';
import {
  childOf,
  currentTrace,
  withFreshTrace,
} from '../logging/tracer.js';
import type { WorkspaceManager } from '../workspace/index.js';
import {
  atomicWriteFile,
  atomicWriteJson,
} from '../../shared/atomic-write.js';
import { shortId } from '../../shared/ids.js';
import { envPositiveInt } from '../../shared/env.js';
import { SerialQueue } from '../../shared/with-timeout.js';
import { xdgConfigA5 } from '../daemon/xdg.js';
import { AgentCalendarAdapter } from './adapters/agent-calendar.js';
import type {
  EnqueueScheduledAgentTaskInput,
  ScheduledAgentRunRecord,
  ScheduledTaskCommandInput,
  ScheduledTaskCommandResult,
} from './agent/types.js';
import {
  canonicalTaskKey,
  stableJson,
  sha256,
  taskRefHash,
} from './agent/identity.js';
import { ScopedScheduledTaskStore } from './scoped-store.js';
import type {
  PluginAdaptiveStateEntry,
  PluginAdaptiveWorkspaceState,
  SchedulerTaskRef,
  ScheduledTaskIndex,
} from './agent/types.js';
import {
  orderDueWakesForDispatch,
  WakeupQueue,
  type SchedulerWake,
  type SchedulerWakeReason,
} from './wakeup-queue.js';
import { TaskArbiter } from './arbiter.js';

// ─── deps & data shapes ────────────────────────────────────────────────────

export interface SchedulerServiceDeps {
  /** Daemon-level log; per-poll / per-run telemetry goes here. */
  daemonLog: LogWriter;
  /** Resolves a workspace's pluginHost bridge (null when dormant). */
  getBridge: (workspaceId: string) => PluginHostBridge | null;
  /** Activates / deactivates workspaces — used for transient pin of dormant ws. */
  workspaces: WorkspaceManager;
  /** Optional clock source (tests). Returns Date.now()-style ms. */
  now?: () => number;
  /** Optional override for state file path (tests). */
  stateFilePath?: string;
  /** Optional override for default per-task timeout (ms). */
  defaultTaskTimeoutMs?: number;
  /** Main-process scheduled autonomous enqueue seam. */
  enqueueScheduledAgentTask?: (
    input: EnqueueScheduledAgentTaskInput,
  ) => Promise<{
    sessionId: string;
    finalText?: string | null;
    stopReason?: string;
  }>;
  /** Best-effort cancellation seam, addressed by deterministic run id. */
  cancelScheduledAgentTask?: (runId: string, reason: string) => Promise<boolean>;
  /** Finds a session persisted before its id reached the durable run record. */
  findScheduledSessionByRunId?: (
    workspaceId: string,
    runId: string,
  ) => Promise<{ id: string } | null>;
  /** Writes the terminal scheduled-run projection into the unified Inbox. */
  persistRunNotification?: (run: ScheduledAgentRunRecord) => Promise<void>;
  /** Persists a truncated run's full final text; returns its path. */
  persistFullRunOutput?: (
    workspaceId: string,
    sessionId: string,
    fullText: string,
  ) => Promise<string | null>;
  /** Workspace-scoped Core Proposal operation dispatcher. */
  handleCoreProposalWake?: (
    workspaceId: string,
    operation: Extract<SchedulerTaskRef, { kind: 'core_proposal' }>['operation'],
  ) => Promise<void>;
  /** Test override for the global unified scope store. */
  globalStoreRoot?: string;
  /** Test override for task-index/journal/legacy paths. */
  schedulerRoot?: string;
  inheritPermissions?: (workspaceId: string, sourceSessionId?: string) => Promise<import('../permissions/delegation.js').InheritedExecutionPermissions>;
  validateAutonomousPermissionCeiling?: (
    workspaceId: string,
    ceiling: PermissionRule[],
  ) => Promise<void>;
}

interface RegisteredTask {
  /** Stable daemon-global map key: `${plugin}:${task_id}`. */
  key: string;
  plugin: string;
  taskId: string;
  /** Manifest-declared policy (frozen at registration). */
  policy: ScheduledTaskPolicy;
  /** Per-call timeout for probe / run dispatches. */
  timeoutMs: number;
  runTimeoutMs: number;

  // ── runtime state ────
  /** Wall-clock ms of next poll fire (Date.now()-style). */
  nextPollAt: number;
  /** Currently running run (if any). */
  inFlight: InFlightRun | null;
  /** FIFO queue of pending manual requests (single_flight only). */
  manualQueue: QueuedManual[];
  /** Cancellation flag — set by `unregisterPluginTasks` / `shutdown`. */
  cancelled: boolean;
}

interface InFlightRun {
  runId: string;
  trigger: ScheduledTaskTrigger;
  startedAt: number;
  metadata?: Record<string, unknown>;
  workspaces: Array<{
    workspace_id: string;
    candidate: ScheduledWorkspaceCandidate;
  }>;
}

interface QueuedManual {
  runId: string;
  workspaceIds: string[];
  requestedBy: 'user' | 'test' | 'system';
  enqueuedAt: number;
  metadata?: Record<string, unknown>;
  /** Resolved with the eventual run result (or rejection) for the caller. */
  resolve: (out: RequestRunFinalResult) => void;
}

// ─── public API types ─────────────────────────────────────────────────────

export interface RequestRunInput {
  plugin: string;
  task_id: string;
  trigger: 'manual';
  workspace_ids: string[];
  requested_by: 'user' | 'test' | 'system';
  metadata?: Record<string, unknown>;
}

export type RequestRunStatus = 'running' | 'queued' | 'already_queued' | 'skipped' | 'rejected';

export type RequestRunRejectReason =
  | 'queue_full'
  | 'no_executor'
  | 'manual_disabled'
  | 'in_flight'
  | 'workspace_dormant'
  | 'not_registered';

/** Initial response handed back to manual callers (GUI / ACP). */
export interface RequestRunResult {
  accepted: boolean;
  status: RequestRunStatus;
  run_id?: string;
  queued_workspace_ids: string[];
  queue_position?: number;
  skipped?: Record<string, string>;
  reason?: RequestRunRejectReason;
}

/**
 * Result-shape variant that surfaces *eventual* outcome of a queued manual
 * run (used internally; not exposed to ACP since `_a5/scheduler/run` returns
 * the initial `RequestRunResult` and lets the caller poll separately).
 */
export interface RequestRunFinalResult extends RequestRunResult {
  result?: ScheduledTaskRunResult;
  error?: string;
}

export interface RecordInteractiveActivityInput {
  workspaceId: string;
  occurredAt?: string;
  kind: 'session_spawn' | 'user_message';
}

// ─── scheduler state file ─────────────────────────────────────────────────

interface SchedulerStateFile {
  version: 1;
  tasks: Record<string, SchedulerTaskStateRecord>;
}

interface SchedulerTaskStateRecord {
  plugin: string;
  task_id: string;
  last_polled_at?: string;
  next_poll_after_at?: string;
  workspaces: Record<string, PluginAdaptiveWorkspaceState>;
}

const DEFAULT_QUEUE_LIMIT = 8;
const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_MIN_POLL_INTERVAL_MS = 60_000;
const DEFAULT_SCHEDULER_PLANNING_CONCURRENCY = 8;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const STALE_WAKE_DROP_LOG_BATCH = 64;
const STALE_WAKE_DROP_SAMPLE_LIMIT = 5;

type PollOutcome =
  | 'probe_no_change'
  | 'active_only_dormant'
  | 'gated'
  | 'due'
  | 'failed'
  | 'in_flight';

interface PollTelemetry {
  workspace_count: number;
  probed_count: number;
  candidate_count: number;
  needs_run_count: number;
  due_count: number;
  failure_count: number;
  outcomes: Record<PollOutcome, number>;
}

type GateBlockReason =
  | 'trigger_disabled'
  | 'failure_cooldown'
  | 'min_since_last_run'
  | 'quiet_after_interactive';

interface TriggerGateDecision {
  trigger: 'idle' | 'safety';
  eligible: boolean;
  reason?: GateBlockReason;
  eligible_at?: string;
}

type SchedulerLeasePhase = 'probe' | 'run' | 'manual';
type SchedulerLeaseReleaseReason =
  | 'probe_no_change'
  | 'probe_failed'
  | 'gated'
  | 'in_flight'
  | 'run_completed'
  | 'run_failed'
  | 'run_skipped'
  | 'overlap'
  | 'shutdown'
  | 'planning_cleanup';

interface SchedulerLeaseContext {
  phase: SchedulerLeasePhase;
  run_id?: string;
  trigger?: ScheduledTaskTrigger;
}

interface SchedulerLeaseReleaseContext {
  reason: SchedulerLeaseReleaseReason;
  run_id?: string;
  trigger?: ScheduledTaskTrigger;
}

function sameWorkspaceSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// Plain marker pluginHost bridge can't be acquired (workspace dormant +
// pin failed, or otherwise unavailable). We log + skip the workspace.
class NoExecutorError extends Error {
  constructor(public readonly workspaceId: string, cause?: unknown) {
    super(
      `no executor bridge for workspace ${workspaceId}` +
        (cause ? `: ${(cause as Error).message ?? String(cause)}` : ''),
    );
  }
}

// ─── service ─────────────────────────────────────────────────────────────

export class SchedulerService extends EventEmitter {
  private readonly tasks = new Map<string, RegisteredTask>();
  private readonly state: SchedulerStateFile = { version: 1, tasks: {} };
  private readonly latestInteractiveSessionByWorkspace = new Map<string, string>();
  private readonly stateFilePath: string;
  private readonly now: () => number;
  private readonly defaultTaskTimeoutMs: number;
  private readonly agentCalendar: AgentCalendarAdapter;
  private readonly schedulerRoot: string;
  private readonly globalStoreRoot: string;
  private readonly wakeupQueue = new WakeupQueue();
  private readonly arbiter = new TaskArbiter();
  private readonly planningConcurrency: number;
  private readonly pendingPlanningWakes: SchedulerWake[] = [];
  /**
   * A wake can become due while the same task is still planning an earlier
   * wake. Keep one coalesced replay instead of dropping the already-popped
   * heap entry; otherwise overlap/misfire decisions observe the wrong state.
 */
  private readonly deferredPlanningWakes = new Map<string, SchedulerWake>();
  private planningActive = 0;
  private readonly stateWriteQueue: Array<() => void> = [];
  private readonly schedulerWrites = new SerialQueue();
  private readonly pendingLogWrites = new Set<Promise<void>>();
  private wakeupTimer: NodeJS.Timeout | null = null;
  private armedWakeFingerprint: string | null = null;
  private staleWakeDropCount = 0;
  private readonly staleWakeDropSamples: SchedulerWake[] = [];
  private stateWriting = false;
  private shuttingDown = false;
  private loaded = false;

  constructor(private readonly deps: SchedulerServiceDeps) {
    super();
    this.now = deps.now ?? (() => Date.now());
    this.defaultTaskTimeoutMs =
      deps.defaultTaskTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.planningConcurrency =
      envPositiveInt('A5_SCHEDULER_PLANNING_CONCURRENCY') ??
      DEFAULT_SCHEDULER_PLANNING_CONCURRENCY;
    this.stateFilePath =
      deps.stateFilePath ?? path.join(xdgConfigA5(), 'scheduler', 'state.json');
    const schedulerRoot =
      deps.schedulerRoot ??
      (deps.stateFilePath
        ? path.dirname(deps.stateFilePath)
        : path.join(xdgConfigA5(), 'scheduler'));
    this.schedulerRoot = schedulerRoot;
    this.globalStoreRoot =
      deps.globalStoreRoot ??
      (deps.stateFilePath
        ? path.join(schedulerRoot, 'scheduled-tasks', 'global')
        : path.join(xdgConfigA5(), 'scheduled-tasks', 'global'));
    this.agentCalendar = new AgentCalendarAdapter({
      workspaces: deps.workspaces,
      ...(deps.inheritPermissions ? { inheritPermissions: deps.inheritPermissions } : {}),
      globalStoreRoot: this.globalStoreRoot,
      schedulerRoot,
      ...(deps.enqueueScheduledAgentTask
        ? { enqueueScheduledAgentTask: deps.enqueueScheduledAgentTask }
        : {}),
      ...(deps.cancelScheduledAgentTask
        ? { cancelScheduledAgentTask: deps.cancelScheduledAgentTask }
        : {}),
      ...(deps.findScheduledSessionByRunId
        ? {
            findScheduledSessionByRunId:
              deps.findScheduledSessionByRunId,
          }
        : {}),
      ...(deps.persistRunNotification
        ? { persistRunNotification: deps.persistRunNotification }
        : {}),
      ...(deps.persistFullRunOutput
        ? { persistFullRunOutput: deps.persistFullRunOutput }
        : {}),
      ...(deps.validateAutonomousPermissionCeiling
        ? {
            validateAutonomousPermissionCeiling:
              deps.validateAutonomousPermissionCeiling,
          }
        : {}),
      now: this.now,
      log: (level, event, message, fields) =>
        this.log(level, event, message, fields),
      onChanged: (event, payload) => {
        this.emit(
          event === 'task'
            ? 'scheduled_task.changed'
            : 'scheduled_task.run_changed',
          payload,
        );
      },
      publishWake: (ref, dueAt, reason) =>
        this.publishWake(ref, dueAt, reason),
      serializeWrite: (fn) => this.enqueueSchedulerWrite(fn),
    });
  }

  // ── lifecycle ───────────────────────────────────────────────────────

  /**
   * One-shot async init: loads persisted state from disk. Safe to call
   * multiple times. Callers that don't await will operate on an empty
   * state until the first write happens (no behavioral bug, just colder
   * cooldown decisions).
 */
  async initialize(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fs.readFile(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SchedulerStateFile> | null;
      if (parsed && parsed.version === 1 && parsed.tasks) {
        this.state.tasks = parsed.tasks as SchedulerStateFile['tasks'];
        this.rebuildInteractiveSessionCache();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        await this.log('warn', 'scheduler.state.load_failed', String(err), {});
      }
    }
    await this.migrateLegacyPluginState();
    await this.loadUnifiedPluginState();
    await this.agentCalendar.initialize();
    this.loaded = true;
  }

  /**
   * Register every `manifest.scheduled_tasks` entry into the daemon table.
   * Tasks dedup by `(plugin, task_id)` across all workspaces (the first
   * registrar wins; later registrations are no-ops apart from updating the
   * bridge resolver — handled implicitly via `deps.getBridge`).
   *
   * Idempotent: re-registering the same key re-uses the existing record
   * (so plugin reload does not duplicate state or restart the poll loop).
 */
  registerPluginTasks(
    _workspaceId: string,
    _bridge: PluginHostBridge,
    manifest: PluginManifest,
  ): void {
    if (this.shuttingDown) return;
    const tasks = manifest.scheduled_tasks ?? [];
    for (const reg of tasks) {
      this.installTask(manifest.name, reg);
    }
  }

  /**
   * Scheduled tasks are daemon-global, so closing one workspace must not tear
   * down the task. Executor lookup is always dynamic through `deps.getBridge`.
 */
  unregisterPluginTasks(_workspaceId: string): void {
    // No-op by design. Tasks are removed on daemon shutdown.
  }

  /**
   * Project the four durable due timestamps into the shared wake heap.
   * The Proposal store remains authoritative; this index is disposable.
 */
  reconcileCoreProposalWorkspace(
    workspaceId: string,
    due: Partial<Record<
      Extract<SchedulerTaskRef, { kind: 'core_proposal' }>['operation'],
      string | null
    >>,
  ): void {
    for (const operation of [
      'close_aci_epoch',
      'expire_sweep',
      'drain_capacity',
      'analyze',
    ] as const) {
      if (!(operation in due)) continue;
      this.publishWake(
        { kind: 'core_proposal', workspace_id: workspaceId, operation },
        due[operation] ?? null,
        'recovery',
      );
    }
  }

  unregisterCoreProposalWorkspace(workspaceId: string): void {
    for (const operation of [
      'close_aci_epoch',
      'expire_sweep',
      'drain_capacity',
      'analyze',
    ] as const) {
      this.publishWake(
        { kind: 'core_proposal', workspace_id: workspaceId, operation },
        null,
      );
    }
  }

  /**
   * Daemon shutdown: stop every poll loop and release any transient pins
   * we created during a poll/run cycle. We DO NOT await pending IPC runs
   * here — child shutdown will take care of cancelling them.
 */
  stopAccepting(): void {
    this.shuttingDown = true;
    if (this.wakeupTimer) clearTimeout(this.wakeupTimer);
    this.wakeupTimer = null;
    this.armedWakeFingerprint = null;
    this.agentCalendar.stopAccepting();
  }

  async shutdown(): Promise<void> {
    this.stopAccepting();
    if (this.wakeupTimer) clearTimeout(this.wakeupTimer);
    this.wakeupTimer = null;
    this.armedWakeFingerprint = null;
    this.reportStaleWakeDrops(true);
    this.pendingPlanningWakes.length = 0;
    this.deferredPlanningWakes.clear();
    for (const t of this.tasks.values()) {
      t.cancelled = true;
      for (const q of t.manualQueue) {
        q.resolve({
          accepted: false,
          status: 'rejected',
          queued_workspace_ids: [],
          reason: 'not_registered',
        });
      }
      t.manualQueue.length = 0;
    }
    this.tasks.clear();
    await this.agentCalendar.shutdown();
    // Drain pending state writes so we don't leave a half-written file.
    await this.flushStateWrites();
    await this.drainSchedulerWrites();
    await Promise.allSettled([...this.pendingLogWrites]);
  }

  /** Shared command seam for the model builtin and ACP/GUI control planes. */
  commandAgentTask(
    input: ScheduledTaskCommandInput,
  ): Promise<ScheduledTaskCommandResult> {
    return this.agentCalendar.command(input);
  }

  /**
   * Defense-in-depth verification used by AutonomousScheduler immediately
   * before it creates a scheduled session.
 */
  verifyScheduledAgentClaim(input: {
    taskScope: 'workspace' | 'global';
    workspaceId: string;
    taskId: string;
    taskRevision: number;
    runId: string;
  }): ReturnType<AgentCalendarAdapter['verifyClaim']> {
    return this.agentCalendar.verifyClaim(input);
  }

  /** Read-only semantic preview for the scheduled_task permission prompt. */
  previewScheduledTaskMutation(
    input: ScheduledTaskCommandInput,
  ): ReturnType<AgentCalendarAdapter['previewCommand']> {
    return this.agentCalendar.previewCommand(input);
  }

  /** Refresh calendar registrations after a workspace mount/forget. */
  reconcileScheduledTaskWorkspace(
    workspaceId: string,
    mounted: boolean,
  ): Promise<void> {
    return this.agentCalendar.reconcileWorkspace(workspaceId, mounted);
  }

  // ── manual trigger ──────────────────────────────────────────────────

  /**
   * Manual entry point used by `_a5/scheduler/run` ACP handler / GUI
   * `/autodream` command. Bypasses idle/safety gates and failure cooldown
   * but still respects:
   *   - manual must be enabled in the policy
   *   - executor reachability (active or transient-pin-able)
   *   - single_flight in-flight lock (manual goes into FIFO queue)
 */
  async requestRun(req: RequestRunInput): Promise<RequestRunResult> {
    if (req.trigger !== 'manual') {
      throw new Error(`requestRun: unsupported trigger '${req.trigger}'`);
    }
    const task = this.findTask(req.plugin, req.task_id);
    if (!task) {
      return {
        accepted: false,
        status: 'rejected',
        queued_workspace_ids: [],
        reason: 'not_registered',
      };
    }
    if (task.policy.triggers.manual?.enabled === false) {
      return {
        accepted: false,
        status: 'rejected',
        queued_workspace_ids: [],
        reason: 'manual_disabled',
      };
    }

    // Resolve target workspace ids. Callers that mean "current frontend
    // workspace" must pass it explicitly; the daemon no longer owns focus.
    const workspaceIds = [...new Set(
      req.workspace_ids.length ? req.workspace_ids : this.defaultManualWorkspaces(),
    )].sort();
    if (workspaceIds.length === 0) {
      return {
        accepted: false,
        status: 'rejected',
        queued_workspace_ids: [],
        reason: 'no_executor',
      };
    }

    const singleFlight = task.policy.execution.single_flight === true;

    if (singleFlight && task.inFlight) {
      const existing = task.manualQueue.find(
        (queued) => sameWorkspaceSet(queued.workspaceIds, workspaceIds),
      );
      if (existing) {
        return {
          accepted: true,
          status: 'already_queued',
          run_id: existing.runId,
          queued_workspace_ids: [...existing.workspaceIds],
          queue_position: task.manualQueue.indexOf(existing) + 1,
        };
      }
      const queueLimit = DEFAULT_QUEUE_LIMIT;
      if (task.manualQueue.length >= queueLimit) {
        return {
          accepted: false,
          status: 'rejected',
          queued_workspace_ids: [],
          reason: 'queue_full',
        };
      }
      const runId = shortId();
      const queuePosition = task.manualQueue.length + 1;
      task.manualQueue.push({
        runId,
        workspaceIds,
        requestedBy: req.requested_by,
        enqueuedAt: this.now(),
        ...(req.metadata ? { metadata: req.metadata } : {}),
        // Initial response already returned synchronously below; the resolve
        // here is for any future caller that wants to await the outcome.
        resolve: () => undefined,
      });
      for (const workspaceId of workspaceIds) {
        this.emit('activity.changed', {
          workspace_id: workspaceId,
          authority: `${task.plugin}-scheduler`,
          source_id: runId,
        });
      }
      void this.log(
        'info',
        'scheduler.task.queued',
        `manual ${task.plugin}.${task.taskId} queued at position ${queuePosition}`,
        {
          plugin: task.plugin,
          task_id: task.taskId,
          run_id: runId,
          queue_position: queuePosition,
          workspace_ids: workspaceIds,
        },
      );
      return {
        accepted: true,
        status: 'queued',
        run_id: runId,
        queued_workspace_ids: workspaceIds,
        queue_position: queuePosition,
      };
    }

    const runId = shortId();
    // Judging "no in-flight" and "taking the lock" must
    // happen in the same synchronous slice. If we let runOnce set
    // task.inFlight (it does so only after several `await`s), a second
    // requestRun arriving on the next microtask would still observe
    // task.inFlight===null and double-dispatch. Pre-occupy the lock here
    // for single_flight tasks; runOnce will honor the pre-locked state.
    if (task.policy.execution.single_flight === true) {
      task.inFlight = {
        runId,
        trigger: 'manual',
        startedAt: this.now(),
        ...(req.metadata ? { metadata: req.metadata } : {}),
        workspaces: workspaceIds.map((id) => ({
          workspace_id: id,
          candidate: { workspace_id: id, needs_run: true },
        })),
      };
    }
    // Fire-and-forget: kick off the run, but return synchronously so the
    // caller (ACP handler) doesn't block on plugin work. The single_flight
    // lock is already held above.
    void this.runOnce(task, 'manual', runId, workspaceIds, {}, new Map(), req.metadata).catch(() => {
      /* logged inside runOnce */
    });
    return {
      accepted: true,
      status: 'running',
      run_id: runId,
      queued_workspace_ids: workspaceIds,
    };
  }

  /** Immutable snapshot of registered tasks (diagnostics / tests). */
  list(): Array<{
    plugin: string;
    task_id: string;
    next_poll_at: number;
    in_flight: boolean;
    in_flight_workspace_ids: string[];
    manual_queue_length: number;
    queued_workspace_ids: string[];
  }> {
    return [...this.tasks.values()].map((t) => ({
      plugin: t.plugin,
      task_id: t.taskId,
      next_poll_at: t.nextPollAt,
      in_flight: t.inFlight !== null,
      in_flight_workspace_ids: t.inFlight?.workspaces.map((entry) => entry.workspace_id) ?? [],
      manual_queue_length: t.manualQueue.length,
      queued_workspace_ids: [...new Set(t.manualQueue.flatMap((entry) => entry.workspaceIds))],
    }));
  }

  /** Read-only per-workspace task status for frontend diagnostics. */
  getStatus(
    plugin: string,
    taskId: string,
    workspaceId: string,
  ): ScheduledTaskPublicStatus {
    const task = this.findTask(plugin, taskId);
    if (!task) {
      return {
        registered: false,
        plugin,
        task_id: taskId,
        workspace_id: workspaceId,
        in_flight: false,
        queued: false,
        workspace: {},
      };
    }
    const queueIndex = task.manualQueue.findIndex((entry) =>
      entry.workspaceIds.includes(workspaceId),
    );
    const inFlight = Boolean(
      task.inFlight?.workspaces.some((entry) => entry.workspace_id === workspaceId),
    );
    const persisted =
      this.state.tasks[`${task.plugin}:${task.taskId}`]?.workspaces[workspaceId] ?? {};
    const queuedRun = queueIndex >= 0 ? task.manualQueue[queueIndex] : undefined;
    const { last_run: lastRun, ...workspace } = persisted;
    return {
      registered: true,
      plugin,
      task_id: taskId,
      workspace_id: workspaceId,
      in_flight: inFlight,
      ...(inFlight && task.inFlight
        ? { run_id: task.inFlight.runId, trigger: task.inFlight.trigger }
        : queuedRun
          ? { run_id: queuedRun.runId, trigger: 'manual' as const }
        : {}),
      queued: queueIndex >= 0,
      ...(queueIndex >= 0 ? { queue_position: queueIndex + 1 } : {}),
      workspace: structuredClone(workspace),
      ...(lastRun ? { last_run: structuredClone(lastRun) } : {}),
    };
  }

  /**
   * Record activity in a user-facing interactive session. Scheduler state is
   * task-scoped, so this fans the workspace fact out to every known scheduled
   * task record. Session spawns also increment the post-success session count;
   * user messages only refresh the quiet-window timestamp.
 */
  recordInteractiveActivity(input: RecordInteractiveActivityInput): void {
    const incrementSessionsSinceSuccess = input.kind === 'session_spawn';
    const workspaceId = input.workspaceId;
    const occurredAt = input.occurredAt ?? new Date(this.now()).toISOString();
    this.rememberLatestInteractiveSession(workspaceId, occurredAt);

    // Create records for tasks registered in this daemon but not yet polled,
    // so fresh activity can immediately affect their quiet window.
    for (const task of this.tasks.values()) {
      this.taskState(task);
    }

    let touched = false;
    for (const rec of Object.values(this.state.tasks)) {
      const ws = (rec.workspaces[workspaceId] ??= {});
      touched =
        this.applyInteractiveActivity(
          ws,
          occurredAt,
          incrementSessionsSinceSuccess,
        ) || touched;
    }

    if (!touched) return;
    this.persistState();
    void this.log(
      'debug',
      'scheduler.interactive_activity.recorded',
      `interactive activity recorded for ${workspaceId}`,
      {
        workspace_id: workspaceId,
        occurred_at: occurredAt,
        kind: input.kind,
        increment_sessions_since_success: incrementSessionsSinceSuccess,
      },
    );
  }

  // ── poll loop ────────────────────────────────────────────────────────

  private resolveRunTimeout(reg: ScheduledTaskRegistration): number {
    const value = reg.run_timeout_ms;
    if (value === undefined) return reg.timeout_ms ?? this.defaultTaskTimeoutMs;
    if (Number.isInteger(value) && value >= 0 && value <= 2_147_000_000) return value;
    void this.log('warn', 'scheduler.task.invalid_run_timeout', 'invalid run timeout; using default', {
      task_id: reg.id, run_timeout_ms: value,
    });
    return reg.timeout_ms ?? this.defaultTaskTimeoutMs;
  }

  private installTask(
    pluginName: string,
    reg: ScheduledTaskRegistration,
  ): void {
    const key = this.taskKey(pluginName, reg.id);
    const existing = this.tasks.get(key);
    if (existing) {
      // Idempotent: already registered. Update policy in case manifest
      // changed (rare — plugin reload), but keep runtime state.
      existing.policy = reg.policy;
      existing.timeoutMs = reg.timeout_ms ?? this.defaultTaskTimeoutMs;
      existing.runTimeoutMs = this.resolveRunTimeout(reg);
      this.materializePluginTask(pluginName, reg);
      this.persistState();
      this.armPoll(existing);
      return;
    }
    const task: RegisteredTask = {
      key,
      plugin: pluginName,
      taskId: reg.id,
      policy: reg.policy,
      timeoutMs: reg.timeout_ms ?? this.defaultTaskTimeoutMs,
      runTimeoutMs: this.resolveRunTimeout(reg),
      nextPollAt: this.now(), // poll once asap, gates still apply per-trigger
      inFlight: null,
      manualQueue: [],
      cancelled: false,
    };
    this.tasks.set(key, task);
    this.materializePluginTask(pluginName, reg);
    this.persistState();
    void this.log(
      'info',
      'scheduler.task.registered',
      `${pluginName}.${reg.id} registered`,
      {
        plugin: pluginName,
        task_id: reg.id,
        poll_interval_ms: reg.policy.poll_interval_ms,
      },
    );
    this.armPoll(task);
  }

  private materializePluginTask(
    pluginName: string,
    reg: ScheduledTaskRegistration,
  ): void {
    void this.agentCalendar.materializePluginRegistration({
      schema_version: 1,
      kind: 'plugin_adaptive',
      owner: 'plugin',
      scope: { kind: 'global' },
      plugin: pluginName,
      task_id: reg.id,
      registration_fingerprint: sha256(stableJson(reg)),
      registration: reg,
      materialized_at: new Date(this.now()).toISOString(),
    }).catch((error) => {
      void this.log(
        'warn',
        'scheduler.task.materialize_failed',
        String(error),
        { plugin: pluginName, task_id: reg.id },
      );
    });
  }

  private armPoll(task: RegisteredTask): void {
    if (task.cancelled || this.shuttingDown) return;
    this.publishWake(
      this.pluginTaskRef(task),
      new Date(task.nextPollAt).toISOString(),
    );
  }

  private pluginTaskRef(task: RegisteredTask): SchedulerTaskRef {
    return {
      kind: 'plugin_adaptive',
      scope: { kind: 'global' },
      owner: { kind: 'plugin' },
      plugin: task.plugin,
      task_id: task.taskId,
    };
  }

  private publishWake(
    ref: SchedulerTaskRef,
    dueAt: string | null,
    reason?: SchedulerWakeReason,
  ): void {
    if (this.shuttingDown) return;
    if (dueAt === null) {
      this.wakeupQueue.invalidate(ref);
    } else {
      this.wakeupQueue.upsert(
        ref,
        dueAt,
        reason ?? (ref.kind === 'plugin_adaptive'
          ? 'poll'
          : ref.kind === 'agent_calendar'
            ? 'occurrence'
            : 'recovery'),
      );
    }
    this.armWakeupTimer();
  }

  private armWakeupTimer(): void {
    if (this.shuttingDown) return;
    const nearest = this.wakeupQueue.peek();
    this.reportStaleWakeDrops();
    if (!nearest) {
      if (this.wakeupTimer) clearTimeout(this.wakeupTimer);
      this.wakeupTimer = null;
      this.armedWakeFingerprint = null;
      return;
    }
    const fingerprint = [
      canonicalTaskKey(nearest.ref),
      nearest.generation,
      nearest.due_at,
      nearest.reason,
    ].join('\u0000');
    if (this.wakeupTimer && this.armedWakeFingerprint === fingerprint) return;
    if (this.wakeupTimer) clearTimeout(this.wakeupTimer);
    this.wakeupTimer = null;
    const delay = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(0, Date.parse(nearest.due_at) - this.now()),
    );
    this.wakeupTimer = setTimeout(() => {
      this.wakeupTimer = null;
      this.armedWakeFingerprint = null;
      const wakes = this.wakeupQueue.popDue(
        new Date(this.now()).toISOString(),
      );
      this.reportStaleWakeDrops();
      this.armWakeupTimer();
      this.enqueuePlanningWakes(orderDueWakesForDispatch(wakes));
    }, delay);
    this.armedWakeFingerprint = fingerprint;
    void this.log(
      'debug',
      'scheduler.wakeup.armed',
      `scheduler wakeup armed for ${nearest.due_at}`,
      {
        adapter: nearest.ref.kind,
        scheduler_scope: schedulerScope(nearest.ref),
        owner: schedulerOwner(nearest.ref),
        task_ref: nearest.ref,
        due_at: nearest.due_at,
        generation: nearest.generation,
        reason: nearest.reason,
      },
    );
  }

  private reportStaleWakeDrops(force = false): void {
    const dropped = this.wakeupQueue.takeStaleDrops();
    if (dropped.length > 0) {
      this.staleWakeDropCount += dropped.length;
      for (const wake of dropped) {
        if (this.staleWakeDropSamples.length >= STALE_WAKE_DROP_SAMPLE_LIMIT) break;
        this.staleWakeDropSamples.push(wake);
      }
    }
    if (
      this.staleWakeDropCount === 0 ||
      (!force && this.staleWakeDropCount < STALE_WAKE_DROP_LOG_BATCH)
    ) return;
    const dropCount = this.staleWakeDropCount;
    const samples = this.staleWakeDropSamples.splice(0);
    this.staleWakeDropCount = 0;
    void this.log(
      'debug',
      'scheduler.wakeup.stale_dropped',
      `${dropCount} stale scheduler wakeups dropped`,
      {
        drop_count: dropCount,
        samples: samples.map((wake) => ({
          adapter: wake.ref.kind,
          scheduler_scope: schedulerScope(wake.ref),
          owner: schedulerOwner(wake.ref),
          task_ref: wake.ref,
          due_at: wake.due_at,
          generation: wake.generation,
          reason: wake.reason,
        })),
      },
    );
  }

  private enqueuePlanningWakes(wakes: SchedulerWake[]): void {
    this.pendingPlanningWakes.push(...wakes);
    this.drainPlanningWakes();
  }

  private drainPlanningWakes(): void {
    while (
      !this.shuttingDown &&
      this.planningActive < this.planningConcurrency &&
      this.pendingPlanningWakes.length > 0
    ) {
      const wake = this.pendingPlanningWakes.shift()!;
      this.planningActive += 1;
      void withFreshTrace(() => this.handleWake(wake)).finally(() => {
        this.planningActive -= 1;
        this.drainPlanningWakes();
      });
    }
  }

  private async handleWake(wake: SchedulerWake): Promise<void> {
    const key = canonicalTaskKey(wake.ref);
    if (!this.arbiter.beginPlanning(wake.ref)) {
      const existing = this.deferredPlanningWakes.get(key);
      if (
        !existing ||
        wake.generation > existing.generation ||
        (wake.generation === existing.generation &&
          Date.parse(wake.due_at) < Date.parse(existing.due_at))
      ) {
        this.deferredPlanningWakes.set(key, wake);
      }
      return;
    }
    try {
      if (wake.ref.kind === 'core_proposal') {
        if (!this.deps.handleCoreProposalWake) return;
        await this.deps.handleCoreProposalWake(
          wake.ref.workspace_id,
          wake.ref.operation,
        );
        return;
      }
      if (wake.ref.kind === 'agent_calendar') {
        await this.agentCalendar.handleWake(wake.ref, wake.reason);
        return;
      }
      const task = this.findTask(wake.ref.plugin, wake.ref.task_id);
      if (!task || task.cancelled) return;
      await this.tick(task);
    } catch (error) {
      await this.log(
        'error',
        'scheduler.wakeup.failed',
        String(error),
        {
          adapter: wake.ref.kind,
          scheduler_scope: schedulerScope(wake.ref),
          owner: schedulerOwner(wake.ref),
          task_ref: wake.ref,
        },
      );
      if (wake.ref.kind === 'plugin_adaptive') {
        const task = this.findTask(wake.ref.plugin, wake.ref.task_id);
        if (task && !task.cancelled) {
          task.nextPollAt =
            this.now() +
            Math.max(
              task.policy.poll_interval_ms,
              task.policy.min_poll_interval_ms ??
                DEFAULT_MIN_POLL_INTERVAL_MS,
            );
          this.armPoll(task);
        }
      } else if (wake.ref.kind === 'agent_calendar') {
        this.publishWake(
          wake.ref,
          new Date(
            this.now() +
              (envPositiveInt('A5_SCHEDULED_TASK_MIN_INTERVAL_MS') ??
                300_000),
          ).toISOString(),
        );
      } else if (wake.ref.kind === 'core_proposal') {
        this.publishWake(
          wake.ref,
          new Date(
            this.now() +
              (envPositiveInt('A5_SCHEDULED_TASK_MIN_INTERVAL_MS') ??
                300_000),
          ).toISOString(),
          'recovery',
        );
      }
    } finally {
      this.arbiter.endPlanning(wake.ref);
      const deferred = this.deferredPlanningWakes.get(key);
      if (deferred) {
        this.deferredPlanningWakes.delete(key);
        if (!this.shuttingDown) this.enqueuePlanningWakes([deferred]);
      }
    }
  }

  private async tick(task: RegisteredTask): Promise<void> {
    if (task.cancelled || this.shuttingDown) return;
    const minPoll =
      task.policy.min_poll_interval_ms ?? DEFAULT_MIN_POLL_INTERVAL_MS;
    const baseInterval = Math.max(task.policy.poll_interval_ms, minPoll);

    // Skip the whole poll if a single_flight task is already running.
    // (idle / safety triggers don't queue — they simply wait for the next
    // tick after the run completes.)
    if (task.policy.execution.single_flight === true && task.inFlight) {
      void this.log(
        'debug',
        'scheduler.task.skipped',
        `${task.plugin}.${task.taskId} poll skipped (in_flight)`,
        {
          plugin: task.plugin,
          task_id: task.taskId,
          reason: 'in_flight',
        },
      );
      task.nextPollAt = this.now() + baseInterval;
      this.armPoll(task);
      return;
    }

    const startedAt = this.now();
    const telemetry: PollTelemetry = {
      workspace_count: 0,
      probed_count: 0,
      candidate_count: 0,
      needs_run_count: 0,
      due_count: 0,
      failure_count: 0,
      outcomes: {
        probe_no_change: 0,
        active_only_dormant: 0,
        gated: 0,
        due: 0,
        failed: 0,
        in_flight: 0,
      },
    };
    void this.log(
      'debug',
      'scheduler.task.poll',
      `polling ${task.plugin}.${task.taskId}`,
      {
        plugin: task.plugin,
        task_id: task.taskId,
        phase: 'started',
      },
    );

    let workspaceIds: string[];
    try {
      workspaceIds = await this.resolveWorkspaceIds(task);
    } catch (err) {
      void this.log(
        'warn',
        'scheduler.task.poll_failed',
        `${task.plugin}.${task.taskId} resolve workspaces failed`,
        {
          plugin: task.plugin,
          task_id: task.taskId,
          error_message: (err as Error).message,
        },
      );
      task.nextPollAt = this.now() + baseInterval;
      telemetry.failure_count += 1;
      telemetry.outcomes.failed += 1;
      this.logPollCompleted(task, startedAt, telemetry, task.nextPollAt);
      this.armPoll(task);
      return;
    }
    telemetry.workspace_count = workspaceIds.length;

    const candidates: ScheduledWorkspaceCandidate[] = [];
    let nextPollOverrideMs: number | null = null;
    for (const wsId of workspaceIds) {
      this.workspaceState(task, wsId);
    }
    // Track acquisitions across probe → gate → run so we never lose the
    // transient flag. The map is keyed by workspace id; ownership of each
    // entry transfers either (a) back to releasePin in this method, or
    // (b) to runOnce for ws that pass the trigger gates and become `due`.
    const pinnedAcquired = new Map<string, AcquiredExecutor>();
    for (const wsId of workspaceIds) {
      let acquired: AcquiredExecutor | null = null;
      try {
        acquired = await this.acquireExecutor(task, wsId, { phase: 'probe' });
      } catch (err) {
        telemetry.failure_count += 1;
        telemetry.outcomes.failed += 1;
        void this.log(
          'warn',
          'scheduler.task.transient_pin_failed',
          `${task.plugin}.${task.taskId} transient pin failed for ${wsId}`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            workspace_id: wsId,
            error_message: (err as Error).message,
          },
        );
        continue;
      }
      if (!acquired) {
        telemetry.outcomes.active_only_dormant += 1;
        void this.log(
          'debug',
          'scheduler.task.skipped',
          `${task.plugin}.${task.taskId} ${wsId} dormant (active_only)`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            workspace_id: wsId,
            reason: 'workspace_dormant_active_only',
          },
        );
        continue;
      }
      try {
        telemetry.probed_count += 1;
        const probe = await acquired.bridge.probeScheduledTask(
          task.plugin,
          task.taskId,
          [wsId],
          this.stateView(task),
          this.makeTrace(),
          Math.min(task.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS),
        );
        if (typeof probe.next_poll_after_ms === 'number') {
          nextPollOverrideMs =
            nextPollOverrideMs === null
              ? probe.next_poll_after_ms
              : Math.min(nextPollOverrideMs, probe.next_poll_after_ms);
        }
        const filtered = (probe.candidates ?? []).filter(
          (c) => c.workspace_id === wsId,
        );
        const needsRun = filtered.filter((c) => c.needs_run);
        telemetry.candidate_count += filtered.length;
        telemetry.needs_run_count += needsRun.length;
        if (needsRun.length > 0) {
          // Keep the acquisition alive for the run phase. We hand it off to
          // runOnce only after the trigger gate accepts the candidate; a ws
          // that ends up gated below is released in the gate-decision loop.
          candidates.push(...needsRun);
          pinnedAcquired.set(wsId, acquired);
        } else {
          telemetry.outcomes.probe_no_change += 1;
          // No work for this ws — release the acquisition (no-op if non-transient).
          await this.releasePin(acquired, { reason: 'probe_no_change' });
        }
      } catch (err) {
        telemetry.failure_count += 1;
        telemetry.outcomes.failed += 1;
        void this.log(
          'warn',
          'scheduler.task.poll_failed',
          `${task.plugin}.${task.taskId} probe ${wsId} failed`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            workspace_id: wsId,
            error_message: (err as Error).message,
          },
        );
        await this.releasePin(acquired, { reason: 'probe_failed' });
      }
    }

    // Persist last_polled_at + next_poll_after_at on the task record.
    const taskState = this.taskState(task);
    taskState.last_polled_at = new Date(startedAt).toISOString();

    // Compute due workspaces by trigger gate. Workspaces that pass the gate
    // keep their acquisition (transferred to runOnce); workspaces that get
    // gated must release immediately so we never leave a transient pin
    // behind on a ws scheduler decided not to run on this cycle.
    const due: { trigger: ScheduledTaskTrigger; ws: ScheduledWorkspaceCandidate }[] = [];
    for (const cand of candidates) {
      const safetyGate = this.evaluateSafetyGate(task, cand.workspace_id);
      const idleGate = this.evaluateIdleGate(task, cand.workspace_id);
      if (safetyGate.eligible) {
        due.push({ trigger: 'safety', ws: cand });
      } else if (idleGate.eligible) {
        due.push({ trigger: 'idle', ws: cand });
      } else {
        telemetry.outcomes.gated += 1;
        void this.log(
          'debug',
          'scheduler.task.skipped',
          `${task.plugin}.${task.taskId} ${cand.workspace_id} gated`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            workspace_id: cand.workspace_id,
            reason: 'gated',
            gates: [safetyGate, idleGate],
          },
        );
        const gatedAcq = pinnedAcquired.get(cand.workspace_id);
        if (gatedAcq) {
          pinnedAcquired.delete(cand.workspace_id);
          await this.releasePin(gatedAcq, { reason: 'gated' });
        }
      }
    }
    telemetry.due_count = due.length;
    telemetry.outcomes.due = due.length;

    if (due.length > 0) {
      // A manual request can acquire the single-flight lock while this tick is
      // awaiting one or more plugin probes. Re-arbitrate immediately before
      // dispatch, and keep the check + lock acquisition in one synchronous
      // slice so the poll run cannot overwrite that manual in-flight record.
      if (task.policy.execution.single_flight === true && task.inFlight) {
        telemetry.outcomes.in_flight += due.length;
        telemetry.outcomes.due = Math.max(0, telemetry.outcomes.due - due.length);
        void this.log(
          'debug',
          'scheduler.task.skipped',
          `${task.plugin}.${task.taskId} poll skipped after probe (in_flight)`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            reason: 'in_flight',
            in_flight_run_id: task.inFlight.runId,
          },
        );
      } else {
        // safety > idle when both apply on the same ws (handled by ordering above).
        const trigger: ScheduledTaskTrigger = due.some((d) => d.trigger === 'safety')
          ? 'safety'
          : 'idle';
        for (const d of due) {
          void this.log(
            'info',
            'scheduler.task.due',
            `${task.plugin}.${task.taskId} ${d.ws.workspace_id} due (${d.trigger})`,
            {
              plugin: task.plugin,
              task_id: task.taskId,
              workspace_id: d.ws.workspace_id,
              trigger: d.trigger,
            },
          );
        }
        const runId = shortId();
        // Hand off the surviving acquisitions to runOnce. From this point on,
        // runOnce / runForWorkspace OWN the release responsibility for every
        // entry still in pinnedAcquired.
        const handoff = new Map(pinnedAcquired);
        pinnedAcquired.clear();
        if (task.policy.execution.single_flight === true) {
          task.inFlight = {
            runId,
            trigger,
            startedAt: this.now(),
            workspaces: due.map((d) => ({
              workspace_id: d.ws.workspace_id,
              candidate: d.ws,
            })),
          };
        }
        void this.runOnce(
          task,
          trigger,
          runId,
          due.map((d) => d.ws.workspace_id),
          // candidates already include `needs_run: true` by construction
          Object.fromEntries(due.map((d) => [d.ws.workspace_id, d.ws])),
          handoff,
        ).catch(() => {
          /* logged inside runOnce */
        });
      }
    }

    // Defensive: any acquisition left in pinnedAcquired at this point was
    // neither released by the gate path nor handed off to runOnce. This
    // shouldn't happen, but if it does we'd leak a transient pin — release
    // them so the invariant "every probe-time pin is paired with a release"
    // holds even in unexpected control-flow paths.
    if (pinnedAcquired.size > 0) {
      const stragglers = [...pinnedAcquired.values()];
      pinnedAcquired.clear();
      for (const acq of stragglers) {
        await this.releasePin(acq, {
          reason:
            task.policy.execution.single_flight === true && task.inFlight
              ? 'in_flight'
              : 'planning_cleanup',
          ...(task.inFlight
            ? {
                run_id: task.inFlight.runId,
                trigger: task.inFlight.trigger,
              }
            : {}),
        });
      }
    }

    const interval = nextPollOverrideMs ?? task.policy.poll_interval_ms;
    task.nextPollAt = this.now() + Math.max(interval, minPoll);
    taskState.next_poll_after_at = new Date(task.nextPollAt).toISOString();
    this.persistState();
    this.logPollCompleted(task, startedAt, telemetry, task.nextPollAt);
    this.armPoll(task);
  }

  private logPollCompleted(
    task: RegisteredTask,
    startedAt: number,
    telemetry: PollTelemetry,
    nextPollAt: number,
  ): void {
    void this.log(
      'debug',
      'scheduler.task.poll',
      `polled ${task.plugin}.${task.taskId}`,
      {
        plugin: task.plugin,
        task_id: task.taskId,
        phase: 'completed',
        duration_ms: Math.max(0, this.now() - startedAt),
        ...telemetry,
        next_poll_at: new Date(nextPollAt).toISOString(),
      },
    );
  }

  // ── run dispatch ────────────────────────────────────────────────────

  private runOnce(
    task: RegisteredTask,
    trigger: ScheduledTaskTrigger,
    runId: string,
    workspaceIds: string[],
    candidatesByWs: Record<string, ScheduledWorkspaceCandidate> = {},
    /**
     * Acquisitions handed off from the poll path. For each ws id present in
     * this map, runOnce / runForWorkspace are responsible for releasing the
     * pin (no-op for non-transient acquisitions). For ws ids not present
     * (manual path), runForWorkspace acquires + releases on its own.
 */
    preAcquired: Map<string, AcquiredExecutor> = new Map(),
    metadata?: Record<string, unknown>,
  ): Promise<ScheduledTaskRunResult | null> {
    return withFreshTrace(() =>
      this.runOnceInTrace(
        task,
        trigger,
        runId,
        workspaceIds,
        candidatesByWs,
        preAcquired,
        metadata,
      ),
    );
  }

  private async runOnceInTrace(
    task: RegisteredTask,
    trigger: ScheduledTaskTrigger,
    runId: string,
    workspaceIds: string[],
    candidatesByWs: Record<string, ScheduledWorkspaceCandidate>,
    preAcquired: Map<string, AcquiredExecutor>,
    metadata?: Record<string, unknown>,
  ): Promise<ScheduledTaskRunResult | null> {
    if (task.cancelled || this.shuttingDown) {
      // Even on early bail we MUST release every pre-acquired pin so we
      // don't leak a transient activation across daemon shutdown / task
      // cancellation.
      await this.releaseAllPreAcquired(preAcquired, {
        reason: 'shutdown',
        run_id: runId,
        trigger,
      });
      // If our caller pre-locked task.inFlight on our behalf (single_flight),
      // release that lock too. We identify our own pre-lock by runId match —
      // anything else is somebody else's run that we must not clobber.
      if (task.inFlight && task.inFlight.runId === runId) {
        task.inFlight = null;
      }
      return null;
    }
    // Single_flight overlap detection. Callers (requestRun "running"
    // branch and tick()'s due-dispatch branch) pre-occupy task.inFlight in
    // the same synchronous slice as their gate check, tagging it with our
    // runId. The manual-queue drain path below also calls runOnce without
    // pre-locking, but only after clearing inFlight, so it will fall into
    // the `!task.inFlight` branch. If we observe task.inFlight tagged with
    // a *different* runId, it's a true overlap and we bail.
    if (task.policy.execution.single_flight === true) {
      if (task.inFlight && task.inFlight.runId !== runId) {
        void this.log(
          'warn',
          'scheduler.task.overlap',
          `${task.plugin}.${task.taskId} run ${trigger} skipped due to in_flight`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            trigger,
          },
        );
        await this.releaseAllPreAcquired(preAcquired, {
          reason: 'overlap',
          run_id: runId,
          trigger,
        });
        return null;
      }
    }

    const startedAt = this.now();
    const startedAtIso = new Date(startedAt).toISOString();
    for (const wsId of workspaceIds) {
      const ws = this.workspaceState(task, wsId);
      ws.last_run_started_at = startedAtIso;
    }
    this.persistState();

    // If task.inFlight was pre-locked by our caller (requestRun / tick
    // single_flight path) it already carries our runId — refresh metadata
    // (workspaces / startedAt) without disturbing the lock identity.
    // Otherwise (manual-queue drain path or non-single_flight tasks) we
    // install the in-flight record now.
    if (task.inFlight && task.inFlight.runId === runId) {
      task.inFlight.trigger = trigger;
      task.inFlight.startedAt = startedAt;
      task.inFlight.metadata = metadata;
      task.inFlight.workspaces = workspaceIds.map((id) => ({
        workspace_id: id,
        candidate:
          candidatesByWs[id] ?? { workspace_id: id, needs_run: true },
      }));
    } else {
      task.inFlight = {
        runId,
        trigger,
        startedAt,
        ...(metadata ? { metadata } : {}),
        workspaces: workspaceIds.map((id) => ({
          workspace_id: id,
          candidate:
            candidatesByWs[id] ?? { workspace_id: id, needs_run: true },
        })),
      };
    }
    for (const workspaceId of workspaceIds) {
      this.emit('activity.changed', {
        workspace_id: workspaceId,
        authority: `${task.plugin}-scheduler`,
        source_id: runId,
      });
    }
    void this.log(
      'info',
      'scheduler.task.run.started',
      `${task.plugin}.${task.taskId} run ${runId} started (${trigger})`,
      {
        plugin: task.plugin,
        task_id: task.taskId,
        run_id: runId,
        trigger,
        workspace_ids: workspaceIds,
      },
    );
    await this.persistPluginRun(task, runId, trigger, {
      status: 'running',
      started_at: startedAtIso,
      workspace_ids: workspaceIds,
      ...(metadata ? { metadata } : {}),
    });

    const result: ScheduledTaskRunResult = {
      status: 'ok',
      workspace_results: {},
    };

    // serial_batch and parallel_workspace differ in concurrency, but BOTH
    // dispatch per-workspace (executor = target ws's own bridge).
    if (task.policy.execution.allow_parallel) {
      const limit = Math.max(
        1,
        task.policy.execution.max_concurrent_workspaces,
      );
      // Simple bounded parallelism: chunk into windows of `limit`.
      for (let i = 0; i < workspaceIds.length; i += limit) {
        const chunk = workspaceIds.slice(i, i + limit);
        await Promise.all(
          chunk.map((wsId) =>
            this.runForWorkspace(
              task,
              runId,
              trigger,
              wsId,
              candidatesByWs[wsId],
              result,
              preAcquired.get(wsId) ?? null,
              metadata,
            ),
          ),
        );
      }
    } else {
      for (const wsId of workspaceIds) {
        await this.runForWorkspace(
          task,
          runId,
          trigger,
          wsId,
          candidatesByWs[wsId],
          result,
          preAcquired.get(wsId) ?? null,
          metadata,
        );
      }
    }

    // Aggregate top-level status.
    const statuses = Object.values(result.workspace_results).map((r) => r.status);
    if (statuses.every((s) => s === 'ok')) {
      result.status = 'ok';
    } else if (statuses.some((s) => s === 'ok')) {
      result.status = 'partial';
    } else if (statuses.every((s) => s === 'skipped')) {
      result.status = 'skipped';
    } else {
      result.status = 'failed';
    }

    const completedAt = this.now();
    const completionLevel =
      result.status === 'failed'
        ? 'error'
        : result.status === 'partial'
          ? 'warn'
          : 'info';
    void this.log(
      completionLevel,
      'scheduler.task.run.completed',
      `${task.plugin}.${task.taskId} run ${runId} ${result.status}`,
      {
        plugin: task.plugin,
        task_id: task.taskId,
        run_id: runId,
        status: result.status,
        duration_ms: Math.max(0, completedAt - startedAt),
        workspace_results: result.workspace_results,
      },
    );
    await this.persistPluginRun(task, runId, trigger, {
      status: result.status,
      started_at: startedAtIso,
      completed_at: new Date(completedAt).toISOString(),
      workspace_ids: workspaceIds,
      workspace_results: result.workspace_results,
      ...(metadata ? { metadata } : {}),
    });

    task.inFlight = null;
    this.persistState();
    for (const workspaceId of workspaceIds) {
      this.emit('activity.changed', {
        workspace_id: workspaceId,
        authority: `${task.plugin}-scheduler`,
        source_id: runId,
      });
    }

    // Drain manual queue for this task (single_flight only).
    if (task.policy.execution.single_flight === true && task.manualQueue.length > 0) {
      const next = task.manualQueue.shift()!;
      // Schedule on a microtask to avoid stack-blowing recursion when many
      // entries are queued back-to-back.
      void Promise.resolve().then(() =>
        this.runOnce(task, 'manual', next.runId, next.workspaceIds, {}, new Map(), next.metadata).catch(
          () => {
            /* logged inside runOnce */
          },
        ),
      );
    }

    return result;
  }

  private async runForWorkspace(
    task: RegisteredTask,
    runId: string,
    trigger: ScheduledTaskTrigger,
    workspaceId: string,
    candidate: ScheduledWorkspaceCandidate | undefined,
    out: ScheduledTaskRunResult,
    /**
     * Acquisition handed off from the poll path. When non-null we re-use it
     * (avoiding a second `acquireExecutor` call that would otherwise see the
     * ws as already-active and lose the `transient` flag, leaking the pin).
     * Either way, the finally clause is responsible for releasing.
 */
    preAcquired: AcquiredExecutor | null,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    let acquired: AcquiredExecutor | null = preAcquired;
    const startedAt = new Date(this.now()).toISOString();
    const recordOutcome = (
      result: ScheduledTaskRunResult['workspace_results'][string],
    ): void => {
      const finishedAt = new Date(this.now()).toISOString();
      const ws = this.workspaceState(task, workspaceId);
      ws.last_run_completed_at = finishedAt;
      ws.last_run = {
        run_id: runId,
        trigger,
        status:
          result.status === 'ok'
            ? 'completed'
            : result.status === 'failed'
              ? 'failed'
              : 'skipped',
        started_at: startedAt,
        finished_at: finishedAt,
        ...(result.error_message
          ? { error_message: result.error_message }
          : {}),
      };
      if (result.status === 'ok') {
        ws.last_success_at = finishedAt;
        ws.consecutive_failures = 0;
        ws.interactive_sessions_since_success = 0;
      } else if (result.status === 'failed') {
        this.recordWorkspaceFailure(task, workspaceId, finishedAt);
      }
    };
    if (!acquired) {
      try {
        acquired = await this.acquireExecutor(task, workspaceId, {
          phase: trigger === 'manual' ? 'manual' : 'run',
          run_id: runId,
          trigger,
        });
      } catch (err) {
        const result = {
          status: 'failed',
          error_message: (err as Error).message,
        } as const;
        out.workspace_results[workspaceId] = result;
        recordOutcome(result);
        void this.log(
          'warn',
          'scheduler.task.transient_pin_failed',
          `${task.plugin}.${task.taskId} transient pin failed for ${workspaceId}`,
          {
            plugin: task.plugin,
            task_id: task.taskId,
            run_id: runId,
            workspace_id: workspaceId,
            error_message: (err as Error).message,
          },
        );
        return;
      }
      if (!acquired) {
        const result = {
          status: 'skipped',
          error_message: 'workspace_dormant_active_only',
        } as const;
        out.workspace_results[workspaceId] = result;
        recordOutcome(result);
        return;
      }
    }
    try {
      const runResult = await acquired.bridge.dispatchScheduledTask(
        task.plugin,
        task.taskId,
        trigger,
        runId,
        [
          {
            workspace_id: workspaceId,
            candidate: candidate ?? { workspace_id: workspaceId, needs_run: true },
          },
        ],
        this.makeTrace(),
        task.runTimeoutMs,
        metadata,
      );
      const wsResult =
        runResult.workspace_results[workspaceId] ?? {
          status: 'ok' as const,
          completed_at: new Date(this.now()).toISOString(),
        };
      out.workspace_results[workspaceId] = wsResult;
      recordOutcome(wsResult);
    } catch (err) {
      const result = {
        status: 'failed',
        error_message: (err as Error).message,
      } as const;
      out.workspace_results[workspaceId] = result;
      recordOutcome(result);
      void this.log(
        'error',
        'scheduler.task.run.failed',
        `${task.plugin}.${task.taskId} run ${runId} ${workspaceId} threw`,
        {
          plugin: task.plugin,
          task_id: task.taskId,
          run_id: runId,
          workspace_id: workspaceId,
          error_message: (err as Error).message,
        },
      );
    } finally {
      // releasePin is a no-op for non-transient acquisitions, so we always
      // call it — that keeps the contract simple: every successful
      // `acquireExecutor` is paired with a `releasePin` regardless of where
      // the acquisition originated (poll-path handoff or runForWorkspace's
      // own acquire).
      const workspaceResult = out.workspace_results[workspaceId];
      await this.releasePin(acquired, {
        reason:
          workspaceResult?.status === 'failed'
            ? 'run_failed'
            : workspaceResult?.status === 'skipped'
              ? 'run_skipped'
              : 'run_completed',
        run_id: runId,
        trigger,
      });
    }
  }

  private recordWorkspaceFailure(
    task: RegisteredTask,
    workspaceId: string,
    failedAt = new Date(this.now()).toISOString(),
  ): void {
    const ws = this.workspaceState(task, workspaceId);
    ws.last_failure_at = failedAt;
    ws.consecutive_failures = (ws.consecutive_failures ?? 0) + 1;
  }

  // ── executor acquisition / transient pin ────────────────────────────

  private async acquireExecutor(
    task: RegisteredTask,
    workspaceId: string,
    context: SchedulerLeaseContext,
  ): Promise<AcquiredExecutor | null> {
    const mode: ScheduledTaskActivationRequired =
      task.policy.activation_required ?? 'transient_pin';
    const existing = this.deps.getBridge(workspaceId);
    if (existing) {
      if (
        mode === 'active_only' ||
        typeof this.deps.workspaces.pin !== 'function'
      ) {
        return {
          bridge: existing,
          transient: false,
          workspaceId,
          plugin: task.plugin,
          taskId: task.taskId,
          context,
        };
      }
      await this.deps.workspaces.pin(workspaceId, {
        owner: 'scheduler-transient',
      });
      this.logTransientPin(task, workspaceId, context);
      return {
        bridge: existing,
        transient: true,
        workspaceId,
        plugin: task.plugin,
        taskId: task.taskId,
        context,
      };
    }
    if (mode === 'active_only') return null;
    try {
      await this.deps.workspaces.pin(workspaceId, {
        owner: 'scheduler-transient',
      });
    } catch (err) {
      throw new NoExecutorError(workspaceId, err);
    }
    // `WorkspaceManager.pin` runs `onActiveChanged` as an
    // `afterCommit` lifecycle step, and `withRegistryTransaction` awaits it
    // before resolving. HarnessServices wires `onActiveChanged` to
    // `openWorkspace(id)`, which forks the pluginHost child and waits for
    // `bridge.start()` to finish. So by the time `pin()` returns, `getBridge`
    // is expected to resolve. If it still doesn't (e.g. the host wired no
    // `onActiveChanged` callback in tests, or `openWorkspace` failed and
    // swallowed the error), we unpin and surface a NoExecutorError so the
    // poll cycle records a transient_pin_failed and retries on its next
    // cadence rather than spinning forever.
    const bridge = this.deps.getBridge(workspaceId);
    if (!bridge) {
      await this.deps.workspaces
        .unpin(workspaceId, { owner: 'scheduler-transient' })
        .catch(() => {
        /* best-effort */
      });
      throw new NoExecutorError(
        workspaceId,
        'pin succeeded but pluginHost bridge is still unavailable',
      );
    }
    this.logTransientPin(task, workspaceId, context);
    return {
      bridge,
      transient: true,
      workspaceId,
      plugin: task.plugin,
      taskId: task.taskId,
      context,
    };
  }

  private logTransientPin(
    task: RegisteredTask,
    workspaceId: string,
    context: SchedulerLeaseContext,
  ): void {
    void this.log(
      'debug',
      'scheduler.task.transient_pin',
      `${task.plugin}.${task.taskId} transient pin ${workspaceId}`,
      {
        plugin: task.plugin,
        task_id: task.taskId,
        workspace_id: workspaceId,
        ...context,
      },
    );
  }

  private async releasePin(
    acquired: AcquiredExecutor,
    context: SchedulerLeaseReleaseContext,
  ): Promise<void> {
    if (!acquired.transient) return;
    try {
      await this.deps.workspaces.unpin(acquired.workspaceId, {
        owner: 'scheduler-transient',
      });
      const owners =
        typeof this.deps.workspaces.pinOwnersSnapshot === 'function'
          ? this.deps.workspaces.pinOwnersSnapshot(acquired.workspaceId)
          : undefined;
      void this.log(
        'debug',
        'scheduler.task.transient_unpin',
        `transient unpin ${acquired.workspaceId}`,
        {
          plugin: acquired.plugin,
          task_id: acquired.taskId,
          workspace_id: acquired.workspaceId,
          phase: acquired.context.phase,
          ...context,
          ...(owners
            ? {
                user_pinned: owners.user > 0,
                remaining_transient_leases:
                  owners['scheduler-transient'],
                kept_active:
                  owners.user > 0 || owners['scheduler-transient'] > 0,
              }
            : {}),
        },
      );
    } catch (err) {
      void this.log(
        'warn',
        'scheduler.task.transient_unpin_failed',
        `transient unpin ${acquired.workspaceId} failed`,
        {
          plugin: acquired.plugin,
          task_id: acquired.taskId,
          workspace_id: acquired.workspaceId,
          phase: acquired.context.phase,
          ...context,
          error_message: (err as Error).message,
        },
      );
    }
  }

  /**
   * Release every entry in a pre-acquired map. Used on `runOnce` early-bail
   * paths (cancelled / shuttingDown / single_flight overlap) where we own
   * the acquisitions but never made it to `runForWorkspace`'s finally.
 */
  private async releaseAllPreAcquired(
    preAcquired: Map<string, AcquiredExecutor>,
    context: SchedulerLeaseReleaseContext,
  ): Promise<void> {
    if (preAcquired.size === 0) return;
    const all = [...preAcquired.values()];
    preAcquired.clear();
    for (const acq of all) {
      await this.releasePin(acq, context);
    }
  }

  // ── trigger gates ────────────────────────────────────────────────────

  private evaluateIdleGate(
    task: RegisteredTask,
    workspaceId: string,
  ): TriggerGateDecision {
    const cfg = task.policy.triggers.idle;
    if (!cfg || !cfg.enabled) {
      return { trigger: 'idle', eligible: false, reason: 'trigger_disabled' };
    }
    const ws = this.workspaceState(task, workspaceId);
    const now = this.now();
    const cooldown =
      task.policy.failure_cooldown_ms ?? DEFAULT_FAILURE_COOLDOWN_MS;
    if (ws.last_failure_at && now - Date.parse(ws.last_failure_at) < cooldown) {
      return {
        trigger: 'idle',
        eligible: false,
        reason: 'failure_cooldown',
        eligible_at: new Date(
          Date.parse(ws.last_failure_at) + cooldown,
        ).toISOString(),
      };
    }
    if (
      ws.last_run_started_at &&
      now - Date.parse(ws.last_run_started_at) < cfg.min_since_last_run_ms
    ) {
      return {
        trigger: 'idle',
        eligible: false,
        reason: 'min_since_last_run',
        eligible_at: new Date(
          Date.parse(ws.last_run_started_at) + cfg.min_since_last_run_ms,
        ).toISOString(),
      };
    }
    if (
      ws.last_interactive_session_at &&
      now - Date.parse(ws.last_interactive_session_at) <
        cfg.quiet_after_interactive_ms
    ) {
      return {
        trigger: 'idle',
        eligible: false,
        reason: 'quiet_after_interactive',
        eligible_at: new Date(
          Date.parse(ws.last_interactive_session_at) +
            cfg.quiet_after_interactive_ms,
        ).toISOString(),
      };
    }
    return { trigger: 'idle', eligible: true };
  }

  private evaluateSafetyGate(
    task: RegisteredTask,
    workspaceId: string,
  ): TriggerGateDecision {
    const cfg = task.policy.triggers.safety;
    if (!cfg || !cfg.enabled) {
      return { trigger: 'safety', eligible: false, reason: 'trigger_disabled' };
    }
    const ws = this.workspaceState(task, workspaceId);
    const now = this.now();
    const cooldown =
      task.policy.failure_cooldown_ms ?? DEFAULT_FAILURE_COOLDOWN_MS;
    if (ws.last_failure_at && now - Date.parse(ws.last_failure_at) < cooldown) {
      return {
        trigger: 'safety',
        eligible: false,
        reason: 'failure_cooldown',
        eligible_at: new Date(
          Date.parse(ws.last_failure_at) + cooldown,
        ).toISOString(),
      };
    }
    if (
      ws.last_run_started_at &&
      now - Date.parse(ws.last_run_started_at) < cfg.min_since_last_run_ms
    ) {
      return {
        trigger: 'safety',
        eligible: false,
        reason: 'min_since_last_run',
        eligible_at: new Date(
          Date.parse(ws.last_run_started_at) + cfg.min_since_last_run_ms,
        ).toISOString(),
      };
    }
    return { trigger: 'safety', eligible: true };
  }

  // ── workspace selection ─────────────────────────────────────────────

  private async resolveWorkspaceIds(task: RegisteredTask): Promise<string[]> {
    const selector = task.policy.workspace_selector ?? 'all';
    if (selector === 'active') {
      return this.deps.workspaces.activeIdsSnapshot();
    }
    // 'all'
    const all = await this.deps.workspaces.list();
    return all.map((entry) => entry.id);
  }

  private defaultManualWorkspaces(): string[] {
    return this.deps.workspaces.activeIdsSnapshot();
  }

  // ── state helpers ───────────────────────────────────────────────────

  private taskKey(plugin: string, taskId: string): string {
    return `${plugin}\u0000${taskId}`;
  }

  private findTask(plugin: string, taskId: string): RegisteredTask | null {
    return this.tasks.get(this.taskKey(plugin, taskId)) ?? null;
  }

  private taskState(task: RegisteredTask): SchedulerTaskStateRecord {
    const stateKey = `${task.plugin}:${task.taskId}`;
    let rec = this.state.tasks[stateKey];
    if (!rec) {
      rec = {
        plugin: task.plugin,
        task_id: task.taskId,
        workspaces: {},
      };
      this.state.tasks[stateKey] = rec;
    }
    return rec;
  }

  private workspaceState(
    task: RegisteredTask,
    workspaceId: string,
  ): PluginAdaptiveWorkspaceState {
    const rec = this.taskState(task);
    let ws = rec.workspaces[workspaceId];
    if (!ws) {
      ws = {};
      const latestInteractive =
        this.latestInteractiveSessionByWorkspace.get(workspaceId);
      if (latestInteractive) {
        ws.last_interactive_session_at = latestInteractive;
      }
      rec.workspaces[workspaceId] = ws;
    }
    return ws;
  }

  private applyInteractiveActivity(
    ws: ScheduledTaskWorkspaceStateView,
    occurredAt: string,
    incrementSessionsSinceSuccess: boolean,
  ): boolean {
    if (!this.isLaterInstant(occurredAt, ws.last_interactive_session_at)) {
      return false;
    }
    ws.last_interactive_session_at = occurredAt;
    if (
      incrementSessionsSinceSuccess &&
      this.isLaterInstant(occurredAt, ws.last_success_at)
    ) {
      ws.interactive_sessions_since_success =
        (ws.interactive_sessions_since_success ?? 0) + 1;
    }
    return true;
  }

  private rememberLatestInteractiveSession(
    workspaceId: string,
    occurredAt: string,
  ): void {
    const previous =
      this.latestInteractiveSessionByWorkspace.get(workspaceId);
    if (this.isLaterInstant(occurredAt, previous)) {
      this.latestInteractiveSessionByWorkspace.set(workspaceId, occurredAt);
    }
  }

  private rebuildInteractiveSessionCache(): void {
    this.latestInteractiveSessionByWorkspace.clear();
    for (const rec of Object.values(this.state.tasks)) {
      for (const [workspaceId, ws] of Object.entries(rec.workspaces)) {
        if (!ws.last_interactive_session_at) continue;
        this.rememberLatestInteractiveSession(
          workspaceId,
          ws.last_interactive_session_at,
        );
      }
    }
  }

  private isLaterInstant(candidate: string, previous: string | undefined): boolean {
    if (!previous) return true;
    const candidateMs = Date.parse(candidate);
    const previousMs = Date.parse(previous);
    if (Number.isNaN(candidateMs)) return candidate > previous;
    if (Number.isNaN(previousMs)) return true;
    return candidateMs > previousMs;
  }

  private stateView(task: RegisteredTask): ScheduledTaskStateView {
    const rec = this.taskState(task);
    return {
      ...(rec.last_polled_at !== undefined
        ? { last_polled_at: rec.last_polled_at }
        : {}),
      ...(rec.next_poll_after_at !== undefined
        ? { next_poll_after_at: rec.next_poll_after_at }
        : {}),
      // The scheduler-owned last result is not plugin probe state.
      workspaces: Object.fromEntries(
        Object.entries(rec.workspaces).map(([workspaceId, state]) => {
          const { last_run: _lastRun, ...probeState } = state;
          return [workspaceId, structuredClone(probeState)];
        }),
      ),
    };
  }

  // ── persistence ─────────────────────────────────────────────────────

  /**
   * State v1 is a one-shot migration input. Its task/workspace facts
   * are projected into the global scope's tagged state file; subsequent
   * writes update only that unified store.
 */
  private async migrateLegacyPluginState(): Promise<void> {
    if (Object.keys(this.state.tasks).length === 0) {
      const residualJournal = path.join(
        this.schedulerRoot,
        'journal',
        'migration_rfc0020_v1.json',
      );
      const completed = await fs
        .readFile(residualJournal, 'utf8')
        .then((raw) => {
          const value = JSON.parse(raw) as { completed?: boolean };
          return value.completed === true;
        })
        .catch(() => false);
      if (completed) await fs.unlink(residualJournal).catch(() => undefined);
      return;
    }
    let legacyRaw = '';
    try {
      legacyRaw = await fs.readFile(this.stateFilePath, 'utf8');
    } catch {
      legacyRaw = JSON.stringify(this.state);
    }
    const digest = sha256(legacyRaw);
    const journalPath = path.join(
      this.schedulerRoot,
      'journal',
      'migration_rfc0020_v1.json',
    );
    const marker = await fs.readFile(journalPath, 'utf8')
      .then((raw) => JSON.parse(raw) as { digest?: string; completed?: boolean })
      .catch(() => null);
    const store = new ScopedScheduledTaskStore(this.globalStoreRoot, {
      kind: 'global',
    });
    await store.ensure();
    if (!marker || marker.digest !== digest || marker.completed !== true) {
      await atomicWriteJson(journalPath, {
        version: 1,
        digest,
        source: this.stateFilePath,
        started_at: new Date(this.now()).toISOString(),
        completed: false,
      });
      const backupPath = path.join(
        this.schedulerRoot,
        'legacy',
        'state.v1.json',
      );
      const existingBackup = await fs
        .readFile(backupPath, 'utf8')
        .catch(() => null);
      if (existingBackup === null) {
        await atomicWriteFile(backupPath, legacyRaw);
      } else if (
        sha256(existingBackup) !== digest &&
        stableJson(JSON.parse(existingBackup)) !== stableJson(this.state)
      ) {
        throw new Error(
          'scheduler legacy state backup exists with a different digest',
        );
      }
      await this.persistPluginStateToUnifiedStore();
      await atomicWriteJson(journalPath, {
        version: 1,
        digest,
        source: this.stateFilePath,
        completed_at: new Date(this.now()).toISOString(),
        completed: true,
      });
    }
    await fs.unlink(this.stateFilePath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );
    await fs.unlink(journalPath).catch(() => undefined);
  }

  private async loadUnifiedPluginState(): Promise<void> {
    const store = new ScopedScheduledTaskStore(this.globalStoreRoot, {
      kind: 'global',
    });
    const unified = await store.readState().catch(() => null);
    if (!unified) return;
    for (const entry of Object.values(unified.entries)) {
      if (entry.kind !== 'plugin_adaptive') continue;
      this.state.tasks[`${entry.plugin}:${entry.task_id}`] = {
        plugin: entry.plugin,
        task_id: entry.task_id,
        ...(entry.last_polled_at
          ? { last_polled_at: entry.last_polled_at }
          : {}),
        ...(entry.next_poll_after_at
          ? { next_poll_after_at: entry.next_poll_after_at }
          : {}),
        workspaces: structuredClone(entry.workspaces),
      };
    }
    this.rebuildInteractiveSessionCache();
  }

  private async persistPluginStateToUnifiedStore(): Promise<void> {
    const store = new ScopedScheduledTaskStore(this.globalStoreRoot, {
      kind: 'global',
    });
    await store.ensure();
    const unified = await store.readState();
    for (const [key, entry] of Object.entries(unified.entries)) {
      if (entry.kind === 'plugin_adaptive') delete unified.entries[key];
    }
    const indexPath = path.join(this.schedulerRoot, 'task-index.json');
    let index: ScheduledTaskIndex = { version: 1, entries: {} };
    try {
      const parsed = JSON.parse(await fs.readFile(indexPath, 'utf8')) as ScheduledTaskIndex;
      if (parsed.version === 1 && parsed.entries) index = parsed;
    } catch {
      // Derived cache: rebuild the plugin slice below.
    }
    for (const [key, value] of Object.entries(index.entries)) {
      if (value.ref.kind === 'plugin_adaptive') delete index.entries[key];
    }
    for (const rec of Object.values(this.state.tasks)) {
      const ref = {
        kind: 'plugin_adaptive' as const,
        scope: { kind: 'global' as const },
        owner: { kind: 'plugin' as const },
        plugin: rec.plugin,
        task_id: rec.task_id,
      };
      const registered = this.findTask(rec.plugin, rec.task_id);
      const stateEntry: PluginAdaptiveStateEntry = {
        kind: 'plugin_adaptive',
        owner: 'plugin',
        plugin: rec.plugin,
        task_id: rec.task_id,
        registration_fingerprint: registered
          ? sha256(
              stableJson({
                id: registered.taskId,
                policy: registered.policy,
                timeout_ms: registered.timeoutMs,
                run_timeout_ms: registered.runTimeoutMs,
              }),
            )
          : `legacy:${sha256(stableJson(rec))}`,
        ...(rec.last_polled_at
          ? { last_polled_at: rec.last_polled_at }
          : {}),
        ...(rec.next_poll_after_at
          ? { next_poll_after_at: rec.next_poll_after_at }
          : {}),
        workspaces: structuredClone(rec.workspaces),
        ...(registered?.inFlight
          ? { active_run_ids: [registered.inFlight.runId] }
          : {}),
      };
      const refHash = taskRefHash(ref);
      unified.entries[refHash] = stateEntry;
      if (registered) {
        index.entries[refHash] = {
          ref,
          definition_fingerprint: stateEntry.registration_fingerprint,
          next_wake_at: new Date(registered.nextPollAt).toISOString(),
          ...(registered.inFlight
            ? { active_run_ids: [registered.inFlight.runId] }
            : {}),
        };
      }
    }
    await store.writeState(unified);
    await atomicWriteJson(indexPath, index);
  }

  private async persistPluginRun(
    task: RegisteredTask,
    runId: string,
    trigger: ScheduledTaskTrigger,
    fields: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.enqueueSchedulerWrite(async () => {
        const store = new ScopedScheduledTaskStore(this.globalStoreRoot, {
          kind: 'global',
        });
        await store.ensure();
        await store.writePluginRun(task.plugin, runId, {
          schema_version: 1,
          task_scope: 'global',
          task_owner: 'plugin',
          plugin: task.plugin,
          task_id: task.taskId,
          run_id: runId,
          trigger,
          registration_snapshot: {
            policy: task.policy,
            timeout_ms: task.timeoutMs,
            run_timeout_ms: task.runTimeoutMs,
          },
          ...fields,
        });
      });
    } catch (error) {
      await this.log(
        'warn',
        'scheduler.task.run_audit_failed',
        String(error),
        {
          plugin: task.plugin,
          task_id: task.taskId,
          run_id: runId,
        },
      );
    }
  }

  /**
   * Coalesce pending state writes — a poll + run pair fires multiple
   * `persistState()` in close succession, no need to write the file each
   * time. We keep the latest snapshot and write once per microtask drain.
 */
  private persistState(): void {
    // Real daemon shutdown drains scheduled runs before stopping this service.
    // A probe already in flight may still finish afterward; do not let it
    // enqueue a fresh state/index write behind shutdown's final drain.
    if (this.shuttingDown) return;
    const queued = new Promise<void>((resolve) => {
      this.stateWriteQueue.push(() => resolve());
    });
    void queued;
    if (this.stateWriting) return;
    this.stateWriting = true;
    void this.flushStateWrites();
  }

  private async flushStateWrites(): Promise<void> {
    while (this.stateWriteQueue.length > 0) {
      // Snapshot current writers; subsequent writes during file I/O will
      // append to the queue and we'll loop again.
      const drained = this.stateWriteQueue.splice(0);
      try {
        await this.enqueueSchedulerWrite(() =>
          this.persistPluginStateToUnifiedStore(),
        );
      } catch (err) {
        await this.log(
          'warn',
          'scheduler.state.write_failed',
          (err as Error).message,
          {},
        ).catch(() => {});
      } finally {
        for (const r of drained) r();
      }
    }
    this.stateWriting = false;
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private makeTrace(): {
    trace_id: string;
    span_id: string;
    parent_span_id?: string;
  } {
    const parent = currentTrace();
    return parent
      ? childOf(parent)
      : { trace_id: shortId(), span_id: shortId() };
  }

  private enqueueSchedulerWrite<T>(fn: () => Promise<T>): Promise<T> {
    return this.schedulerWrites.run(fn);
  }

  private async drainSchedulerWrites(): Promise<void> {
    await this.schedulerWrites.drain();
  }

  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    message: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const write = this.deps.daemonLog
      .write({
        level,
        source: 'harness',
        event,
        message,
        fields,
      })
      .catch(() => {
        /* best-effort */
      });
    this.pendingLogWrites.add(write);
    void write.finally(() => this.pendingLogWrites.delete(write));
    return write;
  }
}

interface AcquiredExecutor {
  bridge: PluginHostBridge;
  /** True if this acquisition created a fresh pin we must release. */
  transient: boolean;
  workspaceId: string;
  plugin: string;
  taskId: string;
  context: SchedulerLeaseContext;
}

function schedulerScope(ref: SchedulerTaskRef): 'workspace' | 'global' {
  return ref.kind === 'core_proposal' ? 'workspace' : ref.scope.kind;
}

function schedulerOwner(ref: SchedulerTaskRef): 'core' | 'plugin' | 'user' {
  return ref.kind === 'core_proposal' ? 'core' : ref.owner.kind;
}
