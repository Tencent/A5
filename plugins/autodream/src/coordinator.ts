// Nightly Coordinator (per-ws closed loop).
//
// Flow (per scheduled-task run, one workspace at a time):
//   W(ws) → consolidate ws memory based on the git baseline
//   S(ws) → semantic-graph maintenance for that workspace
//   U(ws) → user-memory consolidate driven by *this* ws's fresh diff
//           (cross-ws promotion + user-memory maintenance), fired immediately
//           after the ws's W finishes — no longer waits for every other ws.
//
// The legacy multi-ws batch (`runNightlyCoordinator`) is kept as a thin
// helper that loops `runWorkspaceMaintenance` over every workspace (used by
// smoke scripts and the manual-all CLI path). The scheduler-driven entry
// point is `runWorkspaceMaintenance`, which the `run(ctx)` handler
// calls once per `ctx.workspaces[*].workspace_id`.
//
// W is git-driven: each `.a5/memory/` is its own git repo whose HEAD is the
// "last autodream baseline". A consolidate spawn is only fired when there is
// a real diff (excluding MEMORY.md self-edits). After the spawn, the
// coordinator commits whatever the agent wrote with a sequenced message.
//
// S no longer waits on a global "memory gate" — per-ws W happens immediately
// before per-ws S, so the previous `memory_pipeline_completed_at` gate is
// retired (the export is kept as a deprecated stub for callers that might
// still reference it).
//
// U can maintain both the current workspace's memory and user memory. Because
// U is per-ws-driven, its prompt sees the diff produced by *this* ws's W (plus
// user-side drift); the coordinator commits and advances both git baselines
// after the U agent finishes.

import type { PermissionRule, ScheduledTaskTrigger } from '@a5/sdk';
import { ipcRequest, pluginLog } from '@a5/sdk/runtime';
import {
  workspaceMemoryPrompt,
  userMemoryPrompt,
  type UserStageWorkspaceDiff,
} from './prompts.js';
import { userMemoryDir, workspaceMemoryDir } from './memory.js';
import {
  EMPTY_TREE_SHA,
  ensureMemoryGitRepo,
  gitCommitAll,
  gitHasBodyFilesInWorktree,
  gitHasChangesSince,
  gitHeadSha,
  gitNetNewBodyItems,
  gitMemoryChanges,
} from './git-memory.js';
import { workspaceMemoryEvidenceAttribution } from './proposal-provenance.js';
import {
  coordinatorStatePath,
  userMemoryStatePath,
} from './paths.js';
import { loadJsonFile, saveJsonFile } from './persistence.js';
import {
  chargeCoordinatorSpawn,
  coordinatorCostUsed,
  ensureCoordinatorRunFields,
  hasCoordinatorSpawnBudget,
  remainingStageMs,
  startStageRun,
  newCoordinatorTraceId,
  recordCoordinatorMemoryFailure,
} from './run-context.js';
import { loadConfig, loadState, requestManualSemanticBuild, saveState } from './state.js';
import { dispatchSpawn } from './spawn.js';
import { settlePreviousStageAgent, UnreleasedAutodreamAgentError } from './agent-lifecycle.js';
import { logAutodreamError } from './errors.js';
import {
  reopenSemanticBuildStageIfDue,
  runSemanticStage,
} from './stages.js';
import {
  DEFAULTS,
  SEMANTIC_STAGE_ORDER,
  todayKey,
  type AutodreamConfig,
  type AutodreamState,
  type WorkspaceCtx,
  type MaintenanceStageResult,
} from './types.js';

export interface NightlyCoordinatorState {
  cycle_date: string;
  last_attempted_at?: string;
  /** Scheduler run id currently owning run_started_at / trace_id. */
  run_id?: string;
  /**
   * @deprecated v0.11 — there is no longer a "memory pipeline gate". Field
   * is preserved on disk for backward compat / observability; new code
   * should not condition behavior on it.
 */
  memory_pipeline_completed_at?: string;
  memory_failures?: Array<{ scope: string; error: string; at: string }>;
  cost_used?: number;
  trace_id?: string;
  run_started_at?: string;
}

export interface UserMemoryState {
  cycle_date?: string;
  /** Wall-clock time of the last successful U pass (informational). */
  last_run_completed_at?: string;
  /** HEAD SHA of `~/.config/a5/memory/` git repo at the end of the last U. */
  last_memory_commit?: string;
  cost_used?: number;
  failures?: Array<{ error: string; at: string }>;
  recovery_pending?: boolean;
}

// ── Permissions ────────────────────────────────────────────────────────────

/**
 * W stage (workspace memory consolidate). The agent works inside a single
 * workspace's `.a5/memory/`, with read-only git inspection and standard
 * grep/tail-on-bash. spawn cwd is the workspace root, so `git -C <abs>` is
 * the safer form (we hand the agent the absolute memDir).
 */
const W_STAGE_PERMISSIONS: PermissionRule[] = [
  { effect: 'allow', pattern: 'memory_read({"scope":"workspace"})' },
  { effect: 'allow', pattern: 'memory_edit({"scope":"workspace"})' },
  { effect: 'allow', pattern: 'memory_write({"scope":"workspace"})' },
  { effect: 'allow', pattern: 'memory_move({"scope":"workspace"})' },
  { effect: 'allow', pattern: 'memory_delete({"scope":"workspace"})' },
  { effect: 'allow', pattern: 'memory_list({"scope":"workspace"})' },
  { effect: 'allow', pattern: 'memory_search({"scope":"workspace"})' },
  // Per-spawn allows are additive to workspace/user permission tiers. Explicit
  // reverse-scope denies are therefore required to make this a hard boundary.
  { effect: 'deny', pattern: 'memory_read({"scope":"user"})' },
  { effect: 'deny', pattern: 'memory_edit({"scope":"user"})' },
  { effect: 'deny', pattern: 'memory_write({"scope":"user"})' },
  { effect: 'deny', pattern: 'memory_move({"scope":"user"})' },
  { effect: 'deny', pattern: 'memory_delete({"scope":"user"})' },
  { effect: 'deny', pattern: 'memory_list({"scope":"user"})' },
  { effect: 'deny', pattern: 'memory_search({"scope":"user"})' },
  { effect: 'allow', pattern: 'read(*)' },
  { effect: 'allow', pattern: 'bash({"command":"grep **)' },
  { effect: 'allow', pattern: 'bash({"command":"tail **)' },
  { effect: 'allow', pattern: 'bash({"command":"git -C **)' },
];

/**
 * U stage (user memory consolidate). U may maintain both user and workspace
 * memory while promoting cross-workspace facts; the prompt keeps scope
 * selection deliberate. `bash({"command":"git -C **` covers every absolute
 * memDir we hand it.
 */
const U_STAGE_PERMISSIONS: PermissionRule[] = [
  { effect: 'allow', pattern: 'memory_read' },
  { effect: 'allow', pattern: 'memory_edit' },
  { effect: 'allow', pattern: 'memory_write' },
  { effect: 'allow', pattern: 'memory_move' },
  { effect: 'allow', pattern: 'memory_delete' },
  { effect: 'allow', pattern: 'memory_list' },
  { effect: 'allow', pattern: 'memory_search' },
  { effect: 'allow', pattern: 'read(*)' },
  { effect: 'allow', pattern: 'bash({"command":"grep **)' },
  { effect: 'allow', pattern: 'bash({"command":"tail **)' },
  { effect: 'allow', pattern: 'bash({"command":"git -C **)' },
];

/** A failed W cannot be accepted indirectly by U through tools or git commit. */
function userOnlyPermissions(): PermissionRule[] {
  return [
    ...['read', 'edit', 'write', 'move', 'delete', 'list', 'search'].flatMap((verb): PermissionRule[] => [
      { effect: 'allow', pattern: `memory_${verb}({"scope":"user"})` },
      { effect: 'deny', pattern: `memory_${verb}({"scope":"workspace"})` },
    ]),
  ];
}

export async function loadCoordinatorState(): Promise<NightlyCoordinatorState | null> {
  return loadJsonFile<NightlyCoordinatorState>(coordinatorStatePath());
}

async function saveCoordinatorState(state: NightlyCoordinatorState): Promise<void> {
  await saveJsonFile(coordinatorStatePath(), state);
}

export async function loadUserMemoryState(): Promise<UserMemoryState | null> {
  return loadJsonFile<UserMemoryState>(userMemoryStatePath());
}

async function saveUserMemoryState(state: UserMemoryState): Promise<void> {
  await saveJsonFile(userMemoryStatePath(), state);
}

function syncWorkspaceTrace(state: AutodreamState, coord: NightlyCoordinatorState): void {
  if (coord.trace_id) state.trace_id = coord.trace_id;
}

/** New calendar day: reset daily counters but always carry baselines. */
function rolloverWorkspaceState(
  prev: AutodreamState | null,
  options: { resetCost: boolean },
  coord: NightlyCoordinatorState,
): AutodreamState {
  const state: AutodreamState = {
    today: todayKey(),
    trace_id: coord.trace_id ?? prev?.trace_id ?? newCoordinatorTraceId(),
    started_at: new Date().toISOString(),
    completed: [],
    failures: [],
    cost_used: options.resetCost
      ? coordinatorCostUsed(coord)
      : (prev?.cost_used ?? coordinatorCostUsed(coord)),
    config_overrides: prev?.config_overrides,
    last_run_completed_at: prev?.last_run_completed_at,
    last_memory_run_completed_at: prev?.last_memory_run_completed_at,
    last_memory_commit: prev?.last_memory_commit,
    memory_recovery_pending: prev?.memory_recovery_pending,
    pending_user_memory: prev?.pending_user_memory,
    pending_proposal_evidence: prev?.pending_proposal_evidence?.map((item) => ({ ...item })),
    semantic_build: prev?.semantic_build ?? {},
    last_maintenance: prev?.last_maintenance,
  };
  return state;
}

// ── W: per-workspace memory consolidate ────────────────────────────────────

export interface WorkspaceMemoryRunResult {
  /** True if no error blocked us — includes the "no diff, short-circuit" case. */
  ok: boolean;
  /** SHA at the start of this W (the baseline shown to the LLM). May be null on first run. */
  oldSha: string | null;
  /** SHA at the end of this W (after coordinator commit). Equals oldSha if nothing changed. */
  newSha: string;
  /** Absolute path to this ws's memory dir. */
  memDirAbs: string;
  /** Durable Proposal handoff persisted with the new memory baseline. */
  knowledgeDeltas?: ProposalKnowledgeDelta[];
}

export async function runWorkspaceMemoryPipeline(
  ws: WorkspaceCtx,
  cfg: AutodreamConfig,
  coord: NightlyCoordinatorState,
  manualReview = false,
): Promise<WorkspaceMemoryRunResult> {
  const stageRun = startStageRun('W');
  let state = await loadState(ws);
  if (!state || state.today !== todayKey()) {
    state = rolloverWorkspaceState(state, { resetCost: true }, coord);
  }
  syncWorkspaceTrace(state, coord);
  state.cost_used = coordinatorCostUsed(coord);
  if (state.semantic_build.manual_request) {
    state.completed = state.completed.filter((stage) => stage !== 'semantic_build');
  }
  await saveState(ws, state);

  const memDirAbs = workspaceMemoryDir(ws.root);

  // 1. Make sure the git repo exists.
  try {
    await ensureMemoryGitRepo(memDirAbs);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    pluginLog('warn', 'autodream.memory.git_init_failed', 'failed to ensure memory git repo', {
      workspace_id: ws.id,
      memDir: memDirAbs,
      error,
    });
    recordCoordinatorMemoryFailure(coord, `workspace:${ws.id}/git_init`, error);
    await saveCoordinatorState(coord);
    return { ok: false, oldSha: state.last_memory_commit ?? null, newSha: '', memDirAbs };
  }

  let baselineBefore = state.last_memory_commit ?? null;

  // 2. First-ever run for this ws.
  //
  //    Two sub-cases matter for v0.11+ correctness:
  //
  //    (a) Brand-new empty memory store — `ensureMemoryGitRepo` just seeded
  //        an empty baseline commit, there are no body files yet, so there
  //        is nothing to consolidate. Capture HEAD and skip the spawn; the
  //        next nightly tick will see a real body-file diff if any get
  //        written before then.
  //
  //    (b) Upgrade from pre-v0.11 — the user already has body files in
  //        `.a5/memory/` from before autodream owned the dir as a git repo.
  //        `ensureMemoryGitRepo` will have committed those body files into
  //        the seed baseline (or they may still be untracked if they were
  //        dropped into the dir after the empty seed commit was created).
  //        If we record that HEAD as `last_memory_commit` and short-circuit,
  //        no future diff will ever surface them and MEMORY.md (the holistic
  //        understanding plugin-memory feeds into the session prompt) stays
  //        stale or absent forever. So instead we fall through to the spawn path
  //        with the well-known empty-tree SHA as the synthetic baseline —
  //        the consolidate agent will see every existing memory file as
  //        "added since baseline" and refine MEMORY.md from them.
  //
  //    The body-file probe must inspect the *working tree* (tracked AND
  //    untracked), not just the baseline commit's `ls-files`. Otherwise
  //    the very common case "empty seed commit + body files dropped in
  //    afterwards as untracked" would be misclassified as case (a) and
  //    permanently masked.
  if (!baselineBefore) {
    const hasBody = await gitHasBodyFilesInWorktree(memDirAbs);
    if (!hasBody && !state.memory_recovery_pending) {
      const head = await gitHeadSha(memDirAbs);
      state.last_memory_commit = head;
      state.last_memory_run_completed_at = new Date().toISOString();
      await saveState(ws, state);
      return { ok: true, oldSha: null, newSha: head, memDirAbs };
    }
    pluginLog(
      'info',
      'autodream.memory.first_run_with_existing_body',
      'first-ever W found pre-existing body files; consolidating against empty-tree baseline',
      { workspace_id: ws.id, memDir: memDirAbs },
    );
    baselineBefore = EMPTY_TREE_SHA;
  }

  // Automatic runs are diff-driven. A manual Dream run may deliberately
  // inspect and organize a clean existing tree without persisting a migration
  // version in state.
  const manualWork =
    state.memory_recovery_pending === true ||
    (manualReview && await gitHasBodyFilesInWorktree(memDirAbs));
  const dirty =
    manualWork || await gitHasChangesSince(memDirAbs, baselineBefore);
  if (!dirty) {
    state.last_memory_run_completed_at = new Date().toISOString();
    await saveState(ws, state);
    return { ok: true, oldSha: baselineBefore, newSha: baselineBefore, memDirAbs };
  }

  // 4. Budget / time gate.
  if (!hasCoordinatorSpawnBudget(cfg, coord, cfg.cost_per_memory_spawn)) {
    recordCoordinatorMemoryFailure(coord, `workspace:${ws.id}`, 'cost budget exhausted before W');
    await saveCoordinatorState(coord);
    return { ok: false, oldSha: baselineBefore, newSha: baselineBefore, memDirAbs };
  }

  // 5. Single spawn: tell the LLM about the baseline + memDir, let it use
  //    git as inspection. The agent does not commit; we do.
  state.memory_recovery_pending = true;
  await saveState(ws, state);
  try {
    await dispatchSpawn(
      ws,
      [{
        role: 'user',
        content: [{
          type: 'text',
          text: workspaceMemoryPrompt(
            memDirAbs,
            baselineBefore,
            ws.root,
            manualWork,
            stageRun,
          ),
        }],
      }],
      W_STAGE_PERMISSIONS,
      { trace_id: coord.trace_id, stage_run: stageRun },
    );
    chargeCoordinatorSpawn(coord, cfg.cost_per_memory_spawn);
    state.cost_used = coordinatorCostUsed(coord);
  } catch (err) {
    if (err instanceof UnreleasedAutodreamAgentError) throw err;
    const error = err instanceof Error ? err.message : String(err);
    pluginLog('warn', 'autodream.memory.w_spawn_failed', 'W workspace memory spawn failed', {
      workspace_id: ws.id,
      error,
    });
    recordCoordinatorMemoryFailure(coord, `workspace:${ws.id}/w`, error);
    state.cost_used = coordinatorCostUsed(coord);
    await saveState(ws, state);
    await saveCoordinatorState(coord);
    return { ok: false, oldSha: baselineBefore, newSha: baselineBefore, memDirAbs };
  }

  // 6. Commit whatever the agent wrote. Sequenced message per date.
  let newSha = baselineBefore;
  try {
    remainingStageMs(stageRun);
    newSha = await gitCommitAll(memDirAbs, todayKey());
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    pluginLog('warn', 'autodream.memory.commit_failed', 'failed to commit memory dir after W', {
      workspace_id: ws.id,
      error,
    });
    recordCoordinatorMemoryFailure(coord, `workspace:${ws.id}/commit`, error);
    state.cost_used = coordinatorCostUsed(coord);
    await saveState(ws, state);
    await saveCoordinatorState(coord);
    return {
      ok: false,
      oldSha: baselineBefore,
      newSha: baselineBefore,
      memDirAbs,
    };
  }

  const netNew = newSha !== baselineBefore
    ? await gitNetNewBodyItems(
        memDirAbs,
        baselineBefore,
        newSha,
        await workspaceMemoryEvidenceAttribution(ws.root),
      )
    : {
        net_new_items: 0,
        independent_items: 0,
        derived_items: 0,
        derived_from: [],
      };
  const completedAt = new Date().toISOString();
  const knowledgeDeltas = stageWorkspaceMemoryCommit(state, {
    from: baselineBefore,
    to: newSha,
    netNewItems: netNew.independent_items,
    derivedNetNewItems: netNew.derived_items,
    derivedFrom: netNew.derived_from,
    completedAt,
  });
  delete state.memory_recovery_pending;
  if (newSha !== baselineBefore) {
    state.pending_user_memory = {
      from: state.pending_user_memory?.from ?? baselineBefore,
      to: newSha,
    };
  }
  await saveState(ws, state);
  await saveCoordinatorState(coord);

  return {
    ok: true,
    oldSha: baselineBefore,
    newSha,
    memDirAbs,
    ...(knowledgeDeltas.length > 0 ? { knowledgeDeltas } : {}),
  };
}

// ── U: user memory consolidate (cross-ws promotion + user-self maintenance) ─

export async function runUserMemoryPipeline(
  cfg: AutodreamConfig,
  coord: NightlyCoordinatorState,
  spawnAnchor: WorkspaceCtx | null,
  workspaceDiffs: readonly UserStageWorkspaceDiff[],
  manualReview = false,
  workspaceReady = true,
): Promise<boolean> {
  const stageRun = startStageRun('U');
  const acceptedDiffs = workspaceReady ? workspaceDiffs : [];
  let userState = (await loadUserMemoryState()) ?? { cycle_date: todayKey(), cost_used: 0 };
  if (userState.cycle_date !== todayKey()) {
    userState = {
      ...userState,
      cycle_date: todayKey(),
      cost_used: 0,
      failures: [],
    };
  }
  userState.cost_used = coordinatorCostUsed(coord);

  const userMemDirAbs = userMemoryDir();
  try {
    await ensureMemoryGitRepo(userMemDirAbs);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    pluginLog('warn', 'autodream.user_memory.git_init_failed', 'failed to ensure user memory git repo', {
      memDir: userMemDirAbs,
      error,
    });
    recordCoordinatorMemoryFailure(coord, 'user-memory/git_init', error);
    userState.failures = userState.failures ?? [];
    userState.failures.push({ error, at: new Date().toISOString() });
    await saveUserMemoryState(userState);
    await saveCoordinatorState(coord);
    return false;
  }

  let baselineBefore = userState.last_memory_commit ?? null;

  // First-ever U run. Same upgrade-from-pre-v0.11 hazard as W: if the user
  // already has body files in `~/.config/a5/memory/`, capturing HEAD as the
  // baseline would permanently mask the migration. Detect that case (using
  // a working-tree probe so untracked body files count too) and use the
  // empty-tree SHA as a synthetic baseline so the consolidate spawn sees
  // every existing body file and rebuilds the user MEMORY.md.
  if (!baselineBefore) {
    const hasBody = await gitHasBodyFilesInWorktree(userMemDirAbs);
    if (!hasBody) {
      baselineBefore = await gitHeadSha(userMemDirAbs);
      userState.last_memory_commit = baselineBefore;
      await saveUserMemoryState(userState);
    } else {
      pluginLog(
        'info',
        'autodream.user_memory.first_run_with_existing_body',
        'first-ever U found pre-existing body files; consolidating against empty-tree baseline',
        { memDir: userMemDirAbs },
      );
      baselineBefore = EMPTY_TREE_SHA;
    }
  }

  // Trigger condition: at least one ws produced a real new commit this cycle,
  // OR user memory itself drifted since the last U baseline (excluding the
  // user-side MEMORY.md self-edit).
  const wsHasNewCommit = acceptedDiffs.some(
    (w) => w.new_sha && w.new_sha !== w.old_sha,
  );
  let userDirty = false;
  try {
    userDirty = await gitHasChangesSince(userMemDirAbs, baselineBefore);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logAutodreamError('autodream.user_memory.diff_failed', err);
    recordCoordinatorMemoryFailure(coord, 'user-memory/diff', error);
    return false;
  }

  const manualWork =
    userState.recovery_pending === true || (manualReview &&
    (
      await gitHasBodyFilesInWorktree(userMemDirAbs) ||
      (workspaceReady && spawnAnchor
        ? await gitHasBodyFilesInWorktree(workspaceMemoryDir(spawnAnchor.root))
        : false)
    ));

  if (!wsHasNewCommit && !userDirty && !manualWork) {
    userState.last_run_completed_at = new Date().toISOString();
    await saveUserMemoryState(userState);
    return true;
  }

  if (!hasCoordinatorSpawnBudget(cfg, coord, cfg.cost_per_memory_spawn)) {
    recordCoordinatorMemoryFailure(coord, 'user-memory', 'cost budget exhausted');
    userState.cost_used = coordinatorCostUsed(coord);
    await saveUserMemoryState(userState);
    await saveCoordinatorState(coord);
    return false;
  }

  // U is invoked from `runWorkspaceMaintenance` which always passes its own
  // ws as the spawn anchor. We never reach across the registry to borrow
  // another ws \u2014 each pluginHost only speaks for itself.
  const spawnWs = spawnAnchor;
  if (!spawnWs) {
    pluginLog('warn', 'autodream.user_memory.no_workspace', 'skip user memory — no workspace anchor');
    recordCoordinatorMemoryFailure(coord, 'user-memory', 'no workspace for spawn anchor');
    return false;
  }

  try {
    if (workspaceReady) {
      const workspaceState = await loadState(spawnWs) ??
        rolloverWorkspaceState(null, { resetCost: false }, coord);
      workspaceState.memory_recovery_pending = true;
      await saveState(spawnWs, workspaceState);
    }
    userState.recovery_pending = true;
    await saveUserMemoryState(userState);
    const userChanges = workspaceReady ? undefined : await gitMemoryChanges(userMemDirAbs, baselineBefore);
    await dispatchSpawn(
      spawnWs,
      [{
        role: 'user',
        content: [{
          type: 'text',
          text: userMemoryPrompt(
            userMemDirAbs,
            baselineBefore,
            acceptedDiffs,
            spawnWs.root,
            manualWork,
            stageRun,
            workspaceReady,
            userChanges,
          ),
        }],
      }],
      workspaceReady ? U_STAGE_PERMISSIONS : userOnlyPermissions(),
      { trace_id: coord.trace_id, stage_run: stageRun },
    );
    chargeCoordinatorSpawn(coord, cfg.cost_per_memory_spawn);
    userState.cost_used = coordinatorCostUsed(coord);
  } catch (err) {
    if (err instanceof UnreleasedAutodreamAgentError) throw err;
    const error = err instanceof Error ? err.message : String(err);
    pluginLog('warn', 'autodream.user_memory.spawn_failed', 'U user memory spawn failed', { error });
    recordCoordinatorMemoryFailure(coord, 'user-memory/u', error);
    userState.failures = userState.failures ?? [];
    userState.failures.push({ error, at: new Date().toISOString() });
    userState.cost_used = coordinatorCostUsed(coord);
    await saveUserMemoryState(userState);
    await saveCoordinatorState(coord);
    return false;
  }

  // U is allowed to repair or reorganize the current workspace memory as well
  // as user memory. Snapshot those writes and advance the workspace baseline
  // before committing the user store, so a successful U never leaves an
  // untracked workspace mutation that immediately retriggers W.
  const workspaceMemDirAbs = workspaceMemoryDir(spawnWs.root);
  let workspaceCommit: { state: AutodreamState; sha: string } | undefined;
  if (workspaceReady) {
    try {
      remainingStageMs(stageRun);
      await ensureMemoryGitRepo(workspaceMemDirAbs);
      remainingStageMs(stageRun);
      const workspaceNewSha = await gitCommitAll(
        workspaceMemDirAbs,
        todayKey(),
        'workspace-u',
      );
      let workspaceState = await loadState(spawnWs);
      if (!workspaceState || workspaceState.today !== todayKey()) {
        workspaceState = rolloverWorkspaceState(
          workspaceState,
          { resetCost: false },
          coord,
        );
      }
      syncWorkspaceTrace(workspaceState, coord);
      workspaceState.cost_used = coordinatorCostUsed(coord);
      // Publish neither success baseline until both stores have committed.
      // If U fails, subsequent W still sees any workspace changes from U.
      workspaceCommit = { state: workspaceState, sha: workspaceNewSha };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      pluginLog(
        'warn',
        'autodream.user_memory.workspace_commit_failed',
        'failed to commit workspace memory after U',
        { workspace_id: spawnWs.id, error },
      );
      recordCoordinatorMemoryFailure(coord, `workspace:${spawnWs.id}/u-commit`, error);
      userState.failures = userState.failures ?? [];
      userState.failures.push({ error, at: new Date().toISOString() });
      userState.cost_used = coordinatorCostUsed(coord);
      await saveUserMemoryState(userState);
      await saveCoordinatorState(coord);
      return false;
    }
  }

  let newSha = baselineBefore;
  try {
    remainingStageMs(stageRun);
    newSha = await gitCommitAll(userMemDirAbs, todayKey(), 'user');
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    pluginLog('warn', 'autodream.user_memory.commit_failed', 'failed to commit user memory after U', {
      error,
    });
    recordCoordinatorMemoryFailure(coord, 'user-memory/commit', error);
    userState.failures = userState.failures ?? [];
    userState.failures.push({ error, at: new Date().toISOString() });
    userState.cost_used = coordinatorCostUsed(coord);
    await saveUserMemoryState(userState);
    await saveCoordinatorState(coord);
    return false;
  }

  userState.last_memory_commit = newSha;
  delete userState.recovery_pending;
  userState.last_run_completed_at = new Date().toISOString();
  userState.cycle_date = todayKey();
  await saveUserMemoryState(userState);
  if (workspaceCommit) {
    workspaceCommit.state.last_memory_commit = workspaceCommit.sha;
    delete workspaceCommit.state.memory_recovery_pending;
    delete workspaceCommit.state.pending_user_memory;
    await saveState(spawnWs, workspaceCommit.state);
  }
  await saveCoordinatorState(coord);
  return true;
}

// ── S: per-workspace semantic pipeline ─────────────────────────────────────

/**
 * @deprecated v0.11 — there is no longer a global "memory pipeline gate".
 * This export is preserved as a stub so existing callers / tests don't break.
 * It always returns `true` once we are inside today's cycle.
 */
export function memoryGateOpen(coord: NightlyCoordinatorState): boolean {
  return coord.cycle_date === todayKey();
}

async function runWorkspaceSemanticPipeline(
  ws: WorkspaceCtx,
  cfg: AutodreamConfig,
  coord: NightlyCoordinatorState,
): Promise<{ ran: string[]; failed: string[]; skipped: string[] }> {
  const stageRun = startStageRun('S');
  let state = await loadState(ws);
  if (!state || state.today !== todayKey()) {
    state = rolloverWorkspaceState(state, { resetCost: false }, coord);
  }
  syncWorkspaceTrace(state, coord);
  state.cost_used = coordinatorCostUsed(coord);

  const semanticProbe = await ipcRequest('main/probe_aci_semantic_build', {
    workspace_id: ws.id,
  });
  reopenSemanticBuildStageIfDue(
    state,
    semanticProbe,
    cfg.semantic_full_review_interval_days,
  );

  const ran: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];

  for (const stage of SEMANTIC_STAGE_ORDER) {
    if (state.completed.includes(stage)) continue;
    if (stage === 'semantic_build' && failed.includes('handle_deletions')) {
      skipped.push(stage);
      continue;
    }
    try {
      remainingStageMs(stageRun);
      const complete = await runSemanticStage(stage, ws, cfg, state, coord, stageRun);
      state.cost_used = coordinatorCostUsed(coord);
      if (complete) {
        state.completed.push(stage);
        ran.push(stage);
      } else {
        failed.push(stage);
        state.failures.push({ stage, error: state.semantic_build.last_error ?? 'stage incomplete', at: new Date().toISOString() });
      }
    } catch (err) {
      if (err instanceof UnreleasedAutodreamAgentError) throw err;
      logAutodreamError('autodream.semantic.stage_failed', err, { workspace_id: ws.id, stage });
      state.failures.push({
        stage,
        error: err instanceof Error ? err.message : String(err),
        at: new Date().toISOString(),
      });
      failed.push(stage);
    }
    await saveState(ws, state);
    await saveCoordinatorState(coord);
    // A failed build does not depend on cleanup. Only deadline exhaustion
    // stops every remaining S step; dependent build work is skipped above.
    if (Date.now() >= Date.parse(stageRun.deadline_at)) {
      skipped.push(...SEMANTIC_STAGE_ORDER.slice(SEMANTIC_STAGE_ORDER.indexOf(stage) + 1)
        .filter((next) => !state!.completed.includes(next)));
      if (skipped.length > 0) {
        failed.push('deadline_exceeded');
        state.failures.push({
          stage: 'semantic', error: 'stage deadline_exceeded with unfinished work', at: new Date().toISOString(),
        });
        await saveState(ws, state);
      }
      break;
    }
  }

  if (SEMANTIC_STAGE_ORDER.every((s) => state!.completed.includes(s))) {
    state.last_run_completed_at = new Date().toISOString();
    await saveState(ws, state);
  }

  return { ran, failed, skipped };
}

// ── Top-level orchestration ────────────────────────────────────────────────

/**
 * Per-workspace summary returned by `runWorkspaceMaintenance`. Aggregated
 * by the multi-ws helper / scheduler `run` handler so the caller can build
 * a `ScheduledTaskRunResult.workspace_results` entry without re-deriving
 * success / partial state from the failures map.
 */
export interface WorkspaceMaintenanceResult {
  workspace_id: string;
  stages: Record<'W' | 'S' | 'U', MaintenanceStageResult>;
  /** True if every lane selected for this trigger reported no fatal failure. */
  ok: boolean;
  /** True if this run produced a new W commit (memory drift). */
  memory_changed: boolean;
  /** Independent and derived workspace knowledge handoffs; user memory is never exposed. */
  knowledge_deltas?: ProposalKnowledgeDelta[];
  /** Per-ws semantic stages that completed successfully. */
  semantic_ran: string[];
  /** Per-ws semantic stages that recorded a failure. */
  semantic_failed: string[];
  /** True if U finished without recording a fatal failure. */
  user_ok: boolean;
  trace_id?: string;
}

export interface ProposalKnowledgeDelta {
  from: string;
  to: string;
  net_new_items: number;
  derived_from?: string[];
}

export function proposalKnowledgeDeltas(input: {
  memoryChanged: boolean;
  from: string;
  to: string;
  independentItems: number;
  derivedItems: number;
  derivedFrom: readonly string[];
}): ProposalKnowledgeDelta[] {
  if (!input.memoryChanged) return [];
  const out: ProposalKnowledgeDelta[] = [];
  if (input.independentItems > 0) {
    out.push({
      from: input.from,
      to: input.to,
      net_new_items: input.independentItems,
    });
  }
  const derivedFrom = [...new Set(input.derivedFrom)].sort();
  if (input.derivedItems > 0 && derivedFrom.length > 0) {
    out.push({
      from: input.from,
      to: input.to,
      net_new_items: input.derivedItems,
      derived_from: derivedFrom,
    });
  }
  return out;
}

/**
 * Build the immutable Proposal publish request before advancing the W
 * baseline. The caller persists this whole mutation with one atomic state-file
 * replacement, so a crash can only leave the old baseline or a replayable
 * queued delivery alongside the new baseline.
 */
export function stageWorkspaceMemoryCommit(
  state: AutodreamState,
  input: {
    from: string;
    to: string;
    netNewItems: number;
    derivedNetNewItems?: number;
    derivedFrom?: string[];
    completedAt: string;
  },
): ProposalKnowledgeDelta[] {
  const knowledgeDeltas = proposalKnowledgeDeltas({
    memoryChanged: input.to !== input.from,
    from: input.from,
    to: input.to,
    independentItems: input.netNewItems,
    derivedItems: input.derivedNetNewItems ?? 0,
    derivedFrom: input.derivedFrom ?? [],
  });
  for (const knowledgeDelta of knowledgeDeltas) {
    const idempotencyKey = knowledgeDelta.derived_from?.length
      ? `workspace-knowledge:${knowledgeDelta.from}:${knowledgeDelta.to}:derived`
      : `workspace-knowledge:${knowledgeDelta.from}:${knowledgeDelta.to}`;
    state.pending_proposal_evidence ??= [];
    if (!state.pending_proposal_evidence.some(
      (item) => item.idempotency_key === idempotencyKey,
    )) {
      state.pending_proposal_evidence.push({
        idempotency_key: idempotencyKey,
        occurred_at: input.completedAt,
        ...(knowledgeDelta.from !== EMPTY_TREE_SHA
          ? { from: knowledgeDelta.from }
          : {}),
        to: knowledgeDelta.to,
        net_new_items: knowledgeDelta.net_new_items,
        ...(knowledgeDelta.derived_from
          ? { derived_from: knowledgeDelta.derived_from }
          : {}),
      });
    }
  }
  state.last_memory_commit = input.to;
  state.last_memory_run_completed_at = input.completedAt;
  return knowledgeDeltas;
}

/**
 * Load (or roll over) today's coordinator state. Centralized so the
 * single-ws and multi-ws entry points share identical bookkeeping. The
 * coordinator file is daemon-global; multiple per-ws dispatches that share
 * the same scheduler run id also share one cost budget. A new run id
 * starts a fresh budget even when it happens on the same calendar day.
 */
async function ensureCoordinatorState(runId?: string): Promise<NightlyCoordinatorState> {
  let coord = await loadCoordinatorState();
  const now = new Date().toISOString();
  if (!coord || coord.cycle_date !== todayKey()) {
    coord = {
      cycle_date: todayKey(),
      cost_used: 0,
      trace_id: newCoordinatorTraceId(),
      ...(runId ? { run_id: runId } : {}),
      run_started_at: now,
      memory_failures: [],
    };
  } else {
    ensureCoordinatorRunFields(coord);
    if (!runId || coord.run_id !== runId) {
      coord.cost_used = 0;
      coord.trace_id = newCoordinatorTraceId();
      if (runId) {
        coord.run_id = runId;
      } else {
        delete coord.run_id;
      }
      coord.run_started_at = now;
      coord.memory_failures = [];
    }
  }
  coord.last_attempted_at = now;
  await saveCoordinatorState(coord);
  return coord;
}

/**
 * Single-workspace maintenance entry point.
 *
 * This is the scheduler's `run(ctx)` entry point: scheduler dispatches one
 * `run` per ws (even in serial_batch — see `harness/src/core/scheduler/
 * service.ts` `runForWorkspace` which always passes a single-element
 * `workspaces` array). Automatic triggers run W → S → U. A manual
 * semantic Rebuild runs S directly so workspace/user Memory review cannot
 * delay creation of the semantic generation.
 */
export async function runWorkspaceMaintenance(
  ws: WorkspaceCtx,
  trigger: ScheduledTaskTrigger | 'scheduler',
  runIdOrCoord?: string | NightlyCoordinatorState,
  coordOverride?: NightlyCoordinatorState,
  semanticRebuildOnly = false,
): Promise<WorkspaceMaintenanceResult> {
  const runId = typeof runIdOrCoord === 'string' ? runIdOrCoord : undefined;
  const suppliedCoord = typeof runIdOrCoord === 'object' ? runIdOrCoord : coordOverride;
  // Only in-memory diagnostics precede the release gate. An initialization
  // failure must not hide a previous Agent whose release is still unknown.
  let coord: NightlyCoordinatorState = suppliedCoord ?? {
    cycle_date: todayKey(),
    ...(runId ? { run_id: runId } : {}),
  };
  const stages: WorkspaceMaintenanceResult['stages'] = {
    W: { status: 'skipped', reason: 'not_selected' },
    S: { status: 'skipped', reason: 'not_selected' },
    U: { status: 'skipped', reason: 'not_selected' },
  };
  const persistAttempt = async (ok: boolean): Promise<void> => {
    const state = await loadState(ws) ?? rolloverWorkspaceState(null, { resetCost: false }, coord);
    state.last_maintenance = {
      ...(coord.run_id ? { run_id: coord.run_id } : {}),
      finished_at: new Date().toISOString(),
      stages,
    };
    await saveState(ws, state);
    pluginLog(ok ? 'info' : 'warn', 'autodream.maintenance.completed',
      'workspace maintenance attempt finished', {
        workspace_id: ws.id,
        run_id: coord.run_id,
        trace_id: coord.trace_id,
        stages,
      });
  };
  const finish = async (result: WorkspaceMaintenanceResult): Promise<WorkspaceMaintenanceResult> => {
    await persistAttempt(result.ok);
    return result;
  };
  const stopUnreleased = async (
    error: UnreleasedAutodreamAgentError,
    stage?: keyof WorkspaceMaintenanceResult['stages'],
  ): Promise<never> => {
    if (stage) stages[stage] = { status: 'failed', reason: error.message };
    const selected = trigger === 'manual' && semanticRebuildOnly
      ? ['S'] as const
      : ['W', 'S', 'U'] as const;
    for (const key of selected) {
      if (stages[key].status === 'skipped' && stages[key].reason === 'not_selected') {
        stages[key] = { status: 'skipped', reason: `blocked_by_release_unconfirmed: ${error.message}` };
      }
    }
    try {
      await persistAttempt(false);
    } catch (persistenceError) {
      logAutodreamError('autodream.maintenance.persist_failed', persistenceError, {
        workspace_id: ws.id, run_id: coord.run_id,
      });
    }
    // Preserve the release-uncertainty signal even if diagnostic persistence
    // fails, so the caller never emits a completion hook for a live writer.
    throw error;
  };
  try {
    await settlePreviousStageAgent(ws);
  } catch (error) {
    if (error instanceof UnreleasedAutodreamAgentError) return stopUnreleased(error);
    throw error;
  }
  const cfg = await loadConfig(ws);
  coord = suppliedCoord ?? await ensureCoordinatorState(runId);
  const runSemantic = async () => {
    try {
      const result = await runWorkspaceSemanticPipeline(ws, cfg, coord);
      stages.S = {
        status: result.failed.length ? 'failed' : 'completed',
        ...(result.failed.length ? { reason: `failed: ${result.failed.join(', ')}` } : {}),
        ...(result.skipped.length ? { skipped_work: result.skipped } : {}),
      };
      return result;
    } catch (error) {
      if (error instanceof UnreleasedAutodreamAgentError) return stopUnreleased(error, 'S');
      const reason = error instanceof Error ? error.message : String(error);
      logAutodreamError('autodream.semantic.failed', error, { workspace_id: ws.id });
      stages.S = { status: 'failed', reason };
      return { ran: [], failed: ['semantic_pipeline'], skipped: [] };
    }
  };

  if (trigger === 'manual') {
    let manualState = await loadState(ws);
    if (!manualState || manualState.today !== todayKey()) {
      manualState = rolloverWorkspaceState(manualState, { resetCost: false }, coord);
    }
    requestManualSemanticBuild(manualState.semantic_build);
    await saveState(ws, manualState);

    if (semanticRebuildOnly) {
      pluginLog('info', 'autodream.coordinator.ws_s', 'starting S for workspace', {
        workspace_id: ws.id,
        ...(runId ? { run_id: runId } : {}),
        trigger,
      });
      const semantic = await runSemantic();
      return finish({
        workspace_id: ws.id,
        stages,
        ok: semantic.failed.length === 0,
        memory_changed: false,
        semantic_ran: semantic.ran,
        semantic_failed: semantic.failed,
        user_ok: true,
        trace_id: coord.trace_id,
      });
    }
  }

  // ── W ────────────────────────────────────────────────────────────────
  pluginLog('info', 'autodream.coordinator.ws_w', 'starting W for workspace', {
    workspace_id: ws.id,
    ...(runId ? { run_id: runId } : {}),
    trigger,
  });
  const manualMemoryReview = trigger === 'manual';
  let wResult: WorkspaceMemoryRunResult;
  const failureOffset = coord.memory_failures?.length ?? 0;
  try {
    wResult = await runWorkspaceMemoryPipeline(ws, cfg, coord, manualMemoryReview);
  } catch (error) {
    if (error instanceof UnreleasedAutodreamAgentError) return stopUnreleased(error, 'W');
    const reason = error instanceof Error ? error.message : String(error);
    logAutodreamError('autodream.memory.pipeline_failed', error, { workspace_id: ws.id });
    recordCoordinatorMemoryFailure(coord, `workspace:${ws.id}`, reason);
    wResult = { ok: false, oldSha: null, newSha: '', memDirAbs: workspaceMemoryDir(ws.root) };
  }
  stages.W = {
    status: wResult.ok ? 'completed' : 'failed',
    ...(!wResult.ok ? {
      reason: coord.memory_failures?.slice(failureOffset).map((f) => f.error).join('; ') ||
        'workspace_memory_pipeline_failed',
    } : {}),
  };
  const memoryChanged = wResult.ok && wResult.newSha !== '' && wResult.newSha !== wResult.oldSha;
  const knowledgeDeltas = wResult.knowledgeDeltas ?? [];

  // ── S ────────────────────────────────────────────────────────────────
  pluginLog('info', 'autodream.coordinator.ws_s', 'starting S for workspace', {
    workspace_id: ws.id,
    ...(runId ? { run_id: runId } : {}),
    trigger,
  });
  const sResult = await runSemantic();
  const semantic_ran = sResult.ran;
  const semantic_failed = sResult.failed;

  // ── U ────────────────────────────────────────────────────────────────
  // Fire U immediately after W+S for *this* workspace, scoped to the diff
  // it just produced (if any). U also runs even when this ws had no diff,
  // so user-side drift (e.g. user-only memory edits) gets consolidated on
  // every successful per-ws cycle.
  pluginLog('info', 'autodream.coordinator.u', 'starting U (user memory)', {
    workspace_id: ws.id,
    ...(runId ? { run_id: runId } : {}),
    trigger,
    memory_changed: memoryChanged,
    ...(knowledgeDeltas.length > 0 ? { knowledge_deltas: knowledgeDeltas } : {}),
  });
  const pendingUserMemory = (await loadState(ws))?.pending_user_memory;
  const wsDiffs: UserStageWorkspaceDiff[] = wResult.ok && pendingUserMemory
    ? [{
        workspace_id: ws.id,
        mem_dir_abs: wResult.memDirAbs,
        old_sha: pendingUserMemory.from,
        new_sha: pendingUserMemory.to,
      }]
    : [];
  let userOk = false;
  const userFailureOffset = coord.memory_failures?.length ?? 0;
  try {
    userOk = await runUserMemoryPipeline(cfg, coord, ws, wsDiffs, manualMemoryReview, wResult.ok);
  } catch (error) {
    if (error instanceof UnreleasedAutodreamAgentError) return stopUnreleased(error, 'U');
    logAutodreamError('autodream.user_memory.pipeline_failed', error, { workspace_id: ws.id });
    recordCoordinatorMemoryFailure(coord, 'user-memory', error instanceof Error ? error.message : String(error));
  }
  stages.U = {
    status: userOk ? 'completed' : 'failed',
    ...(!userOk ? {
      reason: coord.memory_failures?.slice(userFailureOffset).map((f) => f.error).join('; ') ||
        'user_memory_pipeline_failed',
    } : {}),
    ...(!wResult.ok ? { skipped_work: ['workspace promotion and repair: W did not complete'] } : {}),
  };

  const ok = wResult.ok && semantic_failed.length === 0 && userOk;
  return finish({
    workspace_id: ws.id,
    stages,
    ok,
    memory_changed: memoryChanged,
    ...(knowledgeDeltas.length > 0 ? { knowledge_deltas: knowledgeDeltas } : {}),
    semantic_ran,
    semantic_failed,
    user_ok: userOk,
    trace_id: coord.trace_id,
  });
}

/**
 * Single-workspace driver retained for backward compatibility with smoke
 * scripts and the manual `/autodream` CLI path. This plugin instance only
 * speaks for its own workspace (pluginHost is forked per
 * ws), so this helper is now a thin wrapper around `runWorkspaceMaintenance`.
 * The scheduler does NOT call this — it dispatches `run(ctx)` to each ws's
 * own bridge and `runWorkspaceMaintenance` is the authoritative entry point.
 */
export async function runNightlyCoordinator(
  activeWs: WorkspaceCtx | null,
  trigger: 'scheduler' | 'manual',
): Promise<{
  memory_completed: boolean;
  semantic_ran: Record<string, string[]>;
  semantic_failed: Record<string, string[]>;
  trace_id?: string;
}> {
  if (!activeWs) {
    return {
      memory_completed: false,
      semantic_ran: {},
      semantic_failed: {},
    };
  }
  const coord = await ensureCoordinatorState();
  const result = await runWorkspaceMaintenance(activeWs, trigger, coord);

  // Mark the (now legacy) gate so anything reading the field still sees a
  // "today completed" timestamp.
  if (result.ok && !coord.memory_pipeline_completed_at) {
    coord.memory_pipeline_completed_at = new Date().toISOString();
    await saveCoordinatorState(coord);
  }

  return {
    memory_completed: result.ok,
    semantic_ran: { [activeWs.id]: result.semantic_ran },
    semantic_failed: { [activeWs.id]: result.semantic_failed },
    trace_id: coord.trace_id,
  };
}
