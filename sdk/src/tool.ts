// @a5/sdk/tool
// Tool definition layer. ReAct engine converts these to model
// tool definitions via `toSdkToolDefinitions()`; the
// `input_schema` field is forwarded verbatim.

import type { A5Error } from './error.js';
import {
  normalizeAnnotations,
  type Annotations,
} from './annotations.js';

/**
 * Minimal JSON Schema subset accepted as tool input schema.
 * v0 keeps this open-ended; v1 may switch to `json-schema-to-ts` for sharper
 * `TArgs` inference.
 */
export interface JSONSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: readonly string[];
  items?: JSONSchema | JSONSchema[];
  enum?: readonly unknown[];
  const?: unknown;
  default?: unknown;
  oneOf?: readonly JSONSchema[];
  anyOf?: readonly JSONSchema[];
  allOf?: readonly JSONSchema[];
  additionalProperties?: boolean | JSONSchema;
  // Open-ended — JSON Schema has many keywords; declare-as-needed pattern.
  [key: string]: unknown;
}

/**
 * Per-call context handed to the tool's `handler`. Provided by ReAct engine
 * for builtin / plugin tools; populated by harness/mcp for
 * MCP tools.
 */
export interface ToolCallContext {
  trace_id: string;
  span_id: string;
  workspace_id: string;
  session_id: string;
  tool_use_id: string;
  /** Per-invocation cancellation; pluginHost reconstructs it from IPC cancellation. */
  abort?: AbortSignal;
  /** Lightweight structured logger; writes go to LogWriter. */
  log: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

/**
 * A tool the model can invoke.
 *
 * `name` is the full namespaced name:
 *   - builtin: bare name (`bash`, `read`, `skill`, `web_fetch`)
 *   - plugin:  `<plugin>_<tool>` (e.g. `memory_read`)
 *   - mcp:     `mcp__<server>__<tool>` (e.g. `mcp__notion__search_pages`)
 *
 * `handler` is required for builtin / plugin tools and absent for MCP tools
 * (dispatched by harness/mcp `callMcpTool`).
 */
export interface ToolDefinition<TArgs = unknown, TResult = unknown> {
  name: string;
  description: string;
  input_schema: JSONSchema;
  handler?: (
    args: TArgs,
    ctx: ToolCallContext,
  ) => Promise<TResult | AnnotatedToolOutput<TResult>>;
}

export interface AnnotatedToolOutput<T = unknown> {
  readonly __a5_annotated_tool_output: true;
  content: T;
  annotations: Annotations;
}

export type ToolResult =
  | { type: 'ok'; content: unknown; annotations?: Annotations }
  | { type: 'error'; error: A5Error };

export function annotated<T>(
  content: T,
  annotations: Annotations,
): AnnotatedToolOutput<T> {
  return {
    __a5_annotated_tool_output: true,
    content,
    annotations,
  };
}

export function isAnnotatedToolOutput(
  value: unknown,
): value is AnnotatedToolOutput {
  const marked =
    typeof value === 'object' &&
    value !== null &&
    (value as { __a5_annotated_tool_output?: unknown })
      .__a5_annotated_tool_output === true;
  if (!marked) return false;

  if (!Object.hasOwn(value, 'content')) {
    throw new TypeError('annotated tool output must include content');
  }
  if (!Object.hasOwn(value, 'annotations')) {
    throw new TypeError('annotated tool output must include annotations');
  }
  const annotations = normalizeAnnotations(
    (value as { annotations?: unknown }).annotations,
  );
  if (annotations === undefined) {
    throw new TypeError('annotated tool output must include annotations');
  }
  return true;
}

export function ok<T>(content: T, annotations?: Annotations): ToolResult {
  return {
    type: 'ok',
    content,
    ...(annotations !== undefined ? { annotations } : {}),
  };
}

export function err(error: A5Error): ToolResult {
  return { type: 'error', error };
}
