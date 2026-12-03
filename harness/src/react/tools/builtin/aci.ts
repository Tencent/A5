// Model-facing ACI tools.
//
// These handlers are intentionally a narrow adapter over the workspace-owned
// AciStore. They never expose the SQLite repositories or low-level semantic
// mutation executor to a normal ReAct agent.

import {
  A5ErrorCode,
  type AciContextNode,
  type ToolResult,
} from '@a5/sdk';
import { readWebpageArchiveMeta } from '../../../aci/sources/webpage/source.js';
import {
  ACI_CONTEXT_ANNOTATE_TOOL,
  ACI_CONTEXT_GET_TOOL,
  ACI_CONTEXT_LIST_TOOL,
  ACI_SEMANTIC_TREE_TOOL,
} from '../../../prompts.js';
import type { BuiltinTool } from '../types.js';

const DEFAULT_CONTEXT_LIMIT = 50;
const MAX_CONTEXT_LIMIT = 200;
const DEFAULT_SEMANTIC_LIMIT = 200;
const MAX_SEMANTIC_LIMIT = 500;
const MAX_SEMANTIC_DEPTH = 32;
const MAX_SUMMARY_CHARS = 20_000;

interface ContextListArgs {
  source?: string;
  path_prefix?: string;
  tombstoned?: 'only' | 'exclude' | 'any';
  limit?: number;
  cursor?: { updated_at: string; id: string };
}

interface ContextGetArgs {
  id: string;
}

interface ContextAnnotateArgs {
  id: string;
  summary: string;
  expected_updated_at?: string;
}

interface SemanticTreeArgs {
  root_id?: string;
  max_depth?: number;
  max_nodes?: number;
}

export const aciContextList: BuiltinTool<ContextListArgs> = {
  name: 'aci_context_list',
  ...ACI_CONTEXT_LIST_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    if (!isOptionalString(args.source) || !isOptionalString(args.path_prefix)) {
      return invalidArgs('source and path_prefix must be strings when provided');
    }
    if (
      args.tombstoned !== undefined &&
      args.tombstoned !== 'only' &&
      args.tombstoned !== 'exclude' &&
      args.tombstoned !== 'any'
    ) {
      return invalidArgs('tombstoned must be one of only, exclude, any');
    }
    const limit = boundedInteger(
      args.limit,
      DEFAULT_CONTEXT_LIMIT,
      1,
      MAX_CONTEXT_LIMIT,
    );
    if (limit === null || limit === undefined) return invalidArgs(`limit must be an integer from 1 to ${MAX_CONTEXT_LIMIT}`);
    const cursor = parseContextCursor(args.cursor);
    if (args.cursor !== undefined && !cursor) {
      return invalidArgs('cursor must contain string updated_at and id');
    }

    const store = ctx.aciFor(ctx.session.meta.workspace_id);
    const page = store.context.listPage({
      ...(args.source !== undefined ? { source: args.source } : {}),
      ...(args.path_prefix !== undefined ? { pathPrefix: args.path_prefix } : {}),
      ...(args.tombstoned !== undefined ? { tombstoned: args.tombstoned } : {}),
      ...(cursor ? { cursor } : {}),
      limit,
    });
    return {
      type: 'ok',
      content: {
        workspace_id: ctx.session.meta.workspace_id,
        nodes: page.nodes.map((node) => enrichWebpageNode(store.workspaceRoot, node)),
        ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
      },
    };
  },
};

export const aciContextGet: BuiltinTool<ContextGetArgs> = {
  name: 'aci_context_get',
  ...ACI_CONTEXT_GET_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    if (!isNonEmptyString(args.id)) return invalidArgs('id must be a non-empty string');
    const store = ctx.aciFor(ctx.session.meta.workspace_id);
    const node = store.context.get(args.id);
    if (!node) {
      return toolError(
        A5ErrorCode.TOOL_NOT_FOUND,
        `ACI context node not found: ${args.id}`,
        { id: args.id },
      );
    }
    return {
      type: 'ok',
      content: {
        workspace_id: ctx.session.meta.workspace_id,
        node: enrichWebpageNode(store.workspaceRoot, node),
      },
    };
  },
};

export const aciContextAnnotate: BuiltinTool<ContextAnnotateArgs> = {
  name: 'aci_context_annotate',
  ...ACI_CONTEXT_ANNOTATE_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    if (!isNonEmptyString(args.id)) return invalidArgs('id must be a non-empty string');
    if (typeof args.summary !== 'string') return invalidArgs('summary must be a string');
    if (args.summary.length > MAX_SUMMARY_CHARS) {
      return invalidArgs(`summary must be at most ${MAX_SUMMARY_CHARS} characters`);
    }
    if (!isOptionalString(args.expected_updated_at)) {
      return invalidArgs('expected_updated_at must be a string when provided');
    }

    const store = ctx.aciFor(ctx.session.meta.workspace_id);
    const result = await store.annotateContext(
      args.id,
      args.summary,
      args.expected_updated_at,
    );
    if (result.status === 'not_found') {
      return toolError(
        A5ErrorCode.TOOL_NOT_FOUND,
        `ACI context node not found: ${args.id}`,
        { id: args.id },
      );
    }
    if (result.status === 'conflict') {
      return toolError(
        A5ErrorCode.TOOL_EXECUTION_FAILED,
        'ACI context revision conflict; re-read the node before annotating again',
        {
          id: args.id,
          status: result.status,
          expected_updated_at: args.expected_updated_at,
          actual_updated_at: result.after?.updated_at,
        },
        true,
      );
    }
    return {
      type: 'ok',
      content: {
        workspace_id: ctx.session.meta.workspace_id,
        id: args.id,
        status: result.status,
        node: result.after
          ? enrichWebpageNode(store.workspaceRoot, result.after)
          : undefined,
      },
    };
  },
};

export const aciSemanticTree: BuiltinTool<SemanticTreeArgs> = {
  name: 'aci_semantic_tree',
  ...ACI_SEMANTIC_TREE_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    if (!isOptionalString(args.root_id)) return invalidArgs('root_id must be a string when provided');
    if (args.root_id !== undefined && !isNonEmptyString(args.root_id)) {
      return invalidArgs('root_id must be a non-empty string when provided');
    }
    const depth = boundedInteger(args.max_depth, undefined, 0, MAX_SEMANTIC_DEPTH);
    if (depth === null) return invalidArgs(`max_depth must be an integer from 0 to ${MAX_SEMANTIC_DEPTH}`);
    const maxNodes = boundedInteger(
      args.max_nodes,
      DEFAULT_SEMANTIC_LIMIT,
      1,
      MAX_SEMANTIC_LIMIT,
    );
    if (maxNodes === null) return invalidArgs(`max_nodes must be an integer from 1 to ${MAX_SEMANTIC_LIMIT}`);

    const store = ctx.aciFor(ctx.session.meta.workspace_id);
    const tree = args.root_id
      ? store.semantic.getSubtree(args.root_id, depth, maxNodes)
      : store.semantic.getForest(maxNodes);
    if (args.root_id && tree.nodes.length === 0) {
      return toolError(
        A5ErrorCode.TOOL_NOT_FOUND,
        `ACI semantic node not found: ${args.root_id}`,
        { root_id: args.root_id },
      );
    }
    return {
      type: 'ok',
      content: {
        workspace_id: ctx.session.meta.workspace_id,
        ...(args.root_id ? { root_id: args.root_id } : {}),
        nodes: tree.nodes,
        truncated: tree.truncated,
      },
    };
  },
};

function enrichWebpageNode(workspaceRoot: string, node: AciContextNode): AciContextNode & {
  url?: string;
  title?: string;
} {
  if (node.source !== 'webpage') return node;
  const meta = readWebpageArchiveMeta(workspaceRoot, node.id);
  return meta ? { ...node, ...meta } : node;
}

function parseContextCursor(
  value: unknown,
): { updated_at: string; id: string } | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.updated_at === 'string' && typeof value.id === 'string'
    ? { updated_at: value.updated_at, id: value.id }
    : undefined;
}

function boundedInteger(
  value: unknown,
  fallback: number | undefined,
  min: number,
  max: number,
): number | undefined | null {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidArgs(message: string): ToolResult {
  return toolError(A5ErrorCode.TOOL_INVALID_ARGS, message, { reason: 'invalid_arguments' });
}

function toolError(
  code: A5ErrorCode,
  message: string,
  details: Record<string, unknown>,
  retryable = false,
): ToolResult {
  return {
    type: 'error',
    error: {
      code,
      source: 'tool',
      retryable,
      message,
      details,
    },
  };
}
