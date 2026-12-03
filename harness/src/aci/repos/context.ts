// context_node + context_mentioned repository.
//
// Synchronous (node:sqlite DatabaseSync) — all callers are inside the main
// process and SQLite's single-writer lock already serializes contention.

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  AciContextNode,
  AciMention,
} from '@a5/sdk';
import { withTx } from '../db/connection.js';

interface ContextRow {
  id: string;
  path: string;
  source: string;
  summary: string | null;
  summary_updated_at: string | null;
  tombstoned_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MentionRow {
  context_id: string;
  time: string;
  session_id: string;
  session_topic: string | null;
}

export interface ContextCursor {
  updated_at: string;
  id: string;
}

export interface ContextPage {
  nodes: AciContextNode[];
  nextCursor?: ContextCursor;
}

/** Ids per batched `context_mentioned` lookup — stays under SQLite's bind cap. */
const MENTION_BATCH_SIZE = 400;

export class ContextRepo {
  constructor(private readonly db: DatabaseSync) {}

  // ── CRUD ────────────────────────────────────────────────────────────────

  get(id: string): AciContextNode | null {
    const row = this.db
      .prepare('SELECT * FROM context_node WHERE id = ?')
      .get(id) as ContextRow | undefined;
    if (!row) return null;
    const mentioned = this.listMentioned(id);
    return rowToNode(row, mentioned);
  }

  /** Bulk fetch — used by `_a5/aci/browse`. */
  list(opts: {
    source?: string;
    pathPrefix?: string;
    tombstoned?: 'only' | 'exclude' | 'any';
    limit?: number;
  } = {}): AciContextNode[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.source) {
      where.push('source = ?');
      params.push(opts.source);
    }
    if (opts.pathPrefix) {
      where.push("path LIKE ? ESCAPE '\\'");
      params.push(likePrefix(opts.pathPrefix));
    }
    const t = opts.tombstoned ?? 'exclude';
    if (t === 'only') where.push('tombstoned_at IS NOT NULL');
    if (t === 'exclude') where.push('tombstoned_at IS NULL');
    const sql =
      'SELECT * FROM context_node' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY updated_at DESC' +
      (opts.limit ? ' LIMIT ' + Math.max(1, opts.limit) : '');
    const rows = this.db.prepare(sql).all(...params) as unknown as ContextRow[];
    return this.hydrateRows(rows);
  }

  /**
   * Ids + paths of live rows for one source, without the per-row
   * `listMentioned()` fan-out that `list()` performs. Callers that only need to
   * re-evaluate paths (ingestion-ignore reconcile) would
   * otherwise pay one extra synchronous query per node on the daemon's thread.
 */
  listLivePathsBySource(source: string): Array<{ id: string; path: string }> {
    return this.db
      .prepare(
        'SELECT id, path FROM context_node WHERE source = ? AND tombstoned_at IS NULL ORDER BY id',
      )
      .all(source) as unknown as Array<{ id: string; path: string }>;
  }

  /**
   * Stable keyset page for frontend browsing. Context rows are ordered newest
   * first; `id` is the deterministic tie-breaker for equal timestamps.
 */
  listPage(opts: {
    source?: string;
    pathPrefix?: string;
    tombstoned?: 'only' | 'exclude' | 'any';
    cursor?: ContextCursor;
    limit: number;
    /**
     * Restrict to nodes Autodream has not classified yet — no
     * `semantic_related_context` row. The GUI's "Unorganized" bucket used to
     * be computed client-side by diffing the whole context list against the
     * whole semantic graph, which only worked because both were fully
     * materialized. Deciding it here is what lets the frontend
     * page it.
 */
    unorganized?: boolean;
    /** Case-insensitive substring over `path` + `summary`. */
    query?: string;
  }): ContextPage {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.source) {
      where.push('source = ?');
      params.push(opts.source);
    }
    if (opts.pathPrefix) {
      where.push("path LIKE ? ESCAPE '\\'");
      params.push(likePrefix(opts.pathPrefix));
    }
    const t = opts.tombstoned ?? 'exclude';
    if (t === 'only') where.push('tombstoned_at IS NOT NULL');
    if (t === 'exclude') where.push('tombstoned_at IS NULL');
    if (opts.unorganized) {
      where.push(
        'NOT EXISTS (SELECT 1 FROM semantic_related_context r WHERE r.context_id = context_node.id)',
      );
    }
    if (opts.query !== undefined && opts.query.trim() !== '') {
      where.push(
        "(a5_lower(path) LIKE ? ESCAPE '\\' OR a5_lower(COALESCE(summary, '')) LIKE ? ESCAPE '\\')",
      );
      const needle = likeContains(opts.query.trim().toLowerCase());
      params.push(needle, needle);
    }
    if (opts.cursor) {
      where.push('(updated_at < ? OR (updated_at = ? AND id > ?))');
      params.push(opts.cursor.updated_at, opts.cursor.updated_at, opts.cursor.id);
    }
    const limit = Math.max(1, Math.floor(opts.limit));
    const rows = this.db
      .prepare(
        'SELECT * FROM context_node' +
          (where.length ? ' WHERE ' + where.join(' AND ') : '') +
          ' ORDER BY updated_at DESC, id ASC LIMIT ?',
      )
      .all(...params, limit + 1) as unknown as ContextRow[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nodes = this.hydrateRows(pageRows);
    const last = pageRows.at(-1);
    return {
      nodes,
      ...(hasMore && last
        ? { nextCursor: { updated_at: last.updated_at, id: last.id } }
        : {}),
    };
  }

  /**
   * How many live context nodes Autodream has not classified yet. The count is
   * a product signal (is Autodream keeping up? did we ingest something we
   * shouldn't have?), so the GUI shows it even while the list itself stays
   * collapsed and paged.
 */
  /** Total live context nodes in the workspace. */
  countLive(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM context_node WHERE tombstoned_at IS NULL')
      .get() as { count: number | bigint } | undefined;
    return Number(row?.count ?? 0);
  }

  countUnorganized(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM context_node
          WHERE tombstoned_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM semantic_related_context r WHERE r.context_id = context_node.id
            )`,
      )
      .get() as { count: number | bigint } | undefined;
    return Number(row?.count ?? 0);
  }

  /**
   * Resolve specific nodes by id *or* path in one batched query.
   *
   * Inline `[aci:…]` references, Wiki citations and `a5://` deep links each
   * need one node by key, not the whole index. They previously scanned a fully
   * materialized list, which is why nothing could be paged.
 */
  findByKeys(keys: string[]): AciContextNode[] {
    if (keys.length === 0) return [];
    const rows: ContextRow[] = [];
    const seen = new Set<string>();
    for (let at = 0; at < keys.length; at += MENTION_BATCH_SIZE) {
      const chunk = keys.slice(at, at + MENTION_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const found = this.db
        .prepare(
          `SELECT * FROM context_node
            WHERE id IN (${placeholders}) OR path IN (${placeholders})`,
        )
        .all(...chunk, ...chunk) as unknown as ContextRow[];
      for (const row of found) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
    }
    return this.hydrateRows(rows);
  }

  listAfterCursor(opts: {
    cursor?: { updated_at: string; id: string };
    limit: number;
  }): AciContextNode[] {
    const { cursor } = opts;
    const safeLimit = Math.max(1, opts.limit);
    const rows = cursor
      ? this.db
          .prepare(
            `SELECT * FROM context_node
              WHERE tombstoned_at IS NULL
                AND (updated_at > ? OR (updated_at = ? AND id > ?))
              ORDER BY updated_at ASC, id ASC LIMIT ?`,
          )
          .all(cursor.updated_at, cursor.updated_at, cursor.id, safeLimit)
      : this.db
          .prepare(
            `SELECT * FROM context_node WHERE tombstoned_at IS NULL
              ORDER BY updated_at ASC, id ASC LIMIT ?`,
          )
          .all(safeLimit);
    return this.hydrateRows(rows as unknown as ContextRow[]);
  }

  /**
   * Count context nodes grouped by source. Backs the MOTD's "ACI sources"
   * dashboard. Uses `idx_context_source_path`. Defaults to
   * live nodes only (`tombstoned: 'exclude'`).
 */
  countBySource(opts: { tombstoned?: 'only' | 'exclude' | 'any' } = {}): Array<{
    source: string;
    count: number;
  }> {
    const where: string[] = [];
    const t = opts.tombstoned ?? 'exclude';
    if (t === 'only') where.push('tombstoned_at IS NOT NULL');
    if (t === 'exclude') where.push('tombstoned_at IS NULL');
    const sql =
      'SELECT source, COUNT(*) AS count FROM context_node' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' GROUP BY source ORDER BY count DESC';
    return this.db.prepare(sql).all() as Array<{ source: string; count: number }>;
  }

  /**
   * Insert or update. We do NOT delete `mentioned` here — that's an append
   * operation through {@link appendMentioned}. `mentioned` on the input node
   * is ignored to keep semantics tight.
 */
  upsert(node: Omit<AciContextNode, 'mentioned'>): void {
    this.db
      .prepare(
        // `summary_stale` column retired from the typed layer —
        // left in the DB schema (DEFAULT 0) but no longer read/written here.
        `INSERT INTO context_node
           (id, path, source, summary, summary_updated_at, tombstoned_at, created_at, updated_at)
         VALUES (@id, @path, @source, @summary, @summary_updated_at, @tombstoned_at, @created_at, @updated_at)
         ON CONFLICT(id) DO UPDATE SET
           path               = excluded.path,
           source             = excluded.source,
           summary            = excluded.summary,
           summary_updated_at = excluded.summary_updated_at,
           tombstoned_at      = excluded.tombstoned_at,
           updated_at         = excluded.updated_at`,
      )
      .run({
        // node:sqlite requires the named-parameter prefix in the JS keys unless
        // bare params are explicitly allowed (a constructor default only since
        // ~Node 22.18). Prefixed keys work on the whole supported range (≥22.13)
        '@id': node.id,
        '@path': node.path,
        '@source': node.source,
        '@summary': node.summary ?? null,
        '@summary_updated_at': summaryUpdatedAtForUpsert(node),
        '@tombstoned_at': node.tombstoned_at ?? null,
        '@created_at': node.created_at,
        '@updated_at': node.updated_at,
      });
  }

  /**
   * Apply only the fields that differ; mostly used by Diff Engine.
   *
   * When supplied, `expectedUpdatedAt` is included in the same SQL predicate
   * as the node id. That gives annotation callers an optimistic-concurrency
   * check without exposing a second revision column or a read/await/write race.
 */
  patch(
    id: string,
    fields: Partial<Omit<AciContextNode, 'id' | 'mentioned'>>,
    expectedUpdatedAt?: string,
  ): boolean {
    const sets: string[] = [];
    // Keys carry the `@` prefix: node:sqlite only binds bare keys when bare
    // params are explicitly allowed (a constructor default only since ~Node
    // 22.18); prefixed keys work across the whole ≥22.13 range.
    const params: Record<string, SQLInputValue> = { '@id': id };
    if (fields.path !== undefined) { sets.push('path = @path'); params['@path'] = fields.path; }
    if (fields.source !== undefined) { sets.push('source = @source'); params['@source'] = fields.source; }
    if ('summary' in fields) { sets.push('summary = @summary'); params['@summary'] = fields.summary ?? null; }
    if ('summary_updated_at' in fields) {
      sets.push('summary_updated_at = @summary_updated_at');
      params['@summary_updated_at'] = fields.summary_updated_at ?? null;
    } else if ('summary' in fields) {
      sets.push('summary_updated_at = @summary_updated_at');
      params['@summary_updated_at'] = fields.summary !== undefined
        ? fields.updated_at ?? new Date().toISOString()
        : null;
    }
    if ('tombstoned_at' in fields) {
      sets.push('tombstoned_at = @tombstoned_at');
      params['@tombstoned_at'] = fields.tombstoned_at ?? null;
    }
    if (fields.updated_at !== undefined) { sets.push('updated_at = @updated_at'); params['@updated_at'] = fields.updated_at; }
    if (sets.length === 0) return false;
    if (expectedUpdatedAt !== undefined) {
      params['@expected_updated_at'] = expectedUpdatedAt;
    }
    const where = expectedUpdatedAt === undefined
      ? 'WHERE id = @id'
      : 'WHERE id = @id AND updated_at = @expected_updated_at';
    const info = this.db
      .prepare(`UPDATE context_node SET ${sets.join(', ')} ${where}`)
      .run(params);
    return Number(info.changes) > 0;
  }

  delete(id: string): boolean {
    const info = this.db
      .prepare('DELETE FROM context_node WHERE id = ?')
      .run(id);
    return Number(info.changes) > 0;
  }

  exists(id: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS c FROM context_node WHERE id = ?')
      .get(id) as { c: number } | undefined;
    return row !== undefined;
  }

  // ── mentioned[] ─────────────────────────────────────────────────────────

  /**
   * For each given session id, the live (non-tombstoned) context node ids that
   * session has mentioned. One indexed query instead of `list()` + per-node
   * `listMentioned` (N+1); backs `main/list_running_sessions`.
   * Sessions with no live mentions are absent from the returned map.
 */
  mentionedNodeIdsBySessions(sessionIds: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (sessionIds.length === 0) return out;
    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT DISTINCT m.session_id, m.context_id
           FROM context_mentioned m
           JOIN context_node n ON n.id = m.context_id
          WHERE n.tombstoned_at IS NULL
            AND m.session_id IN (${placeholders})`,
      )
      .all(...sessionIds) as Array<{ session_id: string; context_id: string }>;
    for (const r of rows) {
      const arr = out.get(r.session_id);
      if (arr) arr.push(r.context_id);
      else out.set(r.session_id, [r.context_id]);
    }
    return out;
  }

  listMentioned(contextId: string): AciMention[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM context_mentioned WHERE context_id = ? ORDER BY time ASC',
      )
      .all(contextId) as unknown as MentionRow[];
    return latestMentionsBySession(rows.map((r) => ({
      time: r.time,
      session_id: r.session_id,
      ...(r.session_topic !== null ? { session_topic: r.session_topic } : {}),
    })));
  }

  /**
   * Rows → nodes with their mentions resolved in one batched query rather than
   * one per row.
 */
  private hydrateRows(rows: ContextRow[]): AciContextNode[] {
    if (rows.length === 0) return [];
    const mentions = this.listMentionedByContexts(rows.map((r) => r.id));
    return rows.map((r) => rowToNode(r, mentions.get(r.id) ?? []));
  }

  /**
   * Mentions for many context nodes in one query, in place of a
   * `listMentioned()` call per row. A 200-row browse page used to issue 200
   * extra synchronous queries on the daemon's thread. Context ids
   * with no mentions are absent from the returned map.
 */
  listMentionedByContexts(contextIds: string[]): Map<string, AciMention[]> {
    const out = new Map<string, AciMention[]>();
    if (contextIds.length === 0) return out;
    const grouped = new Map<string, AciMention[]>();
    // Chunked so an unbounded caller (`list()` has no hard page ceiling) can
    // never exceed SQLite's bound-parameter limit.
    for (let at = 0; at < contextIds.length; at += MENTION_BATCH_SIZE) {
      const chunk = contextIds.slice(at, at + MENTION_BATCH_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT * FROM context_mentioned
            WHERE context_id IN (${placeholders})
            ORDER BY time ASC`,
        )
        .all(...chunk) as unknown as MentionRow[];
      for (const r of rows) {
        const mention: AciMention = {
          time: r.time,
          session_id: r.session_id,
          ...(r.session_topic !== null ? { session_topic: r.session_topic } : {}),
        };
        const arr = grouped.get(r.context_id);
        if (arr) arr.push(mention);
        else grouped.set(r.context_id, [mention]);
      }
    }
    for (const [contextId, mentions] of grouped) {
      out.set(contextId, latestMentionsBySession(mentions));
    }
    return out;
  }

  /**
   * Record a single mention. For one context node, each session keeps only its
   * latest mention by `time`; older records for that session are removed.
 */
  appendMention(
    contextId: string,
    mention: AciMention,
  ): boolean {
    if (!this.exists(contextId)) return false;
    return withTx(this.db, () => {
      const latest = this.db
        .prepare(
          `SELECT * FROM context_mentioned
           WHERE context_id = ? AND session_id = ?
           ORDER BY time DESC
           LIMIT 1`,
        )
        .get(contextId, mention.session_id) as MentionRow | undefined;

      if (latest && latest.time > mention.time) {
        const deleted = this.db
          .prepare(
            `DELETE FROM context_mentioned
             WHERE context_id = ? AND session_id = ? AND time <> ?`,
          )
          .run(contextId, mention.session_id, latest.time);
        return Number(deleted.changes) > 0;
      }

      const deleted = this.db
        .prepare('DELETE FROM context_mentioned WHERE context_id = ? AND session_id = ?')
        .run(contextId, mention.session_id);
      const inserted = this.db
        .prepare(
          `INSERT INTO context_mentioned
             (context_id, time, session_id, session_topic)
           VALUES (?, ?, ?, ?)`,
        )
        .run(
          contextId,
          mention.time,
          mention.session_id,
          mention.session_topic ?? null,
        );
      return Number(deleted.changes) > 0 || Number(inserted.changes) > 0;
    });
  }

  /** Replace the full mentioned list — used by Autodream trim (Phase 7). */
  replaceMentioned(contextId: string, mentions: AciMention[]): void {
    withTx(this.db, () => {
      this.db.prepare('DELETE FROM context_mentioned WHERE context_id = ?').run(contextId);
      const ins = this.db.prepare(
        `INSERT INTO context_mentioned (context_id, time, session_id, session_topic)
         VALUES (?, ?, ?, ?)`,
      );
      for (const m of latestMentionsBySession(mentions)) {
        ins.run(contextId, m.time, m.session_id, m.session_topic ?? null);
      }
    });
  }
}

/** Build a SQLite LIKE pattern for a literal path prefix. */
function likePrefix(prefix: string): string {
  return `${escapeLike(prefix)}%`;
}

function likeContains(needle: string): string {
  return `%${escapeLike(needle)}%`;
}

function escapeLike(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_');
}

function rowToNode(row: ContextRow, mentioned: AciMention[]): AciContextNode {
  return {
    id: row.id,
    path: row.path,
    source: row.source,
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(row.summary_updated_at !== null ? { summary_updated_at: row.summary_updated_at } : {}),
    ...(row.tombstoned_at !== null ? { tombstoned_at: row.tombstoned_at } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
    mentioned,
  };
}

function summaryUpdatedAtForUpsert(
  node: Omit<AciContextNode, 'mentioned'>,
): string | null {
  if (node.summary_updated_at !== undefined) return node.summary_updated_at;
  if (node.summary !== undefined && node.summary.trim() !== '') {
    return node.updated_at;
  }
  return null;
}

function latestMentionsBySession(mentions: AciMention[]): AciMention[] {
  const bySession = new Map<string, AciMention>();
  for (const mention of mentions) {
    const prev = bySession.get(mention.session_id);
    if (!prev || prev.time <= mention.time) {
      bySession.set(mention.session_id, mention);
    }
  }
  return [...bySession.values()].sort((a, b) => (
    a.time.localeCompare(b.time) || a.session_id.localeCompare(b.session_id)
  ));
}
