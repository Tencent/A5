import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import { SubagentDomainError } from '../../subagent/index.js';
import { workspaceFromAcpParams } from './workspace-ref.js';

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const parentSessionId = requireString(params, 'parent_session_id');
  await requireParentSession(services, workspace.id, parentSessionId);
  try {
    return services.subagents.list(workspace.id, parentSessionId, {
      ...(Array.isArray(params['status'])
        ? { status: params['status'] as import('../../subagent/index.js').SubagentPublicStatus[] }
        : {}),
      ...(typeof params['cursor'] === 'string' ? { cursor: params['cursor'] } : {}),
      ...(typeof params['limit'] === 'number' ? { limit: params['limit'] } : {}),
    });
  } catch (error) {
    throw mapError(error);
  }
}

export async function handleGet(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const runId = requireString(params, 'run_id');
  const snapshot = await services.subagents.getForOperator(workspace.id, runId);
  return snapshot ? { subagent: snapshot } : { subagent: null };
}

async function requireParentSession(
  services: HarnessServices,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  const meta = await services.sessions.findMetaById(workspaceId, sessionId);
  if (!meta) {
    throw RequestError.invalidParams({
      field: 'parent_session_id',
      reason: 'parent session not found in workspace',
    });
  }
}

function requireString(params: Record<string, unknown>, field: string): string {
  const value = params[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw RequestError.invalidParams({ field, reason: 'required string' });
  }
  return value;
}

function mapError(error: unknown): unknown {
  if (!(error instanceof SubagentDomainError)) return error;
  return RequestError.invalidParams({ reason: error.code }, error.message);
}
