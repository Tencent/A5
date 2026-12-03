// @a5/sdk/runtime
// Plugin author API. Implementation is split between this file (module-level
// collectors) and the pluginHost loader, which harvests collectors after each
// plugin's `register()` returns and wires up IPC for `spawnAutonomous`.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventName } from './events/index.js';
import type {
  HookHandler,
} from './hook.js';
import type {
  HookRegistration,
  HookMatcher,
} from './plugin.js';
import type {
  ToolDefinition,
} from './tool.js';
import type {
  SourceContract,
} from './source.js';
import type {
  ScheduledTaskPolicy,
  ScheduledTaskProbeHandler,
  ScheduledTaskRegistration,
  ScheduledTaskRunHandler,
  ScheduledTaskRequestHandler,
  ScheduledTaskStatusHandler,
} from './scheduler.js';
import type {
  LLMMessage,
} from './llm.js';
import type {
  PermissionRule,
} from './permission.js';
import type { A5Error } from './error.js';
import type {
  ActivitySourceProvider,
} from './activity.js';
import type {
  MainRequests,
  TraceFields,
  WorkspaceMetaView,
  SessionMetaView,
  SessionAnnotationIndexEntry,
  WorkspaceWikiNotification,
} from './ipc.js';
import type {
  PublishProposalEvidenceInput,
  PublishProposalEvidenceResult,
} from './proposal.js';

// ─── module-level collectors ────────────────────────────────────────────────
// pluginHost loader reads these between `clear()` and
// the next plugin's `register()` to harvest handler implementations.

const _hookHandlerStore = new Map<string, HookHandler<EventName>>();
const _toolHandlerStore = new Map<
  string,
  NonNullable<ToolDefinition['handler']>
>();
const _sourceContractStore = new Map<string, SourceContract>();
/** task_id -> { probe, run }; loader harvests these between plugin loads. */
const _scheduledTaskHandlerStore = new Map<
  string,
  {
    probe: ScheduledTaskProbeHandler;
    run: ScheduledTaskRunHandler;
    request?: ScheduledTaskRequestHandler;
    status?: ScheduledTaskStatusHandler;
  }
>();
/** One optional built-in-only ACP bridge for Wiki manual runs. */
let _workspaceWikiManualRunHandler: WorkspaceWikiManualRunHandler | null = null;
let _workspaceWikiStatusHandler: WorkspaceWikiStatusHandler | null = null;
let _workspaceWikiCommandHandler: WorkspaceWikiCommandHandler | null = null;
let _activitySourceProvider: ActivitySourceProvider | null = null;
let _activityChangedDelegate: (input: {
  workspace_id: string;
  authority?: string;
  source_id?: string;
}) => void = () => undefined;
/** optional callback invoked when daemon config is reloaded. */
let _configReloadHandler: (() => Promise<void>) | null = null;

export interface WorkspaceWikiManualRunInput {
  workspace_id: string;
  session_id?: string;
  request_id: string;
}

export interface WorkspaceWikiManualRunResult {
  status: 'running' | 'queued' | 'already_queued' | 'rejected';
  job_id?: string;
  reason?: string;
}

export type WorkspaceWikiManualRunHandler = (
  input: WorkspaceWikiManualRunInput,
) => Promise<WorkspaceWikiManualRunResult> | WorkspaceWikiManualRunResult;

/**
 * Workspace-bound command surface for the built-in Wiki plugin. The host
 * owns routing and workspace isolation; implementations own validation and
 * persistence of the domain payloads.
 */
export type WorkspaceWikiCommand =
  | {
      kind: 'read_snapshot';
      view: 'list' | 'get' | 'status';
      page_id?: string;
      /** Optional canonical Published Source revision for historical reads. */
      revision?: string;
      tags?: string[];
      include_archived?: boolean;
      cursor?: string;
      limit?: number;
    }
  | {
      kind: 'repair_status';
    }
  | {
      /** Validate and publish saved edits from the isolated external worktree. */
      kind: 'apply_local_changes';
    };

export interface WorkspaceWikiCommandInput {
  workspace_id: string;
  command: WorkspaceWikiCommand;
}

/**
 * Result schemas remain command-owned while the Git store is introduced.
 * Keeping the transport JSON-object-shaped prevents unsafe `unknown` values
 * from leaking across the pluginHost boundary.
 */
export type WorkspaceWikiCommandResult = Record<string, unknown>;

export type WorkspaceWikiCommandHandler = (
  input: WorkspaceWikiCommandInput,
  signal?: AbortSignal,
) => Promise<WorkspaceWikiCommandResult> | WorkspaceWikiCommandResult;

/** Internal — used by pluginHost loader between plugin loads. */
export function _clearCollectors(): void {
  _hookHandlerStore.clear();
  _toolHandlerStore.clear();
  _sourceContractStore.clear();
  _scheduledTaskHandlerStore.clear();
  _workspaceWikiManualRunHandler = null;
  _workspaceWikiStatusHandler = null;
  _workspaceWikiCommandHandler = null;
  _activitySourceProvider = null;
  _configReloadHandler = null;
}

/** Internal — harvests collected handlers after a plugin's `register()`. */
export function _harvestCollectors(): {
  hookHandlers: Map<string, HookHandler<EventName>>;
  toolHandlers: Map<string, NonNullable<ToolDefinition['handler']>>;
  sourceContracts: Map<string, SourceContract>;
  scheduledTaskHandlers: Map<
    string,
    {
      probe: ScheduledTaskProbeHandler;
      run: ScheduledTaskRunHandler;
      request?: ScheduledTaskRequestHandler;
      status?: ScheduledTaskStatusHandler;
    }
  >;
  workspaceWikiManualRunHandler: WorkspaceWikiManualRunHandler | null;
  workspaceWikiStatusHandler: WorkspaceWikiStatusHandler | null;
  workspaceWikiCommandHandler: WorkspaceWikiCommandHandler | null;
  activitySourceProvider: ActivitySourceProvider | null;
  configReloadHandler: (() => Promise<void>) | null;
} {
  return {
    hookHandlers: new Map(_hookHandlerStore),
    toolHandlers: new Map(_toolHandlerStore),
    sourceContracts: new Map(_sourceContractStore),
    scheduledTaskHandlers: new Map(_scheduledTaskHandlerStore),
    workspaceWikiManualRunHandler: _workspaceWikiManualRunHandler,
    workspaceWikiStatusHandler: _workspaceWikiStatusHandler,
    workspaceWikiCommandHandler: _workspaceWikiCommandHandler,
    activitySourceProvider: _activitySourceProvider,
    configReloadHandler: _configReloadHandler,
  };
}

// ─── public defineXxx functions ─────────────────────────────────────────────

let _idCounter = 0;
function _autoId(prefix: string): string {
  return `${prefix}-${(_idCounter++).toString(36)}-${Date.now().toString(36)}`;
}

export interface DefineHookOptions {
  id?: string;
  matcher?: HookMatcher;
  timeout_ms?: number;
}

export function defineHook<E extends EventName>(
  event: E,
  handler: HookHandler<E>,
  opts?: DefineHookOptions,
): HookRegistration {
  const id = opts?.id ?? _autoId(event);
  _hookHandlerStore.set(id, handler as HookHandler<EventName>);
  return {
    id,
    event,
    ...(opts?.matcher !== undefined ? { matcher: opts.matcher } : {}),
    ...(opts?.timeout_ms !== undefined ? { timeout_ms: opts.timeout_ms } : {}),
  };
}

export function defineTool<TArgs, TResult>(
  def: ToolDefinition<TArgs, TResult>,
): ToolDefinition<TArgs, TResult> {
  if (def.handler) {
    _toolHandlerStore.set(
      def.name,
      def.handler as NonNullable<ToolDefinition['handler']>,
    );
  }
  return def;
}

export function defineSource<TEntity>(
  contract: SourceContract<TEntity>,
): SourceContract<TEntity> {
  _sourceContractStore.set(contract.type, contract as SourceContract);
  return contract;
}

export interface DefineScheduledTaskOptions {
  /** Stable id used by daemon scheduler to address this task. Auto-generated if omitted. */
  id?: string;
  /** Soft per-call timeout (ms) for probe / run dispatches. Default 30 minutes. */
  timeout_ms?: number;
  /** Run dispatch override. 0 disables only the outer run wait timeout. */
  run_timeout_ms?: number;
}

/**
 * Declare a daemon-driven adaptive scheduled task. Plugin authors describe
 * cadence + provide `probe(ctx)` and `run(ctx)` handlers; the daemon-global
 * SchedulerService owns *when* to actually fire (poll interval, idle/safety
 * gates, single-flight, transient pin of dormant workspaces, manual FIFO
 * queueing). The handlers run in the pluginHost child like any plugin code
 * (may call `spawnAutonomous`, `ipcRequest`, etc.).
 */
export function defineScheduledTask(
  policy: ScheduledTaskPolicy,
  handlers: {
    probe: ScheduledTaskProbeHandler;
    run: ScheduledTaskRunHandler;
    request?: ScheduledTaskRequestHandler;
    status?: ScheduledTaskStatusHandler;
  },
  opts?: DefineScheduledTaskOptions,
): ScheduledTaskRegistration {
  const id = opts?.id ?? _autoId('task');
  _scheduledTaskHandlerStore.set(id, {
    probe: handlers.probe,
    run: handlers.run,
    ...(handlers.request ? { request: handlers.request } : {}),
    ...(handlers.status ? { status: handlers.status } : {}),
  });
  return {
    id,
    policy,
    ...(opts?.timeout_ms !== undefined ? { timeout_ms: opts.timeout_ms } : {}),
    ...(opts?.run_timeout_ms !== undefined ? { run_timeout_ms: opts.run_timeout_ms } : {}),
  };
}

/**
 * Register the workspace-wiki plugin's manual-run bridge. It is intentionally
 * narrow rather than a generic ACP-to-plugin escape hatch: callers supply no
 * prompt, source material, permissions, or mutations.
 */
export function defineWorkspaceWikiManualRun(
  handler: WorkspaceWikiManualRunHandler,
): void {
  _workspaceWikiManualRunHandler = handler;
}

export interface WorkspaceWikiStatusResult {
  /** Immutable release snapshots waiting for validation/main integration. */
  queue_length: number;
  /** A Wiki Agent is running or a release snapshot is being validated. */
  in_flight: boolean;
  /** Stable identity when exactly one Wiki Agent run is active. */
  in_flight_job_id?: string;
}

export type WorkspaceWikiStatusHandler = (
  workspaceId: string,
  signal?: AbortSignal,
) => Promise<WorkspaceWikiStatusResult> | WorkspaceWikiStatusResult;

/** Register the built-in Wiki plugin's read-only runtime status provider. */
export function defineWorkspaceWikiStatus(handler: WorkspaceWikiStatusHandler): void {
  _workspaceWikiStatusHandler = handler;
}

/** Register the built-in Wiki plugin's workspace-bound command handler. */
export function defineWorkspaceWikiCommand(
  handler: WorkspaceWikiCommandHandler,
): void {
  _workspaceWikiCommandHandler = handler;
}

/** Register this plugin's single source-owned Activity snapshot provider. */
export function defineActivitySource(provider: ActivitySourceProvider): void {
  _activitySourceProvider = provider;
}

/** Internal — pluginHost wires the Activity invalidation notification bridge. */
export function _setActivityChangedDelegate(
  delegate: typeof _activityChangedDelegate,
): void {
  _activityChangedDelegate = delegate;
}

/**
 * Register a callback invoked when daemon config is reloaded.
 * Plugins use this to invalidate cached config values so they re-read fresh
 * values on next access. Only one handler per plugin; subsequent calls replace.
 */
export function defineConfigReloadHandler(handler: () => Promise<void>): void {
  _configReloadHandler = handler;
}

// ─── current plugin context (for attribution) ──────────────────────────────
//
// The plugin host wraps each tool / hook handler call in `runWithPlugin(name,
// () => handler(...))`. While the handler — and any async work it forks —
// runs, `currentPlugin()` returns that name. Used by the `spawnAutonomous`
// delegate to attribute the spawn to the right plugin so the ceiling check
// can run (without this, `__plugin_host__` is propagated and the runner's
// ceiling lookup returns null → ceiling validation is skipped).

interface PluginContext {
  plugin: string;
  callerInvocationToken?: string;
}

const _pluginAls = new AsyncLocalStorage<PluginContext>();

/** Internal — wrap a handler call so `currentPlugin()` resolves inside it. */
export function runWithPlugin<T>(
  plugin: string,
  fn: () => Promise<T>,
  internal?: { callerInvocationToken?: string },
): Promise<T> {
  return _pluginAls.run({
    plugin,
    ...(internal?.callerInvocationToken
      ? { callerInvocationToken: internal.callerInvocationToken }
      : {}),
  }, fn);
}

/** Returns the plugin name on whose behalf code is currently running, or `null`. */
export function currentPlugin(): string | null {
  return _pluginAls.getStore()?.plugin ?? null;
}

// ─── spawnAutonomous: IPC delegate ──────────────────────────────────────────

export interface SpawnAutonomousSpec {
  workspace_id: string;
  initial_messages: LLMMessage[];
  /** Continue the same plugin-owned autonomous conversation with a new run. */
  resume_session_id?: string;
  /** Autodream root only: Core binds candidate ownership before execution. */
  semantic_build_generation_id?: string;
  /** Must be a subset of the plugin's manifest `autonomous_permission_ceiling`. */
  permissions?: PermissionRule[];
  /** Optional reason recorded on the spawned session. */
  reason?: string;
  /** Core-owned deadline covering queued, running, and finalizing states. */
  execution_timeout_ms?: number;
  /** Optional ISO deadline that also includes submission preparation. */
  execution_deadline_at?: string;
  /** Defaults to current ALS trace context inside pluginHost. */
  trace_id?: string;
  /**
   * Use this exact assembled system prompt for the autonomous session. Mutually
   * exclusive with inherit_system_prompt_from_session_id.
 */
  system_prompt?: string;
  /**
   * Copy the frozen system prompt snapshot from an existing session in the same
   * workspace instead of assembling a fresh autonomous prompt.
 */
  inherit_system_prompt_from_session_id?: string;
  /**
   * Number of initial_messages that belong to the reusable foreground prefix.
   * When provided, prompt-cache BP2 is placed on that prefix boundary instead of
   * the final task message.
 */
  cache_prefix_message_count?: number;
  /** Explicit authority for this maintenance root to create children. */
  subagent_delegation?: {
    permission_ceiling: PermissionRule[];
  };
}

export type RunStatus<TResult> =
  | { state: 'queued' | 'running' | 'finalizing' }
  | { state: 'completed'; result: TResult }
  | { state: 'failed'; error: string; stop_reason?: string }
  | { state: 'cancelled'; stop_reason: string };

export type RunCancelResult =
  | { cancelled: true }
  | {
      cancelled: false;
      reason: 'already_terminal' | 'not_found';
    };

export interface RunHandle<TResult> {
  readonly run_id: string;
  getStatus(): Promise<RunStatus<TResult>>;
  wait(options?: { signal?: AbortSignal }): Promise<TResult>;
  cancel(reason?: string): Promise<RunCancelResult>;
}

export interface AutonomousExecutionResult {
  run_id: string;
  session_id: string;
  stop_reason: string;
  final_text?: string;
}

export interface AutonomousExecutionHandle
  extends RunHandle<AutonomousExecutionResult> {
  readonly session_id: string;
}

export type SpawnAutonomousDelegate = (
  spec: SpawnAutonomousSpec,
  callerInvocationToken?: string,
) => Promise<AutonomousExecutionHandle>;

let _spawnDelegate: SpawnAutonomousDelegate | null = null;

/**
 * Internal — pluginHost main.ts wires the IPC-backed implementation early
 * in startup. Plugin authors should never call this.
 */
export function _setSpawnAutonomousDelegate(d: SpawnAutonomousDelegate): void {
  _spawnDelegate = d;
}

export async function spawnAutonomous(
  spec: SpawnAutonomousSpec,
): Promise<AutonomousExecutionHandle> {
  if (!_spawnDelegate) {
    throw new Error(
      'spawnAutonomous called outside pluginHost runtime; ' +
        'delegate has not been wired by the pluginHost loader.',
    );
  }
  return _spawnDelegate(spec, _pluginAls.getStore()?.callerInvocationToken);
}

// ─── generic IPC escape hatch (built-in plugins only) ──────────────────────
//
// Phase 9: built-in plugins (Diff Engine, Autodream) need to call main-side
// IPC methods beyond `spawn_autonomous` — e.g. `main/list_aci_nodes`,
// `main/upsert_aci_node`. A typed delegate per method would explode the SDK
// surface; instead we expose ONE generic call. Plugin authors should consider
// this "internal API" — third-party plugins should not lean on it directly.

type MainRequestMethod = keyof MainRequests;

type PublicIpcParams<M extends MainRequestMethod> = Omit<
  MainRequests[M]['req'],
  keyof TraceFields | 'publisher_plugin' | 'spawner_plugin' | 'caller_invocation_token'
  // Evidence's session is attribution; other methods use it as a business target.
  | (M extends 'main/publish_proposal_evidence' ? 'session_id' : never)
>;

type IpcResult<M extends MainRequestMethod> = MainRequests[M]['res'];

export type IpcRequestDelegate = <R = unknown>(
  method: string,
  params: Record<string, unknown>,
  callerInvocationToken?: string,
  signal?: AbortSignal,
) => Promise<R>;

let _ipcRequestDelegate: IpcRequestDelegate | null = null;

/** Internal — pluginHost main.ts wires this at startup. */
export function _setIpcRequestDelegate(d: IpcRequestDelegate): void {
  _ipcRequestDelegate = d;
}

/**
 * Send a typed `main/<method>` IPC request. Intended for built-in
 * plugins that need ACI list / patch operations beyond the typed
 * `spawnAutonomous` delegate. Throws when called outside pluginHost.
 */
export async function ipcRequest<M extends MainRequestMethod>(
  method: M,
  params: PublicIpcParams<M>,
  signal?: AbortSignal,
): Promise<IpcResult<M>> {
  if (!_ipcRequestDelegate) {
    throw new Error(
      'ipcRequest called outside pluginHost runtime; delegate not wired.',
    );
  }
  return _ipcRequestDelegate<IpcResult<M>>(
    method,
    params as Record<string, unknown>,
    _pluginAls.getStore()?.callerInvocationToken,
    signal,
  );
}

/**
 * Publish one immutable Evidence record. The plugin and workspace
 * identities are host-bound and therefore intentionally absent from input.
 */
export async function publishProposalEvidence(
  input: PublishProposalEvidenceInput,
): Promise<PublishProposalEvidenceResult> {
  const workspaceId = process.env['A5_WORKSPACE_ID'];
  if (!workspaceId) {
    throw new Error('publishProposalEvidence called without a bound workspace');
  }
  return ipcRequest('main/publish_proposal_evidence', {
    workspace_id: workspaceId,
    ...input,
  });
}

export type {
  WorkspaceMetaView,
  SessionMetaView,
  SessionAnnotationIndexEntry,
};

export async function getWorkspaceMeta(
  workspaceId: string,
): Promise<WorkspaceMetaView | null> {
  const res = await ipcRequest('main/get_workspace_meta', {
    workspace_id: workspaceId,
  });
  return res.workspace;
}

/**
 * Resolve a session's metadata by id via main (SessionManager.findMetaById —
 * in-process cache fast-path, falling back to a disk probe of
 * `sessions/<type>/`). Returns `null` when the workspace or session is
 * unknown. Lets plugins read the authoritative session `type` instead of
 * guessing from the on-disk session-directory layout.
 */
export async function getSessionMeta(
  workspaceId: string,
  sessionId: string,
): Promise<SessionMetaView | null> {
  const res = await ipcRequest('main/get_session_meta', {
    workspace_id: workspaceId,
    session_id: sessionId,
  });
  return res.session;
}

/**
 * Read back the session annotation index for namespaces this plugin declared
 * in `PluginManifest.session_annotation_index`.
 *
 * Only declared namespaces are returned, so one plugin cannot read another's
 * provenance. Unknown workspace/session yields an empty index rather than an
 * error — callers answering "was this session already told X?" should treat
 * that the same as "never told".
 */
export async function getSessionAnnotationIndex(
  workspaceId: string,
  sessionId: string,
  namespaces?: string[],
): Promise<Record<string, SessionAnnotationIndexEntry>> {
  const res = await ipcRequest('main/get_session_annotation_index', {
    plugin: currentPlugin() ?? '',
    workspace_id: workspaceId,
    session_id: sessionId,
    ...(namespaces ? { namespaces } : {}),
  });
  return res.index;
}

// ─── plugin log helper (fire-and-forget to main/log) ───────────────────────
//
// Plugin hooks + timer callbacks + autonomous loops live OUTSIDE the
// per-call ctx scope where `ctx.log` is available. This helper gives them
// a one-line way to emit a structured log line straight to the workspace
// LogWriter via the IPC `main/log` notification. The plugin-host wires the
// delegate at startup; calls before wiring are silently dropped.

export type PluginLogDelegate = (
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  message?: string,
  fields?: Record<string, unknown>,
  error?: A5Error,
) => void;

let _pluginLogDelegate: PluginLogDelegate | null = null;

/** Internal — pluginHost main.ts wires this at startup. */
export function _setPluginLogDelegate(d: PluginLogDelegate): void {
  _pluginLogDelegate = d;
}

/**
 * Emit a structured log line from anywhere in plugin code. Fires
 * `main/log` as a notification — no response, no await needed. Outside
 * the pluginHost runtime this is a no-op (so tests that exercise plugin
 * code stand-alone don't crash).
 */
export function pluginLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  message?: string,
  fields?: Record<string, unknown>,
  error?: A5Error,
): void {
  _pluginLogDelegate?.(level, event, message, fields, error);
}

/** Invalidate the current workspace's aggregate Activity snapshot. */
export function notifyActivityChanged(input: {
  workspace_id: string;
  source_id?: string;
}): void {
  _activityChangedDelegate({
    workspace_id: input.workspace_id,
    ...(currentPlugin() ? { authority: currentPlugin()! } : {}),
    ...(input.source_id ? { source_id: input.source_id } : {}),
  });
}

export type WorkspaceWikiNotificationDelegate = (
  notification: WorkspaceWikiNotification,
) => void;

const _workspaceWikiNotificationDelegates = new Set<WorkspaceWikiNotificationDelegate>();

/** Internal — pluginHost wires the workspace Wiki ACP-notification bridge. */
export function _setWorkspaceWikiNotificationDelegate(
  delegate: WorkspaceWikiNotificationDelegate,
): void {
  _workspaceWikiNotificationDelegates.clear();
  _workspaceWikiNotificationDelegates.add(delegate);
}

/** Internal — allow more than one host observer without a module-global overwrite. */
export function _addWorkspaceWikiNotificationDelegate(
  delegate: WorkspaceWikiNotificationDelegate,
): () => void {
  _workspaceWikiNotificationDelegates.add(delegate);
  return () => {
    _workspaceWikiNotificationDelegates.delete(delegate);
  };
}

/** Built-in workspace-wiki plugin only; source and page bodies never cross it. */
export function notifyWorkspaceWiki(notification: WorkspaceWikiNotification): void {
  for (const delegate of _workspaceWikiNotificationDelegates) delegate(notification);
  notifyActivityChanged({
    workspace_id: notification.workspace_id,
    ...('job_id' in notification
      ? { source_id: notification.job_id }
      : {}),
  });
}

// Shared memory mutation and lifecycle protocol.
export { withMemoryMutationLock } from "./memory/lock.js";
export * from "./memory/lifecycle.js";
export { memoryUnderstandingBudget, memoryOverviewStatus, isMemoryOverview, memoryPositiveInt } from "./memory/policy.js";
export { memoryBudgetError, MEMORY_STALE_OVERVIEW } from "./memory/prompts.js";

export { ensureSafeMemoryRoot, ensureParentDirectoriesWithoutSymlinks, lstatPathWithoutSymlinks, lstatPathWithoutSymlinksIfPresent, sameFileIdentity } from './memory/paths.js';
