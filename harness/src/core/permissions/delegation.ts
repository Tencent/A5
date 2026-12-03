import type { PermissionManager } from './manager.js';
import type { PermissionRule } from '@a5/sdk';
import type {
  DelegatedPermissionAuthority,
  PermissionHierarchy,
  ResolvedPermission,
  SessionPermissionGear,
} from './types.js';
import { ALLOW_EDIT_GEAR_TOOLS } from './types.js';
import { parsePattern } from './matcher.js';
import { AUTONOMOUS_FORBIDDEN_TOOL_NAMES } from '../subagent/tool-policy.js';

export function validateDelegatedPermissionAuthorities(
  ceiling: readonly PermissionRule[],
  authorities: readonly DelegatedPermissionAuthority[],
): void {
  const ceilingPatterns = new Set(ceiling.map((rule) => rule.pattern));
  const authorityPatterns = new Set<string>();
  for (const authority of authorities) {
    if (
      !authority
      || typeof authority.pattern !== 'string'
      || !ceilingPatterns.has(authority.pattern)
      || authorityPatterns.has(authority.pattern)
      || !['live', 'frozen', 'gear'].includes(authority.source)
      || (authority.source === 'gear' &&
          authority.gear !== 'allow_edit' && authority.gear !== 'bypass_permission')
      || (authority.source !== 'gear' && authority.gear !== undefined)
      || (authority.source === 'gear' && authority.gear === 'allow_edit' &&
          !ALLOW_EDIT_GEAR_TOOLS.has(parsePattern(authority.pattern).tool))
      || (
        authority.source_session_id !== undefined
        && (
          typeof authority.source_session_id !== 'string'
          || authority.source_session_id.length === 0
        )
      )
    ) {
      throw new Error('delegated permission authority is invalid');
    }
    authorityPatterns.add(authority.pattern);
  }
  if (authorityPatterns.size !== ceilingPatterns.size) {
    throw new Error('delegated permission authority is incomplete');
  }
}

/**
 * Prepare delegated authority without creating a second runtime checker.
 * Live rules remain in their original permission files; frozen rules alone
 * are staged into the execution session with their declared effect intact.
 * Every later tool call still goes through the ordinary
 * `PermissionManager.query(executionSessionId)` path.
  */
export async function prepareDelegatedPermissionSession(input: {
  manager: PermissionManager;
  executionSessionId: string;
  ceiling: readonly PermissionRule[];
  authorities?: readonly DelegatedPermissionAuthority[];
  assertActive?: () => void;
}): Promise<void> {
  try {
    if (input.authorities !== undefined) {
      validateDelegatedPermissionAuthorities(input.ceiling, input.authorities);
      input.manager.bindSessionPermissionSources(
        input.executionSessionId,
        [
          ...new Set(
            input.authorities.flatMap((authority) =>
              authority.source_session_id ? [authority.source_session_id] : [],
            ),
          ),
        ],
      );
      const gears = new Set(input.authorities
        .filter((authority) => authority.source === 'gear')
        .map((authority) => authority.gear!));
      if (gears.size > 1) throw new Error('conflicting inherited permission gears');
      for (const gear of gears) {
        input.manager.bindInheritedPermissionGear(input.executionSessionId, gear);
      }
    }
    const staged = input.authorities === undefined
      ? input.ceiling
      : input.ceiling.filter((rule) =>
          input.authorities!.some(
            (authority) =>
              authority.pattern === rule.pattern
              && authority.source === 'frozen',
          ),
        );
    for (const rule of staged) {
      input.assertActive?.();
      await input.manager.update(
        { effect: rule.effect, pattern: rule.pattern, scope: 'pattern' },
        {
          hierarchy: 'session',
          sessionId: input.executionSessionId,
          persist: false,
          grantedBy: 'plugin_install',
        },
      );
    }
  } catch (error) {
    try {
      await input.manager.clearSession(input.executionSessionId);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'delegated permission preparation and rollback both failed',
      );
    }
    throw error;
  }
}

export interface InheritedExecutionPermissions {
  ceiling: PermissionRule[];
  authorities: DelegatedPermissionAuthority[];
}

/** One creation-time snapshot shared by children and user scheduled tasks. */
export function inheritExecutionPermissions(input: {
  manager: PermissionManager;
  sourceSessionId?: string;
  visibleToolNames: readonly string[];
}): InheritedExecutionPermissions {
  const { manager, sourceSessionId } = input;
  const tools = new Set(input.visibleToolNames.filter(
    (name) => !AUTONOMOUS_FORBIDDEN_TOOL_NAMES.has(name),
  ));
  const rules = new Map<string, PermissionRule>();
  const authorities = new Map<string, DelegatedPermissionAuthority>();
  const normalize = (pattern: string): string => {
    const parsed = parsePattern(pattern);
    return parsed.argPattern === undefined ? `${parsed.tool}(*)` : pattern;
  };
  const add = (
    pattern: string,
    effect: 'allow' | 'deny',
    source: DelegatedPermissionAuthority['source'],
    gear?: SessionPermissionGear,
  ): void => {
    if (!tools.has(parsePattern(pattern).tool)) return;
    const normalized = normalize(pattern);
    if (rules.get(normalized)?.effect === 'deny' && effect === 'allow') return;
    rules.set(normalized, { pattern: normalized, effect });
    authorities.set(normalized, {
      pattern: normalized,
      source,
      ...(sourceSessionId ? { source_session_id: sourceSessionId } : {}),
      ...(gear ? { gear } : {}),
    });
  };
  for (const entry of manager.list('built-in').allow) {
    add(entry.pattern, 'allow', 'frozen');
  }
  const gear = sourceSessionId
    ? manager.sessionPermissionGear(sourceSessionId)
    : 'default';
  for (const tool of tools) {
    if (gear === 'bypass_permission' ||
        (gear === 'allow_edit' && ALLOW_EDIT_GEAR_TOOLS.has(tool))) {
      add(`${tool}(*)`, 'allow', 'gear', gear);
    }
  }
  for (const tier of ['session', 'workspace', 'user'] as const) {
    const sessions = tier === 'session'
      ? (sourceSessionId ? manager.permissionSourceSessionIds(sourceSessionId) : [])
      : [undefined];
    for (const session of sessions) {
      const set = manager.list(tier, session);
      for (const entry of set.allow) {
        // Defaults/gears remain authority after a redundant saved allow is removed.
        const existing = authorities.get(normalize(entry.pattern));
        if (existing && existing.source !== 'live') continue;
        add(entry.pattern, 'allow', 'live');
      }
      for (const entry of set.deny) add(entry.pattern, 'deny', 'live');
    }
  }
  const whollyDeniedTools = new Set([...rules.values()].filter((rule) => {
    const parsed = parsePattern(rule.pattern);
    return rule.effect === 'deny' && ['*', '**'].includes(parsed.argPattern ?? '*');
  }).map((rule) => parsePattern(rule.pattern).tool));
  const ceiling = [...rules.values()].filter((rule) =>
    rule.effect === 'deny' || !whollyDeniedTools.has(parsePattern(rule.pattern).tool),
  );
  return {
    ceiling,
    authorities: ceiling.map((rule) => authorities.get(rule.pattern)!),
  };
}

/** Persistent permission tiers consulted while validating delegated grants. */
export const DELEGATED_PERMISSION_HIERARCHIES = [
  'session',
  'workspace',
  'user',
] as const satisfies readonly PermissionHierarchy[];

export interface DelegatedPermissionGrantReview {
  pattern: string;
  resolved: ResolvedPermission;
  requiresUserReview: boolean;
}

/**
 * A delegated grant matched an existing deny and therefore cannot enter the
 * child/task-local approval flow. Callers translate the attached diagnostics
 * into their model-facing tool result at the ReAct boundary.
  */
export class DelegatedPermissionGrantDeniedError extends Error {
  constructor(public readonly review: DelegatedPermissionGrantReview) {
    super('delegated permission grant matched a saved deny');
    this.name = 'DelegatedPermissionGrantDeniedError';
  }
}

/** Bind a reviewed grant to either live permission files or explicit scope. */
export function authorityForDelegatedPermissionGrant(
  review: DelegatedPermissionGrantReview,
  sourceSessionId: string,
  userApproved: boolean,
): DelegatedPermissionAuthority {
  return {
    pattern: review.pattern,
    source: userApproved ? 'frozen' : 'live',
    source_session_id: sourceSessionId,
  };
}

/**
 * Validate one generated grant against the creating session's effective
 * authority without enumerating or copying any saved rule into the child.
  */
export function resolveDelegatedPermissionGrant(
  manager: Pick<PermissionManager, 'resolvePattern'>,
  sessionId: string,
  pattern: string,
): DelegatedPermissionGrantReview {
  const resolved = manager.resolvePattern(pattern, sessionId);
  return {
    pattern,
    resolved,
    requiresUserReview:
      resolved.decision !== 'deny' &&
      !(
        resolved.decision === 'allow' &&
        resolved.hierarchy !== undefined &&
        DELEGATED_PERMISSION_HIERARCHIES.some(
          (hierarchy) => hierarchy === resolved.hierarchy,
        )
      ),
  };
}

/** Metadata shared by the scheduled-task and sub-agent approval adapters. */
export function delegatedPermissionReviewMetadata(
  review: DelegatedPermissionGrantReview,
): Record<string, unknown> {
  const resolved = review.resolved;
  return {
    requested_pattern: review.pattern,
    status: resolved.decision === 'deny' ? 'matched_deny' : 'uncovered',
    effective_decision: resolved.decision,
    ...(resolved.hierarchy
      ? { matched_hierarchy: resolved.hierarchy }
      : {}),
    ...(resolved.matchedScope
      ? { matched_scope: resolved.matchedScope }
      : {}),
    ...(resolved.matchedPattern
      ? { matched_pattern: resolved.matchedPattern }
      : {}),
  };
}
