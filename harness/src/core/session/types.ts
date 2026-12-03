// Session storage types.
//
// `ConversationLine` is the per-row payload of `conversation.v<n>.jsonl`.
// It carries the LLM message body plus A5 metadata (`turn_id`, `_synthetic`).
//
// `SessionMeta` lives in `session.json`. Most of its snapshot fields (system
// prompt, ACL, bound plugins) are populated by later phases; Phase 2 just
// reserves space and lets callers provide stubs.

import type {
  A5ErrorCode,
  A5ErrorSource,
  Annotations,
  PermissionRule,
} from '@a5/sdk';

/**
 * The single source of truth for all session types. Iterate this constant
 * (e.g. for type-agnostic disk probes) rather than re-listing the literals
 * adding a new type here automatically widens `SessionType` and forces
 * exhaustive call sites to update.
 */
export const SESSION_TYPES = ['interactive', 'autonomous'] as const;

export type SessionType = (typeof SESSION_TYPES)[number];

export interface PersistedAnnotationRecord {
  /** Semantic producer (`memory`, `memory_read`, or another namespaced source). */
  from: string;
  data: Annotations;
  /** Present when the provenance belongs to one tool_result block. */
  tool_use_id?: string;
}

/**
 * One projected annotation record. `data` is moved verbatim
 * from the committed steering annotation; the harness never interprets it.
 */
export interface SessionAnnotationIndexEntry {
  from: string;
  data: Annotations;
  /** When the record became canonical history (ISO 8601). */
  committed_at: string;
}

/** Max namespaces retained in one session's annotation index. */
export const MAX_SESSION_ANNOTATION_INDEX_ENTRIES = 16;

/** Max serialized size of one session's annotation index. */
export const MAX_SESSION_ANNOTATION_INDEX_BYTES = 8 * 1024;

/**
 * One persisted message. `content` is intentionally `unknown` here because
 * the Anthropic content-block shape (text / thinking / tool_use / tool_result)
 * is complex; ReAct (Phase 4) attaches the right SDK type via the conversion
 * helper at the API boundary.
 */
export interface ConversationLine {
  role: 'user' | 'assistant' ;
  content: string | unknown[];
  turn_id: string;
  written_at: string;
  /** Stable citation locator within this conversation version, independent of row position. */
  source_index?: number;
  /** Actual model output identity; inherited outputs keep their original version. */
  generation?: {
    step_id: string;
    session_id: string;
    version: number;
    /** An after-model hook changed the provider output: context only for training. */
    output_modified?: boolean;
    /** User stopped a stream after it emitted a partial response. Context only. */
    incomplete?: boolean;
  };
  /**
   * Set on synthetic messages (steering injections, compact summaries, skill
   * injections, and recovery markers). UI-only notice markers:
   * - `interrupted_notice` — the restart-interrupted notice, rendered by the
   *   frontend but skipped when building the LLM message list.
   * - `compact_auto_failed_notice` — automatic compact failed and the turn
   *   ended with frontend guidance. Also skipped by the model.
   * - `compact_notice` — a successful manual `/compact` result, persisted so
   *   it survives frontend reloads. Also skipped by the model.
   * - `turn_error_notice` — a terminal interactive-turn error, rendered by
   *   frontends and skipped by the model.
   * - `turn_stopped_notice` — a user-cancelled interactive turn, rendered by
   *   frontends and skipped by the model.
   * - `interrupted_tool_result` — a synthetic tool_result injected by history
   *   repair to close an interrupted tool_use so the model sees coherent
   *   history (#140).
 */
  _synthetic?:
    | 'steering_message'
    | 'compact_summary'
    | 'skill_injection'
    | 'hook_context'
    | 'interrupted_notice'
    | 'compact_auto_failed_notice'
    | 'compact_notice'
    | 'turn_error_notice'
    | 'turn_stopped_notice'
    | 'interrupted_tool_result';
  /** UI-only side-channel for user-authored steering; `content` remains model-facing truth. */
  _steering_messages?: Array<
    | string
    | {
        text: string;
        context?: unknown;
        steering_id?: string;
      }
  >;
  /** Stable completion ids consumed in this model call. */
  _subagent_completion_event_ids?: string[];
  /** Hidden machine provenance; model adapters never expose this field. */
  _annotations?: PersistedAnnotationRecord[];
  /** UI-only display metadata. The model must read `content`, not this field. */
  display?: {
    text?: string;
    /** Frozen GUI message-context manifest; never read by the model. */
    context?: unknown;
    hidden?: boolean;
    steering_ids?: string[];
    /** Public turn-error classification; details/cause/stack stay in logs/wire. */
    error?: {
      code: A5ErrorCode;
      source: A5ErrorSource;
    };
  };
  /** Durable client admission key for daemon-owned prompt runs. */
  request_nonce?: string;
  /** Restart diagnostic used to reconcile admission journals without replay. */
  recovery?: {
    run_id: string;
    request_nonce?: string;
    interrupted_while: 'admitted' | 'running' | 'waiting_for_user';
    user_text?: string;
  };
  /** Original user-facing input used by Edit/Retry. Model code reads `content`. */
  input_snapshot?: UserInputSnapshot;
}

export interface UserInputSnapshot {
  schema_version: 1;
  /** User-visible text shown in the editor. */
  text: string;
  /** Frozen GUI attachment/reference manifest, when present. */
  context?: unknown;
  /** Model-only read results frozen at initial submission. */
  file_inputs?: Array<{
    path: string;
    result: import('@a5/sdk').ToolResult;
    /** Text bytes observed by the model, activated only after consumption. */
    read_snapshot?: { path: string; revision: string };
  }>;
  /** Stable skill invocation metadata for editable/retryable skill turns. */
  skill?: { name: string; arguments: string };
}

export type ConversationSwitchReason =
  | 'initial'
  | 'compact'
  | 'truncate'
  | 'drop'
  | 'replace'
  | 'rewrite';

export interface ConversationVersionRecord {
  version: number;
  created_at: string;
  reason: ConversationSwitchReason;
  /** Previous version this one was derived from. `initial` has no parent. */
  parent_version?: number;
  /**
   * Number of lines written into the version's initial snapshot. Lines
   * appended after this prefix are new conversation events. The frontend uses
   * this boundary to rebuild the complete display history across compacted
   * model-context versions. Optional for compatibility with legacy sessions.
 */
  snapshot_line_count?: number;
  /** First unused citation locator; removed tail rows never free their identity. */
  next_source_index?: number;
  operator: 'harness' | 'plugin';
  /** Where rewritten context begins producing new outputs. */
  causal_boundary?: {
    first_assistant_step_id: string;
    first_affected_parent_assistant?: {
      line_index: number;
      turn_id: string;
      step_id?: string;
    };
  };
  rewrite?: {
    kind: 'edit' | 'retry';
    target_turn_id: string;
    request_nonce: string;
  };
}

export interface ConversationRewriteBackup {
  version: number;
  rewrite_request_nonce: string;
  created_at: string;
}

/** Audit snapshot of the system prompt at session start. */
export interface SystemPromptSnapshot {
  base: string;
  plugin_contributions: Array<{
    plugin: string;
    content: string;
    /** Legacy harness-cap audit field. New plugin-owned contributions use false. */
    truncated: boolean;
  }>;
  user_customization: string;
  /** Final string actually sent to the LLM at session start. */
  final_assembled: string;
  assembled_at: string;
  /**
   * The `Session started` date/zone this snapshot actually states, when it
   * states one.
   *
   * Recorded structurally rather than re-derived, because the snapshot is the
   * only record of what the model was *told*. A fork copies its parent's
   * snapshot verbatim but gets a fresh `created_at`, so recomputing from
   * `created_at` would disagree with the frozen text — and a consumer trusting
   * that recomputation would conclude the model already knows today's date
   * while the prompt says otherwise.
 */
  session_started?: { date: string; timezone: string };
}

/**
 * Last known context-window footprint for the session's current model
 * conversation. The marker pair makes an otherwise valid number stale as soon
 * as a message is appended or the conversation switches versions.
 */
export interface PersistedContextUsage {
  used_tokens: number;
  source: 'estimated' | 'counted' | 'reported';
  updated_at: string;
  conversation_version: number;
  message_count: number;
  turn_id?: string;
}

export interface SessionMeta {
  id: string;
  workspace_id: string;
  type: SessionType;
  /** Required for autonomous; plugin and scheduled-task origins stay distinct. */
  spawner?:
    | {
        kind?: 'plugin';
        plugin: string;
        reason: string;
        source_run_id?: string;
        source_session_id?: string;
        source_origin_kind?: 'subagent' | 'scheduled';
        root_run_id?: string;
        supervisor_session_id?: string;
        pool_slot_owner_run_id?: string;
      }
    | {
        kind: 'subagent';
        parent_run_id: string;
        parent_session_id: string;
        root_run_id: string;
        spawn_tool_call_id: string;
        mode: 'wait' | 'background';
        reason: string;
      }
    | {
        kind: 'scheduled_task';
        task_scope: 'workspace' | 'global';
        task_owner: 'user';
        task_id: string;
        /** Optional only when loading a legacy session. */
        task_name?: string;
        task_revision?: number;
        run_id: string;
        scheduled_for?: string;
        execution_workspace_id?: string;
        reason: string;
      };
  /**
   * Immutable hard ceiling for an autonomous session's tool calls. Permission
   * grants from broader hierarchy tiers may narrow this set, but never expand
   * either a plugin manifest ceiling or a scheduled-task grant snapshot.
 */
  autonomous_permission_ceiling?: PermissionRule[];
  autonomous_inherited_permissions?: boolean;
  /** Explicit per-root authority; absent means delegation is disabled. */
  subagent_delegation?: {
    permission_ceiling: PermissionRule[];
  };
  /** Frozen model/dispatcher surface derived from the ceiling at admission. */
  autonomous_visible_tool_names?: string[];
  autonomous_tool_policy_revision?: number;
  autonomous_capability_digest?: string;
  /** Deterministic run id, used for crash recovery/cancellation. */
  scheduled_run_id?: string;
  model: string;
  created_at: string;
  last_active_at: string;
  ended_at?: string;

  /**
   * Human-readable session title. New interactive sessions generate this once
   * from their first user message via a background autonomous turn. It then
   * survives conversation-version switches and later user messages unchanged.
   * Read paths retain last-user-query derivation only as a legacy fallback.
 */
  title?: string;
  /**
   * Set only on newly created interactive sessions. The first accepted user
   * message consumes the marker before starting title generation. Its absence
   * on legacy sessions deliberately prevents backfilling old unnamed chats.
 */
  title_generation_pending?: boolean;

  system_prompt_snapshot: SystemPromptSnapshot;
  /** Audit-only — runtime uses live workspace.active_plugins. */
  bound_plugins_snapshot: string[];
  /** Audit-only — runtime queries `permissions.json` live. */
  acl_snapshot: { allow: PermissionRule['pattern'][]; deny: PermissionRule['pattern'][] };
  /** Skills whose full bodies were already injected in this session. */
  loaded_skills?: Record<string, {
    path: string;
    loaded_at_turn_id: string;
  }>;

  /**
   * Last known context usage. Optional for legacy sessions and lazily
   * backfilled on load; valid only when its conversation marker still matches.
 */
  context_usage?: PersistedContextUsage;

  /**
   * Declared-namespace projection of committed steering annotations
   * keyed by namespace with last-write semantics.
   *
   * Advanced inside `persistSteeringInjections()` *before* its
   * `switchVersion('replace', …)`, so `persistMeta()` writes the index and the
   * new conversation version together. A crash between the two leaves both at
   * their old values — the record can be missing after being written, never
   * present before, so a consumer may re-inject once but never skip.
   *
   * Optional and treated as untrusted input on read: this is the baseline for
   * "was this session already told X?", which must survive compact/truncate
   * dropping the body.
 */
  session_annotation_index?: Record<string, SessionAnnotationIndexEntry>;

  current_conversation_version: number;
  conversation_versions: ConversationVersionRecord[];
  /** One hidden conversation-only backup for Undo rewrite. */
  conversation_rewrite_backup?: ConversationRewriteBackup;
  /** Audit-only origin for an explicit linear session fork. */
  forked_from?: {
    session_id: string;
    turn_id: string;
  };

  /**
   * In-flight turn sentinel. Set when a turn starts, cleared
   * when it ends cleanly. A value persisted on disk after the daemon is back up
   * means the owning process died mid-turn → the restore sweep appends an
   * `interrupted_notice` line and clears it.
 */
  active_turn?: { turn_id: string; started_at: string };
}

/** Returned from `_a5/session/delete`. */
export interface DeletionMeta {
  session_id: string;
  deleted_at: string;
  triggered_by: 'user_cli' | 'user_acp' | 'plugin';
  hard: boolean;
  /**
   * Present on a parent interactive session's marker when its
   * autonomous sub-agent children were archived together as one unit
   * (`SessionManager.deleteWithAutonomousChildren`). Restore must treat
   * `[session_id,...child_session_ids]` as one atomic group.
 */
  child_session_ids?: string[];
  /** Set when this marker was reconstructed by `recoverSubagentDeletions` after a crash mid-delete. */
  recovered_after_crash?: boolean;
}
