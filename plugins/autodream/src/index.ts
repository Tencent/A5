// @a5/plugin-autodream
//
// Nightly maintenance worker. The plugin no longer self-drives via
// `setInterval`. Cadence is declared via `manifest.scheduled_tasks` and the
// daemon-global SchedulerService owns *when* to fire. We register a single
// `context-maintenance` task with `single_flight=true` so at most one run is
// in flight across all workspaces at any time.
//
// IMPORTANT — single-workspace authority. Each pluginHost child process is
// forked per active workspace and has its `A5_WORKSPACE_ID` / `A5_WORKSPACE_PATH`
// pinned at fork-time. Daemon scheduler dispatches probe / run
// to the **target workspace's own bridge**, so this plugin
// instance ONLY ever speaks for the one ws it was loaded into. We:
//   - probe: answer `needs_run` for our own ws id only; ignore any other ids
//            scheduler may have bundled into `ctx.workspace_ids`.
//   - run:   process only the entry whose `workspace_id` matches ours;
//            anything else is reported `skipped`. We never list other
//            workspaces in registry / fs.
//
// Stages:
//   1. trim_mentioned         — IMPLEMENTED (S stage)
//   2. handle_deletions       — deterministic Context lifecycle maintenance
//   3. semantic_build         — one isolated Agent generation
//   4. cleanup_soft_deleted   — session retention maintenance
//
// State:
//   - `<ws>/.a5/plugins/autodream/state.json` per-ws stage progress
//   - `~/.config/a5/plugins/autodream/nightly-coordinator.json` daemon-wide
//     coordinator (cost_used / trace_id / failures — shared across per-ws runs)

import { randomUUID } from 'node:crypto';
import {
  defineActivitySource,
  defineHook,
  defineScheduledTask,
  ipcRequest,
  pluginLog,
} from '@a5/sdk/runtime';
import type {
  HookResult,
  PluginManifest,
  ScheduledTaskPublicStatus,
  ScheduledTaskProbeContext,
  ScheduledTaskProbeResult,
  ScheduledTaskRunContext,
  ScheduledTaskRunResult,
  ScheduledTaskRequestContext,
  ScheduledTaskRequestResult,
  ScheduledTaskStatusResult,
  ToolDefinition,
  SemanticActivityWorkUnitV1,
} from '@a5/sdk';
import { sanitizeActivityFailure } from '@a5/sdk';
import { PLUGIN_DESCRIPTION } from './prompts.js';
import {
  SEMANTIC_BUILD_TOOLS,
  SEMANTIC_DB_PERMISSION,
} from './semantic-db-tool.js';
import { runWorkspaceMaintenance } from './coordinator.js';
import { UnreleasedAutodreamAgentError } from './agent-lifecycle.js';
import { logAutodreamError } from './errors.js';
import {
  drainPendingProposalEvidence,
  proposalEvidenceErrorFields,
  runWithProposalEvidenceDrains,
  toProposalEvidenceLogError,
} from './proposal-evidence.js';
import {
  EMPTY_TREE_SHA,
  ensureMemoryGitRepo,
  gitHasBodyFilesInWorktree,
  gitHasChangesSince,
  gitHeadSha,
} from './git-memory.js';
import { userMemoryDir, workspaceMemoryDir } from './memory.js';
import {
  loadConfig,
  loadState,
  requestManualSemanticBuild,
  saveState,
} from './state.js';
import { loadUserMemoryState } from './coordinator.js';
import {
  resolveWorkspace,
  todayKey,
  type AutodreamState,
  type WorkspaceCtx,
} from './types.js';
import { resolveSemanticBuildReason } from './stages.js';

const PLUGIN_NAME = 'autodream';
const TASK_ID = 'context-maintenance';

const noopOnStart = defineHook(
  'session.start',
  async (_payload): Promise<HookResult<'session.start'>> => ({}),
  { id: 'autodream-session-start' },
);

// ── probe ─────────────────────────────────────────────────────────────────────
//
// Plugin owns the "is there work worth doing for *my* ws" decision; the
// daemon scheduler owns the "is it time" decision and which workspaces to
// poll. We answer needs_run=true when ANY of these holds:
//   - a semantic rebuild is pending, interrupted, uninitialized, or periodic-due, OR
//   - our workspace memory dir has drifted from `last_memory_commit`, OR
//   - the user memory dir has drifted from its baseline (so even a clean
//     ws still triggers a U pass via this ws's bridge).
//
// We deliberately do NOT enumerate `ctx.workspace_ids` — this plugin
// instance speaks for exactly one ws (the one whose env was pinned into
// our pluginHost child). Other ids in `ctx.workspace_ids` belong to other
// pluginHost children and the scheduler will route to them separately.

export function hasPendingSemanticRebuild(state: AutodreamState | null): boolean {
  return Boolean(
    state?.semantic_build.manual_request ||
    state?.semantic_build.generation_id,
  );
}

export async function semanticMaintenanceDue(
  ws: WorkspaceCtx,
  state: AutodreamState | null,
): Promise<boolean> {
  if (hasPendingSemanticRebuild(state)) return true;
  const probe = await ipcRequest('main/probe_aci_semantic_build', {
    workspace_id: ws.id,
  });
  const cfg = await loadConfig(ws);
  return resolveSemanticBuildReason(
    probe,
    state ?? { semantic_build: {} },
    cfg.semantic_full_review_interval_days,
  ) !== null;
}

async function probeOwnWorkspace(
  ws: WorkspaceCtx,
): Promise<{
  needs_run: boolean;
  reason:
    | 'proposal_evidence_pending'
    | 'semantic_maintenance'
    | 'workspace_memory_drift'
    | 'user_memory_drift'
    | 'memory_recovery'
    | 'no_change';
}> {
  // An interrupted semantic rebuild is authoritative pending work even when
  // both memory git stores are clean. An ACI with contexts but no completed
  // semantic rebuild is also work: this is what makes a newly mounted
  // workspace organize itself without requiring a manual command.
  try {
    const state = await loadState(ws);
    if (state?.memory_recovery_pending || state?.pending_user_memory) {
      return { needs_run: true, reason: 'memory_recovery' };
    }
    if (state?.pending_proposal_evidence?.length) {
      return { needs_run: true, reason: 'proposal_evidence_pending' };
    }
    if (await semanticMaintenanceDue(ws, state)) {
      return { needs_run: true, reason: 'semantic_maintenance' };
    }
  } catch (err) {
    pluginLog('warn', 'autodream.probe.semantic_state_failed', 'failed to inspect semantic rebuild state', {
      workspace_id: ws.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Workspace memory drift.
  let wsDirty = false;
  try {
    const memDir = workspaceMemoryDir(ws.root);
    await ensureMemoryGitRepo(memDir);
    const state = await loadState(ws);
    let baseline = state?.last_memory_commit ?? null;
    if (!baseline) {
      // First-ever run: trigger if there are any body files in the working
      // tree (tracked OR untracked) — i.e. anything has changed since the
      // last (empty) baseline commit. Otherwise nothing to do.
      const hasBody = await gitHasBodyFilesInWorktree(memDir);
      baseline = hasBody ? EMPTY_TREE_SHA : await gitHeadSha(memDir);
    }
    wsDirty = await gitHasChangesSince(memDir, baseline);
  } catch (err) {
    pluginLog('warn', 'autodream.probe.ws_diff_failed', 'failed to diff ws memory', {
      workspace_id: ws.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (wsDirty) {
    return { needs_run: true, reason: 'workspace_memory_drift' };
  }

  // User memory drift — a ws-anchored U pass can still pick up user-side
  // edits, so report needs_run=true on user drift even when our ws is clean.
  let userDirty = false;
  try {
    const userMemDir = userMemoryDir();
    await ensureMemoryGitRepo(userMemDir);
    const userState = await loadUserMemoryState();
    if (userState?.recovery_pending) return { needs_run: true, reason: 'memory_recovery' };
    let baseline = userState?.last_memory_commit ?? null;
    if (!baseline) {
      const hasBody = await gitHasBodyFilesInWorktree(userMemDir);
      baseline = hasBody ? EMPTY_TREE_SHA : await gitHeadSha(userMemDir);
    }
    userDirty = await gitHasChangesSince(userMemDir, baseline);
  } catch (err) {
    pluginLog('warn', 'autodream.probe.user_diff_failed', 'failed to diff user memory', {
      workspace_id: ws.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    needs_run: userDirty,
    reason: userDirty ? 'user_memory_drift' : 'no_change',
  };
}

async function autodreamProbe(
  ctx: ScheduledTaskProbeContext,
): Promise<ScheduledTaskProbeResult> {
  const ws = resolveWorkspace();
  if (!ws) {
    pluginLog('warn', 'autodream.probe.no_workspace', 'no workspace pinned in env; cannot probe', {});
    return { candidates: [] };
  }
  // Defensive: only answer for our own ws id, even if scheduler bundled
  // others in `ctx.workspace_ids`. Other ids belong to other pluginHost
  // children and scheduler will route to them via their own bridges.
  if (!ctx.workspace_ids.includes(ws.id)) {
    return { candidates: [] };
  }
  try {
    const { needs_run, reason } = await probeOwnWorkspace(ws);
    pluginLog(
      'debug',
      'autodream.scheduler.probe',
      'scheduler probe completed',
      {
        task_id: ctx.task_id,
        workspace_id: ws.id,
        needs_run,
        reason,
      },
    );
    return { candidates: [{ workspace_id: ws.id, needs_run }] };
  } catch (err) {
    pluginLog(
      'warn',
      'autodream.scheduler.probe',
      'scheduler probe failed',
      {
        task_id: ctx.task_id,
        workspace_id: ws.id,
        needs_run: false,
        reason: 'probe_failed',
        error_message: err instanceof Error ? err.message : String(err),
      },
    );
    return { candidates: [{ workspace_id: ws.id, needs_run: false }] };
  }
}

// ── run ───────────────────────────────────────────────────────────────────────
//
// Same constraint as probe: this plugin instance only owns its own ws.
// We process the matching entry in `ctx.workspaces`; other entries are
// reported `skipped` (in practice scheduler routes per-bridge so we'd
// only ever see our own id, but defensive filtering keeps the contract
// honest).

async function autodreamRun(
  ctx: ScheduledTaskRunContext,
): Promise<ScheduledTaskRunResult> {
  const out: ScheduledTaskRunResult = {
    status: 'ok',
    workspace_results: {},
  };
  pluginLog(
    'info',
    'autodream.scheduler.run',
    'scheduler run dispatched',
    {
      phase: 'started',
      task_id: ctx.task_id,
      run_id: ctx.run_id,
      trigger: ctx.trigger,
      workspace_ids: ctx.workspaces.map((entry) => entry.workspace_id),
    },
  );
  const ws = resolveWorkspace();
  if (!ws) {
    pluginLog('warn', 'autodream.run.no_workspace', 'no workspace pinned in env; cannot run', {
      run_id: ctx.run_id,
    });
    for (const entry of ctx.workspaces) {
      out.workspace_results[entry.workspace_id] = {
        status: 'skipped',
        error_message: 'plugin_workspace_unbound',
      };
    }
    out.status = 'skipped';
    pluginLog(
      'info',
      'autodream.scheduler.run',
      'scheduler run completed',
      {
        phase: 'completed',
        task_id: ctx.task_id,
        run_id: ctx.run_id,
        trigger: ctx.trigger,
        status: out.status,
      },
    );
    return out;
  }
  for (const entry of ctx.workspaces) {
    const wsId = entry.workspace_id;
    if (wsId !== ws.id) {
      // Defensive: not our ws. Scheduler should not have routed this here.
      out.workspace_results[wsId] = {
        status: 'skipped',
        error_message: 'foreign_workspace_for_this_bridge',
      };
      continue;
    }
    try {
      const result = await runWithProposalEvidenceDrains({
        drain: () => drainPendingProposalEvidence(ws),
        maintain: () => runWorkspaceMaintenance(
          ws,
          ctx.trigger,
          ctx.run_id,
          undefined,
          ctx.metadata?.['semantic_rebuild'] === true,
        ),
        onDrainError: (error, phase) => {
          pluginLog('warn', 'autodream.proposal_evidence.drain_failed',
            'Proposal Evidence drain failed; maintenance continues', {
              workspace_id: wsId,
              run_id: ctx.run_id,
              phase,
              ...proposalEvidenceErrorFields(error),
            }, toProposalEvidenceLogError(error));
        },
      });
      out.workspace_results[wsId] = {
        status: result.ok ? 'ok' : 'failed',
        completed_at: new Date().toISOString(),
        ...(result.ok
          ? {}
          : {
              error_message: Object.entries(result.stages).map(([stage, outcome]) =>
                `${stage}: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''}` +
                `${outcome.skipped_work?.length ? `; skipped: ${outcome.skipped_work.join(', ')}` : ''}`,
              ).join('; '),
            }),
      };
      // Wiki reconciliation is intentionally decoupled from this
      // plugin. Dispatch the workspace lifecycle event only after W, S and U
      // have all stopped writing. The request/ack waits for durable queueing
      // by interested plugins, not for any autonomous Wiki agent to finish.
      await dispatchAutodreamCompleted({
        workspaceId: wsId,
        runId: ctx.run_id,
        trigger: ctx.trigger,
        status: result.ok ? 'ok' : 'partial',
      });
    } catch (err) {
      logAutodreamError('autodream.run.failed', err, { workspace_id: wsId, run_id: ctx.run_id });
      out.workspace_results[wsId] = {
        status: 'failed',
        error_message: err instanceof Error ? err.message : String(err),
      };
      if (err instanceof UnreleasedAutodreamAgentError) continue;
      await dispatchAutodreamCompleted({
        workspaceId: wsId,
        runId: ctx.run_id,
        trigger: ctx.trigger,
        status: 'failed',
      });
    }
  }

  // Aggregate top-level status.
  const statuses = Object.values(out.workspace_results).map((r) => r.status);
  if (statuses.length === 0) {
    out.status = 'skipped';
  } else if (statuses.every((s) => s === 'ok')) {
    out.status = 'ok';
  } else if (statuses.every((s) => s === 'skipped')) {
    out.status = 'skipped';
  } else if (statuses.some((s) => s === 'ok')) {
    out.status = 'partial';
  } else {
    out.status = 'failed';
  }
  const completionLevel =
    out.status === 'failed'
      ? 'error'
      : out.status === 'partial'
        ? 'warn'
        : 'info';
  pluginLog(
    completionLevel,
    'autodream.scheduler.run',
    'scheduler run completed',
    {
      phase: 'completed',
      task_id: ctx.task_id,
      run_id: ctx.run_id,
      trigger: ctx.trigger,
      status: out.status,
      workspace_results: out.workspace_results,
    },
  );
  return out;
}

async function dispatchAutodreamCompleted(input: {
  workspaceId: string;
  runId: string;
  trigger: ScheduledTaskRunContext['trigger'];
  status: 'ok' | 'partial' | 'failed';
}): Promise<void> {
  // The SDK event purposely exposes only externally meaningful trigger names.
  // Scheduler-only variants are not part of the current task contract, but
  // map defensively to `idle` if one is introduced by the scheduler.
  const trigger = input.trigger === 'manual' || input.trigger === 'safety'
    ? input.trigger
    : 'idle';
  try {
    const dispatched = await ipcRequest('main/dispatch_event', {
      event: 'workspace.autodream.completed',
      payload: {
        workspace_id: input.workspaceId,
        run_id: input.runId,
        trigger,
        status: input.status,
        completed_at: new Date().toISOString(),
      },
    });
    if (dispatched.failed_count > 0) {
      pluginLog('warn', 'autodream.workspace_completed.dispatch_partial',
        'workspace.autodream.completed had failed hook deliveries', {
          workspace_id: input.workspaceId,
          run_id: input.runId,
          handled_count: dispatched.handled_count,
          failed_count: dispatched.failed_count,
        });
    }
  } catch (error) {
    // W/S/U already has its own result and must not be reclassified because an
    // optional lifecycle consumer is unavailable or faulty.
    pluginLog('warn', 'autodream.workspace_completed.dispatch_failed',
      'workspace.autodream.completed dispatch failed', {
        workspace_id: input.workspaceId,
        run_id: input.runId,
        status: input.status,
        error: error instanceof Error ? error.message : String(error),
      });
  }
}

async function autodreamStatus(
  ctx: { workspace_id: string },
): Promise<ScheduledTaskStatusResult> {
  const ws = resolveWorkspace();
  if (!ws || ws.id !== ctx.workspace_id) {
    throw new Error(`autodream status workspace mismatch: ${ctx.workspace_id}`);
  }
  const state = await loadState(ws);
  const status = await ipcRequest('main/get_aci_semantic_build_status', {
    workspace_id: ws.id,
  });
  return {
    kind: 'semantic_rebuild',
    state: status.state === 'idle' && state?.semantic_build.manual_request
      ? { ...status, pending: true }
      : status,
  };
}

async function autodreamRequest(
  ctx: ScheduledTaskRequestContext,
): Promise<ScheduledTaskRequestResult> {
  const ws = resolveWorkspace();
  if (!ws || ws.id !== ctx.workspace_id) {
    throw new Error(`autodream request workspace mismatch: ${ctx.workspace_id}`);
  }
  const now = ctx.now || new Date().toISOString();
  const state = await loadState(ws) ?? {
    today: todayKey(),
    trace_id: randomUUID(),
    started_at: now,
    completed: [],
    failures: [],
    cost_used: 0,
    semantic_build: {},
  };
  if (state.semantic_build.generation_id) {
    if (state.semantic_build.phase === 'interrupted') {
      return {
        accepted: true,
        request_id: state.semantic_build.generation_id,
        added: false,
      };
    }
    return {
      accepted: false,
      request_id: state.semantic_build.generation_id,
      added: false,
    };
  }
  const result = requestManualSemanticBuild(state.semantic_build, now);
  await saveState(ws, state);
  return { accepted: true, ...result };
}
const contextMaintenanceTask = defineScheduledTask(
  {
    workspace_selector: 'all',
    poll_interval_ms: 15 * 60_000,
    triggers: {
      manual: { enabled: true },
      idle: {
        enabled: true,
        quiet_after_interactive_ms: 3 * 60 * 60_000,
        min_since_last_run_ms: 12 * 60 * 60_000,
      },
      safety: {
        enabled: true,
        min_since_last_run_ms: 24 * 60 * 60_000,
      },
    },
    execution: {
      allow_parallel: false,
      mode: 'serial_batch',
      // Global single-flight so user-memory git repo never sees concurrent
      // writers; manual that arrives mid-run is FIFO-queued by scheduler.
      single_flight: true,
    },
    failure_cooldown_ms: 60 * 60_000,
    activation_required: 'transient_pin',
  },
  { probe: autodreamProbe, run: autodreamRun, request: autodreamRequest, status: autodreamStatus },
  { id: TASK_ID, run_timeout_ms: 0 },
);

defineActivitySource(async ({ workspace_id }) => {
  const ws = resolveWorkspace();
  if (!ws || ws.id !== workspace_id) return [];
  const [state, scheduler] = await Promise.all([
    loadState(ws),
    ipcRequest('main/get_scheduler_task_status', {
      workspace_id,
      plugin: PLUGIN_NAME,
      task_id: TASK_ID,
    }),
  ]);
  return projectAutodreamActivity({
    workspaceId: workspace_id,
    state,
    scheduler,
  });
});

export function projectAutodreamActivity(input: {
  workspaceId: string;
  state: AutodreamState | null;
  scheduler: ScheduledTaskPublicStatus;
}): SemanticActivityWorkUnitV1[] {
  const { workspaceId, state, scheduler: schedulerStatus } = input;
  const units: SemanticActivityWorkUnitV1[] = [];
  const rebuild = state?.semantic_build;
  const rebuildId =
    rebuild?.activity_id ??
    rebuild?.manual_request?.request_id ??
    rebuild?.generation_id ??
    rebuild?.agent_run_id;
  const showActiveRebuild = Boolean(
    rebuild &&
    rebuildId &&
    (
      rebuild.phase !== undefined
    )
  );
  if (showActiveRebuild && rebuild && rebuildId) {
    const stateValue =
      rebuild.phase === 'interrupted'
        ? 'failed'
        : schedulerStatus.in_flight
          ? 'running'
          : 'queued';
    const summary =
      rebuild.phase === 'interrupted'
        ? sanitizeActivityFailure(
            rebuild.last_error,
            'The workspace context map could not be updated.',
          )
        : stateValue === 'queued'
          ? 'Waiting to organize workspace sources and their relationships.'
          : rebuild.phase === 'validating'
            ? 'Checking the candidate semantic tree before publication.'
            : rebuild.phase === 'publishing'
              ? 'Publishing the completed semantic tree.'
              : 'Reviewing workspace sources and organizing their relationships.';
    units.push({
      schema_version: 1,
      workspace_id: workspaceId,
      identity: {
        authority: 'aci-semantic-rebuild',
        id: rebuildId,
      },
      kind: 'semantic_rebuild',
      title: 'Organizing workspace context',
      display: {
        title: { code: 'activity.contextOrganizing' },
        ...(rebuild.phase !== 'interrupted' ? { summary: { code:
          stateValue === 'queued' ? 'activity.context.queued' :
          rebuild.phase === 'validating' ? 'activity.context.validating' :
          rebuild.phase === 'publishing' ? 'activity.context.publishing' : 'activity.context.running' } } : {}),
      },
      summary,
      state: stateValue,
      ...(stateValue === 'failed'
        ? { outcome: { code: 'interrupted', summary } }
        : {}),
      ...(stateValue === 'running' &&
      schedulerStatus.workspace.last_run_started_at
        ? { started_at: schedulerStatus.workspace.last_run_started_at }
        : stateValue === 'failed' && rebuild.last_activity_completion?.started_at
          ? { started_at: rebuild.last_activity_completion.started_at }
        : {}),
      ...(stateValue === 'failed' && rebuild.last_activity_completion
        ? { finished_at: rebuild.last_activity_completion.finished_at }
        : {}),
      durability: stateValue === 'failed' ? 'source_durable' : 'live_only',
      ...(rebuild.agent_run_id
        ? { lifecycle_run_id: rebuild.agent_run_id }
        : {}),
    });
  }
  const completedRebuild =
    !showActiveRebuild && rebuild?.last_activity_completion
      ? rebuild.last_activity_completion
      : null;
  if (completedRebuild) {
    const processed = completedRebuild.processed_count;
    const summary =
      processed === 0
        ? 'The workspace context map is up to date.'
        : `Organized ${processed} context item${processed === 1 ? '' : 's'}.`;
    units.push({
      schema_version: 1,
      workspace_id: workspaceId,
      identity: {
        authority: 'aci-semantic-rebuild',
        id: completedRebuild.id,
      },
      kind: 'semantic_rebuild',
      title: 'Organizing workspace context',
      display: {
        title: { code: 'activity.contextOrganizing' },
        summary: { code: processed === 0 ? 'activity.context.current' : 'activity.contextOrganized', params: { count: processed } },
        outcome: { code: processed === 0 ? 'activity.context.current' : 'activity.contextOrganized', params: { count: processed } },
      },
      summary,
      state: 'completed',
      outcome: { code: completedRebuild.outcome, summary },
      ...(completedRebuild.started_at
        ? { started_at: completedRebuild.started_at }
        : {}),
      finished_at: completedRebuild.finished_at,
      durability: 'source_durable',
    });
  }
  const autodreamState = schedulerStatus.in_flight
    ? 'running'
    : schedulerStatus.queued
      ? 'queued'
      : schedulerStatus.last_run?.status;
  const autodreamRunId =
    schedulerStatus.run_id ?? schedulerStatus.last_run?.run_id;
  const completionOwnsAutodreamRun =
    completedRebuild?.scheduler_run_id !== undefined &&
    completedRebuild.scheduler_run_id === autodreamRunId &&
    autodreamState === 'completed';
  if (
    !showActiveRebuild &&
    !completionOwnsAutodreamRun &&
    autodreamState &&
    autodreamRunId
  ) {
    const terminal =
      autodreamState === 'completed' ||
      autodreamState === 'failed' ||
      autodreamState === 'skipped';
    const summary =
      autodreamState === 'queued'
        ? 'Waiting to review the workspace for useful background updates.'
        : autodreamState === 'running'
          ? 'Checking workspace context, memory, and knowledge for useful updates.'
          : autodreamState === 'completed'
            ? 'Finished reviewing the workspace for useful updates.'
            : autodreamState === 'skipped'
              ? 'The workspace review finished without needing additional work.'
              : sanitizeActivityFailure(
                  schedulerStatus.last_run?.error_message,
                  'The workspace review could not be completed.',
                );
    units.push({
      schema_version: 1,
      workspace_id: workspaceId,
      identity: {
        authority: 'autodream-scheduler',
        id: autodreamRunId,
      },
      kind: 'autodream',
      title: 'Reviewing workspace context and memory',
      display: {
        title: { code: 'activity.autodreamTitle' },
        ...(autodreamState !== 'failed' ? {
          summary: { code: `activity.autodream.${autodreamState}` },
          ...(terminal ? { outcome: { code: `activity.autodream.${autodreamState}` } } : {}),
        } : {}),
      },
      summary,
      state: autodreamState,
      ...(terminal
        ? { outcome: { code: autodreamState, summary } }
        : {}),
      ...(autodreamState === 'running' &&
      schedulerStatus.workspace.last_run_started_at
        ? { started_at: schedulerStatus.workspace.last_run_started_at }
        : terminal && schedulerStatus.last_run?.started_at
          ? { started_at: schedulerStatus.last_run.started_at }
        : {}),
      ...(terminal && schedulerStatus.last_run?.finished_at
        ? { finished_at: schedulerStatus.last_run.finished_at }
        : {}),
      durability:
        autodreamState === 'queued' || autodreamState === 'running'
          ? 'live_only'
          : 'source_durable',
    });
  }
  return units;
}

export default function register(): PluginManifest {
  return {
    name: PLUGIN_NAME,
    version: '0.5.0',
    sdk_version: '^0.1.0',
    description: PLUGIN_DESCRIPTION,
    services: ['nightly-maintenance'],
    hooks: [noopOnStart],
    tools: SEMANTIC_BUILD_TOOLS as ToolDefinition[],
    scheduled_tasks: [contextMaintenanceTask],
    proposal_evidence_sources: [{
      id: 'autodream-workspace-knowledge',
      signal_class: 'knowledge_delta',
    }],
    autonomous_permission_ceiling: [
      { effect: 'allow', pattern: 'bash({"command":"grep **)' },
      { effect: 'allow', pattern: 'bash({"command":"tail **)' },
      { effect: 'allow', pattern: 'bash({"command":"git -C **)' },
      { effect: 'allow', pattern: 'read(*)' },
      { effect: 'deny', pattern: 'read({"path":"/**"})' },
      { effect: 'deny', pattern: 'read({"path":".."})' },
      { effect: 'deny', pattern: 'read({"path":"../**"})' },
      { effect: 'deny', pattern: 'read({"path":"**/../**"})' },
      { effect: 'allow', pattern: 'memory_read' },
      { effect: 'allow', pattern: 'memory_edit' },
      { effect: 'allow', pattern: 'memory_write' },
      { effect: 'allow', pattern: 'memory_move' },
      { effect: 'allow', pattern: 'memory_delete' },
      { effect: 'allow', pattern: 'memory_list' },
      { effect: 'allow', pattern: 'memory_search' },
      SEMANTIC_DB_PERMISSION,
    ],
  };
}

export { trimMentionedList } from './stages.js';
export { userMemoryDir, workspaceMemoryDir } from './memory.js';
export {
  ensureMemoryGitRepo,
  gitCommitAll,
  gitHasChangesSince,
  gitHeadSha,
} from './git-memory.js';
export {
  loadCoordinatorState,
  loadUserMemoryState,
  memoryGateOpen,
  runNightlyCoordinator,
  runUserMemoryPipeline,
  runWorkspaceMaintenance,
  runWorkspaceMemoryPipeline,
} from './coordinator.js';
