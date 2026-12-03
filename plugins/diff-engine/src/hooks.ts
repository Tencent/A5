import * as path from 'node:path';
import type {
  AciContextNode,
  AciSemanticNode,
  HookResult,
} from '@a5/sdk';
import { defineHook, getSessionMeta, ipcRequest } from '@a5/sdk/runtime';
import { addBatchItem } from './batcher.js';

export const onCreated = defineHook(
  'workspace.aci_node.created',
  async (payload): Promise<HookResult<'workspace.aci_node.created'>> => {
    if (isContextNode(payload.node)) {
      addBatchItem(payload.workspace_id, {
        kind: 'created',
        node: payload.node,
      });
    }
    return {};
  },
  { id: 'diff-engine-on-created' },
);

export const onChanged = defineHook(
  'workspace.aci_node.changed',
  async (payload): Promise<HookResult<'workspace.aci_node.changed'>> => {
    const node = await contextNodeForChangedPayload(
      payload.workspace_id,
      payload.node_id,
      payload.after,
    );
    addBatchItem(payload.workspace_id, {
      kind: 'changed',
      nodeId: payload.node_id,
      ...(node ? { node } : {}),
      before: payload.before,
      after: payload.after,
    });
    return {};
  },
  { id: 'diff-engine-on-changed' },
);

export const onDeleted = defineHook(
  'workspace.aci_node.deleted',
  async (payload): Promise<HookResult<'workspace.aci_node.deleted'>> => {
    addBatchItem(payload.workspace_id, {
      kind: 'deleted',
      nodeId: payload.node_id,
      node: payload.node,
    });
    return {};
  },
  { id: 'diff-engine-on-deleted' },
);

export const onMoved = defineHook(
  'workspace.aci_node.moved',
  async (_payload): Promise<HookResult<'workspace.aci_node.moved'>> => {
    // Silent in v0. A later planner pass may re-evaluate importance on rename.
    return {};
  },
  { id: 'diff-engine-on-moved' },
);

export const onReadToolUse = defineHook(
  'session.post_tool_use',
  async (payload, ctx): Promise<HookResult<'session.post_tool_use'>> => {
    if (payload.tool_name !== 'read') return {};
    if (payload.tool_result.type !== 'ok') return {};
    if (payload.session_id.trim() === '') return {};
    if (await isAutonomousSession(ctx.workspace_id, payload.session_id)) return {};

    const rawPath = payload.tool_args['path'];
    if (typeof rawPath !== 'string') return {};

    const rel = await workspaceRelativeReadPath(ctx.workspace_id, rawPath);
    if (!rel) return {};

    try {
      const { nodes } = await ipcRequest('main/list_aci_nodes', {
        workspace_id: ctx.workspace_id,
        path_prefix: rel,
        tombstoned: 'exclude',
        limit: 50,
      });
      const matches = nodes.filter((node) => node.path === rel);
      if (matches.length === 0) return {};

      const time = new Date().toISOString();
      for (const node of matches) {
        await ipcRequest('main/append_aci_mentioned', {
          workspace_id: ctx.workspace_id,
          id: node.id,
          mention: {
            time,
            session_id: payload.session_id,
          },
        });
      }
      ctx.log('debug', 'recorded read mentions', {
        path: rawPath,
        count: matches.length,
      });
    } catch (err) {
      ctx.log('debug', 'failed to record read mentions', {
        path: rawPath,
        error: (err as Error).message,
      });
    }

    return {};
  },
  {
    id: 'diff-engine-on-read-tool-use',
    matcher: { type: 'tool_name', pattern: 'read' },
  },
);

async function isAutonomousSession(
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  try {
    const meta = await getSessionMeta(workspaceId, sessionId);
    return meta?.type === 'autonomous';
  } catch {
    return false;
  }
}

function isContextNode(
  node: Partial<AciContextNode> | AciSemanticNode,
): node is AciContextNode {
  const candidate = node as Partial<AciContextNode>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.path === 'string' &&
    typeof candidate.source === 'string' &&
    typeof candidate.created_at === 'string' &&
    typeof candidate.updated_at === 'string' &&
    Array.isArray(candidate.mentioned)
  );
}

async function contextNodeForChangedPayload(
  workspaceId: string,
  nodeId: string,
  after: Partial<AciContextNode | AciSemanticNode>,
): Promise<AciContextNode | null> {
  if (isContextNode(after)) return after;
  try {
    return await ipcRequest('main/get_aci_node', {
      workspace_id: workspaceId,
      id: nodeId,
    });
  } catch {
    return null;
  }
}

async function workspaceRelativeReadPath(
  workspaceId: string,
  rawPath: string,
): Promise<string | null> {
  const { workspace } = await ipcRequest('main/get_workspace_meta', {
    workspace_id: workspaceId,
  });
  if (!workspace) return null;

  const workspaceRoot = path.resolve(workspace.root);
  const abs = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(workspaceRoot, rawPath);
  const rel = path.relative(workspaceRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}
