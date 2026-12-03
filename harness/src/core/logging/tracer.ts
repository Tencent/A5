// AsyncLocalStorage-backed trace context.
//
// Carries (trace_id, span_id, parent_span_id) plus optional workspace / session
// across async boundaries. Keeps everything in one ALS instance for simplicity;
// can be split into separate session/action contexts if needed later.

import { AsyncLocalStorage } from 'node:async_hooks';
import { shortId } from '../../shared/ids.js';

export interface TraceContext {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  /** Filled in once a session/workspace has been resolved for this trace. */
  workspace_id?: string;
  session_id?: string;
}

/** Trace context that is safe to carry across a persisted, scoped boundary. */
export interface ScopedTraceContext extends TraceContext {
  workspace_id: string;
  session_id: string;
}

const als = new AsyncLocalStorage<TraceContext>();

/** Run `fn` with the given context bound to all async work it spawns. */
export function withTrace<T>(ctx: TraceContext, fn: () => T): T {
  return als.run(ctx, fn);
}

/**
 * Like {@link withTrace} but auto-creates a fresh trace context. Returns the
 * created context so callers can pass `trace_id` to subprocesses / IPC.
 */
export function withFreshTrace<T>(
  fn: (ctx: TraceContext) => T,
  initial: Partial<TraceContext> = {},
): T {
  const ctx: TraceContext = {
    trace_id: initial.trace_id ?? shortId(),
    span_id: initial.span_id ?? shortId(),
    ...(initial.parent_span_id !== undefined
      ? { parent_span_id: initial.parent_span_id }
      : {}),
    ...(initial.workspace_id !== undefined
      ? { workspace_id: initial.workspace_id }
      : {}),
    ...(initial.session_id !== undefined
      ? { session_id: initial.session_id }
      : {}),
  };
  return als.run(ctx, () => fn(ctx));
}

/**
 * Derive a child trace context for downstream work (IPC dispatch, etc.).
 * The current span becomes the new context's `parent_span_id`.
 *
 *   const child = childOf(currentTrace());
 *   ipcClient.send({...child, payload });
 */
export function childOf(
  parent: TraceContext,
  extra: Partial<TraceContext> = {},
): TraceContext {
  return {
    trace_id: parent.trace_id,
    span_id: extra.span_id ?? shortId(),
    parent_span_id: parent.span_id,
    ...(parent.workspace_id !== undefined
      ? { workspace_id: parent.workspace_id }
      : {}),
    ...(parent.session_id !== undefined
      ? { session_id: parent.session_id }
      : {}),
    ...extra,
  };
}

/** Read the current trace context. Returns undefined when called outside `withTrace`. */
export function currentTrace(): TraceContext | undefined {
  return als.getStore();
}

/**
 * Augment the current trace context in place (e.g., once a session id is
 * resolved). No-op outside a trace scope.
 *
 * NOTE: mutates the live ALS store object — safe because each ALS scope owns
 * its store, but call this only when you own the trace (i.e., near the
 * function that called `withTrace`/`withFreshTrace`).
 */
export function annotateCurrentTrace(extra: Partial<TraceContext>): void {
  const t = als.getStore();
  if (!t) return;
  Object.assign(t, extra);
}
