import type { LLMMessage } from '@a5/sdk';

/** Reserved id for the one required entry page in every published Wiki. */
export const WIKI_OVERVIEW_PAGE_ID = 'overview';

export type WikiTrigger = 'turn' | 'autodream' | 'manual';
export type WikiProvenanceClass =
  | 'direct_first_party'
  | 'direct_external'
  | 'derived'
  | 'unverified';

export interface WikiLocator {
  path?: string;
  url?: string;
  session_id?: string;
  conversation_version?: number;
  turn_id?: string;
  line_start?: number;
  line_end?: number;
}

export interface WikiObservedSource {
  uri: string;
  kind: WikiSourceKind;
  workspace_id: string;
  title: string;
  revision: string;
  provenance: WikiProvenanceClass;
  citation_eligible: boolean;
  label: string;
  locator?: WikiLocator;
  observed_at: string;
}

export type WikiSourceKind =
  | 'trigger_turn'
  | 'workspace_memory'
  | 'user_memory'
  | 'aci_semantic'
  | 'aci_context'
  | 'session';

export interface WikiCitation {
  key: string;
  source_uri: string;
  source_revision: string;
  source_label: string;
  provenance: 'direct_first_party' | 'direct_external';
  locator?: WikiLocator;
  observed_at: string;
}

export interface WikiProvenanceRef {
  source_uri: string;
  source_revision: string;
  provenance: WikiProvenanceClass;
  observed_at: string;
}

export interface WorkspaceWikiPage {
  id: string;
  title: string;
  summary: string;
  body_markdown: string;
  tags: string[];
  aliases: string[];
  links: string[];
  citations: WikiCitation[];
  provenance_refs: WikiProvenanceRef[];
  created_at: string;
  updated_at: string;
  archived_at?: string;
}

/** Canonical page content stored in the Git source tree. Timestamps are
 * derived when a published commit is projected into the root worktree view. */
export interface WikiSourcePage {
  id: string;
  title: string;
  summary: string;
  body_markdown: string;
  tags: string[];
  aliases: string[];
  links: string[];
  citations: WikiCitation[];
  provenance_refs: WikiProvenanceRef[];
  archived_at?: string;
}

export interface WorkspaceWikiManifest {
  version: 1;
  workspace_id: string;
  generation_id: string;
  parent_generation_id?: string;
  created_by_job_id: string;
  published_at: string;
  page_count: number;
  active_page_count: number;
  page_checksums: Record<string, string>;
  /** Store metadata; the Markdown bodies remain canonical in pages/*.md. */
  pages: WorkspaceWikiPage[];
}

export interface WorkspaceWikiCurrent {
  version: 1;
  generation_id: string;
  published_at: string;
}

/** Read model derived directly from one Published Source commit. */
export interface WorkspaceWikiManifestV2 {
  version: 2;
  cache_schema_version: 1;
  workspace_id: string;
  source_commit: string;
  published_at: string;
  page_count: number;
  active_page_count: number;
  page_checksums: Record<string, string>;
  pages: WorkspaceWikiPage[];
}

/** Backward-compatible replacement for the generation-based current pointer. */
export interface WorkspaceWikiCurrentV2 {
  version: 2;
  source_commit: string;
  published_at: string;
}

export type WikiTransactionActor =
  | 'gui'
  | 'interactive_agent'
  | 'maintenance'
  | 'migration'
  | 'restoration';

export interface WikiValidationIssue {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  page_id?: string;
  field?: string;
  path?: string;
}

export interface WikiValidationResult {
  valid: boolean;
  issues: WikiValidationIssue[];
}

/** Process-local Agent run handle over the shared editing worktree. */
export interface WikiEditTransactionV1 {
  version: 1;
  transaction_id: string;
  workspace_id: string;
  actor: WikiTransactionActor;
  base_main: string;
  base_published: string;
  worktree_path: string;
  started_at: string;
  updated_at: string;
  reason?: string;
}

export interface WikiHistoryEntry {
  source_commit: string;
  transaction_id: string;
  actor: WikiTransactionActor;
  committed_at: string;
  summary: string;
  changed_page_ids: string[];
  reason?: string;
  restoration_of?: string;
}

export type WikiBackupStatus =
  | 'valid'
  | 'invalid'
  | 'workspace_mismatch'
  | 'provenance_invalid'
  | 'unsupported_format'
  | 'corrupt';

export interface WikiBackupInspection {
  status: WikiBackupStatus;
  workspace_id?: string;
  source_workspace_id?: string;
  main_commit?: string;
  published_commit?: string;
  page_count?: number;
  history_entry_count?: number;
  validation: WikiValidationResult;
}

export interface WikiRunSummary {
  job_id: string;
  trigger: WikiTrigger;
  session_id?: string;
  turn_id?: string;
  autodream_run_id?: string;
  started_at: string;
  completed_at?: string;
  status: 'running' | 'published' | 'no_change' | 'failed' | 'interrupted';
  generation_id?: string;
  source_commit?: string;
  changed_page_ids?: string[];
  error?: string;
  error_code?: string;
  error_retryable?: boolean;
}

export interface WorkspaceWikiState {
  version: 1;
  last_attempt?: WikiRunSummary;
  last_success?: WikiRunSummary;
  consecutive_failures: number;
}

export interface WorkspaceWikiJob {
  id: string;
  request_key: string;
  trigger: WikiTrigger;
  workspace_id: string;
  session_id?: string;
  turn_id?: string;
  autodream_run_id?: string;
  conversation_version?: number;
  prefix_message_count?: number;
  prefix_last_message_hash?: string;
  requested_at: string;
}

export interface WikiForegroundSnapshot {
  workspaceId: string;
  sessionId: string;
  turnId: string;
  conversationVersion: number;
  messages: LLMMessage[];
  /** Host-derived provenance aligned one-to-one with `messages`. */
  messageProvenance: WikiProvenanceClass[];
  cachePrefixMessageCount: number;
  /** Full foreground stays in `messages`; source reads start at this turn. */
  triggerMessageStartIndex?: number;
  lastMessageHash: string;
  hasNonSyntheticAssistantReply: boolean;
}

export interface WikiRunFile {
  version: 1;
  job: WorkspaceWikiJob;
  workspace_id: string;
  parent_generation_id?: string;
  base_main?: string;
  base_published?: string;
  observed_sources: WikiObservedSource[];
  issued_refs: Record<string, WikiSourceDescriptor>;
  finish?: 'publish' | 'no_change';
  source_commit?: string;
  started_at: string;
}

export interface WikiSourceDescriptor {
  kind: WikiSourceKind;
  workspace_id: string;
  title: string;
  /** Adapter-specific, validated by the reader before it is opened. */
  data: Record<string, string | number | boolean | undefined>;
}
