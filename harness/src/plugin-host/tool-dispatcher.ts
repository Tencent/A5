// Plugin tool dispatch.
//
// Wraps a plugin's tool handler call:
//   - looks up via registry
//   - converts thrown errors into A5Error/ToolResult shape
//   - leaves OK results to the caller to wrap into `{type:'ok', content}`
//
// Hard timeout per-tool is **not** applied here in v0; ReAct engine (Phase 4)
// owns the per-call deadline so it can match the LLM's max-tokens budget.

import {
  A5ErrorCode,
  isAnnotatedToolOutput,
  normalizeAnnotations,
} from '@a5/sdk';
import type {
  A5Error,
  ToolCallContext,
  ToolResult,
} from '@a5/sdk';
import { runWithPlugin } from '@a5/sdk/runtime';
import { toGuardedA5Error } from '../react/error/guarded.js';
import type { PluginRegistry } from './registry.js';

export interface DispatchToolInput {
  registry: PluginRegistry;
  name: string;
  args: unknown;
  ctx: ToolCallContext;
  callerInvocationToken?: string;
}

export async function dispatchPluginTool(
  input: DispatchToolInput,
): Promise<ToolResult> {
  const resolved = input.registry.resolveTool(input.name);
  if (!resolved) {
    return {
      type: 'error',
      error: {
        code: A5ErrorCode.TOOL_NOT_FOUND,
        source: 'tool',
        retryable: false,
        message: `plugin tool not registered: ${input.name}`,
      } satisfies A5Error,
    };
  }
  try {
    input.ctx.abort?.throwIfAborted();
    const result = await runWithPlugin(
      resolved.plugin.manifest.name,
      () => resolved.handler(input.args as never, input.ctx),
      input.callerInvocationToken
        ? { callerInvocationToken: input.callerInvocationToken }
        : undefined,
    );
    input.ctx.abort?.throwIfAborted();
    if (isAnnotatedToolOutput(result)) {
      return {
        type: 'ok',
        content: result.content,
        annotations: normalizeAnnotations(result.annotations),
      };
    }
    return { type: 'ok', content: result };
  } catch (err) {
    const error = toGuardedA5Error(err, { kind: 'tool', source: 'tool' });
    return {
      type: 'error',
      error: {
        ...error,
        ...(err instanceof Error ? { cause: serializeToolCause(err) } : {}),
        code: A5ErrorCode.TOOL_EXECUTION_FAILED,
        source: 'tool',
        retryable: false,
        details: { ...error.details, tool: input.name },
      } satisfies A5Error,
    };
  }
}

function serializeToolCause(error: Error, depth = 0): NonNullable<A5Error['cause']> {
  return {
    name: error.name,
    message: error.message,
    ...(error.stack ? { stack: error.stack } : {}),
    ...(error.cause !== undefined && depth < 2 ? {
      cause: serializeToolCause(error.cause instanceof Error ? error.cause : new Error(String(error.cause)), depth + 1),
    } : {}),
  };
}
