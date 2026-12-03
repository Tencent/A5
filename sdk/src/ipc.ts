// @a5/sdk/ipc
// IPC envelope types shared by harness/core (main side) and harness/plugin-host
// (child side). Plugin authors do not import this subpath; harness internals do.

import type { EventName, EventPayload } from './events/index.js';
import type { HookResult } from './hook.js';
import type { ToolResult } from './tool.js';
import type { LLMMessage } from './llm.js';
import type { PermissionRule } from './permission.js';
import type { A5Error } from './error.js';
import type {
  AciContextNode,
  AciMention,
  AciSemanticNode,
  SemanticBuildProbe,
  SemanticBuildReason,
  SemanticBuildStatusView,
  SemanticDbResult,
  PreparedSemanticBuild,
  PublishSemanticBuildResult,
} from './aci.js';
import type { PluginManifest } from './plugin.js';
import type { SkillManifest } from './skill.js';
import type { SourceEvent } from './source.js';
import type {
  ScheduledTaskProbeResult,
  ScheduledTaskRunResult,
  ScheduledTaskRequestResult,
  ScheduledTaskPublicStatus,
  ScheduledTaskStateView,
  ScheduledTaskTrigger,
  ScheduledWorkspaceCandidate,
  ScheduledTaskStatusResult,
} from './scheduler.js';
import type {
  WorkspaceWikiCommand,
  WorkspaceWikiCommandResult,
} from './runtime.js';
import type {
  PublishProposalEvidenceInput,
  PublishProposalEvidenceResult,
} from './proposal.js';
import type { Annotations } from './annotations.js';
import type {
  ActivityProjectionDiagnostic,
  SemanticActivityWorkUnitV1,
} from './activity.js';

/**
 * Trace fields carried at the top of every IPC `params` object.
 * Missing fields are protocol errors (JSON-RPC `-32600`).
 */
export interface TraceFields {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
}

/** Metadata on the generic pluginHost → main request delegate. */
export interface PluginRequestEnvelope extends TraceFields {
  workspace_id?: string;
  /** Host trace attribution for Evidence; not a plugin-selected target session. */
  session_id?: string;
  /** Injected by pluginHost after plugin-authored params. */
  publisher_plugin: string;
  /** Automatically propagated by pluginHost, never plugin-authored. */
  caller_invocation_token?: string;
}

/** Both injection and Evidence extraction use this exhaustive key set. */
export const PLUGIN_REQUEST_ENVELOPE_FIELDS = {
  trace_id: true,
  span_id: true,
  parent_span_id: true,
  workspace_id: true,
  session_id: true,
  publisher_plugin: true,
  caller_invocation_token: true,
} as const satisfies Record<keyof PluginRequestEnvelope, true>;

// ─── main process → pluginHost ──────────────────────────────────────────────

export interface InitializeRequest extends TraceFields {
  workspace_path: string;
  workspace_id: string;
  sdk_version: string;
  /** 产品版本；host 端回显为 pluginhost_version。 */
  a5_version: string;
  /** Plugin names; load order = manifest declaration order. */
  active_plugins: string[];
}

export interface InitializeResult {
  pluginhost_version: string;
}

export interface LoadPluginRequest extends TraceFields {
  /** Configured plugin name, used for attribution and logs. */
  plugin: string;
  /** Importable ESM specifier: a bare package name, file URL, or absolute path. */
  plugin_path: string;
  /** Optional manifest name sanity check. */
  expected_manifest_name?: string;
}

export interface DispatchHookRequest extends TraceFields {
  event: EventName;
  /** Plugin-internal handler id (manifest-allocated). */
  hook_id: string;
  /** Plugin name, for pluginHost-side routing. */
  plugin: string;
  /** Payload with modifications from previous hooks in the chain already applied. */
  payload: EventPayload;
}

export interface CallPluginToolRequest extends TraceFields {
  tool_name: string;
  tool_args: Record<string, unknown>;
  /** Anthropic tool_use_id; needed to pair tool_result on the model side. */
  tool_use_id: string;
  workspace_id: string;
  session_id: string;
  /** Opaque daemon-issued capability; never exposed in ToolCallContext. */
  caller_invocation_token?: string;
}

export type LifecycleEvent = TraceFields & { type: 'shutdown' };

/**
 * Scheduler -> pluginHost probe call.
 * Daemon scheduler dispatches one of these per workspace per poll cycle
 * (the executor is always the target workspace's own pluginHost bridge).
 */
export interface ProbeScheduledTaskRequest extends TraceFields {
  /** Plugin name owning the task. */
  plugin: string;
  /** Plugin-local task id (set via `defineScheduledTask`). */
  task_id: string;
  /** Workspaces this probe should consider. For executor=per-workspace this
   * is usually a single-element array, but the protocol supports batches. */
  workspace_ids: string[];
  /** Read-only state snapshot (`last_run_started_at`, …). */
  state: ScheduledTaskStateView;
}

/**
 * Scheduler -> pluginHost run call.
 */
export interface DispatchScheduledTaskRequest extends TraceFields {
  plugin: string;
  task_id: string;
  trigger: ScheduledTaskTrigger;
  /** Daemon-issued run id (correlates with poll/run/log events). */
  run_id: string;
  metadata?: Record<string, unknown>;
  workspaces: Array<{
    workspace_id: string;
    candidate: ScheduledWorkspaceCandidate;
  }>;
}

/** Main → pluginHost request for a restricted manual Wiki Agent run. */
export interface RequestWorkspaceWikiRunRequest extends TraceFields {
  workspace_id: string;
  session_id?: string;
  request_id: string;
}

export interface RequestWorkspaceWikiRunResponse {
  status: 'running' | 'queued' | 'already_queued' | 'rejected';
  job_id?: string;
  reason?: string;
}

export interface RequestWorkspaceWikiStatusRequest extends TraceFields {
  workspace_id: string;
}

export interface RequestWorkspaceWikiStatusResponse {
  /** Immutable release snapshots waiting for validation/main integration. */
  queue_length: number;
  /** A Wiki Agent is running or a release snapshot is being validated. */
  in_flight: boolean;
  /** Stable identity when exactly one Wiki Agent run is active. */
  in_flight_job_id?: string;
}

export interface RequestWorkspaceWikiCommandRequest extends TraceFields {
  workspace_id: string;
  command: WorkspaceWikiCommand;
}

export type RequestWorkspaceWikiCommandResponse = WorkspaceWikiCommandResult;

export interface RequestActivitySourceRequest extends TraceFields {
  workspace_id: string;
  limit: number;
}

export interface RequestActivitySourceResponse {
  units: SemanticActivityWorkUnitV1[];
  diagnostics: ActivityProjectionDiagnostic[];
}

/** `host/*` method table — main → pluginHost requests. */
export interface HostRequests {
  'host/initialize': { req: InitializeRequest; res: InitializeResult };
  'host/load_plugin': { req: LoadPluginRequest; res: PluginManifest };
  'host/start_sources': { req: TraceFields; res: void };
  'host/dispatch_hook': {
    req: DispatchHookRequest;
    res: { result: HookResult; failed: boolean };
  };
  'host/call_plugin_tool': { req: CallPluginToolRequest; res: ToolResult };
  'host/lifecycle': { req: LifecycleEvent; res: void };
  'host/get_skills': { req: TraceFields; res: { skills: SkillManifest[] } };
  'host/get_system_prompt_section': {
    req: TraceFields & { plugin: string; workspace_id: string };
    res: { section: string };
  };
  /** scheduler queries plugin for per-workspace candidates. */
  'host/probe_scheduled_task': {
    req: ProbeScheduledTaskRequest;
    res: ScheduledTaskProbeResult;
  };
  /** scheduler asks plugin to actually execute one run. */
  'host/dispatch_scheduled_task': {
    req: DispatchScheduledTaskRequest;
    res: ScheduledTaskRunResult;
  };
  'host/get_semantic_rebuild_status': {
    req: TraceFields & { plugin: string; task_id: string; workspace_id: string };
    res: ScheduledTaskStatusResult;
  };
  'host/request_scheduled_task_work': {
    req: TraceFields & {
      plugin: string;
      task_id: string;
      workspace_id: string;
      metadata?: Record<string, unknown>;
    };
    res: ScheduledTaskRequestResult;
  };
  'host/request_workspace_wiki_run': {
    req: RequestWorkspaceWikiRunRequest;
    res: RequestWorkspaceWikiRunResponse;
  };
  'host/get_workspace_wiki_status': {
    req: RequestWorkspaceWikiStatusRequest;
    res: RequestWorkspaceWikiStatusResponse;
  };
  'host/request_workspace_wiki_command': {
    req: RequestWorkspaceWikiCommandRequest;
    res: RequestWorkspaceWikiCommandResponse;
  };
  'host/get_activity_source': {
    req: RequestActivitySourceRequest;
    res: RequestActivitySourceResponse;
  };
  /** Notify pluginHost to invalidate cached config values after a reload. */
  'host/invalidate_config_cache': { req: TraceFields; res: void };
}

// ─── pluginHost → main process ──────────────────────────────────────────────

export interface SpawnAutonomousRequest extends TraceFields {
  workspace_id: string;
  /** Existing plugin-owned autonomous session to continue. */
  resume_session_id?: string;
  /** Autodream maintenance root; bound atomically during Core admission. */
  semantic_build_generation_id?: string;
  /** Automatically propagated by pluginHost runtime, never plugin-authored. */
  caller_invocation_token?: string;
  initial_messages: LLMMessage[];
  /** Subset of plugin manifest's `autonomous_permission_ceiling`. */
  permissions?: PermissionRule[];
  /** Optional reason recorded on the spawned session. */
  reason?: string;
  /** Core-owned deadline covering queued, running, and finalizing states. */
  execution_timeout_ms?: number;
  /** Optional absolute ISO deadline, including preparation. */
  execution_deadline_at?: string;
  /**
   * Exact assembled system prompt to store on the spawned session instead of
   * assembling one in the runner. Mutually exclusive with
   * inherit_system_prompt_from_session_id.
 */
  system_prompt?: string;
  /** Session id in the same workspace whose frozen prompt snapshot is copied. */
  inherit_system_prompt_from_session_id?: string;
  /** Foreground prefix length inside initial_messages for prompt-cache BP2. */
  cache_prefix_message_count?: number;
  /** Explicit maintenance-root delegation ceiling. */
  subagent_delegation?: {
    permission_ceiling: PermissionRule[];
  };
  spawner_plugin: string;
}

export interface SpawnAutonomousResponse {
  run_id: string;
  session_id: string;
}

export interface GetRunRequest extends TraceFields {
  workspace_id: string;
  run_id: string;
  session_id: string;
  /** Frozen by pluginHost from the SDK runtime attribution. */
  spawner_plugin: string;
}

export type GetRunResponse =
  | import('./runtime.js').RunStatus<
      import('./runtime.js').AutonomousExecutionResult
    >
  | { state: 'not_found' };

export interface CancelRunRequest extends TraceFields {
  workspace_id: string;
  run_id: string;
  session_id: string;
  reason?: string;
  /** Frozen by pluginHost from the SDK runtime attribution. */
  spawner_plugin: string;
}

export interface StructuredModelCompletionRequest extends TraceFields {
  workspace_id: string;
  messages: LLMMessage[];
  schema_name: string;
  /** JSON Schema enforced by providers that support structured output. */
  output_schema: Record<string, unknown>;
  max_output_tokens: number;
  deadline_ms: number;
}

export interface StructuredModelCompletionResponse {
  final_text: string;
  stop_reason: string | null;
  usage?: { input_tokens: number; output_tokens: number };
}

export interface PermissionUpdateRequest extends TraceFields {
  workspace_id: string;
  rule: PermissionRule;
  /** `true` writes through to `.a5/permissions.json`; `false` is session-scope only. */
  persist: boolean;
}

export interface PushSteeringRequest extends TraceFields {
  /** Empty array = broadcast to all active sessions in the workspace. */
  target_sessions: string[];
  items: SteeringItem[];
}

export interface SteeringMessage {
  /** `<message from="…">` tag. */
  from: string;
  content: string;
  /** Hidden machine metadata; never rendered into model-facing content. */
  annotations?: Annotations;
}

export interface SteeringItem {
  /** Semantic payload kept distinct from the runtime delivery envelope. */
  message: SteeringMessage;
  /** ISO 8601. Required — SteeringQueue orders by this. */
  arrived_at: string;
  /**
   * Distinguishes hook synchronous return path from async push path
   * . Harness uses this only for telemetry / debugging.
 */
  source: 'plugin_hook' | 'plugin_async';
}

export interface EmitEventNotification extends TraceFields {
  event: EventName;
  payload: EventPayload;
}

/** Request/ack equivalent of `main/emit_event` for lifecycle boundaries that
 * must durably finish their hook work before the originating workflow returns. */
export interface DispatchEventRequest extends TraceFields {
  event: EventName;
  payload: EventPayload;
}

export interface DispatchEventResponse {
  handled_count: number;
  failed_count: number;
}

export interface EmitSourceEventNotification extends TraceFields {
  workspace_id: string;
  source_type: string;
  event: SourceEvent;
}

export type WorkspaceWikiNotification =
  | { kind: 'run_started'; workspace_id: string; job_id: string }
  | { kind: 'run_completed'; workspace_id: string; job_id: string; status: 'published' | 'no_change' | 'failed' | 'interrupted' }
  | { kind: 'source_published'; workspace_id: string; source_commit: string };

export interface EmitWorkspaceWikiNotification extends TraceFields {
  notification: WorkspaceWikiNotification;
}

export interface LogEntry extends TraceFields {
  level: 'debug' | 'info' | 'warn' | 'error';
  event?: string;
  message?: string;
  fields?: Record<string, unknown>;
  error?: A5Error;
  workspace_id: string;
  plugin: string;
}

export interface GetSourceSeqRequest extends TraceFields {
  workspace_id: string;
  source_type: string;
}

export interface WorkspaceMetaView {
  id: string;
  name: string;
  root: string;
}

/** Minimal session view returned by `main/get_session_meta`. */
export interface SessionMetaView {
  id: string;
  workspace_id: string;
  type: 'interactive' | 'autonomous';
  spawner?: {
    kind?: 'plugin' | 'subagent' | 'scheduled_task';
    plugin?: string;
    reason: string;
    /** Present for direct sub-agents; owned by daemon session metadata. */
    parent_session_id?: string;
  };
  /** ISO 8601 session creation time. */
  created_at?: string;
  /**
   * The `Session started` date/zone this session's frozen system prompt
   * actually states.
   *
   * Prefer this over deriving a date from `created_at`: a forked session
   * inherits its parent's prompt verbatim but gets a fresh `created_at`, so
   * only this field says what the model was really told.
 */
  session_started?: { date: string; timezone: string };
}

/**
 * One projected annotation record returned by
 * `main/get_session_annotation_index`. `data` is the verbatim
 * payload the declaring plugin wrote; the harness never interprets it.
 */
export interface SessionAnnotationIndexEntry {
  from: string;
  data: Annotations;
  committed_at: string;
}

/**
 * One currently-running session, returned by `main/list_running_sessions`
 * . "Running" = an interactive session with an active turn, or
 * an autonomous job in the `running` state. Used by the Diff Engine steering
 * judge to decide which live work a new ACI event is relevant to.
 */
export interface RunningSessionView {
  session_id: string;
  type: 'interactive' | 'autonomous';
  /** What the session is doing: interactive generated title, or autonomous spawn reason / first seed text. */
  title?: string;
  /** ACI context node ids this session has referenced (mentioned[] reverse lookup). */
  mentioned_node_ids?: string[];
}

/**
 * Recent session snapshot returned by `main/list_recent_sessions` for
 * proposal-window analysis. Unlike `RunningSessionView`, this includes sessions
 * that were created or active during a time window even if they are no longer
 * running when Diff Engine flushes proposals.
 */
export interface RecentSessionView {
  session_id: string;
  type: 'interactive' | 'autonomous';
  created_at: string;
  last_active_at: string;
  title?: string;
  mentioned_node_ids?: string[];
}

/**
 * Recent extracted memory snapshot returned by `main/list_recent_memories` for
 * proposal-window analysis. These are lightweight previews of memory body
 * files, not the `MEMORY.md` index.
 */
export interface RecentMemoryView {
  scope: 'workspace' | 'user';
  path: string;
  updated_at: string;
  title?: string;
  description?: string;
  preview: string;
}

/** `main/*` method table — pluginHost → main requests. */
export interface MainRequests {
  'main/register_plugin': { req: PluginManifest & TraceFields; res: void };
  'main/spawn_autonomous': {
    req: SpawnAutonomousRequest;
    res: SpawnAutonomousResponse;
  };
  'main/get_run': { req: GetRunRequest; res: GetRunResponse };
  'main/cancel_run': {
    req: CancelRunRequest;
    res: import('./runtime.js').RunCancelResult;
  };
  /** Built-in Autodream only: settle prior Core-owned executions before a new Dream. */
  'main/settle_autodream_agent': {
    req: TraceFields & {
      workspace_id: string;
      spawner_plugin: string;
    };
    res: { settled: boolean };
  };
  'main/complete_structured_model': {
    req: StructuredModelCompletionRequest;
    res: StructuredModelCompletionResponse;
  };
  'main/request_permission_update': {
    req: PermissionUpdateRequest;
    res: { applied: boolean };
  };
  'main/push_steering': { req: PushSteeringRequest; res: void };
  'main/get_aci_node': {
    req: TraceFields & { workspace_id: string; id: string };
    res: AciContextNode | null;
  };
  'main/list_aci_nodes': {
    req: TraceFields & {
      workspace_id: string;
      source?: string;
      path_prefix?: string;
      tombstoned?: 'only' | 'exclude' | 'any';
      cursor?: { updated_at: string; id: string };
      limit?: number;
    };
    res: {
      nodes: AciContextNode[];
      next_cursor?: { updated_at: string; id: string };
    };
  };
  'main/count_aci_nodes': {
    req: TraceFields & { workspace_id: string };
    res: { count: number };
  };
  'main/list_aci_context_after_cursor': {
    req: TraceFields & {
      workspace_id: string;
      cursor?: { updated_at: string; id: string };
      limit: number;
    };
    res: { nodes: AciContextNode[] };
  };
  'main/list_aci_semantic': {
    req: TraceFields & {
      workspace_id: string;
      roots_only?: boolean;
      limit?: number;
      after?: { last_built_at: string; id: string };
    };
    res: { nodes: AciSemanticNode[] };
  };
  'main/count_aci_semantic': {
    req: TraceFields & { workspace_id: string };
    res: { count: number };
  };
  'main/get_aci_semantic_forest': {
    req: TraceFields & { workspace_id: string; root_id?: string; max_depth?: number };
    res: { nodes: AciSemanticNode[]; truncated: boolean };
  };
  'main/get_aci_semantic_revision': {
    req: TraceFields & { workspace_id: string };
    res: { revision: string };
  };
  'main/probe_aci_semantic_build': {
    req: TraceFields & { workspace_id: string };
    res: SemanticBuildProbe;
  };
  'main/migrate_aci_semantic_build_state': {
    req: TraceFields & {
      workspace_id: string;
      last_full_review_at?: string;
    };
    res: { ok: true };
  };
  'main/prepare_aci_semantic_build': {
    req: TraceFields & {
      workspace_id: string;
      reason: SemanticBuildReason;
    };
    res: PreparedSemanticBuild;
  };
  'main/execute_aci_semantic_db': {
    req: TraceFields & {
      workspace_id: string;
      generation_id: string;
      sql: string;
    };
    res: SemanticDbResult;
  };
  'main/publish_aci_semantic_build': {
    req: TraceFields & { workspace_id: string; generation_id: string };
    res: PublishSemanticBuildResult;
  };
  'main/interrupt_aci_semantic_build': {
    req: TraceFields & {
      workspace_id: string;
      generation_id: string;
      error?: string;
    };
    res: { ok: true };
  };
  'main/abandon_aci_semantic_build': {
    req: TraceFields & { workspace_id: string; generation_id: string };
    res: { ok: true };
  };
  'main/get_aci_semantic_build_status': {
    req: TraceFields & { workspace_id: string };
    res: SemanticBuildStatusView;
  };
  'main/append_aci_mentioned': {
    req: TraceFields & { workspace_id: string; id: string; mention: AciMention };
    res: { ok: boolean };
  };
  'main/replace_aci_mentioned': {
    req: TraceFields & { workspace_id: string; id: string; mentions: AciMention[] };
    res: { ok: boolean };
  };
  'main/patch_aci_node': {
    req: TraceFields & {
      workspace_id: string;
      id: string;
      fields: Partial<Omit<AciContextNode, 'id' | 'mentioned'>>;
    };
    res: {
      ok: boolean;
      status?: 'applied' | 'unchanged' | 'not_found' | 'conflict';
    };
  };
  'main/upsert_aci_node': {
    req: AciContextNode & TraceFields & { workspace_id: string };
    res: void;
  };
  'main/delete_aci_node': {
    req: TraceFields & { workspace_id: string; id: string };
    res: void;
  };
  'main/get_source_seq': {
    req: GetSourceSeqRequest;
    res: { seq?: number };
  };
  'main/get_workspace_meta': {
    req: TraceFields & { workspace_id: string };
    res: { workspace: WorkspaceMetaView | null };
  };
  'main/get_memory_read_leases': {
    req: TraceFields & { workspace_id: string; scope: 'workspace' | 'user' };
    res: { pid: number; active_ids: string[] };
  };
  'main/get_diff_engine_config': {
    req: TraceFields & { workspace_id: string };
    res: {
      summary_cooldown_ms: number;
    };
  };
  'main/get_session_meta': {
    req: TraceFields & { workspace_id: string; session_id: string };
    res: { session: SessionMetaView | null };
  };
  'main/get_session_annotation_index': {
    req: TraceFields & {
      plugin: string;
      workspace_id: string;
      session_id: string;
      /** Omit for every namespace the calling plugin declared. */
      namespaces?: string[];
    };
    res: { index: Record<string, SessionAnnotationIndexEntry> };
  };
  'main/list_running_sessions': {
    req: TraceFields & { workspace_id: string };
    res: { sessions: RunningSessionView[] };
  };
  'main/list_recent_sessions': {
    req: TraceFields & { workspace_id: string; since: string; limit?: number };
    res: { sessions: RecentSessionView[] };
  };
  'main/list_recent_memories': {
    req: TraceFields & { workspace_id: string; since?: string; limit?: number };
    res: { memories: RecentMemoryView[] };
  };
  'main/dispatch_event': {
    req: DispatchEventRequest;
    res: DispatchEventResponse;
  };
  'main/publish_proposal_evidence': {
    req: PluginRequestEnvelope & PublishProposalEvidenceInput & {
      workspace_id: string;
    };
    res: PublishProposalEvidenceResult;
  };
  'main/get_scheduler_task_status': {
    req: TraceFields & {
      workspace_id: string;
      plugin: string;
      task_id: string;
    };
    res: ScheduledTaskPublicStatus;
  };
}

/** `main/*` notifications — no response expected. */
export interface MainNotifications {
  'main/register_plugin_failed': TraceFields & { plugin: string; error: string };
  'main/emit_event': EmitEventNotification;
  'main/emit_source_event': EmitSourceEventNotification;
  'main/wiki_notification': EmitWorkspaceWikiNotification;
  'main/activity_changed': TraceFields & {
    workspace_id: string;
    authority?: string;
    source_id?: string;
  };
  'main/log': LogEntry;
}
