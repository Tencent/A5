import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import type {
  PreparedSemanticBuild,
  PublishSemanticBuildResult,
  SemanticBuildIssue,
  SemanticBuildPhase,
  SemanticBuildProbe,
  SemanticBuildReason,
  SemanticBuildStatusView,
  SemanticDbResult,
} from '@a5/sdk';
import { withImmediateTx, withTx } from './db/connection.js';
import { MetaRepo } from './repos/meta.js';
import { renderSemanticBuildIssueMessage } from '../prompts.js';

const CONTEXT_GENERATION = 'context_generation';
const SEMANTIC_GENERATION = 'semantic_generation';
const COVERED_CONTEXT_GENERATION = 'semantic_covered_context_generation';
const LAST_PUBLISHED_AT = 'semantic_last_published_at';
const LAST_FULL_REVIEW_AT = 'semantic_last_full_review_at';
const MAX_RESULT_BYTES = 256 * 1024;

interface BuildRow {
  generation_id: string;
  phase: SemanticBuildPhase;
  reason: SemanticBuildReason;
  base_context_generation: number;
  base_semantic_generation: number;
  context_count: number;
  candidate_dir: string;
  agent_run_id: string | null;
  started_at: string;
  updated_at: string;
  last_error: string | null;
}

interface CanonicalNode {
  id: string;
  name: string;
  summary: string;
  last_built_at: string;
  last_seen_seq: number;
}

interface CanonicalEdge {
  parent_id: string;
  child_id: string;
}

interface CanonicalRelation {
  semantic_id: string;
  context_id: string;
  relation_kind: 'primary' | 'secondary';
  dangling: number;
}

interface CanonicalForest {
  nodes: CanonicalNode[];
  edges: CanonicalEdge[];
  relations: CanonicalRelation[];
}

interface ValidationResult {
  issues: SemanticBuildIssue[];
  forest?: CanonicalForest;
}

export class SemanticBuildService {
  private sqlQueue: Promise<void> = Promise.resolve();
  private candidateConnection: {
    generationId: string;
    db: DatabaseSync;
    currentAttached: boolean;
  } | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly meta: MetaRepo,
  ) {}

  bumpContextGenerationInTx(): number {
    return this.bumpGeneration(CONTEXT_GENERATION);
  }

  bumpSemanticGenerationInTx(): number {
    return this.bumpGeneration(SEMANTIC_GENERATION);
  }

  probe(): SemanticBuildProbe {
    const active = this.active();
    const result: SemanticBuildProbe = {
      context_generation: this.generation(CONTEXT_GENERATION),
      semantic_generation: this.generation(SEMANTIC_GENERATION),
      covered_context_generation: this.generation(COVERED_CONTEXT_GENERATION),
      context_count: this.count(
        'SELECT COUNT(*) AS count FROM context_node WHERE tombstoned_at IS NULL',
      ),
      semantic_node_count: this.count('SELECT COUNT(*) AS count FROM semantic_node'),
      ...(this.meta.get(LAST_PUBLISHED_AT)
        ? { last_published_at: this.meta.get(LAST_PUBLISHED_AT)! }
        : {}),
      ...(this.meta.get(LAST_FULL_REVIEW_AT)
        ? { last_full_review_at: this.meta.get(LAST_FULL_REVIEW_AT)! }
        : {}),
    };
    if (active) {
      result.active = {
        generation_id: active.generation_id,
        phase: active.phase,
        reason: active.reason,
        started_at: active.started_at,
        context_count: active.context_count,
        candidate_available: this.candidateAvailable(active),
        ...(active.agent_run_id ? { agent_run_id: active.agent_run_id } : {}),
        ...(active.last_error ? { last_error: active.last_error } : {}),
      };
    }
    return result;
  }

  status(): SemanticBuildStatusView {
    const probe = this.probe();
    if (!probe.active) {
      return {
        state: 'idle',
        ...(probe.last_published_at ? { last_published_at: probe.last_published_at } : {}),
        ...(probe.last_full_review_at ? { last_full_review_at: probe.last_full_review_at } : {}),
      };
    }
    const active = probe.active;
    const state = active.phase === 'interrupted'
      ? 'interrupted' as const
      : active.phase === 'validating'
        ? 'validating' as const
        : active.phase === 'publishing'
          ? 'publishing' as const
          : 'building' as const;
    return {
      state,
      generation_id: active.generation_id,
      started_at: active.started_at,
      context_count: active.context_count,
      reason: active.reason,
      ...(state === 'interrupted' && active.last_error
        ? { last_error: active.last_error }
        : {}),
    };
  }

  /** Idempotently import the one legacy clock owned by the ACI database. */
  migrateLegacyState(input: { last_full_review_at?: string }): void {
    const lastFullReviewAt = input.last_full_review_at;
    if (!lastFullReviewAt) return;
    withImmediateTx(this.db, () => {
      if (!this.meta.get(LAST_FULL_REVIEW_AT)) {
        this.meta.set(LAST_FULL_REVIEW_AT, lastFullReviewAt);
      }
    });
  }

  async prepare(input: { reason: SemanticBuildReason }): Promise<PreparedSemanticBuild> {
    const existing = this.active();
    if (existing) {
      if (!this.candidateAvailable(existing)) {
        this.abandon(existing.generation_id);
      } else if (existing.phase === 'interrupted') {
        this.db.prepare(
          `UPDATE semantic_build_generation
              SET phase = 'building', agent_run_id = NULL, updated_at = ?, last_error = NULL
            WHERE generation_id = ?`,
        ).run(new Date().toISOString(), existing.generation_id);
        return this.preparedView({
          ...existing,
          phase: 'building',
          agent_run_id: null,
          last_error: null,
        }, true);
      } else {
        throw new Error(`semantic build already active: ${existing.generation_id}`);
      }
    }

    const generationId = randomUUID();
    const candidateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a5-semantic-build-'));
    fs.chmodSync(candidateDir, 0o700);
    const candidatePath = path.join(candidateDir, 'candidate.db');
    try {
      await backup(this.db, candidatePath);
      fs.chmodSync(candidatePath, 0o600);
      fs.copyFileSync(candidatePath, path.join(candidateDir, 'base.db'));
      fs.chmodSync(path.join(candidateDir, 'base.db'), 0o600);
      const candidate = new DatabaseSync(candidatePath);
      const contextGeneration = metaNumber(candidate, CONTEXT_GENERATION);
      const semanticGeneration = metaNumber(candidate, SEMANTIC_GENERATION);
      const contexts = candidate.prepare(
        `SELECT id, updated_at FROM context_node
          WHERE tombstoned_at IS NULL ORDER BY id`,
      ).all() as Array<{ id: string; updated_at: string }>;
      const statistics = candidateStatistics(candidate);
      candidate.close();
      const now = new Date().toISOString();
      withImmediateTx(this.db, () => {
        if (this.active()) throw new Error('semantic build already active');
        this.db.prepare(
          `INSERT INTO semantic_build_generation
             (singleton, generation_id, phase, reason,
              base_context_generation, base_semantic_generation, context_count,
              candidate_dir, started_at, updated_at)
           VALUES (1, ?, 'building', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          generationId,
          input.reason,
          contextGeneration,
          semanticGeneration,
          contexts.length,
          candidateDir,
          now,
          now,
        );
        const insert = this.db.prepare(
          `INSERT INTO semantic_build_manifest (generation_id, context_id, updated_at)
           VALUES (?, ?, ?)`,
        );
        for (const context of contexts) {
          insert.run(generationId, context.id, context.updated_at);
        }
      });
      return {
        generation_id: generationId,
        reason: input.reason,
        context_generation: contextGeneration,
        semantic_generation: semanticGeneration,
        statistics,
        resumed: false,
      };
    } catch (error) {
      fs.rmSync(candidateDir, { recursive: true, force: true });
      throw error;
    }
  }

  bindAgent(generationId: string, agentRunId: string): void {
    const build = this.requireBuild(generationId);
    if (!this.candidateAvailable(build)) throw new Error('semantic build candidate is unavailable');
    this.db.prepare(
      `UPDATE semantic_build_generation
          SET agent_run_id = ?, phase = 'building', updated_at = ?, last_error = NULL
        WHERE generation_id = ?`,
    ).run(agentRunId, new Date().toISOString(), generationId);
  }

  executeSql(
    generationId: string,
    sql: string,
    callerRootRunId: string,
  ): Promise<SemanticDbResult> {
    const execute = async (): Promise<SemanticDbResult> => {
      const build = this.requireBuild(generationId);
      if (!this.candidateAvailable(build)) throw new Error('semantic build candidate is unavailable');
      if (!build.agent_run_id || build.agent_run_id !== callerRootRunId) {
        throw new Error('semantic_db caller does not own the active build generation');
      }
      validateAgentSql(sql);
      const db = this.connectionFor(build);
      if (writesAttachedSchema(sql)) {
        throw new Error('base and current semantic snapshots are read-only');
      }
      const statement = db.prepare(sql);
      const columns = statement.columns().map((column) => column.name);
      if (columns.length > 0) {
        return boundedRows(
          columns,
          statement.iterate() as Iterable<Record<string, unknown>>,
        );
      }
      const result = withTx(db, () => statement.run());
      return { changes: Number(result.changes) };
    };
    const result = this.sqlQueue.then(execute, execute);
    this.sqlQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async publish(generationId: string): Promise<PublishSemanticBuildResult> {
    const build = this.requireBuild(generationId);
    if (!this.candidateAvailable(build)) throw new Error('semantic build candidate is unavailable');
    this.updatePhase(generationId, 'validating');
    const validation = this.validate(build);
    if (!validation.forest || validation.issues.length > 0) {
      this.updatePhase(generationId, 'building');
      return { status: 'validation_failed', issues: validation.issues };
    }

    const currentGeneration = this.generation(SEMANTIC_GENERATION);
    if (currentGeneration !== build.base_semantic_generation) {
      const conflictSnapshotGeneration = await this.prepareConflict(build);
      return {
        status: 'semantic_conflict',
        expected_semantic_generation: build.base_semantic_generation,
        actual_semantic_generation: conflictSnapshotGeneration,
      };
    }

    this.updatePhase(generationId, 'publishing');
    let conflictGeneration: number | null = null;
    let published: PublishSemanticBuildResult | null = null;
    withImmediateTx(this.db, () => {
      const actual = this.generation(SEMANTIC_GENERATION);
      if (actual !== build.base_semantic_generation) {
        conflictGeneration = actual;
        return;
      }
      const liveContexts = new Set(
        (this.db.prepare(
          'SELECT id FROM context_node WHERE tombstoned_at IS NULL',
        ).all() as Array<{ id: string }>).map((row) => row.id),
      );
      const publishForest: CanonicalForest = {
        ...validation.forest!,
        relations: validation.forest!.relations.filter(
          (relation) => liveContexts.has(relation.context_id),
        ),
      };
      const unchanged = semanticContent(this.readProductionForest()) ===
        semanticContent(publishForest);
      const now = new Date().toISOString();
      if (!unchanged) {
        this.replaceProductionForest(publishForest);
        this.meta.set(SEMANTIC_GENERATION, String(actual + 1));
      }
      this.meta.set(COVERED_CONTEXT_GENERATION, String(build.base_context_generation));
      this.meta.set(LAST_PUBLISHED_AT, now);
      if (build.reason !== 'dirty') this.meta.set(LAST_FULL_REVIEW_AT, now);
      this.db.prepare('DELETE FROM semantic_build_generation WHERE generation_id = ?')
        .run(generationId);
      published = {
        status: unchanged ? 'unchanged' : 'published',
        semantic_generation: unchanged ? actual : actual + 1,
        covered_context_generation: build.base_context_generation,
      };
    });
    if (conflictGeneration !== null) {
      const conflictSnapshotGeneration = await this.prepareConflict(build);
      return {
        status: 'semantic_conflict',
        expected_semantic_generation: build.base_semantic_generation,
        actual_semantic_generation: conflictSnapshotGeneration,
      };
    }
    this.cleanup(build);
    return published!;
  }

  interrupt(generationId: string, error?: string): void {
    this.requireBuild(generationId);
    this.db.prepare(
      `UPDATE semantic_build_generation
          SET phase = 'interrupted', updated_at = ?, last_error = ?
        WHERE generation_id = ?`,
    ).run(new Date().toISOString(), error?.slice(0, 2_000) ?? null, generationId);
  }

  abandon(generationId: string): void {
    const build = this.requireBuild(generationId);
    withTx(this.db, () => {
      this.db.prepare('DELETE FROM semantic_build_generation WHERE generation_id = ?')
        .run(generationId);
    });
    this.cleanup(build);
  }

  close(): void {
    this.closeCandidateConnection();
  }

  /** Validate a user-authored production mutation before its transaction commits. */
  assertProductionCanonicalInTx(): void {
    const forest = this.readProductionForest();
    const liveContextIds = this.liveContextIds();
    const relatedContextIds = new Set(
      forest.relations.map((relation) => relation.context_id),
    );
    const validation = validateSemanticForest(forest, {
      allowedContextIds: liveContextIds,
      liveContextIds,
      requiredPrimaryContextIds: relatedContextIds,
    });
    if (validation.issues.length === 0) return;
    throw new Error(
      `semantic mutation violates canonical invariants: ${validation.issues
        .map((issue) => `${issue.code}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  private validate(build: BuildRow): ValidationResult {
    const issues: SemanticBuildIssue[] = [];
    let candidate: DatabaseSync;
    try {
      candidate = new DatabaseSync(this.candidatePath(build), { readOnly: true });
      const integrity = candidate.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      if (!integrity.some((row) => Object.values(row).includes('ok'))) {
        issues.push({
          code: 'candidate_unreadable',
          message: renderSemanticBuildIssueMessage({ kind: 'candidate_integrity' }),
        });
      }
    } catch (error) {
      return {
        issues: [{
          code: 'candidate_unreadable',
          message: renderSemanticBuildIssueMessage({
            kind: 'candidate_error',
            detail: error instanceof Error ? error.message : String(error),
          }),
        }],
      };
    }
    try {
      for (const [table, columns] of Object.entries({
        semantic_node: ['id', 'name', 'summary', 'last_built_at', 'last_seen_seq'],
        semantic_children: ['parent_id', 'child_id'],
        semantic_related_context: ['semantic_id', 'context_id', 'relation_kind', 'dangling'],
      })) {
        const object = candidate.prepare(
          "SELECT type FROM sqlite_master WHERE name = ?",
        ).get(table) as { type?: string } | undefined;
        if (object?.type !== 'table') {
          issues.push({
            code: 'missing_table_or_column',
            message: renderSemanticBuildIssueMessage({ kind: 'canonical_table', table }),
          });
          continue;
        }
        const actual = new Set(
          (candidate.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
            .map((row) => row.name),
        );
        if (columns.some((column) => !actual.has(column))) {
          issues.push({
            code: 'missing_table_or_column',
            message: renderSemanticBuildIssueMessage({ kind: 'missing_columns', table }),
          });
        }
      }
      if (issues.length > 0) return { issues };
      const nodes = candidate.prepare(
        'SELECT id, name, summary, last_built_at, last_seen_seq FROM semantic_node ORDER BY id',
      ).all() as unknown as CanonicalNode[];
      const edges = candidate.prepare(
        'SELECT parent_id, child_id FROM semantic_children ORDER BY parent_id, child_id',
      ).all() as unknown as CanonicalEdge[];
      const rawRelations = candidate.prepare(
        `SELECT semantic_id, context_id, relation_kind, dangling
           FROM semantic_related_context ORDER BY semantic_id, context_id`,
      ).all() as unknown as CanonicalRelation[];
      const manifest = new Set(
        (this.db.prepare(
          'SELECT context_id FROM semantic_build_manifest WHERE generation_id = ?',
        ).all(build.generation_id) as Array<{ context_id: string }>).map((row) => row.context_id),
      );
      return validateSemanticForest({ nodes, edges, relations: rawRelations }, {
        allowedContextIds: manifest,
        liveContextIds: this.liveContextIds(),
        requiredPrimaryContextIds: manifest,
      });
    } catch (error) {
      return {
        issues: [{
          code: 'candidate_unreadable',
          message: renderSemanticBuildIssueMessage({
            kind: 'candidate_error',
            detail: error instanceof Error ? error.message : String(error),
          }),
        }],
      };
    } finally {
      candidate.close();
    }
  }

  private async prepareConflict(build: BuildRow): Promise<number> {
    const currentPath = this.currentPath(build);
    if (
      this.candidateConnection?.generationId === build.generation_id &&
      this.candidateConnection.currentAttached
    ) {
      this.candidateConnection.db.exec('DETACH DATABASE current');
      this.candidateConnection.currentAttached = false;
    }
    fs.rmSync(currentPath, { force: true });
    await backup(this.db, currentPath);
    fs.chmodSync(currentPath, 0o600);
    if (this.candidateConnection?.generationId === build.generation_id) {
      this.attachCurrentSnapshot(this.candidateConnection, currentPath);
    }
    const current = new DatabaseSync(currentPath, { readOnly: true });
    let snapshotSemanticGeneration: number;
    try {
      snapshotSemanticGeneration = metaNumber(current, SEMANTIC_GENERATION);
    } finally {
      current.close();
    }
    this.db.prepare(
      `UPDATE semantic_build_generation
          SET phase = 'resolving_conflict', base_semantic_generation = ?,
              updated_at = ?
        WHERE generation_id = ?`,
    ).run(
      snapshotSemanticGeneration,
      new Date().toISOString(),
      build.generation_id,
    );
    return snapshotSemanticGeneration;
  }

  private replaceProductionForest(forest: CanonicalForest): void {
    this.db.exec(`
      DELETE FROM semantic_related_context;
      DELETE FROM semantic_children;
      DELETE FROM semantic_node;
    `);
    const insertNode = this.db.prepare(
      `INSERT INTO semantic_node (id, name, summary, last_built_at, last_seen_seq)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const node of forest.nodes) {
      insertNode.run(node.id, node.name, node.summary, node.last_built_at, node.last_seen_seq);
    }
    const insertEdge = this.db.prepare(
      'INSERT INTO semantic_children (parent_id, child_id) VALUES (?, ?)',
    );
    for (const edge of forest.edges) insertEdge.run(edge.parent_id, edge.child_id);
    const insertRelation = this.db.prepare(
      `INSERT INTO semantic_related_context
         (semantic_id, context_id, relation_kind, dangling) VALUES (?, ?, ?, 0)`,
    );
    for (const relation of forest.relations) {
      insertRelation.run(relation.semantic_id, relation.context_id, relation.relation_kind);
    }
  }

  private readProductionForest(): CanonicalForest {
    return {
      nodes: this.db.prepare(
        'SELECT id, name, summary, last_built_at, last_seen_seq FROM semantic_node ORDER BY id',
      ).all() as unknown as CanonicalNode[],
      edges: this.db.prepare(
        'SELECT parent_id, child_id FROM semantic_children ORDER BY parent_id, child_id',
      ).all() as unknown as CanonicalEdge[],
      relations: this.db.prepare(
        `SELECT semantic_id, context_id, relation_kind, dangling
           FROM semantic_related_context ORDER BY semantic_id, context_id`,
      ).all() as unknown as CanonicalRelation[],
    };
  }

  private liveContextIds(): Set<string> {
    return new Set(
      (this.db.prepare(
        'SELECT id FROM context_node WHERE tombstoned_at IS NULL',
      ).all() as Array<{ id: string }>).map((row) => row.id),
    );
  }

  private preparedView(build: BuildRow, resumed: boolean): PreparedSemanticBuild {
    const candidate = new DatabaseSync(this.basePath(build), { readOnly: true });
    try {
      return {
        generation_id: build.generation_id,
        reason: build.reason,
        context_generation: build.base_context_generation,
        semantic_generation: build.base_semantic_generation,
        statistics: candidateStatistics(candidate),
        resumed,
      };
    } finally {
      candidate.close();
    }
  }

  private updatePhase(generationId: string, phase: SemanticBuildPhase): void {
    this.db.prepare(
      'UPDATE semantic_build_generation SET phase = ?, updated_at = ? WHERE generation_id = ?',
    ).run(phase, new Date().toISOString(), generationId);
  }

  private active(): BuildRow | null {
    return (this.db.prepare(
      'SELECT * FROM semantic_build_generation WHERE singleton = 1',
    ).get() as unknown as BuildRow | undefined) ?? null;
  }

  private requireBuild(generationId: string): BuildRow {
    const build = this.active();
    if (!build || build.generation_id !== generationId) {
      throw new Error(`no active semantic build generation ${generationId}`);
    }
    return build;
  }

  private candidateAvailable(build: BuildRow): boolean {
    try {
      this.validatedDir(build);
      return fs.existsSync(this.candidatePath(build)) && fs.existsSync(this.basePath(build));
    } catch {
      return false;
    }
  }

  private validatedDir(build: BuildRow): string {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const candidateDir = fs.realpathSync(build.candidate_dir);
    if (
      path.dirname(candidateDir) !== tempRoot ||
      !path.basename(candidateDir).startsWith('a5-semantic-build-')
    ) {
      throw new Error('semantic build candidate path failed revalidation');
    }
    return candidateDir;
  }

  private candidatePath(build: BuildRow): string {
    return path.join(this.validatedDir(build), 'candidate.db');
  }

  private basePath(build: BuildRow): string {
    return path.join(this.validatedDir(build), 'base.db');
  }

  private currentPath(build: BuildRow): string {
    return path.join(this.validatedDir(build), 'current.db');
  }

  private connectionFor(build: BuildRow): NonNullable<SemanticBuildService['candidateConnection']>['db'] {
    if (this.candidateConnection?.generationId === build.generation_id) {
      return this.candidateConnection.db;
    }
    this.closeCandidateConnection();
    const db = new DatabaseSync(this.candidatePath(build));
    try {
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(`ATTACH DATABASE '${sqlQuote(readOnlySqliteUri(this.basePath(build)))}' AS base`);
      const connection = {
        generationId: build.generation_id,
        db,
        currentAttached: false,
      };
      const currentPath = this.currentPath(build);
      if (fs.existsSync(currentPath)) this.attachCurrentSnapshot(connection, currentPath);
      this.candidateConnection = connection;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private attachCurrentSnapshot(
    connection: NonNullable<SemanticBuildService['candidateConnection']>,
    currentPath: string,
  ): void {
    connection.db.exec(
      `ATTACH DATABASE '${sqlQuote(readOnlySqliteUri(currentPath))}' AS current`,
    );
    connection.currentAttached = true;
  }

  private closeCandidateConnection(generationId?: string): void {
    const connection = this.candidateConnection;
    if (!connection || (generationId && connection.generationId !== generationId)) return;
    this.candidateConnection = null;
    try {
      connection.db.close();
    } catch {
      // Idempotent service/workspace shutdown.
    }
  }

  private cleanup(build: BuildRow): void {
    this.closeCandidateConnection(build.generation_id);
    try {
      const dir = this.validatedDir(build);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // OS tmp cleanup is the orphan fallback.
    }
  }

  private generation(key: string): number {
    const value = Number(this.meta.get(key) ?? 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  private bumpGeneration(key: string): number {
    const next = this.generation(key) + 1;
    this.meta.set(key, String(next));
    return next;
  }

  private count(sql: string): number {
    const row = this.db.prepare(sql).get() as { count: number | bigint };
    return Number(row.count);
  }
}

function candidateStatistics(db: DatabaseSync): PreparedSemanticBuild['statistics'] {
  const scalar = (sql: string): number => Number(
    (db.prepare(sql).get() as { count: number | bigint }).count,
  );
  const contextCount = scalar(
    'SELECT COUNT(*) AS count FROM context_node WHERE tombstoned_at IS NULL',
  );
  const classified = scalar(
    `SELECT COUNT(DISTINCT context_id) AS count FROM semantic_related_context
      WHERE relation_kind = 'primary'`,
  );
  return {
    context_count: contextCount,
    semantic_node_count: scalar('SELECT COUNT(*) AS count FROM semantic_node'),
    root_count: scalar(
      `SELECT COUNT(*) AS count FROM semantic_node n
        WHERE NOT EXISTS (SELECT 1 FROM semantic_children c WHERE c.child_id = n.id)`,
    ),
    classified_context_count: classified,
    unclassified_context_count: Math.max(0, contextCount - classified),
  };
}

function metaNumber(db: DatabaseSync, key: string): number {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  const value = Number(row?.value ?? 0);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function validateAgentSql(sql: string): void {
  if (Buffer.byteLength(sql, 'utf8') > 128 * 1024) throw new Error('semantic_db SQL is too large');
  const normalized = stripSqlComments(sql).trim();
  if (normalized.length === 0) throw new Error('semantic_db SQL is empty');
  if (hasMultipleStatements(normalized)) throw new Error('semantic_db accepts one SQL statement per call');
  const forbidden = /\b(?:ATTACH|DETACH|VACUUM|LOAD_EXTENSION|WRITABLE_SCHEMA|JOURNAL_MODE|TEMP_STORE_DIRECTORY|DATA_STORE_DIRECTORY)\b/i;
  if (forbidden.test(normalized)) throw new Error('semantic_db rejected filesystem or runtime escape SQL');
  if (/\bpragma_(?:database_list|temp_store_directory|data_store_directory)\b/i.test(normalized)) {
    throw new Error('semantic_db rejected path-disclosing virtual PRAGMA');
  }
  if (/\bsemantic_build_(?:generation|manifest)\b/i.test(normalized)) {
    throw new Error('semantic_db rejected access to host-owned build registry tables');
  }
  if (/\bRETURNING\b/i.test(normalized)) {
    throw new Error('semantic_db rejected RETURNING; run a separate bounded SELECT');
  }
  const first = normalized.match(/^[A-Za-z]+/)?.[0]?.toUpperCase();
  if (!first || !['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'REPLACE', 'PRAGMA', 'EXPLAIN'].includes(first)) {
    throw new Error(`semantic_db does not allow ${first ?? 'this statement'}`);
  }
  if (first === 'PRAGMA' && !/^PRAGMA\s+(?:main\.)?(?:table_info|table_list|index_list|foreign_key_check|integrity_check|quick_check)\b/i.test(normalized)) {
    throw new Error('semantic_db rejected unsafe PRAGMA');
  }
}

function stripSqlComments(sql: string): string {
  let result = '';
  let quote: "'" | '"' | '`' | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const current = sql[index]!;
    const next = sql[index + 1];
    if (quote) {
      if (current === quote) {
        result += current;
        if (next === quote) {
          result += next;
          index += 1;
        } else {
          quote = null;
        }
      } else {
        result += quote === "'" ? ' ' : current;
      }
      continue;
    }
    if (current === "'" || current === '"' || current === '`') {
      quote = current;
      result += current;
      continue;
    }
    if (current === '-' && next === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') {
        index += 1;
      }
      result += sql[index] ?? ' ';
      continue;
    }
    if (current === '/' && next === '*') {
      index += 2;
      while (
        index < sql.length &&
        !(sql[index] === '*' && sql[index + 1] === '/')
      ) {
        index += 1;
      }
      index += 1;
      result += ' ';
      continue;
    }
    result += current;
  }
  return result;
}

function hasMultipleStatements(sql: string): boolean {
  let quote: "'" | '"' | '`' | null = null;
  let seenTerminator = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === ';') seenTerminator = true;
    else if (seenTerminator && !/\s/.test(ch)) return true;
  }
  return false;
}

function writesAttachedSchema(sql: string): boolean {
  const normalized = stripSqlComments(sql);
  return /\b(?:UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)(?:\s+IF\s+EXISTS)?|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?)\s+(?:base|current)\s*\./i.test(normalized);
}

function boundedRows(
  columns: string[],
  records: Iterable<Record<string, unknown>>,
): SemanticDbResult {
  const rows: unknown[][] = [];
  let bytes = Buffer.byteLength(JSON.stringify(columns), 'utf8');
  let truncated = false;
  for (const record of records) {
    const row = columns.map((column) => jsonValue(record[column]));
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
    if (bytes + rowBytes > MAX_RESULT_BYTES) {
      truncated = true;
      break;
    }
    rows.push(row);
    bytes += rowBytes;
  }
  return { columns, rows, ...(truncated ? { truncated: true } : {}) };
}

function jsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  return value;
}

function validateSemanticForest(
  input: CanonicalForest,
  scope: {
    allowedContextIds: ReadonlySet<string>;
    liveContextIds: ReadonlySet<string>;
    requiredPrimaryContextIds: ReadonlySet<string>;
  },
): ValidationResult {
  const issues: SemanticBuildIssue[] = [];
  const nodeIds = new Set<string>();
  for (const node of input.nodes) {
    if (
      typeof node.id !== 'string' || node.id.length === 0 || nodeIds.has(node.id) ||
      typeof node.name !== 'string' || node.name.trim().length === 0 ||
      typeof node.summary !== 'string' || node.summary.trim().length === 0 ||
      typeof node.last_built_at !== 'string' || !Number.isInteger(node.last_seen_seq)
    ) {
      issues.push({
        code: 'invalid_node',
        message: renderSemanticBuildIssueMessage({ kind: 'invalid_node', id: String(node.id) }),
      });
    }
    nodeIds.add(node.id);
  }

  const parentByChild = new Map<string, string>();
  const children = new Map<string, string[]>();
  for (const edge of input.edges) {
    if (!nodeIds.has(edge.parent_id) || !nodeIds.has(edge.child_id)) {
      issues.push({
        code: 'unknown_semantic_reference',
        message: renderSemanticBuildIssueMessage({
          kind: 'unknown_edge',
          parentId: edge.parent_id,
          childId: edge.child_id,
        }),
        semantic_ids: [edge.parent_id, edge.child_id],
      });
      continue;
    }
    if (edge.parent_id === edge.child_id || parentByChild.has(edge.child_id)) {
      issues.push({
        code: 'multiple_parents',
        message: renderSemanticBuildIssueMessage({ kind: 'invalid_parent', id: edge.child_id }),
        semantic_ids: [edge.child_id],
      });
    }
    parentByChild.set(edge.child_id, edge.parent_id);
    children.set(edge.parent_id, [...(children.get(edge.parent_id) ?? []), edge.child_id]);
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const child of children.get(id) ?? []) {
      if (visit(child)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if (input.nodes.some((node) => visit(node.id))) {
    issues.push({
      code: 'cycle',
      message: renderSemanticBuildIssueMessage({ kind: 'cycle' }),
    });
  }

  const relations: CanonicalRelation[] = [];
  const primaryCount = new Map<string, number>();
  const secondaryByContext = new Map<string, Set<string>>();
  for (const relation of input.relations) {
    if (!nodeIds.has(relation.semantic_id)) {
      issues.push({
        code: 'unknown_semantic_reference',
        message: renderSemanticBuildIssueMessage({
          kind: 'unknown_relation_semantic',
          id: relation.semantic_id,
        }),
        semantic_ids: [relation.semantic_id],
      });
      continue;
    }
    if (!scope.allowedContextIds.has(relation.context_id)) {
      issues.push({
        code: 'invalid_context_reference',
        message: renderSemanticBuildIssueMessage({
          kind: 'outside_context_set',
          id: relation.context_id,
        }),
        context_ids: [relation.context_id],
      });
      continue;
    }
    // A Context deleted after candidate preparation is intentionally omitted
    // from publication; production validation instead passes live==allowed.
    if (!scope.liveContextIds.has(relation.context_id)) continue;
    if (relation.relation_kind !== 'primary' && relation.relation_kind !== 'secondary') {
      issues.push({
        code: 'invalid_secondary',
        message: renderSemanticBuildIssueMessage({
          kind: 'invalid_relation_kind',
          id: relation.context_id,
        }),
      });
      continue;
    }
    relations.push({ ...relation, dangling: 0 });
    if (relation.relation_kind === 'primary') {
      primaryCount.set(relation.context_id, (primaryCount.get(relation.context_id) ?? 0) + 1);
    } else {
      const set = secondaryByContext.get(relation.context_id) ?? new Set<string>();
      set.add(relation.semantic_id);
      secondaryByContext.set(relation.context_id, set);
    }
  }

  for (const contextId of scope.requiredPrimaryContextIds) {
    if (!scope.liveContextIds.has(contextId)) continue;
    if (primaryCount.get(contextId) !== 1) {
      issues.push({
        code: 'missing_primary',
        message: renderSemanticBuildIssueMessage({ kind: 'missing_primary', id: contextId }),
        context_ids: [contextId],
      });
    }
    const primary = relations.find(
      (relation) => relation.context_id === contextId && relation.relation_kind === 'primary',
    )?.semantic_id;
    const secondary = secondaryByContext.get(contextId) ?? new Set<string>();
    if (secondary.size > 2 || (primary !== undefined && secondary.has(primary))) {
      issues.push({
        code: 'invalid_secondary',
        message: renderSemanticBuildIssueMessage({ kind: 'invalid_secondary', id: contextId }),
        context_ids: [contextId],
      });
    }
  }

  const forest = { nodes: input.nodes, edges: input.edges, relations };
  if (issues.length === 0) validateCanonicalStaging(forest);
  return { issues, ...(issues.length === 0 ? { forest } : {}) };
}

function validateCanonicalStaging(forest: CanonicalForest): void {
  const staging = new DatabaseSync(':memory:');
  try {
    staging.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE semantic_node (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL,
        last_built_at TEXT NOT NULL, last_seen_seq INTEGER NOT NULL
      );
      CREATE TABLE semantic_children (
        parent_id TEXT NOT NULL, child_id TEXT NOT NULL,
        PRIMARY KEY (parent_id, child_id), UNIQUE (child_id), CHECK (parent_id <> child_id),
        FOREIGN KEY (parent_id) REFERENCES semantic_node(id) ON DELETE CASCADE,
        FOREIGN KEY (child_id) REFERENCES semantic_node(id) ON DELETE CASCADE
      );
      CREATE TABLE semantic_related_context (
        semantic_id TEXT NOT NULL, context_id TEXT NOT NULL,
        relation_kind TEXT NOT NULL CHECK (relation_kind IN ('primary', 'secondary')),
        dangling INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (semantic_id, context_id),
        FOREIGN KEY (semantic_id) REFERENCES semantic_node(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX primary_context
        ON semantic_related_context(context_id) WHERE relation_kind = 'primary';
    `);
    withTx(staging, () => {
      const node = staging.prepare('INSERT INTO semantic_node VALUES (?, ?, ?, ?, ?)');
      for (const row of forest.nodes) node.run(row.id, row.name, row.summary, row.last_built_at, row.last_seen_seq);
      const edge = staging.prepare('INSERT INTO semantic_children VALUES (?, ?)');
      for (const row of forest.edges) edge.run(row.parent_id, row.child_id);
      const relation = staging.prepare('INSERT INTO semantic_related_context VALUES (?, ?, ?, 0)');
      for (const row of forest.relations) relation.run(row.semantic_id, row.context_id, row.relation_kind);
    });
  } finally {
    staging.close();
  }
}

function semanticContent(forest: CanonicalForest): string {
  return JSON.stringify({
    nodes: forest.nodes
      .map(({ id, name, summary }) => ({ id, name, summary }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    edges: [...forest.edges].sort((a, b) =>
      a.parent_id.localeCompare(b.parent_id) || a.child_id.localeCompare(b.child_id)),
    relations: forest.relations
      .map(({ semantic_id, context_id, relation_kind }) => ({ semantic_id, context_id, relation_kind }))
      .sort((a, b) =>
        a.context_id.localeCompare(b.context_id) ||
        a.relation_kind.localeCompare(b.relation_kind) ||
        a.semantic_id.localeCompare(b.semantic_id)),
  });
}

function sqlQuote(value: string): string {
  return value.replaceAll("'", "''");
}

function readOnlySqliteUri(filePath: string): string {
  return `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
}
