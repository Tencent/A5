// @a5/sdk/hook
// HookResult shape mirrors capability matrix exactly; field presence is significant.

import type { EventName, EventMap } from './events/index.js';
import type { Annotations } from './annotations.js';

/**
 * Result returned by a hook handler.
 *
 * Semantics:
 *   - `modify` patches the payload for the next hook in the chain
 *     (modify capability matrix). Apply as shallow merge.
 *   - `block` terminates the chain immediately; valid only on events that
 *     allow block (`session.user_message`, `session.pre_tool_use`).
 *   - `additional_context` + `from` + `target_sessions` flow into the
 *     SteeringQueue.
 *   - `retry` / `fallback_message` / `escalate` are valid only on
 *     `session.error`.
 *
 * Empty `{}` = pass-through. NEVER throw from a handler; return `{}` and log
 * via `ctx.log('error', …)` using the structured outcome-object contract.
 */
export interface HookResult<E extends EventName = EventName> {
  modify?: Partial<EventMap[E]>;
  block?: { reason: string; user_message?: string };
  additional_context?: string;
  /** Hidden provenance persisted only if `additional_context` is consumed. */
  annotations?: Annotations;
  target_sessions?: string[];
  /** Defaults to plugin name when omitted; used as <message from="…"> tag. */
  from?: string;
  /**
   * Names a logical slot whose newest value is the only one worth delivering
   * . Enqueuing drops any unconsumed item with the same
   * `(from, key)` on the target session.
   *
   * Needed because a failed model call leaves steering queued: a hook that
   * re-derives the slot on the next turn would otherwise have both copies
   * rendered inside one `<message from="…">`. Replacing rather than skipping
   * matters when the re-derived value changed — skipping would pin the stale
   * one.
   *
   * Key the slot, not the value: `current-date`, not
   * `current-date:2026-10-08`. Delivery bookkeeping, never persisted.
 */
  supersede_key?: string;

  // session.error only:
  retry?: boolean;
  fallback_message?: string;
  escalate?: boolean;
}

export type HookHandler<E extends EventName> = (
  payload: EventMap[E],
  ctx: HookContext,
) => Promise<HookResult<E>> | HookResult<E>;

export interface HookContext {
  trace_id: string;
  span_id: string;
  workspace_id: string;
  /** Set on session events; absent on workspace events. */
  session_id?: string;
  log: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}
