import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import type {
  AciMention,
  LLMMessage,
  PreparedSemanticBuild,
  SemanticBuildProbe,
  SemanticBuildReason,
} from '@a5/sdk';
import { ipcRequest, pluginLog, spawnAutonomous } from '@a5/sdk/runtime';
import type { AutonomousExecutionHandle } from '@a5/sdk/runtime';
import { withStageAgent, UnreleasedAutodreamAgentError } from './agent-lifecycle.js';
import { logAutodreamError } from './errors.js';
import type {
  AutodreamConfig,
  AutodreamState,
  SemanticStage,
  WorkspaceCtx,
} from './types.js';
import {
  remainingStageMs,
  startStageRun,
  type AutodreamStageRun,
  type CoordinatorRunFields,
} from './run-context.js';
import {
  completeSemanticBuildActivity,
  ensureSemanticBuildActivity,
  saveState,
} from './state.js';
import {
  SEMANTIC_DB_PERMISSION,
  setActiveSemanticGeneration,
} from './semantic-db-tool.js';
import {
  semanticBuildPrompt,
  type SemanticBuildContinuation,
} from './prompts.js';

const SEMANTIC_AGENT_PERMISSIONS = [
  SEMANTIC_DB_PERMISSION,
  { effect: 'allow' as const, pattern: 'read(*)' },
  { effect: 'deny' as const, pattern: 'read({"path":"/**"})' },
  { effect: 'deny' as const, pattern: 'read({"path":".."})' },
  { effect: 'deny' as const, pattern: 'read({"path":"../**"})' },
  { effect: 'deny' as const, pattern: 'read({"path":"**/../**"})' },
  { effect: 'allow' as const, pattern: 'memory_read' },
];
const SEMANTIC_SUBAGENT_PERMISSIONS = SEMANTIC_AGENT_PERMISSIONS.filter(
  (rule) => rule.effect === 'allow',
);

export async function runSemanticStage(
  stage: SemanticStage,
  ws: WorkspaceCtx,
  cfg: AutodreamConfig,
  state: AutodreamState,
  coord: CoordinatorRunFields,
  stageRun: AutodreamStageRun = startStageRun('S'),
): Promise<boolean> {
  const startedAt = Date.now();
  pluginLog('info', 'autodream.stage.start', `stage ${stage} starting`, { stage });
  try {
    let complete = true;
    switch (stage) {
      case 'trim_mentioned':
        await trimMentioned(ws, cfg, stageRun);
        break;
      case 'handle_deletions':
        await handleDeletions(ws, cfg, stageRun);
        break;
      case 'semantic_build':
        complete = await runSemanticBuild(ws, cfg, state, coord, stageRun);
        break;
      case 'cleanup_soft_deleted':
        await cleanupSoftDeleted(ws, cfg, stageRun);
        break;
    }
    pluginLog('info', 'autodream.stage.end', `stage ${stage} done`, {
      stage,
      complete,
      elapsed_ms: Date.now() - startedAt,
    });
    return complete;
  } catch (error) {
    logAutodreamError('autodream.stage.failed', error, {
      stage,
      elapsed_ms: Date.now() - startedAt,
    });
    throw error;
  }
}

async function runSemanticBuild(
  ws: WorkspaceCtx,
  cfg: AutodreamConfig,
  state: AutodreamState,
  coord: CoordinatorRunFields,
  stageRun: AutodreamStageRun,
): Promise<boolean> {
  const probe = await ipcRequest('main/probe_aci_semantic_build', {
    workspace_id: ws.id,
  });
  const reason = resolveSemanticBuildReason(
    probe,
    state,
    cfg.semantic_full_review_interval_days,
  );
  if (!reason) return true;
  remainingStageMs(stageRun);

  if (probe.active && probe.active.phase !== 'interrupted') {
    await ipcRequest('main/interrupt_aci_semantic_build', {
      workspace_id: ws.id,
      generation_id: probe.active.generation_id,
      error: 'previous semantic Agent execution did not reach a terminal publication',
    });
  }

  const prepared = await ipcRequest('main/prepare_aci_semantic_build', {
    workspace_id: ws.id,
    reason,
  });
  state.semantic_build = {
    ...state.semantic_build,
    generation_id: prepared.generation_id,
    phase: 'building',
    reason: prepared.reason,
    started_at: prepared.resumed
      ? state.semantic_build.started_at ?? new Date().toISOString()
      : new Date().toISOString(),
    activity_id: prepared.resumed
      ? state.semantic_build.activity_id ?? prepared.generation_id
      : prepared.generation_id,
    ...(state.semantic_build.activity_scheduler_run_id
      ? { activity_scheduler_run_id: state.semantic_build.activity_scheduler_run_id }
      : {}),
  };
  if (!prepared.resumed) {
    delete state.semantic_build.agent_run_id;
    delete state.semantic_build.agent_session_id;
  }
  delete state.semantic_build.manual_request;
  delete state.semantic_build.last_error;
  ensureSemanticBuildActivity(state.semantic_build);
  await saveState(ws, state);

  const startedAt = Date.now();
  let turns = 0;
  let validationRounds = 0;
  let conflictRounds = 0;
  try {
    let continuation: SemanticBuildContinuation = { kind: 'initial' };
    while (true) {
      remainingStageMs(stageRun);
      turns += 1;
      const handle = await runBuildAgent(
        ws,
        prepared,
        continuation,
        coord.trace_id,
        state.semantic_build.agent_session_id,
        stageRun,
      );
      const result = await withStageAgent(ws, handle, async () => {
        state.semantic_build.agent_run_id = handle.run_id;
        state.semantic_build.agent_session_id = handle.session_id;
        await saveState(ws, state);
        return handle.wait();
      });
      if (result.stop_reason !== 'end_turn') {
        throw new Error(`semantic Agent interrupted: ${result.stop_reason}`);
      }

      state.semantic_build.phase = 'validating';
      await saveState(ws, state);
      remainingStageMs(stageRun);
      const published = await ipcRequest('main/publish_aci_semantic_build', {
        workspace_id: ws.id,
        generation_id: prepared.generation_id,
      });
      if (published.status === 'validation_failed') {
        validationRounds += 1;
        state.semantic_build.phase = 'building';
        continuation = { kind: 'validation', issues: published.issues };
        await saveState(ws, state);
        continue;
      }
      if (published.status === 'semantic_conflict') {
        conflictRounds += 1;
        state.semantic_build.phase = 'resolving_conflict';
        continuation = { kind: 'conflict' };
        await saveState(ws, state);
        continue;
      }

      const finishedAt = new Date().toISOString();
      state.semantic_build.phase = undefined;
      state.semantic_build.last_outcome = published.status;
      delete state.semantic_build.migration_reason;
      delete state.semantic_build.generation_id;
      delete state.semantic_build.agent_run_id;
      delete state.semantic_build.agent_session_id;
      delete state.semantic_build.last_error;
      completeSemanticBuildActivity(
        state.semantic_build,
        prepared.statistics.context_count,
        published.status,
        finishedAt,
      );
      await saveState(ws, state);
      const finalProbe = await ipcRequest('main/probe_aci_semantic_build', {
        workspace_id: ws.id,
      });
      pluginLog('info', 'autodream.semantic.build_complete', 'semantic build published', {
        workspace_id: ws.id,
        generation_id: prepared.generation_id,
        reason: prepared.reason,
        outcome: published.status,
        base_context_generation: prepared.context_generation,
        base_semantic_generation: prepared.semantic_generation,
        context_count: prepared.statistics.context_count,
        semantic_node_count_before: prepared.statistics.semantic_node_count,
        semantic_node_count_after: finalProbe.semantic_node_count,
        main_agent_turn_count: turns,
        validation_rounds: validationRounds,
        semantic_conflict_rounds: conflictRounds,
        elapsed_ms: Date.now() - startedAt,
      });
      return true;
    }
  } catch (error) {
    if (error instanceof UnreleasedAutodreamAgentError) throw error;
    logAutodreamError('autodream.semantic.build_failed', error, {
      workspace_id: ws.id, generation_id: prepared.generation_id,
    });
    const message = error instanceof Error ? error.message : String(error);
    try {
      await ipcRequest('main/interrupt_aci_semantic_build', {
        workspace_id: ws.id,
        generation_id: prepared.generation_id,
        error: message,
      });
    } catch (interruptError) {
      pluginLog(
        'error',
        'autodream.semantic.interrupt_persist_failed',
        interruptError instanceof Error ? interruptError.message : String(interruptError),
        { workspace_id: ws.id, generation_id: prepared.generation_id },
      );
    }
    state.semantic_build.phase = 'interrupted';
    state.semantic_build.last_error = message;
    state.semantic_build.last_outcome = 'interrupted';
    completeSemanticBuildActivity(
      state.semantic_build,
      prepared.statistics.context_count,
      'interrupted',
    );
    await saveState(ws, state);
    pluginLog('warn', 'autodream.semantic.build_interrupted', 'semantic build interrupted', {
      workspace_id: ws.id,
      generation_id: prepared.generation_id,
      main_agent_turn_count: turns,
      validation_rounds: validationRounds,
      semantic_conflict_rounds: conflictRounds,
      elapsed_ms: Date.now() - startedAt,
      error: message,
    });
    return false;
  } finally {
    setActiveSemanticGeneration(null);
  }
}

async function runBuildAgent(
  ws: WorkspaceCtx,
  build: PreparedSemanticBuild,
  continuation: SemanticBuildContinuation,
  traceId: string | undefined,
  resumeSessionId?: string,
  stageRun: AutodreamStageRun = startStageRun('S'),
): Promise<AutonomousExecutionHandle> {
  setActiveSemanticGeneration(build.generation_id);
  const messages: LLMMessage[] = [{
    role: 'user',
    content: [{ type: 'text', text: semanticBuildPrompt(build, continuation, stageRun) }],
  }];
  const handle = await spawnAutonomous({
    workspace_id: ws.id,
    semantic_build_generation_id: build.generation_id,
    initial_messages: messages,
    permissions: SEMANTIC_AGENT_PERMISSIONS,
    subagent_delegation: { permission_ceiling: SEMANTIC_SUBAGENT_PERMISSIONS },
    execution_timeout_ms: remainingStageMs(stageRun),
    execution_deadline_at: stageRun.deadline_at,
    reason: `semantic build ${build.generation_id}`,
    ...(resumeSessionId ? { resume_session_id: resumeSessionId } : {}),
    ...(traceId ? { trace_id: traceId } : {}),
  });
  return handle;
}

function fullReviewDueAt(
  last: string | undefined,
  intervalDays: number,
  now: number,
): boolean {
  if (!last) return true;
  const timestamp = Date.parse(last);
  return !Number.isFinite(timestamp) || now >= timestamp + intervalDays * 86_400_000;
}

export function resolveSemanticBuildReason(
  probe: SemanticBuildProbe,
  state: Pick<AutodreamState, 'semantic_build'>,
  fullReviewIntervalDays: number,
  now = Date.now(),
): SemanticBuildReason | null {
  if (state.semantic_build.manual_request) return 'manual';
  if (probe.active) return probe.active.reason;
  if (probe.context_count === 0) {
    return probe.semantic_node_count > 0 ? 'dirty' : null;
  }
  if (probe.semantic_node_count === 0) return 'initial';
  if (state.semantic_build.migration_reason) {
    return state.semantic_build.migration_reason;
  }
  if (probe.context_generation > probe.covered_context_generation) return 'dirty';
  return fullReviewDueAt(
    probe.last_full_review_at,
    fullReviewIntervalDays,
    now,
  ) ? 'periodic' : null;
}

export function reopenSemanticBuildStageIfDue(
  state: Pick<AutodreamState, 'completed' | 'semantic_build'>,
  probe: SemanticBuildProbe,
  fullReviewIntervalDays: number,
  now = Date.now(),
): boolean {
  if (!resolveSemanticBuildReason(probe, state, fullReviewIntervalDays, now)) return false;
  state.completed = state.completed.filter((stage) => stage !== 'semantic_build');
  return true;
}

async function trimMentioned(ws: WorkspaceCtx, cfg: AutodreamConfig, stageRun: AutodreamStageRun): Promise<void> {
  const { nodes } = await ipcRequest('main/list_aci_nodes', {
    workspace_id: ws.id,
    tombstoned: 'exclude',
  });
  for (const node of nodes) {
    remainingStageMs(stageRun);
    if (!node.mentioned || node.mentioned.length === 0) continue;
    const trimmed = trimMentionedList(node.mentioned, cfg);
    if (trimmed.length === node.mentioned.length) continue;
    await ipcRequest('main/replace_aci_mentioned', {
      workspace_id: ws.id,
      id: node.id,
      mentions: trimmed,
    });
  }
}

export function trimMentionedList(
  mentions: readonly AciMention[],
  cfg: AutodreamConfig,
): AciMention[] {
  const sorted = [...mentions].sort((a, b) => a.time.localeCompare(b.time));
  const cutoff = Date.now() - cfg.recent_window_days * 86_400_000;
  const recent: AciMention[] = [];
  const olderByDay = new Map<string, AciMention[]>();
  for (const mention of sorted) {
    const timestamp = Date.parse(mention.time);
    if (!Number.isFinite(timestamp)) continue;
    if (timestamp >= cutoff) recent.push(mention);
    else {
      const day = mention.time.slice(0, 10);
      olderByDay.set(day, [...(olderByDay.get(day) ?? []), mention]);
    }
  }
  const older = [...olderByDay.values()]
    .flatMap((bucket) => bucket.slice(0, cfg.daily_keep_after_window));
  const combined = [...older, ...recent].sort((a, b) => a.time.localeCompare(b.time));
  return combined.length > cfg.total_cap
    ? combined.slice(combined.length - cfg.total_cap)
    : combined;
}

async function handleDeletions(ws: WorkspaceCtx, cfg: AutodreamConfig, stageRun: AutodreamStageRun): Promise<void> {
  const hardDeleteCutoff = Date.now() - cfg.retain_days * 3 * 86_400_000;
  const { nodes: live } = await ipcRequest('main/list_aci_nodes', {
    workspace_id: ws.id,
    source: 'localfs',
    tombstoned: 'exclude',
  });
  for (const node of live) {
    remainingStageMs(stageRun);
    const absolute = path.resolve(ws.root, node.path);
    try {
      await fs.stat(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      remainingStageMs(stageRun);
      await ipcRequest('main/patch_aci_node', {
        workspace_id: ws.id,
        id: node.id,
        fields: { tombstoned_at: new Date().toISOString() },
      });
    }
  }
  const { nodes: dead } = await ipcRequest('main/list_aci_nodes', {
    workspace_id: ws.id,
    tombstoned: 'only',
  });
  for (const node of dead) {
    remainingStageMs(stageRun);
    const timestamp = node.tombstoned_at ? Date.parse(node.tombstoned_at) : NaN;
    if (!Number.isFinite(timestamp) || timestamp > hardDeleteCutoff) continue;
    await ipcRequest('main/delete_aci_node', { workspace_id: ws.id, id: node.id });
  }
}

async function cleanupSoftDeleted(ws: WorkspaceCtx, cfg: AutodreamConfig, stageRun: AutodreamStageRun): Promise<void> {
  const root = path.join(ws.root, '.a5/sessions/.deleted');
  let entries: string[];
  try {
    entries = await fs.readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const cutoff = Date.now() - cfg.retain_days * 86_400_000;
  for (const entry of entries) {
    remainingStageMs(stageRun);
    const directory = path.join(root, entry);
    const markerPath = path.join(directory, '.deletion.json');
    let marker: { deleted_at?: string };
    try {
      marker = JSON.parse(await fs.readFile(markerPath, 'utf8')) as { deleted_at?: string };
    } catch (error) {
      pluginLog('warn', 'autodream.cleanup.marker_read_failed', 'skip soft-deleted session with invalid marker', {
        entry,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const deletedAt = marker.deleted_at ? Date.parse(marker.deleted_at) : NaN;
    if (Number.isFinite(deletedAt) && deletedAt < cutoff) {
      remainingStageMs(stageRun);
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
}
