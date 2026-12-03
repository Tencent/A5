import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ipcRequest, notifyActivityChanged } from '@a5/sdk/runtime';
import {
  DEFAULTS,
  type AutodreamConfig,
  type AutodreamState,
  type SemanticBuildState,
  type WorkspaceCtx,
} from './types.js';
import { loadJsonFile, saveJsonFile } from './persistence.js';
import { semanticRuntimeDefaults } from './env.js';

const PLUGIN_NAME = 'autodream';

function statePath(ws: WorkspaceCtx): string {
  return path.join(ws.root, '.a5/plugins', PLUGIN_NAME, 'state.json');
}

export async function loadState(ws: WorkspaceCtx): Promise<AutodreamState | null> {
  const raw = await loadJsonFile<Record<string, unknown>>(statePath(ws));
  if (!raw) return null;
  const state = raw as unknown as AutodreamState & {
    semantic_rebuild?: Record<string, unknown>;
    semantic_build?: SemanticBuildState & { last_completed_at?: string };
    semantic_cursor?: unknown;
    semantic_progress?: unknown;
  };
  const legacy = state.semantic_rebuild;
  const legacyCompletedAt = typeof legacy?.['last_completed_at'] === 'string'
    ? legacy['last_completed_at']
    : state.semantic_build?.last_completed_at;
  let migrated = false;
  if (!state.semantic_build) {
    const manual = Array.isArray(legacy?.['request_reasons'])
      ? (legacy!['request_reasons'] as Array<Record<string, unknown>>)
          .find((reason) => reason['code'] === 'manual')
      : undefined;
    const legacyStatus = legacy?.['status'];
    const legacyPhase = legacy?.['phase'];
    const legacyInFlight =
      legacyStatus === 'planning' ||
      legacyStatus === 'applying' ||
      legacyPhase === 'planning_topology' ||
      legacyPhase === 'applying_topology' ||
      legacyPhase === 'classifying';
    state.semantic_build = {
      ...(manual
        ? {
            manual_request: {
              request_id: typeof manual['request_id'] === 'string'
                ? manual['request_id']
                : randomUUID(),
              requested_at: typeof manual['at'] === 'string'
                ? manual['at']
                : new Date().toISOString(),
            },
          }
        : {}),
      ...(legacyInFlight && !manual
        ? { migration_reason: legacyCompletedAt ? 'dirty' as const : 'periodic' as const }
        : {}),
    };
    migrated = true;
  }
  if (
    state.semantic_rebuild !== undefined ||
    state.semantic_cursor !== undefined ||
    state.semantic_progress !== undefined ||
    state.semantic_build.last_completed_at !== undefined
  ) {
    await ipcRequest('main/migrate_aci_semantic_build_state', {
      workspace_id: ws.id,
      ...(legacyCompletedAt ? { last_full_review_at: legacyCompletedAt } : {}),
    });
    delete state.semantic_rebuild;
    delete state.semantic_cursor;
    delete state.semantic_progress;
    delete state.semantic_build.last_completed_at;
    state.completed = (state.completed ?? []).filter(
      (stage) => stage !== 'semantic_rebuild_hierarchy' && stage !== 'semantic_restructure',
    );
    migrated = true;
  }
  state.semantic_build ??= {};
  if (
    state.semantic_build.last_activity_completion &&
    !state.semantic_build.last_activity_completion.outcome
  ) {
    state.semantic_build.last_activity_completion.outcome =
      state.semantic_build.last_outcome === 'unchanged' ? 'unchanged' : 'published';
  }
  state.completed ??= [];
  state.failures ??= [];
  if (migrated) await saveJsonFile(statePath(ws), state);
  return state;
}

export async function saveState(ws: WorkspaceCtx, state: AutodreamState): Promise<void> {
  await saveJsonFile(statePath(ws), state);
  notifyActivityChanged({
    workspace_id: ws.id,
    source_id:
      state.semantic_build.activity_id ??
      state.semantic_build.generation_id ??
      state.semantic_build.last_activity_completion?.id,
  });
}

export async function loadConfig(ws: WorkspaceCtx): Promise<AutodreamConfig> {
  const state = await loadState(ws);
  const overrides = { ...(state?.config_overrides ?? {}) } as Record<string, unknown>;
  if (
    overrides['semantic_full_review_interval_days'] === undefined &&
    typeof overrides['semantic_rebuild_interval_days'] === 'number'
  ) {
    overrides['semantic_full_review_interval_days'] = overrides['semantic_rebuild_interval_days'];
  }
  for (const key of Object.keys(overrides)) {
    if (!(key in DEFAULTS)) delete overrides[key];
  }
  return {
    ...DEFAULTS,
    ...semanticRuntimeDefaults(),
    ...(overrides as Partial<AutodreamConfig>),
  };
}

export function requestManualSemanticBuild(
  build: SemanticBuildState,
  at = new Date().toISOString(),
): { request_id: string; added: boolean } {
  if (build.manual_request) {
    return { request_id: build.manual_request.request_id, added: false };
  }
  const requestId = randomUUID();
  build.manual_request = {
    request_id: requestId,
    requested_at: at,
  };
  build.activity_id ??= requestId;
  return { request_id: requestId, added: true };
}

export function ensureSemanticBuildActivity(
  build: SemanticBuildState,
  schedulerRunId?: string,
): string {
  build.activity_id ??=
    build.manual_request?.request_id ?? build.generation_id ?? randomUUID();
  if (schedulerRunId) build.activity_scheduler_run_id ??= schedulerRunId;
  return build.activity_id;
}

export function completeSemanticBuildActivity(
  build: SemanticBuildState,
  processedCount: number,
  outcome: 'published' | 'unchanged' | 'interrupted',
  finishedAt = new Date().toISOString(),
): void {
  const id = ensureSemanticBuildActivity(build);
  build.last_activity_completion = {
    id,
    ...(build.activity_scheduler_run_id
      ? { scheduler_run_id: build.activity_scheduler_run_id }
      : {}),
    ...(build.started_at ? { started_at: build.started_at } : {}),
    finished_at: finishedAt,
    processed_count: Math.max(0, Math.floor(processedCount)),
    outcome,
  };
  delete build.activity_id;
  delete build.activity_scheduler_run_id;
  delete build.started_at;
}
