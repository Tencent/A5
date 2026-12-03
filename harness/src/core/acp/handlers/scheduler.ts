// `_a5/scheduler/*` handler logic.
//
// Exposes:
//
//   `_a5/scheduler/run` — manual asynchronous trigger for
//   scheduled task. Thin wrapper around `SchedulerService.requestRun`. The
//   primary interactive caller is the GUI's `/autodream` slash command.
//   `_a5/scheduler/status` — read-only per-workspace task status for GUI
//   affordances.
//
// Request shape:
//   {
//     plugin:        string,            // required, e.g. "autodream"
//     task_id:       string,            // required, e.g. "context-maintenance"
//     workspace_ids?: string[],         // optional; empty / omitted ⇒ active set.
//   }
//
// Response shape:
//   {
//     accepted:               boolean,
//     status:                 'running' | 'queued' | 'already_queued' | 'skipped' | 'rejected',
//     run_id?:                string,
//     queued_workspace_ids:   string[],
//     queue_position?:        number,
//     reason?:                string,    // when status === 'rejected'
//   }

import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import { workspaceFromAcpParams } from './workspace-ref.js';

export async function handleRun(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const plugin = params['plugin'];
  const taskId = params['task_id'];
  if (typeof plugin !== 'string' || plugin.length === 0) {
    throw RequestError.invalidParams({ field: 'plugin', reason: 'required string' });
  }
  if (typeof taskId !== 'string' || taskId.length === 0) {
    throw RequestError.invalidParams({ field: 'task_id', reason: 'required string' });
  }

  const rawWs = params['workspace_ids'];
  let workspaceIds: string[] = [];
  if (rawWs !== undefined && rawWs !== null) {
    if (!Array.isArray(rawWs) || !rawWs.every((v) => typeof v === 'string')) {
      throw RequestError.invalidParams({
        field: 'workspace_ids',
        reason: 'must be string[] or omitted',
      });
    }
    workspaceIds = rawWs as string[];
  }

  if (!services.scheduler) {
    throw RequestError.internalError({ reason: 'scheduler_not_initialized' });
  }

  const result = await services.scheduler.requestRun({
    plugin,
    task_id: taskId,
    trigger: 'manual',
    workspace_ids: workspaceIds,
    requested_by: 'user',
  });

  // Flatten to a plain JSON-RPC payload (drop `undefined` to keep wire-format
  // tidy; ACP clients spec-comply with absent vs. null).
  const out: Record<string, unknown> = {
    accepted: result.accepted,
    status: result.status,
    queued_workspace_ids: result.queued_workspace_ids,
  };
  if (result.run_id !== undefined) out['run_id'] = result.run_id;
  if (result.queue_position !== undefined) out['queue_position'] = result.queue_position;
  if (result.reason !== undefined) out['reason'] = result.reason;
  if (result.skipped !== undefined) out['skipped'] = result.skipped;
  return out;
}

export async function handleStatus(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const plugin = params['plugin'];
  const taskId = params['task_id'];
  if (typeof plugin !== 'string' || plugin.length === 0) {
    throw RequestError.invalidParams({ field: 'plugin', reason: 'required string' });
  }
  if (typeof taskId !== 'string' || taskId.length === 0) {
    throw RequestError.invalidParams({ field: 'task_id', reason: 'required string' });
  }
  if (!services.scheduler) {
    throw RequestError.internalError({ reason: 'scheduler_not_initialized' });
  }
  return { ...services.scheduler.getStatus(plugin, taskId, ws.id) };
}
