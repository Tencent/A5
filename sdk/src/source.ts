// @a5/sdk/source
// Source contract. Implementations live in harness/aci/sources/* (v0 = localfs,
// webpage); SourceMultiplexer in pluginHost calls `subscribe` and forwards
// events via IPC `main/emit_source_event`.

import type { SkillManifest } from './skill.js';

export interface SourceSubscription {
  close: () => Promise<void>;
}

/**
 * Source event union.
 * Invariants:
 * - First subscribe (no `sinceSeq`) MUST emit current full state as `created`
 * events, one per entity. No bulk type.
 * - `seq` is monotonically increasing per source.
 * - `origin: "agent"` means the change was caused by A5's own write skill
 * ; pure metadata, harness does not branch on it.
 * - When replay is impossible, emit a single `reset` and Diff Engine
 * restarts from full re-scan.
 * - `deleted.ignored` marks a delete that means "this
 * entity is now excluded by ingestion rules", not "the backing file is
 * gone". A plain `deleted` deliberately leaves the row untouched; an `ignored` one requests a tombstone so a node ingested
 * before the rules covered it does not linger as one that never updates
 * again.
  */
export type SourceEvent<TEntity = unknown> =
  | { type: 'created'; seq: number; updated_at: string; origin: SourceEventOrigin; entity: TEntity; path: string; id: string }
  | { type: 'changed'; seq: number; updated_at: string; origin: SourceEventOrigin; entity: TEntity; path: string; id: string }
  | { type: 'deleted'; seq: number; updated_at: string; origin: SourceEventOrigin; path: string; id: string; ignored?: boolean }
  | { type: 'moved';   seq: number; updated_at: string; origin: SourceEventOrigin; from_path: string; to_path: string; id: string }
  | { type: 'reset';   seq: number; reason?: SourceResetReason };

/**
 * Why a source could not continue incrementally. Diagnostic: receivers must not
 * gate rule-driven cleanup on `rules_changed`, because a reconnect after an
 * upgrade reports `replay_unavailable` and yet the effective rules may well
 * have changed while the workspace was not running (keys that
 * decision on a persisted rule fingerprint instead).
 */
export type SourceResetReason = 'replay_unavailable' | 'rules_changed';

export type SourceEventOrigin = 'external' | 'agent';

export interface SourceContract<TEntity = unknown> {
  /** Unique source type name (e.g. `localfs`, `webpage`). */
  type: string;
  /** Optional model guidance for sources that cannot be expressed by tools. */
  read_skill?: SkillManifest;
  /** Optional model guidance for source-specific writes. */
  write_skill?: SkillManifest;
  subscribe: (
    cb: (event: SourceEvent<TEntity>) => void,
    sinceSeq?: number,
  ) => Promise<SourceSubscription>;
}
