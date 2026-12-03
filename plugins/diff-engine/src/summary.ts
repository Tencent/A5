import type { AciContextNode, AciNode, LLMMessage } from '@a5/sdk';
import { isSummaryStale } from '@a5/sdk';
import { ipcRequest, pluginLog, spawnAutonomous } from '@a5/sdk/runtime';
import { buildAutonomousSummaryPrompt } from './prompts.js';
import { diffEngineConfigFor } from './config.js';
import { DIFF_ENGINE_AUTONOMOUS_PERMISSIONS } from './permissions.js';

const MAX_SUMMARY_CHARS = 1_000;

const queues = new Map<string, Promise<SummaryRefreshResult>>();
let loggedMissingLlm = false;

export interface SummaryRefreshTask {
  workspaceId: string;
  eventKind: 'created' | 'changed';
  node: AciContextNode;
  before: Partial<AciNode>;
  after: Partial<AciNode>;
}

export interface SummaryRefreshResult {
  task: SummaryRefreshTask;
  refreshed: boolean;
  node?: AciContextNode;
}

export interface SummaryRefreshPlan {
  refresh: boolean;
  skipReason?: 'cooldown';
  latest?: AciContextNode;
  cooldownMs?: number;
}

export function enqueueSummaryRefresh(
  task: SummaryRefreshTask,
): Promise<SummaryRefreshResult> {
  const key = `${task.workspaceId}\0${task.node.source}\0${task.node.id}`;
  const previous = queues.get(key)?.catch(() => undefined) ?? Promise.resolve();
  const job = previous
    .then(async () => {
      try {
        return await refreshSummary(task);
      } catch (err) {
        pluginLog(
          'warn',
          'diff-engine.summary_fill.failed',
          'summary refresh failed',
          {
            node_id: task.node.id,
            path: task.node.path,
            source: task.node.source,
            error: errorMessage(err),
          },
        );
        return { task, refreshed: false };
      }
    })
    .finally(() => {
      if (queues.get(key) === job) queues.delete(key);
    });
  queues.set(key, job);
  return job;
}

async function refreshSummary(
  task: SummaryRefreshTask,
): Promise<SummaryRefreshResult> {
  const plan = await planSummaryRefresh(task);
  if (!plan.refresh) {
    if (plan.skipReason === 'cooldown' && plan.latest) {
      // No stale flag to set — derived staleness already reflects
      // that `updated_at` is newer than the last summary write.
      pluginLog(
        'debug',
        'diff-engine.summary_fill.cooldown_skipped',
        'summary refresh skipped by cooldown',
        {
          node_id: plan.latest.id,
          path: plan.latest.path,
          source: plan.latest.source,
          summary_updated_at: plan.latest.summary_updated_at,
          cooldown_ms: plan.cooldownMs,
        },
      );
    }
    return { task, refreshed: false };
  }

  const node = task.node;

  const prompt: LLMMessage[] = [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: buildAutonomousSummaryPrompt(task),
        },
      ],
    },
  ];

  let summary: string;
  try {
    const handle = await spawnAutonomous({
      workspace_id: task.workspaceId,
      initial_messages: prompt,
      permissions: DIFF_ENGINE_AUTONOMOUS_PERMISSIONS,
      reason: 'diff-engine.summary_fill',
    });
    const result = await handle.wait();
    summary = result.final_text?.trim() ?? '';
  } catch (err) {
    const error = errorMessage(err);
    if (error === 'spawnAutonomous: no llm config') {
      if (!loggedMissingLlm) {
        loggedMissingLlm = true;
        pluginLog(
          'warn',
          'diff-engine.summary_fill.no_llm_config',
          'summary refresh skipped: no llm config',
          { source: node.source },
        );
      }
      return { task, refreshed: false };
    }
    pluginLog(
      'warn',
      'diff-engine.summary_fill.llm_failed',
      'summary refresh agent failed',
      {
        node_id: node.id,
        path: node.path,
        source: node.source,
        error,
      },
    );
    return { task, refreshed: false };
  }

  if (!summary) {
    pluginLog(
      'warn',
      'diff-engine.summary_fill.empty_response',
      'summary refresh agent returned empty text',
      { node_id: node.id, path: node.path, source: node.source },
    );
    return { task, refreshed: false };
  }

  const latest = await ipcRequest('main/get_aci_node', {
    workspace_id: task.workspaceId,
    id: node.id,
  });
  if (!latest || latest.tombstoned_at) return { task, refreshed: false };

  if (hasNewerFreshSummary(latest, node)) return { task, refreshed: false };

  const summaryUpdatedAt = new Date().toISOString();
  const nextSummary = clampSummary(summary);
  const result = await ipcRequest('main/patch_aci_node', {
    workspace_id: task.workspaceId,
    id: node.id,
    fields: {
      summary: nextSummary,
      summary_updated_at: summaryUpdatedAt,
    },
  });

  if (result.ok !== true) {
    pluginLog(
      'warn',
      'diff-engine.summary_fill.patch_failed',
      'summary refresh patch failed',
      { node_id: node.id, path: node.path, source: node.source },
    );
    return { task, refreshed: false };
  }

  pluginLog(
    'info',
    'diff-engine.summary_fill.updated',
    `updated summary for ${node.path}`,
    {
      node_id: node.id,
      path: node.path,
      source: node.source,
      summary_updated_at: summaryUpdatedAt,
    },
  );

  const refreshedNode =
    (await ipcRequest('main/get_aci_node', {
      workspace_id: task.workspaceId,
      id: node.id,
    }).catch(() => null)) ?? {
      ...latest,
      summary: nextSummary,
      summary_updated_at: summaryUpdatedAt,
    };

  return { task, refreshed: true, node: refreshedNode };
}

export async function planSummaryRefresh(
  task: SummaryRefreshTask,
): Promise<SummaryRefreshPlan> {
  const node = task.node;
  if (node.tombstoned_at) return { refresh: false };
  if (
    task.eventKind === 'created' &&
    hasSummary(node.summary) &&
    !isSummaryStale(node)
  ) {
    return { refresh: false };
  }

  const latest = await ipcRequest('main/get_aci_node', {
    workspace_id: task.workspaceId,
    id: node.id,
  });
  if (!latest || latest.tombstoned_at) {
    return { refresh: false, latest: latest ?? undefined };
  }
  if (hasNewerFreshSummary(latest, node)) {
    return { refresh: false, latest };
  }

  const cooldownMs = await summaryCooldownMsFor(task.workspaceId);
  if (isWithinSummaryCooldown(latest, cooldownMs)) {
    return { refresh: false, skipReason: 'cooldown', latest, cooldownMs };
  }

  return { refresh: true, latest, cooldownMs };
}

async function summaryCooldownMsFor(workspaceId: string): Promise<number> {
  const config = await diffEngineConfigFor(workspaceId);
  return config.summary_cooldown_ms;
}

function isWithinSummaryCooldown(
  node: AciContextNode,
  cooldownMs: number,
): boolean {
  if (cooldownMs <= 0) return false;
  if (!hasSummary(node.summary)) return false;
  if (!node.summary_updated_at) return false;
  const updatedAtMs = Date.parse(node.summary_updated_at);
  if (!Number.isFinite(updatedAtMs)) return false;
  return Date.now() - updatedAtMs < cooldownMs;
}

function hasNewerFreshSummary(
  latest: AciContextNode,
  taskNode: AciContextNode,
): boolean {
  if (!hasSummary(latest.summary) || isSummaryStale(latest)) return false;
  return (
    latest.updated_at !== taskNode.updated_at ||
    (latest.summary ?? '') !== (taskNode.summary ?? '')
  );
}

function hasSummary(summary: string | undefined): boolean {
  return summary !== undefined && summary.trim() !== '';
}

function clampSummary(summary: string): string {
  const trimmed = summary.trim();
  return trimmed.length > MAX_SUMMARY_CHARS
    ? trimmed.slice(0, MAX_SUMMARY_CHARS).trimEnd()
    : trimmed;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(err);
}
