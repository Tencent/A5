// semantic_node + semantic_related_context + semantic_children repository
//. Read/write paths are analogous to ContextRepo.

import type { DatabaseSync } from 'node:sqlite';
import type {
  AciRelatedContextRef,
  AciSemanticNode,
} from '@a5/sdk';
import { withTx } from '../db/connection.js';

interface SemanticRow {
  id: string;
  name: string;
  summary: string;
  last_built_at: string;
  last_seen_seq: number;
}

interface RelatedRow {
  semantic_id: string;
  context_id: string;
  relation_kind: 'primary' | 'secondary';
  dangling: number;
}

interface ChildRow {
  parent_id: string;
  child_id: string;
}

export interface RootCursor {
  last_built_at: string;
  id: string;
}

export interface SemanticSubtree {
  nodes: AciSemanticNode[];
  truncated: boolean;
}

/** Ids per batched hydrate lookup — stays under SQLite's bind cap. */
const SEMANTIC_BATCH_SIZE = 400;

export class SemanticRepo {
  constructor(private readonly db: DatabaseSync) {}

  get(id: string): AciSemanticNode | null {
    const row = this.db
      .prepare('SELECT * FROM semantic_node WHERE id = ?')
      .get(id) as SemanticRow | undefined;
    if (!row) return null;
    return this.hydrate(row);
  }

  private exists(id: string): boolean {
    return this.db
      .prepare('SELECT 1 AS ok FROM semantic_node WHERE id = ?')
      .get(id) !== undefined;
  }

  /**
   * Fetch many nodes by id in batched queries, preserving the caller's id
   * order. Ids with no row are skipped, matching `get()` returning null.
 */
  private getMany(ids: string[]): AciSemanticNode[] {
    if (ids.length === 0) return [];
    const rows: SemanticRow[] = [];
    for (let at = 0; at < ids.length; at += SEMANTIC_BATCH_SIZE) {
      const chunk = ids.slice(at, at + SEMANTIC_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      rows.push(
        ...(this.db
          .prepare(`SELECT * FROM semantic_node WHERE id IN (${placeholders})`)
          .all(...chunk) as unknown as SemanticRow[]),
      );
    }
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = ids
      .map((id) => byId.get(id))
      .filter((row): row is SemanticRow => row !== undefined);
    return this.hydrateRows(ordered);
  }

  list(opts: { limit?: number } = {}): AciSemanticNode[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM semantic_node ORDER BY last_built_at DESC` +
          (opts.limit ? ` LIMIT ${Math.max(1, opts.limit)}` : ''),
      )
      .all() as unknown as SemanticRow[];
    return this.hydrateRows(rows);
  }

  /**
   * Total semantic nodes. Backs `main/count_aci_semantic` so callers that only
   * need the size of the forest (the Wiki source catalog) never pay
   * {@link getFlatForest}'s hydrate-every-node + cross-IPC serialization cost —
   * that grows with the whole semantic graph on every maintenance start.
 */
  count(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM semantic_node')
      .get() as { count: number | bigint } | undefined;
    return Number(row?.count ?? 0);
  }

  getFlatForest(): AciSemanticNode[] {
    const rows = this.db
      .prepare('SELECT * FROM semantic_node ORDER BY id ASC')
      .all() as unknown as SemanticRow[];
    return this.hydrateRows(rows);
  }

  getRoots(opts: { limit?: number; after?: RootCursor } = {}): AciSemanticNode[] {
    const params: Array<string | number> = [];
    let where = '';
    if (opts.after) {
      where = ` AND (n.last_built_at < ? OR (n.last_built_at = ? AND n.id > ?))`;
      params.push(opts.after.last_built_at, opts.after.last_built_at, opts.after.id);
    }
    const limit = Math.max(1, opts.limit ?? 100);
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT n.* FROM semantic_node n
          WHERE NOT EXISTS (
            SELECT 1 FROM semantic_children e WHERE e.child_id = n.id
          )${where}
          ORDER BY n.last_built_at DESC, n.id ASC LIMIT ?`,
      )
      .all(...params) as unknown as SemanticRow[];
    return this.hydrateRows(rows);
  }

  /**
   * Direct children of one node, ordered like {@link getRoots}. This is the
   * per-node entry point lazy tree loading needs: before it existed, the only
   * ways in were "all roots" and "expand a whole subtree", so a frontend had
   * to materialize the entire forest to render one level.
 */
  getChildren(parentId: string, opts: { limit?: number; after?: RootCursor } = {}): AciSemanticNode[] {
    const params: Array<string | number> = [parentId];
    let where = '';
    if (opts.after) {
      where = ' AND (n.last_built_at < ? OR (n.last_built_at = ? AND n.id > ?))';
      params.push(opts.after.last_built_at, opts.after.last_built_at, opts.after.id);
    }
    const limit = Math.max(1, opts.limit ?? 100);
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT n.* FROM semantic_node n
           JOIN semantic_children e ON e.child_id = n.id
          WHERE e.parent_id = ?${where}
          ORDER BY n.last_built_at DESC, n.id ASC LIMIT ?`,
      )
      .all(...params) as unknown as SemanticRow[];
    return this.hydrateRows(rows);
  }

  /** Resolve specific semantic nodes by id in one batched query. */
  findByIds(ids: string[]): AciSemanticNode[] {
    return this.getMany(ids);
  }

  /** Case-insensitive substring search over `name` + `summary`. */
  search(query: string, limit = 100): AciSemanticNode[] {
    const needle = query.trim().toLowerCase();
    if (needle === '') return [];
    const escaped = `%${needle
      .replaceAll('\\', '\\\\')
      .replaceAll('%', '\\%')
      .replaceAll('_', '\\_')}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM semantic_node
          WHERE a5_lower(name) LIKE ? ESCAPE '\\' OR a5_lower(summary) LIKE ? ESCAPE '\\'
          ORDER BY last_built_at DESC, id ASC LIMIT ?`,
      )
      .all(escaped, escaped, Math.max(1, Math.floor(limit))) as unknown as SemanticRow[];
    return this.hydrateRows(rows);
  }

  /** Total direct children per node, for rendering expand affordances. */
  childCounts(parentIds: string[]): Map<string, number> {
    const out = new Map<string, number>();
    if (parentIds.length === 0) return out;
    for (let at = 0; at < parentIds.length; at += SEMANTIC_BATCH_SIZE) {
      const chunk = parentIds.slice(at, at + SEMANTIC_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT parent_id, COUNT(*) AS count FROM semantic_children
            WHERE parent_id IN (${placeholders})
            GROUP BY parent_id`,
        )
        .all(...chunk) as Array<{ parent_id: string; count: number | bigint }>;
      for (const row of rows) out.set(row.parent_id, Number(row.count));
    }
    return out;
  }

  getParent(childId: string): string | null {
    const row = this.db
      .prepare('SELECT parent_id FROM semantic_children WHERE child_id = ?')
      .get(childId) as { parent_id: string } | undefined;
    return row?.parent_id ?? null;
  }

  getSubtree(rootId: string, maxDepth?: number, maxNodes?: number): SemanticSubtree {
    if (!this.exists(rootId)) return { nodes: [], truncated: false };
    const limit = maxDepth == null ? Number.POSITIVE_INFINITY : Math.max(0, maxDepth);
    const nodeLimit = maxNodes == null ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(maxNodes));
    // Breadth-first by *level* so each level costs one batched fetch instead of
    // one `get()` (2 queries) per node. Within a level, ids keep
    // the order their parents contributed them, so output stays deterministic.
    let level = [rootId];
    const visited = new Set<string>([rootId]);
    const rows: AciSemanticNode[] = [];
    let depth = 0;
    let truncated = false;
    while (level.length > 0) {
      if (rows.length >= nodeLimit) {
        truncated = true;
        break;
      }
      // Bound the actual row/relationship reads, not only the returned array.
      const remaining = nodeLimit - rows.length;
      if (level.length > remaining) truncated = true;
      const nodes = this.getMany(level.slice(0, remaining));
      const next: string[] = [];
      for (const node of nodes) {
        if (rows.length >= nodeLimit) {
          truncated = true;
          break;
        }
        rows.push(node);
        if (depth >= limit) {
          if (node.children.length > 0) truncated = true;
          continue;
        }
        for (const child of node.children) {
          if (visited.has(child)) continue;
          visited.add(child);
          next.push(child);
        }
      }
      if (truncated) break;
      level = next;
      depth += 1;
    }
    return { nodes: rows, truncated };
  }

  /**
   * Read the semantic forest in deterministic root-first order, bounded by a
   * caller-provided node limit. The old `getFlatForest()` remains available to
   * internal maintenance paths that explicitly need an unbounded snapshot.
 */
  getForest(maxNodes?: number): SemanticSubtree {
    const nodeLimit = maxNodes == null
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(maxNodes));
    // Every root contributes at least one node, so a bounded forest only
    // needs maxNodes + 1 roots to determine whether more roots exist. Avoid
    // hydrating the entire forest just to return a small model-facing page.
    const finiteLimit = Number.isFinite(nodeLimit);
    const rootPage = this.getRoots({
      limit: finiteLimit
        ? nodeLimit + 1
        : Math.max(1, this.count()),
    });
    const rootsTruncated = finiteLimit && rootPage.length > nodeLimit;
    const roots = rootsTruncated ? rootPage.slice(0, nodeLimit) : rootPage;
    const rows: AciSemanticNode[] = [];
    const seen = new Set<string>();
    let truncated = rootsTruncated;
    for (const root of roots) {
      if (rows.length >= nodeLimit) {
        truncated = true;
        break;
      }
      const remaining = Number.isFinite(nodeLimit)
        ? nodeLimit - rows.length
        : undefined;
      const subtree = this.getSubtree(root.id, undefined, remaining);
      for (const node of subtree.nodes) {
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        rows.push(node);
        if (rows.length >= nodeLimit) break;
      }
      if (subtree.truncated) {
        truncated = true;
        break;
      }
    }
    return { nodes: rows, truncated };
  }

  upsert(node: AciSemanticNode): void {
    withTx(this.db, () => this.upsertInTx(node));
  }

  upsertInTx(n: AciSemanticNode): void {
      if (n.children.length > 0) {
        throw new Error('semantic upsert does not accept children; use setParent()');
      }
      this.db
        .prepare(
          `INSERT INTO semantic_node (id, name, summary, last_built_at, last_seen_seq)
           VALUES (@id, @name, @summary, @last_built_at, @last_seen_seq)
           ON CONFLICT(id) DO UPDATE SET
             name          = excluded.name,
             summary       = excluded.summary,
             last_built_at = excluded.last_built_at,
             last_seen_seq = excluded.last_seen_seq`,
        )
        .run({
          // Prefixed keys: node:sqlite binds bare keys only when explicitly
          // allowed (constructor default only since ~Node 22.18); prefixed
          // works across ≥22.13.
          '@id': n.id,
          '@name': n.name,
          '@summary': n.summary,
          '@last_built_at': n.last_built_at,
          '@last_seen_seq': n.last_seen_seq,
        });

      // Related-context remains node content. Hierarchy edges are exclusively
      // managed by setParent/unsetParent and are never replaced by upsert.
      this.db.prepare('DELETE FROM semantic_related_context WHERE semantic_id = ?').run(n.id);
      const insRel = this.db.prepare(
        `INSERT INTO semantic_related_context (semantic_id, context_id, relation_kind, dangling)
         VALUES (?, ?, ?, ?)`,
      );
      for (const ref of n.related_context) {
        insRel.run(n.id, ref.context_id, ref.relation_kind, ref.dangling ? 1 : 0);
      }
  }

  setParent(childId: string, parentId: string): void {
    withTx(this.db, () => this.setParentInTx(childId, parentId));
  }

  unsetParent(childId: string): void {
    withTx(this.db, () => this.unsetParentInTx(childId));
  }

  unsetParentInTx(childId: string): void {
    this.requireNode(childId, 'child');
    this.db.prepare('DELETE FROM semantic_children WHERE child_id = ?').run(childId);
  }

  /** Replace every semantic association for one context in a single tx. */
  replaceRelatedForContext(contextId: string, primarySemanticId: string, secondarySemanticIds: string[]): void {
    withTx(this.db, () => this.replaceRelatedForContextInTx(contextId, primarySemanticId, secondarySemanticIds));
  }

  replaceRelatedForContextInTx(
    contextId: string,
    primarySemanticId: string,
    secondarySemanticIds: string[],
  ): void {
    const secondary = [...new Set(secondarySemanticIds)];
    if (secondary.includes(primarySemanticId)) {
      throw new Error('primary semantic relation cannot also be secondary');
    }
    if (secondary.length > 2) throw new Error('a context may have at most two secondary semantic relations');
    for (const id of [primarySemanticId, ...secondary]) this.requireNode(id, 'semantic');
    this.db.prepare('DELETE FROM semantic_related_context WHERE context_id = ?').run(contextId);
    const insert = this.db.prepare(
      `INSERT INTO semantic_related_context (semantic_id, context_id, relation_kind, dangling)
       VALUES (?, ?, ?, 0)`,
    );
    insert.run(primarySemanticId, contextId, 'primary');
    for (const id of secondary) insert.run(id, contextId, 'secondary');
  }

  setParentInTx(childId: string, parentId: string): void {
    this.requireNode(childId, 'child');
    this.requireNode(parentId, 'parent');
    if (childId === parentId) throw new Error('semantic node cannot be its own parent');
    const descendants = this.descendantDepths(childId);
    if (descendants.has(parentId)) {
      throw new Error(`semantic parent change would create a cycle: ${parentId} is below ${childId}`);
    }
    this.db.prepare('DELETE FROM semantic_children WHERE child_id = ?').run(childId);
    this.db.prepare(
      'INSERT INTO semantic_children (parent_id, child_id) VALUES (?, ?)',
    ).run(parentId, childId);
  }

  delete(id: string): boolean {
    return withTx(this.db, () => this.deleteInTx(id));
  }

  deleteInTx(id: string): boolean {
    const info = this.db.prepare('DELETE FROM semantic_node WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  /**
   * Mark every related-context edge that points at a tombstoned context as
   * dangling. — Autodream calls this after handle_deletions.
 */
  markDanglingForTombstoned(): number {
    const info = this.db
      .prepare(
        `UPDATE semantic_related_context
            SET dangling = 1
          WHERE dangling = 0
            AND context_id IN (SELECT id FROM context_node WHERE tombstoned_at IS NOT NULL)`,
      )
      .run();
    return Number(info.changes);
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private hydrate(row: SemanticRow): AciSemanticNode {
    const refs = this.db
      .prepare(
        'SELECT * FROM semantic_related_context WHERE semantic_id = ? ORDER BY context_id',
      )
      .all(row.id) as unknown as RelatedRow[];
    const children = this.db
      .prepare(
        'SELECT * FROM semantic_children WHERE parent_id = ? ORDER BY child_id',
      )
      .all(row.id) as unknown as ChildRow[];
    return {
      id: row.id,
      name: row.name,
      summary: row.summary,
      related_context: refs.map<AciRelatedContextRef>((r) => ({
        context_id: r.context_id,
        relation_kind: r.relation_kind,
        ...(r.dangling ? { dangling: true } : {}),
      })),
      children: children.map((c) => c.child_id),
      last_built_at: row.last_built_at,
      last_seen_seq: row.last_seen_seq,
    };
  }

  /**
   * Batched counterpart to {@link hydrate}: two grouped queries for the whole
   * row set instead of two per row. `hydrate()` issued 2 queries per node, and
   * multi-row readers stacked that on top of their own fan-out — a page of 200
   * roots cost thousands of small queries.
 */
  private hydrateRows(rows: SemanticRow[]): AciSemanticNode[] {
    if (rows.length === 0) return [];
    const refsById = new Map<string, RelatedRow[]>();
    const childrenById = new Map<string, ChildRow[]>();
    const ids = rows.map((r) => r.id);
    for (let at = 0; at < ids.length; at += SEMANTIC_BATCH_SIZE) {
      const chunk = ids.slice(at, at + SEMANTIC_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const refs = this.db
        .prepare(
          `SELECT * FROM semantic_related_context
            WHERE semantic_id IN (${placeholders})
            ORDER BY context_id`,
        )
        .all(...chunk) as unknown as RelatedRow[];
      for (const ref of refs) {
        const arr = refsById.get(ref.semantic_id);
        if (arr) arr.push(ref);
        else refsById.set(ref.semantic_id, [ref]);
      }
      const children = this.db
        .prepare(
          `SELECT * FROM semantic_children
            WHERE parent_id IN (${placeholders})
            ORDER BY child_id`,
        )
        .all(...chunk) as unknown as ChildRow[];
      for (const child of children) {
        const arr = childrenById.get(child.parent_id);
        if (arr) arr.push(child);
        else childrenById.set(child.parent_id, [child]);
      }
    }
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      summary: row.summary,
      related_context: (refsById.get(row.id) ?? []).map<AciRelatedContextRef>((r) => ({
        context_id: r.context_id,
        relation_kind: r.relation_kind,
        ...(r.dangling ? { dangling: true } : {}),
      })),
      children: (childrenById.get(row.id) ?? []).map((c) => c.child_id),
      last_built_at: row.last_built_at,
      last_seen_seq: row.last_seen_seq,
    }));
  }

  private requireNode(id: string, role: string): void {
    const found = this.db.prepare('SELECT 1 AS ok FROM semantic_node WHERE id = ?').get(id);
    if (!found) throw new Error(`no such semantic ${role} node: ${id}`);
  }

  private descendantDepths(rootId: string): Map<string, number> {
    const out = new Map<string, number>([[rootId, 0]]);
    const queue = [rootId];
    while (queue.length > 0) {
      const parent = queue.shift()!;
      const depth = out.get(parent)!;
      const children = this.db
        .prepare('SELECT child_id FROM semantic_children WHERE parent_id = ? ORDER BY child_id')
        .all(parent) as Array<{ child_id: string }>;
      for (const { child_id } of children) {
        if (out.has(child_id)) continue;
        out.set(child_id, depth + 1);
        queue.push(child_id);
      }
    }
    return out;
  }

}
