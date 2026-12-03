// MCP tool aggregation + dispatch.
//
// Public surface:
//   - `listMcpTools(runtime, filterCtx)` returns `ToolDefinition[]` with names
//     prefixed `mcp__<server>__<tool>`. Filters are applied here so tools that
//     fail the workspace/session allow/block lists never reach the model.
//   - `callMcpTool(runtime, fullName, args, ctx)` parses the prefix, dispatches
//     to the right server, and wraps the result/error in `ToolResult`.
//
// The aggregation eagerly opens connections to each configured server (via
// the A5-owned runtime's lazy `listTools`). Failures on individual servers are surfaced
// as `workspace.source.disconnected`-style logs at the caller's discretion
// they DO NOT abort the whole list. The result simply omits that server's
// tools.

import {
  A5ErrorCode,
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
} from '@a5/sdk';
import { WorkspaceMcpRuntime } from './manager.js';
import type { ServerToolInfo } from './runtime.js';
import { isAllowed, type FilterContext } from './filter.js';
import { toA5Error } from './error.js';
import { waitWithAbort } from '../shared/abort.js';
import {
  renderMcpConfigurationMissing,
  renderMcpInvalidToolName,
  renderMcpToolDescription,
  renderMcpToolReturnedError,
} from '../prompts.js';

export const MCP_TOOL_PREFIX = 'mcp__';

export async function listMcpTools(
  mcpRuntime: WorkspaceMcpRuntime,
  extraFilter?: FilterContext,
): Promise<ToolDefinition[]> {
  const runtime = await mcpRuntime.ensure();
  if (!runtime) return [];

  const filterCtx: FilterContext = {
    workspace: mcpRuntime.workspaceFilter,
    ...(extraFilter?.session ? { session: extraFilter.session } : {}),
  };

  const out: ToolDefinition[] = [];
  for (const server of mcpRuntime.listServerNames()) {
    let tools: ServerToolInfo[];
    try {
      tools = await runtime.listTools(server, { includeSchema: true });
    } catch (error) {
      // A server that won't connect is a non-fatal source
      // disconnect; log it and omit only that server's tools.
      mcpRuntime.reportServerFailure(server, 'list_tools', error);
      continue;
    }
    for (const t of tools) {
      const fullName = `${MCP_TOOL_PREFIX}${server}__${t.name}`;
      if (!isAllowed(fullName, filterCtx)) continue;
      out.push({
        name: fullName,
        description:
          t.description ?? renderMcpToolDescription(server, t.name),
        input_schema:
          (t.inputSchema as ToolDefinition['input_schema']) ?? {
            type: 'object',
            properties: {},
          },
        // No `handler` — dispatch is via `callMcpTool` based on the prefix.
      });
    }
  }
  return out;
}

export async function callMcpTool(
  mcpRuntime: WorkspaceMcpRuntime,
  fullName: string,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
): Promise<ToolResult> {
  ctx.abort?.throwIfAborted();
  const parsed = parseFullName(fullName);
  if (!parsed) {
    return {
      type: 'error',
      error: {
        code: A5ErrorCode.TOOL_NOT_FOUND,
        source: 'tool',
        retryable: false,
        message: renderMcpInvalidToolName(fullName),
      },
    };
  }
  const runtime = await waitWithAbort(mcpRuntime.ensure(), ctx.abort);
  ctx.abort?.throwIfAborted();
  if (!runtime) {
    return {
      type: 'error',
      error: {
        code: A5ErrorCode.TOOL_NOT_FOUND,
        source: 'tool',
        retryable: false,
        message: renderMcpConfigurationMissing(parsed.server),
      },
    };
  }
  if (!mcpRuntime.listServerNames().includes(parsed.server)) {
    return {
      type: 'error',
      error: {
        code: A5ErrorCode.TOOL_NOT_FOUND,
        source: 'tool',
        retryable: false,
        message: renderMcpConfigurationMissing(parsed.server),
      },
    };
  }
  try {
    const content = await runtime.callTool(parsed.server, parsed.tool, { args, signal: ctx.abort });
    if (
      content &&
      typeof content === 'object' &&
      (content as { isError?: unknown }).isError === true
    ) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: renderMcpToolReturnedError(fullName),
          details: { server: parsed.server, content },
        },
      };
    }
    return { type: 'ok', content };
  } catch (err) {
    if (ctx.abort?.aborted) throw err;
    mcpRuntime.reportServerFailure(parsed.server, 'call_tool', err);
    return {
      type: 'error',
      error: toA5Error(err, parsed.server, parsed.tool),
    };
  }
}

export function parseFullName(
  fullName: string,
): { server: string; tool: string } | null {
  if (!fullName.startsWith(MCP_TOOL_PREFIX)) return null;
  const rest = fullName.slice(MCP_TOOL_PREFIX.length);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep >= rest.length - 2) return null;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}
