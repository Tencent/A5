// Declared-namespace session annotation index.
//
// A generic, namespace-agnostic projection: a plugin declares annotation
// namespaces in `PluginManifest.session_annotation_index`, and the harness
// copies matching records from committed steering onto `SessionMeta` verbatim.
// The harness never parses a payload — the declaring plugin stays the sole
// owner of its schema.
//
// Why this exists at all:requires compaction to drop an
// annotation together with the body it describes, so scanning the current
// conversation version answers "is this still in the model's context?" but NOT
// "has this session ever been told X?". The latter needs a baseline that
// outlives context transforms.
//
// Why it is projected here rather than written by the plugin: the ordering
// against the steering commit has to be controlled. `persistSteeringInjections()`
// publishes the new conversation version first, then advances this index — so a
// crash can leave the annotation canonical while the index lags (re-inject once)
// but never the reverse (a *silent* skip). A plugin writing its own file could
// only do so before or after that window, and the "before" variant produces
// exactly the silent skip. See §3.4's crash table.

import type { Annotations } from '@a5/sdk';
import {
  MAX_SESSION_ANNOTATION_INDEX_BYTES,
  MAX_SESSION_ANNOTATION_INDEX_ENTRIES,
  type PersistedAnnotationRecord,
  type SessionAnnotationIndexEntry,
  type SessionMeta,
} from './types.js';

export interface AnnotationIndexProjectionInput {
  /** Current index, as loaded from `session.json`. */
  current: SessionMeta['session_annotation_index'];
  /** Annotation records that just became canonical history, in commit order. */
  records: readonly PersistedAnnotationRecord[];
  /** Namespaces declared across active plugins. */
  declared: ReadonlySet<string>;
  /** Commit timestamp (ISO 8601). */
  committedAt: string;
}

export interface AnnotationIndexProjectionResult {
  /** `undefined` when nothing changed — callers skip the meta mutation. */
  next?: Record<string, SessionAnnotationIndexEntry>;
  /** Namespaces refused because the index is already at its bounds. */
  rejected: string[];
}

/**
 * Project declared namespaces from one commit batch onto the index.
 *
 * Last write wins per namespace, so a batch containing two records for the
 * same namespace keeps the later one. Namespaces never merge payloads.
 *
 * At the bounds we refuse NEW namespaces and keep updating existing ones,
 * rather than evicting. Eviction would silently break one plugin's dedup;
 * refusal only degrades it to re-injection, which is the safe direction.
 */
export function projectSessionAnnotationIndex(
  input: AnnotationIndexProjectionInput,
): AnnotationIndexProjectionResult {
  const { current, records, declared, committedAt } = input;
  if (declared.size === 0 || records.length === 0) return { rejected: [] };

  const base = sanitizeSessionAnnotationIndex(current);
  const next: Record<string, SessionAnnotationIndexEntry> = { ...base };
  const rejected: string[] = [];
  let changed = false;

  for (const record of records) {
    // No `tool_use_id` filter here. Callers pass only steering-commit records
    // (tool-result provenance never reaches this function), and
    // a steering annotation still describes the steering even when the splice
    // had to land inside a tool_result block to keep tool_use↔tool_result
    // adjacency. That stamp exists for visibility, which asks whether
    // the *body* is still in context; the index asks whether the session was
    // ever told, so filtering on it would silently defeat dedup on exactly the
    // restart path (`repairInterruptedToolCalls` → trailing tool_result run)
    // that it must survive.
    if (!isPlainRecord(record.data)) continue;

    for (const [namespace, payload] of Object.entries(record.data)) {
      if (!declared.has(namespace)) continue;
      if (
        !Object.hasOwn(next, namespace) &&
        Object.keys(next).length >= MAX_SESSION_ANNOTATION_INDEX_ENTRIES
      ) {
        if (!rejected.includes(namespace)) rejected.push(namespace);
        continue;
      }
      const candidate: SessionAnnotationIndexEntry = {
        from: record.from,
        data: { [namespace]: payload } as Annotations,
        committed_at: committedAt,
      };
      const previous = next[namespace];
      next[namespace] = candidate;
      if (serializedBytes(next) > MAX_SESSION_ANNOTATION_INDEX_BYTES) {
        // Restore rather than keep a half-applied index: an oversized write
        // would be dropped wholesale on the next read, losing the namespaces
        // that were fine.
        if (previous) next[namespace] = previous;
        else delete next[namespace];
        if (!rejected.includes(namespace)) rejected.push(namespace);
        continue;
      }
      changed = true;
    }
  }

  return changed ? { next, rejected } : { rejected };
}

/**
 * Drop structurally invalid entries from a persisted index.
 *
 * `session.json` is untrusted input. Validation stops at the generic layer —
 * shape, namespace key, JSON-ness, bounds. Whether a payload *means* anything
 * is the declaring plugin's call, so a well-formed entry with nonsense inside
 * is returned as-is.
 */
export function sanitizeSessionAnnotationIndex(
  value: unknown,
): Record<string, SessionAnnotationIndexEntry> {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, SessionAnnotationIndexEntry> = {};
  for (const [namespace, entry] of Object.entries(value)) {
    if (Object.keys(out).length >= MAX_SESSION_ANNOTATION_INDEX_ENTRIES) break;
    if (!isAnnotationNamespace(namespace)) continue;
    if (!isPlainRecord(entry)) continue;
    const from = entry['from'];
    const data = entry['data'];
    const committedAt = entry['committed_at'];
    if (typeof from !== 'string' || from === '') continue;
    if (typeof committedAt !== 'string' || committedAt === '') continue;
    if (!isPlainRecord(data)) continue;
    let cloned: Annotations;
    try {
      cloned = JSON.parse(JSON.stringify(data)) as Annotations;
    } catch {
      continue;
    }
    out[namespace] = { from, data: cloned, committed_at: committedAt };
  }
  if (serializedBytes(out) > MAX_SESSION_ANNOTATION_INDEX_BYTES) return {};
  return out;
}

/** Project the index down to `namespaces`; empty selection yields `{}`. */
export function selectSessionAnnotationIndex(
  index: Record<string, SessionAnnotationIndexEntry>,
  namespaces: ReadonlySet<string>,
): Record<string, SessionAnnotationIndexEntry> {
  const out: Record<string, SessionAnnotationIndexEntry> = {};
  for (const namespace of namespaces) {
    const entry = index[namespace];
    if (entry) out[namespace] = entry;
  }
  return out;
}

const ANNOTATION_NAMESPACE_SEGMENT = '[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?';
const ANNOTATION_NAMESPACE_RE = new RegExp(
  `^${ANNOTATION_NAMESPACE_SEGMENT}` +
    `(?:\\.${ANNOTATION_NAMESPACE_SEGMENT})+/v[1-9][0-9]*$`,
  'i',
);

function isAnnotationNamespace(value: string): boolean {
  return ANNOTATION_NAMESPACE_RE.test(value);
}

function serializedBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
