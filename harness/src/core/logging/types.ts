// Log record schema.
//
// Persisted per-day: `<logs-dir>/<YYYY-MM-DD>.jsonl`. Older than N days are
// gzipped on daemon startup. `trace_id` + `span_id` carry OpenTelemetry-style
// causality; queries like "grep one user query's whole tree" rely on them.

import type { A5Error } from '@a5/sdk';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogSource =
  | 'harness'   // daemon lifecycle, workspace/session manager
  | 'plugin'   // plugin hooks/tools (routed from pluginHost via main/log)
  | 'tool'     // builtin tool dispatch (bash, read, …)
  | 'model'    // ReAct engine: context truncate, model.call, etc.
  | 'hook'     // system hooks (steering middleware, mentioned tracker)
  | 'aci'      // AciStore mutations
  | 'react';   // ReAct engine turn lifecycle (turn.start / turn.end)

export interface LogLine {
  ts: string;                   // ISO 8601 with ms
  level: LogLevel;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  workspace_id: string;
  session_id?: string;
  source: LogSource;
  /** e.g. plugin name, tool name, model name. */
  source_detail?: string;
  /** Short event identifier — `tool.call`, `hook.dispatch`, `permission.check`. */
  event: string;
  message?: string;
  fields?: Record<string, unknown>;
  error?: A5Error;
}
