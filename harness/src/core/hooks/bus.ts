// HookBus — real implementation.
//
// Per-event dispatch order:
//   1. plugin hooks (manifest declaration order) via `host/dispatch_hook` IPC
//        - apply matcher filter
//        - shallow-merge `modify` into the running payload
//        - any hook returning `block` terminates the chain immediately
//        - `additional_context` is routed into `SteeringQueue` (default
//          target_session = payload.session_id for session events)
//        - `session.error` decision fields (retry / fallback_message / escalate)
//          last-writer-wins
//   2. system hooks (in registration order, executed in-process)
//        - steering-middleware on `session.before_model_call`
//        - mentioned-tracker on `session.user_message` + `session.post_tool_use`
//
// Timeout / crash handling:
//   - per-hook IPC timeout defaults to 5_000 ms (override via `hook.timeout_ms`)
//   - timeout / crash / throw → skip that hook, chain continues
//   - plugin-host child crash mid-chain → already collected `modify` becomes
//     final state (bridge surfaces `PLUGIN_CRASHED` to in-flight requests)

import {
  normalizeAnnotations,
  type EventMap,
  type EventName,
  type HookResult,
  type HookMatcher,
} from '@a5/sdk';
import type { PluginHostBridge } from '../plugin-host/bridge.js';
import type { SteeringQueue, SteeringItem } from '../steering/queue.js';
import { childOf, currentTrace } from '../logging/tracer.js';
import { shortId } from '../../shared/ids.js';
import { compileArgGlob } from '../permissions/matcher.js';

const DEFAULT_PER_HOOK_TIMEOUT_MS = 5_000;

export type SystemHookFn<E extends EventName = EventName> = (
  payload: EventMap[E],
) => Promise<Partial<HookResult<E>>> | Partial<HookResult<E>>;

export interface HookBusDeps {
  bridgeForWorkspace: (workspaceId: string) => PluginHostBridge | null;
  steeringQueue: SteeringQueue;
  /** Optional transition fallback for old session hook call sites. */
  findSessionMetaById?: (sessionId: string) => Promise<{ workspace_id: string } | null>;
  logDiagnostic?: (event: string, fields: Record<string, unknown>) => Promise<void> | void;
  /** Override default 5 s per-hook IPC timeout. */
  defaultTimeoutMs?: number;
}

/** Request/ack callers can observe plugin-hook delivery without changing the
 * fault-isolation semantics of ordinary lifecycle dispatch. */
export interface HookDispatchAcknowledgement<E extends EventName = EventName> {
  result: HookResult<E>;
  handled_count: number;
  failed_count: number;
}

export class HookBus {
  private readonly systemHooks = new Map<
    EventName,
    Array<SystemHookFn<EventName>>
  >();
  private readonly defaultTimeoutMs: number;

  constructor(private readonly deps: HookBusDeps) {
    this.defaultTimeoutMs =
      deps.defaultTimeoutMs ?? DEFAULT_PER_HOOK_TIMEOUT_MS;
  }

  registerSystemHook<E extends EventName>(
    event: E,
    fn: SystemHookFn<E>,
  ): () => void {
    const registered = fn as SystemHookFn<EventName>;
    const arr = this.systemHooks.get(event) ?? [];
    arr.push(registered);
    this.systemHooks.set(event, arr);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.systemHooks.get(event);
      if (!current) return;
      const idx = current.indexOf(registered);
      if (idx !== -1) current.splice(idx, 1);
      if (current.length === 0) this.systemHooks.delete(event);
    };
  }

  async fire<E extends EventName>(
    event: E,
    payload: EventMap[E],
  ): Promise<HookResult<E>> {
    return (await this.fireWithAcknowledgement(event, payload)).result;
  }

  async fireWithAcknowledgement<E extends EventName>(
    event: E,
    payload: EventMap[E],
  ): Promise<HookDispatchAcknowledgement<E>> {
    let current = payload;
    let blocked: HookResult<E>['block'] | undefined;
    const acc: Partial<HookResult<E>> = {};
    let handledCount = 0;
    let failedCount = 0;

    // ── 1. plugin hooks ────────────────────────────────────────────────
    const workspaceId = await this.resolveWorkspaceId(event, current);
    const bridge = workspaceId
      ? this.deps.bridgeForWorkspace(workspaceId)
      : null;
    if (workspaceId && bridge) {
      const plugins = bridge.registry.hooksFor(event) ?? [];
      for (const { plugin, hook } of plugins) {
        if (!matchesMatcher(hook.matcher, current)) continue;
        let result: HookResult<E>;
        try {
          const trace = currentTrace();
          const child = trace
            ? childOf(trace)
            : { trace_id: shortId(), span_id: shortId() };
          const dispatched = await bridge.dispatchHookWithStatus(
            event,
            hook.id,
            plugin,
            current,
            {
              trace_id: child.trace_id,
              span_id: child.span_id,
              ...(child.parent_span_id !== undefined
                ? { parent_span_id: child.parent_span_id }
                : {}),
            },
            hook.timeout_ms ?? this.defaultTimeoutMs,
          );
          result = dispatched.result as HookResult<E>;
          handledCount += 1;
          if (dispatched.failed) failedCount += 1;
        } catch {
          // Timeout / crash / IPC failure → skip this hook (hook-chain fault model). pluginHost already logged the cause.
          handledCount += 1;
          failedCount += 1;
          continue;
        }

        if (result.block) {
          blocked = result.block;
          break;
        }
        if (result.modify) {
          current = { ...current, ...result.modify } as EventMap[E];
        }
        if (result.additional_context !== undefined) {
          this.routeAdditionalContext(event, current, plugin, result);
        }
        if (event === 'session.error') {
          const er = result as HookResult<'session.error'>;
          const ea = acc as Partial<HookResult<'session.error'>>;
          if (er.retry !== undefined) ea.retry = er.retry;
          if (er.fallback_message !== undefined)
            ea.fallback_message = er.fallback_message;
          if (er.escalate !== undefined) ea.escalate = er.escalate;
        }
      }
    } else if (isWorkspaceScopedEvent(event)) {
      await this.logDiagnostic('hook.missing_workspace_route', {
        event,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
      });
    }

    if (blocked) {
      return {
        result: { block: blocked } as HookResult<E>,
        handled_count: handledCount,
        failed_count: failedCount,
      };
    }

    // ── 2. system hooks ────────────────────────────────────────────────
    // A hook may unregister itself (or another hook) while its async callback
    // is awaiting. Dispatch this fire against a stable registration snapshot so
    // splicing the live array cannot shift the next hook out of iteration.
    const sysHooks = [...(this.systemHooks.get(event) ?? [])];
    for (const sh of sysHooks) {
      try {
        const r = await sh(current);
        if (r.modify) current = { ...current, ...r.modify } as EventMap[E];
      } catch {
        // System hooks are harness code — log and skip.
        continue;
      }
    }

    return {
      result: {
        ...acc,
        modify: current as Partial<EventMap[E]>,
      } as HookResult<E>,
      handled_count: handledCount,
      failed_count: failedCount,
    };
  }

  private routeAdditionalContext<E extends EventName>(
    event: E,
    payload: EventMap[E],
    plugin: string,
    r: HookResult<E>,
  ): void {
    const item: SteeringItem = {
      message: {
        from: r.from ?? plugin,
        content: r.additional_context ?? '',
        ...(r.annotations !== undefined
          ? { annotations: normalizeAnnotations(r.annotations) }
          : {}),
      },
      arrived_at: new Date().toISOString(),
      source: 'plugin_hook',
      ...(typeof r.supersede_key === 'string' && r.supersede_key !== ''
        ? { supersede_key: r.supersede_key }
        : {}),
    };
    if (isSessionEvent(event)) {
      const sid = (payload as { session_id?: string }).session_id;
      const targets = r.target_sessions ?? (sid ? [sid] : []);
      for (const t of targets) this.deps.steeringQueue.pushFromHook(t, item);
    } else {
      // Workspace event: v0 honors only explicit `target_sessions`.
      const targets = r.target_sessions ?? [];
      for (const t of targets) this.deps.steeringQueue.pushFromHook(t, item);
    }
  }

  private async resolveWorkspaceId<E extends EventName>(
    event: E,
    payload: EventMap[E],
  ): Promise<string | null> {
    const direct = (payload as { workspace_id?: unknown }).workspace_id;
    if (typeof direct === 'string' && direct !== '') return direct;

    if (isSessionEvent(event) && this.deps.findSessionMetaById) {
      const sessionId = (payload as { session_id?: unknown }).session_id;
      if (typeof sessionId === 'string' && sessionId !== '') {
        const meta = await this.deps.findSessionMetaById(sessionId).catch(
          () => null,
        );
        if (meta?.workspace_id) {
          await this.logDiagnostic('hook.workspace_id_from_session_meta', {
            event,
            session_id: sessionId,
            workspace_id: meta.workspace_id,
          });
          return meta.workspace_id;
        }
      }
    }

    return null;
  }

  private async logDiagnostic(
    event: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    await Promise.resolve(this.deps.logDiagnostic?.(event, fields)).catch(
      () => {},
    );
  }
}

function isSessionEvent(event: EventName): boolean {
  return event.startsWith('session.');
}

function isWorkspaceScopedEvent(event: EventName): boolean {
  return event.startsWith('session.') || event.startsWith('workspace.');
}

function matchesMatcher(
  matcher: HookMatcher | undefined,
  payload: unknown,
): boolean {
  if (!matcher || matcher.type === 'always') return true;
  const p = payload as Record<string, unknown>;
  if (matcher.type === 'tool_name') {
    const tn = p['tool_name'];
    if (typeof tn !== 'string') return false;
    return compileArgGlob(matcher.pattern).test(tn);
  }
  if (matcher.type === 'path_glob') {
    const target =
      (p['path'] as string | undefined) ??
      (p['node_id'] as string | undefined) ??
      ((p['node'] as { path?: string } | undefined)?.path);
    if (typeof target !== 'string') return false;
    return compileArgGlob(matcher.pattern).test(target);
  }
  return false;
}
