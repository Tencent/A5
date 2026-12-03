import { xdgConfigA5 } from '../daemon/xdg.js';
import { activeMemoryReadLeaseIds } from '@a5/sdk/runtime';
// PluginHostBridge — main-side controller for the pluginHost child process.
//
// Responsibilities:
//   - fork child + wire IpcChannel
//   - send host/initialize + host/load_plugin for active plugins
//   - expose API for HookBus / ReAct: dispatchHook, callPluginTool, …
//   - serve incoming main/* requests + notifications (LogWriter, registry, …)
//   - on unexpected child exit: exponential-backoff restart (max 5 tries)
//   - on deliberate shutdown: send host/lifecycle{shutdown}, grace 10s, then kill

import * as path from 'node:path';
import * as os from 'node:os';
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { IpcChannel, type IpcDuplex } from './channel.js';
import { sanitizeForIpc } from './jsonrpc.js';
import { splitPluginRequestEnvelope } from './request-envelope.js';
import { currentTrace, withTrace } from '../logging/tracer.js';
import { MainPluginRegistry } from './registry.js';
import { shortId, uuid } from '../../shared/ids.js';
import { diffEngineConfig } from '../daemon/config.js';
import {
  A5ErrorCode,
  EVENT_NAMES,
  SDK_VERSION,
  normalizeAnnotations,
  type A5Error,
  type EventName,
  type EventPayload,
  type HookResult,
  type PluginManifest,
  type ScheduledTaskProbeResult,
  type ScheduledTaskRequestResult,
  type ScheduledTaskRunResult,
  type ScheduledTaskStateView,
  type ScheduledTaskStatusResult,
  type ScheduledTaskTrigger,
  type ScheduledWorkspaceCandidate,
  type SkillManifest,
  type ToolCallContext,
  type ToolResult,
} from '@a5/sdk';
import type { HostRequests } from '@a5/sdk/ipc';
import type {
  WorkspaceWikiCommand,
  WorkspaceWikiCommandResult,
} from '@a5/sdk/runtime';
import type { SemanticActivityWorkUnitV1 } from '@a5/sdk';
import type { ActivityProjectionDiagnostic } from '@a5/sdk';
import type { HarnessServices } from '../services.js';
import type { WorkspaceMeta } from '../workspace/index.js';
import type { SessionMeta } from '../session/types.js';
import {
  sanitizeSessionAnnotationIndex,
  selectSessionAnnotationIndex,
} from '../session/annotation-index.js';
import type {
  AgentExecutionCaller,
  AgentExecutionSlotReservation,
} from '../agent-execution/index.js';
import {
  logErrorBestEffort,
  runGuarded,
  type GuardScope,
} from '../../react/error/guarded.js';
import { ProposalPublishError, publishPluginEvidence } from '../proposals/ingest.js';
import { activitySourceIpcTimeoutMs } from '../../shared/activity-source-timeout.js';

const PLUGIN_HOST_ENTRY_FILENAME = 'main.js';
const RECENT_MEMORY_PREVIEW_CHARS = 800;
// `import.meta.url` resolves at runtime to this file's URL; from
// `harness/dist/core/plugin-host/bridge.js` we need to find
// `harness/dist/plugin-host/main.js`.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_HOST_ENTRY = path.resolve(
  HERE,
  '..',
  '..',
  'plugin-host',
  PLUGIN_HOST_ENTRY_FILENAME,
);

const RESTART_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 30_000];
const ACTIVITY_SOURCE_IPC_TIMEOUT_MS = activitySourceIpcTimeoutMs();

export interface BridgeOptions {
  /** Override pluginHost entry path (tests). */
  pluginHostEntry?: string;
  /** Plugins to load on startup, with expected manifest name and import spec. */
  activePlugins: ActivePluginSpec[];
  /** Per-request default timeout (ms). Default 300 s matches IpcChannel.
   * Autonomous turns are Core-owned; submit/query/cancel stay short. */
  requestTimeoutMs?: number;
}

export interface ActivePluginSpec {
  /** Configured plugin name, used for logs and active-plugin reporting. */
  name: string;
  /** Importable ESM specifier: a bare package name, file URL, or absolute path. */
  importSpec: string;
  /** Optional manifest name sanity check. External packages may omit this. */
  expectedName?: string;
}

export interface PluginToolCallerContext {
  sessionKind: 'interactive' | 'autonomous';
  runId?: string;
}

type PluginToolInvocationBinding =
  | { kind: 'interactive_root' }
  | { kind: 'agent'; caller: AgentExecutionCaller | null };

export interface BridgeEvents {
  /** Emitted when child exits unexpectedly. `attempt` is 1-based. */
  crashed: (info: { exitCode: number | null; signal: NodeJS.Signals | null; attempt: number }) => void;
  /** Emitted after a successful restart finishes loading plugins. */
  restarted: (info: { attempt: number }) => void;
  /** Emitted when we hit the restart cap and give up. */
  gave_up: () => void;
  /** Plugin manifest arrived from pluginHost. */
  plugin_registered: (manifest: PluginManifest) => void;
  /** Wiki queue/publication update for ACP forwarding. */
  wiki_notification: (notification: import('@a5/sdk/ipc').WorkspaceWikiNotification) => void;
}

export class PluginHostBridge extends EventEmitter {
  readonly registry = new MainPluginRegistry();
  private child: ChildProcess | null = null;
  private channel: IpcChannel | null = null;
  private shuttingDown = false;
  private restartAttempt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private readonly pluginToolInvocations = new Map<
    string,
    PluginToolInvocationBinding
  >();
  private readonly entry: string;
  private readonly requestTimeoutMs: number;

  constructor(
    private readonly services: HarnessServices,
    private readonly workspace: Readonly<WorkspaceMeta>,
    private readonly opts: BridgeOptions,
  ) {
    super();
    this.entry = opts.pluginHostEntry ?? DEFAULT_PLUGIN_HOST_ENTRY;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 300_000;
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  async start(): Promise<void> {
    await this.spawnOnce();
  }

  async shutdown(graceMs = 10_000): Promise<void> {
    this.shuttingDown = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    const channel = this.channel;
    if (!child || !channel) return;
    try {
      await channel.request<void>('host/lifecycle', {
        trace_id: shortId(),
        span_id: shortId(),
        type: 'shutdown',
      }, { timeoutMs: 2_000 });
    } catch {
      // child may exit before responding — fine
    }
    // Give the child up to graceMs to self-exit.
    const exited = await waitForExit(child, graceMs);
    if (!exited && !child.killed) {
      child.kill('SIGKILL');
    }
    channel.close();
    this.channel = null;
    this.child = null;
  }

  // ── public API (called by HookBus / ReAct / etc.) ───────────────────────

  async dispatchHook(
    event: EventName,
    hookId: string,
    plugin: string,
    payload: EventPayload,
    trace: { trace_id: string; span_id: string; parent_span_id?: string },
    timeoutMs = this.requestTimeoutMs,
  ): Promise<HookResult> {
    return (await this.dispatchHookWithStatus(
      event,
      hookId,
      plugin,
      payload,
      trace,
      timeoutMs,
    )).result;
  }

  async dispatchHookWithStatus(
    event: EventName,
    hookId: string,
    plugin: string,
    payload: EventPayload,
    trace: { trace_id: string; span_id: string; parent_span_id?: string },
    timeoutMs = this.requestTimeoutMs,
  ): Promise<HostRequests['host/dispatch_hook']['res']> {
    const channel = this.requireChannel();
    return channel.request<HostRequests['host/dispatch_hook']['res']>(
      'host/dispatch_hook',
      {
        ...trace,
        event,
        hook_id: hookId,
        plugin,
        payload: payload as unknown as Record<string, unknown>,
      },
      { timeoutMs },
    );
  }

  async callPluginTool(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
    callerContext?: PluginToolCallerContext,
    expectedRegistryRevision?: number,
  ): Promise<ToolResult> {
    if (
      expectedRegistryRevision !== undefined &&
      this.registry.revision !== expectedRegistryRevision
    ) {
      throw new Error(`plugin tool binding expired: ${name}`);
    }
    const channel = this.requireChannel();
    const invocationToken = uuid();
    const binding: PluginToolInvocationBinding =
      callerContext?.sessionKind === 'autonomous'
        ? {
            kind: 'agent',
            caller: callerContext.runId
              ? this.services.agentExecutions.resolveCaller(
                  callerContext.runId,
                  ctx.session_id,
                )
              : null,
          }
        : { kind: 'interactive_root' };
    this.pluginToolInvocations.set(invocationToken, binding);
    try {
      const result = await channel.request<ToolResult>('host/call_plugin_tool', {
        trace_id: ctx.trace_id,
        span_id: ctx.span_id,
        tool_name: name,
        tool_args: args,
        tool_use_id: ctx.tool_use_id,
        workspace_id: ctx.workspace_id,
        session_id: ctx.session_id,
        caller_invocation_token: invocationToken,
      }, { signal: ctx.abort, waitForCancellation: true });
      if (result.type !== 'ok' || result.annotations === undefined) return result;
      return {
        ...result,
        annotations: normalizeAnnotations(result.annotations),
      };
    } finally {
      this.pluginToolInvocations.delete(invocationToken);
    }
  }

  /**
   * ask plugin to probe one task in this bridge's workspace
   * pluginHost. Daemon SchedulerService is the only caller; executor is
   * always the *target workspace's own bridge* (this one). Throws on IPC
   * failure / handler exception so SchedulerService records a poll failure.
 */
  async probeScheduledTask(
    pluginName: string,
    taskId: string,
    workspaceIds: string[],
    state: ScheduledTaskStateView,
    trace: { trace_id: string; span_id: string; parent_span_id?: string },
    timeoutMs?: number,
  ): Promise<ScheduledTaskProbeResult> {
    const channel = this.requireChannel();
    return channel.request<ScheduledTaskProbeResult>(
      'host/probe_scheduled_task',
      {
        ...trace,
        plugin: pluginName,
        task_id: taskId,
        workspace_ids: workspaceIds,
        state: state as unknown as Record<string, unknown>,
      },
      // Probes should be quick; default 30s. Caller can override.
      { timeoutMs: timeoutMs ?? 30_000 },
    );
  }

  async getSemanticRebuildStatus(
    pluginName: string,
    taskId: string,
    workspaceId: string,
    trace: { trace_id: string; span_id: string; parent_span_id?: string },
  ): Promise<ScheduledTaskStatusResult> {
    const channel = this.requireChannel();
    return channel.request<ScheduledTaskStatusResult>(
      'host/get_semantic_rebuild_status',
      { ...trace, plugin: pluginName, task_id: taskId, workspace_id: workspaceId },
      { timeoutMs: 30_000 },
    );
  }

  async requestScheduledTaskWork(
    pluginName: string,
    taskId: string,
    workspaceId: string,
    metadata: Record<string, unknown> | undefined,
    trace: { trace_id: string; span_id: string; parent_span_id?: string },
  ): Promise<ScheduledTaskRequestResult> {
    const channel = this.requireChannel();
    return channel.request<ScheduledTaskRequestResult>(
      'host/request_scheduled_task_work',
      {
        ...trace,
        plugin: pluginName,
        task_id: taskId,
        workspace_id: workspaceId,
        ...(metadata ? { metadata } : {}),
      },
      { timeoutMs: 30_000 },
    );
  }

  /** Intentionally narrow ACP bridge for manual Wiki reconcile. */
  async requestWorkspaceWikiRun(
    workspaceId: string,
    requestId: string,
    sessionId?: string,
  ): Promise<{
    status: 'running' | 'queued' | 'already_queued' | 'rejected';
    job_id?: string;
    reason?: string;
  }> {
    const channel = this.requireChannel();
    return channel.request('host/request_workspace_wiki_run', {
      trace_id: shortId(),
      span_id: shortId(),
      workspace_id: workspaceId,
      request_id: requestId,
      ...(sessionId ? { session_id: sessionId } : {}),
    }, { timeoutMs: 30_000 });
  }

  /** Read queue/staging truth from the workspace-wiki pluginHost. */
  async requestWorkspaceWikiStatus(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<HostRequests['host/get_workspace_wiki_status']['res']> {
    const channel = this.requireChannel();
    return channel.request<HostRequests['host/get_workspace_wiki_status']['res']>(
      'host/get_workspace_wiki_status',
      {
        trace_id: shortId(),
        span_id: shortId(),
        workspace_id: workspaceId,
      },
      { timeoutMs: 30_000, signal },
    );
  }

  /** Dispatch a typed, workspace-bound Wiki command. */
  async requestWorkspaceWikiCommand(
    workspaceId: string,
    command: WorkspaceWikiCommand,
    signal?: AbortSignal,
  ): Promise<WorkspaceWikiCommandResult> {
    if (workspaceId !== this.workspace.id) {
      throw workspaceMismatch(this.workspace.id, workspaceId);
    }
    const channel = this.requireChannel();
    return channel.request<WorkspaceWikiCommandResult>(
      'host/request_workspace_wiki_command',
      {
        trace_id: shortId(),
        span_id: shortId(),
        workspace_id: workspaceId,
        command,
      },
      { timeoutMs: this.requestTimeoutMs, signal },
    );
  }

  /** Query every plugin-owned Activity provider in this workspace. */
  async requestActivitySource(
    workspaceId: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{
    units: SemanticActivityWorkUnitV1[];
    diagnostics: ActivityProjectionDiagnostic[];
  }> {
    if (workspaceId !== this.workspace.id) {
      throw workspaceMismatch(this.workspace.id, workspaceId);
    }
    const channel = this.requireChannel();
    const result = await channel.request<
      HostRequests['host/get_activity_source']['res']
    >(
      'host/get_activity_source',
      {
        trace_id: shortId(),
        span_id: shortId(),
        workspace_id: workspaceId,
        limit,
      },
      { timeoutMs: ACTIVITY_SOURCE_IPC_TIMEOUT_MS, signal },
    );
    return result;
  }

  /**
   * ask plugin to actually execute one run for a set of
   * workspaces in this bridge's pluginHost. Daemon SchedulerService is the
   * only caller; executor is always the target workspace's own bridge.
   * Long-running task runs (Autodream nightly W/S/U) need a generous timeout.
 */
  async dispatchScheduledTask(
    pluginName: string,
    taskId: string,
    trigger: ScheduledTaskTrigger,
    runId: string,
    workspaces: Array<{
      workspace_id: string;
      candidate: ScheduledWorkspaceCandidate;
    }>,
    trace: { trace_id: string; span_id: string; parent_span_id?: string },
    timeoutMs?: number,
    metadata?: Record<string, unknown>,
  ): Promise<ScheduledTaskRunResult> {
    const channel = this.requireChannel();
    return channel.request<ScheduledTaskRunResult>(
      'host/dispatch_scheduled_task',
      {
        ...trace,
        plugin: pluginName,
        task_id: taskId,
        trigger,
        run_id: runId,
        ...(metadata ? { metadata } : {}),
        workspaces: workspaces as unknown as Record<string, unknown>[],
      },
      // Scheduler may pass 0 for stage-owned execution deadlines.
      // Probes retain their separate short timeout; channel close still fails waits.
      { timeoutMs: timeoutMs ?? 30 * 60_000 },
    );
  }

  /** Forward host lifecycle events such as shutdown. */
  async lifecycle(
    event: { type: string; [k: string]: unknown },
  ): Promise<void> {
    const channel = this.requireChannel();
    await channel.request<void>('host/lifecycle', {
      trace_id: shortId(),
      span_id: shortId(),
      ...event,
    });
  }

  async getSkills(): Promise<SkillManifest[]> {
    const channel = this.requireChannel();
    const res = await channel.request<{ skills: SkillManifest[] }>(
      'host/get_skills',
      { trace_id: shortId(), span_id: shortId() },
    );
    return res.skills;
  }

  async getSystemPromptSection(plugin: string, workspaceId: string): Promise<string> {
    const channel = this.requireChannel();
    const res = await channel.request<{ section: string }>(
      'host/get_system_prompt_section',
      { trace_id: shortId(), span_id: shortId(), plugin, workspace_id: workspaceId },
    );
    return res.section;
  }

  /**
   * Notify the pluginHost to invalidate cached config values after a reload.
   * Best-effort — failures are swallowed so config reload never blocks on this.
 */
  async invalidateConfigCache(): Promise<void> {
    const channel = this.requireChannel();
    await channel.request<void>('host/invalidate_config_cache', {
      trace_id: shortId(),
      span_id: shortId(),
    }, { timeoutMs: 2_000 }).catch(() => {
      /* best-effort — pluginHost may not support this yet */
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  private requireChannel(): IpcChannel {
    if (!this.channel) {
      throw new Error('plugin-host bridge: channel not open');
    }
    return this.channel;
  }

  private async spawnOnce(): Promise<void> {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      A5_WORKSPACE_PATH: this.workspace.root,
      A5_WORKSPACE_ID: this.workspace.id,
    };
    const child = fork(this.entry, [], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: childEnv,
    });
    this.child = child;
    this.channel = new IpcChannel(child as unknown as IpcDuplex, {
      label: 'main↔plugin-host',
      defaultTimeoutMs: this.requestTimeoutMs,
    });
    this.wireIncoming(this.channel);
    this.wireExit(child);

    await this.channel.request<{ pluginhost_version: string }>(
      'host/initialize',
      {
        trace_id: shortId(),
        span_id: shortId(),
        workspace_path: this.workspace.root,
        workspace_id: this.workspace.id,
        sdk_version: SDK_VERSION,
        a5_version: this.services.agentVersion,
        active_plugins: this.opts.activePlugins.map((plugin) => plugin.name),
      },
      { timeoutMs: 10_000 },
    );

    for (const pluginSpec of this.opts.activePlugins) {
      try {
        const manifest = await this.channel.request<PluginManifest>(
          'host/load_plugin',
          {
            trace_id: shortId(),
            span_id: shortId(),
            plugin: pluginSpec.name,
            plugin_path: pluginSpec.importSpec,
            ...(pluginSpec.expectedName
              ? { expected_manifest_name: pluginSpec.expectedName }
              : {}),
          },
        );
        this.registry.upsert(manifest);
        this.emit('plugin_registered', manifest);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!this.registry.failure(pluginSpec.name)) {
          this.registry.markFailed(pluginSpec.name, message);
        }
        await this.services.daemonLog.write({
          level: 'warn',
          source: 'plugin',
          source_detail: pluginSpec.name,
          event: 'plugin.load_failed',
          message,
        });
      }
    }

    try {
      await this.channel.request<void>(
        'host/start_sources',
        {
          trace_id: shortId(),
          span_id: shortId(),
        },
        { timeoutMs: 60_000 },
      );
    } catch (err) {
      await this.services.daemonLog.write({
        level: 'warn',
        source: 'harness',
        event: 'source.start_failed',
        message: (err as Error).message,
        fields: { workspace_id: this.workspace.id },
      });
    }
  }

  private wireExit(child: ChildProcess): void {
    child.once('exit', (code, signal) => {
      this.child = null;
      if (this.channel) {
        this.channel.failPendingRequests(
          Object.assign(new Error('pluginHost exited'), {
            code: A5ErrorCode.PLUGIN_CRASHED,
          }),
        );
      }
      if (!this.shouldRestart()) return;
      this.restartAttempt += 1;
      this.emit('crashed', {
        exitCode: code,
        signal,
        attempt: this.restartAttempt,
      });
      if (this.restartAttempt > RESTART_DELAYS_MS.length) {
        this.emit('gave_up');
        return;
      }
      const delay =
        RESTART_DELAYS_MS[this.restartAttempt - 1] ??
        RESTART_DELAYS_MS[RESTART_DELAYS_MS.length - 1]!;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.shouldRestart()) return;
        this.spawnOnce()
          .then(() => {
            const attempt = this.restartAttempt;
            this.restartAttempt = 0;
            this.emit('restarted', { attempt });
          })
          .catch(async (err) => {
            await this.handleRestartFailure(err);
          });
      }, delay);
    });
  }

  private async handleRestartFailure(err: unknown): Promise<void> {
    if (!this.shouldRestart()) return;
    this.restartAttempt += 1;

    await this.services.daemonLog.write({
      level: 'warn',
      source: 'harness',
      event: 'plugin_host_restart_failed',
      message: (err as Error)?.message ?? String(err),
      fields: { attempt: this.restartAttempt },
    });

    this.emit('crashed', {
      exitCode: null,
      signal: null,
      attempt: this.restartAttempt,
    });

    if (this.restartAttempt > RESTART_DELAYS_MS.length) {
      this.emit('gave_up');
      return;
    }

    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (!this.shouldRestart()) return;
    const delay =
      RESTART_DELAYS_MS[this.restartAttempt - 1] ??
      RESTART_DELAYS_MS[RESTART_DELAYS_MS.length - 1]!;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.shouldRestart()) return;
      this.spawnOnce().catch(async (err) => {
        await this.handleRestartFailure(err);
      });
    }, delay);
  }

  private shouldRestart(): boolean {
    return !this.shuttingDown && this.services.isWorkspaceOpen(this.workspace.id);
  }

  private workspaceFromBridge(params: Record<string, unknown>): WorkspaceMeta {
    const claimed = params['workspace_id'];
    if (typeof claimed === 'string' && claimed !== this.workspace.id) {
      throw workspaceMismatch(this.workspace.id, claimed);
    }
    return this.workspace;
  }

  private async guardIpcRequest<T>(
    operation: string,
    params: Record<string, unknown>,
    handler: () => Promise<T> | T,
    fields: Record<string, unknown> | ((error: unknown) => Record<string, unknown>) = {},
  ): Promise<T> {
    try {
      return await handler();
    } catch (error) {
      const logger = await this.services
        .pickLog(this.workspace.id)
        .catch(() => this.services.daemonLog);
      const sessionId = typeof params['session_id'] === 'string'
        ? params['session_id']
        : undefined;
      const scope: GuardScope = {
        kind: 'ipc',
        source: 'harness',
        workspaceId: this.workspace.id,
        ...(sessionId ? { sessionId } : {}),
      };
      let diagnosticFields: Record<string, unknown> = {};
      let diagnosticFailure: { error: unknown } | undefined;
      try {
        // Include property reads in the boundary, not only the callback call.
        diagnosticFields = { ...(typeof fields === 'function' ? fields(error) : fields) };
      } catch (fieldsError) {
        diagnosticFailure = { error: fieldsError };
      }
      const ambient = currentTrace();
      const requestTraceId = typeof params['trace_id'] === 'string' ? params['trace_id'] : undefined;
      // Never borrow a parent/span from an unrelated ambient trace.
      const fallback = !requestTraceId || requestTraceId === ambient?.trace_id ? ambient : undefined;
      await withTrace({
        ...fallback,
        trace_id: requestTraceId ?? fallback?.trace_id ?? shortId(),
        span_id: typeof params['span_id'] === 'string' ? params['span_id'] : fallback?.span_id ?? shortId(),
        parent_span_id: typeof params['parent_span_id'] === 'string'
          ? params['parent_span_id'] : fallback?.parent_span_id,
      }, async () => {
        if (diagnosticFailure) {
          await logErrorBestEffort(logger, {
            ...scope,
            fields: { operation, phase: 'diagnostic_fields' },
          }, diagnosticFailure.error);
        }
        await logErrorBestEffort(
          logger,
          {
            ...scope,
            fields: {
              ...diagnosticFields,
              operation,
              ...(typeof params['trace_id'] === 'string'
                ? { trace_id: params['trace_id'] }
                : {}),
              ...(typeof params['span_id'] === 'string'
                ? { span_id: params['span_id'] }
                : {}),
              ...(typeof params['parent_span_id'] === 'string'
                ? { parent_span_id: params['parent_span_id'] }
                : {}),
              ...(typeof params['run_id'] === 'string'
                ? { run_id: params['run_id'] }
                : {}),
              ...(typeof params['spawner_plugin'] === 'string'
                ? { plugin_id: params['spawner_plugin'] }
                : {}),
            },
          },
          error,
        );
      });
      throw error;
    }
  }

  // ─── incoming main/* handlers ───────────────────────────────────────────

  private wireIncoming(channel: IpcChannel): void {
    channel.onNotification('main/wiki_notification', async (params) => {
      const notification = params['notification'] as import('@a5/sdk/ipc').WorkspaceWikiNotification | undefined;
      if (!notification || notification.workspace_id !== this.workspace.id) {
        await this.services.daemonLog.write({
          level: 'warn', source: 'plugin', event: 'workspace_wiki.notification_workspace_mismatch',
          fields: { expected_workspace_id: this.workspace.id, claimed_workspace_id: notification?.workspace_id },
        }).catch(() => {});
        return;
      }
      this.emit('wiki_notification', notification);
    });

    channel.onNotification('main/log', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const writer = await this.services.loggerFor(ws.id);
      const traceWorkspaceId = ws.id;
      const level =
        (params['level'] as 'debug' | 'info' | 'warn' | 'error') ?? 'info';
      const fields =
        (params['fields'] as Record<string, unknown> | undefined) ?? undefined;
      const error = params['error'];
      const structuredError = error && typeof error === 'object'
        ? error as A5Error
        : undefined;
      const message = (params['message'] as string) ?? '';
      const event =
        typeof params['event'] === 'string'
          ? (params['event'] as string)
          : 'plugin.log';
      await writer.write({
        level,
        source: 'plugin',
        source_detail: (params['plugin'] as string) ?? 'unknown',
        event,
        ...(message !== '' ? { message } : {}),
        ...(fields ? { fields } : {}),
        ...(structuredError ? { error: structuredError } : {}),
        trace: {
          trace_id: (params['trace_id'] as string) ?? shortId(),
          span_id: (params['span_id'] as string) ?? shortId(),
          ...(typeof params['parent_span_id'] === 'string'
            ? { parent_span_id: params['parent_span_id'] as string }
            : {}),
          workspace_id: traceWorkspaceId,
        },
      });
    });

    channel.onRequest('main/register_plugin', async (params) => {
      // pluginHost echoes the manifest as the load_plugin response too, so this
      // is the redundant "explicit" registration path. Idempotent upsert.
      const manifest = sanitizeForIpc(params) as unknown as PluginManifest;
      this.registry.upsert(manifest);
      this.emit('plugin_registered', manifest);
      return undefined;
    });

    channel.onRequest('main/get_workspace_meta', async (params) => {
      const ws = this.workspaceFromBridge(params);
      return {
        workspace: { id: ws.id, name: ws.name, root: ws.root },
      };
    });

    channel.onNotification('main/activity_changed', async (params) => {
      const ws = this.workspaceFromBridge(params);
      this.services.emit('activity.changed', {
        workspace_id: ws.id,
        authority: String(params['authority'] ?? 'plugin'),
        ...(typeof params['source_id'] === 'string'
          ? { source_id: params['source_id'] }
          : {}),
      });
    });

    channel.onRequest('main/get_memory_read_leases', async (params) => {
      const ws = this.workspaceFromBridge(params);
      if (params['scope'] !== 'workspace' && params['scope'] !== 'user') throw new Error('Invalid memory scope');
      const root = params['scope'] === 'user' ? path.join(xdgConfigA5(), 'memory') : path.join(ws.root, '.a5', 'memory');
      return { pid: process.pid, active_ids: activeMemoryReadLeaseIds(root) };
    });

    channel.onRequest('main/get_diff_engine_config', async () =>
      diffEngineConfig(this.services.config),
    );

    channel.onRequest('main/get_scheduler_task_status', async (params) => {
      const ws = this.workspaceFromBridge(params);
      return this.services.scheduler.getStatus(
        String(params['plugin'] ?? ''),
        String(params['task_id'] ?? ''),
        ws.id,
      );
    });

    channel.onRequest('main/get_session_meta', async (params) => {
      const workspaceId = String(params['workspace_id'] ?? '');
      const sessionId = String(params['session_id'] ?? '');
      // findMetaById validates the workspace and probes disk; map any failure
      // (unknown workspace/session) to a null view rather than throwing across IPC.
      let meta = null;
      try {
        meta = await this.services.sessions.findMetaById(workspaceId, sessionId);
      } catch {
        meta = null;
      }
      return {
        session: meta
          ? {
              id: meta.id, workspace_id: meta.workspace_id, type: meta.type,
              ...(meta.spawner ? { spawner: meta.spawner } : {}),
              ...(meta.created_at ? { created_at: meta.created_at } : {}),
              ...(meta.system_prompt_snapshot?.session_started
                ? {
                    session_started: {
                      ...meta.system_prompt_snapshot.session_started,
                    },
                  }
                : {}),
            }
          : null,
      };
    });

    channel.onRequest('main/get_session_annotation_index', async (params) => {
      // Workspace authority is the bridge binding, not the payload
      //; a mismatched `workspace_id` is rejected in there.
      const ws = this.workspaceFromBridge(params);
      const plugin = String(params['plugin'] ?? '');
      const sessionId = String(params['session_id'] ?? '');
      // A plugin may only read namespaces it declared, so one plugin's
      // provenance is never visible to another.
      const declared =
        this.registry.sessionAnnotationIndexNamespacesFor(plugin);
      if (declared.size === 0) return { index: {} };
      const requested = Array.isArray(params['namespaces'])
        ? new Set(
            (params['namespaces'] as unknown[]).filter(
              (ns): ns is string =>
                typeof ns === 'string' && declared.has(ns),
            ),
          )
        : declared;
      if (requested.size === 0) return { index: {} };

      let meta = null;
      try {
        meta = await this.services.sessions.findMetaById(ws.id, sessionId);
      } catch (error) {
        // `findMetaById` already returns null for an unknown session, so
        // anything thrown here is a real storage failure — EACCES, corrupt
        // `session.json`, an unresolvable workspace root. Still degrade to an
        // empty index, because a consumer asking "was this already delivered?"
        // must be able to fall back to re-delivering. But the caller
        // cannot tell that apart from "never recorded", so the cause has to
        // reach the log or the failure leaves no trace at all.
        const logger = await this.services
          .pickLog(ws.id)
          .catch(() => this.services.daemonLog);
        await logErrorBestEffort(logger, {
          kind: 'ipc',
          source: 'harness',
          workspaceId: ws.id,
          ...(sessionId ? { sessionId } : {}),
          fields: {
            operation: 'main/get_session_annotation_index',
            phase: 'load_session_meta',
            namespaces: [...requested],
          },
        }, error);
        meta = null;
      }
      if (!meta) return { index: {} };
      return {
        index: selectSessionAnnotationIndex(
          sanitizeSessionAnnotationIndex(meta.session_annotation_index),
          requested,
        ),
      };
    });

    channel.onRequest('main/list_running_sessions', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const sessions: Array<{
        session_id: string;
        type: 'interactive' | 'autonomous';
        title?: string;
        mentioned_node_ids?: string[];
      }> = [];

      // interactive: resolve the (small) active-turn set in parallel — cheaper
      // than listing every session on disk, and the reads are independent.
      const interactiveRunning = (
        await Promise.all(
          [...this.services.interactiveInflight].map((sid) =>
            this.services.sessions.findMetaById(ws.id, sid).catch(() => null),
          ),
        )
      ).filter((m): m is SessionMeta => m !== null);
      const autonomousRunning = [
        ...this.services.autonomousScheduler.listRunning(ws.id),
        ...this.services.agentExecutions.listRunning(ws.id),
      ];

      // Reverse-lookup mentioned[] for the running set in ONE indexed query
      // (vs scanning every context node with a per-node N+1 listMentioned).
      const runningIds = [
        ...interactiveRunning.map((m) => m.id),
        ...autonomousRunning.map((j) => j.session_id),
      ];
      const mentionedBySession = this.services
        .aciFor(ws.id)
        .context.mentionedNodeIdsBySessions(runningIds);

      // Titles: prefer each interactive session's generated stored title,
      // falling back to its last user query for legacy sessions, in parallel.
      const titleBySession = new Map<string, string>();
      await Promise.all(
        interactiveRunning.map(async (meta) => {
          const title = await this.services.sessions
            .displayTitle(ws, meta)
            .catch(() => null);
          if (title) titleBySession.set(meta.id, title);
        }),
      );

      for (const meta of interactiveRunning) {
        const title = titleBySession.get(meta.id);
        const mentioned = mentionedBySession.get(meta.id);
        sessions.push({
          session_id: meta.id,
          type: 'interactive',
          ...(title ? { title } : {}),
          ...(mentioned && mentioned.length > 0 ? { mentioned_node_ids: mentioned } : {}),
        });
      }
      for (const job of autonomousRunning) {
        const title = job.reason ?? job.first_user_text;
        const mentioned = mentionedBySession.get(job.session_id);
        sessions.push({
          session_id: job.session_id,
          type: 'autonomous',
          ...(title ? { title } : {}),
          ...(mentioned && mentioned.length > 0 ? { mentioned_node_ids: mentioned } : {}),
        });
      }
      return { sessions };
    });

    channel.onRequest('main/list_recent_sessions', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const since = Date.parse(String(params['since'] ?? ''));
      const sinceMs = Number.isFinite(since) ? since : 0;
      const limit =
        typeof params['limit'] === 'number' && Number.isFinite(params['limit'])
          ? Math.max(1, Math.floor(params['limit']))
          : 20;
      const all = (
        await this.services.sessions.list(ws.id, 'interactive').catch(() => [])
      ).filter((meta) => {
        const createdAt = Date.parse(meta.created_at);
        const lastActiveAt = Date.parse(meta.last_active_at);
        return (
          (Number.isFinite(createdAt) && createdAt >= sinceMs) ||
          (Number.isFinite(lastActiveAt) && lastActiveAt >= sinceMs)
        );
      });

      all.sort(
        (a, b) => Date.parse(b.last_active_at) - Date.parse(a.last_active_at),
      );
      const selected = all.slice(0, limit);
      const mentionedBySession = this.services
        .aciFor(ws.id)
        .context.mentionedNodeIdsBySessions(selected.map((m) => m.id));

      const sessions = await Promise.all(
        selected.map(async (meta) => {
          const title = await this.services.sessions
            .displayTitle(ws, meta)
            .catch(() => null);
          const mentioned = mentionedBySession.get(meta.id);
          return {
            session_id: meta.id,
            type: meta.type,
            created_at: meta.created_at,
            last_active_at: meta.last_active_at,
            ...(title ? { title } : {}),
            ...(mentioned && mentioned.length > 0 ? { mentioned_node_ids: mentioned } : {}),
          };
        }),
      );
      return { sessions };
    });

    channel.onRequest('main/list_recent_memories', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const limit =
        typeof params['limit'] === 'number' && Number.isFinite(params['limit'])
          ? Math.max(1, Math.floor(params['limit']))
          : 20;
      const memories = await listRecentMemoriesForWorkspace(
        ws.root,
        limit,
      );
      return { memories };
    });

    channel.onNotification('main/register_plugin_failed', async (params) => {
      const name = String(params['plugin'] ?? 'unknown');
      const errMsg = String(params['error'] ?? 'unknown');
      this.registry.markFailed(name, errMsg);
      await this.services.daemonLog.write({
        level: 'error',
        source: 'plugin',
        source_detail: name,
        event: 'plugin.register_failed',
        message: errMsg,
      });
    });

    channel.onRequest('main/request_permission_update', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const rule = params['rule'] as { effect: 'allow' | 'deny'; pattern: string };
      const persist = params['persist'] !== false;
      const manager = await this.services.permissionManagerFor(ws.id);
      const r = await manager.update(
        { effect: rule.effect, pattern: rule.pattern, scope: 'pattern' },
        {
          hierarchy: 'workspace',
          persist,
          grantedBy: 'plugin_install',
        },
      );
      return r;
    });

    channel.onRequest('main/spawn_autonomous', async (params, signal) => {
      const ws = this.workspaceFromBridge(params);
      const invocationToken = typeof params['caller_invocation_token'] === 'string'
        ? params['caller_invocation_token']
        : undefined;
      const invocation = invocationToken
        ? this.pluginToolInvocations.get(invocationToken)
        : undefined;
      if (invocationToken && !invocation) {
        throw new Error('plugin_tool_caller_provenance_expired');
      }
      if (invocation?.kind === 'agent' && !invocation.caller) {
        throw new Error('plugin_tool_caller_provenance_unresolved');
      }
      const caller = invocation?.kind === 'agent'
        ? invocation.caller!
        : undefined;
      let slotReservation: AgentExecutionSlotReservation | undefined;
      if (caller) {
        // Reserve synchronously before the first await. A plugin may launch a
        // fire-and-forget helper and return its tool response immediately.
        slotReservation =
          this.services.agentExecutions.reserveSharedPoolSlot(caller);
      }
      const rawTimeoutMs = params['execution_timeout_ms'];
      const executionTimeoutMs =
        typeof rawTimeoutMs === 'number' &&
        Number.isFinite(rawTimeoutMs) &&
        rawTimeoutMs > 0
        ? Math.min(2_147_000_000, Math.floor(rawTimeoutMs))
        : undefined;
      try {
        const { spawnAutonomous } = await import('../autonomous/runner.js');
        const handle = await spawnAutonomous(
          this.services,
          {
            spawnerPlugin: String(params['spawner_plugin'] ?? 'unknown'),
            workspaceId: ws.id,
            resumeSessionId: (
              params['resume_session_id'] as string | undefined
            ),
            ...(params['semantic_build_generation_id'] !== undefined
              ? { semanticBuildGenerationId: params['semantic_build_generation_id'] as string }
              : {}),
            initialMessages: (params['initial_messages'] as
              import('@a5/sdk').LLMMessage[]) ?? [],
            permissions: (params['permissions'] as
              import('@a5/sdk').PermissionRule[]) ?? [],
            reason: (params['reason'] as string | undefined),
            ...(executionTimeoutMs !== undefined
              ? { executionTimeoutMs }
              : {}),
            ...(params['execution_deadline_at'] !== undefined
              ? { executionDeadlineAt: params['execution_deadline_at'] as string }
              : {}),
            admissionAbort: signal,
            systemPrompt: (params['system_prompt'] as string | undefined),
            inheritSystemPromptFromSessionId: (
              params['inherit_system_prompt_from_session_id'] as string | undefined
            ),
            cachePrefixMessageCount: (
              params['cache_prefix_message_count'] as number | undefined
            ),
            subagentDelegation: (
              params['subagent_delegation'] as
                import('../agent-execution/index.js').AgentSubagentDelegationPolicy
                | undefined
            ),
          },
          caller,
          slotReservation,
        );
        return {
          run_id: handle.run_id,
          session_id: handle.session_id,
        };
      } finally {
        if (slotReservation) {
          this.services.agentExecutions.releaseSharedPoolSlotReservation(
            slotReservation,
          );
        }
      }
    });

    channel.onRequest('main/get_run', (params) =>
      this.guardIpcRequest('main/get_run', params, () => {
        const ws = this.workspaceFromBridge(params);
        const runId = String(params['run_id'] ?? '');
        const sessionId = String(params['session_id'] ?? '');
        const pluginId = String(params['spawner_plugin'] ?? '');
        if (!runId || !sessionId || !pluginId) return { state: 'not_found' };
        return this.services.agentExecutions.observePluginRun(
          runId,
          sessionId,
          {
            workspace_id: ws.id,
            plugin_id: pluginId,
          },
        ) ?? { state: 'not_found' };
      }));

    channel.onRequest('main/cancel_run', (params) =>
      this.guardIpcRequest('main/cancel_run', params, async () => {
        const ws = this.workspaceFromBridge(params);
        const runId = String(params['run_id'] ?? '');
        const sessionId = String(params['session_id'] ?? '');
        const pluginId = String(params['spawner_plugin'] ?? '');
        if (!runId || !sessionId || !pluginId) {
          return { cancelled: false, reason: 'not_found' };
        }
        const result = await this.services.agentExecutions.cancelPluginRun(
          runId,
          sessionId,
          { workspace_id: ws.id, plugin_id: pluginId },
          typeof params['reason'] === 'string'
            ? params['reason']
            : 'plugin_cancelled',
        );
        return result.cancelled
          ? { cancelled: true }
          : { cancelled: false, reason: result.reason };
      }));

    channel.onRequest('main/settle_autodream_agent', (params, signal) =>
      this.guardIpcRequest('main/settle_autodream_agent', params, async () => {
        this.workspaceFromBridge(params);
        if (params['spawner_plugin'] !== 'autodream') {
          throw new Error('Autodream recovery requires the Autodream plugin');
        }
        return { settled: await this.services.agentExecutions.settlePluginExecutions('autodream', signal) };
      }));

    channel.onRequest('main/complete_structured_model', async (params) => {
      const { completeStructuredModel } = await import('../../react/llm/structured-completion.js');
      const ws = this.workspaceFromBridge(params);
      const out = await completeStructuredModel(this.services, {
        workspaceId: ws.id,
        messages: (params['messages'] as import('@a5/sdk').LLMMessage[]) ?? [],
        schemaName: String(params['schema_name'] ?? 'unknown'),
        outputSchema: (params['output_schema'] as Record<string, unknown>) ?? {},
        maxOutputTokens: Number(params['max_output_tokens']),
        deadlineMs: Number(params['deadline_ms']),
        traceId: String(params['trace_id']),
      });
      return {
        final_text: out.finalText,
        stop_reason: out.stopReason,
        ...(out.usage ? { usage: out.usage } : {}),
      };
    });

    channel.onRequest('main/push_steering', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const targets = (params['target_sessions'] as string[] | undefined) ?? [];
      const items = (params['items'] as Array<{
        message: {
          from: string;
          content: string;
          annotations?: unknown;
        };
        arrived_at: string;
        source: 'plugin_hook' | 'plugin_async';
      }>) ?? [];
      // Plugin steering is real-time-only. Deliver only to
      // sessions with a live interactive turn whose `before_model_call`
      // middleware will drain it on the next call. Targets that already settled
      // (e.g. the turn ended while the diff-engine judge was still running) are
      // dropped, never woken — this is the freshest liveness gate, at delivery.
      const live: string[] = [];
      const settled: string[] = [];
      for (const sid of targets) {
        if (this.services.hasInteractiveInflight(sid)) live.push(sid);
        else settled.push(sid);
      }
      if (live.length > 0) {
        this.services.steeringQueue.pushBatch(
          live,
          items.map((it) => ({
            message: {
              from: it.message.from,
              content: it.message.content,
              ...(it.message.annotations !== undefined
                ? {
                    annotations: normalizeAnnotations(
                      it.message.annotations,
                    ),
                  }
                : {}),
            },
            arrived_at: it.arrived_at,
            source: it.source ?? 'plugin_async',
          })),
        );
      }
      if (settled.length > 0) {
        const writer = await this.services.loggerFor(ws.id);
        await writer.write({
          level: 'debug',
          source: 'harness',
          event: 'steering.dropped_no_live_turn',
          message: `dropped plugin steering for ${settled.length} settled session(s)`,
          fields: { settled_sessions: settled, item_count: items.length },
          trace: {
            trace_id: (params['trace_id'] as string) ?? shortId(),
            span_id: (params['span_id'] as string) ?? shortId(),
            workspace_id: ws.id,
          },
        });
      }
      return undefined;
    });

    channel.onRequest('main/get_aci_node', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const id = String(params['id'] ?? '');
      return store.context.get(id);
    });
    channel.onRequest('main/list_aci_nodes', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const opts: {
        source?: string;
        pathPrefix?: string;
        tombstoned?: 'only' | 'exclude' | 'any';
        cursor?: { updated_at: string; id: string };
        limit?: number;
      } = {};
      if (typeof params['source'] === 'string') opts.source = params['source'];
      if (typeof params['path_prefix'] === 'string') opts.pathPrefix = params['path_prefix'];
      if (params['tombstoned'] === 'only' || params['tombstoned'] === 'exclude' || params['tombstoned'] === 'any') {
        opts.tombstoned = params['tombstoned'];
      }
      const cursor = params['cursor'];
      if (
        cursor
        && typeof cursor === 'object'
        && !Array.isArray(cursor)
        && typeof (cursor as Record<string, unknown>)['updated_at'] === 'string'
        && typeof (cursor as Record<string, unknown>)['id'] === 'string'
      ) {
        opts.cursor = cursor as { updated_at: string; id: string };
      }
      if (typeof params['limit'] !== 'number' && !opts.cursor) {
        return { nodes: store.context.list(opts) };
      }
      const page = store.context.listPage({
        ...opts,
        limit: typeof params['limit'] === 'number'
          ? Math.max(1, Math.floor(params['limit']))
          : 100,
      });
      return {
        nodes: page.nodes,
        ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
      };
    });
    channel.onRequest('main/count_aci_nodes', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const count = store.context.countBySource({ tombstoned: 'exclude' })
        .reduce((total, entry) => total + entry.count, 0);
      return { count };
    });
    channel.onRequest('main/list_aci_context_after_cursor', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      return {
        nodes: store.context.listAfterCursor({
          ...(params['cursor']
            ? { cursor: params['cursor'] as { updated_at: string; id: string } }
            : {}),
          limit: Number(params['limit'] ?? 1),
        }),
      };
    });
    channel.onRequest('main/list_aci_semantic', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      if (params['roots_only'] === true) {
        return {
          nodes: store.semantic.getRoots({
            ...(typeof params['limit'] === 'number' ? { limit: params['limit'] } : {}),
            ...(params['after'] ? { after: params['after'] as { last_built_at: string; id: string } } : {}),
          }),
        };
      }
      return { nodes: store.semantic.getFlatForest() };
    });
    channel.onRequest('main/count_aci_semantic', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      return { count: store.semantic.count() };
    });
    channel.onRequest('main/get_aci_semantic_forest', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const rootId = typeof params['root_id'] === 'string' ? params['root_id'] : undefined;
      if (rootId) return store.semantic.getSubtree(rootId, params['max_depth'] as number | undefined);
      return { nodes: store.semantic.getFlatForest(), truncated: false };
    });
    channel.onRequest('main/get_aci_semantic_revision', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      return { revision: store.semanticRevision() };
    });
    channel.onRequest('main/probe_aci_semantic_build', (params) =>
      this.guardIpcRequest('main/probe_aci_semantic_build', params, () => {
        const ws = this.workspaceFromBridge(params);
        return this.services.aciFor(ws.id).semanticBuild.probe();
      }));
    channel.onRequest('main/migrate_aci_semantic_build_state', (params) =>
      this.guardIpcRequest('main/migrate_aci_semantic_build_state', params, () => {
        const ws = this.workspaceFromBridge(params);
        this.services.aciFor(ws.id).semanticBuild.migrateLegacyState({
          ...(typeof params['last_full_review_at'] === 'string'
            ? { last_full_review_at: params['last_full_review_at'] }
            : {}),
        });
        return { ok: true };
      }));
    channel.onRequest('main/prepare_aci_semantic_build', (params) =>
      this.guardIpcRequest('main/prepare_aci_semantic_build', params, () => {
        const ws = this.workspaceFromBridge(params);
        return this.services.aciFor(ws.id).semanticBuild.prepare({
          reason: params['reason'] as import('@a5/sdk').SemanticBuildReason,
        });
      }));
    channel.onRequest('main/execute_aci_semantic_db', (params) =>
      this.guardIpcRequest('main/execute_aci_semantic_db', params, () => {
        const ws = this.workspaceFromBridge(params);
        const token = typeof params['caller_invocation_token'] === 'string'
          ? params['caller_invocation_token']
          : undefined;
        const binding = token ? this.pluginToolInvocations.get(token) : undefined;
        if (!binding || binding.kind !== 'agent' || !binding.caller) {
          throw new Error('semantic_db requires an active autonomous Agent caller');
        }
        const origin = binding.caller.source_origin;
        const rootRunId = origin.kind === 'subagent'
          ? origin.root_run_id
          : binding.caller.source_run_id;
        return this.services.aciFor(ws.id).semanticBuild.executeSql(
          String(params['generation_id']),
          String(params['sql'] ?? ''),
          rootRunId,
        );
      }));
    channel.onRequest('main/publish_aci_semantic_build', (params) =>
      this.guardIpcRequest('main/publish_aci_semantic_build', params, () => {
        const ws = this.workspaceFromBridge(params);
        return this.services.aciFor(ws.id).semanticBuild.publish(
          String(params['generation_id']),
        );
      }));
    channel.onRequest('main/interrupt_aci_semantic_build', (params) =>
      this.guardIpcRequest('main/interrupt_aci_semantic_build', params, () => {
        const ws = this.workspaceFromBridge(params);
        this.services.aciFor(ws.id).semanticBuild.interrupt(
          String(params['generation_id']),
          typeof params['error'] === 'string' ? params['error'] : undefined,
        );
        return { ok: true };
      }));
    channel.onRequest('main/abandon_aci_semantic_build', (params) =>
      this.guardIpcRequest('main/abandon_aci_semantic_build', params, () => {
        const ws = this.workspaceFromBridge(params);
        this.services.aciFor(ws.id).semanticBuild.abandon(
          String(params['generation_id']),
        );
        return { ok: true };
      }));
    channel.onRequest('main/get_aci_semantic_build_status', (params) =>
      this.guardIpcRequest('main/get_aci_semantic_build_status', params, () => {
        const ws = this.workspaceFromBridge(params);
        return this.services.aciFor(ws.id).semanticBuild.status();
      }));
    channel.onRequest('main/append_aci_mentioned', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const id = String(params['id'] ?? '');
      const mention = params['mention'] as import('@a5/sdk').AciMention;
      const ok = store.context.appendMention(id, mention);
      return { ok };
    });
    channel.onRequest('main/replace_aci_mentioned', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const id = String(params['id'] ?? '');
      const mentions = (params['mentions'] as import('@a5/sdk').AciMention[]) ?? [];
      store.context.replaceMentioned(id, mentions);
      return { ok: true };
    });
    channel.onRequest('main/patch_aci_node', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const id = String(params['id'] ?? '');
      const fields = (params['fields'] as Partial<
        Omit<import('@a5/sdk').AciContextNode, 'id' | 'mentioned'>
      >) ?? {};
      const result = await store.patchContext(id, fields);
      return {
        ok: result.status === 'applied' || result.status === 'unchanged',
        status: result.status,
      };
    });
    channel.onRequest('main/upsert_aci_node', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      // The `mentioned` field is append-only and not modified through upsert.
      const node = params as unknown as import('@a5/sdk').AciContextNode;
      await store.upsertContext(node);
      return undefined;
    });
    channel.onRequest('main/delete_aci_node', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const id = String(params['id'] ?? '');
      await store.deleteContext(id);
      return undefined;
    });
    channel.onRequest('main/get_source_seq', async (params) => {
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const sourceType = String(params['source_type'] ?? '');
      const seq = store.meta.getSeq(sourceType);
      return seq !== null ? { seq } : {};
    });

    channel.onRequest('main/publish_proposal_evidence', async (params) =>
      this.guardIpcRequest('main/publish_proposal_evidence', params, () => {
        const ws = this.workspaceFromBridge(params);
        // Strip only known IPC metadata. Keep every other key so
        // ingest can reject unknown business fields instead of hiding them.
        const { envelope, payload } = splitPluginRequestEnvelope(params);
        const publisherPlugin = String(envelope['publisher_plugin'] ?? '');
        return publishPluginEvidence({
          services: this.services,
          workspaceId: ws.id,
          workspaceRoot: ws.root,
          manifest: this.registry.get(publisherPlugin),
          publisherPlugin,
          params: payload,
        });
      }, (error) => ({
        ...Object.fromEntries(
          ['publisher_plugin', 'source_id', 'idempotency_key']
            .filter((key) => typeof params[key] === 'string')
            .map((key) => [key, (params[key] as string).slice(0, 256)]),
        ),
        ...(error instanceof ProposalPublishError
          ? {
              proposal_error_code: error.data.proposal_error.code,
              retryable: error.data.proposal_error.retryable,
            }
          : {}),
      })),
    );

    const eventNames = new Set<string>(EVENT_NAMES);

    channel.onRequest('main/dispatch_event', async (params) => {
      const eventName = String(params['event'] ?? '');
      if (!eventNames.has(eventName)) {
        throw new Error(`main/dispatch_event: unsupported event ${eventName}`);
      }
      // The bridge owns the workspace boundary. A plugin may not dispatch an
      // event into another workspace by supplying a forged payload field.
      const payload = {
        ...((params['payload'] as Record<string, unknown>) ?? {}),
        workspace_id: this.workspace.id,
      } as EventPayload;
      try {
        const ack = await this.services.hookBus.fireWithAcknowledgement(eventName as EventName, payload);
        return { handled_count: ack.handled_count, failed_count: ack.failed_count };
      } catch (error) {
        // HookBus normally isolates individual handler failures. Keep this
        // guarded boundary for a future system-hook failure and make the ack
        // shape useful without turning a completed maintenance pass into a
        // second failure.
        await this.services.daemonLog.write({
          level: 'warn',
          source: 'plugin',
          event: 'dispatch_event.failed',
          message: error instanceof Error ? error.message : String(error),
          fields: { event: eventName, workspace_id: this.workspace.id },
        }).catch(() => {});
        return { handled_count: 0, failed_count: 1 };
      }
    });

    channel.onNotification('main/emit_event', async (params) => {
      const eventName = String(params['event'] ?? '');

      if (!eventNames.has(eventName)) {
        await this.services.daemonLog.write({
          level: 'warn',
          source: 'plugin',
          event: 'emit_event.invalid_event',
          fields: { event: eventName },
        });
        return;
      }

      await this.services.hookBus.fire(
        eventName as EventName,
        {
          ...((params['payload'] as Record<string, unknown>) ?? {}),
          workspace_id: this.workspace.id,
        } as EventPayload,
      );

      await this.services.daemonLog.write({
        level: 'debug',
        source: 'plugin',
        event: 'emit_event',
        fields: { event: eventName },
      });
    });
    channel.onNotification('main/emit_source_event', async (params) => {
      // Route source events to the request workspace's ACI store. — the SourceMultiplexer in pluginHost forwards every subscribe
      // callback through this notification.
      const ws = this.workspaceFromBridge(params);
      const store = this.services.aciFor(ws.id);
      const sourceType = String(params['source_type'] ?? '');
      const event = params['event'] as import('@a5/sdk').SourceEvent;
      const logger = await this.services.pickLog(ws.id);
      // L3 boundary: a single malformed/throwing source event
      // is logged and skipped; it does not crash main or block other sources.
      // seq advancement is owned by applySourceEvent — if it throws, seq is
      // simply not advanced for that event, which is the correct skip behaviour.
      await runGuarded(
        logger,
        { kind: 'source', source: 'source', workspaceId: ws.id, fields: { source_type: sourceType, event_type: event.type } },
        () => store.applySourceEvent(sourceType, event),
      );
    });
  }
}

function workspaceMismatch(bound: string, claimed: string): Error & {
  code: number;
  data: A5Error;
} {
  const err = new Error(
    `pluginHost workspace mismatch: bound=${bound} claimed=${claimed}`,
  );
  return Object.assign(err, {
    code: -32100,
    data: {
      code: A5ErrorCode.HARNESS_INTERNAL,
      source: 'harness',
      retryable: false,
      message: 'pluginHost workspace mismatch',
      details: { bound_workspace_id: bound, claimed_workspace_id: claimed },
    } satisfies A5Error,
  });
}

function waitForExit(
  child: ChildProcess,
  ms: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, ms);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

interface RecentMemoryFile {
  scope: 'workspace' | 'user';
  root: string;
  rel: string;
  full: string;
  updatedAtMs: number;
}

async function listRecentMemoriesForWorkspace(
  workspaceRoot: string,
  limit: number,
): Promise<import('@a5/sdk').RecentMemoryView[]> {
  const roots: Array<{ scope: 'workspace' | 'user'; root: string }> = [
    { scope: 'workspace', root: path.join(workspaceRoot, '.a5/memory') },
    { scope: 'user', root: userMemoryDir() },
  ];
  const files: RecentMemoryFile[] = [];
  for (const { scope, root } of roots) {
    files.push(...(await listRecentMemoryFiles(scope, root)));
  }
  files.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.rel.localeCompare(b.rel));
  const selected = files.slice(0, limit);
  const memories = await Promise.all(selected.map(readRecentMemoryFile));
  return memories.filter(
    (memory): memory is import('@a5/sdk').RecentMemoryView => memory !== null,
  );
}

async function listRecentMemoryFiles(
  scope: 'workspace' | 'user',
  root: string,
): Promise<RecentMemoryFile[]> {
  const out: RecentMemoryFile[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const rel = path.relative(root, full);
      if (rel === 'MEMORY.md') continue;
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(full);
      } catch {
        continue;
      }
      out.push({
        scope,
        root,
        rel,
        full,
        updatedAtMs: stat.mtimeMs,
      });
    }
  }
  await walk(root);
  return out;
}

async function readRecentMemoryFile(
  file: RecentMemoryFile,
): Promise<import('@a5/sdk').RecentMemoryView | null> {
  try {
    const raw = await fs.readFile(file.full, 'utf8');
    const frontmatter = parseMemoryFrontmatter(raw);
    const body = stripMemoryFrontmatter(raw).trim();
    const previewSource = body || raw.trim();
    return {
      scope: file.scope,
      path: file.rel,
      updated_at: new Date(file.updatedAtMs).toISOString(),
      ...(frontmatter.name ? { title: frontmatter.name } : {}),
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      preview: compactText(previewSource, RECENT_MEMORY_PREVIEW_CHARS),
    };
  } catch {
    return null;
  }
}

function parseMemoryFrontmatter(content: string): {
  name?: string;
  description?: string;
} {
  if (!content.startsWith('---')) return {};
  const endIdx = content.indexOf('\n---', 3);
  if (endIdx === -1) return {};
  const block = content.slice(4, endIdx);
  const out: { name?: string; description?: string } = {};
  const unquote = (s: string): string => s.trim().replace(/^["']|["']$/g, '');
  for (const line of block.split('\n')) {
    const nameMatch = line.trim().match(/^name:\s*(.+)/);
    if (nameMatch?.[1]) {
      out.name = unquote(nameMatch[1]);
      continue;
    }
    const descMatch = line.trim().match(/^description:\s*(.+)/);
    if (descMatch?.[1]) out.description = unquote(descMatch[1]);
  }
  return out;
}

function stripMemoryFrontmatter(content: string): string {
  if (!content.startsWith('---')) return content;
  const endIdx = content.indexOf('\n---', 3);
  if (endIdx === -1) return content;
  return content.slice(endIdx + 4);
}

function compactText(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max).trimEnd()}...`;
}

function userMemoryDir(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  if (xdg) return path.join(xdg, 'a5', 'memory');
  return path.join(os.homedir(), '.config', 'a5', 'memory');
}
