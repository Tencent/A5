import type { PermissionRule } from '@a5/sdk';
import { stableStringify } from '../permissions/matcher.js';
import { sha256 } from '../scheduler/agent/identity.js';

export interface AgentExecutionToolPolicyCapability {
  permission_ceiling: readonly PermissionRule[];
  visible_tool_names: readonly string[];
  tool_policy_revision: number;
}

/** Canonical digest shared by admission, durable records, and sessions. */
export function capabilityDigestForToolPolicy(
  capability: AgentExecutionToolPolicyCapability,
): string {
  return sha256(stableStringify(capability));
}
