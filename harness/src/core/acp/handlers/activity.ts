import { RequestError } from '@agentclientprotocol/sdk';
import { activityHistoryPolicy } from '@a5/sdk';
import { logErrorBestEffort } from '../../../react/error/guarded.js';
import { runWithTimeout } from '../../../shared/with-timeout.js';
import { DIGEST_SOURCE_PAGE_SIZE } from '../../content-digest/activity.js';
import { resolveActivitySourceTimeoutMs } from '../../../shared/activity-source-timeout.js';
import type {
  ActivityProjectionDiagnostic,
  SemanticActivityWorkUnitV1,
} from '@a5/sdk';
import type { HarnessServices } from '../../services.js';
import {
  executeActivityCommand,
  loadScheduledActivitySource,
  projectActivitySnapshot,
} from '../../activity/projection.js';
import { workspaceFromAcpParams } from './workspace-ref.js';
import type { ProposalRecord } from './proposals.js';

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const limit = normalizedLimit(params['limit']);
  const diagnostics: ActivityProjectionDiagnostic[] = [];
  const [scheduled, proposals, pluginSource, subagents, digestUnits] = await Promise.all([
    loadScheduledActivitySource(services, workspace.id).catch(async (error) => {
      diagnostics.push({
        authority: 'rfc0037',
        reason: 'source_failed',
      });
      await logSourceFailure(services, workspace.id, 'rfc0037', error);
      return { tasks: [], runs: [] };
    }),
    loadInboxNotifications(services, workspace.id, limit).catch(async (error) => {
      diagnostics.push({
        authority: 'legacy-notification',
        reason: 'source_failed',
      });
      await logSourceFailure(services, workspace.id, 'legacy-notification', error);
      return [];
    }),
    loadPluginActivity(services, workspace.id, limit).catch(async (error) => {
      diagnostics.push({
        authority: 'plugin-host',
        reason: 'source_failed',
      });
      await logSourceFailure(services, workspace.id, 'plugin-host', error);
      return {
        units: [] as SemanticActivityWorkUnitV1[],
        diagnostics: [] as ActivityProjectionDiagnostic[],
      };
    }),
    loadWorkspaceSubagents(
      services,
      workspace.id,
      typeof params['parent_session_id'] === 'string'
        ? params['parent_session_id']
        : null,
    ).catch(async (error) => {
      diagnostics.push({
        authority: 'rfc0039',
        reason: 'source_failed',
      });
      await logSourceFailure(services, workspace.id, 'rfc0039', error);
      return [];
    }),
    loadDigestActivity(services, workspace.id, diagnostics),
  ]);
  return projectActivitySnapshot({
    workspaceId: workspace.id,
    limit,
    runs: services.runs.list({
      workspace_id: workspace.id,
      include_terminal: true,
    }),
    scheduledTasks: scheduled.tasks,
    scheduledRuns: scheduled.runs,
    proposals,
    subagents,
    pluginUnits: pluginSource.units,
    digestUnits,
    diagnostics: [...diagnostics, ...pluginSource.diagnostics],
  }) as unknown as Record<string, unknown>;
}

async function loadInboxNotifications(
  services: HarnessServices,
  workspaceId: string,
  limit: number,
): Promise<ProposalRecord[]> {
  const store = await services.proposalStoreFor(workspaceId);
  const items: ProposalRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listInbox({
      kind: 'notification',
      limit: limit - items.length,
      cursor,
    });
    items.push(...(page.items as ProposalRecord[]));
    cursor = page.next_cursor ?? undefined;
  } while (cursor && items.length < limit);
  return items;
}

export async function handleContextSources(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const id = requireString(params, 'activity_id');
  const cursor = params['cursor'] ?? 0;
  const limit = params['limit'] ?? DIGEST_SOURCE_PAGE_SIZE;
  if (!id.startsWith('content-digest:') || id.length > 240 ||
      typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > DIGEST_SOURCE_PAGE_SIZE) {
    throw RequestError.invalidParams({ reason: 'invalid_content_digest_page' });
  }
  const page = await runWithTimeout(
    () => services.contentDigestActivityFor(workspace.id).sources(id, cursor, limit),
    resolveActivitySourceTimeoutMs(),
  );
  if (page.kind === 'timeout') throw new Error('Content Digest sources timed out');
  if (!page.value) {
    throw RequestError.invalidRequest({ reason: 'content_digest_expired' });
  }
  return page.value;
}

export async function handleCommand(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const authority = requireString(params, 'authority');
  const sourceId = requireString(params, 'source_id');
  const commandRef = requireString(params, 'command_ref');
  let result: Record<string, unknown>;
  try {
    result = await executeActivityCommand(services, {
      workspace_id: workspace.id,
      authority,
      source_id: sourceId,
      command_ref: commandRef,
      ...(typeof params['parent_session_id'] === 'string'
        ? { parent_session_id: params['parent_session_id'] }
        : {}),
    });
  } catch (error) {
    throw RequestError.invalidRequest(
      {
        reason: 'activity_command_rejected',
        authority,
        source_id: sourceId,
      },
      error instanceof Error ? error.message : String(error),
    );
  }
  services.emit('activity.changed', {
    workspace_id: workspace.id,
    authority,
    source_id: sourceId,
  });
  return result;
}

async function loadWorkspaceSubagents(
  services: HarnessServices,
  workspaceId: string,
  parentSessionId: string | null,
): Promise<import('../../subagent/types.js').SubagentSnapshot[]> {
  if (!parentSessionId) return [];
  const pages = await Promise.all(
    [parentSessionId].map(async (parentId) => {
      const items: import('../../subagent/types.js').SubagentSnapshot[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await services.subagents.list(
          workspaceId,
          parentId,
          { limit: 100, ...(cursor ? { cursor } : {}) },
        );
        items.push(...page.items);
        const next = page.next_cursor;
        if (!next) break;
        if (seenCursors.has(next)) {
          throw new Error('sub-agent pagination repeated a cursor');
        }
        seenCursors.add(next);
        cursor = next;
      } while (cursor);
      return items;
    }),
  );
  return pages.flat();
}

async function loadDigestActivity(
  services: HarnessServices,
  workspaceId: string,
  diagnostics: ActivityProjectionDiagnostic[],
): Promise<SemanticActivityWorkUnitV1[]> {
  const report = async (error: unknown): Promise<void> => {
    const writer = await services.pickLog(workspaceId).catch(() => null);
    await logErrorBestEffort(writer, {
      kind: 'source', workspaceId, fields: { source_id: 'content-digest' },
    }, error);
  };
  try {
    const outcome = await runWithTimeout(async () => {
      try {
        return await services.contentDigestActivityFor(workspaceId).list(workspaceId);
      } catch (error) {
        // The read may reject after the deadline. Keep observing and logging it.
        await report(error);
        throw error;
      }
    }, resolveActivitySourceTimeoutMs());
    if (outcome.kind === 'value') return outcome.value;
    diagnostics.push({ authority: 'content-digest', reason: 'source_unavailable' });
    await report(new Error('Content Digest Activity source timed out'));
  } catch {
    diagnostics.push({ authority: 'content-digest', reason: 'source_failed' });
  }
  return [];
}

async function loadPluginActivity(
  services: HarnessServices,
  workspaceId: string,
  limit: number,
): Promise<{
  units: SemanticActivityWorkUnitV1[];
  diagnostics: ActivityProjectionDiagnostic[];
}> {
  const bridge = services.pluginHostFor(workspaceId);
  if (!bridge) return { units: [], diagnostics: [] };
  return bridge.requestActivitySource(workspaceId, limit);
}

async function logSourceFailure(
  services: HarnessServices,
  workspaceId: string,
  authority: string,
  error: unknown,
): Promise<void> {
  const logger = await services.pickLog(workspaceId).catch(() => null);
  await logger?.write({
    level: 'error',
    source: 'harness',
    event: 'activity.source_failed',
    message: error instanceof Error ? error.message : String(error),
    fields: { workspace_id: workspaceId, authority },
  }).catch(() => undefined);
}

function normalizedLimit(value: unknown): number {
  if (value === undefined) return activityHistoryPolicy().limit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw RequestError.invalidParams({
      field: 'limit',
      reason: 'must be a positive integer',
    });
  }
  return Math.min(activityHistoryPolicy().limit, value);
}

function requireString(
  params: Record<string, unknown>,
  field: string,
): string {
  const value = params[field];
  if (typeof value !== 'string' || !value) {
    throw RequestError.invalidParams({ field, reason: 'required string' });
  }
  return value;
}
