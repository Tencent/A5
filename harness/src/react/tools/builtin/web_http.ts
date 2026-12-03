import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import { envPositiveInt } from '../../../shared/env.js';

export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 10_000;

export function resolveWebFetchTimeoutMs(): number {
  return envPositiveInt('A5_WEB_FETCH_TIMEOUT_MS') ??
    envPositiveInt('A5_WEB_TIMEOUT_MS') ??
    DEFAULT_WEB_FETCH_TIMEOUT_MS;
}

export function resolveWebSearchTimeoutMs(): number {
  return envPositiveInt('A5_WEB_SEARCH_TIMEOUT_MS') ??
    envPositiveInt('A5_WEB_TIMEOUT_MS') ??
    DEFAULT_WEB_SEARCH_TIMEOUT_MS;
}

export function toolError(
  code: A5ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): ToolResult {
  return {
    type: 'error',
    error: {
      code,
      source: 'tool',
      retryable: code === A5ErrorCode.TOOL_EXECUTION_FAILED,
      message,
      ...(details ? { details } : {}),
    },
  };
}

export function missingKeyError(): ToolResult {
  return toolError(
    A5ErrorCode.TOOL_INVALID_ARGS,
    'Jina API key not configured. Add the snippet below to `~/.config/a5/config.json` ' +
      '(chmod 600), then restart the daemon:\n\n' +
      '  "jina": {\n    "api_key": "jina_…"\n  }\n\n' +
      'Get a key at https://jina.ai/?sui=apikey',
    { config_path: '~/.config/a5/config.json', missing_field: 'jina.api_key' },
  );
}

export function statusFromError(err: Error): number | undefined {
  const m = /status=(\d+)/.exec(err.message);
  return m ? Number(m[1]) : undefined;
}

export function httpErrorToTool(
  err: Error,
  context: Record<string, unknown>,
  timeoutMs = resolveWebFetchTimeoutMs(),
): ToolResult {
  const msg = err.message;
  if (/timeout|abort/i.test(msg)) {
    return toolError(A5ErrorCode.TOOL_EXECUTION_FAILED, `Jina request timed out (${timeoutMs} ms)`, {
      ...context,
      kind: 'timeout',
    });
  }
  const status = statusFromError(err);
  if (status !== undefined) {
    const kind =
      status === 401 ? 'unauthorized' :
      status === 402 ? 'payment_required' :
      status === 429 ? 'rate_limited' :
      'http_error';
    return toolError(A5ErrorCode.TOOL_EXECUTION_FAILED, `Jina returned HTTP ${status}`, {
      ...context,
      status,
      kind,
    });
  }
  return toolError(A5ErrorCode.TOOL_EXECUTION_FAILED, `Jina request failed: ${msg}`, {
    ...context,
    kind: 'network',
  });
}

export async function fetchJson(
  url: string,
  init: RequestInit & { headers: Record<string, string>; signal?: AbortSignal },
  timeoutMs: number,
): Promise<unknown> {
  return (await fetchWithTimeout(url, init, timeoutMs)).json();
}

/**
 * Fetch with a hard timeout, abort-signal propagation, and no implicit redirect
 * following. Throws `Error('status=NNN')` on non-2xx so callers can classify
 * provider failures without coupling to `Response`.
  */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit & { headers: Record<string, string>; signal?: AbortSignal },
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  let res: Response;
  try {
    const { signal, ...rest } = init;
    signal?.throwIfAborted();
    res = await fetch(url, {
      ...rest, redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal,
    });
  } finally {
    clearTimeout(t);
  }
  if (!res.ok) {
    throw new Error(`status=${res.status}`);
  }
  return res;
}
