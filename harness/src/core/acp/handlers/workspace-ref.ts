import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import type { WorkspaceMeta } from '../../workspace/index.js';
import { WorkspaceNotFoundError } from '../../workspace/index.js';

export async function workspaceFromAcpParams(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<WorkspaceMeta> {
  const id = requireString(params, 'workspace_id');
  const ws = await services.workspaces.findById(id);
  if (!ws) throw new WorkspaceNotFoundError(id);
  return ws;
}

export function requireString(
  params: Record<string, unknown>,
  field: string,
): string {
  const v = params[field];
  if (typeof v !== 'string' || v === '') {
    throw RequestError.invalidParams({ field, reason: 'required string' });
  }
  return v;
}
