import type { ProposalEvidenceMetrics } from '@a5/sdk';
import type {
  EvidenceRecord,
  ProposalCadence,
  ProposalPolicySnapshot,
  ReadinessSnapshot,
} from './types.js';

export interface CadencePolicy {
  quiet_ms: number;
  cooldown_ms: number;
  conversation: { turns: number; tokens: number };
  context: { structural: number; effective: number };
  knowledge: { items: number };
  safety_age_ms: number;
  output_cap: number;
  inbox_capacity: number;
  seen_ttl_ms: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const CADENCE_POLICIES: Record<ProposalCadence, CadencePolicy> = {
  frequent: {
    quiet_ms: 10 * MINUTE,
    cooldown_ms: HOUR,
    conversation: { turns: 3, tokens: 1_500 },
    context: { structural: 1, effective: 5 },
    knowledge: { items: 1 },
    safety_age_ms: 24 * HOUR,
    output_cap: 3,
    inbox_capacity: 6,
    seen_ttl_ms: 12 * HOUR,
  },
  balanced: {
    quiet_ms: 20 * MINUTE,
    cooldown_ms: 3 * HOUR,
    conversation: { turns: 5, tokens: 2_500 },
    context: { structural: 2, effective: 10 },
    knowledge: { items: 2 },
    safety_age_ms: 48 * HOUR,
    output_cap: 2,
    inbox_capacity: 4,
    seen_ttl_ms: 24 * HOUR,
  },
  low_interruption: {
    quiet_ms: 30 * MINUTE,
    cooldown_ms: 6 * HOUR,
    conversation: { turns: 8, tokens: 4_000 },
    context: { structural: 3, effective: 15 },
    knowledge: { items: 3 },
    safety_age_ms: 72 * HOUR,
    output_cap: 1,
    inbox_capacity: 2,
    seen_ttl_ms: 48 * HOUR,
  },
};

export function policySnapshot(
  cadence: ProposalCadence,
  claimedAt: string,
): ProposalPolicySnapshot {
  const policy = CADENCE_POLICIES[cadence];
  return {
    cadence,
    quiet_ms: policy.quiet_ms,
    cooldown_ms: policy.cooldown_ms,
    safety_age_ms: policy.safety_age_ms,
    output_cap: policy.output_cap,
    inbox_capacity: policy.inbox_capacity,
    seen_ttl_ms: policy.seen_ttl_ms,
    claimed_at: claimedAt,
  };
}

export function readinessFor(
  evidence: EvidenceRecord[],
  cadence: ProposalCadence,
  nowMs: number,
): ReadinessSnapshot {
  const policy = CADENCE_POLICIES[cadence];
  const totals = {
    conversation_turns: 0,
    conversation_tokens: 0,
    context_structural: 0,
    context_effective: 0,
    knowledge_items: 0,
  };
  let oldest: string | undefined;
  for (const record of evidence) {
    if (record.derived_from.length > 0 || !contributes(record.metrics)) continue;
    oldest = oldest === undefined || record.ingested_at < oldest
      ? record.ingested_at
      : oldest;
    switch (record.metrics.signal_class) {
      case 'conversation_activity':
        totals.conversation_turns += record.metrics.completed_turns;
        totals.conversation_tokens += record.metrics.user_text_tokens;
        break;
      case 'context_change':
        totals.context_structural += record.metrics.created + record.metrics.deleted;
        totals.context_effective +=
          record.metrics.created + record.metrics.changed + record.metrics.deleted;
        break;
      case 'knowledge_delta':
        totals.knowledge_items += record.metrics.net_new_items;
        break;
    }
  }
  const conversationReady =
    totals.conversation_turns >= policy.conversation.turns ||
    totals.conversation_tokens >= policy.conversation.tokens;
  const contextReady =
    totals.context_structural >= policy.context.structural ||
    totals.context_effective >= policy.context.effective;
  const knowledgeReady = totals.knowledge_items >= policy.knowledge.items;
  if (conversationReady || contextReady || knowledgeReady) {
    return { ready: true, reason: 'single_source', metrics: totals, ...(oldest ? { oldest_contributing_at: oldest } : {}) };
  }
  const halfReady = [
    totals.conversation_turns >= Math.ceil(policy.conversation.turns / 2) ||
      totals.conversation_tokens >= Math.ceil(policy.conversation.tokens / 2),
    totals.context_structural >= Math.ceil(policy.context.structural / 2) ||
      totals.context_effective >= Math.ceil(policy.context.effective / 2),
    totals.knowledge_items >= Math.ceil(policy.knowledge.items / 2),
  ].filter(Boolean).length;
  if (halfReady >= 2) {
    return { ready: true, reason: 'cross_source', metrics: totals, ...(oldest ? { oldest_contributing_at: oldest } : {}) };
  }
  if (oldest && nowMs - Date.parse(oldest) >= policy.safety_age_ms) {
    return { ready: true, reason: 'safety', metrics: totals, oldest_contributing_at: oldest };
  }
  return { ready: false, reason: 'not_ready', metrics: totals, ...(oldest ? { oldest_contributing_at: oldest } : {}) };
}

export function contributes(metrics: ProposalEvidenceMetrics): boolean {
  switch (metrics.signal_class) {
    case 'conversation_activity':
      return metrics.completed_turns > 0 || metrics.user_text_tokens > 0;
    case 'context_change':
      return metrics.created > 0 || metrics.changed > 0 || metrics.deleted > 0;
    case 'knowledge_delta':
      return metrics.net_new_items > 0;
  }
}
