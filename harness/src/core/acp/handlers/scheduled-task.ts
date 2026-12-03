import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import {
  SCHEDULED_TASK_MUTATION_ACTIONS,
  ScheduledTaskDomainError,
  type ScheduledTaskCommandInput,
} from '../../scheduler/index.js';
import { workspaceFromAcpParams } from './workspace-ref.js';

export async function handleCommand(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const action = params['action'];
  if (typeof action !== 'string') {
    throw RequestError.invalidParams({
      field: 'action',
      reason: 'required string',
    });
  }
  const taskScope =
    params['task_scope'] === undefined ? 'workspace' : params['task_scope'];
  if (taskScope !== 'workspace' && taskScope !== 'global') {
    throw RequestError.invalidParams({
      field: 'task_scope',
      reason: 'must be workspace or global',
    });
  }
  let workspaceId: string | undefined;
  const hasWorkspaceRef =
    typeof params['workspace_id'] === 'string' ||
    typeof params['workspace_root'] === 'string';
  if (taskScope === 'workspace' || hasWorkspaceRef || action === 'create') {
    const workspace = await workspaceFromAcpParams(services, params);
    workspaceId = workspace.id;
  }
  if (SCHEDULED_TASK_MUTATION_ACTIONS.has(action)) {
    if (
      typeof params['client_request_id'] !== 'string' ||
      params['client_request_id'] === ''
    ) {
      throw RequestError.invalidParams({
        field: 'client_request_id',
        reason: 'required for mutations',
      });
    }
  }
  const command: ScheduledTaskCommandInput = {
    ...(params as unknown as Omit<
      ScheduledTaskCommandInput,
      'actor' | 'workspace_id'
    >),
    action: action as ScheduledTaskCommandInput['action'],
    task_scope: taskScope,
    ...(workspaceId ? { workspace_id: workspaceId } : {}),
    actor: { kind: 'user', client: 'other_acp' },
  };
  try {
    return {
      ...(await services.scheduler.commandAgentTask(command)),
    } as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ScheduledTaskDomainError) {
      if (error.code === 'scheduled_task_invalid') {
        throw RequestError.invalidParams({
          reason: error.code,
          message: error.message,
          ...error.details,
        });
      }
      throw RequestError.invalidRequest(
        {
          reason: error.code,
          retryable: error.retryable,
          ...error.details,
        },
        error.message,
      );
    }
    throw error;
  }
}
