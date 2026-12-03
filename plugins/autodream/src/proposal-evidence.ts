import {
  A5ErrorCode,
  extractA5Error,
  truncateCauseChain,
  type A5Error,
  type PublishEvidenceError,
} from '@a5/sdk';
import { pluginLog, publishProposalEvidence } from '@a5/sdk/runtime';
import { loadState, saveState } from './state.js';
import type { WorkspaceCtx } from './types.js';

export type ProposalEvidenceDrainPhase = 'before_maintenance' | 'after_maintenance';

function proposalPublishError(error: unknown): Partial<PublishEvidenceError> | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return undefined;
  const proposalError = (data as { proposal_error?: unknown }).proposal_error;
  return proposalError && typeof proposalError === 'object'
    ? proposalError as Partial<PublishEvidenceError>
    : undefined;
}

export function proposalEvidencePublishDisposition(
  error: unknown,
): 'retry' | 'discard' {
  return proposalPublishError(error)?.retryable === false
    ? 'discard'
    : 'retry';
}

export function proposalEvidenceErrorFields(error: unknown): Record<string, unknown> {
  const published = proposalPublishError(error);
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(typeof published?.code === 'string' ? { proposal_error_code: published.code } : {}),
    ...(typeof published?.retryable === 'boolean' ? { retryable: published.retryable } : {}),
  };
}

export function toProposalEvidenceLogError(error: unknown, depth = 0): A5Error {
  const structured = extractA5Error(error);
  if (structured) return truncateCauseChain({
    ...structured,
    retryable: proposalPublishError(error)?.retryable ?? structured.retryable,
  });
  const native = error instanceof Error ? error : new Error(String(error));
  return truncateCauseChain({
    code: A5ErrorCode.HARNESS_INTERNAL,
    source: 'plugin',
    retryable: proposalEvidencePublishDisposition(error) === 'retry',
    message: native.message,
    details: { scope: 'ipc', ...(native.stack ? { stack: native.stack } : {}) },
    ...(native.cause !== undefined && depth < 2
      ? { cause: toProposalEvidenceLogError(native.cause, depth + 1) }
      : {}),
  });
}

export async function drainPendingProposalEvidence(ws: WorkspaceCtx): Promise<void> {
  const state = await loadState(ws);
  if (!state?.pending_proposal_evidence?.length) return;
  const queue = state.pending_proposal_evidence;
  while (queue.length > 0) {
    const pending = queue[0]!;
    try {
      await publishProposalEvidence({
        source_id: 'autodream-workspace-knowledge',
        idempotency_key: pending.idempotency_key,
        occurred_at: pending.occurred_at,
        refs: [{
          kind: 'workspace_path',
          path: '.a5/memory',
          revision: {
            kind: 'git_range',
            ...(pending.from ? { from: pending.from } : {}),
            to: pending.to,
          },
        }],
        metrics: { net_new_items: pending.net_new_items },
        ...(pending.derived_from?.length ? { derived_from: pending.derived_from } : {}),
      });
    } catch (error) {
      const disposition = proposalEvidencePublishDisposition(error);
      pluginLog(disposition === 'retry' ? 'warn' : 'error',
        `autodream.proposal_evidence.${disposition === 'retry' ? 'pending' : 'discarded'}`,
        disposition === 'retry'
          ? 'retaining Proposal Evidence delivery for retry'
          : 'discarding non-retryable Proposal Evidence delivery', {
          workspace_id: ws.id,
          idempotency_key: pending.idempotency_key,
          ...proposalEvidenceErrorFields(error),
        }, toProposalEvidenceLogError(error));
      if (disposition === 'retry') throw error;
    }
    queue.shift();
    if (queue.length === 0) delete state.pending_proposal_evidence;
    await saveState(ws, state);
  }
}

/** Delivery failure is isolated from W/S/U; maintenance remains authoritative. */
export async function runWithProposalEvidenceDrains<T>(input: {
  drain: () => Promise<void>;
  maintain: () => Promise<T>;
  onDrainError: (
    error: unknown,
    phase: ProposalEvidenceDrainPhase,
  ) => void | Promise<void>;
}): Promise<T> {
  await drainBestEffort(input, 'before_maintenance');
  const result = await input.maintain();
  await drainBestEffort(input, 'after_maintenance');
  return result;
}

async function drainBestEffort(input: {
  drain: () => Promise<void>;
  onDrainError: (
    error: unknown,
    phase: ProposalEvidenceDrainPhase,
  ) => void | Promise<void>;
}, phase: ProposalEvidenceDrainPhase): Promise<void> {
  try {
    await input.drain();
  } catch (error) {
    await input.onDrainError(error, phase);
  }
}
