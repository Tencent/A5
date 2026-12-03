import { randomUUID } from 'node:crypto';
import { getSessionMeta, notifyWorkspaceWiki, pluginLog } from '@a5/sdk/runtime';
import { defineWikiTool as defineTool } from './tool.js';
import type { ToolCallContext } from '@a5/sdk';
import {
  activeInteractiveWikiEdit,
  activeWikiRun,
  clearActiveInteractiveWikiEdit,
  setActiveInteractiveWikiEdit,
  type ActiveInteractiveWikiEdit,
  wikiRunReason,
} from './runtime-state.js';
import {
  archivePage,
  discardStaging,
  editPage,
  finishStaging,
  listPages,
  loadCurrent,
  pageIdFrom,
  preserveStaging,
  readPage,
  recordRun,
  repairInteractiveNavigation,
  startStaging,
  upsertPage,
  validateStaging,
  type WikiPageEditInput,
  type WikiPageEditResult,
  type WikiPageInput,
} from './store.js';
import type { WikiRunSummary, WorkspaceWikiJob, WorkspaceWikiPage } from './schemas.js';
import { assertPageId, ensureWikiRoot, requireWorkspaceRoot, safeWikiRoot } from './paths.js';
import {
  buildWikiInteractiveCitationCreationError,
  buildWikiInvalidListCursorError,
  WIKI_EDIT_BASE_UNAVAILABLE_ERROR,
  WIKI_HISTORY_DIFF_INTERACTIVE_ONLY_ERROR,
  WIKI_HISTORY_DIFF_TOOL_DESCRIPTION,
  WIKI_HISTORY_INTERACTIVE_ONLY_ERROR,
  WIKI_HISTORY_LIST_TOOL_DESCRIPTION,
  WIKI_INTERACTIVE_EDIT_REQUIRED_ERROR,
  WIKI_INTERACTIVE_EDIT_SESSION_ERROR,
  WIKI_MAINTENANCE_ABORT_ERROR,
  WIKI_MAINTENANCE_AGENT_ONLY_ERROR,
  WIKI_NO_ACTIVE_MAINTENANCE_RUN_ERROR,
  WIKI_PAGE_CITATIONS_DESCRIPTION,
  WIKI_PAGE_LINKS_DESCRIPTION,
  WIKI_PAGE_LIST_QUERY_DESCRIPTION,
  WIKI_PAGE_LIST_TOOL_DESCRIPTION,
  WIKI_PAGE_LIST_TAG_MODE_DESCRIPTION,
  WIKI_PAGE_LIST_TAGS_DESCRIPTION,
  WIKI_PAGE_ARCHIVE_TOOL_DESCRIPTION,
  WIKI_PAGE_EDIT_FIELD_DESCRIPTION,
  WIKI_PAGE_EDIT_METADATA_ADD_DESCRIPTION,
  WIKI_PAGE_EDIT_METADATA_DESCRIPTION,
  WIKI_PAGE_EDIT_METADATA_REMOVE_DESCRIPTION,
  WIKI_PAGE_EDIT_NEW_STRING_DESCRIPTION,
  WIKI_PAGE_EDIT_OLD_STRING_DESCRIPTION,
  WIKI_PAGE_EDIT_REPLACE_ALL_DESCRIPTION,
  WIKI_PAGE_EDIT_TOOL_DESCRIPTION,
  WIKI_PAGE_READ_TOOL_DESCRIPTION,
  WIKI_PAGE_PROVENANCE_REFS_DESCRIPTION,
  WIKI_PAGE_TAG_MODE_ERROR,
  WIKI_PAGE_TAGS_DESCRIPTION,
  WIKI_PAGE_UPSERT_EXPECTED_UPDATED_AT_DESCRIPTION,
  WIKI_PAGE_UPSERT_EXPECTED_UPDATED_AT_ERROR,
  WIKI_PAGE_UPSERT_COMPLETE_METADATA_ERROR,
  WIKI_PAGE_UPSERT_OPERATION_ERROR,
  WIKI_PAGE_UPSERT_UPDATE_ID_ERROR,
  WIKI_PAGE_UPSERT_TOOL_DESCRIPTION,
  WIKI_RESTORE_INTERACTIVE_ONLY_ERROR,
  WIKI_RESTORE_TOOL_DESCRIPTION,
  WIKI_SESSION_UNAVAILABLE_ERROR,
  WIKI_FINISH_TOOL_DESCRIPTION,
  WIKI_TAG_LIST_TOOL_DESCRIPTION,
  WIKI_TAG_LIST_INCLUDE_ARCHIVED_DESCRIPTION,
} from './prompts.js';
import { safeWikiLog, serializeWikiLogError } from './diagnostics.js';
import { onWikiPublicationComplete, onWikiPublicationRollback } from './publication.js';

const INTERACTIVE_VALIDATION_ATTEMPTS = 3;
const interactiveEditStarts = new Map<string, Promise<ActiveInteractiveWikiEdit>>();

async function requireRun(ctx: ToolCallContext) {
  const session = await getSessionMeta(ctx.workspace_id, ctx.session_id);
  const reason = session?.spawner?.reason;
  const jobId = reason?.slice(reason.lastIndexOf(':') + 1);
  const run = jobId ? activeWikiRun(ctx.workspace_id, jobId) : null;
  if (!run) throw new Error(WIKI_NO_ACTIVE_MAINTENANCE_RUN_ERROR);
  if (
    session?.id !== ctx.session_id ||
    session.type !== 'autonomous' ||
    session.spawner?.plugin !== 'workspace-wiki' ||
    session.spawner.reason !== wikiRunReason(run.job)
  ) {
    throw new Error(WIKI_MAINTENANCE_AGENT_ONLY_ERROR);
  }
  return run;
}

async function readablePages(ctx: ToolCallContext): Promise<WorkspaceWikiPage[]> {
  if (await sessionType(ctx) === 'interactive') {
    const edit = activeInteractiveWikiEdit(ctx.workspace_id, ctx.session_id);
    if (edit) return listPages(edit.staging, true);
    const workspace = await requireWorkspaceRoot(ctx.workspace_id);
    const { manifest } = await loadCurrent(await safeWikiRoot(workspace));
    return manifest?.pages ?? [];
  }
  const run = await requireRun(ctx);
  return listPages(run.staging, true);
}

async function requireInteractiveEdit(ctx: ToolCallContext) {
  if (await sessionType(ctx) !== 'interactive') {
    throw new Error(WIKI_INTERACTIVE_EDIT_SESSION_ERROR);
  }
  const edit = activeInteractiveWikiEdit(ctx.workspace_id, ctx.session_id);
  if (!edit) {
    throw new Error(WIKI_INTERACTIVE_EDIT_REQUIRED_ERROR);
  }
  return edit;
}

function interactiveEditKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

async function startInteractiveEdit(
  ctx: ToolCallContext,
): Promise<ActiveInteractiveWikiEdit> {
  const workspace = await requireWorkspaceRoot(ctx.workspace_id);
  const startedAt = new Date().toISOString();
  const job: WorkspaceWikiJob = {
    id: `interactive-${randomUUID()}`,
    request_key: `${ctx.workspace_id}:interactive:${ctx.session_id}:${ctx.tool_use_id}`,
    trigger: 'manual',
    workspace_id: ctx.workspace_id,
    session_id: ctx.session_id,
    requested_at: startedAt,
  };
  try {
    const started = await startStaging({
      workspaceRoot: workspace,
      job,
      actor: 'interactive_agent',
    });
    const { staging, run } = started;
    if (!run.base_published) throw new Error(WIKI_EDIT_BASE_UNAVAILABLE_ERROR);
    const edit: ActiveInteractiveWikiEdit = {
      workspaceRoot: workspace,
      workspaceId: ctx.workspace_id,
      sessionId: ctx.session_id,
      staging,
      job,
      baseSourceCommit: run.base_published,
    };
    setActiveInteractiveWikiEdit(edit);
    safeNotify({ kind: 'run_started', workspace_id: ctx.workspace_id, job_id: job.id });
    return edit;
  } catch (error) {
    const { abortGitWikiTransaction } = await import('./git-store.js');
    try {
      await abortGitWikiTransaction(workspace, job.id, 'interactive_begin_failed');
    } catch (cleanupError) {
      safePluginLog('error', 'workspace_wiki.interactive.begin_abort_failed', 'Failed to abort an incomplete interactive Wiki transaction', {
        workspace_id: ctx.workspace_id,
        session_id: ctx.session_id,
        job_id: job.id,
        scope: 'workspace_wiki.interactive.begin_abort',
        error: serializeWikiLogError(cleanupError),
      });
    }
    try {
      await discardStaging(workspace, job.id);
    } catch (cleanupError) {
      safePluginLog('error', 'workspace_wiki.interactive.begin_cleanup_failed', 'Failed to discard incomplete interactive Wiki staging', {
        workspace_id: ctx.workspace_id,
        session_id: ctx.session_id,
        job_id: job.id,
        scope: 'workspace_wiki.interactive.begin_cleanup',
        error: serializeWikiLogError(cleanupError),
      });
    }
    throw error;
  }
}

async function getOrStartInteractiveEdit(
  ctx: ToolCallContext,
): Promise<ActiveInteractiveWikiEdit> {
  const activeEdit = activeInteractiveWikiEdit(ctx.workspace_id, ctx.session_id);
  if (activeEdit) return activeEdit;

  const key = interactiveEditKey(ctx.workspace_id, ctx.session_id);
  const existingStart = interactiveEditStarts.get(key);
  if (existingStart) return existingStart;

  const start = startInteractiveEdit(ctx);
  interactiveEditStarts.set(key, start);
  try {
    return await start;
  } finally {
    if (interactiveEditStarts.get(key) === start) interactiveEditStarts.delete(key);
  }
}

async function sessionType(ctx: ToolCallContext): Promise<'interactive' | 'autonomous'> {
  const session = await getSessionMeta(ctx.workspace_id, ctx.session_id);
  if (
    session?.id !== ctx.session_id
    || session.workspace_id !== ctx.workspace_id
  ) {
    throw new Error(WIKI_SESSION_UNAVAILABLE_ERROR);
  }
  return session.type;
}

function safePluginLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  message: string,
  fields: Record<string, unknown>,
): void {
  safeWikiLog(level, event, message, fields);
}

function safeNotify(
  notification: Parameters<typeof notifyWorkspaceWiki>[0],
): void {
  try {
    notifyWorkspaceWiki(notification);
  } catch (error) {
    safePluginLog('warn', 'workspace_wiki.interactive.notification_failed', 'Failed to emit an interactive Wiki notification', {
      workspace_id: notification.workspace_id,
      scope: 'workspace_wiki.interactive.notification',
      error: serializeWikiLogError(error),
    });
  }
}

/** Release an interactive edit that outlived its model execution boundary. */
export async function abortActiveInteractiveWikiEdit(
  workspaceId: string,
  sessionId: string,
  reason: string,
): Promise<boolean> {
  const edit = activeInteractiveWikiEdit(workspaceId, sessionId);
  if (!edit) return false;
  try {
    await preserveStaging(edit.workspaceRoot, edit.job.id, reason);
  } catch (error) {
    safePluginLog('error', 'workspace_wiki.interactive.lifecycle_abort_failed', 'Failed to abort an unfinished interactive Wiki transaction', {
      workspace_id: workspaceId,
      session_id: sessionId,
      job_id: edit.job.id,
      reason,
      scope: 'workspace_wiki.interactive.lifecycle_abort',
      error: serializeWikiLogError(error),
    });
    throw error;
  }
  clearActiveInteractiveWikiEdit(workspaceId, sessionId, edit.job.id);
  return true;
}

export function wikiRunNotificationStatus(
  status: WikiRunSummary['status'],
): 'published' | 'no_change' | 'failed' {
  return status === 'published' || status === 'no_change' ? status : 'failed';
}

function notifyMutation(workspaceId: string, summary: WikiRunSummary): void {
  safeNotify({
    kind: 'run_completed',
    workspace_id: workspaceId,
    job_id: summary.job_id,
    status: wikiRunNotificationStatus(summary.status),
  });
  if (summary.status === 'published' && summary.source_commit) {
    safeNotify({
      kind: 'source_published',
      workspace_id: workspaceId,
      source_commit: summary.source_commit,
    });
  }
}

async function validateInteractiveStaging(
  staging: string,
  workspaceId: string,
  jobId: string,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= INTERACTIVE_VALIDATION_ATTEMPTS; attempt += 1) {
    try {
      await validateStaging(staging);
      if (attempt > 1) {
        safePluginLog('info', 'workspace_wiki.interactive.validation_recovered', 'Repaired interactive Wiki navigation before publishing', {
          workspace_id: workspaceId,
          job_id: jobId,
          attempts: attempt,
        });
      }
      return;
    } catch (error) {
      lastError = error;
      safePluginLog('warn', 'workspace_wiki.interactive.validation_failed', 'Interactive Wiki validation failed; applying the navigation repair rule', {
        workspace_id: workspaceId,
        job_id: jobId,
        attempt,
        max_attempts: INTERACTIVE_VALIDATION_ATTEMPTS,
        scope: 'workspace_wiki.interactive.validation',
        error: serializeWikiLogError(error),
      });
      if (attempt === INTERACTIVE_VALIDATION_ATTEMPTS) break;
      try {
        await repairInteractiveNavigation(staging);
      } catch (repairError) {
        safePluginLog('warn', 'workspace_wiki.interactive.repair_failed', 'Interactive Wiki navigation repair failed', {
          workspace_id: workspaceId,
          job_id: jobId,
          attempt,
          scope: 'workspace_wiki.interactive.navigation_repair',
          error: serializeWikiLogError(repairError),
        });
      }
    }
  }
  safePluginLog('error', 'workspace_wiki.interactive.validation_exhausted', 'Interactive Wiki edit rejected after repeated validation failures', {
    workspace_id: workspaceId,
    job_id: jobId,
    attempts: INTERACTIVE_VALIDATION_ATTEMPTS,
    scope: 'workspace_wiki.interactive.validation',
    error: serializeWikiLogError(lastError),
  });
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export const workspaceWikiHistoryList = defineTool<
  { cursor?: string; limit?: number },
  { versions: unknown[]; next_cursor?: string }
>({
  name: 'workspace_wiki_history_list',
  description: WIKI_HISTORY_LIST_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      cursor: { type: 'string' },
      limit: { type: 'number', minimum: 1, maximum: 50 },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    if (await sessionType(ctx) !== 'interactive') {
      throw new Error(WIKI_HISTORY_INTERACTIVE_ONLY_ERROR);
    }
    const workspace = await requireWorkspaceRoot(ctx.workspace_id);
    const { listGitWikiHistory } = await import('./git-store.js');
    const result = await listGitWikiHistory({
      workspaceRoot: workspace,
      workspaceId: ctx.workspace_id,
      ...(args.cursor ? { cursor: args.cursor } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    });
    return {
      versions: result.entries.map((entry) => ({
        version_id: entry.source_commit,
        actor: entry.actor,
        committed_at: entry.committed_at,
        summary: entry.summary,
        changed_page_ids: entry.changed_page_ids,
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.restoration_of ? { restoration_of: entry.restoration_of } : {}),
      })),
      ...(result.nextCursor ? { next_cursor: result.nextCursor } : {}),
    };
  },
});

export const workspaceWikiHistoryDiff = defineTool<
  { from_version: string; to_version: string },
  { diff: string }
>({
  name: 'workspace_wiki_history_diff',
  description: WIKI_HISTORY_DIFF_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      from_version: { type: 'string' },
      to_version: { type: 'string' },
    },
    required: ['from_version', 'to_version'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    if (await sessionType(ctx) !== 'interactive') {
      throw new Error(WIKI_HISTORY_DIFF_INTERACTIVE_ONLY_ERROR);
    }
    const workspace = await requireWorkspaceRoot(ctx.workspace_id);
    const { diffGitWikiHistory } = await import('./git-store.js');
    return {
      diff: await diffGitWikiHistory({
        workspaceRoot: workspace,
        workspaceId: ctx.workspace_id,
        fromCommit: args.from_version,
        toCommit: args.to_version,
      }),
    };
  },
});

export const workspaceWikiRestore = defineTool<
  { version_id: string; reason: string },
  { status: 'published' | 'no_change'; source_commit: string }
>({
  name: 'workspace_wiki_restore',
  description: WIKI_RESTORE_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      version_id: { type: 'string' },
      reason: { type: 'string' },
    },
    required: ['version_id', 'reason'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    if (await sessionType(ctx) !== 'interactive') {
      throw new Error(WIKI_RESTORE_INTERACTIVE_ONLY_ERROR);
    }
    const workspace = await requireWorkspaceRoot(ctx.workspace_id);
    const { restoreGitWikiHistory } = await import('./git-store.js');
    const result = await restoreGitWikiHistory({
      workspaceRoot: workspace,
      workspaceId: ctx.workspace_id,
      sourceCommit: args.version_id,
      reason: args.reason,
    });
    onWikiPublicationComplete(() => safeNotify({
      kind: 'source_published',
      workspace_id: ctx.workspace_id,
      source_commit: result.sourceCommit,
    }));
    return {
      status: result.status,
      source_commit: result.sourceCommit,
    };
  },
});

function citationKeys(body: string): string[] {
  return [...new Set([...body.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((match) => match[1]!))];
}

type PageUpsertArgs = Omit<WikiPageInput, 'tags' | 'aliases' | 'links'> & {
  operation: 'create' | 'update';
  expected_updated_at?: string;
  tags: string[];
  aliases: string[];
  links: string[];
};

function pageValueFromArgs(args: PageUpsertArgs): WikiPageInput {
  return {
    ...(args.id ? { id: args.id } : {}),
    title: args.title,
    summary: args.summary,
    body_markdown: args.body_markdown,
    tags: args.tags,
    aliases: args.aliases,
    links: args.links,
    ...(args.citations ? { citations: args.citations } : {}),
    ...(args.provenance_refs ? { provenance_refs: args.provenance_refs } : {}),
  };
}

function validatePageUpsertArgs(args: PageUpsertArgs, interactive: boolean): WikiPageInput {
  if (args.operation !== 'create' && args.operation !== 'update') {
    throw new Error(WIKI_PAGE_UPSERT_OPERATION_ERROR);
  }
  if (!Array.isArray(args.tags) || !Array.isArray(args.aliases) || !Array.isArray(args.links)) {
    throw new Error(WIKI_PAGE_UPSERT_COMPLETE_METADATA_ERROR);
  }
  if (args.operation === 'update' && !args.id) {
    throw new Error(WIKI_PAGE_UPSERT_UPDATE_ID_ERROR);
  }
  if (interactive && args.operation === 'update' && !args.expected_updated_at) {
    throw new Error(WIKI_PAGE_UPSERT_EXPECTED_UPDATED_AT_ERROR);
  }
  if (args.id) assertPageId(args.id);
  return pageValueFromArgs(args);
}

async function interactiveUpsert(
  staging: string,
  jobId: string,
  args: PageUpsertArgs,
  suppliedValue: WikiPageInput,
): Promise<WorkspaceWikiPage> {
  const id = suppliedValue.id ?? pageIdFrom(suppliedValue);
  const value = { ...suppliedValue, id };
  const prior = await readPage(staging, id);
  const citations = citationKeys(value.body_markdown).map((key) => {
    const citation = prior?.citations.find((candidate) => candidate.key === key);
    if (!citation) {
      throw new Error(buildWikiInteractiveCitationCreationError(key));
    }
    return {
      key: citation.key,
      source_uri: citation.source_uri,
      source_revision: citation.source_revision,
    };
  });
  return upsertPage({
    staging,
    jobId,
    preserve_provenance_refs: true,
    precondition: {
      operation: args.operation,
      ...(args.expected_updated_at ? { expectedUpdatedAt: args.expected_updated_at } : {}),
    },
    value: {
      ...value,
      citations,
      // Do not accept model-authored provenance in a foreground edit. Omission
      // tells the store to preserve the prior page's host-validated refs.
      provenance_refs: undefined,
    },
  });
}

async function maintenanceUpsert(
  staging: string,
  jobId: string,
  args: PageUpsertArgs,
  suppliedValue: WikiPageInput,
): Promise<WorkspaceWikiPage> {
  const id = suppliedValue.id ?? pageIdFrom(suppliedValue);
  const value = { ...suppliedValue, id };
  const prior = await readPage(staging, id);
  if (args.operation === 'create' && prior) {
    throw new Error(`workspace_wiki: page ${id} already exists; use operation=update`);
  }
  if (args.operation === 'update' && !prior) {
    throw new Error(`workspace_wiki: page ${id} was not found for update`);
  }
  return upsertPage({ staging, jobId, value });
}

interface PageListArgs {
  include_archived?: boolean;
  query?: string;
  tags?: string[];
  tag_mode?: 'and' | 'or';
  cursor?: string;
  limit?: number;
}

interface TagListArgs {
  include_archived?: boolean;
  cursor?: string;
  limit?: number;
}

function listOffset(cursor: string | undefined, kind: 'page' | 'tag'): number {
  if (!cursor) return 0;
  if (!/^(?:0|[1-9]\d*)$/.test(cursor)) {
    throw new Error(buildWikiInvalidListCursorError(kind));
  }
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(buildWikiInvalidListCursorError(kind));
  }
  return offset;
}

function bounded(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function pageSummary(page: WorkspaceWikiPage): Record<string, unknown> {
  return {
    id: page.id,
    title: bounded(page.title, 300),
    summary: bounded(page.summary, 1_000),
    tags: page.tags.slice(0, 20).map((tag) => bounded(tag, 100)),
    updated_at: page.updated_at,
    citation_count: page.citations.length,
    ...(page.archived_at ? { archived_at: page.archived_at } : {}),
  };
}

function matchesListFilter(page: WorkspaceWikiPage, args: PageListArgs): boolean {
  if (!args.include_archived && page.archived_at) return false;
  if (args.tags?.length) {
    const tagMode = args.tag_mode ?? 'and';
    if (tagMode !== 'and' && tagMode !== 'or') {
      throw new Error(WIKI_PAGE_TAG_MODE_ERROR);
    }
    const matchesTags = tagMode === 'and'
      ? args.tags.every((tag) => page.tags.includes(tag))
      : args.tags.some((tag) => page.tags.includes(tag));
    if (!matchesTags) return false;
  }
  const query = args.query?.trim().toLocaleLowerCase();
  if (!query) return true;
  return [page.title, page.summary, page.body_markdown, ...page.tags, ...page.aliases]
    .join('\n')
    .toLocaleLowerCase()
    .includes(query);
}

export const workspaceWikiPageList = defineTool<PageListArgs, { pages: unknown[]; next_cursor?: string }>({
  name: 'workspace_wiki_page_list',
  description: WIKI_PAGE_LIST_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object', properties: {
      include_archived: { type: 'boolean' },
      query: { type: 'string', description: WIKI_PAGE_LIST_QUERY_DESCRIPTION },
      tags: { type: 'array', items: { type: 'string' }, description: WIKI_PAGE_LIST_TAGS_DESCRIPTION },
      tag_mode: { type: 'string', enum: ['and', 'or'], description: WIKI_PAGE_LIST_TAG_MODE_DESCRIPTION },
      cursor: { type: 'string' },
      limit: { type: 'number', minimum: 1, maximum: 100 },
    }, additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const pages = (await readablePages(ctx)).filter((page) => matchesListFilter(page, args));
    const offset = listOffset(args.cursor, 'page');
    if (offset > pages.length) throw new Error(buildWikiInvalidListCursorError('page'));
    const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 50)));
    const selected = pages.slice(offset, offset + limit);
    const nextOffset = offset + selected.length;
    return {
      pages: selected.map(pageSummary),
      ...(nextOffset < pages.length ? { next_cursor: String(nextOffset) } : {}),
    };
  },
});

export const workspaceWikiTagList = defineTool<TagListArgs, { tags: string[]; next_cursor?: string }>({
  name: 'workspace_wiki_tag_list',
  description: WIKI_TAG_LIST_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object', properties: {
      include_archived: { type: 'boolean', description: WIKI_TAG_LIST_INCLUDE_ARCHIVED_DESCRIPTION },
      cursor: { type: 'string' },
      limit: { type: 'number', minimum: 1, maximum: 100 },
    }, additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const tags = [...new Set(
      (await readablePages(ctx))
        .filter((page) => args.include_archived || !page.archived_at)
        .flatMap((page) => page.tags),
    )].sort();
    const offset = listOffset(args.cursor, 'tag');
    if (offset > tags.length) throw new Error(buildWikiInvalidListCursorError('tag'));
    const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 100)));
    const selected = tags.slice(offset, offset + limit);
    const nextOffset = offset + selected.length;
    return {
      tags: selected,
      ...(nextOffset < tags.length ? { next_cursor: String(nextOffset) } : {}),
    };
  },
});

export const workspaceWikiPageRead = defineTool<{ page_id: string }, { page: unknown | null }>({
  name: 'workspace_wiki_page_read',
  description: WIKI_PAGE_READ_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object', properties: { page_id: { type: 'string' } }, required: ['page_id'], additionalProperties: false,
  },
  handler: async (args, ctx) => {
    assertPageId(args.page_id);
    const pages = await readablePages(ctx);
    return { page: pages.find((page) => page.id === args.page_id) ?? null };
  },
});

const collectionPatchSchema = {
  type: 'object',
  properties: {
    add: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      uniqueItems: true,
      description: WIKI_PAGE_EDIT_METADATA_ADD_DESCRIPTION,
    },
    remove: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      uniqueItems: true,
      description: WIKI_PAGE_EDIT_METADATA_REMOVE_DESCRIPTION,
    },
  },
  additionalProperties: false,
};

export const workspaceWikiPageEdit = defineTool<WikiPageEditInput, WikiPageEditResult>({
  name: 'workspace_wiki_page_edit',
  description: WIKI_PAGE_EDIT_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      page_id: { type: 'string' },
      field: {
        type: 'string',
        enum: ['title', 'summary', 'body_markdown'],
        description: WIKI_PAGE_EDIT_FIELD_DESCRIPTION,
      },
      old_string: {
        type: 'string',
        description: WIKI_PAGE_EDIT_OLD_STRING_DESCRIPTION,
      },
      new_string: {
        type: 'string',
        description: WIKI_PAGE_EDIT_NEW_STRING_DESCRIPTION,
      },
      replace_all: {
        type: 'boolean',
        description: WIKI_PAGE_EDIT_REPLACE_ALL_DESCRIPTION,
      },
      metadata_patch: {
        type: 'object',
        description: WIKI_PAGE_EDIT_METADATA_DESCRIPTION,
        properties: {
          tags: collectionPatchSchema,
          aliases: collectionPatchSchema,
          links: collectionPatchSchema,
        },
        additionalProperties: false,
      },
    },
    required: ['page_id'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    if (await sessionType(ctx) === 'interactive') {
      const transaction = await getOrStartInteractiveEdit(ctx);
      const edited = await editPage({
        ...args,
        staging: transaction.staging,
        jobId: transaction.job.id,
      });
      safePluginLog('info', 'workspace_wiki.page.interactive_edited', 'Staged a user-requested incremental Wiki edit', {
        workspace_id: ctx.workspace_id,
        session_id: ctx.session_id,
        page_id: edited.page.id,
        transaction_id: transaction.job.id,
        replacements: edited.replacements,
        metadata_changes: edited.metadata_changes,
      });
      return {
        page: edited.page,
        replacements: edited.replacements,
        metadata_changes: edited.metadata_changes,
      };
    }
    const run = await requireRun(ctx);
    const edited = await editPage({ ...args, staging: run.staging, jobId: run.job.id });
    pluginLog('info', 'workspace_wiki.page.edited', 'Wiki staging page incrementally edited', {
      workspace_id: ctx.workspace_id,
      job_id: run.job.id,
      page_id: edited.page.id,
      replacements: edited.replacements,
      metadata_changes: edited.metadata_changes,
    });
    return {
      page: edited.page,
      replacements: edited.replacements,
      metadata_changes: edited.metadata_changes,
    };
  },
});

export const workspaceWikiPageUpsert = defineTool<PageUpsertArgs, { page: unknown; source_commit?: string }>({
  name: 'workspace_wiki_page_upsert',
  description: WIKI_PAGE_UPSERT_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['create', 'update'] },
      expected_updated_at: { type: 'string', description: WIKI_PAGE_UPSERT_EXPECTED_UPDATED_AT_DESCRIPTION },
      id: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, body_markdown: { type: 'string' },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: WIKI_PAGE_TAGS_DESCRIPTION,
      },
      aliases: { type: 'array', items: { type: 'string' } },
      links: {
        type: 'array',
        items: { type: 'string' },
        description: WIKI_PAGE_LINKS_DESCRIPTION,
      },
      citations: {
        type: 'array', items: { type: 'object' },
        description: WIKI_PAGE_CITATIONS_DESCRIPTION,
      },
      provenance_refs: {
        type: 'array', items: { type: 'object' },
        description: WIKI_PAGE_PROVENANCE_REFS_DESCRIPTION,
      },
    }, required: ['operation', 'title', 'summary', 'body_markdown', 'tags', 'aliases', 'links'], additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const interactive = await sessionType(ctx) === 'interactive';
    const value = validatePageUpsertArgs(args, interactive);
    if (interactive) {
      const edit = await getOrStartInteractiveEdit(ctx);
      const page = await interactiveUpsert(edit.staging, edit.job.id, args, value);
      safePluginLog('info', 'workspace_wiki.page.interactive_upserted', 'Staged a user-requested interactive Wiki edit', {
        workspace_id: ctx.workspace_id,
        session_id: ctx.session_id,
        page_id: page.id,
        transaction_id: edit.job.id,
      });
      return { page };
    }
    const run = await requireRun(ctx);
    const page = await maintenanceUpsert(run.staging, run.job.id, args, value);
    pluginLog('info', 'workspace_wiki.page.upserted', 'Wiki staging page upserted', {
      workspace_id: ctx.workspace_id, job_id: run.job.id, page_id: page.id,
    });
    return { page };
  },
});

export const workspaceWikiPageArchive = defineTool<{ page_id: string }, { page: unknown; source_commit?: string }>({
  name: 'workspace_wiki_page_archive',
  description: WIKI_PAGE_ARCHIVE_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object', properties: { page_id: { type: 'string' } }, required: ['page_id'], additionalProperties: false,
  },
  handler: async (args, ctx) => {
    assertPageId(args.page_id);
    if (await sessionType(ctx) === 'interactive') {
      const edit = await getOrStartInteractiveEdit(ctx);
      const page = await archivePage(edit.staging, args.page_id, edit.job.id);
      safePluginLog('info', 'workspace_wiki.page.interactive_archived', 'Staged a user-requested interactive Wiki archive', {
        workspace_id: ctx.workspace_id,
        session_id: ctx.session_id,
        page_id: page.id,
        transaction_id: edit.job.id,
      });
      return { page };
    }
    const run = await requireRun(ctx);
    const page = await archivePage(run.staging, args.page_id, run.job.id);
    pluginLog('info', 'workspace_wiki.page.archived', 'Wiki staging page archived', {
      workspace_id: ctx.workspace_id, job_id: run.job.id, page_id: page.id,
    });
    return { page };
  },
});

export const workspaceWikiFinish = defineTool<
  { outcome: 'publish' | 'no_change' | 'abort' },
  {
    outcome: 'publish' | 'no_change' | 'abort';
    source_commit?: string;
    has_unpublished_changes?: boolean;
  }
>({
  name: 'workspace_wiki_finish',
  description: WIKI_FINISH_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object', properties: { outcome: { type: 'string', enum: ['publish', 'no_change', 'abort'] } },
    required: ['outcome'], additionalProperties: false,
  },
  handler: async (args, ctx) => {
    if (await sessionType(ctx) === 'interactive') {
      const edit = await requireInteractiveEdit(ctx);
      if (args.outcome === 'abort') {
        await discardStaging(edit.workspaceRoot, edit.job.id);
        clearActiveInteractiveWikiEdit(ctx.workspace_id, ctx.session_id, edit.job.id);
        return { outcome: 'abort' };
      }
      try {
        onWikiPublicationRollback(async () => { setActiveInteractiveWikiEdit(edit); });
        if (args.outcome === 'publish') {
          await validateInteractiveStaging(edit.staging, ctx.workspace_id, edit.job.id);
        }
        const finished = await finishStaging({
          workspaceRoot: edit.workspaceRoot,
          job: edit.job,
          outcome: args.outcome,
        });
        const summary: WikiRunSummary = {
          job_id: edit.job.id,
          trigger: edit.job.trigger,
          session_id: ctx.session_id,
          started_at: edit.job.requested_at,
          completed_at: new Date().toISOString(),
          status: finished.status,
          ...(finished.sourceCommit ? { source_commit: finished.sourceCommit } : {}),
        };
        try {
          await recordRun(await ensureWikiRoot(edit.workspaceRoot), summary);
        } catch (error) {
          safePluginLog('error', 'workspace_wiki.interactive.run_record_failed', 'Failed to persist an interactive Wiki run summary', {
            workspace_id: ctx.workspace_id,
            session_id: ctx.session_id,
            job_id: edit.job.id,
            error: serializeWikiLogError(error),
          });
        }
        onWikiPublicationComplete(() => notifyMutation(ctx.workspace_id, summary));
        const result = {
          outcome: finished.status === 'published' ? 'publish' : 'no_change',
          ...(finished.sourceCommit ? { source_commit: finished.sourceCommit } : {}),
          ...(finished.hasUnpublishedChanges ? { has_unpublished_changes: true } : {}),
        } as const;
        clearActiveInteractiveWikiEdit(ctx.workspace_id, ctx.session_id, edit.job.id);
        await discardStaging(edit.workspaceRoot, edit.job.id);
        return result;
      } catch (error) {
        safePluginLog('warn', 'workspace_wiki.interactive.publish_rejected', 'Wiki release was rejected; the shared editing worktree remains unchanged', {
          workspace_id: ctx.workspace_id,
          session_id: ctx.session_id,
          job_id: edit.job.id,
          error: serializeWikiLogError(error),
        });
        throw error;
      }
    }
    if (args.outcome === 'abort') {
      throw new Error(WIKI_MAINTENANCE_ABORT_ERROR);
    }
    const run = await requireRun(ctx);
    const finished = await finishStaging({
      workspaceRoot: run.workspaceRoot,
      job: run.job,
      outcome: args.outcome,
    });
    return {
      outcome: finished.status === 'published' ? 'publish' : 'no_change',
      ...(finished.sourceCommit ? { source_commit: finished.sourceCommit } : {}),
      ...(finished.hasUnpublishedChanges ? { has_unpublished_changes: true } : {}),
    };
  },
});
