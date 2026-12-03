import {
  PROPOSAL_STORE_ERRORS,
  renderProposalStoreDetail,
} from '../../prompts.js';
import type {
  AnalysisRunRecord,
  EvidenceRecord,
  EvidenceSourceRecord,
  ProposalRunCommandRecord,
  StoredInboxItem,
} from './types.js';

import { ProposalStoreCorruptionError } from './store-contract.js';
import {
  isRecord,
  nonEmptyString,
  runCommandIsBusy,
  validIso,
  validMetrics,
  validSignalClass,
  validateEvidenceRef,
} from './store-domain.js';
const unique = (values: string[], label: string): void => {
  if (new Set(values).size !== values.length)
    throw new ProposalStoreCorruptionError(
      renderProposalStoreDetail('DUPLICATE', [label]),
    );
};
export function validateStoredSource(source: EvidenceSourceRecord): void {
  if (
    !isRecord(source) ||
    !nonEmptyString(source.source_key) ||
    !Number.isSafeInteger(source.generation) ||
    source.generation < 1 ||
    !isRecord(source.publisher) ||
    (source.publisher.kind !== 'core' && source.publisher.kind !== 'plugin') ||
    !nonEmptyString(source.publisher.id) ||
    !nonEmptyString(source.manifest_source_id) ||
    !validSignalClass(source.signal_class) ||
    !isRecord(source.definition) ||
    !validIso(source.created_at) ||
    (source.retired_at !== undefined && !validIso(source.retired_at))
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SOURCE_DEFINITION,
    );
  if (
    source.publisher.kind === 'core' &&
    source.publisher.id !== 'proposal-engine'
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_CORE_SOURCE_PUBLISHER,
    );
  }
  if (
    source.rate_limit !== undefined &&
    (source.publisher.kind !== 'plugin' ||
      !isRecord(source.rate_limit) ||
      typeof source.rate_limit.tokens !== 'number' ||
      !Number.isFinite(source.rate_limit.tokens) ||
      source.rate_limit.tokens < 0 ||
      source.rate_limit.tokens > 20 ||
      !validIso(source.rate_limit.updated_at))
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SOURCE_RATE_LIMIT,
    );
}
export function validateStoredEvidence(
  record: EvidenceRecord,
  sourceRecord: EvidenceSourceRecord | null,
  evidenceIds: ReadonlySet<string>,
): void {
  const sourcesByIdentity = new Map(
    sourceRecord
      ? [
          [
            `${sourceRecord.source_key}\n${sourceRecord.generation}`,
            sourceRecord,
          ],
        ]
      : [],
  );

  if (
    !isRecord(record) ||
    !nonEmptyString(record.evidence_id) ||
    !Number.isSafeInteger(record.evidence_seq) ||
    record.evidence_seq < 0 ||
    !nonEmptyString(record.source_key) ||
    !Number.isSafeInteger(record.source_generation) ||
    record.source_generation < 1 ||
    !nonEmptyString(record.idempotency_key) ||
    !nonEmptyString(record.canonical_payload_hash) ||
    !validIso(record.occurred_at) ||
    !validIso(record.ingested_at) ||
    !Array.isArray(record.refs) ||
    !Array.isArray(record.derived_from) ||
    record.derived_from.some((id) => !nonEmptyString(id)) ||
    !validMetrics(record.metrics)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_EVIDENCE_RECORD_2,
    );
  const source = sourcesByIdentity.get(
    `${record.source_key}\n${record.source_generation}`,
  );
  if (!source)
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.EVIDENCE_SOURCE_MISSING,
    );
  if (source.signal_class !== record.metrics.signal_class) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.EVIDENCE_SIGNAL_CLASS_MISMATCH,
    );
  }
  unique(record.derived_from, `Evidence derivation for ${record.evidence_id}`);
  for (const derived of record.derived_from)
    if (!evidenceIds.has(derived))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.DERIVED_EVIDENCE_MISSING,
      );
  if (record.derived_from.includes(record.evidence_id)) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.EVIDENCE_DERIVES_FROM_ITSELF,
    );
  }
  for (const ref of record.refs) validateEvidenceRef(ref);
}
export function validateStoredAnalysis(
  run: AnalysisRunRecord,
  evidenceIds: ReadonlySet<string>,
): void {
  if (
    !isRecord(run) ||
    !nonEmptyString(run.analysis_run_id) ||
    !['queued', 'running', 'retry_wait', 'capacity_wait', 'succeeded'].includes(
      run.status,
    ) ||
    run.operation !== 'analyze' ||
    !nonEmptyString(run.batch_fingerprint) ||
    !Array.isArray(run.evidence) ||
    !Number.isSafeInteger(run.attempt_count) ||
    run.attempt_count < 0 ||
    !Array.isArray(run.attempts) ||
    !Array.isArray(run.capacity_drains) ||
    !Array.isArray(run.capacity_deferred) ||
    !validIso(run.claimed_at) ||
    !isRecord(run.policy_snapshot)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_ANALYSIS_RECORD,
    );
  unique(
    run.evidence.map((entry) => entry.evidence_id),
    `analysis Evidence for ${run.analysis_run_id}`,
  );
  for (const evidence of run.evidence)
    if (!evidenceIds.has(evidence.evidence_id))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.ANALYSIS_EVIDENCE_MISSING,
      );
  unique(
    run.attempts.map((attempt) => String(attempt.attempt_no)),
    `attempt number for ${run.analysis_run_id}`,
  );
  for (const attempt of run.attempts) {
    if (
      attempt.analysis_run_id !== run.analysis_run_id ||
      !Number.isSafeInteger(attempt.attempt_no) ||
      attempt.attempt_no < 1 ||
      attempt.attempt_no > run.attempt_count ||
      !['running', 'failed', 'capacity_blocked', 'succeeded'].includes(
        attempt.status,
      ) ||
      !Array.isArray(attempt.evidence_ids) ||
      attempt.evidence_ids.length !== run.evidence.length ||
      attempt.evidence_ids.some(
        (id, index) => id !== run.evidence[index]?.evidence_id,
      ) ||
      !Number.isSafeInteger(attempt.duration_ms) ||
      attempt.duration_ms < 0
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ANALYSIS_ATTEMPT_RECEIPT,
      );
    if (
      attempt.result?.filtered.some(
        (entry) =>
          ![
            'exact_duplicate',
            'history_blocked',
            'invalid_reconsideration',
            'output_cap',
          ].includes(entry.reason),
      )
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_TERMINAL_FILTER_REASON,
      );
    }
    if (attempt.result) {
      const submitted = attempt.result.submitted;
      const summary = attempt.result.submitted_summary;
      if (!submitted && !summary) {
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.ANALYSIS_RESULT_HAS_NO_SUBMISSION_AUDIT,
        );
      }
      if (
        summary &&
        (!Number.isSafeInteger(summary.proposal_count) ||
          summary.proposal_count < 0 ||
          !/^[0-9a-f]{64}$/.test(summary.content_hash))
      ) {
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.INVALID_SUBMISSION_AUDIT_SUMMARY,
        );
      }
    }
  }
  if (run.status === 'capacity_wait' && run.capacity_deferred.length === 0)
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.CAPACITY_WAIT_WITHOUT_DEFERRED_CANDIDATES,
    );
  if (run.status !== 'capacity_wait' && run.capacity_deferred.length > 0)
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.DEFERRED_CANDIDATES_OUTSIDE_CAPACITY_WAIT,
    );
  if (
    run.status === 'succeeded' &&
    run.evidence.some((entry) => !entry.consumed_at)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.SUCCEEDED_ANALYSIS_HAS_UNCONSUMED_EVIDENCE,
    );
  if (
    run.status !== 'succeeded' &&
    run.evidence.some((entry) => entry.consumed_at !== undefined)
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.ACTIVE_ANALYSIS_CONSUMED_EVIDENCE,
    );
  }
  unique(
    run.capacity_deferred.map((candidate) => candidate.proposal_id),
    `deferred Proposal for ${run.analysis_run_id}`,
  );
  unique(
    run.capacity_deferred.map((candidate) => String(candidate.candidate_index)),
    `deferred candidate index for ${run.analysis_run_id}`,
  );
  const batchIds = new Set(run.evidence.map((entry) => entry.evidence_id));
  const attemptsByNumber = new Map(
    run.attempts.map((attempt) => [attempt.attempt_no, attempt]),
  );
  for (const candidate of run.capacity_deferred) {
    if (
      !Number.isSafeInteger(candidate.attempt_no) ||
      candidate.attempt_no < 1 ||
      !Number.isSafeInteger(candidate.candidate_index) ||
      candidate.candidate_index < 0 ||
      !Array.isArray(candidate.evidence_ids) ||
      candidate.evidence_ids.some((id) => !batchIds.has(id))
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_DEFERRED_CANDIDATE,
      );
    const receipt = attemptsByNumber.get(candidate.attempt_no);
    const submitted =
      receipt?.result?.submitted?.proposals[candidate.candidate_index];
    if (
      receipt?.status !== 'capacity_blocked' ||
      !receipt.result?.capacity_deferred_candidate_indexes.includes(
        candidate.candidate_index,
      ) ||
      !submitted ||
      submitted.title.trim() !== candidate.title ||
      submitted.body.trim() !== candidate.body ||
      submitted.why_now.trim() !== candidate.why_now
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.DEFERRED_CANDIDATE_DOES_NOT_RECONCILE_TO_RECEIPT,
      );
  }
  unique(
    run.capacity_drains.map((receipt) => String(receipt.drain_no)),
    `capacity drain number for ${run.analysis_run_id}`,
  );
  for (const receipt of run.capacity_drains) {
    if (
      !Number.isSafeInteger(receipt.drain_no) ||
      receipt.drain_no < 1 ||
      !validIso(receipt.committed_at)
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_CAPACITY_DRAIN_RECEIPT,
      );
    }
  }
}
export function validateStoredItem(
  item: StoredInboxItem,
  run: AnalysisRunRecord | null,
  evidenceIds: ReadonlySet<string>,
  mutationSeq: number,
): void {
  const analysisIds = new Set(run ? [run.analysis_run_id] : []);
  const analysisById = new Map(run ? [[run.analysis_run_id, run]] : []);
  const store = { mutation_seq: mutationSeq };

  if (
    !isRecord(item) ||
    !nonEmptyString(item.id) ||
    (item.kind !== 'proposal' && item.kind !== 'notification') ||
    !validIso(item.created_at) ||
    !nonEmptyString(item.title) ||
    typeof item.body !== 'string' ||
    !['inbox', 'accepted', 'rejected', 'dismissed'].includes(item.status) ||
    !Number.isSafeInteger(item.item_mutation_seq) ||
    item.item_mutation_seq < 1 ||
    item.item_mutation_seq > store.mutation_seq ||
    !isRecord(item.producer) ||
    item.producer.kind !== 'core'
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_INBOX_ITEM,
    );
  if (item.kind === 'proposal') {
    if (
      item.producer.id !== 'proposal-engine' ||
      !nonEmptyString(item.intent_fingerprint) ||
      !nonEmptyString(item.why_now) ||
      !Array.isArray(item.evidence_ids) ||
      (item.first_seen_at !== null && !validIso(item.first_seen_at)) ||
      (item.expires_at !== null && !validIso(item.expires_at)) ||
      (item.first_seen_at === null) !== (item.expires_at === null)
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_INBOX_ITEM,
      );
    if (!analysisIds.has(item.analysis_run_id))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_ANALYSIS_MISSING,
      );
    if (!item.evidence_ids.every((id) => evidenceIds.has(id)))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_EVIDENCE_MISSING_2,
      );
    if (!item.intent_fingerprint)
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.PROPOSAL_FINGERPRINT_MISSING,
      );
    const producingRun = analysisById.get(item.analysis_run_id)!;
    if (producingRun.status !== 'succeeded') {
      const persisted =
        producingRun.attempts.some((attempt) =>
          attempt.result?.persisted_proposal_ids.includes(item.id),
        ) ||
        producingRun.capacity_drains.some((receipt) =>
          receipt.persisted_proposal_ids.includes(item.id),
        );
      if (
        producingRun.status !== 'capacity_wait' ||
        !persisted ||
        producingRun.capacity_deferred.some(
          (candidate) => candidate.proposal_id === item.id,
        )
      )
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.PROPOSAL_PRODUCING_ANALYSIS_IS_NOT_COMMITTED,
        );
    }
    if (item.status === 'inbox' && item.resolution !== undefined) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INBOX_PROPOSAL_HAS_A_TERMINAL_RESOLUTION,
      );
    }
    if (
      item.status !== 'inbox' &&
      (!item.resolution || !validIso(item.resolution.at))
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.TERMINAL_PROPOSAL_LACKS_RESOLUTION,
      );
    }
  } else if (
    'intent_fingerprint' in item ||
    'first_seen_at' in item ||
    'expires_at' in item
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.NOTIFICATION_CONTAINS_PROPOSAL_ONLY_FIELDS,
    );
  } else if (
    item.producer.id !== 'scheduler' ||
    item.notification_type !== 'scheduled_run_terminal'
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SCHEDULER_NOTIFICATION,
    );
  }
}
export function validateStoredCommand(
  command: ProposalRunCommandRecord,
  targetRecord: StoredInboxItem | undefined,
): void {
  const inboxById = new Map(
    targetRecord ? [[targetRecord.id, targetRecord]] : [],
  );
  const pendingByProposal = new Set<string>();

  const targetKind = command.target_kind ?? 'store';
  if (
    !isRecord(command) ||
    !nonEmptyString(command.command_id) ||
    !nonEmptyString(command.proposal_id) ||
    !nonEmptyString(command.request_id) ||
    !nonEmptyString(command.payload_fingerprint) ||
    !nonEmptyString(command.target_session_id) ||
    !nonEmptyString(command.submitted_text) ||
    typeof command.was_edited !== 'boolean' ||
    !nonEmptyString(command.stable_run_nonce) ||
    (targetKind !== 'store' && targetKind !== 'legacy') ||
    ![
      'pending_admission',
      'legacy_accept_pending',
      'admitted',
      'failed',
    ].includes(command.state) ||
    !validIso(command.created_at) ||
    !validIso(command.updated_at)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_RUN_COMMAND,
    );
  const target = inboxById.get(command.proposal_id);
  if (targetKind === 'store' && (!target || target.kind !== 'proposal')) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.RUN_COMMAND_TARGET_MISSING,
    );
  }
  if (targetKind === 'legacy' && target) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.LEGACY_RUN_COMMAND_COLLIDES_WITH_STORE_TARGET,
    );
  }
  if (
    command.legacy_sync_attempts !== undefined &&
    (!Number.isSafeInteger(command.legacy_sync_attempts) ||
      command.legacy_sync_attempts < 1)
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_LEGACY_SYNC_ATTEMPT_COUNT,
    );
  }
  if (
    (command.legacy_sync_pending !== undefined ||
      command.legacy_sync_attempts !== undefined ||
      command.legacy_sync_error_code !== undefined) &&
    (targetKind !== 'legacy' || command.state !== 'admitted')
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.LEGACY_SYNC_STATE_IS_ATTACHED_TO_AN_INVALID_COMMAND,
    );
  }
  if (runCommandIsBusy(command)) {
    if (pendingByProposal.has(command.proposal_id)) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.MULTIPLE_PENDING_COMMANDS_FOR_PROPOSAL,
      );
    }
    pendingByProposal.add(command.proposal_id);
    if (
      (command.state === 'pending_admission' && command.run_id !== undefined) ||
      (command.state === 'legacy_accept_pending' &&
        !nonEmptyString(command.run_id)) ||
      command.error_code !== undefined ||
      (command.state === 'legacy_accept_pending' && targetKind !== 'legacy') ||
      (targetKind === 'store' && target?.status !== 'inbox')
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PENDING_RUN_COMMAND_STATE,
      );
    }
  } else if (command.state === 'admitted') {
    if (
      !nonEmptyString(command.run_id) ||
      command.error_code !== undefined ||
      (targetKind === 'store' && target?.status !== 'accepted') ||
      (command.legacy_sync_pending === true &&
        (!nonEmptyString(command.legacy_sync_error_code) ||
          command.legacy_sync_attempts === undefined)) ||
      (command.legacy_sync_pending !== true &&
        command.legacy_sync_error_code !== undefined)
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ADMITTED_RUN_COMMAND_STATE,
      );
    }
  } else if (
    !nonEmptyString(command.error_code) ||
    command.run_id !== undefined
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_FAILED_RUN_COMMAND_STATE,
    );
  }
}
