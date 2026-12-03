// Unified Inbox query and mutation handlers.

import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import { ProposalStoreConflictError } from '../../proposals/store.js';
import { workspaceFromAcpParams } from './workspace-ref.js';

/** Compatibility shape used only by older client type declarations. */
export type ProposalRecord = Record<string, unknown> & {
  id: string;
  created_at: string;
  title: string;
  body: string;
  status: string;
};

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const requested = params['status'];
  if (requested !== undefined && requested !== 'all' && requested !== 'inbox') {
    throw RequestError.invalidParams({
      field: 'status',
      reason: "must be 'inbox' or deprecated 'all'",
    });
  }
  if (params['kind'] !== undefined && params['kind'] !== 'proposal') {
    throw RequestError.invalidParams({
      field: 'kind',
      reason: 'must be proposal when supplied',
    });
  }
  const paginated =
    params['limit'] !== undefined || params['cursor'] !== undefined;
  const limit = params['limit'];
  const cursor = params['cursor'];
  if (
    (limit !== undefined &&
      (!Number.isSafeInteger(limit) || Number(limit) < 1)) ||
    (cursor !== undefined &&
      (typeof cursor !== 'string' || cursor.length > 4096))
  ) {
    throw RequestError.invalidParams({
      field: 'pagination',
      reason: 'invalid limit or cursor',
    });
  }
  const result = await (
    await services.proposalStoreFor(ws.id)
  ).listInbox(
    paginated
      ? {
          limit: limit as number | undefined,
          cursor: cursor as string | undefined,
          kind: params['kind'] === 'proposal' ? 'proposal' : undefined,
        }
      : undefined,
  );
  return {
    workspace_id: ws.id,
    snapshot_seq: result.snapshot_seq,
    items: result.items,
    next_cursor: result.next_cursor,
    total_count: result.total_count,
    // Kept during the client cutover; both in-tree clients prefer `items`.
    proposals: result.items,
  };
}

export async function handleGet(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const id = proposalId(params);
  const item = await (await services.proposalStoreFor(ws.id)).getInboxItem(id);
  if (!item) {
    throw RequestError.invalidParams({ field: 'proposalId', reason: `no Inbox item with id ${id}` });
  }
  return { workspace_id: ws.id, item, proposal: item };
}

export async function handleAct(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const id = proposalId(params);
  const action = String(params['action'] ?? '');
  if (action !== 'accept' && action !== 'reject' && action !== 'dismiss') {
    throw RequestError.invalidParams({
      field: 'action',
      reason: "must be 'accept' | 'reject' | 'dismiss'",
    });
  }
  try {
    const result = await (await services.proposalStoreFor(ws.id)).act(id, action);
    return { workspace_id: ws.id, id, ...result };
  } catch (error) {
    throw proposalRequestError(error, id);
  }
}

export async function handleMarkSeen(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const raw = params['proposal_ids'];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) {
    throw RequestError.invalidParams({ field: 'proposal_ids', reason: 'must contain 1-256 IDs' });
  }
  const ids = raw.map((value) => {
    if (typeof value !== 'string' || !value) {
      throw RequestError.invalidParams({ field: 'proposal_ids', reason: 'all IDs must be non-empty strings' });
    }
    return value;
  });
  const result = await (await services.proposalStoreFor(ws.id)).markSeen(ids);
  return { workspace_id: ws.id, ...result };
}

function proposalId(params: Record<string, unknown>): string {
  const id = String(params['proposalId'] ?? params['proposal_id'] ?? '');
  if (!id) throw RequestError.invalidParams({ field: 'proposalId', reason: 'required string' });
  return id;
}

export function proposalRequestError(error: unknown, id?: string): Error {
  if (!(error instanceof ProposalStoreConflictError)) return error as Error;
  return RequestError.invalidRequest(
    { reason: error.message, ...(id ? { proposal_id: id } : {}) },
    error.message,
  );
}
