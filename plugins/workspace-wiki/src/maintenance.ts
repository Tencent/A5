import { randomUUID } from 'node:crypto';
import {
  A5ErrorCode,
  type A5Error,
  type PermissionRule,
} from '@a5/sdk';
import type { WorkspaceWikiStatusResult } from '@a5/sdk/runtime';
import {
  notifyWorkspaceWiki,
  pluginLog,
  runWithPlugin,
  spawnAutonomous,
} from '@a5/sdk/runtime';
import { readCurrentForegroundSnapshot, readForegroundSnapshot } from './conversation.js';
import { handleWorkspaceWikiCommand } from './commands.js';
import { envInt } from './env.js';
import {
  changedPageIdsForGitWikiVersion,
  ensureGitWikiStorage,
} from './git-store.js';
import { requireWorkspaceRoot, safeWikiRoot } from './paths.js';
import { wikiPublicationStatus } from './publication.js';
import {
  activeWikiRunIds,
  clearActiveWikiRun,
  setActiveWikiRun,
  wikiRunReason,
} from './runtime-state.js';
import type {
  WikiForegroundSnapshot,
  WikiRunSummary,
  WorkspaceWikiJob,
} from './schemas.js';
import {
  discardStaging,
  loadRun,
  preserveStaging,
  recordRun,
  startStaging,
} from './store.js';
import {
  buildWikiExtractionInstruction,
  buildWikiReconcileInstruction,
} from './prompts.js';
import {
  safeWikiLog,
  serializeWikiLogError,
  toWikiLogError,
} from './diagnostics.js';

const WIKI_RUN_TIMEOUT_MS = envInt('A5_WIKI_RUN_TIMEOUT_MS', 900_000);
const runningKeys = new Set<string>();
const NORMAL_AUTONOMOUS_STOP_REASONS = new Set([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
]);

function autonomousFailure(result: { stop_reason: string }): Error | null {
  if (NORMAL_AUTONOMOUS_STOP_REASONS.has(result.stop_reason)) {
    return null;
  }
  const stopReason = result.stop_reason;
  const structured: A5Error = {
    code: A5ErrorCode.HARNESS_INTERNAL,
    source: 'harness',
    retryable: false,
    message: `autonomous run failed: ${stopReason}`,
    details: { stop_reason: stopReason },
  };
  return new Error(structured.message, { cause: structured });
}

export const WIKI_MAINTENANCE_PERMISSIONS: PermissionRule[] = [
  { effect: 'allow', pattern: 'workspace_wiki_source_catalog' },
  { effect: 'allow', pattern: 'workspace_wiki_source_search' },
  { effect: 'allow', pattern: 'workspace_wiki_source_read' },
  { effect: 'allow', pattern: 'workspace_wiki_page_list' },
  { effect: 'allow', pattern: 'workspace_wiki_tag_list' },
  { effect: 'allow', pattern: 'workspace_wiki_page_read' },
  { effect: 'allow', pattern: 'workspace_wiki_page_edit' },
  { effect: 'allow', pattern: 'workspace_wiki_page_upsert' },
  { effect: 'allow', pattern: 'workspace_wiki_page_archive' },
  { effect: 'allow', pattern: 'workspace_wiki_finish' },
];

export async function getWikiRuntimeStatus(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceWikiStatusResult> {
  signal?.throwIfAborted();
  const workspaceRoot = await requireWorkspaceRoot(workspaceId);
  await ensureGitWikiStorage({ workspaceRoot, workspaceId, signal });
  const publication = wikiPublicationStatus(workspaceRoot);
  const activeJobIds = activeWikiRunIds(workspaceId);
  return {
    queue_length: publication.queueLength,
    in_flight: publication.inFlight || activeJobIds.length > 0,
    ...(activeJobIds.length === 1
      ? { in_flight_job_id: activeJobIds[0] }
      : {}),
  };
}

export async function startWikiMaintenance(
  input: Omit<WorkspaceWikiJob, 'id'> & { id?: string },
): Promise<'started' | 'already_running'> {
  const job: WorkspaceWikiJob = {
    ...input,
    id: input.id ?? `wiki-${randomUUID()}`,
  };
  return scheduleWikiRun(job);
}

function scheduleWikiRun(job: WorkspaceWikiJob): 'started' | 'already_running' {
  if (runningKeys.has(job.request_key)) return 'already_running';
  runningKeys.add(job.request_key);
  void runMaintenance(job).catch((error) => {
    safeWikiLog('error', 'workspace_wiki.job.unhandled_failure', 'Wiki maintenance failed outside its Agent run', {
      workspace_id: job.workspace_id,
      job_id: job.id,
      scope: 'workspace_wiki.maintenance.schedule',
      error: serializeWikiLogError(error),
    });
  }).finally(() => {
    runningKeys.delete(job.request_key);
  });
  return 'started';
}

async function foregroundFor(
  workspaceRoot: string,
  job: WorkspaceWikiJob,
): Promise<WikiForegroundSnapshot | undefined> {
  if (job.trigger === 'turn') {
    if (
      !job.session_id
      || !job.turn_id
      || job.conversation_version === undefined
      || job.prefix_message_count === undefined
      || !job.prefix_last_message_hash
    ) {
      throw new Error('source_snapshot_unavailable');
    }
    const snapshot = await readForegroundSnapshot({
      workspaceRoot,
      workspaceId: job.workspace_id,
      sessionId: job.session_id,
      turnId: job.turn_id,
      conversationVersion: job.conversation_version,
      prefixMessageCount: job.prefix_message_count,
      lastMessageHash: job.prefix_last_message_hash,
    });
    if (!snapshot) throw new Error('source_snapshot_unavailable');
    return snapshot;
  }
  if (
    job.trigger === 'manual'
    && job.session_id
    && job.conversation_version !== undefined
    && job.prefix_message_count !== undefined
    && job.prefix_last_message_hash
  ) {
    return (await readCurrentForegroundSnapshot({
      workspaceRoot,
      workspaceId: job.workspace_id,
      sessionId: job.session_id,
      conversationVersion: job.conversation_version,
      prefixMessageCount: job.prefix_message_count,
      lastMessageHash: job.prefix_last_message_hash,
    })) ?? undefined;
  }
  return undefined;
}

async function runMaintenance(
  job: WorkspaceWikiJob,
): Promise<WikiRunSummary> {
  const workspaceRoot = await requireWorkspaceRoot(job.workspace_id);
  const startedAt = new Date().toISOString();
  let staging: string | undefined;
  let summary: WikiRunSummary;
  try {
    const foreground = await foregroundFor(workspaceRoot, job);
    const started = await startStaging({ workspaceRoot, job, actor: 'maintenance' });
    staging = started.staging;
    setActiveWikiRun({
      workspaceRoot,
      workspaceId: job.workspace_id,
      staging,
      job,
      ...(foreground ? { foreground } : {}),
    });
    notifyWorkspaceWiki({ kind: 'run_started', workspace_id: job.workspace_id, job_id: job.id });
    pluginLog('info', 'workspace_wiki.job.started', 'Wiki maintenance Agent joined the shared editing worktree', {
      workspace_id: job.workspace_id,
      job_id: job.id,
      trigger: job.trigger,
    });

    // Manual Update publishes saved user intent before model reconciliation.
    // The Agent may then make another release or choose no_change; neither
    // decision can skip publication of the saved local snapshot.
    let savedSourceCommit: string | undefined;
    if (job.trigger === 'manual') {
      const applied = await handleWorkspaceWikiCommand({
        workspace_id: job.workspace_id,
        command: { kind: 'apply_local_changes' },
      });
      if (applied['status'] === 'published' && typeof applied['published_revision'] === 'string') {
        savedSourceCommit = applied['published_revision'];
      }
    }

    const task = (job.trigger === 'turn'
      ? buildWikiExtractionInstruction(job.workspace_id)
      : buildWikiReconcileInstruction(job.workspace_id));
    const handle = await runWithPlugin('workspace-wiki', () => spawnAutonomous({
      workspace_id: job.workspace_id,
      initial_messages: foreground
        ? [...foreground.messages, { role: 'user', content: task }]
        : [{ role: 'user', content: task }],
      permissions: WIKI_MAINTENANCE_PERMISSIONS,
      subagent_delegation: {
        permission_ceiling: WIKI_MAINTENANCE_PERMISSIONS,
      },
      ...(foreground ? {
        inherit_system_prompt_from_session_id: foreground.sessionId,
        cache_prefix_message_count: foreground.cachePrefixMessageCount,
      } : {}),
      reason: wikiRunReason(job),
      execution_timeout_ms: WIKI_RUN_TIMEOUT_MS,
    }));
    const autonomous = await handle.wait();
    const autonomousError = autonomousFailure(autonomous);
    if (autonomousError) throw autonomousError;

    const run = await loadRun(staging, job.id);
    if (!run.finish) throw new Error('no_finish');
    const sourceCommit = run.source_commit ?? savedSourceCommit;
    const published = run.finish === 'publish' || savedSourceCommit !== undefined;
    summary = {
      job_id: job.id,
      trigger: job.trigger,
      ...(job.session_id ? { session_id: job.session_id } : {}),
      ...(job.turn_id ? { turn_id: job.turn_id } : {}),
      ...(job.autodream_run_id ? { autodream_run_id: job.autodream_run_id } : {}),
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      status: published ? 'published' : 'no_change',
      ...(sourceCommit ? { source_commit: sourceCommit } : {}),
      ...(published && sourceCommit
        ? {
            changed_page_ids: await changedPageIdsForGitWikiVersion({
              workspaceRoot,
              workspaceId: job.workspace_id,
              sourceCommit,
            }),
          }
        : {}),
    };
  } catch (error) {
    const interruptionReason = error instanceof Error &&
      error.message.startsWith('autonomous run cancelled: ')
      ? error.message.slice('autonomous run cancelled: '.length)
      : null;
    if (interruptionReason !== null) {
      summary = {
        job_id: job.id,
        trigger: job.trigger,
        ...(job.session_id ? { session_id: job.session_id } : {}),
        ...(job.turn_id ? { turn_id: job.turn_id } : {}),
        ...(job.autodream_run_id ? { autodream_run_id: job.autodream_run_id } : {}),
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        status: 'interrupted',
        error: interruptionReason,
      };
      safeWikiLog(
        'info',
        'workspace_wiki.job.interrupted',
        'Wiki maintenance Agent was interrupted',
        {
          workspace_id: job.workspace_id,
          job_id: job.id,
          trigger: job.trigger,
          reason: interruptionReason,
          scope: 'workspace_wiki.maintenance',
        },
      );
    } else {
      const structuredError = toWikiLogError(error, 'workspace_wiki.maintenance');
      summary = {
        job_id: job.id,
        trigger: job.trigger,
        ...(job.session_id ? { session_id: job.session_id } : {}),
        ...(job.turn_id ? { turn_id: job.turn_id } : {}),
        ...(job.autodream_run_id ? { autodream_run_id: job.autodream_run_id } : {}),
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        status: 'failed',
        error: structuredError.message,
        error_code: structuredError.code,
        error_retryable: structuredError.retryable,
      };
      safeWikiLog(
        'warn',
        'workspace_wiki.job.failed',
        'Wiki maintenance Agent failed',
        {
          workspace_id: job.workspace_id,
          job_id: job.id,
          trigger: job.trigger,
          scope: 'workspace_wiki.maintenance',
        },
        structuredError,
      );
    }
  } finally {
    clearActiveWikiRun(job.workspace_id, job.id);
  }

  if (staging) {
    if (summary.status === 'published' || summary.status === 'no_change') {
      await discardStaging(workspaceRoot, job.id);
    } else {
      await preserveStaging(workspaceRoot, job.id, summary.error ?? 'maintenance_failed');
    }
  }
  const root = await safeWikiRoot(workspaceRoot);
  await recordRun(root, summary);
  notifyWorkspaceWiki({
    kind: 'run_completed',
    workspace_id: job.workspace_id,
    job_id: job.id,
    status: summary.status === 'published' || summary.status === 'no_change'
      ? summary.status
      : summary.status === 'interrupted'
        ? 'interrupted'
        : 'failed',
  });
  if (summary.status === 'published' && summary.source_commit) {
    notifyWorkspaceWiki({
      kind: 'source_published',
      workspace_id: job.workspace_id,
      source_commit: summary.source_commit,
    });
  }
  pluginLog(
    summary.status === 'failed' ? 'warn' : 'info',
    'workspace_wiki.job.completed',
    'Wiki maintenance Agent completed',
    {
      workspace_id: job.workspace_id,
      job_id: job.id,
      status: summary.status,
      ...(summary.source_commit ? { source_commit: summary.source_commit } : {}),
      ...(summary.error ? { error: summary.error } : {}),
    },
  );
  return summary;
}
