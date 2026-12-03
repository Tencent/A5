import type {
  CoreInboxItem,
  ProposalEvidenceRef,
  ProposalSignalClass,
  PublishProposalEvidenceResult,
  SchedulerNotificationRecord,
} from '@a5/sdk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import {
  PROPOSAL_STORE_ERRORS,
  renderProposalStoreDetail,
} from '../../prompts.js';
import { logErrorBestEffort } from '../../react/error/guarded.js';
import { prefixedId } from '../../shared/ids.js';
import {
  CADENCE_POLICIES,
  contributes,
  policySnapshot,
  readinessFor,
} from './policy.js';
import type {
  AnalysisAttemptReceipt,
  AnalysisRunRecord,
  CandidateFilterReason,
  DeferredProposalCandidate,
  EvidenceRecord,
  EvidenceSourceRecord,
  ProposalCadence,
  ProposalRunCommandRecord,
  ProposalStoreFileV1,
  ValidatedProposalCandidate,
} from './types.js';

import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type {
  AciDeliveryApplyResult,
  AciDeliveryProjection,
  CommitSynthesisOptions,
  CommitSynthesisResult,
  InboxMutationReason,
  MarkSeenResult,
  ProposalEvidencePublisher,
  ProposalHistoryReadResult,
  ProposalHistorySearchResult,
  ProposalStoreEvents,
  ProposalStoreOpenOptions,
  PublishEvidenceOptions,
} from './store-contract.js';
import {
  ProposalStoreConflictError,
  ProposalStoreCorruptionError,
  ProposalStoreResourceError,
} from './store-contract.js';
import {
  effectiveNode,
  ProposalDatabase,
  sourceIdentity,
  type Epoch,
  type EpochNode,
} from './store-database.js';
import {
  activeAnalysis,
  bumpInboxMutation,
  canonicalJson,
  finalizeAnalysis,
  metricsForRun,
  normalizeEvidenceInput,
  normalizeIntentText,
  proposalRecord,
  pruneAnalysisAttempts,
  replaceAttempt,
  retryDelayMs,
  sha256,
  sourceKeyFor,
  stableId,
  submittedSynthesisSummary,
  uuidV7Like,
  validateCandidate,
} from './store-domain.js';
import { validateSynthesisInput } from './validation.js';
export * from './store-contract.js';
export interface ProposalInboxPage {
  snapshot_seq: number;
  items: Array<CoreInboxItem | Record<string, unknown>>;
  next_cursor: string | null;
  total_count: number;
}
const SIGNAL_ORDER: ProposalSignalClass[] = [
  'conversation_activity',
  'context_change',
  'knowledge_delta',
];

export class ProposalStore extends EventEmitter {
  readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private closed = false;
  private draining = false;
  private readonly operationScope = new AsyncLocalStorage<boolean>();
  private readonly operations = new Set<Promise<unknown>>();
  private constructor(
    private readonly options: ProposalStoreOpenOptions,
    private readonly db: ProposalDatabase,
  ) {
    super();
    this.file = db.marker;
  }
  static async open(options: ProposalStoreOpenOptions) {
    return new ProposalStore(options, await ProposalDatabase.open(options));
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private nowIso() {
    return new Date(this.now()).toISOString();
  }
  getActivation() {
    return structuredClone(this.db.meta.activation);
  }
  getScheduleState() {
    const id = this.db.meta.engine_state.active_analysis_run_id;
    const run = id
      ? this.db.get(
          "SELECT id AS analysis_run_id,status,json_extract(data,'$.retry_not_before') AS retry_not_before FROM analyses WHERE id=?",
          id,
        )
      : null;
    const epoch = this.db.epoch('sealing') ?? this.db.epoch('open');
    return {
      engine_state: structuredClone(this.db.meta.engine_state),
      aci_epoch: epoch
        ? {
            close_due_at:
              epoch.state === 'sealing' ? this.nowIso() : epoch.close_due_at,
          }
        : null,
      active_analysis: run
        ? {
            analysis_run_id: String(run.analysis_run_id),
            status: String(run.status) as AnalysisRunRecord['status'],
            retry_not_before:
              typeof run.retry_not_before === 'string'
                ? run.retry_not_before
                : undefined,
          }
        : null,
    };
  }
  getActiveAnalysis(): AnalysisRunRecord | null {
    const id = this.db.meta.engine_state.active_analysis_run_id;
    return id ? this.db.analysis(id) : null;
  }
  getAnalysisBatch(id: string): EvidenceRecord[] {
    const run = this.db.analysis(id);
    if (!run)
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.ANALYSIS_NOT_FOUND,
      );
    return run.evidence.map((e) => {
      const record = this.db.evidence(e.evidence_id);
      if (!record)
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.EVIDENCE_MISSING,
        );
      return record;
    });
  }
  getRunCommand(id: string) {
    return this.db.command(id);
  }
  close() {
    if (this.queuedBytes || this.operations.size)
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_NOT_DRAINED,
      );
    this.closed = true;
    this.db.close();
    this.removeAllListeners();
  }
  async drain() {
    while (this.operations.size) await Promise.allSettled([...this.operations]);
    await this.queue;
  }
  async shutdown() {
    this.draining = true;
    await this.drain();
    this.close();
  }
  private tracked<T>(operation: () => Promise<T>): Promise<T> {
    if (this.draining || this.closed)
      return Promise.reject(
        new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_CLOSED,
        ),
      );
    if (this.operations.size >= this.db.limits.operationConcurrency) {
      return Promise.reject(
        new ProposalStoreResourceError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_BACKPRESSURE,
          1000,
        ),
      );
    }
    const result = this.operationScope.run(true, operation);
    this.operations.add(result);
    void result.then(
      () => this.operations.delete(result),
      () => this.operations.delete(result),
    );
    return result;
  }
  notifyLegacyChanged() {
    void this.report(
      new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.UNSUPPORTED_LEGACY_WRITE,
      ),
      'proposal_legacy_external_write',
    );
  }
  private async mutate<T>(
    payload: unknown,
    fn: () => {
      changed: boolean;
      result: T;
      inboxReason?: InboxMutationReason;
    },
  ): Promise<T> {
    if (this.closed || (this.draining && !this.operationScope.getStore()))
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_CLOSED,
      );
    const bytes = Buffer.byteLength(JSON.stringify(payload ?? null)) + 256;
    if (bytes + this.queuedBytes > this.db.limits.queueBytes)
      throw new ProposalStoreResourceError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_BACKPRESSURE,
        1000,
      );
    this.queuedBytes += bytes;
    const operation = this.queue.then(() => {
      let reason: InboxMutationReason | undefined;
      const before = this.db.meta.store_revision;
      const result = this.db.transaction(() => {
        const outcome = fn();
        reason = outcome.inboxReason;
        return outcome;
      });
      if (this.db.meta.store_revision !== before) {
        this.notify('state_changed', {
          workspace_id: this.options.workspaceId,
          revision: this.db.meta.store_revision,
        });
        if (reason)
          this.notify('changed', {
            workspace_id: this.options.workspaceId,
            mutation_seq: this.db.meta.mutation_seq,
            reason,
          });
      }
      return result;
    });
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await operation;
    } finally {
      this.queuedBytes -= bytes;
    }
  }
  private notify(event: keyof ProposalStoreEvents, payload: unknown): void {
    for (const listener of this.rawListeners(event)) {
      try {
        Promise.resolve(listener.call(this, payload)).catch((error) =>
          this.report(error, 'proposal_notification'),
        );
      } catch (error) {
        void this.report(error, 'proposal_notification');
      }
    }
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
  private draft(): ProposalStoreFileV1 {
    const run = this.getActiveAnalysis();
    return {
      schema_version: 1,
      ...structuredClone(this.db.meta),
      sources: [],
      aci_epoch: null,
      evidence: run ? this.getAnalysisBatch(run.analysis_run_id) : [],
      analysis_runs: run ? [run] : [],
      inbox_items: [],
      run_commands: [],
    };
  }
  private async update<T>(
    payload: unknown,
    fn: (draft: ProposalStoreFileV1) => {
      changed: boolean;
      result: T;
      inboxReason?: InboxMutationReason;
    },
  ): Promise<T> {
    return this.mutate(payload, () => {
      const draft = this.draft();
      const outcome = fn(draft);
      if (outcome.changed) {
        for (const run of draft.analysis_runs) this.db.putAnalysis(run);
        for (const item of draft.inbox_items) this.db.putItem(item);
        this.db.meta.engine_state = draft.engine_state;
        this.db.meta.mutation_seq = draft.mutation_seq;
        this.recomputeExpiryDue();
        this.recomputeDue();
      }
      return outcome;
    });
  }
  private recomputeDue() {
    const state = this.db.meta.engine_state;
    if (
      state.active_analysis_run_id ||
      this.db.epoch('sealing') ||
      this.db.count('active_proposals') >=
        CADENCE_POLICIES[state.effective_cadence].inbox_capacity
    ) {
      delete state.next_due;
      return;
    }
    const oldest = this.db.get(
      'SELECT ingested_at FROM evidence WHERE pending=1 AND contributing=1 ORDER BY ingested_at,seq LIMIT 1',
    )?.ingested_at;
    if (!oldest || !state.last_effective_ingest) {
      delete state.next_due;
      return;
    }
    const at = String(oldest),
      c = (key: string) => this.db.count(`metric:${key}`);
    const fake = (
      metrics: import('@a5/sdk').ProposalEvidenceMetrics,
    ): EvidenceRecord => ({
      evidence_id: '',
      evidence_seq: 0,
      source_key: '',
      source_generation: 0,
      idempotency_key: '',
      canonical_payload_hash: '',
      occurred_at: at,
      ingested_at: at,
      metrics,
      refs: [],
      derived_from: [],
    });
    const ready = readinessFor(
      [
        fake({
          signal_class: 'conversation_activity',
          completed_turns: c('completed_turns'),
          user_text_tokens: c('user_text_tokens'),
        }),
        fake({
          signal_class: 'context_change',
          created: c('created'),
          changed: c('changed'),
          deleted: c('deleted'),
        }),
        fake({
          signal_class: 'knowledge_delta',
          net_new_items: c('net_new_items'),
        }),
      ],
      state.effective_cadence,
      this.now(),
    );
    const policy = CADENCE_POLICIES[state.effective_cadence];
    state.next_due = new Date(
      Math.max(
        Date.parse(state.last_effective_ingest) + policy.quiet_ms,
        state.last_successful_analysis
          ? Date.parse(state.last_successful_analysis) + policy.cooldown_ms
          : -Infinity,
        ready.ready ? -Infinity : Date.parse(at) + policy.safety_age_ms,
      ),
    ).toISOString();
  }
  private recomputeExpiryDue() {
    const first = this.db.get(
      "SELECT i.expires_at FROM items i WHERE i.status='inbox' AND i.legacy=0 AND i.kind='proposal' AND i.expires_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.proposal_id=i.id AND c.busy=1) ORDER BY i.expires_at,i.id LIMIT 1",
    );
    if (first)
      this.db.meta.engine_state.next_expiry_due = String(first.expires_at);
    else delete this.db.meta.engine_state.next_expiry_due;
  }
  async registerSource(input: {
    publisher: ProposalEvidencePublisher;
    sourceId: string;
    signalClass: ProposalSignalClass;
    definition?: Record<string, unknown>;
  }): Promise<EvidenceSourceRecord> {
    return this.mutate(input, () => {
      const key = sourceKeyFor(input.publisher, input.sourceId),
        current = this.db.source(key);
      if (
        current?.signal_class === input.signalClass &&
        canonicalJson(current.definition) ===
          canonicalJson(input.definition ?? {})
      )
        return { changed: false, result: current };
      const now = this.nowIso();
      if (current) this.db.putSource({ ...current, retired_at: now });
      const generation =
        Number(
          this.db.get(
            'SELECT generation FROM sources WHERE source_key=? ORDER BY generation DESC LIMIT 1',
            key,
          )?.generation ?? 0,
        ) + 1;
      const source: EvidenceSourceRecord = {
        source_key: key,
        generation,
        publisher: input.publisher,
        manifest_source_id: input.sourceId,
        signal_class: input.signalClass,
        definition: input.definition ?? {},
        created_at: now,
        ...(input.publisher.kind === 'plugin'
          ? { rate_limit: { tokens: 20, updated_at: now } }
          : {}),
      };
      this.db.putSource(source);
      return { changed: true, result: source };
    });
  }
  retirePluginSources(
    pluginId: string,
    declaredIds: Set<string>,
  ): Promise<void> {
    return this.tracked(() =>
      this.retirePluginSourcesInternal(pluginId, declaredIds),
    );
  }
  private async retirePluginSourcesInternal(
    pluginId: string,
    declaredIds: Set<string>,
  ): Promise<void> {
    let after = '';
    while (true) {
      const rows = this.db.all(
        'SELECT id FROM sources WHERE plugin_id=? AND active=1 AND id>? ORDER BY id LIMIT ?',
        pluginId,
        after,
        Math.min(
          this.db.limits.pageRows,
          Math.floor(this.db.limits.pageBytes / this.db.limits.recordBytes),
        ),
      );
      if (!rows.length) return;
      await this.mutate({ pluginId, after }, () => {
        let changed = false;
        for (const row of rows) {
          after = String(row.id);
          const source = this.db.json<EvidenceSourceRecord>(
            'SELECT data FROM sources WHERE id=?',
            after,
          )!;
          if (
            source.publisher.kind === 'plugin' &&
            !declaredIds.has(source.manifest_source_id)
          ) {
            this.db.putSource({ ...source, retired_at: this.nowIso() });
            changed = true;
          }
        }
        return { changed, result: undefined };
      });
      await yieldTurn();
    }
  }
  async publishEvidence(
    options: PublishEvidenceOptions,
  ): Promise<PublishProposalEvidenceResult> {
    return this.mutate<PublishProposalEvidenceResult>(options, () => {
      const key = sourceKeyFor(options.publisher, options.sourceId),
        source = this.db.source(key);
      if (!source)
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.SOURCE_NOT_DECLARED,
        );
      if (source.signal_class !== options.input.metrics.signal_class)
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.SOURCE_SIGNAL_MISMATCH,
        );
      if (
        Buffer.byteLength(JSON.stringify(options.input)) > 64 * 1024 ||
        options.input.refs.length > 32 ||
        (options.input.derived_from?.length ?? 0) > 32
      )
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.INVALID_EVIDENCE_SIZE,
        );
      const normalized = normalizeEvidenceInput(options.input);
      const hash = sha256(
        canonicalJson({
          source_id: options.sourceId,
          idempotency_key: normalized.idempotency_key,
          occurred_at: normalized.occurred_at,
          refs: normalized.refs,
          metrics: normalized.metrics,
          derived_from: normalized.derived_from,
        }),
      );
      const existing = this.db.get(
        'SELECT id,payload_hash FROM evidence WHERE source_id=? AND idem=?',
        sourceIdentity(key, source.generation),
        normalized.idempotency_key,
      );
      if (existing) {
        if (existing.payload_hash !== hash)
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.IDEMPOTENCY_CONFLICT,
          );
        const record = this.db.evidence(String(existing.id))!;
        return {
          changed: false,
          result: {
            evidence_id: record.evidence_id,
            ingested_at: record.ingested_at,
            status: 'duplicate' as const,
          },
        };
      }
      if (options.publisher.kind === 'plugin') {
        if (
          this.db.count(
            `unconsumed:${sourceIdentity(key, source.generation)}`,
          ) >= 10_000
        )
          throw new ProposalStoreResourceError(
            PROPOSAL_STORE_ERRORS.SOURCE_PENDING_EVIDENCE_QUOTA_REACHED,
            60_000,
          );
        const bucket = source.rate_limit ?? {
          tokens: 20,
          updated_at: this.nowIso(),
        };
        const available = Math.min(
          20,
          bucket.tokens +
            Math.max(0, this.now() - Date.parse(bucket.updated_at)) / 1000,
        );
        if (available < 1)
          throw new ProposalStoreResourceError(
            PROPOSAL_STORE_ERRORS.SOURCE_PUBLISH_RATE_EXCEEDED,
            Math.max(1, Math.ceil((1 - available) * 1000)),
          );
        source.rate_limit = {
          tokens: available - 1,
          updated_at: this.nowIso(),
        };
        this.db.putSource(source);
      }
      for (const id of normalized.derived_from)
        if (!this.db.evidence(id))
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.DERIVED_EVIDENCE_MISSING_2,
          );
      const now = this.nowIso(),
        future = Date.parse(normalized.occurred_at) - this.now() > 5 * 60_000;
      const record: EvidenceRecord = {
        evidence_id: stableId('ev_', [
          this.options.workspaceId,
          options.publisher.kind,
          options.publisher.id,
          options.sourceId,
          String(source.generation),
          normalized.idempotency_key,
        ]),
        evidence_seq: this.db.meta.next_evidence_seq,
        source_key: key,
        source_generation: source.generation,
        idempotency_key: normalized.idempotency_key,
        canonical_payload_hash: hash,
        occurred_at: future ? now : normalized.occurred_at,
        ingested_at: now,
        metrics: normalized.metrics,
        refs: normalized.refs,
        derived_from: normalized.derived_from,
        ...(future || options.validationNote
          ? {
              validation_note: {
                ...options.validationNote,
                ...(future
                  ? {
                      occurred_at_clamped: true,
                      original_occurred_at: normalized.occurred_at,
                    }
                  : {}),
              },
            }
          : {}),
      };
      this.db.putEvidence(record);
      if (contributes(record.metrics) && !record.derived_from.length)
        this.db.meta.engine_state.last_effective_ingest = now;
      this.recomputeDue();
      return {
        changed: true,
        result: {
          evidence_id: record.evidence_id,
          ingested_at: now,
          status: 'stored' as const,
        },
      };
    });
  }
  async startAnalysisAttempt(
    analysisRunId: string,
    synthesisSessionId?: string,
  ): Promise<AnalysisRunRecord> {
    return this.update({ analysisRunId }, (draft) => {
      const run = activeAnalysis(draft, analysisRunId);
      if (run.status === 'capacity_wait') {
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.CAPACITY_WAIT_ANALYSIS_CANNOT_RESTART_THE_MODEL,
        );
      }
      const now = this.nowIso();
      run.status = 'running';
      run.attempt_count += 1;
      run.started_at ??= now;
      if (synthesisSessionId) run.synthesis_session_id = synthesisSessionId;
      delete run.retry_not_before;
      return { changed: true, result: structuredClone(run) };
    });
  }

  verifyAnalysisClaim(analysisRunId: string): AnalysisRunRecord {
    const snapshot = this.draft();
    const run = snapshot.analysis_runs.find(
      (candidate) => candidate.analysis_run_id === analysisRunId,
    );
    if (
      snapshot.engine_state.active_analysis_run_id !== analysisRunId ||
      !run ||
      (run.status !== 'queued' && run.status !== 'retry_wait')
    ) {
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_ANALYSIS_CLAIM_IS_NO_LONGER_DISPATCHABLE,
      );
    }
    if (run.retry_not_before && Date.parse(run.retry_not_before) > this.now()) {
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_ANALYSIS_RETRY_IS_NOT_DUE,
      );
    }
    return run;
  }

  async recordAnalysisFailure(input: {
    analysisRunId: string;
    code: string;
    summary: string;
    durationMs: number;
    rawOutputHash?: string;
    validationErrors?: AnalysisAttemptReceipt['validation']['errors'];
    validationRepairUsed?: boolean;
    supportingRefs?: AnalysisAttemptReceipt['supporting_refs'];
    model?: AnalysisAttemptReceipt['model'];
    usage?: AnalysisAttemptReceipt['usage'];
    stopReason?: string;
  }): Promise<AnalysisRunRecord> {
    return this.update(input, (draft) => {
      const run = activeAnalysis(draft, input.analysisRunId);
      const attemptNo = Math.max(1, run.attempt_count);
      const receipt: AnalysisAttemptReceipt = {
        analysis_run_id: run.analysis_run_id,
        attempt_no: attemptNo,
        evidence_ids: run.evidence.map((entry) => entry.evidence_id),
        policy_snapshot: structuredClone(run.policy_snapshot),
        source_metrics: metricsForRun(draft, run),
        supporting_refs: structuredClone(input.supportingRefs ?? []),
        status: 'failed',
        validation: {
          repair_used: input.validationRepairUsed ?? false,
          errors: input.validationErrors ?? [],
        },
        duration_ms: input.durationMs,
        ...(input.model ? { model: structuredClone(input.model) } : {}),
        ...(input.usage ? { usage: structuredClone(input.usage) } : {}),
        ...(input.stopReason ? { stop_reason: input.stopReason } : {}),
        error: {
          code: input.code,
          summary: input.summary.slice(0, 1024),
          ...(input.rawOutputHash
            ? { raw_output_hash: input.rawOutputHash }
            : {}),
        },
      };
      replaceAttempt(run, receipt);
      pruneAnalysisAttempts(run);
      run.status = 'retry_wait';
      run.retry_not_before = new Date(
        this.now() +
          retryDelayMs(
            this.options.workspaceId,
            run.analysis_run_id,
            attemptNo,
          ),
      ).toISOString();
      draft.engine_state.updated_at = this.nowIso();
      return { changed: true, result: structuredClone(run) };
    });
  }

  async commitSynthesis(
    options: CommitSynthesisOptions,
  ): Promise<CommitSynthesisResult> {
    return this.update(options, (draft) => {
      const run = activeAnalysis(draft, options.analysisRunId);
      if (run.status !== 'running') {
        throw new ProposalStoreConflictError(
          renderProposalStoreDetail('ANALYSIS_IS_NOT_RUNNING', [run.status]),
        );
      }
      if (run.attempt_count !== options.attemptNo) {
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.ANALYSIS_ATTEMPT_NUMBER_MISMATCH,
        );
      }
      const batchIds = new Set(run.evidence.map((entry) => entry.evidence_id));
      validateSynthesisInput(options.submitted, batchIds);
      const filtered: CommitSynthesisResult['filtered'] = [];
      const candidates: ValidatedProposalCandidate[] = [];
      for (const [
        candidateIndex,
        raw,
      ] of options.submitted.proposals.entries()) {
        const normalized = validateCandidate(
          raw,
          candidateIndex,
          batchIds,
          run.analysis_run_id,
        );
        const historyReason = this.historyBlockReason(normalized, run);
        if (historyReason) {
          filtered.push({
            candidate_index: candidateIndex,
            reason: historyReason,
          });
          continue;
        }
        if (
          candidates.some(
            (candidate) =>
              candidate.intent_fingerprint === normalized.intent_fingerprint,
          )
        ) {
          filtered.push({
            candidate_index: candidateIndex,
            reason: 'exact_duplicate',
          });
          continue;
        }
        candidates.push(normalized);
      }
      const cappedCandidates = candidates.slice(
        0,
        run.policy_snapshot.output_cap,
      );
      for (const candidate of candidates.slice(
        run.policy_snapshot.output_cap,
      )) {
        filtered.push({
          candidate_index: candidate.candidate_index,
          reason: 'output_cap',
        });
      }
      const policy = CADENCE_POLICIES[draft.engine_state.effective_cadence];
      const available = Math.max(
        0,
        policy.inbox_capacity - this.db.count('active_proposals'),
      );
      const persistable = cappedCandidates.slice(0, available);
      const deferred = cappedCandidates.slice(available);
      const now = this.nowIso();
      const persistedIds: string[] = [];
      for (const candidate of persistable) {
        const item = proposalRecord(draft, run, candidate, now);
        draft.inbox_items.push(item);
        bumpInboxMutation(draft, item);
        persistedIds.push(item.id);
      }
      const receipt: AnalysisAttemptReceipt = {
        analysis_run_id: run.analysis_run_id,
        attempt_no: options.attemptNo,
        evidence_ids: run.evidence.map((entry) => entry.evidence_id),
        policy_snapshot: structuredClone(run.policy_snapshot),
        source_metrics: metricsForRun(draft, run),
        supporting_refs: structuredClone(options.supportingRefs ?? []),
        status: deferred.length > 0 ? 'capacity_blocked' : 'succeeded',
        result: {
          ...(deferred.length > 0
            ? { submitted: structuredClone(options.submitted) }
            : {}),
          submitted_summary: submittedSynthesisSummary(options.submitted),
          persisted_proposal_ids: persistedIds,
          capacity_deferred_candidate_indexes: deferred.map(
            (candidate) => candidate.candidate_index,
          ),
          filtered,
        },
        validation: structuredClone(options.validation),
        ...(options.model ? { model: structuredClone(options.model) } : {}),
        ...(options.usage ? { usage: structuredClone(options.usage) } : {}),
        duration_ms: options.durationMs,
        ...(options.stopReason ? { stop_reason: options.stopReason } : {}),
      };
      replaceAttempt(run, receipt);
      pruneAnalysisAttempts(run);
      if (deferred.length > 0) {
        run.status = 'capacity_wait';
        run.capacity_wait_since = now;
        run.capacity_deferred = deferred.map((candidate) => ({
          attempt_no: options.attemptNo,
          candidate_index: candidate.candidate_index,
          proposal_id: candidate.proposal_id,
          intent_fingerprint: candidate.intent_fingerprint,
          disposition: candidate.disposition,
          title: candidate.title,
          body: candidate.body,
          why_now: candidate.why_now,
          evidence_ids: candidate.evidence_ids,
          ...(candidate.reconsidered_from
            ? { reconsidered_from: candidate.reconsidered_from }
            : {}),
          deferred_at: now,
        }));
      } else {
        finalizeAnalysis(draft, run, now);
      }
      return {
        changed: true,
        inboxReason: persistedIds.length > 0 ? ('created' as const) : undefined,
        result: {
          status:
            deferred.length > 0
              ? ('capacity_wait' as const)
              : ('succeeded' as const),
          persisted_proposal_ids: persistedIds,
          deferred_candidate_indexes: deferred.map(
            (candidate) => candidate.candidate_index,
          ),
          filtered,
        },
      };
    });
  }

  async drainCapacity(): Promise<{
    finalized: boolean;
    persisted_proposal_ids: string[];
    remaining_candidate_indexes: number[];
  }> {
    return this.update(null, (draft) => {
      const runId = draft.engine_state.active_analysis_run_id;
      if (!runId) {
        return {
          changed: false,
          result: {
            finalized: false,
            persisted_proposal_ids: [],
            remaining_candidate_indexes: [],
          },
        };
      }
      const run = activeAnalysis(draft, runId);
      if (run.status !== 'capacity_wait') {
        return {
          changed: false,
          result: {
            finalized: false,
            persisted_proposal_ids: [],
            remaining_candidate_indexes: [],
          },
        };
      }
      const policy = CADENCE_POLICIES[draft.engine_state.effective_cadence];
      let available = Math.max(
        0,
        policy.inbox_capacity - this.db.count('active_proposals'),
      );
      const remaining: DeferredProposalCandidate[] = [];
      const persisted: string[] = [];
      const filtered: Array<{
        candidate_index: number;
        reason:
          | 'exact_duplicate'
          | 'history_blocked'
          | 'invalid_reconsideration';
      }> = [];
      const now = this.nowIso();
      for (const deferred of run.capacity_deferred) {
        const candidate: ValidatedProposalCandidate = { ...deferred };
        const reason = this.historyBlockReason(candidate, run);
        if (reason) {
          filtered.push({ candidate_index: candidate.candidate_index, reason });
          continue;
        }
        if (available <= 0) {
          remaining.push(deferred);
          continue;
        }
        const item = proposalRecord(draft, run, candidate, now);
        draft.inbox_items.push(item);
        bumpInboxMutation(draft, item);
        persisted.push(item.id);
        available -= 1;
      }
      run.capacity_deferred = remaining;
      const finalized = remaining.length === 0;
      run.capacity_drains.push({
        drain_no: run.capacity_drains.length + 1,
        committed_at: now,
        persisted_proposal_ids: persisted,
        filtered,
        remaining_candidate_indexes: remaining.map(
          (candidate) => candidate.candidate_index,
        ),
        finalized,
      });
      if (finalized) finalizeAnalysis(draft, run, now);
      return {
        changed: persisted.length > 0 || filtered.length > 0 || finalized,
        inboxReason: persisted.length > 0 ? ('created' as const) : undefined,
        result: {
          finalized,
          persisted_proposal_ids: persisted,
          remaining_candidate_indexes: remaining.map(
            (candidate) => candidate.candidate_index,
          ),
        },
      };
    });
  }

  async applyAciDelivery(
    sequence: string,
    projection: AciDeliveryProjection,
  ): Promise<AciDeliveryApplyResult> {
    return this.mutate<AciDeliveryApplyResult>({ sequence, projection }, () => {
      const cursor = this.db.meta.source_delivery,
        current = BigInt(cursor.aci_applied_seq),
        incoming = BigInt(sequence);
      const hash = sha256(
        canonicalJson({ delivery_sequence: sequence, projection }),
      );
      if (incoming === current) {
        if (
          cursor.aci_last_delivery_hash &&
          cursor.aci_last_delivery_hash !== hash
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.ACI_DELIVERY_PAYLOAD_CHANGED_DURING_REPLAY,
          );
        return { changed: false, result: { status: 'duplicate' as const } };
      }
      const now = this.nowIso(),
        quiet =
          CADENCE_POLICIES[this.db.meta.engine_state.effective_cadence]
            .quiet_ms;
      const epoch: Epoch = this.db.epoch('open') ?? {
        epoch_id: prefixedId('aci-epoch'),
        state: 'open',
        started_at: now,
        last_effective_ingest: now,
        close_due_at: new Date(this.now() + quiet).toISOString(),
        effective_count: 0,
        chunk: 0,
        metrics: { created: 0, changed: 0, deleted: 0 },
      };
      const old = this.db.json<EpochNode>(
        'SELECT data FROM epoch_nodes WHERE epoch_id=? AND id=?',
        epoch.epoch_id,
        projection.node_id,
      );
      const node: EpochNode = {
        node_id: projection.node_id,
        start_exists: old?.start_exists ?? projection.before_exists,
        ...(old
          ? old.start_revision !== undefined
            ? { start_revision: old.start_revision }
            : {}
          : projection.before_revision !== undefined
            ? { start_revision: projection.before_revision }
            : {}),
        end_exists: projection.after_exists,
        ...(projection.after_revision !== undefined
          ? { end_revision: projection.after_revision }
          : {}),
        last_ingested_at: now,
      };
      epoch.effective_count +=
        Number(effectiveNode(node)) - Number(old ? effectiveNode(old) : false);
      epoch.last_effective_ingest = now;
      epoch.close_due_at = new Date(this.now() + quiet).toISOString();
      this.db.putEpoch(epoch);
      this.db.run(
        'INSERT INTO epoch_nodes VALUES(?,?,?,?) ON CONFLICT(epoch_id,id) DO UPDATE SET effective=excluded.effective,data=excluded.data',
        epoch.epoch_id,
        node.node_id,
        effectiveNode(node) ? 1 : 0,
        this.db.encode(node),
      );
      const reset = incoming < current,
        gap = !reset && incoming !== current + 1n;
      const generation = (cursor.aci_generation ?? 0) + Number(reset);
      cursor.aci_applied_seq = sequence;
      cursor.aci_generation = generation;
      cursor.aci_last_delivery_hash = hash;
      this.db.meta.engine_state.last_effective_ingest = now;
      this.recomputeDue();
      return {
        changed: true,
        result: reset
          ? {
              status: 'source_reset_recovered' as const,
              previous_sequence: String(current),
              received_sequence: sequence,
              source_generation: generation,
            }
          : gap
            ? {
                status: 'gap_recovered' as const,
                expected_sequence: String(current + 1n),
                received_sequence: sequence,
              }
            : { status: 'applied' as const },
      };
    });
  }
  closeAciEpoch(expectedEpochId?: string): Promise<{ evidence_count: number }> {
    return this.tracked(() => this.closeAciEpochInternal(expectedEpochId));
  }
  private async closeAciEpochInternal(
    expectedEpochId?: string,
  ): Promise<{ evidence_count: number }> {
    const sealed = await this.mutate({ expectedEpochId }, () => {
      const existing = this.db.epoch('sealing');
      if (existing) {
        // A pre-fix interrupted epoch did not persist its source generation.
        // Its first staged record is authoritative; never infer it from the
        // current source after a definition update.
        if (existing.source_generation === undefined) {
          const first =
            existing.chunk > 0
              ? this.db.json<EvidenceRecord>(
                  'SELECT data FROM evidence WHERE seq=?',
                  existing.seq_start!,
                )
              : null;
          if (
            existing.chunk > 0 &&
            (!first ||
              first.source_key !== 'core/aci' ||
              first.validation_note?.aci_epoch_id !== existing.epoch_id)
          ) {
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.INVALID_ACI_EPOCH,
            );
          }
          const generation =
            first?.source_generation ?? this.db.source('core/aci')?.generation;
          if (generation === undefined) {
            throw new ProposalStoreConflictError(
              PROPOSAL_STORE_ERRORS.SOURCE_NOT_DECLARED,
            );
          }
          existing.source_generation = generation;
          this.db.putEpoch(existing);
          return { changed: true, result: existing.epoch_id };
        }
        return { changed: false, result: existing.epoch_id };
      }
      const epoch = this.db.epoch('open');
      if (
        !epoch ||
        (expectedEpochId && epoch.epoch_id !== expectedEpochId) ||
        Date.parse(epoch.close_due_at) > this.now()
      )
        return { changed: false, result: null };
      epoch.state = 'sealing';
      epoch.sealed_at = this.nowIso();
      const source = this.db.source('core/aci');
      if (!source)
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.SOURCE_NOT_DECLARED,
        );
      epoch.source_generation = source.generation;
      epoch.seq_start = this.db.meta.next_evidence_seq;
      this.db.meta.next_evidence_seq += Math.ceil(epoch.effective_count / 32);
      this.db.putEpoch(epoch);
      this.recomputeDue();
      return { changed: true, result: epoch.epoch_id };
    });
    if (!sealed) return { evidence_count: 0 };
    while (true) {
      const done = await this.mutate({ sealed }, () => {
        const epoch = this.db.epoch('sealing');
        if (!epoch || epoch.epoch_id !== sealed)
          return { changed: false, result: { done: true, count: 0 } };
        const rows = this.db.all(
          'SELECT id,data FROM epoch_nodes WHERE epoch_id=? AND effective=1 AND id>? ORDER BY id LIMIT 32',
          sealed,
          epoch.cursor ?? '',
        );
        if (rows.length) {
          const nodes = rows.map(
            (row) => JSON.parse(String(row.data)) as EpochNode,
          );
          const metrics = {
            signal_class: 'context_change' as const,
            created: nodes.filter((n) => !n.start_exists && n.end_exists)
              .length,
            deleted: nodes.filter((n) => n.start_exists && !n.end_exists)
              .length,
            changed: nodes.filter((n) => n.start_exists && n.end_exists).length,
          };
          const refs: ProposalEvidenceRef[] = nodes.map((node) => ({
            kind: 'aci_node',
            node_id: node.node_id,
            ...(node.end_revision ? { revision: node.end_revision } : {}),
          }));
          const generation = epoch.source_generation!;
          const key = `${epoch.epoch_id}:${epoch.chunk}`;
          this.db.putEvidence(
            {
              evidence_id: stableId('ev_', [
                this.options.workspaceId,
                'core',
                'proposal-engine',
                'aci',
                String(generation),
                key,
              ]),
              evidence_seq: epoch.seq_start! + epoch.chunk,
              source_key: 'core/aci',
              source_generation: generation,
              idempotency_key: key,
              canonical_payload_hash: sha256(
                canonicalJson({
                  epoch_id: epoch.epoch_id,
                  chunk: epoch.chunk,
                  refs,
                  metrics,
                }),
              ),
              occurred_at: epoch.last_effective_ingest,
              ingested_at: epoch.sealed_at!,
              metrics,
              refs,
              derived_from: [],
              validation_note: { aci_epoch_id: epoch.epoch_id },
            },
            epoch.epoch_id,
          );
          epoch.chunk++;
          epoch.cursor = nodes.at(-1)!.node_id;
          for (const key of ['created', 'changed', 'deleted'] as const)
            epoch.metrics[key] += metrics[key];
          this.db.putEpoch(epoch);
          return { changed: true, result: { done: false, count: epoch.chunk } };
        }
        if (epoch.chunk !== Math.ceil(epoch.effective_count / 32))
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.ACI_EPOCH_CHUNK_MISMATCH,
          );
        epoch.state = 'published';
        epoch.published_at = this.nowIso();
        this.db.putEpoch(epoch);
        this.db.addCount('evidence', epoch.chunk);
        this.db.addCount('pending', epoch.chunk);
        this.db.addCount(
          `unconsumed:${sourceIdentity('core/aci', epoch.source_generation!)}`,
          epoch.chunk,
        );
        for (const key of ['created', 'changed', 'deleted'] as const)
          this.db.addCount(`metric:${key}`, epoch.metrics[key]);
        this.recomputeDue();
        return { changed: true, result: { done: true, count: epoch.chunk } };
      });
      if (done.done) return { evidence_count: done.count };
      await yieldTurn();
    }
  }
  async updateCadence(cadence: ProposalCadence) {
    return this.mutate({ cadence }, () => {
      if (!CADENCE_POLICIES[cadence])
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.INVALID_CADENCE,
        );
      if (this.db.meta.engine_state.effective_cadence === cadence)
        return { changed: false, result: undefined };
      this.db.meta.engine_state.effective_cadence = cadence;
      const epoch = this.db.epoch('open');
      if (epoch) {
        epoch.close_due_at = new Date(
          Date.parse(epoch.last_effective_ingest) +
            CADENCE_POLICIES[cadence].quiet_ms,
        ).toISOString();
        this.db.putEpoch(epoch);
      }
      this.recomputeDue();
      this.recomputeExpiryDue();
      return { changed: true, result: undefined };
    });
  }
  claimAnalysis(): Promise<AnalysisRunRecord | null> {
    return this.tracked(() => this.claimAnalysisInternal());
  }
  private async claimAnalysisInternal(): Promise<AnalysisRunRecord | null> {
    if (this.getActiveAnalysis() || this.db.epoch('sealing')) return null;
    const watermark = this.db.meta.next_evidence_seq - 1,
      cadence = this.db.meta.engine_state.effective_cadence;
    let selectedBytes = 0;
    const selected: EvidenceRecord[] = [],
      refs = new Set<string>(),
      positions = [-1, -1, -1];
    let examined = 0;
    while (selected.length < 128) {
      let added = false;
      for (const [index, signal] of SIGNAL_ORDER.entries()) {
        while (true) {
          const row = this.db.get(
            'SELECT id,seq,bytes FROM evidence WHERE signal=? AND pending=1 AND seq>? AND seq<=? ORDER BY seq LIMIT 1',
            signal,
            positions[index]!,
            watermark,
          );
          if (!row) break;
          positions[index] = Number(row.seq);
          if (++examined % this.db.limits.pageRows === 0) await yieldTurn();
          if (selectedBytes + Number(row.bytes) > this.db.limits.mutationBytes)
            continue;
          const record = this.db.evidence(String(row.id));
          if (!record) break;
          const candidate = record.refs.map(canonicalJson),
            next = new Set([...refs, ...candidate]);
          if (next.size > 256) continue;
          selected.push(record);
          selectedBytes += Number(row.bytes);
          for (const ref of candidate) refs.add(ref);
          added = true;
          break;
        }
        if (selected.length === 128) break;
      }
      if (!added) break;
    }
    if (!selected.length) return null;
    return this.mutate({ ids: selected.map((e) => e.evidence_id) }, () => {
      this.recomputeDue();
      const state = this.db.meta.engine_state;
      if (
        state.active_analysis_run_id ||
        this.db.epoch('sealing') ||
        state.effective_cadence !== cadence ||
        !state.next_due ||
        Date.parse(state.next_due) > this.now() ||
        this.db.count('active_proposals') >=
          CADENCE_POLICIES[cadence].inbox_capacity
      )
        return { changed: false, result: null };
      for (const record of selected)
        if (
          this.db.get(
            'SELECT pending FROM evidence WHERE id=?',
            record.evidence_id,
          )?.pending !== 1
        )
          return { changed: false, result: null };
      const now = this.nowIso(),
        policy = policySnapshot(cadence, now);
      const run: AnalysisRunRecord = {
        analysis_run_id: uuidV7Like(this.now()),
        status: 'queued',
        operation: 'analyze',
        policy_snapshot: policy,
        batch_fingerprint: sha256(
          canonicalJson({
            evidence_ids: selected.map((r) => r.evidence_id),
            policy,
          }),
        ),
        evidence: selected.map((r) => ({ evidence_id: r.evidence_id })),
        attempt_count: 0,
        attempts: [],
        capacity_drains: [],
        capacity_deferred: [],
        claimed_at: now,
      };
      this.db.putAnalysis(run);
      state.active_analysis_run_id = run.analysis_run_id;
      delete state.next_due;
      return { changed: true, result: run };
    });
  }
  private historyBlockReason(
    candidate: ValidatedProposalCandidate,
    run: AnalysisRunRecord,
  ): Exclude<CandidateFilterReason, 'output_cap'> | null {
    const fingerprint = candidate.intent_fingerprint;
    const exists = (status: string) =>
      !!this.db.get(
        'SELECT id FROM items WHERE fingerprint=? AND status=? LIMIT 1',
        fingerprint,
        status,
      );
    const newer = (at: string) =>
      run.evidence.some((entry) => {
        const evidence = this.db.evidence(entry.evidence_id)!;
        return (
          evidence.ingested_at > at &&
          !evidence.derived_from.length &&
          contributes(evidence.metrics)
        );
      });
    if (candidate.reconsidered_from) {
      const target = this.db.get(
        "SELECT status,resolved_at FROM items WHERE id=? AND kind='proposal'",
        candidate.reconsidered_from,
      );
      if (
        !target ||
        target.status !== 'rejected' ||
        !newer(String(target.resolved_at))
      )
        return 'invalid_reconsideration';
    }
    if (exists('inbox')) return 'exact_duplicate';
    if (exists('accepted')) return 'history_blocked';
    const dismissal = this.db.get(
      "SELECT resolved_at FROM items WHERE fingerprint=? AND status='dismissed' ORDER BY resolved_at DESC,id LIMIT 1",
      fingerprint,
    );
    if (dismissal && !newer(String(dismissal.resolved_at)))
      return 'history_blocked';
    if (
      exists('rejected') &&
      !this.db.get(
        "SELECT id FROM items WHERE id=? AND fingerprint=? AND status='rejected'",
        candidate.reconsidered_from ?? '',
        fingerprint,
      )
    )
      return 'invalid_reconsideration';
    return null;
  }
  async getInboxItem(id: string) {
    return this.db.publicItem(id);
  }
  listInbox(options?: {
    limit?: number;
    cursor?: string;
    kind?: 'proposal' | 'notification';
  }): Promise<ProposalInboxPage> {
    return this.tracked(() => this.listInboxInternal(options));
  }
  private async listInboxInternal(options?: {
    limit?: number;
    cursor?: string;
    kind?: 'proposal' | 'notification';
  }): Promise<ProposalInboxPage> {
    await this.expireSweep();
    const limit = Math.min(
      this.db.limits.pageRows,
      Math.max(1, Math.floor(options?.limit ?? this.db.limits.pageRows)),
    );
    let cursor: {
      workspace: string;
      seq: number;
      created: string;
      id: string;
      kind?: 'proposal' | 'notification';
    } | null = null;
    if (options?.cursor) {
      try {
        cursor = JSON.parse(
          Buffer.from(options.cursor, 'base64url').toString(),
        );
      } catch {
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.INVALID_INBOX_CURSOR,
        );
      }
      if (
        !cursor ||
        cursor.workspace !== this.options.workspaceId ||
        cursor.kind !== options?.kind ||
        typeof cursor.created !== 'string' ||
        typeof cursor.id !== 'string'
      )
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.INVALID_INBOX_CURSOR,
        );
      if (cursor.seq !== this.db.meta.inbox_revision)
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.INBOX_SNAPSHOT_CHANGED,
        );
    }
    const kindFilter =
      options?.kind === 'proposal'
        ? " AND kind='proposal'"
        : options?.kind === 'notification'
          ? " AND kind='notification'"
          : '';
    // Seek both ranges separately. A single OR predicate makes SQLite scan
    // from the beginning of the Inbox index on every later page.
    const rows = cursor
      ? this.db.all(
          `SELECT id,created_at,bytes FROM items WHERE status='inbox'${kindFilter} AND created_at=? AND id>? ORDER BY id LIMIT ?`,
          cursor.created,
          cursor.id,
          limit + 1,
        )
      : this.db.all(
          `SELECT id,created_at,bytes FROM items WHERE status='inbox'${kindFilter} ORDER BY created_at DESC,id LIMIT ?`,
          limit + 1,
        );
    if (cursor && rows.length < limit + 1) {
      rows.push(
        ...this.db.all(
          `SELECT id,created_at,bytes FROM items WHERE status='inbox'${kindFilter} AND created_at<? ORDER BY created_at DESC,id LIMIT ?`,
          cursor.created,
          limit + 1 - rows.length,
        ),
      );
    }
    const items: ProposalInboxPage['items'] = [];
    let bytes = 4096;
    let last: (typeof rows)[number] | undefined;
    for (const row of rows.slice(0, limit)) {
      if (bytes + Number(row.bytes) * 2 > this.db.limits.pageBytes) break;
      items.push(this.db.publicItem(String(row.id))!);
      bytes += Number(row.bytes) * 2;
      last = row;
    }
    const more = rows.length > items.length;
    if (!options && more)
      throw new ProposalStoreResourceError(
        PROPOSAL_STORE_ERRORS.INBOX_PAGINATION_REQUIRED,
        0,
      );
    if (more && !last)
      throw new ProposalStoreResourceError(
        PROPOSAL_STORE_ERRORS.INBOX_RECORD_EXCEEDS_PAGE_BUDGET,
        0,
      );
    const next =
      more && last
        ? Buffer.from(
            JSON.stringify({
              workspace: this.options.workspaceId,
              seq: this.db.meta.inbox_revision,
              kind: options?.kind,
              created: last.created_at,
              id: last.id,
            }),
          ).toString('base64url')
        : null;
    return {
      snapshot_seq: this.db.meta.mutation_seq,
      items,
      next_cursor: next,
      total_count:
        options?.kind === 'notification'
          ? this.db.count('inbox') - this.db.count('inbox_proposals')
          : this.db.count(
              options?.kind === 'proposal' ? 'inbox_proposals' : 'inbox',
            ),
    };
  }
  async act(
    id: string,
    action: 'accept' | 'reject' | 'dismiss',
  ): Promise<{ status: string; moved: boolean; legacy: boolean }> {
    return this.mutate<{ status: string; moved: boolean; legacy: boolean }>(
      { id, action },
      () => {
        const item = this.db.item(id);
        if (!item)
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_NOT_FOUND,
          );
        const legacy = this.db.isLegacy(id),
          target =
            action === 'accept'
              ? 'accepted'
              : action === 'reject'
                ? 'rejected'
                : 'dismissed';
        if (action === 'accept' && !legacy)
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.USE_RUN_COMMAND,
          );
        if (item.kind === 'notification' && action !== 'dismiss')
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.NOTIFICATION_ONLY_SUPPORTS_DISMISS,
          );
        if (item.status === target)
          return {
            changed: false,
            result: { status: target, moved: false, legacy },
          };
        if (item.status !== 'inbox')
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_TERMINAL,
          );
        if (
          this.db.get(
            'SELECT id FROM commands WHERE proposal_id=? AND busy=1',
            id,
          )
        )
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_BUSY,
          );
        item.status = target;
        if (!legacy && item.kind === 'proposal')
          item.resolution = { by: 'user', reason: target, at: this.nowIso() };
        if (legacy) item.resolved_at = this.nowIso();
        this.db.meta.mutation_seq++;
        if (!legacy) item.item_mutation_seq = this.db.meta.mutation_seq;
        this.db.putItem(item, legacy);
        this.recomputeDue();
        this.recomputeExpiryDue();
        return {
          changed: true,
          inboxReason: 'status_changed',
          result: { status: target, moved: true, legacy },
        };
      },
    );
  }
  async markSeen(
    ids: string[],
  ): Promise<{ results: MarkSeenResult[]; mutation_seq: number }> {
    if (ids.length > 256)
      throw new ProposalStoreConflictError(
        PROPOSAL_STORE_ERRORS.TOO_MANY_PROPOSAL_IDS,
      );
    return this.mutate({ ids }, () => {
      const results: MarkSeenResult[] = [];
      let changed = false;
      for (const id of new Set(ids)) {
        const item = this.db.item(id);
        if (!item) {
          results.push({ proposal_id: id, status: 'not_found' });
          continue;
        }
        if (
          this.db.isLegacy(id) ||
          item.kind !== 'proposal' ||
          item.status !== 'inbox'
        ) {
          results.push({ proposal_id: id, status: 'ignored' });
          continue;
        }
        if (item.first_seen_at) {
          results.push({
            proposal_id: id,
            status: 'already_seen',
            expires_at: String(item.expires_at),
          });
          continue;
        }
        item.first_seen_at = this.nowIso();
        item.expires_at = new Date(
          this.now() +
            CADENCE_POLICIES[this.db.meta.engine_state.effective_cadence]
              .seen_ttl_ms,
        ).toISOString();
        item.item_mutation_seq = ++this.db.meta.mutation_seq;
        this.db.putItem(item);
        changed = true;
        results.push({
          proposal_id: id,
          status: 'marked',
          expires_at: String(item.expires_at),
        });
      }
      this.recomputeExpiryDue();
      return {
        changed,
        inboxReason: changed ? 'seen' : undefined,
        result: { results, mutation_seq: this.db.meta.mutation_seq },
      };
    });
  }
  async expireSweep(): Promise<string[]> {
    return this.mutate(null, () => {
      const rows = this.db.all(
        "SELECT i.id FROM items i WHERE i.status='inbox' AND i.kind='proposal' AND i.legacy=0 AND i.expires_at<=? AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.proposal_id=i.id AND c.busy=1) ORDER BY i.expires_at,i.id LIMIT ?",
        this.nowIso(),
        this.db.limits.mutationRows,
      );
      for (const row of rows) {
        const item = this.db.item(String(row.id))!;
        item.status = 'dismissed';
        item.resolution = {
          by: 'system',
          reason: 'expired',
          at: this.nowIso(),
        };
        item.item_mutation_seq = ++this.db.meta.mutation_seq;
        this.db.putItem(item);
      }
      this.recomputeExpiryDue();
      this.recomputeDue();
      return {
        changed: rows.length > 0,
        inboxReason: rows.length ? 'expired' : undefined,
        result: rows.map((row) => String(row.id)),
      };
    });
  }
  async persistNotification(
    record: SchedulerNotificationRecord,
  ): Promise<boolean> {
    return this.mutate(record, () => {
      if (this.db.item(record.id)) return { changed: false, result: false };
      this.db.putItem({
        ...record,
        item_mutation_seq: ++this.db.meta.mutation_seq,
      });
      return { changed: true, inboxReason: 'created', result: true };
    });
  }
  async prepareRunCommand(input: {
    proposalId: string;
    requestId: string;
    targetSessionId: string;
    submittedText?: string;
  }): Promise<{ command: ProposalRunCommandRecord; duplicate: boolean }> {
    return this.mutate<{
      command: ProposalRunCommandRecord;
      duplicate: boolean;
    }>(input, () => {
      const proposal = this.db.item(input.proposalId),
        legacy = this.db.isLegacy(input.proposalId);
      const existing = this.db.json<ProposalRunCommandRecord>(
        'SELECT data FROM commands WHERE proposal_id=? AND request_id=?',
        input.proposalId,
        input.requestId,
      );
      const original = proposal
        ? `${proposal.title}\n\n${proposal.body}`.trim()
        : (existing?.submitted_text ?? '');
      const text = (input.submittedText ?? original).trim();
      if (
        !text ||
        Buffer.byteLength(text) > 64 * 1024 ||
        !input.requestId ||
        !input.targetSessionId
      )
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.INVALID_ARGUMENT,
        );
      const fingerprint = sha256(
        canonicalJson({
          proposal_id: input.proposalId,
          request_id: input.requestId,
          target_session_id: input.targetSessionId,
          submitted_text: text,
        }),
      );
      if (existing) {
        if (existing.payload_fingerprint !== fingerprint)
          throw new ProposalStoreConflictError(
            PROPOSAL_STORE_ERRORS.IDEMPOTENCY_CONFLICT,
          );
        return {
          changed: false,
          result: { command: existing, duplicate: true },
        };
      }
      if (
        !proposal ||
        proposal.kind !== 'proposal' ||
        proposal.status !== 'inbox'
      )
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_TERMINAL,
        );
      if (
        this.db.get(
          'SELECT id FROM commands WHERE proposal_id=? AND busy=1',
          input.proposalId,
        )
      )
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_BUSY,
        );
      const now = this.nowIso();
      const command: ProposalRunCommandRecord = {
        command_id: stableId('cmd_', [input.proposalId, input.requestId]),
        proposal_id: input.proposalId,
        request_id: input.requestId,
        target_session_id: input.targetSessionId,
        payload_fingerprint: fingerprint,
        submitted_text: text,
        was_edited: text !== original,
        stable_run_nonce: stableId('proposal-run-', [
          input.proposalId,
          input.requestId,
        ]),
        ...(legacy ? { target_kind: 'legacy' as const } : {}),
        state: 'pending_admission',
        created_at: now,
        updated_at: now,
      };
      this.db.putCommand(command);
      this.recomputeExpiryDue();
      return { changed: true, result: { command, duplicate: false } };
    });
  }
  async finalizeRunCommand(
    id: string,
    result:
      | { admitted: true; runId: string }
      | { admitted: false; errorCode: string },
  ): Promise<ProposalRunCommandRecord> {
    return this.mutate({ id, result }, () => {
      const command = this.db.command(id);
      if (!command)
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.RUN_COMMAND_NOT_FOUND,
        );
      if (result.admitted && command.run_id && command.run_id !== result.runId)
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.RUN_RECEIPT_CHANGED,
        );
      if (command.state === 'admitted' || command.state === 'failed')
        return { changed: false, result: command };
      command.updated_at = this.nowIso();
      if (result.admitted) {
        const proposal = this.db.item(command.proposal_id);
        if (
          (!proposal && command.target_kind !== 'legacy') ||
          (proposal && proposal.status !== 'inbox')
        )
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.ADMITTED_PROPOSAL_NOT_INBOX,
          );
        command.state = 'admitted';
        command.run_id = result.runId;
        delete command.legacy_sync_pending;
        delete command.legacy_sync_error_code;
        if (proposal) {
          proposal.status = 'accepted';
          const legacy = this.db.isLegacy(command.proposal_id);
          if (legacy) proposal.resolved_at = this.nowIso();
          else
            proposal.resolution = {
              by: 'user',
              reason: 'accepted',
              at: this.nowIso(),
            };
          this.db.meta.mutation_seq++;
          if (!legacy) proposal.item_mutation_seq = this.db.meta.mutation_seq;
          this.db.putItem(proposal, legacy);
        }
      } else {
        if (command.state === 'legacy_accept_pending')
          throw new ProposalStoreCorruptionError(
            PROPOSAL_STORE_ERRORS.ADMITTED_COMMAND_CANNOT_FAIL,
          );
        command.state = 'failed';
        command.error_code = result.errorCode;
      }
      this.db.putCommand(command);
      this.recomputeExpiryDue();
      this.recomputeDue();
      return {
        changed: true,
        inboxReason: result.admitted ? 'status_changed' : undefined,
        result: command,
      };
    });
  }
  async *recoverableCommands(): AsyncGenerator<ProposalRunCommandRecord> {
    let after = '';
    while (true) {
      const rows = this.db.all(
        'SELECT id,bytes FROM commands WHERE recoverable=1 AND id>? ORDER BY id LIMIT ?',
        after,
        this.db.limits.pageRows,
      );
      if (!rows.length) return;
      for (const row of rows) {
        after = String(row.id);
        yield this.db.command(after)!;
      }
      await yieldTurn();
    }
  }
  searchProposalHistory(
    query: string,
    limit = 10,
  ): Promise<ProposalHistorySearchResult[]> {
    return this.tracked(() => this.searchProposalHistoryInternal(query, limit));
  }
  private async searchProposalHistoryInternal(
    query: string,
    limit = 10,
  ): Promise<ProposalHistorySearchResult[]> {
    const terms = normalizeIntentText(query).split(' ').filter(Boolean),
      max = Math.max(1, Math.min(50, Math.floor(limit)));
    const started = performance.now(),
      revision = this.db.meta.history_revision;
    const best: Array<
      ProposalHistorySearchResult & { score: number; created: string }
    > = [];
    let after = '';
    let segmentBytes = 0;
    while (true) {
      const rows = this.db.all(
        "SELECT id,bytes FROM items WHERE kind='proposal' AND id>? ORDER BY id LIMIT ?",
        after,
        this.db.limits.pageRows,
      );
      if (!rows.length) break;
      for (const metadata of rows) {
        if (segmentBytes + Number(metadata.bytes) > this.db.limits.pageBytes) {
          await yieldTurn();
          segmentBytes = 0;
          if (this.db.meta.history_revision !== revision)
            throw new ProposalStoreConflictError(
              PROPOSAL_STORE_ERRORS.PROPOSAL_HISTORY_CHANGED,
            );
        }
        if (performance.now() - started > this.db.limits.searchTimeoutMs)
          throw new ProposalStoreResourceError(
            PROPOSAL_STORE_ERRORS.PROPOSAL_HISTORY_SEARCH_INCOMPLETE,
            1000,
          );
        segmentBytes += Number(metadata.bytes);
        after = String(metadata.id);
        const row = this.db.get(
          'SELECT data,search_text,created_at,public_hash FROM items WHERE id=?',
          after,
        )!;
        const score = terms.reduce(
          (total, term) =>
            total + Number(String(row.search_text).includes(term)),
          0,
        );
        if (terms.length && !score) continue;
        const item = JSON.parse(String(row.data));
        best.push({
          proposal_id: after,
          status: item.status,
          title: item.title,
          snippet: item.body.slice(0, 512),
          record_hash: String(row.public_hash),
          score,
          created: String(row.created_at),
        });
        best.sort(
          (a, b) =>
            b.score - a.score ||
            b.created.localeCompare(a.created) ||
            a.proposal_id.localeCompare(b.proposal_id),
        );
        if (best.length > max) best.pop();
      }
      if (performance.now() - started > this.db.limits.searchTimeoutMs)
        throw new ProposalStoreResourceError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_HISTORY_SEARCH_INCOMPLETE,
          1000,
        );
      await yieldTurn();
      segmentBytes = 0;
      if (this.db.meta.history_revision !== revision)
        throw new ProposalStoreConflictError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_HISTORY_CHANGED,
        );
    }
    return best.map(
      ({ score: _score, created: _created, ...result }) => result,
    );
  }
  async readProposalHistory(
    id: string,
  ): Promise<ProposalHistoryReadResult | null> {
    const record = this.db.publicItem(id);
    if (!record || record.kind !== 'proposal') return null;
    return {
      record,
      ref: {
        kind: 'proposal_history',
        proposal_id: id,
        status: String(record.status),
        record_hash: sha256(canonicalJson(record)),
      },
    };
  }
  diagnostics(): Record<string, unknown> {
    const state = this.db.meta.engine_state,
      run = this.getActiveAnalysis();
    return {
      store_revision: this.db.meta.store_revision,
      mutation_seq: this.db.meta.mutation_seq,
      evidence: {
        pending: this.db.count('pending'),
        frozen: this.db.count('frozen'),
        consumed: this.db.count('consumed'),
      },
      active_analysis_run_id: state.active_analysis_run_id ?? null,
      next_due: state.next_due ?? null,
      aci_close_due_at: this.db.epoch('open')?.close_due_at ?? null,
      next_expiry_due: state.next_expiry_due ?? null,
      active_proposals: this.db.count('active_proposals'),
      capacity_deferred: run?.capacity_deferred.length ?? 0,
    };
  }
  /** Explicit audit/export only. Runtime consumers use purpose-specific reads. */
  snapshot(): ProposalStoreFileV1 {
    const epoch = this.db.epoch('open');
    return {
      schema_version: 1,
      store_revision: this.db.meta.store_revision,
      mutation_seq: this.db.meta.mutation_seq,
      activation: this.getActivation(),
      source_delivery: structuredClone(this.db.meta.source_delivery),
      engine_state: structuredClone(this.db.meta.engine_state),
      sources: this.db
        .all('SELECT data FROM sources ORDER BY source_key,generation')
        .map((r) => JSON.parse(String(r.data))),
      evidence: this.db
        .all('SELECT id FROM evidence ORDER BY seq')
        .map((r) => this.db.evidence(String(r.id)))
        .filter((r): r is EvidenceRecord => !!r),
      analysis_runs: this.db
        .all('SELECT data FROM analyses ORDER BY claimed_at,id')
        .map((r) => JSON.parse(String(r.data))),
      inbox_items: this.db
        .all('SELECT data FROM items WHERE legacy=0 ORDER BY created_at,id')
        .map((r) => JSON.parse(String(r.data))),
      run_commands: this.db
        .all('SELECT data FROM commands ORDER BY id')
        .map((r) => JSON.parse(String(r.data))),
      aci_epoch: epoch
        ? {
            epoch_id: epoch.epoch_id,
            started_at: epoch.started_at,
            close_due_at: epoch.close_due_at,
            last_effective_ingest: epoch.last_effective_ingest,
            nodes: this.db
              .all(
                'SELECT data FROM epoch_nodes WHERE epoch_id=? ORDER BY id',
                epoch.epoch_id,
              )
              .map((r) => JSON.parse(String(r.data))),
          }
        : null,
    };
  }
}
