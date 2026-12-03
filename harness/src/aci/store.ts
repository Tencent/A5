// AciStore — workspace-scoped ACI facade.
//
// Single instance per workspace, owned by the main process. Wraps the repos
// + emits `workspace.aci_node.*` events through HookBus after mutations so
// plugin hooks (Diff Engine, mentioned-tracker observer, etc.) see them.
//
// Source events arrive through `applySourceEvent` — the main-side handler for
// `main/emit_source_event` IPC.

import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type {
  AciContextNode,
  AciNode,
  AciSemanticNode,
  SourceEvent,
} from '@a5/sdk';
import { openAciDb, withTx } from './db/connection.js';
import { ContextRepo } from './repos/context.js';
import { SemanticRepo } from './repos/semantic.js';
import { MetaRepo } from './repos/meta.js';
import { SemanticBuildService } from './semantic-build.js';
import {
  A5IGNORE_BASENAME,
  loadIngestionIgnoreRules,
  type IngestionIgnoreRules,
} from '../shared/ingestion-ignore.js';
import { LOCALFS_SOURCE_TYPE } from './sources/localfs/source.js';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

/** meta key holding the rule-set fingerprint the backlog was last reconciled against. */
const INGESTION_RULES_FINGERPRINT_KEY = 'ingestion_ignore_fingerprint';

export interface AciEmitter {
  emit(
    event:
      | 'workspace.aci_node.created'
      | 'workspace.aci_node.changed'
      | 'workspace.aci_node.deleted'
      | 'workspace.aci_node.moved',
    payload: unknown,
  ): void | Promise<void>;
  /**
   * Best-effort structured log sink. Implementations route to the
   * workspace's LogWriter so ACI mutations show up in
   * `<ws>/.a5/logs/<date>.jsonl`. Optional — store works without it.
 */
  log?(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields?: Record<string, unknown>,
  ): void;
  /** Process-memory hint only; the SQLite outbox is recovery truth. */
  proposalDeliveryAvailable?(): void;
}

export interface AciProposalSourceDelivery {
  delivery_sequence: string;
  node_id: string;
  before_exists: boolean;
  before_revision?: string;
  after_exists: boolean;
  after_revision?: string;
  created_at: string;
}

export type AciContextPatchStatus =
  | 'applied'
  | 'unchanged'
  | 'not_found'
  | 'conflict';

export interface AciContextPatchResult {
  status: AciContextPatchStatus;
  before?: AciContextNode;
  after?: AciContextNode;
}

export class AciStore {
  readonly db: DatabaseSync;
  readonly context: ContextRepo;
  readonly semantic: SemanticRepo;
  readonly meta: MetaRepo;
  readonly semanticBuild: SemanticBuildService;

  constructor(
    public readonly workspaceRoot: string,
    public readonly workspaceId: string,
    private readonly emitter: AciEmitter,
  ) {
    this.db = openAciDb(workspaceRoot);
    this.context = new ContextRepo(this.db);
    this.semantic = new SemanticRepo(this.db);
    this.meta = new MetaRepo(this.db);
    this.semanticBuild = new SemanticBuildService(this.db, this.meta);
  }

  close(): void {
    this.semanticBuild.close();
    try {
      this.db.close();
    } catch {
      /* idempotent */
    }
  }

  semanticRevision(): string {
    const snapshot = this.semantic.getFlatForest().map((node) => ({
      id: node.id,
      last_built_at: node.last_built_at,
      children: [...node.children].sort(),
    }));
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  }

  proposalOutboxHighWatermark(): string {
    const row = this.db.prepare(
      "SELECT seq AS value FROM sqlite_sequence WHERE name = 'proposal_source_outbox'",
    ).get() as { value: number } | undefined;
    return String(row?.value ?? 0);
  }

  pendingProposalDeliveries(limit = 256): AciProposalSourceDelivery[] {
    const rows = this.db.prepare(
      `SELECT delivery_sequence, node_id, before_exists, before_revision,
              after_exists, after_revision, created_at
         FROM proposal_source_outbox
        ORDER BY delivery_sequence ASC LIMIT ?`,
    ).all(Math.max(1, Math.min(1_000, Math.floor(limit)))) as Array<{
      delivery_sequence: number;
      node_id: string;
      before_exists: number;
      before_revision: string | null;
      after_exists: number;
      after_revision: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({
      delivery_sequence: String(row.delivery_sequence),
      node_id: row.node_id,
      before_exists: row.before_exists === 1,
      ...(row.before_revision ? { before_revision: row.before_revision } : {}),
      after_exists: row.after_exists === 1,
      ...(row.after_revision ? { after_revision: row.after_revision } : {}),
      created_at: row.created_at,
    }));
  }

  acknowledgeProposalDelivery(deliverySequence: string): void {
    this.db.prepare('DELETE FROM proposal_source_outbox WHERE delivery_sequence = ?')
      .run(Number(deliverySequence));
  }

  private enqueueProposalDelivery(
    nodeId: string,
    before: AciContextNode | null,
    after: AciContextNode | null,
  ): void {
    this.db.prepare(
      `INSERT INTO proposal_source_outbox
         (node_id, before_exists, before_revision, after_exists, after_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      nodeId,
      before ? 1 : 0,
      before?.updated_at ?? null,
      after ? 1 : 0,
      after?.updated_at ?? null,
      new Date().toISOString(),
    );
  }

  // ── high-level operations (post-event emission) ─────────────────────────

  async upsertContext(node: AciContextNode): Promise<void> {
    const existed = this.context.exists(node.id);
    const before = existed ? this.context.get(node.id) : null;
    const after = withTx(this.db, () => {
      this.context.upsert(node);
      const committed = this.context.get(node.id)!;
      if (contextSemanticChanged(before, committed)) {
        this.semanticBuild.bumpContextGenerationInTx();
      }
      if (
        !before ||
        before.updated_at !== committed.updated_at ||
        before.path !== committed.path ||
        before.tombstoned_at !== committed.tombstoned_at
      ) this.enqueueProposalDelivery(node.id, before, committed);
      return committed;
    });
    if (
      !before ||
      before.updated_at !== after.updated_at ||
      before.path !== after.path ||
      before.tombstoned_at !== after.tombstoned_at
    ) this.emitter.proposalDeliveryAvailable?.();
    this.emitter.log?.('info', existed ? 'aci.context.changed' : 'aci.context.created', {
      id: node.id, source: node.source, path: node.path,
      ...(after.summary ? { has_summary: true } : {}),
    });
    if (existed) {
      await this.emitter.emit('workspace.aci_node.changed', {
        workspace_id: this.workspaceId,
        node_id: node.id,
        before: before as Partial<AciNode>,
        after: after as Partial<AciNode>,
      });
    } else {
      await this.emitter.emit('workspace.aci_node.created', {
        workspace_id: this.workspaceId,
        node: after,
      });
    }
  }

  /**
   * Apply a context patch through the workspace-owned facade.
   *
   * Repositories remain synchronous, but all observable mutation semantics live
   * here: an optional source revision guard, before/after snapshots, the
   * changed-field ACI lifecycle event, and the structured log. Callers that
   * need a narrower capability (for example model summary annotation) should
   * use this method rather than touching `context.patch` directly.
 */
  async patchContext(
    id: string,
    fields: Partial<Omit<AciContextNode, 'id' | 'mentioned'>>,
    expectedUpdatedAt?: string,
  ): Promise<AciContextPatchResult> {
    const before = this.context.get(id);
    if (!before) return { status: 'not_found' };

    const mutation = withTx(this.db, () => {
      const patched = this.context.patch(id, fields, expectedUpdatedAt);
      const after = this.context.get(id);
      if (!patched || !after) return { patched, after, delivered: false };
      if (contextSemanticChanged(before, after)) {
        this.semanticBuild.bumpContextGenerationInTx();
      }
      const maintenanceOnly = Object.keys(fields).length > 0 &&
        Object.keys(fields).every((key) =>
          key === 'summary' || key === 'summary_updated_at',
        );
      if (!maintenanceOnly && (
        before.updated_at !== after.updated_at ||
        before.path !== after.path ||
        before.tombstoned_at !== after.tombstoned_at
      )) {
        this.enqueueProposalDelivery(id, before, after);
        return { patched, after, delivered: true };
      }
      return { patched, after, delivered: false };
    });
    const { patched } = mutation;
    if (!patched) {
      const current = mutation.after;
      if (!current) return { status: 'not_found' };
      return expectedUpdatedAt !== undefined
        ? { status: 'conflict', before, after: current }
        : { status: 'unchanged', before: current, after: current };
    }

    const after = mutation.after;
    if (!after) return { status: 'not_found' };
    const patchableKeys: Array<keyof AciContextNode> = [
      'path',
      'source',
      'summary',
      'summary_updated_at',
      'tombstoned_at',
      'updated_at',
    ];
    const changedKeys = patchableKeys.filter(
      (key) => before[key] !== after[key],
    );
    if (changedKeys.length === 0) return { status: 'unchanged', before, after };
    if (mutation.delivered) this.emitter.proposalDeliveryAvailable?.();

    // Patch events carry only changed fields. Diff Engine uses this shape to
    // distinguish summary maintenance from a source-content change; emitting
    // full snapshots here would turn annotation into a refresh loop.
    const beforeDiff: Partial<AciContextNode> = {};
    const afterDiff: Partial<AciContextNode> = {};
    for (const key of changedKeys) {
      beforeDiff[key] = before[key] as never;
      afterDiff[key] = after[key] as never;
    }

    this.emitter.log?.('info', 'aci.context.changed', {
      id,
      source: after.source,
      path: after.path,
      fields: changedKeys,
    });
    await this.emitter.emit('workspace.aci_node.changed', {
      workspace_id: this.workspaceId,
      node_id: id,
      before: beforeDiff as Partial<AciNode>,
      after: afterDiff as Partial<AciNode>,
    });
    return { status: 'applied', before, after };
  }

  /**
   * Model-facing context annotation. Only the summary and its derived write
   * timestamp are mutable; source metadata and the backing-content revision
   * remain owned by the source adapters.
 */
  async annotateContext(
    id: string,
    summary: string,
    expectedUpdatedAt?: string,
  ): Promise<AciContextPatchResult> {
    const normalized = summary.trim();
    const before = this.context.get(id);
    if (!before) return { status: 'not_found' };
    if (
      expectedUpdatedAt !== undefined &&
      before.updated_at !== expectedUpdatedAt
    ) {
      return { status: 'conflict', before, after: before };
    }
    if ((before.summary ?? '') === normalized) {
      return { status: 'unchanged', before, after: before };
    }
    return this.patchContext(
      id,
      {
        summary: normalized === '' ? undefined : normalized,
        summary_updated_at: normalized === '' ? undefined : new Date().toISOString(),
      },
      expectedUpdatedAt,
    );
  }

  async deleteContext(id: string): Promise<void> {
    const before = this.context.get(id);
    if (!before) return;
    withTx(this.db, () => {
      this.context.delete(id);
      this.semanticBuild.bumpContextGenerationInTx();
      this.enqueueProposalDelivery(id, before, null);
    });
    this.emitter.proposalDeliveryAvailable?.();
    this.emitter.log?.('info', 'aci.context.deleted', { id, source: before.source, path: before.path });
    await this.emitter.emit('workspace.aci_node.deleted', {
      workspace_id: this.workspaceId,
      node_id: id,
      node: before,
    });
  }

  /**
   * Tombstone every live localfs node that the current
   * ingestion rules now exclude. The source's own `reset` + full re-scan only
   * re-declares the files that survived — it cannot retire the ones that
   * stopped surviving, and the ACI single-writer lives here rather than in the
   * pluginHost that owns the source.
   *
   * This is lazy cleanup, not a periodic sweep: the only other retirement path
   * is a suppressed `changed` (see the `deleted.ignored` branch of
   * `applySourceEvent`). Note `size` is not persisted, so nodes excluded purely
   * by the size cap cannot be retroactively identified — they retire on their
   * next change instead.
   *
   * @returns the ids that were tombstoned.
 */
  async reconcileIngestionIgnores(
    rules?: IngestionIgnoreRules,
  ): Promise<string[]> {
    const effective =
      rules ??
      (await loadIngestionIgnoreRules(this.workspaceRoot, (error) => {
        // The user's whole `.a5ignore` silently stopped applying — surface it
        // rather than degrading in silence.
        this.emitter.log?.('warn', 'aci.ingestion_ignore.load_failed', {
          path: A5IGNORE_BASENAME,
          error: error instanceof Error ? error.message : String(error),
        });
      }));
    // Ids + paths only: `list()` fans out one `listMentioned()` query per row,
    // and `node:sqlite` is synchronous, so a large backlog would block the
    // daemon's event loop while it is still serving ACP.
    const live = this.context.listLivePathsBySource(LOCALFS_SOURCE_TYPE);
    const retired: string[] = [];
    for (const row of live) {
      let skip: boolean;
      try {
        const stat = await fsp.stat(path.join(this.workspaceRoot, row.path));
        // A non-regular file has no business being a context node, and the
        // sniffer must not `read` it (FIFOs block forever).
        if (!stat.isFile()) continue;
        const verdict = await effective.judgeFile(this.workspaceRoot, {
          relativePath: row.path,
          size: stat.size,
        });
        skip = verdict.skip;
      } catch {
        // Vanished, unreadable, or an unusable stored path → deletion handling
        // owns it (Autodream's `handleDeletions`), not ignore reconcile. One
        // bad row must not abort the rest of the backlog: `applySourceEvent`
        // has already advanced the seq, so this pass will not run again.
        continue;
      }
      if (!skip) continue;
      const before = this.context.get(row.id);
      if (!before || before.tombstoned_at) continue;
      const tombstonedAt = new Date().toISOString();
      withTx(this.db, () => {
        this.context.patch(row.id, { tombstoned_at: tombstonedAt });
        this.semanticBuild.bumpContextGenerationInTx();
        this.enqueueProposalDelivery(row.id, before, null);
      });
      this.emitter.proposalDeliveryAvailable?.();
      this.emitter.log?.('info', 'aci.context.deleted', {
        id: row.id,
        source: before.source,
        path: before.path,
        reason: 'ingestion_ignored',
      });
      await this.emitter.emit('workspace.aci_node.deleted', {
        workspace_id: this.workspaceId,
        node_id: row.id,
        node: before,
      });
      retired.push(row.id);
    }
    return retired;
  }

  /**
   * Retire the backlog when the effective rules changed *while this workspace
   * was not running* — the upgrade path. A release that widens `@defaults` must
   * retire what it now excludes, but a plain restart must not pay for a full
   * reconcile, so the decision is keyed on a persisted rule fingerprint rather
   * than on the reset reason (a reconnect always reports `replay_unavailable`).
 */
  async reconcileIngestionIgnoresIfRulesChanged(): Promise<string[]> {
    const effective = await loadIngestionIgnoreRules(
      this.workspaceRoot,
      (error) => {
        this.emitter.log?.('warn', 'aci.ingestion_ignore.load_failed', {
          path: A5IGNORE_BASENAME,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
    const previous = this.meta.get(INGESTION_RULES_FINGERPRINT_KEY);
    if (previous === effective.fingerprint) return [];
    const retired = await this.reconcileIngestionIgnores(effective);
    withTx(this.db, () =>
      this.meta.set(INGESTION_RULES_FINGERPRINT_KEY, effective.fingerprint),
    );
    return retired;
  }

  /**
   * Fingerprint reconcile predicate. True when a source re-declaring
   * an existing **live** node carries unchanged backing content, so the event
   * is a no-op replay we can skip (seq-only, no emit). A daemon-restart
   * full-scan / `reset` replay re-emits `created` for every existing file;
   * without this, each turns into a `…changed` that floods Diff Engine and
   * (post-#89) a proposal-judge storm. Fingerprint = `updated_at` (≈ source
   * mtime) + `path`. A tombstoned node being re-declared is a *revival* (it
   * fails `!tombstoned_at`), so it is NOT unchanged and falls through to emit.
   * Shared by the `created` and `changed` branches so the two can't drift.
 */
  private isUnchangedReplay(
    before: AciContextNode,
    event: { updated_at: string; path: string },
  ): boolean {
    return (
      before.updated_at === event.updated_at &&
      before.path === event.path &&
      !before.tombstoned_at
    );
  }

  /**
   * Apply a source event coming from the pluginHost SourceMultiplexer
   * (ipc-handlers path).
   *
   * Behavior matrix:
   *   - `created`  → insert unknown rows; existing rows go through
   *                  fingerprint reconcile: skip (seq-only, no emit) when the
   *                  backing content is unchanged, else patch + emit `…changed`
   *   - `changed`  → existing rows: same fingerprint reconcile; unknown rows
   *                  created defensively
   *   - `moved`    → patch path + emit `…moved`
   *   - `deleted`  → DO NOT touch the row: emit
   *                  `…deleted` so Diff Engine notices; Autodream owns tombstone.
   *                  Exception: `ignored: true` tombstones,
   *                  because the entity is now rule-excluded rather than gone
   *   - `reset`    → bump meta seq, then retire the backlog if the effective
   *                  ingestion rules changed since the last reconcile
   * 
 */
  async applySourceEvent(
    sourceType: string,
    event: SourceEvent,
  ): Promise<void> {
    const currentSeq = this.meta.getSeq(sourceType);
    if (currentSeq !== null && event.seq <= currentSeq) return;
    if (event.type === 'reset') {
      withTx(this.db, () => this.meta.setSeq(sourceType, event.seq));
      // Keyed on a persisted rule fingerprint rather than on `reason`: a
      // reconnect after an upgrade reports `replay_unavailable`, yet a release
      // that widened `@defaults` must still retire what it now excludes. When
      // the rules are unchanged this costs one meta read and no scan.
      if (sourceType === LOCALFS_SOURCE_TYPE) {
        await this.reconcileIngestionIgnoresIfRulesChanged();
      }
      return;
    }

    if (event.type === 'created') {
      const now = event.updated_at;
      // upsert (so re-emission of `created` on reset doesn't double-insert).
      const before = this.context.get(event.id);
      if (before) {
        // Unchanged full-state re-declaration → seq-only, no emit.
        if (this.isUnchangedReplay(before, event)) {
          withTx(this.db, () => this.meta.setSeq(sourceType, event.seq));
          return;
        }
        const after = withTx(this.db, () => {
          this.context.patch(event.id, {
            path: event.path,
            source: sourceType,
            tombstoned_at: undefined,
            updated_at: now,
          });
          const committed = this.context.get(event.id)!;
          this.semanticBuild.bumpContextGenerationInTx();
          this.meta.setSeq(sourceType, event.seq);
          this.enqueueProposalDelivery(event.id, before, committed);
          return committed;
        });
        this.emitter.proposalDeliveryAvailable?.();
        await this.emitter.emit('workspace.aci_node.changed', {
          workspace_id: this.workspaceId,
          node_id: event.id,
          before: before as Partial<AciNode>,
          after: after as Partial<AciNode>,
        });
        return;
      }

      const node: AciContextNode = {
        id: event.id,
        path: event.path,
        source: sourceType,
        created_at: now,
        updated_at: now,
        mentioned: [],
      };
      const after = withTx(this.db, () => {
        this.context.upsert(node);
        this.semanticBuild.bumpContextGenerationInTx();
        const committed = this.context.get(event.id)!;
        this.meta.setSeq(sourceType, event.seq);
        this.enqueueProposalDelivery(event.id, null, committed);
        return committed;
      });
      this.emitter.proposalDeliveryAvailable?.();
      await this.emitter.emit('workspace.aci_node.created', {
        workspace_id: this.workspaceId,
        node: after,
      });
      return;
    }

    if (event.type === 'changed') {
      const before = this.context.get(event.id);
      if (before) {
        // Drop no-op `changed` echoes (e.g. fs.watch same-mtime debounce).
        if (this.isUnchangedReplay(before, event)) {
          withTx(this.db, () => this.meta.setSeq(sourceType, event.seq));
          return;
        }
        const after = withTx(this.db, () => {
          this.context.patch(event.id, {
            updated_at: event.updated_at,
            path: event.path,
          });
          const committed = this.context.get(event.id)!;
          this.semanticBuild.bumpContextGenerationInTx();
          this.meta.setSeq(sourceType, event.seq);
          this.enqueueProposalDelivery(event.id, before, committed);
          return committed;
        });
        this.emitter.proposalDeliveryAvailable?.();
        await this.emitter.emit('workspace.aci_node.changed', {
          workspace_id: this.workspaceId,
          node_id: event.id,
          before: before as Partial<AciNode>,
          after: after as Partial<AciNode>,
        });
        return;
      }

      const node: AciContextNode = {
        id: event.id,
        path: event.path,
        source: sourceType,
        created_at: event.updated_at,
        updated_at: event.updated_at,
        mentioned: [],
      };
      const after = withTx(this.db, () => {
        this.context.upsert(node);
        this.semanticBuild.bumpContextGenerationInTx();
        const committed = this.context.get(event.id)!;
        this.meta.setSeq(sourceType, event.seq);
        this.enqueueProposalDelivery(event.id, null, committed);
        return committed;
      });
      this.emitter.proposalDeliveryAvailable?.();
      await this.emitter.emit('workspace.aci_node.created', {
        workspace_id: this.workspaceId,
        node: after,
      });
      return;
    }

    if (event.type === 'moved') {
      // No reconcile here: a move is by definition a path change, so
      // the fingerprint's path-equality could never hold — it always emits.
      const existed = this.context.get(event.id);
      const after = withTx(this.db, () => {
        this.context.patch(event.id, {
          path: event.to_path,
          updated_at: event.updated_at,
        });
        const committed = this.context.get(event.id);
        if (committed) this.semanticBuild.bumpContextGenerationInTx();
        this.meta.setSeq(sourceType, event.seq);
        if (existed && committed) this.enqueueProposalDelivery(event.id, existed, committed);
        return committed;
      });
      if (existed && after) this.emitter.proposalDeliveryAvailable?.();
      if (existed) {
        await this.emitter.emit('workspace.aci_node.moved', {
          workspace_id: this.workspaceId,
          node_id: event.id,
          from_path: event.from_path,
          to_path: event.to_path,
        });
      }
      return;
    }

    if (event.type === 'deleted') {
      const before = this.context.get(event.id);
      // An `ignored` delete means the entity is now excluded
      // by ingestion rules, not that the file vanished. Tombstone it so a node
      // ingested before the rules covered it does not linger as one that never
      // updates again. Choosing tombstone over hard delete keeps deletion
      // ownership with Autodream.
      if (event.ignored) {
        if (!before || before.tombstoned_at) {
          withTx(this.db, () => this.meta.setSeq(sourceType, event.seq));
          return;
        }
        withTx(this.db, () => {
          this.context.patch(event.id, {
            tombstoned_at: event.updated_at,
          });
          this.semanticBuild.bumpContextGenerationInTx();
          this.meta.setSeq(sourceType, event.seq);
          this.enqueueProposalDelivery(event.id, before, null);
        });
        this.emitter.proposalDeliveryAvailable?.();
        await this.emitter.emit('workspace.aci_node.deleted', {
          workspace_id: this.workspaceId,
          node_id: event.id,
          node: before,
        });
        return;
      }
      withTx(this.db, () => {
        this.meta.setSeq(sourceType, event.seq);
        if (before) this.enqueueProposalDelivery(event.id, before, null);
      });
      if (before) {
        this.emitter.proposalDeliveryAvailable?.();
        // Do NOT remove the row; Autodream owns
        // tombstone + 90-day hard delete. We just surface the event so
        // Diff Engine + dangling-edge maintenance see it.
        await this.emitter.emit('workspace.aci_node.deleted', {
          workspace_id: this.workspaceId,
          node_id: event.id,
          node: before,
        });
      }
      return;
    }
  }

  upsertSemantic(node: AciSemanticNode): void {
    if (node.children.length > 0) {
      throw new Error('semantic upsert does not accept children; use hierarchy mutation APIs');
    }
    withTx(this.db, () => {
      this.semantic.upsertInTx(node);
      this.semanticBuild.assertProductionCanonicalInTx();
      this.semanticBuild.bumpSemanticGenerationInTx();
    });
  }

  setSemanticParent(childId: string, parentId: string | null): void {
    withTx(this.db, () => {
      if (parentId === null) this.semantic.unsetParentInTx(childId);
      else this.semantic.setParentInTx(childId, parentId);
      this.semanticBuild.assertProductionCanonicalInTx();
      this.semanticBuild.bumpSemanticGenerationInTx();
    });
  }
}

function contextSemanticChanged(
  before: AciContextNode | null,
  after: AciContextNode | null,
): boolean {
  if (!before || !after) return before !== after;
  return before.path !== after.path ||
    before.source !== after.source ||
    before.summary !== after.summary ||
    before.tombstoned_at !== after.tombstoned_at ||
    before.updated_at !== after.updated_at;
}
