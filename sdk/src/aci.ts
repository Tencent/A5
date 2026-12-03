// @a5/sdk/aci
// SDK mirror of the SQLite tables.
// Extension fields (tombstoned_at / dangling) are reflected here
// so workspace.aci_node.changed hooks stay type-safe. Retired the
// persisted `summary_stale` flag — staleness is now derived via isSummaryStale().

export interface AciMention {
  time: string;            // ISO 8601
  session_id: string;
  session_topic?: string;
}

/** context (physics) node — `context_node` table. */
export interface AciContextNode {
  id: string;
  path: string;
  source: string;
  summary?: string;

  /** ISO 8601 time when the summary was last refreshed or explicitly written. */
  summary_updated_at?: string;
  /** ISO 8601 when tombstoned by Autodream; absent = live. */
  tombstoned_at?: string;

  created_at: string;
  updated_at: string;
  mentioned: AciMention[];
}

/**
 * Per-edge reference from semantic → context.
 * Exactly one live relation per classified context is `primary`; up to two
 * `secondary` relations act as cross-topic shortcuts rather than file copies.
 * `dangling` is set per-ref when the referenced context
 * node is tombstoned/deleted. Publication removes stale relations.
 */
export interface AciRelatedContextRef {
  context_id: string;
  relation_kind: 'primary' | 'secondary';
  dangling?: boolean;
}

/** semantic node — `semantic_node` table. */
export interface AciSemanticNode {
  id: string;
  name: string;
  summary: string;
  related_context: AciRelatedContextRef[];
  children: string[];           // ids of other AciSemanticNode (graph, not tree)
  last_built_at: string;
  last_seen_seq: number;
}

// Isolated Agent-driven semantic builds.
export type SemanticBuildReason = 'initial' | 'dirty' | 'periodic' | 'manual';

export type SemanticBuildPhase =
  | 'building'
  | 'validating'
  | 'resolving_conflict'
  | 'publishing'
  | 'interrupted';

export interface SemanticBuildStatistics {
  context_count: number;
  semantic_node_count: number;
  root_count: number;
  classified_context_count: number;
  unclassified_context_count: number;
}

export interface PreparedSemanticBuild {
  generation_id: string;
  reason: SemanticBuildReason;
  context_generation: number;
  semantic_generation: number;
  statistics: SemanticBuildStatistics;
  resumed: boolean;
}

export interface SemanticBuildIssue {
  code:
    | 'candidate_unreadable'
    | 'missing_table_or_column'
    | 'invalid_node'
    | 'unknown_semantic_reference'
    | 'multiple_parents'
    | 'cycle'
    | 'missing_primary'
    | 'invalid_secondary'
    | 'invalid_context_reference';
  message: string;
  semantic_ids?: string[];
  context_ids?: string[];
}

export type PublishSemanticBuildResult =
  | {
      status: 'published' | 'unchanged';
      semantic_generation: number;
      covered_context_generation: number;
    }
  | { status: 'validation_failed'; issues: SemanticBuildIssue[] }
  | {
      status: 'semantic_conflict';
      expected_semantic_generation: number;
      actual_semantic_generation: number;
    };

export interface SemanticDbResult {
  columns?: string[];
  rows?: unknown[][];
  changes?: number;
  truncated?: boolean;
}

export type SemanticBuildStatusView =
  | {
      state: 'idle';
      /** A durable semantic request exists but no ACI generation is active yet. */
      pending?: boolean;
      last_published_at?: string;
      last_full_review_at?: string;
    }
  | {
      state: 'building' | 'validating' | 'publishing';
      generation_id: string;
      started_at: string;
      context_count: number;
      reason: SemanticBuildReason;
    }
  | {
      state: 'interrupted';
      generation_id: string;
      started_at: string;
      context_count: number;
      reason: SemanticBuildReason;
      last_error?: string;
    };

export interface SemanticBuildProbe {
  context_generation: number;
  semantic_generation: number;
  covered_context_generation: number;
  context_count: number;
  semantic_node_count: number;
  active?: {
    generation_id: string;
    phase: SemanticBuildPhase;
    reason: SemanticBuildReason;
    started_at: string;
    context_count: number;
    candidate_available: boolean;
    agent_run_id?: string;
    last_error?: string;
  };
  last_published_at?: string;
  last_full_review_at?: string;
}

/** Compatibility name used by the scheduler status envelope. */
export type SemanticRebuildStatusView = SemanticBuildStatusView;

export type AciNode = AciContextNode | AciSemanticNode;

export function isContextNode(node: AciNode): node is AciContextNode {
  return 'path' in node && 'mentioned' in node;
}

export function isSemanticNode(node: AciNode): node is AciSemanticNode {
  return 'related_context' in node;
}

/**
 * Derived summary staleness. Replaces the retired persisted
 * `summary_stale` flag. A node's summary is stale when it exists but the backing
 * content (`updated_at` ≈ source mtime) is newer than the last summary write
 * (`summary_updated_at` ≈ wall-clock of that write).
 *
 * A node with no summary yet is "missing", not "stale" → returns false (callers
 * that also want the missing case should test `summary` separately). A summary
 * with no known write time is left unflagged (safe, non-nagging) direction.
 *
 * Narrow gap (documented): a content change that lands *during* a summary
 * refresh has an mtime earlier than the write that follows it, so it reads fresh
 * until the next real change re-marks it (or Autodream's nightly pass).
 */
export function isSummaryStale(node: {
  summary?: string;
  summary_updated_at?: string;
  updated_at: string;
}): boolean {
  if (!node.summary || node.summary.trim() === '') return false;
  if (node.summary_updated_at == null) return false;
  return node.summary_updated_at < node.updated_at;
}
