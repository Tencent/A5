-- ACI SQLite schema, including extension fields.
--
-- One database file per workspace: <workspace>/.a5/aci/aci.db
--
-- All writes go through repos in the main process; SQLite's own single-
-- writer guarantee plus our serialized IPC dispatch eliminate races.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- context (physics) — one node per source entity.
CREATE TABLE IF NOT EXISTS context_node (
  id             TEXT PRIMARY KEY,
  path           TEXT NOT NULL,
  source         TEXT NOT NULL,
  summary        TEXT,
  summary_stale  INTEGER NOT NULL DEFAULT 0,   -- Retired; column kept (unused), staleness derived
  summary_updated_at TEXT,
  tombstoned_at  TEXT,                          -- Autodream soft-delete
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_context_source_path ON context_node(source, path);
CREATE INDEX IF NOT EXISTS idx_context_path ON context_node(path);
CREATE INDEX IF NOT EXISTS idx_context_updated_cursor ON context_node(updated_at, id);
CREATE INDEX IF NOT EXISTS idx_context_tombstone   ON context_node(tombstoned_at) WHERE tombstoned_at IS NOT NULL;

-- mentioned[] is append-heavy; lift out of context_node to keep that hot row narrow.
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

-- semantic — topic-level aggregates over context nodes.
CREATE TABLE IF NOT EXISTS semantic_node (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  summary       TEXT NOT NULL,
  last_built_at TEXT NOT NULL,
  last_seen_seq INTEGER NOT NULL
);

-- `getRoots()` pages on (last_built_at DESC, id ASC); without this the browse
-- keyset cursor sorts the whole table per page.
CREATE INDEX IF NOT EXISTS idx_semantic_built_cursor ON semantic_node(last_built_at, id);

CREATE TABLE IF NOT EXISTS semantic_related_context (
  semantic_id TEXT    NOT NULL,
  context_id  TEXT    NOT NULL,
  relation_kind TEXT  NOT NULL CHECK (relation_kind IN ('primary', 'secondary')),
  dangling    INTEGER NOT NULL DEFAULT 0,  -- Referenced context was tombstoned/deleted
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

-- At most one isolated semantic build generation per workspace.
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

-- Source-local durable handoff. Rows are deleted only after the
-- ProposalStore cursor has durably acknowledged them.
CREATE TABLE IF NOT EXISTS proposal_source_outbox (
  delivery_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id            TEXT NOT NULL,
  before_exists      INTEGER NOT NULL CHECK (before_exists IN (0, 1)),
  before_revision    TEXT,
  after_exists       INTEGER NOT NULL CHECK (after_exists IN (0, 1)),
  after_revision     TEXT,
  created_at         TEXT NOT NULL
);
