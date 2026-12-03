// ACP/daemon-facing semantic rebuild control.
//
// The semantic hierarchy itself remains owned by Autodream and the
// SemanticMutationExecutor. This module only coordinates the durable request,
// daemon scheduler, and read-only status projection so every control plane
// follows the same lifecycle.

import { shortId } from '../shared/ids.js';
import type { HarnessServices } from '../core/services.js';

export class AciSemanticControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AciSemanticControlError';
  }
}

export interface AciSemanticRebuildRequest {
  accepted: boolean;
  status: string;
  request_id?: string;
  reason_added?: boolean;
  queued_workspace_ids?: string[];
  run_id?: string;
  queue_position?: number;
  reason?: string;
}

export interface AciSemanticRebuildStatus {
  scheduler: unknown;
  semantic_rebuild?: unknown;
}

/** Persist a rebuild reason before enqueueing the daemon scheduler run. */
export async function requestAciSemanticRebuild(
  services: HarnessServices,
  workspaceId: string,
): Promise<AciSemanticRebuildRequest> {
  const buildStatus = services.aciFor(workspaceId).semanticBuild.status();
  if (buildStatus.state !== 'idle' && buildStatus.state !== 'interrupted') {
    return {
      accepted: false,
      status: buildStatus.state,
      reason: 'semantic rebuild already in progress',
    };
  }
  const bridge = services.pluginHostFor(workspaceId);
  if (!bridge) {
    throw new AciSemanticControlError(
      'autodream plugin host is unavailable for this workspace',
    );
  }
  if (!services.scheduler) {
    throw new AciSemanticControlError('scheduler is unavailable');
  }
  const metadata = { semantic_rebuild: true };

  const durable = await bridge.requestScheduledTaskWork(
    'autodream',
    'context-maintenance',
    workspaceId,
    metadata,
    { trace_id: shortId(), span_id: shortId() },
  );
  if (!durable.accepted) {
    throw new AciSemanticControlError(
      'autodream rejected the semantic rebuild request',
    );
  }

  const result = await services.scheduler.requestRun({
    plugin: 'autodream',
    task_id: 'context-maintenance',
    trigger: 'manual',
    workspace_ids: [workspaceId],
    requested_by: 'user',
    metadata,
  });
  return {
    accepted: result.accepted,
    status: result.status === 'running' ? 'started' : result.status,
    request_id: durable.request_id,
    reason_added: durable.added,
    // The request is scoped to one workspace. Keep the response scoped even
    // if scheduler internals coalesce it with a broader queue entry.
    queued_workspace_ids: result.queued_workspace_ids?.filter(
      (id) => id === workspaceId,
    ),
    ...(result.run_id ? { run_id: result.run_id } : {}),
    ...(result.queue_position ? { queue_position: result.queue_position } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

/** Return scheduler + plugin state without mutating either authority. */
export async function getAciSemanticRebuildStatus(
  services: HarnessServices,
  workspaceId: string,
): Promise<AciSemanticRebuildStatus> {
  const scheduler = services.scheduler
    ? services.scheduler.list().find(
        (task) =>
          task.plugin === 'autodream' &&
          task.task_id === 'context-maintenance',
      )
    : undefined;
  const bridge = services.pluginHostFor(workspaceId);
  const semanticRebuild = bridge
    ? (await bridge.getSemanticRebuildStatus(
        'autodream',
        'context-maintenance',
        workspaceId,
        { trace_id: shortId(), span_id: shortId() },
      )).state
    : services.aciFor(workspaceId).semanticBuild.status();
  return {
    scheduler: scheduler ?? null,
    semantic_rebuild: semanticRebuild,
  };
}
