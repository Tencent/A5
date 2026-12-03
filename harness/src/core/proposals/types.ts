import type {
  CoreProposalRecord,
  ProposalCadence,
  ProposalEvidenceMetrics,
  ProposalEvidenceRef,
  ProposalSignalClass,
  SchedulerNotificationRecord,
  SubmitProposalSynthesisInput,
} from '@a5/sdk';

export type { ProposalCadence } from '@a5/sdk';

export interface EvidenceSourceRecord {
  source_key: string;
  generation: number;
  publisher: { kind: 'core' | 'plugin'; id: string };
  manifest_source_id: string;
  signal_class: ProposalSignalClass;
  definition: Record<string, unknown>;
  created_at: string;
  retired_at?: string;
  /** Durable token bucket for plugin publishers; Core sources do not use it. */
  rate_limit?: { tokens: number; updated_at: string };
}

export interface AciEvidenceEpoch {
  epoch_id: string;
  started_at: string;
  close_due_at: string;
  last_effective_ingest: string;
  nodes: Array<{
    node_id: string;
    start_exists: boolean;
    start_revision?: string;
    end_exists: boolean;
    end_revision?: string;
    last_ingested_at: string;
  }>;
}

export interface EvidenceRecord {
  evidence_id: string;
  evidence_seq: number;
  source_key: string;
  source_generation: number;
  idempotency_key: string;
  canonical_payload_hash: string;
  occurred_at: string;
  ingested_at: string;
  metrics: ProposalEvidenceMetrics;
  refs: ProposalEvidenceRef[];
  derived_from: string[];
  validation_note?: Record<string, unknown>;
}

export interface ProposalPolicySnapshot {
  cadence: ProposalCadence;
  quiet_ms: number;
  cooldown_ms: number;
  safety_age_ms: number;
  output_cap: number;
  inbox_capacity: number;
  seen_ttl_ms: number;
  claimed_at: string;
}

export interface SupportingReadRef {
  tool: string;
  ref: ProposalEvidenceRef | {
    kind: 'proposal_history';
    proposal_id: string;
    status: string;
    record_hash: string;
  } | {
    kind: 'user_memory_background';
    logical_path: string;
    content_hash: string;
  };
  revision?: string;
  range?: { start: number; end: number };
  returned_bytes: number;
}

export type CandidateFilterReason =
  | 'exact_duplicate'
  | 'history_blocked'
  | 'invalid_reconsideration'
  | 'output_cap';

export interface AnalysisAttemptReceipt {
  analysis_run_id: string;
  attempt_no: number;
  evidence_ids: string[];
  policy_snapshot: ProposalPolicySnapshot;
  source_metrics: ProposalEvidenceMetrics[];
  supporting_refs: SupportingReadRef[];
  status: 'running' | 'failed' | 'capacity_blocked' | 'succeeded';
  result?: {
    /** Full payload is retained only while capacity-deferred candidates need it. */
    submitted?: SubmitProposalSynthesisInput;
    submitted_summary?: {
      proposal_count: number;
      content_hash: string;
    };
    persisted_proposal_ids: string[];
    capacity_deferred_candidate_indexes: number[];
    filtered: Array<{
      candidate_index: number;
      reason: CandidateFilterReason;
    }>;
  };
  validation: {
    repair_used: boolean;
    errors: Array<{ code: string; path?: string; summary: string }>;
  };
  model?: { provider: string; model: string; reasoning?: string };
  usage?: { input_tokens?: number; output_tokens?: number; cost?: number };
  duration_ms: number;
  stop_reason?: string;
  error?: { code: string; summary: string; raw_output_hash?: string };
}

export interface DeferredProposalCandidate {
  attempt_no: number;
  candidate_index: number;
  proposal_id: string;
  intent_fingerprint: string;
  disposition: 'auto' | 'suggest' | null;
  title: string;
  body: string;
  why_now: string;
  evidence_ids: string[];
  reconsidered_from?: string;
  deferred_at: string;
}

export interface CapacityDrainReceipt {
  drain_no: number;
  committed_at: string;
  persisted_proposal_ids: string[];
  filtered: Array<{
    candidate_index: number;
    reason: Exclude<CandidateFilterReason, 'output_cap'>;
  }>;
  remaining_candidate_indexes: number[];
  finalized: boolean;
}

export interface AnalysisRunRecord {
  analysis_run_id: string;
  status: 'queued' | 'running' | 'retry_wait' | 'capacity_wait' | 'succeeded';
  operation: 'analyze';
  policy_snapshot: ProposalPolicySnapshot;
  batch_fingerprint: string;
  evidence: Array<{ evidence_id: string; consumed_at?: string }>;
  attempt_count: number;
  attempts: AnalysisAttemptReceipt[];
  capacity_drains: CapacityDrainReceipt[];
  capacity_deferred: DeferredProposalCandidate[];
  capacity_wait_since?: string;
  retry_not_before?: string;
  claimed_at: string;
  started_at?: string;
  succeeded_at?: string;
  synthesis_session_id?: string;
}

export interface ProposalEngineState {
  effective_cadence: ProposalCadence;
  last_effective_ingest?: string;
  last_successful_analysis?: string;
  next_due?: string;
  next_expiry_due?: string;
  active_analysis_run_id?: string;
  updated_at: string;
}

export type StoredInboxItem =
  | (CoreProposalRecord & {
      intent_fingerprint: string;
      item_mutation_seq: number;
    })
  | (SchedulerNotificationRecord & {
      item_mutation_seq: number;
    });

export interface ProposalRunCommandRecord {
  command_id: string;
  proposal_id: string;
  request_id: string;
  payload_fingerprint: string;
  target_session_id: string;
  submitted_text: string;
  was_edited: boolean;
  stable_run_nonce: string;
  /** Omitted on legacy records and therefore defaults to `store`. */
  target_kind?: 'store' | 'legacy';
  state: 'pending_admission' | 'legacy_accept_pending' | 'admitted' | 'failed';
  run_id?: string;
  error_code?: string;
  /** Accepted run whose compatibility JSON still needs a best-effort move. */
  legacy_sync_pending?: true;
  legacy_sync_attempts?: number;
  legacy_sync_error_code?: string;
  created_at: string;
  updated_at: string;
}

export interface ProposalStoreFileV1 {
  schema_version: 1;
  store_revision: number;
  mutation_seq: number;
  activation: {
    activation_id: string;
    activated_at: string;
    session_high_watermark: string;
    aci_high_watermark: string;
  };
  source_delivery: {
    aci_applied_seq: string;
    /** Increments when the ACI durability domain restarts its sequence. */
    aci_generation?: number;
    /** Detect same-sequence/different-payload replay after apply-before-ack crash. */
    aci_last_delivery_hash?: string;
  };
  sources: EvidenceSourceRecord[];
  aci_epoch: AciEvidenceEpoch | null;
  evidence: EvidenceRecord[];
  analysis_runs: AnalysisRunRecord[];
  engine_state: ProposalEngineState;
  inbox_items: StoredInboxItem[];
  run_commands: ProposalRunCommandRecord[];
}

export interface ReadinessSnapshot {
  ready: boolean;
  reason: 'single_source' | 'cross_source' | 'safety' | 'not_ready';
  metrics: {
    conversation_turns: number;
    conversation_tokens: number;
    context_structural: number;
    context_effective: number;
    knowledge_items: number;
  };
  oldest_contributing_at?: string;
}

export interface ValidatedProposalCandidate {
  candidate_index: number;
  proposal_id: string;
  intent_fingerprint: string;
  disposition: 'auto' | 'suggest' | null;
  title: string;
  body: string;
  why_now: string;
  evidence_ids: string[];
  reconsidered_from?: string;
}
