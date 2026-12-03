import {
  sanitizeActivityFailure,
  type PluginManifest,
  type SystemPromptSectionContext,
  type ToolDefinition,
} from '@a5/sdk';
import {
  defineActivitySource,
  defineWorkspaceWikiManualRun,
  defineWorkspaceWikiCommand,
  pluginLog,
  defineWorkspaceWikiStatus,
} from '@a5/sdk/runtime';
import type { SemanticActivityWorkUnitV1 } from '@a5/sdk';
import {
  getWikiRuntimeStatus,
  startWikiMaintenance,
  WIKI_MAINTENANCE_PERMISSIONS,
} from './maintenance.js';
import { updateWikiHook, reconcileWikiAfterAutodreamHook } from './hooks.js';
import { captureCurrentForegroundSnapshot } from './conversation.js';
import { safeWikiRoot, workspaceRoot } from './paths.js';
import { loadCurrent } from './store.js';
import {
  buildWikiSystemPromptSectionResult,
  WIKI_CONTRIBUTION_TOKEN_LIMIT,
  WIKI_PAGE_INDEX_TOKEN_LIMIT,
  WIKI_PLUGIN_DESCRIPTION,
  WIKI_TAG_VOCABULARY_TOKEN_LIMIT,
  type WikiPromptPage,
} from './prompts.js';
import { serializeWikiLogError } from './diagnostics.js';
import {
  workspaceWikiSourceCatalog,
  workspaceWikiSourceSearch,
  workspaceWikiSourceRead,
} from './source-tools.js';
import {
  workspaceWikiPageList,
  workspaceWikiTagList,
  workspaceWikiPageRead,
  workspaceWikiHistoryList,
  workspaceWikiHistoryDiff,
  workspaceWikiRestore,
  workspaceWikiPageEdit,
  workspaceWikiPageUpsert,
  workspaceWikiPageArchive,
  workspaceWikiFinish,
} from './page-tools.js';
import { handleWorkspaceWikiCommand } from './commands.js';
import { activeWikiRunIds } from './runtime-state.js';

const PLUGIN_NAME = 'workspace-wiki';

async function wikiSystemPromptSection(
  ctx: SystemPromptSectionContext,
): Promise<string> {
  const root = await workspaceRoot(ctx.workspace_id);
  if (!root) return buildWikiSystemPromptSectionResult([], ctx.workspace_id).content;
  try {
    const { manifest } = await loadCurrent(await safeWikiRoot(root));
    const pages: WikiPromptPage[] = (manifest?.pages ?? [])
      .filter((page) => !page.archived_at)
      .map((page) => ({
        id: page.id,
        title: page.title,
        summary: page.summary,
        tags: page.tags,
        updated_at: page.updated_at,
      }));
    const result = buildWikiSystemPromptSectionResult(pages, ctx.workspace_id);
    if (result.tagVocabularyTruncated) {
      pluginLog(
        'warn',
        'workspace_wiki.system_prompt_tag_vocabulary_truncated',
        `Workspace Wiki tag vocabulary exceeded ${WIKI_TAG_VOCABULARY_TOKEN_LIMIT} estimated tokens`,
        {
          workspace_id: ctx.workspace_id,
          cap_tokens: WIKI_TAG_VOCABULARY_TOKEN_LIMIT,
        },
      );
    }
    if (result.pageIndexTruncated) {
      pluginLog(
        'warn',
        'workspace_wiki.system_prompt_page_index_truncated',
        `Workspace Wiki page index exceeded ${WIKI_PAGE_INDEX_TOKEN_LIMIT} estimated tokens`,
        {
          workspace_id: ctx.workspace_id,
          cap_tokens: WIKI_PAGE_INDEX_TOKEN_LIMIT,
        },
      );
    }
    if (result.truncated) {
      pluginLog(
        'warn',
        'workspace_wiki.system_prompt_contribution_truncated',
        `Workspace Wiki system-prompt contribution exceeded ${WIKI_CONTRIBUTION_TOKEN_LIMIT} estimated tokens`,
        {
          workspace_id: ctx.workspace_id,
          cap_tokens: WIKI_CONTRIBUTION_TOKEN_LIMIT,
        },
      );
    }
    return result.content;
  } catch (error) {
    // A damaged/unavailable index must not remove the model's stable Wiki
    // usage contract from the prompt. The read tools will surface the concrete
    // storage error if the model later tries to use the Wiki.
    pluginLog('warn', 'workspace_wiki.prompt_index_failed', 'Failed to build Wiki prompt index', {
      workspace_id: ctx.workspace_id,
      scope: 'workspace_wiki.system_prompt.index',
      error: serializeWikiLogError(error),
    });
    return buildWikiSystemPromptSectionResult([], ctx.workspace_id).content;
  }
}

defineWorkspaceWikiManualRun(async (input) => {
  if (!input.request_id) return { status: 'rejected', reason: 'missing_request_id' };
  const root = input.session_id ? await workspaceRoot(input.workspace_id) : null;
  const foreground = root && input.session_id
    ? await captureCurrentForegroundSnapshot({ workspaceRoot: root, workspaceId: input.workspace_id, sessionId: input.session_id })
    : null;
  const result = await startWikiMaintenance({
    request_key: `${input.workspace_id}:manual:${input.request_id}`,
    trigger: 'manual', workspace_id: input.workspace_id,
    ...(input.session_id ? { session_id: input.session_id } : {}),
    ...(foreground ? {
      conversation_version: foreground.conversationVersion,
      prefix_message_count: foreground.cachePrefixMessageCount,
      prefix_last_message_hash: foreground.lastMessageHash,
    } : {}),
    requested_at: new Date().toISOString(),
  });
  return { status: result === 'already_running' ? 'already_queued' : 'running' };
});

defineWorkspaceWikiStatus(getWikiRuntimeStatus);
defineWorkspaceWikiCommand(handleWorkspaceWikiCommand);
defineActivitySource(async ({ workspace_id }, signal) => {
  const status = await handleWorkspaceWikiCommand(
    {
      workspace_id,
      command: { kind: 'read_snapshot', view: 'status' },
    },
    signal,
  );
  const activeJobIds = activeWikiRunIds(workspace_id);
  const attempt = isRecord(status['last_attempt'])
    ? status['last_attempt']
    : isRecord(status['last_success'])
      ? status['last_success']
      : null;
  if (activeJobIds.length > 0) {
    return activeJobIds.map((jobId) => projectWikiActivityUnit(workspace_id, {
      job_id: jobId,
      status: 'running',
      can_open: false,
    }));
  }
  if (!attempt || typeof attempt['job_id'] !== 'string') return [];
  const state = attempt['status'];
  if (
    state !== 'published' &&
    state !== 'no_change' &&
    state !== 'failed' &&
    state !== 'interrupted'
  ) {
    return [];
  }
  const changedPageIds = Array.isArray(attempt['changed_page_ids'])
    ? attempt['changed_page_ids'].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
    : [];
  return [projectWikiActivityUnit(workspace_id, {
    job_id: attempt['job_id'],
    status: state,
    ...(typeof attempt['started_at'] === 'string'
      ? { started_at: attempt['started_at'] }
      : {}),
    ...(typeof attempt['completed_at'] === 'string'
      ? { completed_at: attempt['completed_at'] }
      : {}),
    ...(typeof attempt['error'] === 'string'
      ? { error: attempt['error'] }
      : {}),
    can_open: status['available'] === true,
    revision:
      typeof attempt['source_commit'] === 'string'
        ? attempt['source_commit']
        : undefined,
    changed_page_count: changedPageIds.length,
    page_ids: changedPageIds,
  })];
});

export function projectWikiActivityUnit(
  workspaceId: string,
  input: {
    job_id: string;
    status: 'running' | 'published' | 'no_change' | 'failed' | 'interrupted';
    started_at?: string;
    completed_at?: string;
    error?: string;
    can_open: boolean;
    revision?: string;
    changed_page_count?: number;
    page_ids?: string[];
  },
): SemanticActivityWorkUnitV1 {
  const state = input.status === 'published' || input.status === 'no_change'
    ? 'completed'
    : input.status;
  const targetPageIds = input.page_ids?.slice(0, 100);
  const summary =
    input.status === 'published'
      ? input.changed_page_count === undefined
        ? 'Published the latest Workspace Wiki update.'
        : `Published the latest Workspace Wiki update across ${input.changed_page_count} changed page${input.changed_page_count === 1 ? '' : 's'}.`
      : input.status === 'no_change'
        ? 'The current Wiki remains valid; no update was needed.'
        : input.status === 'running'
          ? 'Reviewing recent workspace changes and the current Wiki.'
          : input.status === 'interrupted'
            ? 'The Wiki review was interrupted before it could finish.'
            : sanitizeActivityFailure(
                input.error,
                'The Workspace Wiki could not be updated.',
              );
  return {
    schema_version: 1,
    workspace_id: workspaceId,
    identity: { authority: 'rfc0036', id: input.job_id },
    kind: 'wiki_update',
    display: {
      title: { code: input.status === 'running' ? 'activity.wikiChecking' :
        input.status === 'published' ? 'activity.wikiUpdated' : 'activity.wikiChecked' },
      ...(input.status !== 'failed' ? {
        summary: { code: input.status === 'published' && input.changed_page_count !== undefined
          ? 'activity.wikiPublishedPages' : `activity.wiki.${input.status}`,
          ...(input.status === 'published' && input.changed_page_count !== undefined ? { params: { count: input.changed_page_count } } : {}) },
        ...(input.status === 'published' || input.status === 'no_change' ? {
          outcome: { code: input.status === 'published' && input.changed_page_count !== undefined
            ? 'activity.wikiPublishedPages' : `activity.wiki.${input.status}`,
            ...(input.status === 'published' && input.changed_page_count !== undefined ? { params: { count: input.changed_page_count } } : {}) },
        } : {}),
      } : {}),
    },
    title:
      input.status === 'running'
        ? 'Checking Workspace Wiki'
        : input.status === 'published'
          ? 'Updated Workspace Wiki'
          : 'Checked Workspace Wiki',
    summary,
    state,
    ...(input.status === 'published' || input.status === 'no_change'
      ? { outcome: { code: input.status, summary } }
      : {}),
    ...(input.started_at ? { started_at: input.started_at } : {}),
    ...(input.completed_at ? { finished_at: input.completed_at } : {}),
    ...(input.can_open && (input.revision || targetPageIds?.length)
      ? {
          target: {
            kind: 'wiki',
            ...(input.revision ? { revision: input.revision } : {}),
            ...(targetPageIds?.length
              ? { page_ids: targetPageIds }
              : {}),
          },
        }
      : {}),
    durability: input.status === 'running' ? 'live_only' : 'source_durable',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export default async function register(): Promise<PluginManifest> {
  const workspaceId = process.env['A5_WORKSPACE_ID'];
  if (workspaceId) {
    const root = await workspaceRoot(workspaceId);
    if (root) {
      const { ensureGitWikiStorage } = await import('./git-store.js');
      await ensureGitWikiStorage({ workspaceRoot: root, workspaceId });
    }
  }
  return {
    name: PLUGIN_NAME,
    version: '0.1.0',
    sdk_version: '^0.1.0',
    description: WIKI_PLUGIN_DESCRIPTION,
    hooks: [updateWikiHook, reconcileWikiAfterAutodreamHook],
    tools: [
      workspaceWikiSourceCatalog,
      workspaceWikiSourceSearch,
      workspaceWikiSourceRead,
      workspaceWikiPageList,
      workspaceWikiTagList,
      workspaceWikiPageRead,
      workspaceWikiHistoryList,
      workspaceWikiHistoryDiff,
      workspaceWikiRestore,
      workspaceWikiPageEdit,
      workspaceWikiPageUpsert,
      workspaceWikiPageArchive,
      workspaceWikiFinish,
    ] as ToolDefinition[],
    system_prompt_section: {
      content: wikiSystemPromptSection,
      refresh_on: 'session_start',
    },
    autonomous_permission_ceiling: WIKI_MAINTENANCE_PERMISSIONS,
  };
}

export {
  buildWikiExtractionInstruction,
  buildWikiReconcileInstruction,
  buildWikiSystemPromptSectionResult,
} from './prompts.js';
export { startWikiMaintenance, getWikiRuntimeStatus } from './maintenance.js';
export type {
  WorkspaceWikiPage,
  WorkspaceWikiJob,
  WorkspaceWikiManifest,
  WikiCitation,
} from './schemas.js';
