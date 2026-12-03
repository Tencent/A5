// @a5/sdk/error
// `A5Error` is the cross-boundary error shape used at ACP / IPC / permission borders.
// Inside a single process, prefer plain `Error` or result-style objects.

export type A5ErrorSource =
  | 'tool'
  | 'model'
  | 'hook'
  | 'source'
  | 'plugin'
  | 'harness';

/**
 * Serializable error envelope.
 * `cause` chain is capped at 3 levels when crossing ACP / IPC. Use {@link truncateCauseChain} before sending.
  */
export interface A5Error {
  code: A5ErrorCode;
  source: A5ErrorSource;
  retryable: boolean;
  message: string;
  details?: Record<string, unknown>;
  cause?: A5Error | SerializedNativeError;
}

export interface SerializedNativeError {
  name: string;
  message: string;
  stack?: string;
}

/**
 * Error code registry. Stored as `as const` object (not `const enum`) so
 * `isolatedModules` and cross-package inlining stay safe; serialized form
 * is the dot-separated lowercase string (e.g. `"tool.not_found"`).
 */
export const A5ErrorCode = {
  // tool.*
  TOOL_NOT_FOUND:         'tool.not_found',
  TOOL_NOT_VISIBLE:       'tool.not_visible',
  TOOL_PERMISSION_DENIED: 'tool.permission_denied',
  TOOL_TIMEOUT:           'tool.timeout',
  TOOL_INVALID_ARGS:      'tool.invalid_args',
  TOOL_EXECUTION_FAILED:  'tool.execution_failed',
  // model.*
  MODEL_RATE_LIMITED:     'model.rate_limited',
  MODEL_CONTEXT_OVERFLOW: 'model.context_overflow',
  MODEL_INVALID_RESPONSE: 'model.invalid_response',
  // hook.*
  HOOK_TIMEOUT:           'hook.timeout',
  HOOK_INTERNAL_ERROR:    'hook.internal_error',
  HOOK_BLOCKED:           'hook.blocked',
  // source.*
  SOURCE_DISCONNECTED:    'source.disconnected',
  SOURCE_REPLAY_FAILED:   'source.replay_failed',
  // plugin.*
  PLUGIN_CRASHED:         'plugin.crashed',
  PLUGIN_OVERLOADED:      'plugin.overloaded',
  PLUGIN_NOT_REGISTERED:  'plugin.not_registered',
  // harness.*
  HARNESS_INTERNAL:       'harness.internal',
} as const;

export type A5ErrorCode = (typeof A5ErrorCode)[keyof typeof A5ErrorCode];

/** Max depth for `cause` chain across ACP / IPC boundaries. */
export const A5_ERROR_CAUSE_MAX_DEPTH = 3;

const A5_ERROR_SOURCES: ReadonlySet<A5ErrorSource> = new Set([
  'tool',
  'model',
  'hook',
  'source',
  'plugin',
  'harness',
]);

/**
 * Truncate `cause` chain to {@link A5_ERROR_CAUSE_MAX_DEPTH} levels.
 * The cut point's `cause` is replaced with `CauseTruncated` and
 * `details.cause_truncated = true` is added at the cut point.
 */
export function truncateCauseChain(err: A5Error, depth = 0): A5Error {
  if (!err.cause) return err;
  if (depth >= A5_ERROR_CAUSE_MAX_DEPTH - 1) {
    return {
      ...err,
      cause: { name: 'CauseTruncated', message: '[cause chain truncated]' },
      details: { ...(err.details ?? {}), cause_truncated: true },
    };
  }
  if (isA5Error(err.cause)) {
    return { ...err, cause: truncateCauseChain(err.cause, depth + 1) };
  }
  return err;
}

export function isA5Error(value: unknown): value is A5Error {
  if (!isRecord(value)) return false;
  return (
    typeof value['code'] === 'string' &&
    isA5ErrorSource(value['source']) &&
    typeof value['retryable'] === 'boolean' &&
    typeof value['message'] === 'string' &&
    (value['details'] === undefined || isRecord(value['details']))
  );
}

/**
 * Extract an A5Error from a thrown cross-boundary value.
 *
 * Uses `error.data` directly. The two nested forms are accepted while
 * older ACP (`a5Error`) and IPC (`a5_error`) producers are still in the wild.
 */
export function extractA5Error(value: unknown): A5Error | undefined {
  return extractA5ErrorInner(value, new Set<object>(), 0);
}

function extractA5ErrorInner(
  value: unknown,
  seen: Set<object>,
  depth: number,
): A5Error | undefined {
  if (isA5Error(value)) return value;
  if (!isRecord(value) || seen.has(value) || depth >= A5_ERROR_CAUSE_MAX_DEPTH) {
    return undefined;
  }
  seen.add(value);

  const data = value['data'];
  if (isA5Error(data)) return data;
  if (isRecord(data)) {
    const canonicalIpc = data['a5_error'];
    if (isA5Error(canonicalIpc)) return canonicalIpc;

    const legacyAcp = data['a5Error'];
    if (isA5Error(legacyAcp)) return legacyAcp;
  }

  return extractA5ErrorInner(value['cause'], seen, depth + 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isA5ErrorSource(value: unknown): value is A5ErrorSource {
  return (
    typeof value === 'string' &&
    A5_ERROR_SOURCES.has(value as A5ErrorSource)
  );
}
