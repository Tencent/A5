#!/usr/bin/env node
// pluginHost child process entry.
//
// Lifecycle:
//   1. parent forks this module → `process.send` / `process.on('message')`
//      become the IPC channel.
//   2. main sends `host/initialize` (workspace path + active plugins).
//   3. we wire `_setSpawnAutonomousDelegate` so plugin code's
//      `spawnAutonomous()` → `main/spawn_autonomous` IPC.
//   4. main sends one `host/load_plugin` per plugin.
//   5. after main has registered every manifest, it sends `host/start_sources`.
//   6. we serve `host/dispatch_hook` / `host/call_plugin_tool` / etc.
//   7. on `host/lifecycle{type:'shutdown'}` we run plugin `onUnload` then exit.

import {
  IpcChannel,
  type IpcDuplex,
} from '../core/plugin-host/channel.js';
import { sanitizeForIpc } from '../core/plugin-host/jsonrpc.js';
import { enrichPluginRequest } from '../core/plugin-host/request-envelope.js';
import {
  _setSpawnAutonomousDelegate,
  _setActivityChangedDelegate,
  _setIpcRequestDelegate,
  _setPluginLogDelegate,
  _setWorkspaceWikiNotificationDelegate,
  currentPlugin,
  pluginLog,
  runWithPlugin,
  type SpawnAutonomousSpec,
  type WorkspaceWikiCommand,
} from '@a5/sdk/runtime';
import type {
  GetRunResponse,
  SpawnAutonomousResponse,
} from '@a5/sdk/ipc';
import { createAutonomousExecutionHandle } from './autonomous-run-handle.js';
import { envPositiveInt } from '../shared/env.js';
import {
  A5ErrorCode,
  truncateCauseChain,
  type EventName,
  type EventPayload,
  type HookContext,
  type ScheduledTaskProbeContext,
  type ScheduledTaskProbeResult,
  type ScheduledTaskRunContext,
  type ScheduledTaskRunResult,
  type ScheduledTaskStateView,
  type ScheduledTaskStatusResult,
  type ScheduledTaskTrigger,
  type ScheduledWorkspaceCandidate,
  type ToolCallContext,
} from '@a5/sdk';
import type { MainNotifications } from '@a5/sdk/ipc';
import { PluginRegistry } from './registry.js';
import { loadPlugin } from './loader.js';
import { executeHook } from './hook-executor.js';
import { dispatchPluginTool } from './tool-dispatcher.js';
import {
  currentTrace,
  withTrace,
} from '../core/logging/tracer.js';
import { shortId } from '../shared/ids.js';
import { toGuardedA5Error } from '../react/error/guarded.js';
import { dispatchWorkspaceWikiStatus } from './wiki-status.js';
import { currentChildTrace } from './trace.js';
import { resolveActivitySourceTimeoutMs } from '../shared/activity-source-timeout.js';
import { runActivitySourceWithDeadline } from './activity-source-runner.js';

const DEFAULT_RUN_CONTROL_REQUEST_TIMEOUT_MS = 10_000;
const RUN_CONTROL_REQUEST_TIMEOUT_MS =
  envPositiveInt('A5_RUN_CONTROL_REQUEST_TIMEOUT_MS') ??
  DEFAULT_RUN_CONTROL_REQUEST_TIMEOUT_MS;

const registry = new PluginRegistry();
let workspaceId = '__unknown__';
let workspacePath = '';
/** 产品版本，由 main 经 host/initialize 注入；回显为 pluginhost_version。 */
let a5Version = '0.0.0';
let multiplexer: import('./source-mux/multiplexer.js').SourceMultiplexer | null = null;
const ACTIVITY_SOURCE_TIMEOUT_MS = resolveActivitySourceTimeoutMs();

if (typeof process.send !== 'function') {
  console.error(
    '[plugin-host] not running as a forked child (no IPC channel). Exit.',
  );
  process.exit(2);
}

// `process` satisfies the IpcDuplex shape (send / on 'message' / on 'exit').
// 300 s default matches PluginHostBridge / IpcChannel. Autonomous submission,
// query, and cancel are all short requests; full turns are Core-owned and are
// observed through the RunHandle rather than held inside one IPC request.
const channel = new IpcChannel(process as unknown as IpcDuplex, {
  label: 'plugin-host',
  defaultTimeoutMs: 300_000,
});

function notifyMain<M extends keyof MainNotifications>(
  method: M,
  params: MainNotifications[M],
): void {
  channel.notify(method, params as unknown as Record<string, unknown>);
}

// Wire SDK runtime's spawnAutonomous through IPC.
_setSpawnAutonomousDelegate(async (
  spec: SpawnAutonomousSpec,
  callerInvocationToken?: string,
) => {
  const parentTrace = currentTrace();
  const traceId = spec.trace_id ?? parentTrace?.trace_id ?? shortId();
  const spanId = shortId();
  const executionTimeoutMs = typeof spec.execution_timeout_ms === 'number' &&
    Number.isFinite(spec.execution_timeout_ms) &&
    spec.execution_timeout_ms > 0
    ? Math.min(2_147_000_000, Math.floor(spec.execution_timeout_ms))
    : undefined;
  // Plugin attribution comes from AsyncLocalStorage scoped by the tool/hook
  // dispatcher. If a non-plugin context calls spawnAutonomous (shouldn't happen
  // in practice), fall back to the host placeholder — main-side ceiling check
  // will then skip (lookupCeiling returns null) and the spawn proceeds without
  // additional restriction.
  const spawner = currentPlugin() ?? '__plugin_host__';
  const submitted = await channel.request<SpawnAutonomousResponse>(
    'main/spawn_autonomous',
    {
      trace_id: traceId,
      span_id: spanId,
      ...(parentTrace && traceId === parentTrace.trace_id
        ? { parent_span_id: parentTrace.span_id }
        : {}),
      workspace_id: spec.workspace_id,
      ...(spec.resume_session_id
        ? { resume_session_id: spec.resume_session_id }
        : {}),
      ...(spec.semantic_build_generation_id !== undefined
        ? { semantic_build_generation_id: spec.semantic_build_generation_id }
        : {}),
      ...(callerInvocationToken
        ? { caller_invocation_token: callerInvocationToken }
        : {}),
      initial_messages: spec.initial_messages as unknown as Record<string, unknown>[],
      ...(spec.permissions ? { permissions: spec.permissions } : {}),
      ...(spec.reason ? { reason: spec.reason } : {}),
      ...(executionTimeoutMs !== undefined
        ? { execution_timeout_ms: executionTimeoutMs }
        : {}),
      ...(spec.execution_deadline_at !== undefined
        ? { execution_deadline_at: spec.execution_deadline_at }
        : {}),
      ...(spec.system_prompt !== undefined ? { system_prompt: spec.system_prompt } : {}),
      ...(spec.inherit_system_prompt_from_session_id !== undefined
        ? { inherit_system_prompt_from_session_id: spec.inherit_system_prompt_from_session_id }
        : {}),
      ...(spec.cache_prefix_message_count !== undefined
        ? { cache_prefix_message_count: spec.cache_prefix_message_count }
        : {}),
      ...(spec.subagent_delegation !== undefined
        ? { subagent_delegation: spec.subagent_delegation }
        : {}),
      spawner_plugin: spawner,
    },
    { timeoutMs: RUN_CONTROL_REQUEST_TIMEOUT_MS },
  );
  return createAutonomousExecutionHandle(submitted, {
    getRun: (signal) => channel.request<GetRunResponse>('main/get_run', {
      trace_id: traceId,
      span_id: shortId(),
      workspace_id: spec.workspace_id,
      run_id: submitted.run_id,
      session_id: submitted.session_id,
      spawner_plugin: spawner,
    }, {
      timeoutMs: RUN_CONTROL_REQUEST_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }),
    cancelRun: (reason) => channel.request('main/cancel_run', {
      trace_id: traceId,
      span_id: shortId(),
      workspace_id: spec.workspace_id,
      run_id: submitted.run_id,
      session_id: submitted.session_id,
      ...(reason ? { reason } : {}),
      spawner_plugin: spawner,
    }, { timeoutMs: RUN_CONTROL_REQUEST_TIMEOUT_MS }),
  }, {
    onTransientQueryError: (error) => {
      logIpcBoundaryError(
        { trace_id: traceId, span_id: shortId() },
        'main/get_run',
        error,
        {
          run_id: submitted.run_id,
          session_id: submitted.session_id,
          retrying: true,
        },
      );
    },
  });
});

// Generic main/<method> IPC escape hatch for built-in plugins (Phase 9).
// Trace fields auto-injected if the caller doesn't supply them.
_setIpcRequestDelegate(async <R = unknown>(
  method: string,
  params: Record<string, unknown>,
  callerInvocationToken?: string,
  signal?: AbortSignal,
): Promise<R> => {
  const enriched = {
    ...enrichPluginRequest(params, currentChildTrace(), {
      publisher_plugin: currentPlugin() ?? '__plugin_host__',
      ...(callerInvocationToken
        ? { caller_invocation_token: callerInvocationToken }
        : {}),
    }, method),
    ...(method === 'main/spawn_autonomous' ||
      method === 'main/get_run' ||
      method === 'main/cancel_run' ||
      method === 'main/settle_autodream_agent'
      ? { spawner_plugin: currentPlugin() ?? '__plugin_host__' }
      : {}),
  };
  return channel.request<R>(method, enriched, {
    signal,
    ...(method === 'main/settle_autodream_agent'
      ? { timeoutMs: RUN_CONTROL_REQUEST_TIMEOUT_MS }
      : {}),
  });
});

// Plugin-side `pluginLog(level, event, msg?, fields?)` → `main/log`
// notification. The current plugin name from AsyncLocalStorage tags the
// `plugin` field; main-side `bridge.ts onNotification('main/log')` routes
// to the workspace LogWriter.
_setPluginLogDelegate((level, event, message, fields, error) => {
  notifyMain('main/log', {
    ...currentChildTrace(),
    workspace_id: workspaceId,
    plugin: currentPlugin() ?? '__plugin_host__',
    level,
    event,
    ...(message !== undefined ? { message } : {}),
    ...(fields ? { fields } : {}),
    ...(error ? { error } : {}),
  });
});

_setWorkspaceWikiNotificationDelegate((notification) => {
  notifyMain('main/wiki_notification', {
    trace_id: shortId(),
    span_id: shortId(),
    notification,
  });
});

_setActivityChangedDelegate((input) => {
  notifyMain('main/activity_changed', {
    ...currentChildTrace(),
    ...input,
  });
});

// ─── host/* request handlers ───────────────────────────────────────────────

channel.onRequest('host/initialize', async (params) => {
  workspaceId = (params['workspace_id'] as string) ?? workspaceId;
  workspacePath = (params['workspace_path'] as string) ?? workspacePath;
  if (workspacePath) {
    process.env['A5_WORKSPACE_PATH'] = workspacePath;
    process.env['A5_WORKSPACE_ID'] = workspaceId;
  }
  a5Version = (params['a5_version'] as string) ?? a5Version;
  return { pluginhost_version: a5Version };
});

channel.onRequest('host/load_plugin', async (params) => {
  const pluginName = String(params['plugin'] ?? '');
  if (!pluginName) {
    throw new Error('host/load_plugin: missing `plugin`');
  }
  const importSpec = String(params['plugin_path'] ?? pluginName);
  const expectedName =
    typeof params['expected_manifest_name'] === 'string'
      ? params['expected_manifest_name'] as string
      : undefined;
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const result = await loadPlugin(importSpec, expectedName);
    if (!result.ok) {
      // Tell main about the failure (notification, not throw — load failure
      // is per-plugin, the rest of the load loop continues).
      notifyMain('main/register_plugin_failed', {
        trace_id: trace.trace_id,
        span_id: trace.span_id,
        plugin: pluginName,
        error: result.error.message,
      });
      throw new Error(
        `load_plugin failed for '${pluginName}': ${result.error.message}`,
      );
    }
    registry.register(result.plugin);
    // Echo the (sanitized) manifest back as the response so main can populate
    // its own registry without a separate notification.
    return sanitizeForIpc(result.plugin.manifest) as unknown as Record<string, unknown>;
  });
});

channel.onRequest('host/start_sources', async () => {
  if (!workspacePath) {
    throw new Error('host/start_sources: workspace not initialized');
  }
  await startSourcesFor(workspacePath);
  return undefined;
});

channel.onRequest('host/dispatch_hook', async (params) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const hookId = String(params['hook_id'] ?? '');
    const pluginName = String(params['plugin'] ?? '');
    const event = params['event'] as EventName;
    const payload = params['payload'] as EventPayload;
    const resolved = registry.resolveHook(pluginName, hookId);
    if (!resolved) {
      // Unknown (plugin, hook_id) → return empty result (no-op). Main
      // treats as skip. The composite key keys ensures two plugins that
      // happen to share a plugin-local hook id (e.g. both define an
      // 'on_session_end' hook) don't get cross-routed.
      return { result: {}, failed: true };
    }
    const ctx: HookContext = makeHookContext(trace, event);
    const out = await executeHook({
      event,
      payload,
      ctx,
      handler: resolved.handler,
      timeoutMs: resolved.reg.timeout_ms ?? 5_000,
      plugin: resolved.plugin.manifest.name,
    });
    if (out.fallback === 'timeout') {
      notifyMain('main/log', {
        ...trace,
        workspace_id: workspaceId,
        plugin: resolved.plugin.manifest.name,
        level: 'warn',
        message: `hook ${hookId} timed out`,
        fields: { event, hook_id: hookId },
      });
    } else if (out.fallback === 'threw' && out.error) {
      notifyMain('main/log', {
        ...trace,
        workspace_id: workspaceId,
        plugin: resolved.plugin.manifest.name,
        level: 'error',
        message: `hook ${hookId} threw`,
        fields: {
          event,
          hook_id: hookId,
          error_message: out.error.message,
        },
      });
    }
    return {
      result: sanitizeForIpc(out.result) as unknown as Record<string, unknown>,
      failed: out.fallback !== undefined,
    };
  });
});

channel.onRequest('host/call_plugin_tool', async (params, signal) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const name = String(params['tool_name'] ?? '');
    const args = params['tool_args'] ?? {};
    const ctx: ToolCallContext = {
      trace_id: trace.trace_id,
      span_id: trace.span_id,
      workspace_id: String(params['workspace_id'] ?? workspaceId),
      session_id: String(params['session_id'] ?? ''),
      tool_use_id: String(params['tool_use_id'] ?? ''),
      abort: signal,
      log: makeLog('tool', name),
    };
    const result = await dispatchPluginTool({
      registry,
      name,
      args,
      ctx,
      ...(typeof params['caller_invocation_token'] === 'string'
        ? {
            callerInvocationToken:
              params['caller_invocation_token'] as string,
          }
        : {}),
    });
    return sanitizeForIpc(result) as unknown as Record<string, unknown>;
  });
});

channel.onRequest('host/request_workspace_wiki_run', async (params) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const claimedWorkspace = String(params['workspace_id'] ?? '');
    if (claimedWorkspace !== workspaceId) {
      throw new Error('host/request_workspace_wiki_run: workspace mismatch');
    }
    const resolved = registry.resolveWorkspaceWikiManualRun();
    if (!resolved) return { status: 'rejected', reason: 'workspace_wiki_unavailable' };
    return runWithPlugin(resolved.plugin.manifest.name, () => Promise.resolve(resolved.handler({
      workspace_id: workspaceId,
      ...(typeof params['session_id'] === 'string' ? { session_id: params['session_id'] as string } : {}),
      request_id: String(params['request_id'] ?? ''),
    })));
  });
});

channel.onRequest('host/get_workspace_wiki_status', async (params, signal) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const claimedWorkspace = String(params['workspace_id'] ?? '');
    if (claimedWorkspace !== workspaceId) {
      throw new Error('host/get_workspace_wiki_status: workspace mismatch');
    }
    return dispatchWorkspaceWikiStatus(registry, workspaceId, signal);
  });
});

channel.onRequest('host/request_workspace_wiki_command', async (params, signal) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    try {
      const claimedWorkspace = String(params['workspace_id'] ?? '');
      if (claimedWorkspace !== workspaceId) {
        throw new Error('host/request_workspace_wiki_command: workspace mismatch');
      }
      const rawCommand = params['command'];
      if (
        !rawCommand ||
        typeof rawCommand !== 'object' ||
        Array.isArray(rawCommand) ||
        typeof (rawCommand as Record<string, unknown>)['kind'] !== 'string'
      ) {
        throw new Error('host/request_workspace_wiki_command: invalid command');
      }
      const resolved = registry.resolveWorkspaceWikiCommand();
      if (!resolved) throw new Error('workspace_wiki_unavailable');
      const result = await runWithPlugin(
        resolved.plugin.manifest.name,
        () => Promise.resolve(resolved.handler({
          workspace_id: workspaceId,
          command: rawCommand as WorkspaceWikiCommand,
        }, signal)),
      );
      return sanitizeForIpc(result);
    } catch (error) {
      logIpcBoundaryError(trace, 'host/request_workspace_wiki_command', error);
      // IpcChannel intentionally maps this logged error to a structured
      // JSON-RPC error envelope.
      throw error;
    }
  });
});

channel.onRequest('host/get_activity_source', async (params, signal) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    try {
      const claimedWorkspace = String(params['workspace_id'] ?? '');
      if (claimedWorkspace !== workspaceId) {
        throw new Error('host/get_activity_source: workspace mismatch');
      }
      const requestedLimit = Number(params['limit']);
      const limit = Number.isFinite(requestedLimit)
        ? Math.max(1, Math.min(200, Math.floor(requestedLimit)))
        : 50;
      const results = await Promise.all(
        registry.allActivitySources().map(async ({ plugin, provider }) => {
          signal?.throwIfAborted();
          try {
            const outcome = await runActivitySourceWithDeadline(
              (providerSignal) => runWithPlugin(
                plugin.manifest.name,
                () => Promise.resolve(provider({
                  workspace_id: workspaceId,
                  limit,
                }, providerSignal)),
              ),
              signal,
              ACTIVITY_SOURCE_TIMEOUT_MS,
            );
            if (outcome.kind === 'timeout') {
              notifyMain('main/log', {
                ...trace,
                workspace_id: workspaceId,
                plugin: plugin.manifest.name,
                level: 'warn',
                event: 'activity.source.timeout',
                message: `Activity source ${plugin.manifest.name} timed out`,
              });
              return {
                units: [],
                diagnostics: [{
                  authority: plugin.manifest.name,
                  reason: 'source_failed' as const,
                }],
              };
            }
            return { units: outcome.value, diagnostics: [] };
          } catch (error) {
            if (signal?.aborted) throw error;
            logIpcBoundaryError(
              trace,
              `host/get_activity_source:${plugin.manifest.name}`,
              error,
            );
            return {
              units: [],
              diagnostics: [{
                authority: plugin.manifest.name,
                reason: 'source_failed' as const,
              }],
            };
          }
        }),
      );
      return {
        units: sanitizeForIpc(results.flatMap((result) => result.units)),
        diagnostics: results.flatMap((result) => result.diagnostics),
      };
    } catch (error) {
      logIpcBoundaryError(trace, 'host/get_activity_source', error);
      throw error;
    }
  });
});

channel.onRequest('host/probe_scheduled_task', async (params) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const pluginName = String(params['plugin'] ?? '');
    const taskId = String(params['task_id'] ?? '');
    const workspaceIds = Array.isArray(params['workspace_ids'])
      ? (params['workspace_ids'] as unknown[]).map((v) => String(v))
      : [];
    const stateView = (params['state'] as ScheduledTaskStateView | undefined) ?? {
      workspaces: {},
    };
    const resolved = registry.resolveScheduledTask(pluginName, taskId);
    if (!resolved) {
      // Unknown task (plugin reload race etc.) — empty candidate list keeps
      // daemon scheduler healthy; it will simply skip this poll cycle.
      notifyMain('main/log', {
        ...trace,
        workspace_id: workspaceId,
        plugin: pluginName || '__plugin_host__',
        level: 'warn',
        event: 'scheduled_task.unknown',
        message: `unknown scheduled task ${pluginName}.${taskId}`,
        fields: { plugin: pluginName, task_id: taskId },
      });
      const empty: ScheduledTaskProbeResult = { candidates: [] };
      return sanitizeForIpc(empty) as unknown as Record<string, unknown>;
    }
    const ctx: ScheduledTaskProbeContext = {
      task_id: taskId,
      workspace_ids: workspaceIds,
      now: new Date().toISOString(),
      state: stateView,
    };
    try {
      const result = await runWithPlugin(resolved.plugin.manifest.name, () =>
        Promise.resolve(resolved.probe(ctx)),
      );
      // Defensive: trim candidates not in the requested workspace set so a
      // misbehaving plugin can't expand scheduler's blast radius.
      const allowed = new Set(workspaceIds);
      const candidates = (result?.candidates ?? []).filter(
        (c: ScheduledWorkspaceCandidate) =>
          allowed.size === 0 || allowed.has(c.workspace_id),
      );
      const safe: ScheduledTaskProbeResult = {
        candidates,
        ...(typeof result?.next_poll_after_ms === 'number'
          ? { next_poll_after_ms: result.next_poll_after_ms }
          : {}),
      };
      return sanitizeForIpc(safe) as unknown as Record<string, unknown>;
    } catch (err) {
      notifyMain('main/log', {
        ...trace,
        workspace_id: workspaceId,
        plugin: resolved.plugin.manifest.name,
        level: 'error',
        event: 'scheduled_task.probe.threw',
        message: `probe ${pluginName}.${taskId} threw`,
        fields: {
          plugin: pluginName,
          task_id: taskId,
          error_message: (err as Error).message,
        },
      });
      // Surface as IPC error so daemon scheduler records a poll failure and
      // applies failure_cooldown_ms before retrying.
      throw err;
    }
  });
});

channel.onRequest('host/get_semantic_rebuild_status', async (params) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const pluginName = String(params['plugin'] ?? '');
    const taskId = String(params['task_id'] ?? '');
    const requestedWorkspace = String(params['workspace_id'] ?? '');
    if (requestedWorkspace !== workspaceId) {
      throw new Error(`workspace mismatch: host=${workspaceId}, request=${requestedWorkspace}`);
    }
    const resolved = registry.resolveScheduledTask(pluginName, taskId);
    if (!resolved?.status) {
      throw new Error(`scheduled task status provider unavailable: ${pluginName}.${taskId}`);
    }
    const result = await runWithPlugin(resolved.plugin.manifest.name, () =>
      Promise.resolve(resolved.status!({
        task_id: taskId,
        workspace_id: workspaceId,
        now: new Date().toISOString(),
      })),
    );
    if (result.kind !== 'semantic_rebuild') {
      throw new Error(`unexpected scheduled task status kind: ${String(result.kind)}`);
    }
    return sanitizeForIpc(result) as unknown as ScheduledTaskStatusResult;
  });
});

channel.onRequest('host/request_scheduled_task_work', async (params) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const pluginName = String(params['plugin'] ?? '');
    const taskId = String(params['task_id'] ?? '');
    const requestedWorkspace = String(params['workspace_id'] ?? '');
    if (requestedWorkspace !== workspaceId) {
      throw new Error(`workspace mismatch: host=${workspaceId}, request=${requestedWorkspace}`);
    }
    const resolved = registry.resolveScheduledTask(pluginName, taskId);
    if (!resolved?.request) {
      throw new Error(`scheduled task request provider unavailable: ${pluginName}.${taskId}`);
    }
    const metadata = params['metadata'] && typeof params['metadata'] === 'object'
      ? params['metadata'] as Record<string, unknown>
      : undefined;
    const result = await runWithPlugin(resolved.plugin.manifest.name, () =>
      Promise.resolve(resolved.request!({
        task_id: taskId,
        workspace_id: workspaceId,
        now: new Date().toISOString(),
        ...(metadata ? { metadata } : {}),
      })),
    );
    return sanitizeForIpc(result);
  });
});

channel.onRequest('host/dispatch_scheduled_task', async (params) => {
  const trace = extractTrace(params);
  return withTrace(trace, async () => {
    const pluginName = String(params['plugin'] ?? '');
    const taskId = String(params['task_id'] ?? '');
    const trigger = String(params['trigger'] ?? 'manual') as ScheduledTaskTrigger;
    const runId = String(params['run_id'] ?? '');
    const metadata = params['metadata'] && typeof params['metadata'] === 'object'
      ? params['metadata'] as Record<string, unknown>
      : undefined;
    const workspaces = Array.isArray(params['workspaces'])
      ? (params['workspaces'] as Array<{
          workspace_id?: string;
          candidate?: ScheduledWorkspaceCandidate;
        }>).map((w) => ({
          workspace_id: String(w.workspace_id ?? ''),
          candidate: w.candidate ?? {
            workspace_id: String(w.workspace_id ?? ''),
            needs_run: true,
          },
        }))
      : [];
    const resolved = registry.resolveScheduledTask(pluginName, taskId);
    if (!resolved) {
      notifyMain('main/log', {
        ...trace,
        workspace_id: workspaceId,
        plugin: pluginName || '__plugin_host__',
        level: 'warn',
        event: 'scheduled_task.unknown',
        message: `unknown scheduled task ${pluginName}.${taskId}`,
        fields: { plugin: pluginName, task_id: taskId },
      });
      const empty: ScheduledTaskRunResult = {
        status: 'skipped',
        workspace_results: Object.fromEntries(
          workspaces.map((w) => [
            w.workspace_id,
            {
              status: 'skipped' as const,
              error_message: 'unknown_task',
            },
          ]),
        ),
      };
      return sanitizeForIpc(empty) as unknown as Record<string, unknown>;
    }
    const ctx: ScheduledTaskRunContext = {
      task_id: taskId,
      trigger,
      run_id: runId,
      now: new Date().toISOString(),
      ...(metadata ? { metadata } : {}),
      workspaces,
    };
    try {
      const result = await runWithPlugin(resolved.plugin.manifest.name, () =>
        Promise.resolve(resolved.run(ctx)),
      );
      // Sanity-check: build a default workspace_results map so callers can
      // always read `workspace_results[ws_id]` without optional-chaining.
      const workspaceResults: ScheduledTaskRunResult['workspace_results'] = {};
      const reported = result?.workspace_results ?? {};
      for (const w of workspaces) {
        workspaceResults[w.workspace_id] = reported[w.workspace_id] ?? {
          status: 'ok',
          completed_at: new Date().toISOString(),
        };
      }
      const safe: ScheduledTaskRunResult = {
        status: result?.status ?? 'ok',
        workspace_results: workspaceResults,
        ...(typeof result?.next_poll_after_ms === 'number'
          ? { next_poll_after_ms: result.next_poll_after_ms }
          : {}),
      };
      return sanitizeForIpc(safe) as unknown as Record<string, unknown>;
    } catch (err) {
      notifyMain('main/log', {
        ...trace,
        workspace_id: workspaceId,
        plugin: resolved.plugin.manifest.name,
        level: 'error',
        event: 'scheduled_task.run.threw',
        message: `run ${pluginName}.${taskId} threw`,
        fields: {
          plugin: pluginName,
          task_id: taskId,
          run_id: runId,
          error_message: (err as Error).message,
        },
      });
      throw err;
    }
  });
});

channel.onRequest('host/lifecycle', async (params) => {
  const type = String(params['type'] ?? '');
  if (type === 'shutdown') {
    if (multiplexer) {
      await multiplexer.stopAll();
      multiplexer = null;
    }
    await runOnUnload();
    setImmediate(() => process.exit(0));
  }
  return undefined;
});

async function startSourcesFor(root: string): Promise<void> {
  if (multiplexer) return;
  const { SourceMultiplexer } = await import('./source-mux/multiplexer.js');
  const { createAciSources } = await import('../aci/sources/index.js');
  multiplexer = new SourceMultiplexer({
    notifyEvent: (sourceType, event) => {
      notifyMain('main/emit_source_event', {
        trace_id: shortId(),
        span_id: shortId(),
        workspace_id: workspaceId,
        source_type: sourceType,
        event,
      });
    },
    fetchSinceSeq: async (sourceType) => {
      try {
        const r = await channel.request<{ seq?: number }>(
          'main/get_source_seq',
          {
            trace_id: shortId(),
            span_id: shortId(),
            workspace_id: workspaceId,
            source_type: sourceType,
          },
          { timeoutMs: 5_000 },
        );
        return r.seq;
      } catch {
        return undefined;
      }
    },
    log: (level, message, fields) => {
      notifyMain('main/log', {
        trace_id: shortId(),
        span_id: shortId(),
        workspace_id: workspaceId,
        plugin: '__source_mux__',
        level,
        message,
        ...(fields ? { fields } : {}),
      });
    },
  });
  for (const source of createAciSources(root, {
    reportError: (sourceType, error) => {
      const structured = truncateCauseChain(toGuardedA5Error(error, {
        kind: 'source', source: 'source', workspaceId,
      }));
      notifyMain('main/log', {
        ...currentChildTrace(), workspace_id: workspaceId, plugin: '__source_mux__',
        level: 'error', event: 'error.source', message: structured.message,
        error: structured, fields: { scope: 'source', source_type: sourceType },
      });
    },
  })) {
    await multiplexer.addAndStart(source);
  }
  await startRegisteredSources();
}

async function startRegisteredSources(): Promise<void> {
  if (!multiplexer) return;
  for (const { contract } of registry.allSources()) {
    await multiplexer.addAndStart(contract);
  }
}

channel.onRequest('host/get_skills', async () => {
  return { skills: registry.allSkills() };
});

channel.onRequest('host/get_system_prompt_section', async (params) => {
  const pluginName = String(params['plugin'] ?? '');
  const plugin = registry.get(pluginName);
  if (!plugin) {
    return { section: '' };
  }
  const section = plugin.manifest.system_prompt_section?.content;
  if (typeof section === 'function') {
    // Provider — called once per session (when no cached snapshot exists).
    // Resolves per-workspace state by the session's workspace_id, so two
    // workspaces never share one snapshot. Errors fall back to '' rather
    // than failing the IPC.
    const workspaceId = String(params['workspace_id'] ?? '');
    try {
      const out = await runWithPlugin(pluginName, async () =>
        section({ workspace_id: workspaceId }),
      );
      return { section: typeof out === 'string' ? out : '' };
    } catch (err) {
      pluginLog('warn', 'system_prompt_section_provider_failed', String(err));
      return { section: '' };
    }
  }
  return { section: typeof section === 'string' ? section : '' };
});

channel.onRequest('host/invalidate_config_cache', async () => {
  // Notify all loaded plugins to invalidate their config caches after config reload.
  // Plugins register handlers via `defineConfigReloadHandler()` from @a5/sdk/runtime.
  for (const [pluginName, plugin] of registry.all()) {
    if (plugin.onConfigReload) {
      try {
        await runWithPlugin(pluginName, () => plugin.onConfigReload!());
        pluginLog('info', 'config_cache_invalidated', `${pluginName} config cache cleared`);
      } catch (err) {
        pluginLog('warn', 'config_cache_invalidate_failed', `${pluginName}: ${String(err)}`);
      }
    }
  }
});

// ─── helpers ───────────────────────────────────────────────────────────────

interface TraceFields {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
}

function extractTrace(params: Record<string, unknown>): TraceFields {
  return {
    trace_id: String(params['trace_id'] ?? shortId()),
    span_id: String(params['span_id'] ?? shortId()),
    ...(params['parent_span_id'] !== undefined
      ? { parent_span_id: String(params['parent_span_id']) }
      : {}),
  };
}

function logIpcBoundaryError(
  trace: TraceFields,
  operation: string,
  error: unknown,
  fields: Record<string, unknown> = {},
): void {
  const structured = truncateCauseChain(toGuardedA5Error(error, {
    kind: 'ipc',
    source: 'plugin',
    workspaceId,
    fields: { operation, ...fields },
  }));
  notifyMain('main/log', {
    ...trace,
    workspace_id: workspaceId,
    plugin: currentPlugin() ?? '__plugin_host__',
    level: 'error',
    event: 'error.ipc',
    message: structured.message,
    error: structured,
    fields: { scope: 'ipc', operation, ...fields },
  });
}

function makeHookContext(
  trace: TraceFields,
  event: EventName,
): HookContext {
  return {
    trace_id: trace.trace_id,
    span_id: trace.span_id,
    workspace_id: workspaceId,
    log: makeLog('hook', event),
  };
}

function makeLog(source: string, detail: string) {
  return (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ): void => {
    notifyMain('main/log', {
      trace_id: shortId(), // overwritten by ALS-aware caller in main if any
      span_id: shortId(),
      workspace_id: workspaceId,
      plugin: detail,
      level,
      message: msg,
      fields: { source_hint: source, ...(fields ?? {}) },
    });
  };
}

async function runOnUnload(): Promise<void> {
  for (const plugin of registry.list()) {
    const fn = plugin.manifest.onUnload;
    if (typeof fn === 'function') {
      try {
        await fn();
      } catch (err) {
        notifyMain('main/log', {
          trace_id: shortId(),
          span_id: shortId(),
          workspace_id: workspaceId,
          plugin: plugin.manifest.name,
          level: 'warn',
          message: 'onUnload threw',
          fields: { error_message: (err as Error).message },
        });
      }
    }
  }
}

// Surface protocol-level oddities (unknown messages, handler errors) on stderr
// so tracing works even before main wires up its log channel.
channel.on('protocol-error', (err) => {
  process.stderr.write(`[plugin-host] ${(err as Error).message}\n`);
});
channel.on('handler-error', (ev: unknown) => {
  const { method, error } = ev as { method: string; error: Error };
  process.stderr.write(
    `[plugin-host] notification handler ${method} threw: ${error.message}\n`,
  );
});

// L5 进程顶层兜底：忠实记录后退出，交回 main 端 PluginHostBridge
// 的指数退避重启（RESTART_DELAYS_MS）。plugin-host 自身不做重启。
function logProcessTop(kind: string, err: unknown): void {
  const e = err instanceof Error ? err : new Error(String(err));
  process.stderr.write(`[plugin-host] ${kind} (workspace=${workspaceId}): ${e.stack ?? e.message}\n`);
}
process.on('uncaughtException', (err) => {
  logProcessTop('uncaughtException', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logProcessTop('unhandledRejection', reason);
  process.exit(1);
});

process.on('disconnect', () => {
  // Parent went away. Exit cleanly so we don't linger as a zombie.
  process.exit(0);
});
