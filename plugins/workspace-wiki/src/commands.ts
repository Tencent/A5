// Published reads, local source application and repair diagnostics.
import { randomUUID } from 'node:crypto';
import type { WorkspaceWikiCommand, WorkspaceWikiCommandResult } from '@a5/sdk/runtime';
import {
  gitWikiStorageStatus, loadGitWikiCurrent, loadGitWikiCurrentPage, loadGitWikiVersion,
  beginGitWikiTransaction, finishGitWikiTransaction, cleanupGitWikiTransaction,
} from './git-store.js';
import { loadState } from './store.js';
import { ensureWikiRoot, requireWorkspaceRoot } from './paths.js';
import { withWikiGitSignal } from './git.js';
import { WIKI_MODEL_ERROR } from './prompts.js';
import { withWikiPublicationOperation } from './publication.js';

function now(): string { return new Date().toISOString(); }
async function current(workspaceRoot: string, workspaceId: string, signal?: AbortSignal) {
  return loadGitWikiCurrent({ workspaceRoot, workspaceId, signal });
}

async function handleWorkspaceWikiCommandInternal(input: {
  workspace_id: string;
  command: WorkspaceWikiCommand;
  signal?: AbortSignal;
}): Promise<WorkspaceWikiCommandResult> {
  const workspaceRoot = await requireWorkspaceRoot(input.workspace_id);
  const root = await ensureWikiRoot(workspaceRoot);
  const command = input.command;
  switch (command.kind) {
    case 'read_snapshot': {
      if (command.view === 'get') {
        if (command.revision) {
          const snapshot = await loadGitWikiVersion({
            workspaceRoot,
            workspaceId: input.workspace_id,
            sourceCommit: command.revision,
            signal: input.signal,
          });
          return {
            page: snapshot.manifest?.pages.find(
              (page) => page.id === command.page_id,
            ) ?? null,
            published_revision: snapshot.current?.source_commit,
          };
        }
        const snapshot = await loadGitWikiCurrentPage({
          workspaceRoot,
          workspaceId: input.workspace_id,
          pageId: command.page_id,
          signal: input.signal,
        });
        return {
          page: snapshot.page,
          published_revision: snapshot.current?.source_commit,
        };
      }
      const snapshot = command.revision
        ? await loadGitWikiVersion({
            workspaceRoot,
            workspaceId: input.workspace_id,
            sourceCommit: command.revision,
            signal: input.signal,
          })
        : await current(workspaceRoot, input.workspace_id, input.signal);
      const pages = snapshot.manifest?.pages ?? [];
      if (command.view === 'status') {
        const storage = await gitWikiStorageStatus({
          workspaceRoot,
          workspaceId: input.workspace_id,
          signal: input.signal,
        });
        const state = await loadState(root);
        return {
          available: true,
          published_revision: snapshot.current?.source_commit,
          storage_mode: storage.storageMode,
          pending_update: storage.pendingUpdate,
          local_changes: storage.localChanges,
          page_count: pages.filter((page) => !page.archived_at).length,
          ...(state.last_attempt ? { last_attempt: state.last_attempt } : {}),
          ...(state.last_success ? { last_success: state.last_success } : {}),
          consecutive_failures: state.consecutive_failures,
        };
      }
      const tags = command.tags ?? [];
      const offset = command.cursor && /^\d+$/.test(command.cursor)
        ? Number(command.cursor)
        : 0;
      const limit = Math.max(1, Math.min(200, Math.floor(command.limit ?? 100)));
      const filtered = pages
        .filter((page) => command.include_archived || !page.archived_at)
        .filter((page) => tags.every((tag) => page.tags.includes(tag)))
        .sort((left, right) =>
          right.updated_at.localeCompare(left.updated_at)
          || left.title.localeCompare(right.title));
      const selected = filtered.slice(offset, offset + limit);
      return {
        pages: selected.map((page) => ({
          id: page.id,
          title: page.title,
          summary: page.summary,
          tags: page.tags,
          updated_at: page.updated_at,
          citation_count: page.citations.length,
          ...(page.archived_at ? { archived_at: page.archived_at } : {}),
        })),
        published_revision: snapshot.current?.source_commit,
        ...(offset + selected.length < filtered.length
          ? { cursor: String(offset + selected.length) }
          : {}),
      };
    }
    case 'repair_status': {
      const storage = await gitWikiStorageStatus({
        workspaceRoot,
        workspaceId: input.workspace_id,
        signal: input.signal,
      });
      return {
        storage_mode: storage.storageMode,
        can_restore_backup: true,
        can_rebuild_from_cache: true,
        rebuild_would_discard_pending_update: storage.pendingUpdate,
        last_verified_at: now(),
      };
    }
    case 'apply_local_changes': {
      const storage = await gitWikiStorageStatus({ workspaceRoot, workspaceId: input.workspace_id, signal: input.signal });
      if (storage.storageMode !== 'writable') throw new Error(WIKI_MODEL_ERROR.localUserWorktreeUnsafe);
      if (!storage.localChanges) return { status: 'no_change', published_revision: storage.published };
      const transactionId = `local-${randomUUID()}`;
      await beginGitWikiTransaction({ workspaceRoot, workspaceId: input.workspace_id, transactionId, actor: 'gui' });
      try {
        const result = await finishGitWikiTransaction({ workspaceRoot, workspaceId: input.workspace_id, transactionId, actor: 'gui' });
        return { status: result.status, published_revision: result.sourceCommit };
      } finally {
        await cleanupGitWikiTransaction(workspaceRoot, transactionId);
      }
    }
  }
  throw new Error(WIKI_MODEL_ERROR.unsupportedCommand);
}

export async function handleWorkspaceWikiCommand(
  input: { workspace_id: string; command: WorkspaceWikiCommand },
  signal?: AbortSignal,
): Promise<WorkspaceWikiCommandResult> {
  return withWikiGitSignal(signal, () => withWikiPublicationOperation(async () => {
    signal?.throwIfAborted();
    const result = await handleWorkspaceWikiCommandInternal({ ...input, signal });
    signal?.throwIfAborted();
    return result;
  }));
}
