// Shared Autodream types and defaults.
//
// Note: scheduling cadence (when to run) is no longer described here — the
// daemon's SchedulerService owns timing. Plugin code only describes work
// budgets / retention / batch sizes.

export interface AutodreamConfig {
  cost_budget_per_run: number;
  retain_days: number;
  recent_window_days: number;
  daily_keep_after_window: number;
  total_cap: number;
  cost_per_memory_spawn: number;
  semantic_full_review_interval_days: number;
}

export const DEFAULTS: AutodreamConfig = {
  cost_budget_per_run: 50,
  retain_days: 30,
  recent_window_days: 30,
  daily_keep_after_window: 1,
  total_cap: 200,
  cost_per_memory_spawn: 1,
  semantic_full_review_interval_days: 14,
};

export interface SemanticBuildState {
  manual_request?: {
    request_id: string;
    requested_at: string;
  };
  generation_id?: string;
  phase?: import('@a5/sdk').SemanticBuildPhase;
  reason?: import('@a5/sdk').SemanticBuildReason;
  started_at?: string;
  agent_run_id?: string;
  agent_session_id?: string;
  last_error?: string;
  /** One-shot intent produced when an old in-flight builder is migrated. */
  migration_reason?: 'dirty' | 'periodic';
  last_outcome?: 'published' | 'unchanged' | 'interrupted' | 'abandoned';
  activity_id?: string;
  activity_scheduler_run_id?: string;
  last_activity_completion?: {
    id: string;
    scheduler_run_id?: string;
    started_at?: string;
    finished_at: string;
    processed_count: number;
    outcome: 'published' | 'unchanged' | 'interrupted';
  };
}

export interface AutodreamState {
  today: string;
  trace_id: string;
  started_at: string;
  completed: string[];
  failures: Array<{ stage: string; error: string; at: string }>;
  cost_used: number;
  last_run_completed_at?: string;
  /**
   * Last time the W stage finished cleanly. Kept around so the S (semantic)
   * stage and any future ACI hooks can use it as a reference point. The
   * truth-of-source for "has memory drifted" is `last_memory_commit`.
 */
  last_memory_run_completed_at?: string;
  /** HEAD SHA of `.a5/memory/` git repo at the end of the last successful W. */
  last_memory_commit?: string;
  /** Remains set until W successfully reviews and commits, including MEMORY.md-only drafts. */
  memory_recovery_pending?: boolean;
  /** W range U has not successfully consumed; coalesced across failed U attempts. */
  pending_user_memory?: { from: string; to: string };
  semantic_build: SemanticBuildState;
  /** Durable request/ack retry queue; payloads are immutable. */
  pending_proposal_evidence?: Array<{
    idempotency_key: string;
    occurred_at: string;
    from?: string;
    to: string;
    net_new_items: number;
    derived_from?: string[];
  }>;
  config_overrides?: Partial<AutodreamConfig>;
  /** Latest attempt diagnostics, including unconfirmed release; never proof that an Agent stopped. */
  last_maintenance?: {
    run_id?: string;
    finished_at: string;
    stages: Record<'W' | 'S' | 'U', MaintenanceStageResult>;
  };
}

export interface MaintenanceStageResult {
  status: 'completed' | 'failed' | 'skipped';
  reason?: string;
  skipped_work?: string[];
}

export interface WorkspaceCtx {
  readonly id: string;
  readonly root: string;
}

export const SEMANTIC_STAGE_ORDER = [
  'trim_mentioned',
  'handle_deletions',
  'semantic_build',
  'cleanup_soft_deleted',
] as const;

export type SemanticStage = (typeof SEMANTIC_STAGE_ORDER)[number];

export function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function resolveWorkspace(): WorkspaceCtx | null {
  const id = process.env['A5_WORKSPACE_ID'] ?? '';
  const root = process.env['A5_WORKSPACE_PATH'] ?? '';
  if (!id || !root) return null;
  return { id, root };
}
