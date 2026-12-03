// In-memory steering queue.
//
// Per-session FIFO. Three producers funnel in via distinct methods so we can
// telemetry by source:
//   - `pushFromHook` hook returned `additional_context` (sync hook chain)
//   - `pushBatch` `main/push_steering` IPC (async plugin path)
//   - `push` ACP `_a5/session/post_steering` (user input during busy turn)
//
// The steering-middleware system hook PEEKs (`peekFor`, non-destructive) on
// `session.before_model_call` and renders a single `<harness-messages>` user
// message grouped by `from`. The react engine COMMITs (`commitFor`) — removing
// the peeked items — only after that model call succeeds, so a failed call
// (retry-exhausted → fallback/escalate, or abort) leaves the steering queued
// for the next turn instead of silently dropping it. `drainFor`
// (destructive pop) remains for callers that consume unconditionally.
//
// v0 has no cap — Diff Engine / plugin design is expected to keep the volume
// sane. We warn at `WARN_THRESHOLD` so operators notice runaways early

import { normalizeAnnotations } from '@a5/sdk';
import type {
  SteeringItem as IpcSteeringItem,
  SteeringMessage,
} from '@a5/sdk/ipc';
import { EventEmitter } from 'node:events';
import type { ScopedTraceContext } from '../logging/tracer.js';

export type SteeringSource =
  | 'plugin_hook'
  | 'plugin_async'
  | 'user_post_steering'
  | 'subagent_completion';

/**
 * Same shape as the IPC `SteeringItem` from @a5/sdk, but the local queue uses
 * a slightly wider `source` enum (adds `user_post_steering` for ACP input).
 */
export interface SteeringItem {
  /** Read results frozen before user steering is accepted. */
  file_inputs?: import('../session/types.js').UserInputSnapshot['file_inputs'];
  message: SteeringMessage;
  /** Stable identity of user-authored input across live echo and continuation. */
  steering_id?: string;
  arrived_at: string;
  source: SteeringSource;
  /** User-visible projection supplied by GUI clients. */
  display?: {
    text: string;
    context?: unknown;
  };
  /** Non-persisted origin for daemon-owned idle auto-flush attachment. */
  origin_connection_id?: string;
  /** Stable delivery identity, persisted with the synthetic input. */
  completion_event_id?: string;
  /** Durable causal parent for a daemon-owned continuation turn. */
  causal_trace?: ScopedTraceContext;
  /**
   * Names a logical slot whose newest value is the only one worth delivering
   * . Appending drops any unconsumed item with the same
   * `(from, key)`, so a producer that re-derives the slot every turn
   * contributes exactly one item however many turns failed in between.
   *
   * Pick a key for the *slot*, not the value: `current-date` rather than
   * `current-date:2026-10-08`, or yesterday's notice would sit in a separate
   * slot and both would be delivered. Delivery bookkeeping — never persisted
   * with the synthetic line.
 */
  supersede_key?: string;
}

const WARN_THRESHOLD = 50;

export interface SteeringQueueEvents {
  /** Fires once per session_id when its queue first crosses `WARN_THRESHOLD`. */
  warn_threshold: (info: { session_id: string; size: number }) => void;
  pushed: (info: { session_id: string; item: SteeringItem }) => void;
  /** Fires before `pushed` when `supersede_key` evicted queued items. */
  superseded: (info: {
    session_id: string;
    item: SteeringItem;
    replaced: number;
  }) => void;
}

export class SteeringQueue extends EventEmitter {
  private bySession = new Map<string, SteeringItem[]>();
  /** Tracks whether we've already warned for a session_id this cycle (reset on drain). */
  private warned = new Set<string>();
  /**
   * Length of the prefix the most recent `peekFor` returned, i.e. the items a
   * model call may currently be consuming. `supersedePending` must not disturb
   * them, because `commitFor` addresses that prefix by position.
 */
  private peekedPrefix = new Map<string, number>();

  /** ACP `_a5/session/post_steering` — user input during a busy turn. */
  push(sessionId: string, item: SteeringItem): void {
    this.append(sessionId, item);
  }

  /** Plugin hook returning `additional_context` (synchronous chain). */
  pushFromHook(sessionId: string, item: SteeringItem): void {
    this.append(sessionId, item);
  }

  /** Plugin `main/push_steering` IPC (async path, e.g. Diff Engine batcher flush). */
  pushBatch(targetSessions: string[], items: SteeringItem[]): void {
    if (items.length === 0) return;
    const sessions = targetSessions.length > 0 ? targetSessions : [];
    for (const sid of sessions) {
      for (const item of items) this.append(sid, item);
    }
  }

  /**
   * Pop everything queued for the session. Returns items in arrival order.
   * Destructive — for callers that consume unconditionally. The steering
   * middleware uses `peekFor` + `commitFor` instead so steering survives a
   * failed model call.
 */
  drainFor(sessionId: string): SteeringItem[] {
    const items = this.bySession.get(sessionId);
    if (!items || items.length === 0) return [];
    this.bySession.delete(sessionId);
    this.warned.delete(sessionId);
    this.peekedPrefix.delete(sessionId);
    return items;
  }

  /**
   * Non-destructive snapshot of a session's queued items, in arrival order.
   * The steering-middleware peeks on `before_model_call`; the engine commits
   * (removes) only after the model call succeeds.
   *
   * `reserve` marks the returned prefix as "a model call is consuming this",
   * which stops `supersede_key` from rewriting those positions before the
   * matching `commitFor` (see `supersedePending`). The middleware passes it;
   * read-only inspectors leave it off so they cannot freeze the queue.
 */
  peekFor(sessionId: string, reserve = false): SteeringItem[] {
    const items = this.bySession.get(sessionId);
    if (!items || items.length === 0) {
      if (reserve) this.peekedPrefix.delete(sessionId);
      return [];
    }
    if (reserve) this.peekedPrefix.set(sessionId, items.length);
    return items.slice();
  }

  /**
   * Remove the first `count` items for a session — those a prior `peekFor`
   * returned and the model has now consumed. Items appended after the peek
   * (e.g. steering that arrived mid-call) are preserved for the next turn.
 */
  commitFor(sessionId: string, count: number): void {
    if (count <= 0) return;
    const items = this.bySession.get(sessionId);
    if (!items || items.length === 0) return;
    // The peeked prefix is consumed either way, so later supersessions are
    // free to replace whatever remains.
    this.peekedPrefix.delete(sessionId);
    if (count >= items.length) {
      this.bySession.delete(sessionId);
      this.warned.delete(sessionId);
      return;
    }
    this.bySession.set(sessionId, items.slice(count));
  }

  /** Remove exactly the admitted snapshot, preserving arrivals during persistence. */
  commitItems(sessionId: string, consumed: readonly SteeringItem[]): void {
    const selected = new Set(consumed);
    const items = this.peekFor(sessionId);
    const remaining = items.filter((item) => !selected.has(item));
    if (remaining.length === items.length) return;
    // As with dropBySource, removing positions invalidates the cancelled
    // model call's reservation before the successor's hooks enqueue slots.
    this.peekedPrefix.delete(sessionId);
    if (remaining.length) this.bySession.set(sessionId, remaining);
    else {
      this.bySession.delete(sessionId);
      this.warned.delete(sessionId);
    }
  }

  size(sessionId: string): number {
    return this.bySession.get(sessionId)?.length ?? 0;
  }

  /**
   * True if the session has any queued item from `source`. Backs the idle
   * auto-flush guard: plugin steering alone must not resurrect an idle session;
   * only user-authored steering (`user_post_steering`) does.
 */
  hasSource(sessionId: string, source: SteeringSource): boolean {
    const items = this.bySession.get(sessionId);
    return items ? items.some((it) => it.source === source) : false;
  }

  /**
   * Drop queued items from `source` for a session; returns the count removed.
   * Plugin steering is real-time-only: residue that missed the
   * live turn is discarded at turn end, not replayed into a later turn.
 */
  dropBySource(sessionId: string, source: SteeringSource): number {
    const items = this.bySession.get(sessionId);
    if (!items || items.length === 0) return 0;
    const kept = items.filter((it) => it.source !== source);
    const removed = items.length - kept.length;
    if (removed === 0) return 0;
    // Compacting invalidates the peek offsets; forget them rather than let a
    // later supersession trust a stale boundary.
    this.peekedPrefix.delete(sessionId);
    if (kept.length === 0) {
      this.bySession.delete(sessionId);
      this.warned.delete(sessionId);
    } else {
      this.bySession.set(sessionId, kept);
    }
    return removed;
  }

  /** Remove only the durable completion deliveries selected by event id. */
  dropCompletionEvents(
    sessionId: string,
    eventIds: ReadonlySet<string>,
  ): number {
    if (eventIds.size === 0) return 0;
    const items = this.bySession.get(sessionId);
    if (!items || items.length === 0) return 0;
    const kept = items.filter(
      (item) =>
        item.source !== 'subagent_completion' ||
        !item.completion_event_id ||
        !eventIds.has(item.completion_event_id),
    );
    const removed = items.length - kept.length;
    if (removed === 0) return 0;
    this.peekedPrefix.delete(sessionId);
    if (kept.length === 0) {
      this.bySession.delete(sessionId);
      this.warned.delete(sessionId);
    } else {
      this.bySession.set(sessionId, kept);
    }
    return removed;
  }

  /** Total items across all sessions (test/debug). */
  totalSize(): number {
    let n = 0;
    for (const arr of this.bySession.values()) n += arr.length;
    return n;
  }

  sessionIdsWithSource(source: SteeringSource): string[] {
    return [...this.bySession.entries()]
      .filter(([, items]) => items.some((item) => item.source === source))
      .map(([sessionId]) => sessionId);
  }

  private append(sessionId: string, item: SteeringItem): void {
    const normalized: SteeringItem = {
      ...item,
      message: {
        ...item.message,
        ...(item.message.annotations !== undefined
          ? { annotations: normalizeAnnotations(item.message.annotations) }
          : {}),
      },
    };
    // A failed model call leaves peeked items queued, so a
    // producer that re-derives the same context next turn would otherwise have
    // both copies rendered inside one `<message from="…">` —
    // `renderSteeringBody` concatenates adjacent same-`from` items. Replacing
    // rather than skipping matters when the re-derived value *changed*: for a
    // date, skipping would pin the stale one and dropping both would lose the
    // notice entirely. `supersedePending` does the enqueue so
    // a replacement can keep its slot's position (see its contract).
    const superseded = this.supersedePending(sessionId, normalized);
    if (superseded > 0) {
      this.emit('superseded', {
        session_id: sessionId,
        item: normalized,
        replaced: superseded,
      });
    }
    this.emit('pushed', { session_id: sessionId, item: normalized });

    const size = this.bySession.get(sessionId)!.length;
    if (size >= WARN_THRESHOLD && !this.warned.has(sessionId)) {
      this.warned.add(sessionId);
      this.emit('warn_threshold', { session_id: sessionId, size });
    }
  }

  /**
   * Enqueue `item`, dropping any **unpeeked** occupant of its
   * `(from, supersede_key)` slot; returns how many it displaced. Keyless items
   * simply append.
   *
   * The key names a logical slot, not a value, so only the newest occupant
   * reaches the model — a producer re-deriving the slot each turn contributes
   * at most one item however many turns failed in between.
   *
   * **Items a live peek already covers are never moved or removed.**
   * `commitFor(count)` removes the first `count` items *positionally* from a
   * count captured at peek time, and `session.after_model_call` can enqueue
   * between that peek and the commit. Touching the peeked prefix would either
   * slide an unpeeked item into the committed window (silently discarding
   * steering — including a user message typed mid-call) or seat the new item
   * there, committing it as delivered when the model never saw it.
   *
   * A stale occupant inside the peeked prefix is therefore left alone: the
   * model is already reading it in this very request, and the commit that
   * follows removes it. Both briefly coexist in the queue, but they never
   * render into one request.
 */
  private supersedePending(sessionId: string, item: SteeringItem): number {
    const items = this.bySession.get(sessionId);
    if (!items || items.length === 0) {
      this.bySession.set(sessionId, [item]);
      return 0;
    }

    const key = item.supersede_key;
    if (key === undefined || key === '') {
      items.push(item);
      return 0;
    }

    const peeked = this.peekedPrefix.get(sessionId) ?? 0;
    const occupies = (queued: SteeringItem, index: number): boolean =>
      index >= peeked &&
      queued.supersede_key === key &&
      queued.message.from === item.message.from;

    const kept = items.filter((queued, index) => !occupies(queued, index));
    const displaced = items.length - kept.length;
    kept.push(item);
    this.bySession.set(sessionId, kept);
    return displaced;
  }
}

/** Type guard converting the @a5/sdk IPC SteeringItem to the local enum. */
export function toLocalSteeringItem(
  item: IpcSteeringItem,
  fallbackSource: SteeringSource = 'plugin_async',
): SteeringItem {
  const src = item.source ?? fallbackSource;
  return {
    message: {
      from: item.message.from,
      content: item.message.content,
      ...(item.message.annotations !== undefined
        ? { annotations: normalizeAnnotations(item.message.annotations) }
        : {}),
    },
    arrived_at: item.arrived_at,
    source: (src as SteeringSource) ?? fallbackSource,
  };
}
