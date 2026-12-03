// @a5/sdk/events/session
// 8 session lifecycle event payloads. Field names match
// hook bus dispatch signatures exactly.

import type { LLMMessage, LLMResponse } from '../llm.js';
import type { A5Error } from '../error.js';
import type { ToolResult } from '../tool.js';

export interface SessionStartPayload {
  session_id: string;
  workspace_id: string;
  type: 'interactive' | 'autonomous';
  /** Required for autonomous sessions: identifies the plugin that spawned. */
  spawner?: { plugin: string; reason: string };
  /** Frozen system prompt snapshot at session start. */
  initial_system_prompt: string;
}

export interface SessionUserMessagePayload {
  workspace_id: string;
  session_id: string;
  message: string;
  turn_id: string;
}

export interface SessionBeforeModelCallPayload {
  workspace_id: string;
  session_id: string;
  /** Full message list about to be sent to the LLM (post-steering injection). */
  messages: LLMMessage[];
  model: string;
  turn_id: string;
}

export interface SessionAfterModelCallPayload {
  workspace_id: string;
  session_id: string;
  response: LLMResponse;
  stop_reason:
    | 'end_turn'
    | 'max_tokens'
    | 'tool_use'
    | 'stop_sequence'
    | 'pause_turn'
    | 'refusal'
    | 'error';
  turn_id: string;
}

export interface SessionPreToolUsePayload {
  workspace_id: string;
  session_id: string;
  /** Full namespaced tool name (`bash`, `memory_read`, `mcp__notion__search_pages`). */
  tool_name: string;
  tool_args: Record<string, unknown>;
  tool_use_id: string;
  turn_id: string;
}

export interface SessionPostToolUsePayload {
  workspace_id: string;
  session_id: string;
  tool_name: string;
  tool_args: Record<string, unknown>;
  tool_result: ToolResult;
  tool_use_id: string;
  turn_id: string;
}

export interface SessionErrorPayload {
  workspace_id: string;
  session_id: string;
  error: A5Error;
  turn_id: string;
}

export interface SessionStopPayload {
  workspace_id: string;
  session_id: string;
  stop_reason:
    | SessionAfterModelCallPayload['stop_reason']
    | 'user_cancel'
    | 'shutdown';
  turn_id: string;
}
