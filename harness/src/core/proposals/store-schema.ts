// Entity bodies preserve the existing public encoding; indexed
// columns and foreign keys support bounded mutations without snapshot scans.
export const PROPOSAL_SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL CHECK(value>=0));
CREATE TABLE sources (
 id TEXT PRIMARY KEY, source_key TEXT NOT NULL, generation INTEGER NOT NULL,
 active INTEGER NOT NULL, plugin_id TEXT NOT NULL, data TEXT NOT NULL,
 UNIQUE(source_key,generation));
CREATE UNIQUE INDEX active_source ON sources(source_key) WHERE active=1;
CREATE INDEX plugin_sources ON sources(plugin_id,active,id);
CREATE TABLE epochs (
 id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('open','sealing','published')),
 data TEXT NOT NULL);
CREATE UNIQUE INDEX one_open_epoch ON epochs(state) WHERE state='open';
CREATE UNIQUE INDEX one_sealing_epoch ON epochs(state) WHERE state='sealing';
CREATE TABLE epoch_nodes (
 epoch_id TEXT NOT NULL REFERENCES epochs(id), id TEXT NOT NULL,
 effective INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(epoch_id,id));
CREATE INDEX effective_nodes ON epoch_nodes(epoch_id,effective,id);
CREATE TABLE evidence (
 id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, source_id TEXT NOT NULL REFERENCES sources(id),
 idem TEXT NOT NULL, payload_hash TEXT NOT NULL, signal TEXT NOT NULL,
 pending INTEGER NOT NULL CHECK(pending IN (0,1)), contributing INTEGER NOT NULL,
 ingested_at TEXT NOT NULL, epoch_id TEXT REFERENCES epochs(id),
 data TEXT NOT NULL, bytes INTEGER NOT NULL, UNIQUE(source_id,idem));
CREATE INDEX pending_evidence ON evidence(signal,seq) WHERE pending=1;
CREATE INDEX oldest_evidence ON evidence(ingested_at,seq) WHERE pending=1 AND contributing=1;
CREATE TABLE derivations (
 evidence_id TEXT NOT NULL REFERENCES evidence(id) DEFERRABLE INITIALLY DEFERRED,
 parent_id TEXT NOT NULL REFERENCES evidence(id) DEFERRABLE INITIALLY DEFERRED,
 PRIMARY KEY(evidence_id,parent_id), CHECK(evidence_id<>parent_id));
CREATE TABLE analyses (
 id TEXT PRIMARY KEY, status TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
 claimed_at TEXT NOT NULL, data TEXT NOT NULL, bytes INTEGER NOT NULL);
CREATE UNIQUE INDEX one_active_analysis ON analyses((1)) WHERE status<>'succeeded';
CREATE TABLE assignments (
 evidence_id TEXT PRIMARY KEY REFERENCES evidence(id) DEFERRABLE INITIALLY DEFERRED,
 analysis_id TEXT NOT NULL REFERENCES analyses(id) DEFERRABLE INITIALLY DEFERRED,
 consumed_at TEXT, ordinal INTEGER NOT NULL);
CREATE INDEX analysis_evidence ON assignments(analysis_id,ordinal);
CREATE TABLE items (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('proposal','notification')),
 status TEXT NOT NULL CHECK(status IN ('inbox','accepted','rejected','dismissed')),
 created_at TEXT NOT NULL, fingerprint TEXT, resolved_at TEXT,
 legacy INTEGER NOT NULL CHECK(legacy IN (0,1)),
 analysis_id TEXT REFERENCES analyses(id) DEFERRABLE INITIALLY DEFERRED,
 expires_at TEXT, mutation_seq INTEGER, data TEXT NOT NULL, bytes INTEGER NOT NULL,
 public_hash TEXT NOT NULL, search_text TEXT NOT NULL);
CREATE UNIQUE INDEX item_mutation ON items(mutation_seq) WHERE mutation_seq IS NOT NULL;
CREATE INDEX inbox_order ON items(status,created_at DESC,id ASC);
CREATE INDEX history_order ON items(kind,created_at DESC,id ASC);
CREATE INDEX history_scan ON items(kind,id);
CREATE INDEX inbox_kind_order ON items(status,kind,created_at DESC,id ASC);
CREATE INDEX intent_history ON items(fingerprint,status,resolved_at DESC,id);
CREATE INDEX item_expiry ON items(expires_at,id) WHERE status='inbox' AND legacy=0 AND kind='proposal';
CREATE TABLE item_evidence (
 item_id TEXT NOT NULL REFERENCES items(id) DEFERRABLE INITIALLY DEFERRED,
 evidence_id TEXT NOT NULL REFERENCES evidence(id) DEFERRABLE INITIALLY DEFERRED,
 PRIMARY KEY(item_id,evidence_id));
CREATE TABLE commands (
 id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL,
 target_item_id TEXT REFERENCES items(id) DEFERRABLE INITIALLY DEFERRED,
 request_id TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, busy INTEGER NOT NULL,
 recoverable INTEGER NOT NULL, data TEXT NOT NULL, bytes INTEGER NOT NULL,
 UNIQUE(proposal_id,request_id));
CREATE UNIQUE INDEX busy_proposal ON commands(proposal_id) WHERE busy=1;
CREATE INDEX recoverable_commands ON commands(recoverable,id);
CREATE TABLE migration_input (collection TEXT NOT NULL, ordinal INTEGER NOT NULL, data TEXT NOT NULL,
 PRIMARY KEY(collection,ordinal));
CREATE TABLE legacy_inputs (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
PRAGMA user_version = 2;
`;
