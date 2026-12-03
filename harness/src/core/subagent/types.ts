import type { PermissionRule } from '@a5/sdk';
import type {
  AgentExecutionUsage,
  FrozenExecutionBudget,
} from '../agent-execution/types.js';
import type { SerializedRunError } from '../run/types.js';
import type { DelegatedPermissionAuthority } from '../permissions/types.js';
import type { ScopedTraceContext } from '../logging/tracer.js';

export type SubagentCapabilityProfile =
  | 'read_only'
  | 'workspace_edit'
  | 'research'
  | 'delegated';

export interface RequestedExecutionBudget {
  deadline_ms?: number;
  max_model_tokens?: number;
  max_tool_calls?: number;
}

export interface SpawnSubagentInput {
  task: string;
  mode: 'wait' | 'background';
  fork_context?: boolean;
  role?: string;
  skills?: string[];
  budget?: RequestedExecutionBudget;
  retry_of_run_id?: string;
}

export interface ContextSnapshotProvenance {
  forked: boolean;
  source_parent_session_id: string;
  source_parent_run_id: string;
  source_conversation_version?: string;
  source_message_boundary?: {
    prefix_message_count: number;
    prefix_last_message_hash: string;
  };
  source_context_digest: string;
  materialized_at: string;
}

export type SubagentRunStatus =
  | 'admitting'
  | 'queued'
  | 'running'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type SubagentPublicStatus = Exclude<SubagentRunStatus, 'admitting'>;
export type SubagentQueueReason = 'capacity' | 'lane_fairness';

export type SubagentResultRef =
  | { kind: 'session_message'; session_id: string; message_id: string }
  /**
   * Legacy: names the child session but no tool can read its final text, so the
   * parent cannot actually dereference it. Retained for already-persisted
   * records; new records use `workspace_file`.
 */
  | { kind: 'child_session'; session_id: string }
  /** Workspace-relative path to the verbatim full result. */
  | { kind: 'workspace_file'; path: string };

export interface SubagentRunRecord {
  schema_version: 1;
  run_id: string;
  session_id: string | null;
  workspace_id: string;
  parent_run_id: string;
  parent_session_id: string;
  root_run_id: string;
  spawn_tool_call_id: string;
  retry_of_run_id?: string;
  mode: 'wait' | 'background';
  status: SubagentRunStatus;
  queue_reason?: SubagentQueueReason;
  canonical_spec_digest: string;
  task_preview: string;
  role?: string;
  skills: string[];
  context: ContextSnapshotProvenance;
  /** Legacy audit metadata; new records use automatic inheritance. */
  capability_profile?: SubagentCapabilityProfile;
  capability_profile_revision?: number;
  resolved_capability_digest: string;
  permission_ceiling: PermissionRule[];
  /** Absent only on records written before autonomous tool manifests shipped. */
  visible_tool_names?: string[];
  tool_policy_revision?: number;
  /** Present on live-authority-aware records; absent legacy records are frozen. */
  permission_authorities?: DelegatedPermissionAuthority[];
  budget: FrozenExecutionBudget;
  final_text?: string;
  truncated?: boolean;
  full_result_ref?: SubagentResultRef;
  error?: SerializedRunError;
  usage?: AgentExecutionUsage;
  side_effects?: {
    workspace_may_be_modified: boolean;
    completed_tool_calls: number;
  };
  created_at: string;
  started_at?: string;
  ended_at?: string;
  stop_reason?: string;
  session_deleted_at?: string;
  /** Parent failed/cancelled before a future background terminal delivery. */
  completion_delivery_suppressed_at?: string;
  completion_delivery_suppression_reason?: 'parent_cancelled_or_failed';
  /** Present only for children admitted with continuation delivery. */
  completion_delivery_version?: 1;
  /** Parent turn span used as the durable parent of a future continuation. */
  causal_trace?: ScopedTraceContext;
  /** Durable push marker for background completion. */
  completion_event?: SubagentCompletionEvent;
}

export interface SubagentCompletionEvent {
  event_id: string;
  /** Monotonic commit order within one parent session. */
  delivery_sequence?: number;
  /** Persists causality across queueing, daemon restart, and replay. */
  causal_trace?: ScopedTraceContext;
  committed_at: string;
  consumed_at?: string;
  suppressed_at?: string;
  suppression_reason?: 'parent_cancelled_or_failed';
}

export interface SubagentAdmissionReceipt {
  schema_version: 1;
  parent_run_id: string;
  parent_session_id: string;
  spawn_tool_call_id: string;
  canonical_spec_digest: string;
  /** Derived audit snapshot; absent only on legacy receipts. */
  visible_tool_names?: string[];
  tool_policy_revision?: number;
  resolved_capability_digest?: string;
  decided_at: string;
  outcome:
    | { kind: 'denied'; reason: 'permission_denied' | 'admission_rejected' }
    | { kind: 'admitted'; run_id: string; session_id: string };
}

export interface SubagentSnapshot {
  run_id: string;
  session_id: string | null;
  parent_run_id: string;
  parent_session_id: string;
  /** Stable provenance used to anchor the live child card to its parent tool row. */
  spawn_tool_call_id: string;
  /** Bounded, human-readable task identity for Activity and transcript chrome. */
  task_preview: string;
  mode: 'wait' | 'background';
  status: SubagentPublicStatus;
  queue_reason?: SubagentQueueReason;
  final_text?: string;
  truncated: boolean;
  full_result_ref?: SubagentResultRef;
  /** Stable user-facing result target, declared only after terminal commit. */
  result_target?: {
    parent_session_id: string;
    run_id: string;
  };
  error?: SerializedRunError;
  usage?: AgentExecutionUsage;
  stop_reason?: string;
  workspace_may_be_modified: boolean;
  created_at: string;
  started_at?: string;
  ended_at?: string;
  budget: FrozenExecutionBudget;
  permission_ceiling: PermissionRule[];
  visible_tool_names?: string[];
  tool_policy_revision?: number;
}

export type SubagentResult = SubagentSnapshot & {
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
};

export interface SpawnedSubagentHandle {
  run_id: string;
  session_id: string;
  status: SubagentPublicStatus;
  mode: 'wait' | 'background';
  created_at: string;
}

export type SpawnSubagentOutput =
  | { mode: 'background'; handle: SpawnedSubagentHandle }
  | { mode: 'wait'; handle: SpawnedSubagentHandle; result: SubagentResult };

export type SubagentDomainErrorCode =
  | 'invalid_input'
  | 'unknown_tool'
  | 'forbidden_tool'
  | 'permission_denied'
  | 'admission_rejected'
  | 'idempotency_conflict'
  | 'parent_not_eligible'
  | 'child_not_accessible';

export class SubagentDomainError extends Error {
  constructor(
    public readonly code: SubagentDomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SubagentDomainError';
  }
}

export function isSubagentTerminal(status: SubagentRunStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted'
  );
}
