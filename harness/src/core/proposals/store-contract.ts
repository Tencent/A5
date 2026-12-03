import type {
  CoreInboxItem,
  ProposalEvidenceMetrics,
  PublishProposalEvidenceInput,
  SubmitProposalSynthesisInput,
} from '@a5/sdk';
import type {
  AnalysisAttemptReceipt,
  CandidateFilterReason,
  ProposalCadence,
} from './types.js';

export type InboxMutationReason =
  | 'created'
  | 'status_changed'
  | 'seen'
  | 'expired'
  | 'legacy_changed';

export interface ProposalStoreEvents {
  changed: (event: {
    workspace_id: string;
    mutation_seq: number;
    reason: InboxMutationReason;
  }) => void;
  state_changed: (event: { workspace_id: string; revision: number }) => void;
}

export interface ProposalStoreOpenOptions {
  workspaceId: string;
  workspaceRoot: string;
  cadence?: ProposalCadence;
  sessionHighWatermark?: string;
  aciHighWatermark?: string;
  now?: () => number;
  reportError?: (error: unknown, operation: string) => Promise<void>;
}

export interface ProposalEvidencePublisher {
  kind: 'core' | 'plugin';
  id: string;
}

export interface PublishEvidenceOptions {
  publisher: ProposalEvidencePublisher;
  sourceId: string;
  input: Omit<PublishProposalEvidenceInput, 'source_id' | 'metrics'> & {
    metrics: ProposalEvidenceMetrics;
  };
  validationNote?: Record<string, unknown>;
}

export interface AciDeliveryProjection {
  node_id: string;
  before_exists: boolean;
  before_revision?: string;
  after_exists: boolean;
  after_revision?: string;
}

export interface AciDeliveryApplyResult {
  status: 'applied' | 'duplicate' | 'gap_recovered' | 'source_reset_recovered';
  expected_sequence?: string;
  previous_sequence?: string;
  received_sequence?: string;
  source_generation?: number;
}

export interface CommitSynthesisOptions {
  analysisRunId: string;
  attemptNo: number;
  submitted: SubmitProposalSynthesisInput;
  validation: AnalysisAttemptReceipt['validation'];
  supportingRefs?: AnalysisAttemptReceipt['supporting_refs'];
  model?: AnalysisAttemptReceipt['model'];
  usage?: AnalysisAttemptReceipt['usage'];
  durationMs: number;
  stopReason?: string;
}

export interface CommitSynthesisResult {
  status: 'succeeded' | 'capacity_wait';
  persisted_proposal_ids: string[];
  deferred_candidate_indexes: number[];
  filtered: Array<{ candidate_index: number; reason: CandidateFilterReason }>;
}

export interface MarkSeenResult {
  proposal_id: string;
  status: 'marked' | 'already_seen' | 'ignored' | 'not_found';
  expires_at?: string;
}

export interface ProposalHistorySearchResult {
  proposal_id: string;
  status: string;
  title: string;
  snippet: string;
  record_hash: string;
}

export interface ProposalHistoryReadResult {
  record: CoreInboxItem | Record<string, unknown>;
  ref: {
    kind: 'proposal_history';
    proposal_id: string;
    status: string;
    record_hash: string;
  };
}

export class ProposalStoreCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProposalStoreCorruptionError';
  }
}

export class ProposalStoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProposalStoreConflictError';
  }
}

export class ProposalStoreResourceError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = 'ProposalStoreResourceError';
  }
}
