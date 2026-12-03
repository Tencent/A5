// ACI SQLite connection per workspace.
//
// One Database handle per workspace, owned by the main process. `openAciDb`
// is idempotent — calling it twice with the same path returns the same handle.
// Schema is applied via `CREATE TABLE IF NOT EXISTS …` in `schema.sql`; future
// changes will use the `meta` table's `schema_version` row plus a migrations
// directory.

import * as path from 'node:path';
import * as fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const ACI_SCHEMA_VERSION = '0053-v1';

/**
 * Run `fn` inside a single SQLite transaction. `node:sqlite` has no
 * `db.transaction()` helper (unlike better-sqlite3), so this is the canonical
 * BEGIN/COMMIT/ROLLBACK wrapper for the repos. All ACI transactions are flat
 * (no nesting), so a top-level BEGIN/COMMIT is equivalent to better-sqlite3's
 * SAVEPOINT-on-nesting behavior.
 */
function runTx<T>(db: DatabaseSync, begin: 'BEGIN' | 'BEGIN IMMEDIATE', fn: () => T): T {
  db.exec(begin);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function withTx<T>(db: DatabaseSync, fn: () => T): T {
  return runTx(db, 'BEGIN', fn);
}

/**
 * Acquire SQLite's write reservation before reading mutable coordination
 * state. This closes read-then-write races across independent connections:
 * a competing writer cannot inspect the same lease generation and then
 * overwrite the first holder after it commits.
 */
export function withImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  return runTx(db, 'BEGIN IMMEDIATE', fn);
}

export function aciDbPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.a5', 'aci', 'aci.db');
}

// Schema kept inline so the published dist doesn't need an.sql sidecar.
// Source-of-truth copy also lives in `schema.sql` next to this file for grep /
// editor support; they MUST stay in sync (a future migrations runner will
// codify drift checks).
const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_node (
  id             TEXT PRIMARY KEY,
  path           TEXT NOT NULL,
  source         TEXT NOT NULL,
  summary        TEXT,
  summary_stale  INTEGER NOT NULL DEFAULT 0,   -- Retired; column kept (unused), staleness derived
  summary_updated_at TEXT,
  tombstoned_at  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_source_path ON context_node(source, path);
CREATE INDEX IF NOT EXISTS idx_context_path ON context_node(path);
CREATE INDEX IF NOT EXISTS idx_context_updated_cursor ON context_node(updated_at, id);
CREATE INDEX IF NOT EXISTS idx_context_tombstone   ON context_node(tombstoned_at) WHERE tombstoned_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS context_mentioned (
  context_id    TEXT NOT NULL,
  time          TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  session_topic TEXT,
  PRIMARY KEY (context_id, time, session_id),
  FOREIGN KEY (context_id) REFERENCES context_node(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mentioned_session  ON context_mentioned(session_id);
CREATE INDEX IF NOT EXISTS idx_mentioned_time     ON context_mentioned(time);

CREATE TABLE IF NOT EXISTS semantic_node (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  summary       TEXT NOT NULL,
  last_built_at TEXT NOT NULL,
  last_seen_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_semantic_built_cursor ON semantic_node(last_built_at, id);

CREATE TABLE IF NOT EXISTS semantic_related_context (
  semantic_id TEXT    NOT NULL,
  context_id  TEXT    NOT NULL,
  relation_kind TEXT  NOT NULL CHECK (relation_kind IN ('primary', 'secondary')),
  dangling    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (semantic_id, context_id),
  FOREIGN KEY (semantic_id) REFERENCES semantic_node(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_semantic_related_primary
  ON semantic_related_context(context_id) WHERE relation_kind = 'primary';
CREATE INDEX IF NOT EXISTS idx_semantic_related_context
  ON semantic_related_context(context_id);

CREATE TABLE IF NOT EXISTS semantic_children (
  parent_id TEXT NOT NULL,
  child_id  TEXT NOT NULL,
  PRIMARY KEY (parent_id, child_id),
  UNIQUE (child_id),
  CHECK (parent_id <> child_id),
  FOREIGN KEY (parent_id) REFERENCES semantic_node(id) ON DELETE CASCADE,
  FOREIGN KEY (child_id)  REFERENCES semantic_node(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS semantic_build_generation (
  singleton                 INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation_id             TEXT NOT NULL UNIQUE,
  phase                     TEXT NOT NULL CHECK (phase IN ('building', 'validating', 'resolving_conflict', 'publishing', 'interrupted')),
  reason                    TEXT NOT NULL CHECK (reason IN ('initial', 'dirty', 'periodic', 'manual')),
  feedback                  TEXT,
  base_context_generation   INTEGER NOT NULL,
  base_semantic_generation  INTEGER NOT NULL,
  context_count             INTEGER NOT NULL,
  candidate_dir             TEXT NOT NULL,
  agent_run_id              TEXT,
  started_at                TEXT NOT NULL,
  updated_at                TEXT NOT NULL,
  last_error                TEXT
);

CREATE TABLE IF NOT EXISTS semantic_build_manifest (
  generation_id TEXT NOT NULL,
  context_id    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (generation_id, context_id),
  FOREIGN KEY (generation_id) REFERENCES semantic_build_generation(generation_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS proposal_source_outbox (
  delivery_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id            TEXT NOT NULL,
  before_exists      INTEGER NOT NULL CHECK (before_exists IN (0, 1)),
  before_revision    TEXT,
  after_exists       INTEGER NOT NULL CHECK (after_exists IN (0, 1)),
  after_revision     TEXT,
  created_at         TEXT NOT NULL
);
`;

export function openAciDb(workspaceRoot: string): DatabaseSync {
  const file = aciDbPath(workspaceRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // SQLite's built-in lower() only folds ASCII; queries use JS lowercase.
  // Apply the same Unicode conversion to stored text without loading all rows.
  db.function('a5_lower', { deterministic: true }, (value) =>
    value === null ? null : String(value).toLowerCase());
  // `WAL` lets the long-lived daemon hold a write connection while readers
  // (e.g. the `aci` CLI, see §6.7) take separate read connections without
  // blocking. The schema also sets WAL but PRAGMA-in-DDL is per-connection
  // for some PRAGMAs; setting here is the canonical place.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  const version = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  if (!version) {
    db.exec(SCHEMA_SQL);
    ensureContextNodeColumns(db);
    initializeSemanticGenerations(db);
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
      .run('schema_version', ACI_SCHEMA_VERSION);
  } else if (version.value === '0010-v1') {
    ensureContextNodeColumns(db);
    migrate0010To0034(db);
    migrate0034V2To0041(db);
    migrate0041To0053(db);
  } else if (version.value === '0034-v1') {
    migrate0034V1ToV2(db);
    migrate0034V2To0041(db);
    migrate0041To0053(db);
  } else if (version.value === '0034-v2') {
    migrate0034V2To0041(db);
    migrate0041To0053(db);
  } else if (version.value === '0041-v1') {
    migrate0041To0053(db);
  } else if (version.value === ACI_SCHEMA_VERSION) {
    db.exec(SCHEMA_SQL);
    ensureContextNodeColumns(db);
    initializeSemanticGenerations(db);
  } else {
    db.close();
    throw new Error(
      `unsupported ACI schema version '${version.value}', expected 0010-v1, 0034-v1, 0034-v2, 0041-v1, or ${ACI_SCHEMA_VERSION}`,
    );
  }

  // Legacy upgrade paths do not replay SCHEMA_SQL. Install this additive index
  // after migration too, so their first browse never scans every relation.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_semantic_related_context
    ON semantic_related_context(context_id);
    CREATE INDEX IF NOT EXISTS idx_context_path ON context_node(path)`);
  return db;
}

function migrate0034V2To0041(db: DatabaseSync): void {
  withTx(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS proposal_source_outbox (
        delivery_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id            TEXT NOT NULL,
        before_exists      INTEGER NOT NULL CHECK (before_exists IN (0, 1)),
        before_revision    TEXT,
        after_exists       INTEGER NOT NULL CHECK (after_exists IN (0, 1)),
        after_revision     TEXT,
        created_at         TEXT NOT NULL
      );
    `);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
      .run('0041-v1');
  });
}

function migrate0041To0053(db: DatabaseSync): void {
  withTx(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS semantic_build_generation (
        singleton                 INTEGER PRIMARY KEY CHECK (singleton = 1),
        generation_id             TEXT NOT NULL UNIQUE,
        phase                     TEXT NOT NULL CHECK (phase IN ('building', 'validating', 'resolving_conflict', 'publishing', 'interrupted')),
        reason                    TEXT NOT NULL CHECK (reason IN ('initial', 'dirty', 'periodic', 'manual')),
        feedback                  TEXT,
        base_context_generation   INTEGER NOT NULL,
        base_semantic_generation  INTEGER NOT NULL,
        context_count             INTEGER NOT NULL,
        candidate_dir             TEXT NOT NULL,
        agent_run_id              TEXT,
        started_at                TEXT NOT NULL,
        updated_at                TEXT NOT NULL,
        last_error                TEXT
      );
      CREATE TABLE IF NOT EXISTS semantic_build_manifest (
        generation_id TEXT NOT NULL,
        context_id    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (generation_id, context_id),
        FOREIGN KEY (generation_id) REFERENCES semantic_build_generation(generation_id) ON DELETE CASCADE
      );
      DROP TABLE IF EXISTS semantic_operation_receipt;
      DROP TABLE IF EXISTS semantic_structure_lease;
    `);
    initializeSemanticGenerations(db);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
      .run(ACI_SCHEMA_VERSION);
  });
}

function initializeSemanticGenerations(db: DatabaseSync): void {
  const contextCount = Number((db.prepare(
    'SELECT COUNT(*) AS count FROM context_node WHERE tombstoned_at IS NULL',
  ).get() as { count: number | bigint }).count);
  const semanticCount = Number((db.prepare(
    'SELECT COUNT(*) AS count FROM semantic_node',
  ).get() as { count: number | bigint }).count);
  const coveredCount = Number((db.prepare(
    `SELECT COUNT(DISTINCT context_id) AS count
       FROM semantic_related_context
      WHERE relation_kind = 'primary'
        AND context_id IN (SELECT id FROM context_node WHERE tombstoned_at IS NULL)`,
  ).get() as { count: number | bigint }).count);
  const values: Array<[string, string]> = [
    ['context_generation', contextCount === 0 ? '0' : '1'],
    ['semantic_generation', semanticCount === 0 ? '0' : '1'],
    ['semantic_covered_context_generation', contextCount === coveredCount ? (contextCount === 0 ? '0' : '1') : '0'],
  ];
  const insert = db.prepare(
    'INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)',
  );
  for (const [key, value] of values) insert.run(key, value);
}

function migrate0010To0034(db: DatabaseSync): void {
  withTx(db, () => {
    assertLegacySemanticEdgesValid(db);
    db.exec(`
      ALTER TABLE semantic_children RENAME TO semantic_children_0010;
      CREATE TABLE semantic_children (
        parent_id TEXT NOT NULL,
        child_id  TEXT NOT NULL,
        PRIMARY KEY (parent_id, child_id),
        UNIQUE (child_id),
        CHECK (parent_id <> child_id),
        FOREIGN KEY (parent_id) REFERENCES semantic_node(id) ON DELETE CASCADE,
        FOREIGN KEY (child_id)  REFERENCES semantic_node(id) ON DELETE CASCADE
      );
      INSERT INTO semantic_children (parent_id, child_id)
        SELECT parent_id, child_id FROM semantic_children_0010;
      DROP TABLE semantic_children_0010;
      CREATE INDEX IF NOT EXISTS idx_context_updated_cursor
        ON context_node(updated_at, id);
      DROP INDEX IF EXISTS idx_context_updated_at;
      CREATE TABLE semantic_structure_lease (
        singleton     INTEGER PRIMARY KEY CHECK (singleton = 1),
        owner         TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        expires_at    TEXT NOT NULL
      );
      CREATE TABLE semantic_operation_receipt (
        operation_id  TEXT PRIMARY KEY,
        scope_id      TEXT NOT NULL,
        owner         TEXT NOT NULL,
        fencing_token INTEGER,
        applied_at    TEXT NOT NULL,
        result_json   TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_semantic_receipt_scope
        ON semantic_operation_receipt(scope_id, applied_at);
    `);
    migrateRelatedContextRolesInTx(db);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
      .run('0034-v2');
  });
}

function migrate0034V1ToV2(db: DatabaseSync): void {
  withTx(db, () => {
    migrateRelatedContextRolesInTx(db);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'")
      .run('0034-v2');
  });
}

function migrateRelatedContextRolesInTx(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE semantic_related_context RENAME TO semantic_related_context_0034_v1;
    CREATE TABLE semantic_related_context (
      semantic_id TEXT    NOT NULL,
      context_id  TEXT    NOT NULL,
      relation_kind TEXT  NOT NULL CHECK (relation_kind IN ('primary', 'secondary')),
      dangling    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (semantic_id, context_id),
      FOREIGN KEY (semantic_id) REFERENCES semantic_node(id) ON DELETE CASCADE
    );
    WITH RECURSIVE depths(id, depth) AS (
      SELECT n.id, 0 FROM semantic_node n
       WHERE NOT EXISTS (SELECT 1 FROM semantic_children e WHERE e.child_id = n.id)
      UNION ALL
      SELECT e.child_id, depths.depth + 1
        FROM depths JOIN semantic_children e ON e.parent_id = depths.id
    ), ranked AS (
      SELECT r.semantic_id, r.context_id, r.dangling,
             ROW_NUMBER() OVER (
               PARTITION BY r.context_id
               ORDER BY r.dangling ASC, COALESCE(d.depth, 0) DESC, r.semantic_id ASC
             ) AS relation_rank
        FROM semantic_related_context_0034_v1 r
        LEFT JOIN depths d ON d.id = r.semantic_id
    )
    INSERT INTO semantic_related_context (semantic_id, context_id, relation_kind, dangling)
      SELECT semantic_id, context_id,
             CASE WHEN relation_rank = 1 THEN 'primary' ELSE 'secondary' END,
             dangling
        FROM ranked;
    DROP TABLE semantic_related_context_0034_v1;
    CREATE UNIQUE INDEX idx_semantic_related_primary
      ON semantic_related_context(context_id) WHERE relation_kind = 'primary';
  `);
}

function assertLegacySemanticEdgesValid(db: DatabaseSync): void {
  const selfLoop = db
    .prepare('SELECT parent_id, child_id FROM semantic_children WHERE parent_id = child_id LIMIT 1')
    .get() as { parent_id: string; child_id: string } | undefined;
  if (selfLoop) {
    throw new Error(`ACI semantic migration rejected self-loop ${selfLoop.parent_id} -> ${selfLoop.child_id}`);
  }
  const multiParent = db
    .prepare(
      `SELECT child_id, GROUP_CONCAT(parent_id) AS parents
         FROM semantic_children GROUP BY child_id HAVING COUNT(*) > 1 LIMIT 1`,
    )
    .get() as { child_id: string; parents: string } | undefined;
  if (multiParent) {
    throw new Error(`ACI semantic migration rejected multiple parents for ${multiParent.child_id}: ${multiParent.parents}`);
  }
  const dangling = db
    .prepare(
      `SELECT e.parent_id, e.child_id
         FROM semantic_children e
         LEFT JOIN semantic_node p ON p.id = e.parent_id
         LEFT JOIN semantic_node c ON c.id = e.child_id
        WHERE p.id IS NULL OR c.id IS NULL LIMIT 1`,
    )
    .get() as { parent_id: string; child_id: string } | undefined;
  if (dangling) {
    throw new Error(`ACI semantic migration rejected dangling edge ${dangling.parent_id} -> ${dangling.child_id}`);
  }
  const cycle = db
    .prepare(
      `WITH RECURSIVE reach(start_id, node_id) AS (
         SELECT parent_id, child_id FROM semantic_children
         UNION
         SELECT reach.start_id, edge.child_id
           FROM reach JOIN semantic_children edge ON edge.parent_id = reach.node_id
       )
       SELECT start_id, node_id FROM reach WHERE start_id = node_id LIMIT 1`,
    )
    .get() as { start_id: string; node_id: string } | undefined;
  if (cycle) {
    throw new Error(`ACI semantic migration rejected cycle containing ${cycle.start_id}`);
  }
}

function ensureContextNodeColumns(db: DatabaseSync): void {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(context_node)')
      .all()
      .map((row) => String((row as { name: unknown }).name)),
  );
  if (!columns.has('summary_updated_at')) {
    db.exec('ALTER TABLE context_node ADD COLUMN summary_updated_at TEXT');
  }
}
