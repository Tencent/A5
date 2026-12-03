import { envPositiveInt } from './utils.js';

// Source-owned semantic Activity contract.

/** Product history ceiling shared by every Activity source and consumer. */
export const ACTIVITY_HISTORY_MAX_DAYS = 7;
export const ACTIVITY_HISTORY_MAX_RECORDS = 100;

/** Runtime overrides can narrow, but never widen, the product history window. */
export function activityHistoryPolicy(): { maxAgeMs: number; limit: number } {
  return {
    maxAgeMs: Math.min(
      ACTIVITY_HISTORY_MAX_DAYS,
      envPositiveInt('A5_ACTIVITY_HISTORY_DAYS') ?? ACTIVITY_HISTORY_MAX_DAYS,
    ) * 24 * 60 * 60 * 1000,
    limit: Math.min(
      ACTIVITY_HISTORY_MAX_RECORDS,
      envPositiveInt('A5_ACTIVITY_HISTORY_LIMIT') ?? ACTIVITY_HISTORY_MAX_RECORDS,
    ),
  };
}

/** Calendar-valid ISO timestamps shared by source snapshots and Core validation. */
export function isActivityTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    return false;
  }
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export type ActivityState =
  | 'queued'
  | 'running'
  | 'waiting_for_user'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'skipped';

export type ActivityKind =
  | 'wiki_update'
  | 'memory_prefetch'
  | 'memory_extraction'
  | 'proposal_analysis'
  | 'scheduled_task_run'
  | 'subagent'
  | 'content_digest'
  | 'autodream'
  | 'semantic_rebuild';

export type ActivityTarget =
  | {
      kind: 'wiki';
      revision?: string;
      page_ids?: string[];
    }
  | {
      kind: 'memory';
      items: Array<{
        scope: 'workspace' | 'user';
        path: string;
      }>;
    }
  | {
      kind: 'scheduled_task';
      /** Absent when the owning task scope is no longer recoverable. */
      scope?: 'workspace' | 'global';
      task_id: string;
      run_id?: string;
      /** Read-only execution session to open for this task occurrence. */
      session_id?: string;
    }
  | {
      kind: 'subagent_result';
      parent_session_id: string;
      run_id: string;
    }
  | {
      kind: 'context';
      node_ids: string[];
      /** Resolve the complete large source collection through Core Activity. */
      content_digest_id?: string;
    }
  | {
      kind: 'proposal_inbox';
      proposal_ids: string[];
    };

export type ActivityControlKind = 'cancel' | 'retry' | 'prune' | 'dismiss';

export interface ActivityControl {
  kind: ActivityControlKind;
  /** Opaque Core-issued command capability. */
  command_ref: string;
}

/** Source-owned factual parameters for interface-only localization. */
export interface ActivityDisplayTextV1 {
  code: string;
  params?: Record<string, string | number>;
}

export interface ActivityDisplayV1 {
  title?: ActivityDisplayTextV1;
  summary?: ActivityDisplayTextV1;
  outcome?: ActivityDisplayTextV1;
}

/** Validate display metadata independently of the existing source text fallback. */
export function isActivityDisplay(value: unknown): value is ActivityDisplayV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  if (fields.length === 0 || fields.length > 3) return false;
  return fields.every(([field, descriptor]) => {
    if (!['title', 'summary', 'outcome'].includes(field) || !descriptor ||
        typeof descriptor !== 'object' || Array.isArray(descriptor)) return false;
    const text = descriptor as ActivityDisplayTextV1;
    if (Object.keys(text).some(key => key !== 'code' && key !== 'params') ||
        typeof text.code !== 'string' || !/^[a-z][a-zA-Z0-9_.-]{0,119}$/.test(text.code)) return false;
    if (text.params === undefined) return true;
    if (!text.params || typeof text.params !== 'object' || Array.isArray(text.params)) return false;
    const params = Object.entries(text.params);
    return params.length <= 12 && params.every(([key, parameter]) =>
      /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key) &&
      (typeof parameter === 'number' ? Number.isFinite(parameter) :
        typeof parameter === 'string' && parameter.length <= 360 &&
        !/[\u0000-\u001f\u007f]/.test(parameter)));
  });
}

export interface SemanticActivityWorkUnitV1 {
  schema_version: 1;
  workspace_id: string;
  identity: {
    authority: string;
    id: string;
  };
  kind: ActivityKind;
  title: string;
  /** Optional interface display metadata; original strings remain fallbacks. */
  display?: ActivityDisplayV1;
  /** Bounded source-owned context, never an internal execution code. */
  summary: string;
  state: ActivityState;
  outcome?: {
    code: string;
    summary: string;
  };
  started_at?: string;
  finished_at?: string;
  /** Optional primary daemon execution used only for lifecycle/time overlay. */
  lifecycle_run_id?: string;
  target?: ActivityTarget;
  controls?: ActivityControl[];
  /** Deleted memory names are display-only, never navigation targets. */
  removed_memories?: Array<{ scope: 'workspace' | 'user'; path: string }>;
  /** Historical saved paths that can no longer be opened; not deletions by this work unit. */
  unavailable_memories?: Array<{ scope: 'workspace' | 'user'; path: string }>;
  durability: 'live_only' | 'source_durable';
}

export interface ActivitySourceContext {
  workspace_id: string;
  limit: number;
}

const ACTIVITY_PUBLIC_FAILURE_MAX_LENGTH = 360;

/**
 * Convert a source failure into bounded, non-sensitive Activity copy.
 *
 * Activity is a user-facing projection, so provider payloads, stack traces,
 * filesystem locations, URLs, and internal protocol/status tokens must stay in
 * source logs instead of crossing the Activity boundary.
 */
export function sanitizeActivityFailure(
  value: string | undefined,
  fallback: string,
): string {
  const normalized = value
    ?.replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !normalized ||
    normalized.includes('spawnAutonomous') ||
    /\b(?:end_turn|max_tokens|tool_use|pause_turn|execution_failed)\b/i.test(
      normalized,
    ) ||
    /\b[a-z][a-z0-9]*(?:_[a-z0-9]+){2,}\b/i.test(normalized) ||
    /\b(?:provider|upstream)\b/i.test(normalized) ||
    /\b(?:API|Bedrock|Anthropic|OpenAI|AWS)\b/i.test(normalized) ||
    /\b(?:request|response)\s+body\b/i.test(normalized) ||
    /\bHTTP\s*[45]\d{2}\b/i.test(normalized) ||
    /\b(?:status|error)\s*(?:code)?\s*[:=]?\s*[45]\d{2}\b/i.test(normalized) ||
    /[{[]\s*["']?(?:error|message|type)["']?\s*:/i.test(normalized) ||
    /^[{[]/.test(normalized) ||
    /\b(?:stack|traceback)\s*(?:trace)?\s*:/i.test(
      normalized,
    ) ||
    /\b(?:https?|file):\/\/\S+/i.test(normalized) ||
    /(?:^|[\s("'=:])(?:\/(?:[^/\s"'<>:]+\/)+[^/\s"'<>:]*|[A-Za-z]:\\(?:[^\\\s"'<>:]+\\)+[^\\\s"'<>:]*)/i.test(
      normalized,
    ) ||
    /(?:api[_-]?key|authorization|bearer|secret|token)\s*[:=]\s*\S+/i.test(
      normalized,
    ) ||
    /\b(?:E[A-Z]{2,}|ERR_[A-Z0-9_]+)\b/.test(normalized) ||
    /(?:\n|\r|\bat\s+\S+\s+\([^)]*:\d+:\d+\)|\S+\.(?:ts|tsx|js|mjs|cjs):\d+:\d+)/i.test(
      value ?? '',
    )
  ) {
    return fallback;
  }
  return normalized.length <= ACTIVITY_PUBLIC_FAILURE_MAX_LENGTH
    ? normalized
    : `${normalized
        .slice(0, ACTIVITY_PUBLIC_FAILURE_MAX_LENGTH - 1)
        .trimEnd()}…`;
}

export type ActivitySourceProvider = (
  ctx: ActivitySourceContext,
  signal?: AbortSignal,
) =>
  | Promise<SemanticActivityWorkUnitV1[]>
  | SemanticActivityWorkUnitV1[];

export interface ActivityProjectionDiagnostic {
  authority: string;
  source_id?: string;
  reason:
    | 'source_unavailable'
    | 'source_failed'
    | 'invalid_projection'
    | 'unsupported_status';
}

export interface SemanticActivitySnapshotV1 {
  workspace_id: string;
  units: SemanticActivityWorkUnitV1[];
  diagnostics: ActivityProjectionDiagnostic[];
  /** Core-calculated next history expiry, inclusive boundary plus one millisecond. */
  refresh_after_ms?: number;
}
