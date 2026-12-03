import type { PermissionRule } from '@a5/sdk';
import { parsePattern } from '../permissions/matcher.js';

/**
 * Increment whenever the autonomous visibility derivation or the permanent
 * deny-set changes. The revision is audit metadata; authority still comes
 * exclusively from the frozen permission ceiling.
 */
export const AUTONOMOUS_TOOL_POLICY_REVISION = 3;

/** Controls for interactive parents or opted-in maintenance roots. */
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'spawn_subagent',
  'inspect_subagent',
  'cancel_subagent',
  'list_subagents',
]);

/** Meta-capabilities that no unattended/autonomous execution may receive. */
export const AUTONOMOUS_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SUBAGENT_TOOL_NAMES,
  // Retired public name remains reserved so a plugin cannot reclaim the old
  // control-plane capability and expose it to unattended executions.
  'wait_subagent',
  'scheduled_task',
  'request_user_input',
]);

/** Backwards-compatible name for callers. */
export const FORBIDDEN_SUBAGENT_TOOL_NAMES =
  AUTONOMOUS_FORBIDDEN_TOOL_NAMES;

export type AutonomousToolPolicyErrorReason =
  | 'unknown_tool'
  | 'forbidden_tool'
  | 'visible_manifest_mismatch';

export class AutonomousToolPolicyError extends Error {
  constructor(
    public readonly reason: AutonomousToolPolicyErrorReason,
    public readonly toolName: string,
    message: string,
  ) {
    super(message);
    this.name = 'AutonomousToolPolicyError';
  }
}

/** Derive model-visible names from allow rules only. Never an authority source. */
export function deriveAutonomousVisibleToolNames(
  ceiling: readonly PermissionRule[],
  options: { allowSubagentDelegation?: boolean } = {},
): string[] {
  const names = new Set<string>();
  for (const rule of ceiling) {
    if (rule.effect !== 'allow') continue;
    const toolName = parsePattern(rule.pattern).tool;
    if (AUTONOMOUS_FORBIDDEN_TOOL_NAMES.has(toolName)) {
      throw new AutonomousToolPolicyError(
        'forbidden_tool',
        toolName,
        `autonomous executions cannot be granted ${toolName}`,
      );
    }
    names.add(toolName);
  }
  if (options.allowSubagentDelegation) {
    for (const toolName of SUBAGENT_TOOL_NAMES) names.add(toolName);
  }
  return [...names].sort();
}

/**
 * Project the authoritative ceiling into the subset that is useful to show
 * beside the model's frozen tool schemas. This is prompt metadata only; the
 * complete ceiling remains the runtime authority source.
 */
export function permissionPatternsForVisibleTools(
  ceiling: readonly PermissionRule[],
  visibleToolNames: readonly string[],
): string[] {
  const visible = new Set(visibleToolNames);
  return ceiling
    .filter(
      (rule) =>
        rule.effect === 'allow' && visible.has(parsePattern(rule.pattern).tool),
    )
    .map((rule) => rule.pattern);
}

/**
 * Validate either a newly-derived manifest or a persisted frozen manifest
 * against the descriptors available in the current workspace registry.
 */
export function validateAutonomousVisibleToolNames(input: {
  ceiling: readonly PermissionRule[];
  registeredToolNames: ReadonlySet<string>;
  frozenVisibleToolNames?: readonly string[];
  /** Runtime restore may omit tools that disappeared after durable admission. */
  allowUnavailableFrozenToolNames?: boolean;
  /** Explicit maintenance-root authority, never inferred from grants. */
  allowSubagentDelegation?: boolean;
}): string[] {
  const derived = deriveAutonomousVisibleToolNames(input.ceiling, {
    ...(input.allowSubagentDelegation
      ? { allowSubagentDelegation: true }
      : {}),
  });
  let requested = derived;
  if (input.frozenVisibleToolNames !== undefined) {
    const frozen = [...new Set(input.frozenVisibleToolNames)].sort();
    if (
      frozen.length !== input.frozenVisibleToolNames.length ||
      frozen.some(
        (name, index) => name !== input.frozenVisibleToolNames?.[index],
      ) ||
      frozen.some((name) => !derived.includes(name))
    ) {
      const mismatch = firstManifestMismatch(derived, frozen);
      throw new AutonomousToolPolicyError(
        'visible_manifest_mismatch',
        mismatch,
        'frozen visible tool manifest does not match its permission ceiling',
      );
    }
    requested = frozen;
  }
  for (const toolName of requested) {
    if (
      input.frozenVisibleToolNames !== undefined &&
      !input.allowUnavailableFrozenToolNames &&
      !input.registeredToolNames.has(toolName)
    ) {
      throw new AutonomousToolPolicyError(
        'unknown_tool',
        toolName,
        `frozen visible tool is not registered: ${toolName}`,
      );
    }
  }
  return requested.filter((toolName) => input.registeredToolNames.has(toolName));
}

function firstManifestMismatch(derived: string[], frozen: string[]): string {
  for (const name of frozen) {
    if (!derived.includes(name)) return name;
  }
  return '<manifest>';
}
