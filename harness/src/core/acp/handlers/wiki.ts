// `_a5/wiki/*` — workspace-scoped read and maintenance surface
//. The plugin owns storage; main only validates the
// workspace binding and forwards typed domain commands to its pluginHost.

import { RequestError } from '@agentclientprotocol/sdk';
import type { WorkspaceWikiCommand } from '@a5/sdk/runtime';
import type { HarnessServices } from '../../services.js';
import { requireString, workspaceFromAcpParams } from './workspace-ref.js';

function bridgeFor(
  services: HarnessServices,
  workspaceId: string,
) {
  const bridge = services.pluginHostFor(workspaceId);
  if (!bridge) {
    throw RequestError.internalError(
      { plugin: 'workspace-wiki', reason: 'plugin_host_unavailable' },
      'workspace_wiki plugin host is unavailable',
    );
  }
  if (!bridge.registry.get('workspace-wiki')) {
    const failure = bridge.registry.failure('workspace-wiki');
    if (failure) {
      throw RequestError.internalError({
        plugin: 'workspace-wiki',
        reason: 'plugin_load_failed',
        error: failure,
      }, failure);
    }
    throw RequestError.internalError(
      { plugin: 'workspace-wiki', reason: 'plugin_unavailable' },
      'workspace_wiki plugin is unavailable',
    );
  }
  return bridge;
}

async function command(
  services: HarnessServices,
  params: Record<string, unknown>,
  value: WorkspaceWikiCommand,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  signal?.throwIfAborted();
  return bridgeFor(services, ws.id).requestWorkspaceWikiCommand(ws.id, value, signal);
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw RequestError.invalidParams({ field: key, reason: 'expected string' });
  }
  return value;
}

function stringArray(
  params: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw RequestError.invalidParams({ field: key, reason: 'expected string array' });
  }
  return value as string[];
}

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  return command(services, params, {
    kind: 'read_snapshot',
    view: 'list',
    ...(stringArray(params, 'tags') ? { tags: stringArray(params, 'tags') } : {}),
    ...(params['include_archived'] === true ? { include_archived: true } : {}),
    ...(optionalString(params, 'revision')
      ? { revision: optionalString(params, 'revision') }
      : {}),
    ...(optionalString(params, 'cursor') ? { cursor: optionalString(params, 'cursor') } : {}),
    ...(typeof params['limit'] === 'number' ? { limit: params['limit'] } : {}),
  }, signal);
}

export async function handleGet(
  services: HarnessServices,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  return command(services, params, {
    kind: 'read_snapshot',
    view: 'get',
    page_id: requireString(params, 'page_id'),
    ...(optionalString(params, 'revision')
      ? { revision: optionalString(params, 'revision') }
      : {}),
  }, signal);
}

export async function handleStatus(
  services: HarnessServices,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  signal?.throwIfAborted();
  const bridge = bridgeFor(services, ws.id);
  const [snapshot, runtime] = await Promise.all([
    bridge.requestWorkspaceWikiCommand(ws.id, {
      kind: 'read_snapshot',
      view: 'status',
    }, signal),
    bridge.requestWorkspaceWikiStatus(ws.id, signal),
  ]);
  return {
    ...snapshot,
    available: true,
    queue_length: runtime.queue_length,
    in_flight: runtime.in_flight,
    ...(runtime.in_flight_job_id
      ? { in_flight_job_id: runtime.in_flight_job_id }
      : {}),
  };
}

export async function handleRepair(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return command(services, params, { kind: 'repair_status' });
}

export async function handleApplyLocalChanges(
  services: HarnessServices,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return command(services, params, { kind: 'apply_local_changes' }, signal);
}

export async function handleRun(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const requestId = requireString(params, 'request_id');
  const bridge = bridgeFor(services, ws.id);
  const rawSession = params['session_id'];
  let sessionId: string | undefined;
  if (rawSession !== undefined) {
    if (typeof rawSession !== 'string' || !rawSession) {
      throw RequestError.invalidParams({ field: 'session_id', reason: 'expected non-empty string' });
    }
    const session = await services.sessions.findMetaById(ws.id, rawSession);
    if (!session || session.type !== 'interactive') {
      throw RequestError.invalidParams({
        field: 'session_id',
        reason: 'must be an interactive session in this workspace',
      });
    }
    sessionId = rawSession;
  }
  return bridge.requestWorkspaceWikiRun(ws.id, requestId, sessionId);
}
