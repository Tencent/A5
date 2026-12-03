import { memoryCompaction, trackCompactionAttempt } from './compaction.js';
// @a5/plugin-memory — Memory plugin v0.4
//
// Entry point. Assembles tools + hooks + manifest from submodules.

import * as path from 'node:path';
import { registerMemoryMaintenance } from './maintenance.js';
import { promises as fs } from 'node:fs';
import type { PluginManifest, ToolDefinition, SystemPromptSectionContext } from '@a5/sdk';
import { getWorkspaceMeta, pluginLog, defineActivitySource } from '@a5/sdk/runtime';
import {
  PLUGIN_DESCRIPTION,
  buildSystemPromptSectionResult,
  MEMORY_ALL_FILES_TOKEN_LIMIT,
  MEMORY_CONTRIBUTION_TOKEN_LIMIT,
  MEMORY_RECENT_TOKEN_LIMIT,
  MEMORY_UNDERSTANDING_TOKEN_LIMIT,
  RECENT_MEMORY_LIMIT,
  type MemoryIndexContent,
  type RecentMemoryEntry,
} from './prompts.js';
import { gatherFrontmatterSummaries } from './frontmatter.js';
import { logMemoryActivityError } from './activity-store.js';
import { userMemoryDir, workspaceMemoryDir, listMarkdownTree } from './paths.js';
import {
  memoryRead,
  memoryEdit,
  memoryWrite,
  memoryMove,
  memoryDelete,
  memoryList,
  memorySearch,
  memoryLifecycle,
} from './tools.js';
import {
  extractMemoryHook,
  markTurnEndHook,
  prefetchMemoryHook,
  trackTurnStartHook,
  trackMemoryMutationHook,
} from './hooks.js';
import {
  loadMemoryExtractionActivity,
  initializeExtractionActivity,
} from './activity.js';

export { projectMemoryExtractionActivity } from './activity.js';

const PLUGIN_NAME = 'memory';
const SDK_VERSION = '^0.1.0';

/**
 * Read a MEMORY.md understanding doc if it exists. Missing files are normal for
 * fresh workspaces/users, so callers get an empty string rather than an error.
 */
async function readUnderstandingFile(file: string): Promise<string> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The most-recently-updated atomic memories under a memory root,
 * mtime descending, capped at `limit` (defaults to `RECENT_MEMORY_LIMIT` = 5).
 * MEMORY.md is excluded by gatherFrontmatterSummaries (it carries no frontmatter).
 */
async function readRecentMemories(
  memRoot: string,
  limit: number = RECENT_MEMORY_LIMIT,
): Promise<RecentMemoryEntry[]> {
  const summaries = await gatherFrontmatterSummaries(memRoot);
  return summaries
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, Math.max(0, limit))
    .map((s) => ({ path: s.path, description: s.description }));
}

/**
 * Every memory markdown file under a memory root (sorted paths). MEMORY.md IS
 * included here — the goal is to give the model the full "what drawers exist"
 * picture, and the holistic-understanding doc is one of those drawers even
 * though its excerpt is also rendered separately above. Missing roots produce
 * an empty list — fresh workspaces/users don't need to error.
 */
async function readAllMemoryFiles(memRoot: string): Promise<string[]> {
  return listMarkdownTree(memRoot, memRoot);
}

/**
 * Read workspace + user MEMORY.md (holistic understanding) plus each scope's
 * recent atomic memories. Invoked by the system_prompt_section provider once per
 * session (the result is then frozen on the session snapshot). The workspace
 * root is resolved by the session's `workspace_id` via main (getWorkspaceMeta) —
 * never a process-global — so two workspaces never share one workspace's memory.
 * User memory is intentionally shared across workspaces via the XDG memory dir.
 *
 * register() runs before any workspace is mounted, so all reads are deferred to
 * provider-call time.
 */
async function readMemoryIndexes(workspaceId: string): Promise<MemoryIndexContent> {
  let workspaceUnderstanding = '';
  let workspaceRecent: RecentMemoryEntry[] = [];
  let workspaceAllFiles: string[] = [];
  if (workspaceId) {
    const meta = await getWorkspaceMeta(workspaceId);
    if (meta?.root) {
      const memRoot = workspaceMemoryDir(meta.root);
      workspaceUnderstanding = await readUnderstandingFile(path.join(memRoot, 'MEMORY.md'));
      workspaceAllFiles = await readAllMemoryFiles(memRoot);
      workspaceRecent = await readRecentMemories(memRoot);
    }
  }

  const userRoot = userMemoryDir();
  const userUnderstanding = await readUnderstandingFile(path.join(userRoot, 'MEMORY.md'));
  const userAllFiles = await readAllMemoryFiles(userRoot);
  const userRecent = await readRecentMemories(userRoot);
  return {
    workspaceUnderstanding,
    userUnderstanding,
    workspaceAllFiles,
    userAllFiles,
    workspaceRecent,
    userRecent,
  };
}

export default async function register(): Promise<PluginManifest> {
  // Each host is permanently bound to one workspace.
  const workspaceId = process.env['A5_WORKSPACE_ID'];
  const root = process.env['A5_WORKSPACE_PATH'];
  if (workspaceId && root) {
    try {
      await initializeExtractionActivity(workspaceId, root);
    } catch (error) {
      logMemoryActivityError('memory.activity.restore_failed', error, workspaceId);
    }
  }
  defineActivitySource(async ({ workspace_id }, signal) => {
    if (workspace_id !== workspaceId || !root) return [];
    await initializeExtractionActivity(workspace_id, root);
    signal?.throwIfAborted();
    return loadMemoryExtractionActivity(workspace_id, root, signal);
  });
  return {
    scheduled_tasks: [registerMemoryMaintenance()],
    name: PLUGIN_NAME,
    version: '0.4.0',
    sdk_version: SDK_VERSION,
    description: PLUGIN_DESCRIPTION,
    tools: [
      memoryRead,
      memoryEdit,
      memoryWrite,
      memoryMove,
      memoryDelete,
      memoryList,
      memorySearch,
      memoryLifecycle,
      memoryCompaction,
    ] as ToolDefinition[],
    hooks: [
      trackCompactionAttempt,
      extractMemoryHook,
      markTurnEndHook,
      trackMemoryMutationHook,
      trackTurnStartHook,
      prefetchMemoryHook,
    ],
    system_prompt_section: {
      // Provider — invoked once per session (cached on session.meta), so it
      // reads the session workspace's MEMORY.md (mounted after register ran)
      // plus the XDG user MEMORY.md. Workspace memory is resolved by
      // workspace_id via main rather than a global env var.
      content: async (ctx: SystemPromptSectionContext) => {
        const result = buildSystemPromptSectionResult(
          await readMemoryIndexes(ctx.workspace_id),
        );
        if (result.userUnderstandingTruncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_understanding_truncated',
            `User MEMORY.md exceeded ${MEMORY_UNDERSTANDING_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              scope: 'user',
              cap_tokens: MEMORY_UNDERSTANDING_TOKEN_LIMIT,
            },
          );
        }
        if (result.workspaceUnderstandingTruncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_understanding_truncated',
            `Workspace MEMORY.md exceeded ${MEMORY_UNDERSTANDING_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              scope: 'workspace',
              cap_tokens: MEMORY_UNDERSTANDING_TOKEN_LIMIT,
            },
          );
        }
        if (result.userAllFilesTruncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_inventory_truncated',
            `User All memories exceeded ${MEMORY_ALL_FILES_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              scope: 'user',
              cap_tokens: MEMORY_ALL_FILES_TOKEN_LIMIT,
            },
          );
        }
        if (result.workspaceAllFilesTruncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_inventory_truncated',
            `Workspace All memories exceeded ${MEMORY_ALL_FILES_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              scope: 'workspace',
              cap_tokens: MEMORY_ALL_FILES_TOKEN_LIMIT,
            },
          );
        }
        if (result.userRecentTruncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_recent_truncated',
            `User Recent memory exceeded ${MEMORY_RECENT_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              scope: 'user',
              cap_tokens: MEMORY_RECENT_TOKEN_LIMIT,
            },
          );
        }
        if (result.workspaceRecentTruncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_recent_truncated',
            `Workspace Recent memory exceeded ${MEMORY_RECENT_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              scope: 'workspace',
              cap_tokens: MEMORY_RECENT_TOKEN_LIMIT,
            },
          );
        }
        if (result.truncated) {
          pluginLog(
            'warn',
            'memory.system_prompt_contribution_truncated',
            `Memory system-prompt contribution exceeded ${MEMORY_CONTRIBUTION_TOKEN_LIMIT} estimated tokens`,
            {
              workspace_id: ctx.workspace_id,
              cap_tokens: MEMORY_CONTRIBUTION_TOKEN_LIMIT,
            },
          );
        }
        return result.content;
      },
      refresh_on: 'session_start',
    },
    autonomous_permission_ceiling: [
      { effect: 'allow', pattern: 'memory_compaction' },
      { effect: 'allow', pattern: 'memory_read' },
      { effect: 'allow', pattern: 'memory_edit' },
      { effect: 'allow', pattern: 'memory_write' },
      { effect: 'allow', pattern: 'memory_delete' },
      { effect: 'allow', pattern: 'memory_list' },
      { effect: 'allow', pattern: 'memory_search' },
    ],
  };
}

// Re-export for testing
export { parseFrontmatter } from './frontmatter.js';
