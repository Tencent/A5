import type {
  CoreInboxItem,
  CoreProposalRecord,
  ProposalEvidenceMetrics,
  ProposalSignalClass,
  SubmitProposalSynthesisInput,
} from '@a5/sdk';
import { createHash, randomUUID } from 'node:crypto';
import {
  PROPOSAL_STORE_ERRORS,
  renderProposalStoreDetail,
} from '../../prompts.js';
import { envPositiveInt } from '../../shared/env.js';
import type {
  AnalysisAttemptReceipt,
  AnalysisRunRecord,
  EvidenceSourceRecord,
  ProposalCadence,
  ProposalRunCommandRecord,
  ProposalStoreFileV1,
  StoredInboxItem,
  ValidatedProposalCandidate,
} from './types.js';

import type {
  ProposalEvidencePublisher,
  PublishEvidenceOptions,
} from './store-contract.js';
import {
  ProposalStoreConflictError,
  ProposalStoreCorruptionError,
} from './store-contract.js';
export function sourceKeyFor(
  publisher: ProposalEvidencePublisher,
  sourceId: string,
): string {
  return publisher.kind === 'core'
    ? `core/${sourceId}`
    : `plugin/${publisher.id}/${sourceId}`;
}

export function coreSource(
  sourceKey: string,
  sourceId: string,
  signalClass: ProposalSignalClass,
  createdAt: string,
): EvidenceSourceRecord {
  return {
    source_key: sourceKey,
    generation: 1,
    publisher: { kind: 'core', id: 'proposal-engine' },
    manifest_source_id: sourceId,
    signal_class: signalClass,
    definition:
      signalClass === 'conversation_activity'
        ? { user_text_token_estimator: 'a5_local_v1' }
        : {},
    created_at: createdAt,
  };
}

export function activeAnalysis(
  draft: ProposalStoreFileV1,
  runId: string,
): AnalysisRunRecord {
  if (draft.engine_state.active_analysis_run_id !== runId) {
    throw new ProposalStoreConflictError(
      PROPOSAL_STORE_ERRORS.ANALYSIS_DOES_NOT_OWN_THE_WORKSPACE_CLAIM,
    );
  }
  const run = draft.analysis_runs.find(
    (value) => value.analysis_run_id === runId,
  );
  if (!run || run.status === 'succeeded') {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.ACTIVE_ANALYSIS_RECORD_IS_MISSING_OR_TERMINAL,
    );
  }
  return run;
}

export function normalizeEvidenceInput(
  input: PublishEvidenceOptions['input'],
): Omit<PublishEvidenceOptions['input'], 'derived_from'> & {
  derived_from: string[];
} {
  return {
    idempotency_key: input.idempotency_key,
    occurred_at: input.occurred_at,
    refs: [...input.refs].sort((left, right) =>
      canonicalJson(left).localeCompare(canonicalJson(right)),
    ),
    metrics: structuredClone(input.metrics),
    derived_from: [...new Set(input.derived_from ?? [])].sort(),
  };
}

export function metricsForRun(
  draft: ProposalStoreFileV1,
  run: AnalysisRunRecord,
): ProposalEvidenceMetrics[] {
  const byId = new Map(
    draft.evidence.map((record) => [record.evidence_id, record]),
  );
  return run.evidence.map((entry) =>
    structuredClone(byId.get(entry.evidence_id)!.metrics),
  );
}

export function replaceAttempt(
  run: AnalysisRunRecord,
  receipt: AnalysisAttemptReceipt,
): void {
  const index = run.attempts.findIndex(
    (value) => value.attempt_no === receipt.attempt_no,
  );
  if (index >= 0) run.attempts[index] = receipt;
  else run.attempts.push(receipt);
}

export function submittedSynthesisSummary(
  submitted: SubmitProposalSynthesisInput,
): NonNullable<AnalysisAttemptReceipt['result']>['submitted_summary'] {
  return {
    proposal_count: submitted.proposals.length,
    content_hash: sha256(canonicalJson(submitted)),
  };
}

export function pruneAnalysisAttempts(run: AnalysisRunRecord): void {
  const retention =
    envPositiveInt('A5_PROPOSAL_ANALYSIS_ATTEMPT_RETENTION') ?? 8;
  if (run.attempts.length <= retention) return;
  const required = new Set(
    run.capacity_deferred.map((candidate) => candidate.attempt_no),
  );
  for (const attempt of [...run.attempts]
    .sort((left, right) => right.attempt_no - left.attempt_no)
    .slice(0, retention)) {
    required.add(attempt.attempt_no);
  }
  run.attempts = run.attempts.filter((attempt) =>
    required.has(attempt.attempt_no),
  );
}

export function validateCandidate(
  input: SubmitProposalSynthesisInput['proposals'][number],
  candidateIndex: number,
  batchIds: Set<string>,
  analysisRunId: string,
): ValidatedProposalCandidate {
  const title = input.title.trim();
  const body = input.body.trim();
  const whyNow = input.why_now.trim();
  if (!title || [...title].length > 120)
    throw new ProposalStoreConflictError(
      renderProposalStoreDetail('INVALID_TITLE_AT_PROPOSALS', [candidateIndex]),
    );
  if (!body || Buffer.byteLength(body, 'utf8') > 16 * 1024)
    throw new ProposalStoreConflictError(
      renderProposalStoreDetail('INVALID_BODY_AT_PROPOSALS', [candidateIndex]),
    );
  if (!whyNow || Buffer.byteLength(whyNow, 'utf8') > 4 * 1024)
    throw new ProposalStoreConflictError(
      renderProposalStoreDetail('INVALID_WHY_NOW_AT_PROPOSALS', [
        candidateIndex,
      ]),
    );
  const evidenceIds = [...new Set(input.evidence_ids)];
  if (
    evidenceIds.length < 1 ||
    evidenceIds.length > 32 ||
    evidenceIds.some((id) => !batchIds.has(id))
  ) {
    throw new ProposalStoreConflictError(
      renderProposalStoreDetail('INVALID_EVIDENCE_IDS_AT_PROPOSALS', [
        candidateIndex,
      ]),
    );
  }
  const fingerprint = intentFingerprint(title, body);
  return {
    candidate_index: candidateIndex,
    proposal_id: stableId('prop_', [analysisRunId, fingerprint]),
    intent_fingerprint: fingerprint,
    disposition: input.disposition,
    title,
    body,
    why_now: whyNow,
    evidence_ids: evidenceIds,
    ...(input.reconsidered_from
      ? { reconsidered_from: input.reconsidered_from }
      : {}),
  };
}

export function runCommandIsBusy(command: ProposalRunCommandRecord): boolean {
  return (
    command.state === 'pending_admission' ||
    command.state === 'legacy_accept_pending'
  );
}

export function proposalRecord(
  draft: ProposalStoreFileV1,
  run: AnalysisRunRecord,
  candidate: ValidatedProposalCandidate,
  createdAt: string,
): Extract<StoredInboxItem, { kind: 'proposal' }> {
  const related = relatedForEvidence(draft, candidate.evidence_ids);
  const actions = [
    ...related.sessions.map(({ session_id }) => ({
      type: 'open_session' as const,
      session_id,
    })),
    ...related.workspace_paths.map(({ path: workspacePath }) => ({
      type: 'open_workspace_path' as const,
      path: workspacePath,
    })),
    ...related.aci_nodes.map(({ node_id }) => ({
      type: 'inspect_aci_node' as const,
      node_id,
    })),
  ];
  return {
    id: candidate.proposal_id,
    kind: 'proposal',
    producer: { kind: 'core', id: 'proposal-engine' },
    created_at: createdAt,
    title: candidate.title,
    body: candidate.body,
    status: 'inbox',
    related,
    actions,
    disposition: candidate.disposition,
    analysis_run_id: run.analysis_run_id,
    evidence_ids: candidate.evidence_ids,
    why_now: candidate.why_now,
    ...(candidate.reconsidered_from
      ? { reconsidered_from: candidate.reconsidered_from }
      : {}),
    first_seen_at: null,
    expires_at: null,
    intent_fingerprint: candidate.intent_fingerprint,
    item_mutation_seq: draft.mutation_seq + 1,
  };
}

export function relatedForEvidence(
  draft: ProposalStoreFileV1,
  evidenceIds: string[],
): CoreProposalRecord['related'] {
  const refs = draft.evidence
    .filter((record) => evidenceIds.includes(record.evidence_id))
    .flatMap((record) => record.refs);
  const sessions = [
    ...new Set(
      refs
        .filter((ref) => ref.kind === 'session_turn')
        .map((ref) => ref.session_id),
    ),
  ]
    .sort()
    .slice(0, 32)
    .map((session_id) => ({ session_id }));
  const aciNodes = [
    ...new Set(
      refs.filter((ref) => ref.kind === 'aci_node').map((ref) => ref.node_id),
    ),
  ]
    .sort()
    .slice(0, 32)
    .map((node_id) => ({ node_id }));
  const workspacePaths = [
    ...new Set(
      refs
        .filter((ref) => ref.kind === 'workspace_path')
        .map((ref) => ref.path),
    ),
  ]
    .sort()
    .slice(0, 32)
    .map((workspacePath) => ({ path: workspacePath }));
  return { sessions, aci_nodes: aciNodes, workspace_paths: workspacePaths };
}

export function finalizeAnalysis(
  draft: ProposalStoreFileV1,
  run: AnalysisRunRecord,
  now: string,
): void {
  run.status = 'succeeded';
  run.succeeded_at = now;
  run.capacity_deferred = [];
  delete run.capacity_wait_since;
  delete run.retry_not_before;
  for (const evidence of run.evidence) evidence.consumed_at = now;
  for (const attempt of run.attempts) {
    if (!attempt.result?.submitted) continue;
    attempt.result.submitted_summary ??= submittedSynthesisSummary(
      attempt.result.submitted,
    );
    delete attempt.result.submitted;
  }
  draft.engine_state.last_successful_analysis = now;
  delete draft.engine_state.active_analysis_run_id;
}

export function bumpInboxMutation(
  draft: ProposalStoreFileV1,
  item: StoredInboxItem,
): void {
  draft.mutation_seq += 1;
  item.item_mutation_seq = draft.mutation_seq;
}

export function publicInboxItem(item: StoredInboxItem): CoreInboxItem {
  const { item_mutation_seq: _seq, ...rest } = item;
  if (rest.kind === 'proposal') {
    const { intent_fingerprint: _fingerprint, ...proposal } = rest;
    return proposal;
  }
  return rest;
}

export function normalizeLegacy(
  raw: Record<string, unknown>,
  bucket: string,
): Record<string, unknown> | null {
  if (
    typeof raw['id'] !== 'string' ||
    raw['id'].length === 0 ||
    typeof raw['created_at'] !== 'string' ||
    !Number.isFinite(Date.parse(raw['created_at'])) ||
    typeof raw['title'] !== 'string' ||
    raw['title'].trim().length === 0 ||
    typeof raw['body'] !== 'string'
  )
    return null;
  const status = bucket === 'archived' ? 'dismissed' : bucket;
  const actions = Array.isArray(raw['actions'])
    ? (raw['actions'] as Array<Record<string, unknown>>)
    : [];
  const isNotification =
    raw['source_plugin'] === 'scheduler' ||
    (actions.some((action) => action['type'] === 'open_session') &&
      actions.some((action) => action['type'] === 'dismiss'));
  return {
    ...raw,
    kind: isNotification ? 'notification' : 'proposal',
    status,
    ...(!isNotification && raw['disposition'] === undefined
      ? { disposition: 'suggest' }
      : {}),
  };
}

export function intentFingerprint(title: string, body: string): string {
  return sha256(
    `${title.normalize('NFKC').replace(/\s+/gu, ' ').trim()}\n` +
      body.normalize('NFKC').replace(/\s+/gu, ' ').trim(),
  );
}

export function normalizeIntentText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase();
}

export function retryDelayMs(
  workspaceId: string,
  runId: string,
  attempt: number,
): number {
  const base = Math.min(
    6 * 60 * 60_000,
    5 * 60_000 * 2 ** Math.max(0, attempt - 1),
  );
  const digest = createHash('sha256')
    .update(`${workspaceId}\n${runId}`)
    .digest();
  const unit = digest.readUInt32BE(0) / 0xffff_ffff;
  return Math.round(base * (0.8 + unit * 0.4));
}

export function uuidV7Like(nowMs: number): string {
  const time = Math.max(0, Math.floor(nowMs))
    .toString(16)
    .padStart(12, '0')
    .slice(-12);
  const random = randomUUID().replaceAll('-', '').slice(12);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(1, 4)}-${random.slice(4, 8)}-${random.slice(8, 20)}`;
}

export function stableId(prefix: string, parts: string[]): string {
  const digest = createHash('sha256')
    .update(parts.join('\u0000'), 'utf8')
    .digest()
    .subarray(0, 20);
  return `${prefix}${base32(digest)}`;
}

export function base32(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function exactStoreKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const names = new Set(allowed);
  if (Object.keys(value).some((key) => !names.has(key))) {
    throw new ProposalStoreCorruptionError(
      renderProposalStoreDetail('CONTAINS_UNKNOWN_FIELDS', [label]),
    );
  }
}

export function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function validIso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

export function decimalSequence(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
}

export function validSignalClass(value: unknown): value is ProposalSignalClass {
  return (
    value === 'conversation_activity' ||
    value === 'context_change' ||
    value === 'knowledge_delta'
  );
}

export function validCadence(value: unknown): value is ProposalCadence {
  return (
    value === 'frequent' || value === 'balanced' || value === 'low_interruption'
  );
}

export function validMetrics(value: unknown): value is ProposalEvidenceMetrics {
  if (!isRecord(value) || !validSignalClass(value['signal_class']))
    return false;
  const keys =
    value['signal_class'] === 'conversation_activity'
      ? ['completed_turns', 'user_text_tokens']
      : value['signal_class'] === 'context_change'
        ? ['created', 'changed', 'deleted']
        : ['net_new_items'];
  return keys.every(
    (key) => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0,
  );
}

export function validateEvidenceRef(value: unknown): void {
  if (!isRecord(value))
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_EVIDENCE_REF,
    );
  if (value['kind'] === 'session_turn') {
    if (
      !nonEmptyString(value['session_id']) ||
      !nonEmptyString(value['turn_id'])
    ) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_SESSION_EVIDENCE_REF,
      );
    }
    return;
  }
  if (value['kind'] === 'aci_node') {
    if (
      !nonEmptyString(value['node_id']) ||
      (value['revision'] !== undefined && !nonEmptyString(value['revision']))
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ACI_EVIDENCE_REF,
      );
    return;
  }
  if (value['kind'] === 'workspace_path') {
    if (!nonEmptyString(value['path']))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PATH_EVIDENCE_REF,
      );
    const revision = value['revision'];
    if (revision === undefined) return;
    if (!isRecord(revision))
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PATH_EVIDENCE_REVISION,
      );
    if (
      revision['kind'] === 'content_hash' &&
      nonEmptyString(revision['value'])
    )
      return;
    if (
      revision['kind'] === 'git_range' &&
      nonEmptyString(revision['to']) &&
      (revision['from'] === undefined || nonEmptyString(revision['from']))
    )
      return;
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_PATH_EVIDENCE_REVISION,
    );
  }
  throw new ProposalStoreCorruptionError(
    PROPOSAL_STORE_ERRORS.INVALID_EVIDENCE_REF_KIND,
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
