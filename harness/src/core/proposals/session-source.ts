import { countTokens } from '@a5/sdk/token';
import type { AdmissionJournal, AdmissionReceipt } from '../run/types.js';
import type { RunPersistence } from '../run/persist.js';
import type { Session } from '../session/persister.js';
import type { ProposalStore } from './store.js';

export function proposalAuthoredTextProjection(
  journal: Pick<
    AdmissionJournal,
    'user_text' | 'display_text' | 'consumed_user_steering'
  > | null,
): string {
  if (!journal) return '';
  return [
    journal.display_text ?? journal.user_text ?? '',
    ...(journal.consumed_user_steering ?? []),
  ].join('\n\n');
}

export function proposalUserTextTokens(
  journal: Pick<
    AdmissionJournal,
    'user_text' | 'display_text' | 'consumed_user_steering'
  > | null,
): number {
  return countTokens(proposalAuthoredTextProjection(journal));
}

export function proposalSessionDelivery(input: {
  activationId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  runId: string;
  occurredAt: string;
  journal: Pick<
    AdmissionJournal,
    'user_text' | 'display_text' | 'consumed_user_steering'
  > | null;
}): NonNullable<AdmissionReceipt['proposal_source_delivery']> {
  return {
    activation_id: input.activationId,
    workspace_id: input.workspaceId,
    session_id: input.sessionId,
    turn_id: input.turnId,
    run_id: input.runId,
    idempotency_key: `${input.activationId}:${input.runId}`,
    occurred_at: input.occurredAt,
    completed_turns: 1,
    user_text_tokens: proposalUserTextTokens(input.journal),
    state: 'pending',
  };
}

/**
 * Move every pending receipt for the current activation into the durable
 * Proposal store before the session can be archived or removed.
  */
export async function drainSessionProposalDeliveries(input: {
  persistence: RunPersistence;
  store: ProposalStore;
  session: Session;
  activationId: string;
}): Promise<number> {
  const pending = await input.persistence.listPendingProposalDeliveries(input.session);
  let delivered = 0;
  for (const entry of pending) {
    delivered += await publishSessionProposalDelivery({
      ...input,
      requestNonce: entry.request_nonce,
      delivery: entry.delivery,
    });
  }
  return delivered;
}

/** Deliver the just-committed receipt without rescanning every session/receipt. */
export async function drainSessionProposalDelivery(input: {
  persistence: RunPersistence;
  store: ProposalStore;
  session: Session;
  activationId: string;
  requestNonce: string;
}): Promise<number> {
  const receipt = await input.persistence.readReceipt(
    input.session,
    input.requestNonce,
  );
  const delivery = receipt?.proposal_source_delivery;
  if (!delivery || delivery.state !== 'pending') return 0;
  return publishSessionProposalDelivery({ ...input, delivery });
}

async function publishSessionProposalDelivery(input: {
  persistence: RunPersistence;
  store: ProposalStore;
  session: Session;
  activationId: string;
  requestNonce: string;
  delivery: NonNullable<AdmissionReceipt['proposal_source_delivery']>;
}): Promise<number> {
  const { delivery } = input;
  if (delivery.activation_id !== input.activationId) return 0;
  const result = await input.store.publishEvidence({
    publisher: { kind: 'core', id: 'proposal-engine' },
    sourceId: 'session',
    input: {
      idempotency_key: delivery.idempotency_key,
      occurred_at: delivery.occurred_at,
      refs: [{
        kind: 'session_turn',
        session_id: delivery.session_id,
        turn_id: delivery.turn_id,
      }],
      metrics: {
        signal_class: 'conversation_activity',
        completed_turns: delivery.completed_turns,
        user_text_tokens: delivery.user_text_tokens,
      },
    },
  });
  await input.persistence.acknowledgeProposalDelivery(
    input.session,
    input.requestNonce,
    result.evidence_id,
  );
  return 1;
}
