import type { CoreInboxItem } from '@a5/sdk';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  promises as fs,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import {
  PROPOSAL_STORE_ERRORS,
  renderProposalStoreDetail,
} from '../../prompts.js';
import { logErrorBestEffort } from '../../react/error/guarded.js';
import { acquireExclusive } from '../lockfile.js';
import { daemonLockHeldByThisProcess } from '../daemon/pid-lock.js';
import { CADENCE_POLICIES, contributes } from './policy.js';
import {
  ProposalStoreConflictError,
  ProposalStoreCorruptionError,
  ProposalStoreResourceError,
  type ProposalStoreOpenOptions,
} from './store-contract.js';
import {
  canonicalJson,
  coreSource,
  intentFingerprint,
  normalizeIntentText,
  normalizeLegacy,
  publicInboxItem,
  runCommandIsBusy,
  sha256,
  validIso,
  validMetrics,
  validateEvidenceRef,
} from './store-domain.js';
import { readSnapshotRecords } from './store-json-reader.js';
import { proposalStoreLimits } from './store-limits.js';
import {
  validateStoredAnalysis,
  validateStoredCommand,
  validateStoredEvidence,
  validateStoredItem,
  validateStoredSource,
} from './store-record-validation.js';
import { PROPOSAL_SCHEMA } from './store-schema.js';
import { validateStore as validateV1Scalars } from './store-v1-validation.js';
import type {
  AciEvidenceEpoch,
  AnalysisRunRecord,
  EvidenceRecord,
  EvidenceSourceRecord,
  ProposalRunCommandRecord,
  ProposalStoreFileV1,
  StoredInboxItem,
} from './types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
export type StoreMeta = Pick<
  ProposalStoreFileV1,
  | 'activation'
  | 'source_delivery'
  | 'engine_state'
  | 'store_revision'
  | 'mutation_seq'
> & {
  uuid: string;
  workspace_id: string;
  next_evidence_seq: number;
  history_revision: number;
  inbox_revision: number;
};
export type Epoch = Omit<AciEvidenceEpoch, 'nodes'> & {
  state: 'open' | 'sealing' | 'published';
  effective_count: number;
  cursor?: string;
  chunk: number;
  seq_start?: number;
  source_generation?: number;
  published_at?: string;
  sealed_at?: string;
  metrics: { created: number; changed: number; deleted: number };
};
export type EpochNode = AciEvidenceEpoch['nodes'][number];
export type Item = Record<string, unknown>;
const collections = [
  'sources',
  'evidence',
  'analysis_runs',
  'inbox_items',
  'run_commands',
] as const;
const liveStores = new Set<string>();

export class ProposalDatabase {
  readonly limits = proposalStoreLimits();
  readonly file: string;
  readonly marker: string;
  readonly raw: DatabaseSync;
  meta!: StoreMeta;
  private markerHash = '';
  private identity = '';
  private dataVersion = 0;
  private closed = false;
  private connectionClosed = false;
  private failed = false;
  private importing = false;
  private lockPayload = '';
  private lockPath = '';
  private readonly statements = new Map<
    string,
    ReturnType<DatabaseSync['prepare']>
  >();

  private constructor(
    readonly options: ProposalStoreOpenOptions,
    file: string,
  ) {
    this.file = file;
    this.marker = path.join(options.workspaceRoot, '.a5/proposals/store.json');
    this.raw = new DatabaseSync(file);
    this.raw.exec(
      `PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=${this.limits.busyMs}; PRAGMA cache_size=-${this.limits.cacheKib}; PRAGMA wal_autocheckpoint=${this.limits.checkpointPages};`,
    );
  }

  static async open(
    options: ProposalStoreOpenOptions,
  ): Promise<ProposalDatabase> {
    const root = path.join(
      await fs.realpath(options.workspaceRoot),
      '.a5/proposals',
    );
    if (liveStores.has(root))
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_ALREADY_OPEN,
      );
    liveStores.add(root);
    let db: ProposalDatabase | undefined;
    let lock: Awaited<ReturnType<typeof acquireExclusive>> | undefined;
    const lockPayload = JSON.stringify({
      pid: process.pid,
      nonce: randomUUID(),
    });
    const lockPath = path.join(root, 'writer.lock');
    try {
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      lock = await acquireExclusive({
        lockPath,
        payload: lockPayload,
        mode: 0o600,
        isHeld: (content) => {
          try {
            const value = JSON.parse(content);
            if (!Number.isSafeInteger(value.pid) || value.pid < 1) return true;
            try {
              process.kill(value.pid, 0);
              return true;
            } catch (error) {
              return (error as NodeJS.ErrnoException).code !== 'ESRCH';
            }
          } catch {
            return true;
          }
        },
        conflictError: () =>
          new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_ALREADY_OPEN,
          ),
      });
      const marker = path.join(root, 'store.json');
      const file = path.join(root, 'records.sqlite');
      const exists = await fs.stat(marker).then(
        () => true,
        (e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return false;
          throw e;
        },
      );
      let version: unknown = 1;
      if (exists) {
        for await (const entry of readSnapshotRecords(
          marker,
          proposalStoreLimits().recordBytes,
        )) {
          if (entry.collection === 'schema_version') {
            version = entry.value;
            break;
          }
        }
      }
      if (exists && version === 2) {
        const stat = await fs.stat(marker);
        if (stat.size > 4096)
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_MARKER,
          );
        const format = JSON.parse(await fs.readFile(marker, 'utf8'));
        if (
          format.schema_version !== 2 ||
          Object.keys(format).some(
            (key) =>
              ![
                'schema_version',
                'backend',
                'path',
                'store_uuid',
                'workspace_id',
                'migration_id',
              ].includes(key),
          ) ||
          format.backend !== 'sqlite' ||
          format.path !== 'records.sqlite' ||
          format.workspace_id !== options.workspaceId ||
          typeof format.store_uuid !== 'string'
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_MARKER,
          );
        await fs.stat(file); // A missing authoritative database must never be created.
        db = new ProposalDatabase(
          { ...options, workspaceRoot: path.dirname(path.dirname(root)) },
          file,
        );
        db.identity = db.fileIdentity();
        db.dataVersion = Number(db.get('PRAGMA data_version')?.data_version);
        db.meta = db.json<StoreMeta>('SELECT data FROM meta WHERE id=1')!;
        if (
          !db.meta ||
          db.meta.uuid !== format.store_uuid ||
          db.meta.workspace_id !== options.workspaceId ||
          Number(db.get('PRAGMA user_version')?.user_version) !== 2
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_IDENTITY_MISMATCH,
          );
      } else {
        if (exists && version !== 1)
          throw new ProposalStoreCorruptionError(
            renderProposalStoreDetail('UNSUPPORTED_PROPOSAL_STORE_SCHEMA', [
              version,
            ]),
          );
        const needsLegacyExclusion = exists || (await hasLegacyInputs(root));
        if (needsLegacyExclusion) assertLegacyWritersExcluded();
        let orphanOwned = false;
        let previousStoreUuid: string | undefined;
        if (await fileExists(file)) {
          const journalPath = path.join(root, 'migration.json');
          const journalStat = await fs.stat(journalPath);
          if (journalStat.size > 4096)
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.INVALID_MIGRATION_JOURNAL,
            );
          const journal = JSON.parse(await fs.readFile(journalPath, 'utf8'));
          const orphan = new DatabaseSync(file, { readOnly: true });
          try {
            const data = orphan
              .prepare('SELECT data FROM meta WHERE id=1')
              .get();
            const meta = data ? JSON.parse(String(data.data)) : null;
            orphanOwned =
              journal.version === 1 &&
              ['prepared', 'importing'].includes(journal.phase) &&
              (journal.store_uuid === meta?.uuid ||
                journal.previous_store_uuid === meta?.uuid) &&
              meta?.workspace_id === options.workspaceId &&
              journal.input_hash === (exists ? await fileHash(marker) : null);
            if (orphanOwned) previousStoreUuid = meta.uuid;
          } finally {
            orphan.close();
          }
          if (!orphanOwned)
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.UNOWNED_PROPOSAL_DATABASE,
            );
        }
        const migrationId = randomUUID();
        const backup = path.join(root, 'backups', migrationId);
        await fs.mkdir(backup, { recursive: true, mode: 0o700 });
        const initialHash = exists ? await fileHash(marker) : null;
        if (exists) {
          await fs.copyFile(marker, path.join(backup, 'store.json'));
          await fs.chmod(path.join(backup, 'store.json'), 0o600);
        }
        await atomicJson(path.join(root, 'migration.json'), {
          version: 1,
          id: migrationId,
          phase: 'importing',
          input_hash: initialHash,
          previous_store_uuid: previousStoreUuid,
        });
        const candidate = path.join(root, `records.${migrationId}.sqlite`);
        const candidateHandle = await fs.open(candidate, 'wx', 0o600);
        await candidateHandle.close();
        db = new ProposalDatabase(
          { ...options, workspaceRoot: path.dirname(path.dirname(root)) },
          candidate,
        );
        db.raw.exec(PROPOSAL_SCHEMA);
        db.meta = db.initialMeta();
        db.saveMeta();
        if (exists) {
          db.importing = true;
          await db.importV1(marker);
        } else {
          // Imported source generations (including retired ones) are history.
          // Seed defaults only for a store with no V1 authority to preserve.
          db.putSource(
            coreSource(
              'core/session',
              'session',
              'conversation_activity',
              db.meta.activation.activated_at,
            ),
          );
          db.putSource(
            coreSource(
              'core/aci',
              'aci',
              'context_change',
              db.meta.activation.activated_at,
            ),
          );
        }
        await db.importLegacy(root, backup);
        db.importing = false;
        await db.validateRelations();
        await db.validateLegacyInputs(root);
        if (initialHash !== (exists ? await fileHash(marker) : null))
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_MIGRATION_INPUT_CHANGED,
          );
        db.run('DELETE FROM migration_input');
        db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.closeConnection();
        await syncFile(candidate);
        const verified = new DatabaseSync(candidate, { readOnly: true });
        try {
          const meta = JSON.parse(
            String(
              verified.prepare('SELECT data FROM meta WHERE id=1').get()?.data,
            ),
          );
          if (
            meta.uuid !== db.meta.uuid ||
            meta.workspace_id !== options.workspaceId
          ) {
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_IDENTITY_MISMATCH,
            );
          }
        } finally {
          verified.close();
        }
        await atomicJson(path.join(root, 'migration.json'), {
          version: 1,
          id: migrationId,
          phase: 'prepared',
          input_hash: initialHash,
          store_uuid: db.meta.uuid,
          previous_store_uuid: previousStoreUuid,
        });
        // Only a candidate recorded by our migration may replace an orphan from
        // an earlier pre-cutover crash; preserve that orphan for investigation.
        if (orphanOwned) {
          await fs.rename(file, path.join(backup, 'orphan-records.sqlite'));
          for (const suffix of ['-wal', '-shm'])
            if (await fileExists(file + suffix))
              await fs.rename(
                file + suffix,
                path.join(backup, 'orphan-records.sqlite' + suffix),
              );
        }
        await fs.rename(candidate, file);
        await syncDirectory(root);
        await atomicJson(
          marker,
          {
            schema_version: 2,
            backend: 'sqlite',
            path: 'records.sqlite',
            store_uuid: db.meta.uuid,
            workspace_id: options.workspaceId,
            migration_id: migrationId,
          },
          needsLegacyExclusion ? assertLegacyWritersExcluded : undefined,
        );
        await atomicJson(path.join(root, 'migration.json'), {
          version: 1,
          id: migrationId,
          phase: 'committed',
          input_hash: initialHash,
          store_uuid: db.meta.uuid,
        });
        db = new ProposalDatabase(
          { ...options, workspaceRoot: path.dirname(path.dirname(root)) },
          file,
        );
        db.identity = db.fileIdentity();
        db.dataVersion = Number(db.get('PRAGMA data_version')?.data_version);
        db.meta = db.json<StoreMeta>('SELECT data FROM meta WHERE id=1')!;
      }
      await fs.chmod(file, 0o600);
      const markerBytes = await fs.readFile(marker, 'utf8');
      db.raw.exec('BEGIN IMMEDIATE');
      try {
        if (
          db.fileIdentity() !== db.identity ||
          Number(db.get('PRAGMA data_version')?.data_version) !== db.dataVersion
        ) {
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_EXTERNAL_WRITER,
          );
        }
        db.meta = db.json<StoreMeta>('SELECT data FROM meta WHERE id=1')!;
        const format = JSON.parse(markerBytes);
        if (
          db.meta.uuid !== format.store_uuid ||
          db.meta.workspace_id !== options.workspaceId
        ) {
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_IDENTITY_MISMATCH,
          );
        }
        db.markerHash = sha256(markerBytes);
        db.identity = db.fileIdentity();
        db.assertMeta();
        db.raw.exec('COMMIT');
      } catch (error) {
        try {
          db.raw.exec('ROLLBACK');
        } catch (rollbackError) {
          await db.report(rollbackError, 'proposal_open_rollback');
        }
        throw error;
      }
      db.lockPayload = lockPayload;
      db.lockPath = lockPath;
      return db;
    } catch (error) {
      if (db && !db.connectionClosed) {
        try {
          db.closeConnection();
        } catch (closeError) {
          await db.report(closeError, 'proposal_migration_close');
        }
      }
      await lock?.release();
      liveStores.delete(root);
      throw error;
    }
  }

  private closeConnection(): void {
    if (this.connectionClosed) return;
    this.raw.close();
    this.connectionClosed = true;
  }
  private async report(error: unknown, operation: string): Promise<void> {
    const scope = {
      kind: 'source' as const,
      workspaceId: this.options.workspaceId,
      fields: { operation },
    };
    if (this.options.reportError) {
      try {
        await this.options.reportError(error, operation);
        return;
      } catch (reportError) {
        await logErrorBestEffort(undefined, scope, reportError);
      }
    }
    await logErrorBestEffort(undefined, scope, error);
  }
  private stmt(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.raw.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }
  get(sql: string, ...args: SQLInputValue[]): Row | undefined {
    this.assertAvailable();
    return this.stmt(sql).get(...args) as Row | undefined;
  }
  all(sql: string, ...args: SQLInputValue[]): Row[] {
    this.assertAvailable();
    return this.stmt(sql).all(...args) as Row[];
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.stmt(sql).run(...args);
  }
  json<T>(sql: string, ...args: SQLInputValue[]): T | null {
    const row = this.get(sql, ...args);
    return row ? (JSON.parse(String(row.data)) as T) : null;
  }
  encode(value: unknown): string {
    const data = JSON.stringify(value);
    if (Buffer.byteLength(data) > this.limits.recordBytes)
      throw new ProposalStoreResourceError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_RECORD_TOO_LARGE,
        60_000,
      );
    return data;
  }
  private fileIdentity() {
    const stat = statSync(this.file);
    return `${stat.dev}:${stat.ino}`;
  }
  assertAvailable() {
    if (this.closed || this.failed)
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_UNAVAILABLE,
      );
  }
  transaction<T>(fn: () => { changed: boolean; result: T }): T {
    this.assertAvailable();
    const before = structuredClone(this.meta);
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      if (
        this.fileIdentity() !== this.identity ||
        statSync(this.marker).size > 4096 ||
        sha256(readFileSync(this.marker, 'utf8')) !== this.markerHash ||
        Number(this.get('PRAGMA data_version')?.data_version) !==
          this.dataVersion
      ) {
        this.failed = true;
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_EXTERNAL_WRITER,
        );
      }
      const outcome = fn();
      if (!outcome.changed) {
        this.raw.exec('ROLLBACK');
        this.meta = before;
        return outcome.result;
      }
      this.meta.store_revision++;
      this.meta.engine_state.updated_at = new Date(
        this.options.now?.() ?? Date.now(),
      ).toISOString();
      this.assertMeta();
      this.saveMeta();
      this.raw.exec('COMMIT');
      return outcome.result;
    } catch (error) {
      this.meta = before;
      try {
        this.raw.exec('ROLLBACK');
      } catch (rollbackError) {
        this.failed = true;
        void this.report(rollbackError, 'proposal_transaction_rollback');
      }
      throw error;
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.closeConnection();
    try {
      if (
        this.lockPath &&
        readFileSync(this.lockPath, 'utf8') === this.lockPayload
      )
        unlinkSync(this.lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    } finally {
      liveStores.delete(path.dirname(this.marker));
    }
  }
  saveMeta() {
    this.run(
      'INSERT INTO meta VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      this.encode(this.meta),
    );
  }
  count(name: string) {
    return Number(
      this.get('SELECT value FROM counters WHERE name=?', name)?.value ?? 0,
    );
  }
  addCount(name: string, delta: number) {
    const next = this.count(name) + delta;
    if (!Number.isSafeInteger(next) || next < 0)
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_COUNTER_OVERFLOW,
      );
    this.run(
      'INSERT INTO counters VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value',
      name,
      next,
    );
  }
  source(key: string): EvidenceSourceRecord | null {
    return this.json(
      'SELECT data FROM sources WHERE source_key=? AND active=1',
      key,
    );
  }
  putSource(source: EvidenceSourceRecord) {
    validateStoredSource(source);
    this.run(
      'INSERT INTO sources VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active,data=excluded.data',
      sourceIdentity(source.source_key, source.generation),
      source.source_key,
      source.generation,
      source.retired_at ? 0 : 1,
      source.publisher.id,
      this.encode(source),
    );
  }
  evidence(id: string): EvidenceRecord | null {
    const row = this.get(
      'SELECT e.data,ep.state,ep.data AS epoch_data FROM evidence e LEFT JOIN epochs ep ON ep.id=e.epoch_id WHERE e.id=?',
      id,
    );
    if (!row || (row.state && row.state !== 'published')) return null;
    const record = JSON.parse(String(row.data)) as EvidenceRecord;
    validateEvidence(record);
    return record;
  }
  putEvidence(record: EvidenceRecord, epochId: string | null = null) {
    validateEvidence(record);
    const contributing =
      contributes(record.metrics) && record.derived_from.length === 0;
    const data = this.encode(record);
    this.run(
      'INSERT INTO evidence VALUES(?,?,?,?,?,?,1,?,?,?,?,?)',
      record.evidence_id,
      record.evidence_seq,
      sourceIdentity(record.source_key, record.source_generation),
      record.idempotency_key,
      record.canonical_payload_hash,
      record.metrics.signal_class,
      contributing ? 1 : 0,
      record.ingested_at,
      epochId,
      data,
      Buffer.byteLength(data),
    );
    if (!this.importing)
      for (const parent of record.derived_from)
        this.run(
          'INSERT INTO derivations VALUES(?,?)',
          record.evidence_id,
          parent,
        );
    if (!epochId) {
      this.addCount('evidence', 1);
      this.addCount('pending', 1);
      this.addCount(
        `unconsumed:${sourceIdentity(record.source_key, record.source_generation)}`,
        1,
      );
      this.changeMetrics(record, 1);
    }
    this.meta.next_evidence_seq = Math.max(
      this.meta.next_evidence_seq,
      record.evidence_seq + 1,
    );
  }
  changeMetrics(record: EvidenceRecord, sign: number) {
    if (record.derived_from.length || !contributes(record.metrics)) return;
    for (const [key, value] of Object.entries(record.metrics))
      if (key !== 'signal_class')
        this.addCount(`metric:${key}`, Number(value) * sign);
  }
  analysis(id: string): AnalysisRunRecord | null {
    const run = this.json<AnalysisRunRecord>(
      'SELECT data FROM analyses WHERE id=?',
      id,
    );
    if (run)
      validateStoredAnalysis(
        run,
        new Set(
          run.evidence
            .filter(
              (e) =>
                !!this.get('SELECT id FROM evidence WHERE id=?', e.evidence_id),
            )
            .map((e) => e.evidence_id),
        ),
      );
    return run;
  }
  putAnalysis(run: AnalysisRunRecord) {
    if (
      !run.analysis_run_id ||
      !run.batch_fingerprint ||
      run.evidence.length > 128 ||
      (run.status === 'succeeded' && run.evidence.some((e) => !e.consumed_at))
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_ANALYSIS,
      );
    validateStoredAnalysis(
      run,
      new Set(
        run.evidence
          .filter(
            (e) =>
              !!this.get('SELECT id FROM evidence WHERE id=?', e.evidence_id),
          )
          .map((e) => e.evidence_id),
      ),
    );
    const data = this.encode(run);
    this.run(
      'INSERT INTO analyses VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data,bytes=excluded.bytes',
      run.analysis_run_id,
      run.status,
      run.batch_fingerprint,
      run.claimed_at,
      data,
      Buffer.byteLength(data),
    );
    for (const [ordinal, entry] of run.evidence.entries()) {
      const old = this.get(
        'SELECT analysis_id,consumed_at FROM assignments WHERE evidence_id=?',
        entry.evidence_id,
      );
      if (old && old.analysis_id !== run.analysis_run_id)
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_EVIDENCE_ALREADY_ASSIGNED,
        );
      if (!old) {
        const evidence = this.evidence(entry.evidence_id);
        if (!evidence)
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_EVIDENCE_MISSING,
          );
        this.changeMetrics(evidence, -1);
        this.addCount('pending', -1);
        this.addCount('frozen', 1);
        this.run('UPDATE evidence SET pending=0 WHERE id=?', entry.evidence_id);
      }
      if (entry.consumed_at && !old?.consumed_at) {
        const evidence = this.evidence(entry.evidence_id)!;
        this.addCount(
          `unconsumed:${sourceIdentity(evidence.source_key, evidence.source_generation)}`,
          -1,
        );
        this.addCount('frozen', -1);
        this.addCount('consumed', 1);
      }
      this.run(
        'INSERT INTO assignments VALUES(?,?,?,?) ON CONFLICT(evidence_id) DO UPDATE SET consumed_at=excluded.consumed_at',
        entry.evidence_id,
        run.analysis_run_id,
        entry.consumed_at ?? null,
        ordinal,
      );
    }
  }
  item(id: string): Item | null {
    return this.json('SELECT data FROM items WHERE id=?', id);
  }
  isLegacy(id: string): boolean {
    return this.get('SELECT legacy FROM items WHERE id=?', id)?.legacy === 1;
  }
  publicItem(id: string): CoreInboxItem | Record<string, unknown> | null {
    const item = this.item(id);
    if (!item) return null;
    const record = this.isLegacy(id)
      ? item
      : publicInboxItem(item as unknown as StoredInboxItem);
    if (
      sha256(canonicalJson(record)) !==
      this.get('SELECT public_hash FROM items WHERE id=?', id)?.public_hash
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_ITEM,
      );
    }
    return record;
  }
  putItem(value: StoredInboxItem | Item, legacy = false) {
    const item = value as Item;
    const id = String(item.id),
      kind = String(item.kind),
      status = String(item.status);
    if (!legacy) {
      const record = value as StoredInboxItem;
      const run =
        record.kind === 'proposal'
          ? this.analysis(record.analysis_run_id)
          : null;
      const evidenceIds =
        record.kind === 'proposal'
          ? new Set(
              record.evidence_ids.filter(
                (id) => !!this.get('SELECT id FROM evidence WHERE id=?', id),
              ),
            )
          : new Set<string>();
      validateStoredItem(
        record,
        run,
        evidenceIds,
        Math.max(this.meta.mutation_seq, Number(record.item_mutation_seq)),
      );
    }
    if (
      !id ||
      !validIso(item.created_at) ||
      typeof item.title !== 'string' ||
      typeof item.body !== 'string'
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_ITEM,
      );
    const old = this.get(
      'SELECT status,kind,legacy,data FROM items WHERE id=?',
      id,
    );
    if (old) {
      const previous = JSON.parse(String(old.data)) as Item;
      for (const field of [
        'id',
        'kind',
        'created_at',
        'title',
        'body',
        'producer',
        'analysis_run_id',
        'intent_fingerprint',
        'evidence_ids',
        'why_now',
        'reconsidered_from',
      ]) {
        if (canonicalJson(previous[field]) !== canonicalJson(item[field])) {
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.IDEMPOTENCY_CONFLICT,
          );
        }
      }
    }
    if (old?.status === 'inbox') {
      this.addCount('inbox', -1);
      if (old.kind === 'proposal') this.addCount('inbox_proposals', -1);
      if (old.kind === 'proposal' && old.legacy === 0)
        this.addCount('active_proposals', -1);
    }
    if (status === 'inbox') {
      this.addCount('inbox', 1);
      if (kind === 'proposal') this.addCount('inbox_proposals', 1);
      if (kind === 'proposal' && !legacy) this.addCount('active_proposals', 1);
    }
    if (!old || old.status !== status) this.meta.inbox_revision++;
    const publicRecord = legacy
      ? item
      : publicInboxItem(item as unknown as StoredInboxItem);
    const data = this.encode(item);
    const resolution = item.resolution as { at?: string } | undefined;
    this.run(
      `INSERT INTO items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,resolved_at=excluded.resolved_at,expires_at=excluded.expires_at,mutation_seq=excluded.mutation_seq,data=excluded.data,bytes=excluded.bytes,public_hash=excluded.public_hash,search_text=excluded.search_text`,
      id,
      kind,
      status,
      String(item.created_at),
      kind === 'proposal'
        ? legacy
          ? intentFingerprint(String(item.title), String(item.body))
          : String(item.intent_fingerprint)
        : null,
      resolution?.at ?? String(item.resolved_at ?? item.created_at),
      legacy ? 1 : 0,
      !legacy && kind === 'proposal' ? String(item.analysis_run_id) : null,
      !legacy && kind === 'proposal'
        ? (item.expires_at as string | null)
        : null,
      legacy ? null : Number(item.item_mutation_seq),
      data,
      Buffer.byteLength(data),
      sha256(canonicalJson(publicRecord)),
      normalizeIntentText(`${item.title}\n${item.body}`),
    );
    if (!legacy && kind === 'proposal')
      for (const evidenceId of item.evidence_ids as string[])
        this.run(
          'INSERT OR IGNORE INTO item_evidence VALUES(?,?)',
          id,
          evidenceId,
        );
    if (kind === 'proposal') this.meta.history_revision++;
  }
  command(id: string): ProposalRunCommandRecord | null {
    return this.json('SELECT data FROM commands WHERE id=?', id);
  }
  putCommand(command: ProposalRunCommandRecord) {
    validateStoredCommand(
      command,
      this.isLegacy(command.proposal_id)
        ? undefined
        : (this.item(command.proposal_id) as unknown as StoredInboxItem),
    );
    const data = this.encode(command);
    const busy = runCommandIsBusy(command);
    this.run(
      'INSERT INTO commands VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET busy=excluded.busy,recoverable=excluded.recoverable,data=excluded.data,bytes=excluded.bytes',
      command.command_id,
      command.proposal_id,
      command.target_kind === 'legacy' && !this.item(command.proposal_id)
        ? null
        : command.proposal_id,
      command.request_id,
      command.stable_run_nonce,
      busy ? 1 : 0,
      busy || command.legacy_sync_pending ? 1 : 0,
      data,
      Buffer.byteLength(data),
    );
  }
  epoch(state: 'open' | 'sealing'): Epoch | null {
    return this.json('SELECT data FROM epochs WHERE state=?', state);
  }
  putEpoch(epoch: Epoch) {
    this.run(
      'INSERT INTO epochs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data',
      epoch.epoch_id,
      epoch.state,
      this.encode(epoch),
    );
  }
  initialMeta(): StoreMeta {
    const now = new Date(this.options.now?.() ?? Date.now()).toISOString();
    return {
      uuid: randomUUID(),
      workspace_id: this.options.workspaceId,
      store_revision: 0,
      mutation_seq: 0,
      next_evidence_seq: 1,
      history_revision: 0,
      inbox_revision: 0,
      activation: {
        activation_id: `activation-${randomUUID()}`,
        activated_at: now,
        session_high_watermark: this.options.sessionHighWatermark ?? '',
        aci_high_watermark: this.options.aciHighWatermark ?? '0',
      },
      source_delivery: {
        aci_applied_seq: this.options.aciHighWatermark ?? '0',
      },
      engine_state: {
        effective_cadence: this.options.cadence ?? 'balanced',
        updated_at: now,
      },
    };
  }
  private assertMeta() {
    if (
      !this.meta ||
      this.meta.workspace_id !== this.options.workspaceId ||
      !this.meta.activation?.activation_id ||
      !validIso(this.meta.engine_state?.updated_at)
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_META,
      );
    for (const value of [
      this.meta.store_revision,
      this.meta.mutation_seq,
      this.meta.next_evidence_seq,
      this.meta.history_revision,
      this.meta.inbox_revision,
    ])
      if (!Number.isSafeInteger(value) || value < 0)
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_SEQUENCE,
        );
    this.validateScalars();
    const active = this.meta.engine_state.active_analysis_run_id;
    const activeRun = active ? this.analysis(active) : null;
    if (active && (!activeRun || activeRun.status === 'succeeded'))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ACTIVE_PROPOSAL_ANALYSIS,
      );
  }
  private validateScalars() {
    const { active_analysis_run_id: _active, ...engine } =
      this.meta.engine_state;
    validateV1Scalars({
      schema_version: 1,
      store_revision: this.meta.store_revision,
      mutation_seq: 0,
      activation: this.meta.activation,
      source_delivery: this.meta.source_delivery,
      engine_state: engine,
      sources: [],
      evidence: [],
      analysis_runs: [],
      inbox_items: [],
      run_commands: [],
      aci_epoch: null,
    });
  }
  private async importV1(file: string) {
    const fields = new Set<string>();
    const allowed = new Set([
      'schema_version',
      'store_revision',
      'mutation_seq',
      'activation',
      'source_delivery',
      'sources',
      'aci_epoch',
      'evidence',
      'analysis_runs',
      'engine_state',
      'inbox_items',
      'run_commands',
    ]);
    let writes = 0,
      batchBytes = 0;
    this.raw.exec('BEGIN');
    try {
      for await (const record of readSnapshotRecords(
        file,
        this.limits.recordBytes,
      )) {
        if (
          !allowed.has(record.collection) &&
          ![
            'aci_epoch.nodes',
            'aci_epoch.epoch_id',
            'aci_epoch.started_at',
            'aci_epoch.close_due_at',
            'aci_epoch.last_effective_ingest',
          ].includes(record.collection)
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.UNKNOWN_PROPOSAL_SNAPSHOT_FIELD,
          );
        fields.add(record.collection);
        const data = this.encode(record.value);
        batchBytes += Buffer.byteLength(data);
        this.run(
          'INSERT INTO migration_input VALUES(?,?,?)',
          record.collection,
          record.ordinal,
          data,
        );
        if (
          ++writes % this.limits.mutationRows === 0 ||
          batchBytes >= this.limits.mutationBytes
        ) {
          this.raw.exec('COMMIT');
          await yieldTurn();
          batchBytes = 0;
          this.raw.exec('BEGIN');
        }
      }
      this.raw.exec('COMMIT');
    } catch (error) {
      try {
        this.raw.exec('ROLLBACK');
      } catch (rollbackError) {
        await this.report(rollbackError, 'proposal_migration_rollback');
      }
      throw error;
    }
    if ([...allowed].some((key) => !fields.has(key)))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.MISSING_PROPOSAL_SNAPSHOT_FIELD,
      );
    const scalar = <T>(key: string) =>
      this.json<T>(
        'SELECT data FROM migration_input WHERE collection=? AND ordinal=-1',
        key,
      );
    if (scalar('schema_version') !== 1)
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_V1_VERSION,
      );
    this.meta = {
      ...this.meta,
      activation: scalar('activation')!,
      source_delivery: scalar('source_delivery')!,
      engine_state: scalar('engine_state')!,
      store_revision: scalar('store_revision')!,
      mutation_seq: scalar('mutation_seq')!,
    };
    this.validateScalars();
    for (const collection of collections) {
      if (
        !this.get(
          'SELECT ordinal FROM migration_input WHERE collection=? AND ordinal=-2',
          collection,
        )
      )
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_COLLECTION,
        );
      let after = -1;
      while (true) {
        const rows = this.all(
          'SELECT ordinal FROM migration_input WHERE collection=? AND ordinal>? ORDER BY ordinal LIMIT ?',
          collection,
          after,
          Math.min(
            this.limits.mutationRows,
            this.limits.pageRows,
            Math.floor(this.limits.mutationBytes / this.limits.recordBytes),
          ),
        );
        if (!rows.length) break;
        this.raw.exec('BEGIN');
        try {
          for (const row of rows) {
            after = Number(row.ordinal);
            const value = this.json<Record<string, unknown>>(
              'SELECT data FROM migration_input WHERE collection=? AND ordinal=?',
              collection,
              after,
            )!;
            if (collection === 'sources') {
              if (
                this.get(
                  'SELECT id FROM sources WHERE id=?',
                  sourceIdentity(
                    String(value.source_key),
                    Number(value.generation),
                  ),
                )
              )
                throw new ProposalStoreCorruptionError(
                  PROPOSAL_STORE_ERRORS.DUPLICATE_SOURCE,
                );
              this.putSource(value as unknown as EvidenceSourceRecord);
            } else if (collection === 'evidence')
              this.putEvidence(value as unknown as EvidenceRecord);
            else if (collection === 'analysis_runs') {
              if (this.analysis(String(value.analysis_run_id)))
                throw new ProposalStoreCorruptionError(
                  PROPOSAL_STORE_ERRORS.DUPLICATE_ANALYSIS,
                );
              this.putAnalysis(value as unknown as AnalysisRunRecord);
            } else if (collection === 'inbox_items') {
              if (this.item(String(value.id)))
                throw new ProposalStoreCorruptionError(
                  PROPOSAL_STORE_ERRORS.DUPLICATE_ITEM,
                );
              this.putItem(value);
            } else {
              // Commands refer to legacy records imported in the following stage.
              continue;
            }
          }
          this.raw.exec('COMMIT');
        } catch (error) {
          this.raw.exec('ROLLBACK');
          throw error;
        }
        await yieldTurn();
      }
    }
    let evidenceCursor = '';
    while (true) {
      const rows = this.all(
        'SELECT id FROM evidence WHERE id>? ORDER BY id LIMIT ?',
        evidenceCursor,
        this.limits.pageRows,
      );
      if (!rows.length) break;
      this.raw.exec('BEGIN');
      try {
        for (const row of rows) {
          evidenceCursor = String(row.id);
          const record = this.evidence(evidenceCursor)!;
          for (const parent of record.derived_from)
            this.run(
              'INSERT INTO derivations VALUES(?,?)',
              record.evidence_id,
              parent,
            );
        }
        this.raw.exec('COMMIT');
      } catch (error) {
        this.raw.exec('ROLLBACK');
        throw error;
      }
      await yieldTurn();
    }
    if (
      this.get(
        "SELECT ordinal FROM migration_input WHERE collection='aci_epoch' AND ordinal=-3",
      )
    ) {
      if (
        !this.get(
          "SELECT ordinal FROM migration_input WHERE collection='aci_epoch.nodes' AND ordinal=-2",
        )
      )
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.INVALID_ACI_EPOCH,
        );
      const epoch: Epoch = {
        epoch_id: scalar('aci_epoch.epoch_id')!,
        started_at: scalar('aci_epoch.started_at')!,
        close_due_at: scalar('aci_epoch.close_due_at')!,
        last_effective_ingest: scalar('aci_epoch.last_effective_ingest')!,
        state: 'open',
        effective_count: 0,
        chunk: 0,
        metrics: { created: 0, changed: 0, deleted: 0 },
      };
      if (
        !epoch.epoch_id ||
        !validIso(epoch.started_at) ||
        !validIso(epoch.last_effective_ingest) ||
        Date.parse(epoch.close_due_at) !==
          Date.parse(epoch.last_effective_ingest) +
            CADENCE_POLICIES[this.meta.engine_state.effective_cadence].quiet_ms
      )
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.INVALID_ACI_EPOCH,
        );
      this.putEpoch(epoch);
      let after = -1;
      while (true) {
        const rows = this.all(
          "SELECT ordinal FROM migration_input WHERE collection='aci_epoch.nodes' AND ordinal>? ORDER BY ordinal LIMIT ?",
          after,
          this.limits.pageRows,
        );
        if (!rows.length) break;
        for (const row of rows) {
          after = Number(row.ordinal);
          const node = this.json<EpochNode>(
            "SELECT data FROM migration_input WHERE collection='aci_epoch.nodes' AND ordinal=?",
            after,
          )!;
          if (
            !node.node_id ||
            typeof node.start_exists !== 'boolean' ||
            typeof node.end_exists !== 'boolean' ||
            !validIso(node.last_ingested_at)
          )
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.INVALID_ACI_NODE,
            );
          const effective = effectiveNode(node);
          epoch.effective_count += Number(effective);
          this.run(
            'INSERT INTO epoch_nodes VALUES(?,?,?,?)',
            epoch.epoch_id,
            node.node_id,
            effective ? 1 : 0,
            this.encode(node),
          );
        }
        await yieldTurn();
      }
      this.putEpoch(epoch);
    } else if (
      !this.get(
        "SELECT ordinal FROM migration_input WHERE collection='aci_epoch' AND ordinal=-1 AND data='null'",
      )
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ACI_EPOCH,
      );
    this.saveMeta();
  }
  private async importLegacy(root: string, backup: string) {
    for (const bucket of [
      'inbox',
      'accepted',
      'rejected',
      'dismissed',
      'archived',
    ]) {
      let directory;
      try {
        directory = await fs.opendir(path.join(root, bucket));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      await fs.mkdir(path.join(backup, bucket), { recursive: true });
      for await (const entry of directory) {
        if (!entry.name.endsWith('.json')) continue;
        if (entry.isSymbolicLink())
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.UNSUPPORTED_LEGACY_SYMLINK,
          );
        if (!entry.isFile()) continue;
        const original = path.join(root, bucket, entry.name);
        await fs.copyFile(original, path.join(backup, bucket, entry.name));
        await fs.chmod(path.join(backup, bucket, entry.name), 0o600);
        const stat = await fs.stat(original);
        if (stat.size > this.limits.recordBytes)
          throw new ProposalStoreCorruptionError(
            renderProposalStoreDetail('LEGACY_RECORD_TOO_LARGE', [
              bucket,
              entry.name,
            ]),
          );
        const raw = await fs.readFile(original, 'utf8');
        const hash = sha256(raw);
        if (hash !== (await fileHash(path.join(backup, bucket, entry.name))))
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_MIGRATION_INPUT_CHANGED,
          );
        this.run(
          'INSERT INTO legacy_inputs VALUES(?,?)',
          `${bucket}/${entry.name}`,
          hash,
        );
        let record;
        try {
          record = normalizeLegacy(JSON.parse(raw), bucket);
        } catch (error) {
          await this.report(error, 'proposal_legacy_invalid_json');
          continue;
        }
        if (!record) {
          await this.report(
            new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.INVALID_LEGACY_RECORD,
            ),
            'proposal_legacy_invalid_record',
          );
          continue;
        }
        const existing = this.item(String(record.id));
        if (existing && !this.isLegacy(String(record.id))) continue;
        if (existing && canonicalJson(record) !== canonicalJson(existing))
          throw new ProposalStoreCorruptionError(
            renderProposalStoreDetail('LEGACY_ID_CONFLICT', [
              String(record.id),
            ]),
          );
        if (!existing) this.putItem(record, true);
        await yieldTurn();
      }
    }
    let after = -1;
    while (true) {
      const rows = this.all(
        "SELECT ordinal FROM migration_input WHERE collection='run_commands' AND ordinal>? ORDER BY ordinal LIMIT ?",
        after,
        this.limits.pageRows,
      );
      if (!rows.length) break;
      for (const row of rows) {
        after = Number(row.ordinal);
        const command = this.json<ProposalRunCommandRecord>(
          "SELECT data FROM migration_input WHERE collection='run_commands' AND ordinal=?",
          after,
        )!;
        if (
          this.get(
            'SELECT id FROM commands WHERE nonce=?',
            command.stable_run_nonce,
          )
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.DUPLICATE_COMMAND_NONCE,
          );
        if (this.command(command.command_id))
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.DUPLICATE_COMMAND,
          );
        if (
          command.target_kind === 'legacy' &&
          (command.state === 'legacy_accept_pending' ||
            command.state === 'admitted')
        ) {
          const item = this.item(command.proposal_id);
          if (!command.run_id)
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.LEGACY_ADMITTED_RECEIPT_MISSING,
            );
          if (item) this.putItem({ ...item, status: 'accepted' }, true);
          command.state = 'admitted';
          delete command.legacy_sync_pending;
          delete command.legacy_sync_error_code;
        }
        this.putCommand(command);
      }
      await yieldTurn();
    }
    this.saveMeta();
  }
  private async validateLegacyInputs(root: string): Promise<void> {
    let count = 0;
    for (const bucket of [
      'inbox',
      'accepted',
      'rejected',
      'dismissed',
      'archived',
    ]) {
      let directory;
      try {
        directory = await fs.opendir(path.join(root, bucket));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for await (const entry of directory) {
        if (!entry.name.endsWith('.json')) continue;
        if (entry.isSymbolicLink())
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.UNSUPPORTED_LEGACY_SYMLINK,
          );
        if (!entry.isFile()) continue;
        const expected = this.get(
          'SELECT hash FROM legacy_inputs WHERE path=?',
          `${bucket}/${entry.name}`,
        );
        if (
          !expected ||
          (await fileHash(path.join(root, bucket, entry.name))) !==
            expected.hash
        ) {
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_MIGRATION_INPUT_CHANGED,
          );
        }
        count++;
      }
    }
    if (
      count !== Number(this.get('SELECT COUNT(*) AS n FROM legacy_inputs')?.n)
    ) {
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_MIGRATION_INPUT_CHANGED,
      );
    }
  }
  private async validateRelations() {
    const check = this.get('PRAGMA quick_check');
    if (
      !check ||
      Object.values(check)[0] !== 'ok' ||
      this.get('PRAGMA foreign_key_check')
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_MIGRATION_INTEGRITY_FAILED,
      );
    const invalid = this.get(
      `SELECT a.id FROM analyses a WHERE (a.status='succeeded' AND EXISTS(SELECT 1 FROM assignments x WHERE x.analysis_id=a.id AND x.consumed_at IS NULL)) OR (a.status<>'succeeded' AND EXISTS(SELECT 1 FROM assignments x WHERE x.analysis_id=a.id AND x.consumed_at IS NOT NULL)) LIMIT 1`,
    );
    if (invalid)
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ANALYSIS_CONSUMPTION,
      );
    if (
      this.get(
        "SELECT id FROM analyses WHERE status<>'succeeded' AND id<>? LIMIT 1",
        this.meta.engine_state.active_analysis_run_id ?? '',
      )
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.UNOWNED_ACTIVE_ANALYSIS,
      );
    if (
      Number(
        this.get(
          'SELECT COALESCE(MAX(mutation_seq),0) AS n FROM items WHERE legacy=0',
        )?.n,
      ) !== this.meta.mutation_seq
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_MUTATION_WATERMARK,
      );
    if (
      (this.meta.source_delivery.aci_generation ?? 0) === 0 &&
      BigInt(this.meta.source_delivery.aci_applied_seq) <
        BigInt(this.meta.activation.aci_high_watermark)
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ACTIVATION_CURSOR,
      );
    let after = '';
    while (true) {
      const rows = this.all(
        'SELECT id FROM analyses WHERE id>? ORDER BY id LIMIT ?',
        after,
        this.limits.pageRows,
      );
      if (!rows.length) break;
      for (const row of rows) {
        after = String(row.id);
        this.analysis(after);
      }
      await yieldTurn();
    }
    after = '';
    while (true) {
      const rows = this.all(
        'SELECT id FROM commands WHERE id>? ORDER BY id LIMIT ?',
        after,
        this.limits.pageRows,
      );
      if (!rows.length) break;
      for (const row of rows) {
        after = String(row.id);
        const command = this.command(after)!;
        const item = this.item(command.proposal_id)!;
        if (
          !command.request_id ||
          !command.payload_fingerprint ||
          !command.submitted_text ||
          !command.target_session_id ||
          !validIso(command.created_at) ||
          !validIso(command.updated_at) ||
          (command.state === 'admitted' &&
            (!command.run_id || (item && item.status !== 'accepted'))) ||
          (command.state === 'pending_admission' &&
            (command.run_id || (item && item.status !== 'inbox'))) ||
          (command.state === 'failed' &&
            (!command.error_code || command.run_id))
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.INVALID_COMMAND_MIGRATION,
          );
      }
      await yieldTurn();
    }
    after = '';
    while (true) {
      const rows = this.all(
        'SELECT id FROM evidence WHERE id>? ORDER BY id LIMIT ?',
        after,
        this.limits.pageRows,
      );
      if (!rows.length) break;
      for (const row of rows) {
        after = String(row.id);
        const record = this.evidence(after)!;
        const source = this.json<EvidenceSourceRecord>(
          'SELECT data FROM sources WHERE source_key=? AND generation=?',
          record.source_key,
          record.source_generation,
        );
        const ids = new Set(
          record.derived_from.filter(
            (id) => !!this.get('SELECT id FROM evidence WHERE id=?', id),
          ),
        );
        validateStoredEvidence(record, source, ids);
      }
      await yieldTurn();
    }
    this.assertMeta();
  }
}

export function sourceIdentity(key: string, generation: number) {
  return `${key}\n${generation}`;
}
export function effectiveNode(node: EpochNode): boolean {
  return (
    node.start_exists !== node.end_exists ||
    (node.start_exists &&
      node.end_exists &&
      node.start_revision !== node.end_revision)
  );
}
export function validateEvidence(record: EvidenceRecord) {
  if (
    !record.evidence_id ||
    !record.idempotency_key ||
    !record.canonical_payload_hash ||
    !Number.isSafeInteger(record.evidence_seq) ||
    record.evidence_seq < 0 ||
    !validMetrics(record.metrics) ||
    !validIso(record.ingested_at) ||
    !validIso(record.occurred_at) ||
    !Array.isArray(record.refs) ||
    !Array.isArray(record.derived_from) ||
    record.derived_from.includes(record.evidence_id)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_EVIDENCE_RECORD,
    );
  for (const ref of record.refs) validateEvidenceRef(ref);
}
async function fileHash(file: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
async function syncFile(file: string) {
  const handle = await fs.open(file, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function syncDirectory(dir: string) {
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function atomicJson(
  file: string,
  value: unknown,
  beforeRename?: () => void,
) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  beforeRename?.();
  await fs.rename(temp, file);
  await syncDirectory(path.dirname(file));
}

async function fileExists(file: string) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function assertLegacyWritersExcluded(): void {
  if (!daemonLockHeldByThisProcess()) {
    throw new ProposalStoreConflictError(
      PROPOSAL_STORE_ERRORS.MIGRATION_REQUIRES_DAEMON_LOCK,
    );
  }
}

async function hasLegacyInputs(root: string): Promise<boolean> {
  for (const bucket of [
    'inbox',
    'accepted',
    'rejected',
    'dismissed',
    'archived',
  ]) {
    let directory;
    try {
      directory = await fs.opendir(path.join(root, bucket));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for await (const entry of directory)
      if (entry.name.endsWith('.json')) return true;
  }
  return false;
}
