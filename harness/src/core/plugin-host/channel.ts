// Generic JSON-RPC peer over a Node IPC channel.
//
// Used on both sides (main + pluginHost). Bidirectional: this peer can both
// send `request()` / `notify()` AND register handlers for incoming requests /
// notifications.
//
// Routing model:
//   - request handlers are keyed by method string → `(params) => Promise<result>`
//   - notification handlers are keyed by method string → `(params) => void`
//   - response correlation by numeric id (auto-incremented)

import { EventEmitter } from 'node:events';
import { extractA5Error, truncateCauseChain, type A5Error } from '@a5/sdk';
import { toGuardedA5Error } from '../../react/error/guarded.js';
import {
  JSON_RPC_VERSION,
  JsonRpcErrorCode,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  type JsonRpcEnvelope,
  type JsonRpcErrorResponse,
  type JsonRpcRequest,
  type JsonRpcResultResponse,
} from './jsonrpc.js';

/** Send/Recv pair backing the channel (works for `process` or `ChildProcess`). */
export interface IpcDuplex {
  send(message: unknown): boolean | void;
  on(event: 'message', cb: (msg: unknown) => void): unknown;
  off(event: 'message', cb: (msg: unknown) => void): unknown;
  on(event: 'exit' | 'disconnect' | 'error', cb: (...args: unknown[]) => void): unknown;
}

export type RequestHandler = (
  params: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown> | unknown;

export type NotificationHandler = (
  params: Record<string, unknown>,
) => void | Promise<void>;

export interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timeoutHandle?: NodeJS.Timeout;
  abortSignal?: AbortSignal;
  onAbort?: () => void;
  cancellation?: { reason: unknown };
}

function cleanupPendingRequest(pending: PendingRequest): void {
  if (pending.timeoutHandle) clearTimeout(pending.timeoutHandle);
  if (pending.abortSignal && pending.onAbort) {
    pending.abortSignal.removeEventListener('abort', pending.onAbort);
  }
}

export interface ChannelOptions {
  /** Override default request timeout (ms). 0 disables timeout. */
  defaultTimeoutMs?: number;
  /** Tag for log messages — e.g. 'main', 'pluginHost'. */
  label?: string;
}

export class IpcChannel extends EventEmitter {
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private requestHandlers = new Map<string, RequestHandler>();
  private notificationHandlers = new Map<string, NotificationHandler>();
  private activeRequests = new Map<string | number, AbortController>();
  private closed = false;
  private readonly defaultTimeoutMs: number;
  private readonly label: string;

  constructor(
    private readonly duplex: IpcDuplex,
    opts: ChannelOptions = {},
  ) {
    super();
    // Default 300 s preserves the existing envelope budget. Autonomous Agent
    // turns are no longer held in a request; submission, query, and cancel are
    // short RPCs over this same channel.
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 300_000;
    this.label = opts.label ?? 'ipc';
    duplex.on('message', this.handleMessage);
  }

  // ── registration ────────────────────────────────────────────────────────

  onRequest(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.notificationHandlers.set(method, handler);
  }

  // ── sending ─────────────────────────────────────────────────────────────

  /**
   * Send a JSON-RPC request and await its response.
   * Times out via {@link ChannelOptions.defaultTimeoutMs} unless explicitly
   * overridden (set `timeoutMs: 0` for no timeout). With waitForCancellation,
   * Stop/deadline requests cancellation but retains the wait until the handler
   * responds or the channel fails, so cleanup still owns its execution lease.
 */
  async request<R = unknown>(
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal; waitForCancellation?: boolean } = {},
  ): Promise<R> {
    if (this.closed) {
      throw new Error(`[${this.label}] channel is closed (${method})`);
    }
    if (opts.signal?.aborted) {
      throw opts.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const id = this.nextId++;
    const env: JsonRpcRequest = {
      jsonrpc: JSON_RPC_VERSION,
      id,
      method,
      params,
    };
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const promise = new Promise<R>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve: (v) => resolve(v as R),
        reject,
      };
      const cancel = (reason: unknown): void => {
        if (this.pending.get(id) !== pending || pending.cancellation) return;
        cleanupPendingRequest(pending);
        if (opts.waitForCancellation) {
          pending.cancellation = { reason };
          this.notify('$/cancelRequest', { id });
          return;
        }
        this.pending.delete(id);
        this.notify('$/cancelRequest', { id });
        reject(reason);
      };
      if (timeoutMs > 0) {
        pending.timeoutHandle = setTimeout(() => {
          cancel(
            new Error(
              `[${this.label}] ${method} timed out after ${timeoutMs} ms`,
            ),
          );
        }, timeoutMs);
      }
      if (opts.signal) {
        pending.abortSignal = opts.signal;
        pending.onAbort = () => {
          cancel(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        opts.signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      this.pending.set(id, pending);
    });
    this.duplex.send(env);
    return promise;
  }

  /** Fire-and-forget. */
  notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    this.duplex.send({
      jsonrpc: JSON_RPC_VERSION,
      method,
      params,
    });
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  /**
   * Reject all pending requests with `reason`. Called when the peer
   * disconnects (e.g., pluginHost crash) so callers see an immediate failure
   * instead of hanging until timeout.
 */
  failPendingRequests(reason: Error): void {
    for (const [id, p] of this.pending) {
      cleanupPendingRequest(p);
      p.reject(reason);
      void id;
    }
    this.pending.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.duplex.off('message', this.handleMessage);
    this.failPendingRequests(new Error(`[${this.label}] channel closed`));
    for (const controller of this.activeRequests.values()) controller.abort();
    this.activeRequests.clear();
  }

  // ── inbound ─────────────────────────────────────────────────────────────

  private handleMessage = (msg: unknown): void => {
    if (isJsonRpcResponse(msg)) {
      this.handleResponse(msg);
      return;
    }
    if (isJsonRpcRequest(msg)) {
      void this.handleRequest(msg);
      return;
    }
    if (isJsonRpcNotification(msg)) {
      void this.handleNotification(msg);
      return;
    }
    // Unknown shape — log via emit, don't crash the channel.
    this.emit('protocol-error', new Error(
      `[${this.label}] unrecognized message: ${stringifyShort(msg)}`,
    ));
  };

  private handleResponse(
    resp: JsonRpcResultResponse | JsonRpcErrorResponse,
  ): void {
    if (resp.id === null) return; // error to unknown request
    const id = typeof resp.id === 'string' ? Number(resp.id) : resp.id;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    cleanupPendingRequest(pending);
    if ('error' in resp) {
      // 标准 A5Error 随 `data.a5_error` 透传（L4，），调用层按需读取。
      const err = new Error(resp.error.message);
      Object.assign(err, { code: resp.error.code, data: resp.error.data });
      const structured = extractA5Error(err);
      // Expected aborts retain the original Stop/deadline reason. A cleanup
      // failure must survive cancellation with its remote stack/cause intact.
      pending.reject(pending.cancellation
        ? isCancellationFailure(structured) ? pending.cancellation.reason : structured ?? err
        : err);
    } else if (pending.cancellation && !isCleanupFailureResult(resp.result)) {
      pending.reject(pending.cancellation.reason);
    } else {
      pending.resolve(resp.result);
    }
  }

  private async handleRequest(req: JsonRpcRequest): Promise<void> {
    const handler = this.requestHandlers.get(req.method);
    const respond = (env: JsonRpcEnvelope) => this.duplex.send(env);
    if (!handler) {
      respond({
        jsonrpc: JSON_RPC_VERSION,
        id: req.id,
        error: {
          code: JsonRpcErrorCode.METHOD_NOT_FOUND,
          message: `method not found: ${req.method}`,
        },
      } satisfies JsonRpcErrorResponse);
      return;
    }
    const controller = new AbortController();
    this.activeRequests.set(req.id, controller);
    try {
      const result = await handler(
        (req.params ?? {}) as Record<string, unknown>,
        controller.signal,
      );
      // Coalesce `undefined` → `null`. Node IPC's structured clone strips
      // `undefined` fields, so a void-returning handler would otherwise emit
      // `{jsonrpc, id}` with no `result` key — which the receiver rejects as
      // an unrecognized envelope and the caller hangs until timeout.
      respond({
        jsonrpc: JSON_RPC_VERSION,
        id: req.id,
        result: result === undefined ? null : result,
      } satisfies JsonRpcResultResponse);
    } catch (err) {
      // L4 IPC 边界：handler 抛错绝不裸 throw 跨 IPC——收口成
      // JSON-RPC error 信封，并复用共享 `toGuardedA5Error` 把错误归一成标准 A5Error 形状
      // （截断到 3 层 cause）放进 `data.a5_error`，使错误结构跨进程一致、可被对端重建。
      // 若 throw 物自带对象 `data`（少见）则一并保留。`code` / `message` 仍是 JSON-RPC 兼容字段。
      const a5 = truncateCauseChain(toGuardedA5Error(err, { kind: 'ipc' }));
      // err 可能是 null / undefined / 原始值（handler 或插件 throw null、Promise.reject()
      // 无理由 reject 等）。先归一成对象再读 code / data，否则 catch 块自身会抛 TypeError，
      // error 信封发不出去，对端请求挂到超时——正是这道 L4 边界要消灭的“裸 throw 跨 IPC”。
      const raw = (typeof err === 'object' && err !== null ? err : {}) as {
        code?: number;
        data?: unknown;
      };
      const existingData = raw.data;
      respond({
        jsonrpc: JSON_RPC_VERSION,
        id: req.id,
        error: {
          code: raw.code ?? JsonRpcErrorCode.INTERNAL_ERROR,
          message: a5.message,
          data:
            existingData && typeof existingData === 'object'
              ? { ...(existingData as Record<string, unknown>), a5_error: a5 }
              : { a5_error: a5 },
        },
      } satisfies JsonRpcErrorResponse);
    } finally {
      if (this.activeRequests.get(req.id) === controller) {
        this.activeRequests.delete(req.id);
      }
    }
  }

  private async handleNotification(req: { method: string; params?: unknown }): Promise<void> {
    if (req.method === '$/cancelRequest') {
      const params = req.params as { id?: unknown } | undefined;
      const id = params?.id;
      if (typeof id === 'string' || typeof id === 'number') {
        this.activeRequests.get(id)?.abort();
      }
      return;
    }
    const handler = this.notificationHandlers.get(req.method);
    if (!handler) return; // notifications silently drop unknown method
    try {
      await handler((req.params ?? {}) as Record<string, unknown>);
    } catch (err) {
      this.emit('handler-error', { method: req.method, error: err });
    }
  }
}

function isCancellationFailure(error: A5Error | undefined): boolean {
  const cause = error?.cause;
  return Boolean(cause && 'name' in cause &&
    (cause.name === 'AbortError' || cause.name === 'TimeoutError'));
}

function isCleanupFailureResult(result: unknown): boolean {
  if (!result || typeof result !== 'object' || !('type' in result) ||
      result.type !== 'error' || !('error' in result)) return false;
  return !isCancellationFailure(extractA5Error(result.error));
}

function stringifyShort(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    return s.length > 200 ? s.slice(0, 200) + '…' : s;
  } catch {
    return String(v);
  }
}
