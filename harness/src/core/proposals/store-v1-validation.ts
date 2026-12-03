import {
  PROPOSAL_STORE_ERRORS,
  renderProposalStoreDetail,
} from '../../prompts.js';
import { CADENCE_POLICIES } from './policy.js';
import {
  validateStoredAnalysis,
  validateStoredCommand,
  validateStoredEvidence,
  validateStoredItem,
  validateStoredSource,
} from './store-record-validation.js';
import type { ProposalStoreFileV1 } from './types.js';

import { ProposalStoreCorruptionError } from './store-contract.js';
import {
  decimalSequence,
  exactStoreKeys,
  isRecord,
  nonEmptyString,
  runCommandIsBusy,
  validCadence,
  validIso,
} from './store-domain.js';
const STORE_SCHEMA_VERSION = 1;
export function validateStore(store: ProposalStoreFileV1): void {
  if (!isRecord(store))
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.PROPOSAL_STORE_MUST_BE_AN_OBJECT,
    );
  exactStoreKeys(
    store,
    [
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
    ],
    'Proposal store',
  );
  if (store.schema_version !== STORE_SCHEMA_VERSION)
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SCHEMA_VERSION,
    );
  for (const [name, value] of [
    ['store_revision', store.store_revision],
    ['mutation_seq', store.mutation_seq],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new ProposalStoreCorruptionError(
        renderProposalStoreDetail('INVALID', [name]),
      );
  }
  if (
    !isRecord(store.activation) ||
    !nonEmptyString(store.activation.activation_id) ||
    !validIso(store.activation.activated_at) ||
    typeof store.activation.session_high_watermark !== 'string' ||
    !decimalSequence(store.activation.aci_high_watermark)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_ACTIVATION_BARRIER,
    );
  exactStoreKeys(
    store.activation,
    [
      'activation_id',
      'activated_at',
      'session_high_watermark',
      'aci_high_watermark',
    ],
    'activation',
  );
  if (
    !isRecord(store.source_delivery) ||
    !decimalSequence(store.source_delivery.aci_applied_seq)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SOURCE_DELIVERY_CURSOR,
    );
  if (
    store.source_delivery.aci_last_delivery_hash !== undefined &&
    !/^[0-9a-f]{64}$/.test(store.source_delivery.aci_last_delivery_hash)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SOURCE_DELIVERY_HASH,
    );
  if (
    store.source_delivery.aci_generation !== undefined &&
    (!Number.isSafeInteger(store.source_delivery.aci_generation) ||
      store.source_delivery.aci_generation < 0)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_SOURCE_DELIVERY_GENERATION,
    );
  exactStoreKeys(
    store.source_delivery,
    ['aci_applied_seq', 'aci_generation', 'aci_last_delivery_hash'],
    'source delivery',
  );
  if (
    !Array.isArray(store.sources) ||
    !Array.isArray(store.evidence) ||
    !Array.isArray(store.analysis_runs) ||
    !Array.isArray(store.inbox_items) ||
    !Array.isArray(store.run_commands) ||
    !isRecord(store.engine_state)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_STORE_COLLECTIONS,
    );
  const unique = (values: string[], label: string): void => {
    if (new Set(values).size !== values.length)
      throw new ProposalStoreCorruptionError(
        renderProposalStoreDetail('DUPLICATE', [label]),
      );
  };
  for (const source of store.sources) validateStoredSource(source);
  unique(
    store.sources.map((source) => `${source.source_key}\n${source.generation}`),
    'source generation',
  );
  const activeSourceKeys = store.sources
    .filter((source) => source.retired_at === undefined)
    .map((source) => source.source_key);
  unique(activeSourceKeys, 'active source');
  unique(
    store.evidence.map((record) => record.evidence_id),
    'Evidence ID',
  );
  unique(
    store.evidence.map((record) => String(record.evidence_seq)),
    'Evidence sequence',
  );
  unique(
    store.evidence.map(
      (record) =>
        `${record.source_key}\n${record.source_generation}\n${record.idempotency_key}`,
    ),
    'Evidence idempotency key',
  );
  unique(
    store.analysis_runs.map((run) => run.analysis_run_id),
    'analysis ID',
  );
  unique(
    store.analysis_runs.map((run) => run.batch_fingerprint),
    'analysis fingerprint',
  );
  unique(
    store.inbox_items.map((item) => item.id),
    'Inbox ID',
  );
  unique(
    store.inbox_items.map((item) => String(item.item_mutation_seq)),
    'Inbox mutation sequence',
  );
  unique(
    store.run_commands.map((command) => command.command_id),
    'command ID',
  );
  unique(
    store.run_commands.map((command) => command.stable_run_nonce),
    'command nonce',
  );
  unique(
    store.run_commands.map(
      (command) => `${command.proposal_id}\n${command.request_id}`,
    ),
    'command request',
  );
  const sourcesByIdentity = new Map(
    store.sources.map((source) => [
      `${source.source_key}\n${source.generation}`,
      source,
    ]),
  );
  const evidenceIds = new Set(
    store.evidence.map((record) => record.evidence_id),
  );
  for (const record of store.evidence)
    validateStoredEvidence(
      record,
      sourcesByIdentity.get(
        `${record.source_key}\n${record.source_generation}`,
      ) ?? null,
      evidenceIds,
    );
  const analysisIds = new Set(
    store.analysis_runs.map((run) => run.analysis_run_id),
  );
  const analysisById = new Map(
    store.analysis_runs.map((run) => [run.analysis_run_id, run]),
  );
  for (const run of store.analysis_runs)
    validateStoredAnalysis(run, evidenceIds);
  const active = store.engine_state.active_analysis_run_id;
  if (active && !analysisIds.has(active))
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.ACTIVE_ANALYSIS_MISSING,
    );
  if (active) {
    const run = analysisById.get(active)!;
    if (run.status === 'succeeded')
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.ACTIVE_ANALYSIS_IS_TERMINAL,
      );
  }
  for (const run of store.analysis_runs) {
    if (run.status !== 'succeeded' && run.analysis_run_id !== active) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.NON_TERMINAL_ANALYSIS_IS_NOT_ACTIVE,
      );
    }
  }
  if (
    !validCadence(store.engine_state.effective_cadence) ||
    !validIso(store.engine_state.updated_at)
  )
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_ENGINE_STATE,
    );
  for (const timestamp of [
    store.engine_state.last_effective_ingest,
    store.engine_state.last_successful_analysis,
    store.engine_state.next_due,
    store.engine_state.next_expiry_due,
  ]) {
    if (timestamp !== undefined && !validIso(timestamp)) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_PROPOSAL_ENGINE_TIMESTAMP,
      );
    }
  }
  const inboxById = new Map(store.inbox_items.map((item) => [item.id, item]));
  for (const item of store.inbox_items)
    validateStoredItem(
      item,
      item.kind === 'proposal'
        ? (analysisById.get(item.analysis_run_id) ?? null)
        : null,
      evidenceIds,
      store.mutation_seq,
    );
  if (store.inbox_items.length > 0) {
    const latestMutation = Math.max(
      ...store.inbox_items.map((item) => item.item_mutation_seq),
    );
    if (latestMutation !== store.mutation_seq) {
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INBOX_MUTATION_SEQUENCE_DOES_NOT_REACH_WATERMARK,
      );
    }
  } else if (store.mutation_seq !== 0) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INBOX_MUTATION_WATERMARK_HAS_NO_ITEMS,
    );
  }
  const pendingByProposal = new Set<string>();
  for (const command of store.run_commands) {
    validateStoredCommand(command, inboxById.get(command.proposal_id));
    if (runCommandIsBusy(command)) {
      if (pendingByProposal.has(command.proposal_id))
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.MULTIPLE_PENDING_COMMANDS_FOR_PROPOSAL,
        );
      pendingByProposal.add(command.proposal_id);
    }
  }
  if (store.aci_epoch !== null) {
    const epoch = store.aci_epoch;
    if (
      !isRecord(epoch) ||
      !nonEmptyString(epoch.epoch_id) ||
      !validIso(epoch.started_at) ||
      !validIso(epoch.close_due_at) ||
      !validIso(epoch.last_effective_ingest) ||
      !Array.isArray(epoch.nodes) ||
      Date.parse(epoch.close_due_at) !==
        Date.parse(epoch.last_effective_ingest) +
          CADENCE_POLICIES[store.engine_state.effective_cadence].quiet_ms
    )
      throw new ProposalStoreCorruptionError(
        PROPOSAL_STORE_ERRORS.INVALID_ACI_EVIDENCE_EPOCH,
      );
    unique(
      epoch.nodes.map((node) => node.node_id),
      'ACI epoch node',
    );
    for (const node of epoch.nodes) {
      if (
        !nonEmptyString(node.node_id) ||
        typeof node.start_exists !== 'boolean' ||
        typeof node.end_exists !== 'boolean' ||
        !validIso(node.last_ingested_at)
      )
        throw new ProposalStoreCorruptionError(
          PROPOSAL_STORE_ERRORS.INVALID_ACI_EPOCH_NODE,
        );
    }
  }
  if (
    (store.source_delivery.aci_generation ?? 0) === 0 &&
    BigInt(store.source_delivery.aci_applied_seq || '0') <
      BigInt(store.activation.aci_high_watermark || '0')
  ) {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.ACI_CURSOR_IS_BELOW_ACTIVATION_WATERMARK,
    );
  }
}
