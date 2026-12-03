// Core Proposal Engine contracts.

export type ProposalCadence =
  | 'frequent'
  | 'balanced'
  | 'low_interruption';

export type ProposalSignalClass =
  | 'conversation_activity'
  | 'context_change'
  | 'knowledge_delta';

export interface ProposalEvidenceSourceDefinition {
  id: string;
  signal_class: ProposalSignalClass;
}

export type ProposalEvidenceRef =
  | {
      kind: 'session_turn';
      session_id: string;
      turn_id: string;
    }
  | {
      kind: 'aci_node';
      node_id: string;
      revision?: string;
    }
  | {
      kind: 'workspace_path';
      path: string;
      revision?:
        | { kind: 'content_hash'; value: string }
        | { kind: 'git_range'; from?: string; to: string };
    };

export type ProposalEvidenceMetrics =
  | {
      signal_class: 'conversation_activity';
      completed_turns: number;
      user_text_tokens: number;
    }
  | {
      signal_class: 'context_change';
      created: number;
      changed: number;
      deleted: number;
    }
  | {
      signal_class: 'knowledge_delta';
      net_new_items: number;
    };

export type PublishedProposalEvidenceMetrics =
  | { completed_turns: number; user_text_tokens: number }
  | { created: number; changed: number; deleted: number }
  | { net_new_items: number };

export interface PublishProposalEvidenceInput {
  source_id: string;
  idempotency_key: string;
  occurred_at: string;
  refs: ProposalEvidenceRef[];
  metrics: PublishedProposalEvidenceMetrics;
  derived_from?: string[];
}

export interface PublishProposalEvidenceResult {
  evidence_id: string;
  status: 'stored' | 'duplicate';
  ingested_at: string;
}

export type PublishEvidenceErrorCode =
  | 'INVALID_ARGUMENT'
  | 'SOURCE_NOT_DECLARED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RESOURCE_EXHAUSTED'
  | 'WORKSPACE_UNAVAILABLE'
  | 'INTERNAL';

export interface PublishEvidenceError {
  code: PublishEvidenceErrorCode;
  message: string;
  retryable: boolean;
  retry_after_ms?: number;
}

export type InboxStatus = 'inbox' | 'accepted' | 'rejected' | 'dismissed';

export interface InboxRelated {
  sessions: Array<{ session_id: string }>;
  aci_nodes: Array<{ node_id: string }>;
  workspace_paths: Array<{ path: string }>;
}

export type InboxNavigationAction =
  | { type: 'open_session'; session_id: string }
  | { type: 'open_workspace_path'; path: string }
  | { type: 'inspect_aci_node'; node_id: string };

export interface InboxItemBase {
  id: string;
  kind: 'proposal' | 'notification';
  producer: {
    kind: 'core';
    id: 'proposal-engine' | 'scheduler';
  };
  created_at: string;
  title: string;
  body: string;
  status: InboxStatus;
  related: InboxRelated;
  actions: InboxNavigationAction[];
}

export interface CoreProposalRecord extends InboxItemBase {
  kind: 'proposal';
  producer: { kind: 'core'; id: 'proposal-engine' };
  disposition: 'auto' | 'suggest' | null;
  analysis_run_id: string;
  evidence_ids: string[];
  why_now: string;
  reconsidered_from?: string;
  first_seen_at: string | null;
  expires_at: string | null;
  resolution?: {
    by: 'user' | 'system';
    reason: 'accepted' | 'rejected' | 'dismissed' | 'expired';
    at: string;
  };
}

export interface SchedulerNotificationRecord extends InboxItemBase {
  kind: 'notification';
  producer: { kind: 'core'; id: 'scheduler' };
  notification_type: 'scheduled_run_terminal';
  run_ref: {
    task_id: string;
    /** Absent on notifications written before the scope was recorded. */
    task_scope?: 'workspace' | 'global';
    run_id: string;
    session_id?: string;
    terminal_status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  };
}

export type CoreInboxItem = CoreProposalRecord | SchedulerNotificationRecord;

export interface SubmitProposalSynthesisInput {
  proposals: Array<{
    disposition: 'auto' | 'suggest' | null;
    title: string;
    body: string;
    why_now: string;
    evidence_ids: string[];
    reconsidered_from?: string;
  }>;
}
