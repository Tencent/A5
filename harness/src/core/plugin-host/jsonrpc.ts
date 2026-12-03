// JSON-RPC 2.0 framing for the main ⇄ pluginHost channel.
//
// Node's IPC channel (`child.send` / `process.on('message')`) is message-based
// and uses structured clone, so we don't need byte-level framing — every
// `.send()` delivers one full object atomically. The envelope below is the
// JSON-RPC shape on top of that delivery.
//
// Two notable constraints from structured clone:
//   - Functions are NOT cloneable (DataCloneError). Manifests sent across
//     the channel must be sanitized first; see `sanitizeForIpc()`.
//   - Class instances lose their prototype on the receiving side. Treat all
//     IPC payloads as plain data on receipt.

export const JSON_RPC_VERSION = '2.0';

// ─── envelope types ────────────────────────────────────────────────────────

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: P;
}

export interface JsonRpcResultResponse<R = unknown> {
  jsonrpc: '2.0';
  id: number | string;
  result: R;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse<R = unknown> =
  | JsonRpcResultResponse<R>
  | JsonRpcErrorResponse;

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: '2.0';
  method: string;
  params?: P;
}

export type JsonRpcEnvelope =
  | JsonRpcRequest
  | JsonRpcResponse
  | JsonRpcNotification;

// ─── classifiers ───────────────────────────────────────────────────────────

export function isJsonRpcRequest(v: unknown): v is JsonRpcRequest {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as JsonRpcRequest).jsonrpc === JSON_RPC_VERSION &&
    typeof (v as JsonRpcRequest).method === 'string' &&
    ('id' in v)
  );
}

export function isJsonRpcResponse(v: unknown): v is JsonRpcResponse {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as JsonRpcResponse).jsonrpc === JSON_RPC_VERSION &&
    'id' in v &&
    ('result' in v || 'error' in v)
  );
}

export function isJsonRpcNotification(v: unknown): v is JsonRpcNotification {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as JsonRpcNotification).jsonrpc === JSON_RPC_VERSION &&
    typeof (v as JsonRpcNotification).method === 'string' &&
    !('id' in v)
  );
}

// ─── well-known error codes ────────────────────────────────────────────────

export const JsonRpcErrorCode = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  // A5 reserves -32100 for "any A5 business error"; refine via A5Error in
  // `data`.
  A5_ERROR: -32100,
} as const;

// ─── sanitizer ─────────────────────────────────────────────────────────────

/**
 * Deep-clone an arbitrary value, dropping properties whose value is a function
 * (functions aren't structured-cloneable). Used before sending plugin manifests
 * over the channel — `ToolDefinition.handler`, `SourceContract.subscribe`,
 * `PluginManifest.onUnload` all need stripping.
 *
 * Symbols, classes, Maps/Sets/Dates/etc. are preserved by structured clone
 * itself; we only have to deal with functions.
 */
export function sanitizeForIpc<T>(value: T): T {
  return sanitize(value, new WeakMap()) as T;
}

function sanitize(v: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof v === 'function') return undefined;
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v as object)) return seen.get(v as object);

  if (Array.isArray(v)) {
    const out: unknown[] = [];
    seen.set(v as object, out);
    for (const item of v) {
      const cleaned = sanitize(item, seen);
      out.push(cleaned);
    }
    return out;
  }

  const out: Record<string, unknown> = {};
  seen.set(v as object, out);
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'function') continue;
    const cleaned = sanitize(val, seen);
    // Drop keys whose value sanitized to undefined (cleaner JSON).
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}
