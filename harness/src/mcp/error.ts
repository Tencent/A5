// MCP error → A5Error mapping.
//
// The MCP SDK surfaces transport failures as a mix of typed and platform
// errors. Keep the public A5 classification stable at this boundary.

import { A5ErrorCode, type A5Error } from '@a5/sdk';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import {
  renderMcpPublicError,
  renderMcpToolUnavailable,
} from '../prompts.js';

const TIMEOUT_MARKERS = [/timed? ?out/i, /timeout/i];
const DISCONNECT_MARKERS = [
  /ECONNREFUSED/,
  /ECONNRESET/,
  /not connected/i,
  /transport closed/i,
  /process exited/i,
  /spawn .* ENOENT/,
];
const AUTH_MARKERS = [/unauthor/i, /forbidden/i, /401\b/, /403\b/];
const SCHEMA_MARKERS = [/invalid (?:input|params)/i, /schema/i];

export function toA5Error(
  err: unknown,
  serverName: string,
  toolName = 'requested tool',
): A5Error {
  const msg = err instanceof Error ? err.message : String(err);
  const details: Record<string, unknown> = { server: serverName };
  if (err instanceof Error && err.stack) {
    details['stack_tail'] = err.stack.split('\n').slice(0, 4).join('\n');
  }

  if (
    (err instanceof McpError && err.code === ErrorCode.RequestTimeout) ||
    TIMEOUT_MARKERS.some((re) => re.test(msg))
  ) {
    return {
      code: A5ErrorCode.TOOL_TIMEOUT,
      source: 'tool',
      retryable: true,
      message: renderMcpPublicError('timeout', serverName),
      details,
    };
  }
  if (
    (err instanceof McpError && err.code === ErrorCode.ConnectionClosed) ||
    DISCONNECT_MARKERS.some((re) => re.test(msg))
  ) {
    return {
      code: A5ErrorCode.SOURCE_DISCONNECTED,
      source: 'source',
      retryable: true,
      message: renderMcpPublicError('disconnected', serverName),
      details,
    };
  }
  if (err instanceof McpError && err.code === ErrorCode.MethodNotFound) {
    return {
      code: A5ErrorCode.TOOL_NOT_FOUND,
      source: 'tool',
      retryable: false,
      message: renderMcpToolUnavailable(serverName, toolName),
      details,
    };
  }
  if (
    err instanceof UnauthorizedError ||
    ((err instanceof StreamableHTTPError || err instanceof SseError) &&
      (err.code === 401 || err.code === 403)) ||
    AUTH_MARKERS.some((re) => re.test(msg))
  ) {
    return {
      code: A5ErrorCode.TOOL_PERMISSION_DENIED,
      source: 'tool',
      retryable: false,
      message: renderMcpPublicError('authorization', serverName),
      details,
    };
  }
  if (
    (err instanceof McpError &&
      (err.code === ErrorCode.InvalidParams ||
        err.code === ErrorCode.InvalidRequest)) ||
    SCHEMA_MARKERS.some((re) => re.test(msg))
  ) {
    return {
      code: A5ErrorCode.TOOL_INVALID_ARGS,
      source: 'tool',
      retryable: false,
      message: renderMcpPublicError('invalid_arguments', serverName),
      details,
    };
  }
  return {
    code: A5ErrorCode.TOOL_EXECUTION_FAILED,
    source: 'tool',
    retryable: false,
    message: renderMcpPublicError('execution_failed', serverName),
    details,
  };
}
