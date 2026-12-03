import type { LLMMessage, PermissionRule } from '@a5/sdk';
import type {
  AutonomousExecutionResult,
  RunStatus,
} from '@a5/sdk/runtime';
import type { DelegatedPermissionAuthority } from '../permissions/types.js';
import type { SystemPromptSnapshot } from '../session/types.js';
import type { SerializedRunError } from '../run/types.js';
import type { RuntimeToolProfile } from '../../react/tools/profile.js';

export type ModelTokenBudgetMode = 'hard' | 'reference';

/** Explicit authority for one maintenance autonomous root to create children. */
export interface AgentSubagentDelegationPolicy {
  permission_ceiling: PermissionRule[];
}

export type AgentExecutionLane =
  | 'interactive_waited'
  | 'interactive_background'
  | 'scheduled'
  | 'internal';

export type AutonomousRunOrigin =
  | {
      kind: 'subagent';
      parent_run_id: string;
      parent_session_id: string;
      root_run_id: string;
      spawn_tool_call_id: string;
      mode: 'wait' | 'background';
      retry_of_run_id?: string;
    }
  | {
      kind: 'scheduled';
      external_run_id: string;
      task_scope: 'workspace' | 'global';
      task_id: string;
      task_revision: number;
    }
  | {
      kind: 'internal';
      feature: string;
      plugin_id?: string;
      source_session_id?: string;
      source_run_id?: string;
      /** Present together only for a trusted nested autonomous invocation. */
      source_origin_kind?: 'subagent' | 'scheduled';
      root_run_id?: string;
      supervisor_session_id?: string;
      pool_slot_owner_run_id?: string;
    };

/**
 * Main-process-only capability returned for an active Agent execution.
 * Plugin specs never carry this object; pluginHost round-trips only an opaque
 * invocation token that PluginHostBridge resolves back to the same object.
 */
export interface AgentExecutionCaller {
  source_run_id: string;
  source_session_id: string;
  source_origin: AutonomousRunOrigin;
  pool_slot_owner_run_id: string;
  workspace_id: string;
  permission_ceiling: PermissionRule[];
  inherited_permissions?: boolean;
  permission_authorities?: DelegatedPermissionAuthority[];
  visible_tool_names: string[];
  tool_policy_revision: number;
  capability_digest: string;
  budget: AgentExecutionBudget;
  deadline_at_ms?: number;
  model_token_budget_mode: ModelTokenBudgetMode;
  abort_signal: AbortSignal;
  subagent_delegation?: AgentSubagentDelegationPolicy;
}

/** Opaque main-process reservation for one existing autonomous pool slot. */
export interface AgentExecutionSlotReservation {
  readonly pool_slot_owner_run_id: string;
}

export interface AgentExecutionPluginOwner {
  workspace_id: string;
  plugin_id: string;
}

export interface FrozenExecutionBudget {
  deadline_ms: number;
  /**
   * Optional cumulative post-pipeline request-message token budget; excludes
   * system/tools/output. Its enforcement is selected by the execution spec.
 */
  max_model_tokens?: number;
  max_tool_calls: number;
}

/**
 * Shared execution-core budget. Legacy plugin/scheduled callers may omit hard
 * limits to preserve their legacy behavior; daemon-owned sub-agents use
 * the fully frozen form above.
 */
export interface AgentExecutionBudget {
  deadline_ms?: number;
  max_model_tokens?: number;
  max_tool_calls?: number;
}

export interface AgentExecutionUsage {
  /** Cumulative post-pipeline request-message tokens; excludes system/tools/output. */
  model_tokens: number;
  tool_calls: number;
  elapsed_ms: number;
}

export type AgentExecutionStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface AgentExecutionCompletion {
  run_id: string;
  session_id: string;
  status: AgentExecutionStatus;
  stop_reason: string;
  final_text?: string;
  error?: SerializedRunError;
  usage: AgentExecutionUsage;
  workspace_may_be_modified: boolean;
}

export interface AgentExecutionSpec {
  run_id: string;
  session_id: string;
  workspace_id: string;
  origin: AutonomousRunOrigin;
  /** SDK handle authority, independent of nested execution provenance. */
  plugin_owner?: AgentExecutionPluginOwner;
  lane: AgentExecutionLane;

  initial_messages: LLMMessage[];
  /** Append a new turn to an existing autonomous session instead of creating it. */
  resume_existing_session?: boolean;
  /** Core-only admission binding for the Autodream semantic maintenance root. */
  semantic_build_generation_id?: string;
  /**
   * Optional GUI-only projection for an autonomous seed. Messages before the
   * index stay in model context but are hidden from the displayed transcript;
   * the indexed user message is rendered as `text`.
 */
  initial_message_display?: {
    message_index: number;
    text: string;
  };
  system_context: SystemPromptSnapshot;
  permission_ceiling: PermissionRule[];
  inherited_permissions?: boolean;
  /** Omitted for legacy/plugin executions, whose full ceiling stays frozen. */
  permission_authorities?: DelegatedPermissionAuthority[];
  /**
   * Frozen derivative of permission_ceiling. Callers may omit it only when
   * submitting a new execution; AgentExecutionService derives it before
   * admission and every durable/runtime consumer receives the frozen value.
 */
  visible_tool_names?: string[];
  tool_policy_revision?: number;
  capability_digest?: string;
  /** Conservative observability hint derived from the declared capabilities. */
  workspace_may_be_modified: boolean;
  budget: AgentExecutionBudget;
  /** Optional absolute deadline including admission preparation; never widened. */
  execution_deadline_at?: string;
  /** Nested internal runs inherit the source mode; legacy roots remain hard. */
  model_token_budget_mode: ModelTokenBudgetMode;
  /** Absent for scheduled roots, children, and internal helpers. */
  subagent_delegation?: AgentSubagentDelegationPolicy;

  /** Optional BP2 override forwarded unchanged into runTurn(). */
  prompt_cache_message_breakpoint_index?: number | null;

  /** Optional title for the one-shot child conversation. */
  title?: string;
  /** Optional cancellation linkage to the owning execution. */
  parent_abort_signal?: AbortSignal;
  /** Main-process-only exact tool capability; never serialized to Session. */
  tool_profile?: RuntimeToolProfile;
}

export interface AgentExecutionRuntimeUpdate {
  status: 'queued' | 'running' | 'finalizing';
  queue_reason?: 'capacity' | 'lane_fairness';
  started_at?: string;
}

export interface AgentExecutionDurability {
  commitAdmission(): Promise<void>;
  commitTerminal(completion: AgentExecutionCompletion): Promise<void>;
  /** Origin-owned mirror of observable non-terminal execution state. */
  updateRuntime?(update: AgentExecutionRuntimeUpdate): Promise<void>;
}

export interface AgentExecutionHandle {
  run_id: string;
  session_id: string;
  completion: Promise<AgentExecutionCompletion>;
  released: Promise<void>;
}

export interface AgentExecutionRuntimeSnapshot {
  run_id: string;
  session_id: string;
  workspace_id: string;
  origin: AutonomousRunOrigin;
  lane: AgentExecutionLane;
  state: 'admitting' | 'queued' | 'running' | 'finalizing' | AgentExecutionStatus;
  queue_reason?: 'capacity' | 'lane_fairness';
  admitted_at: string;
  started_at?: string;
  ended_at?: string;
}

export type AgentExecutionPluginObservation = RunStatus<AutonomousExecutionResult>;

export type AgentExecutionCancelResult =
  | { cancelled: true; run_id: string }
  | { cancelled: false; run_id: string; reason: 'already_terminal' | 'not_found' };

export function laneForOrigin(origin: AutonomousRunOrigin): AgentExecutionLane {
  if (origin.kind === 'subagent') {
    return origin.mode === 'wait'
      ? 'interactive_waited'
      : 'interactive_background';
  }
  return origin.kind === 'scheduled' ? 'scheduled' : 'internal';
}
