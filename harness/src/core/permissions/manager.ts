// PermissionManager — coordinates the five-tier permission hierarchy.
//
// Tiers, in declaration order:
//
//   built-in → once → session → workspace → user
//
// The order does not decide the verdict (see the conflict rule below), but
// `matchedHierarchy` is **not** merely cosmetic: `delegation.ts` reads it to
// decide whether a delegated grant is admitted as revocable `live` authority or
// frozen onto the child/task. That is why a writable tier's match is preferred
// over a `built-in` match within one effect pass.
//
// Conflict rule: **deny wins over allow, across all tiers**.
//   1. Scan every tier for a matching `deny` entry. If any tier matches, the
//      verdict is `deny`.
//   2. Otherwise, scan every tier for a matching `allow` entry. If any tier
//      matches, the verdict is `allow`.
//   3. Otherwise, the verdict is `unknown` and the runtime must escalate
//      (prompt the user, or deny + Inbox for autonomous sessions).
//
// Because the deny pass precedes the allow pass, the `built-in` tier's
// position at the head of the order does *not* make it authoritative: one
// deny at any tier overrides every built-in allow.
//
// Within a single tier, the legacy first-match-wins ordering is still used
// to pick *which* entry produced the match (so `matchedPattern` /
// `matchedHierarchy` remain meaningful). Across tiers, the first tier
// (in declaration order) whose deny/allow bucket matches wins the
// `matchedHierarchy` field, but the *decision* itself is purely
// deny-beats-allow regardless of tier specificity.
//
// Persistence:
//   built-in   — process constant, allow-only, no write path.
//   once       — in-memory only, lives in `PermissionsStore.onceBuckets`.
//   session    — `<workspace>/.a5/permissions.json` under `sessions[].*`.
//   workspace  — workspace file, top-level `workspace.{allow,deny}` block.
//   user       — `$XDG_CONFIG_HOME/a5/permissions.json`.
//
// This module is the seam where the runtime (prompter, the
// ACP `_a5/permissions/*` handler, the autonomous runner's grant staging)
// reaches the layered model. It does *not* talk to ACP / GUI directly — it
// returns decisions that the runtime then maps onto user prompts and ACP
// `requestPermission` outcomes.

import {
  builtinPermissionRuleSet,
  DEFAULT_SESSION_PERMISSION_GEAR,
  PERMISSION_HIERARCHY_ORDER,
  type PermissionDecision,
  type PermissionGrantInput,
  type PermissionGrantedBy,
  type PermissionHierarchy,
  type PermissionRuleSet,
  type ResolvedPermission,
  type SessionPermissionGear,
} from './types.js';
import { PermissionsStore } from './store.js';
import { UserPermissionsStore } from './user_store.js';
import { match } from './matcher.js';
import { subsumes } from './subsumption.js';
import type { PermissionRule } from '@a5/sdk';
import type { LogWriter } from '../logging/index.js';

export interface PermissionManagerOptions {
  workspaceRoot: string;
  /**
   * Optional default sessionId used by `query()` / `update()` when callers
   * don't pass one explicitly. Set on per-session manager instances.
 */
  sessionId?: string;
  /**
   * Inject a pre-built UserPermissionsStore so multiple managers across
   * workspaces can share a single XDG file watcher. When omitted, the
   * manager owns its own user store.
 */
  userStore?: UserPermissionsStore;
  /**
   * Optional LogWriter for `permission.grant` audit lines. Forwarded to
   * both the workspace store and (when we own it) the user store. Replaces
   * the on-disk `history[]` array used by older schema versions.
 */
  log?: LogWriter;
}

export interface ManagerUpdateOptions {
  hierarchy: PermissionHierarchy;
  /** Required when `hierarchy === 'once' | 'session'`. Falls back to default. */
  sessionId?: string;
  /** Workspace/user/session writes default to true; once is always false. */
  persist?: boolean;
  grantedBy?: PermissionGrantedBy;
}

export interface ManagerRemoveOptions {
  hierarchy: PermissionHierarchy;
  sessionId?: string;
  persist?: boolean;
}

export interface PermissionQueryOptions {
  /**
 * Whether the `built-in` default grant set participates. Defaults to `true`.
 * Pass `false` for **unattended** callers (autonomous / scheduled /
 * sub-agent execution). Built-in defaults exist to spare an *attended* user
 * repeated prompts; an autonomous session never prompts, so letting the tier
 * answer for it would install a permission *floor* beneath unattended work —
 * capability nobody granted, and, worse, capability that survives the user
 * revoking the `live` grant that actually authorized the run. The autonomous ceiling still bounds such a run from above, but
 * the ceiling is an upper bound, not a grant.
  */
  includeBuiltin?: boolean;
}

export class PermissionManager {
  readonly workspaceStore: PermissionsStore;
  readonly userStore: UserPermissionsStore;
  /** Whether we own the user store and must close it on shutdown. */
  private readonly ownsUserStore: boolean;
  private readonly defaultSessionId?: string;
  /**
   * Execution session → persistent source-session buckets. This is an
   * in-memory alias only; rules remain owned by their existing files and are
   * resolved by the normal deny-first hierarchy on every query.
 */
  private readonly sessionPermissionSources = new Map<string, string[]>();
  /**
   * Interactive sessions with a non-default permission gear.
   * In-memory and session-keyed, matching the `once` tier's lifetime. Absent
   * means `default`.
 */
  private readonly gearBySession = new Map<string, SessionPermissionGear>();
  private readonly inheritedGearBySession = new Map<string, SessionPermissionGear>();

  constructor(options: PermissionManagerOptions) {
    this.workspaceStore = new PermissionsStore(options.workspaceRoot);
    if (options.userStore) {
      this.userStore = options.userStore;
      this.ownsUserStore = false;
    } else {
      this.userStore = new UserPermissionsStore();
      this.ownsUserStore = true;
    }
    if (options.log) {
      this.workspaceStore.setLogger(options.log);
      // Only set the user-store logger when we own the instance — otherwise
      // a shared XDG store would have its logger clobbered by every workspace
      // manager, and the daemon wires its own logger at construction time.
      if (this.ownsUserStore) this.userStore.setLogger(options.log);
    }
    if (options.sessionId !== undefined) {
      this.defaultSessionId = options.sessionId;
    }
  }

  /** Initialise both stores (load files + start watchers). */
  async initialize(): Promise<void> {
    const inits: Promise<void>[] = [this.workspaceStore.load()];
    if (this.ownsUserStore) inits.push(this.userStore.load());
    await Promise.all(inits);
  }

  // ── querying ───────────────────────────────────────────────────────────

  /**
   * Run the cross-tier resolver and return its decision.
   *
   * Semantics (deny beats allow, regardless of tier):
   *   1. If *any* tier has a matching `deny` rule → `deny`
   *   2. Else if *any* tier has a matching `allow` rule → `allow`
   *   3. Else → `unknown`
   *
   * `sessionId` defaults to the manager's default; pass explicitly when
   * checking on behalf of another session. Pass `null` to disable
   * once/session lookups entirely.
 */
  query(
    ruleStr: string,
    sessionId?: string | null,
    opts: PermissionQueryOptions = {},
  ): PermissionDecision {
    return this.resolve(ruleStr, sessionId, opts).decision;
  }

  /**
   * Same as `query()` but also returns *which* tier (and which pattern)
   * produced the verdict. Used by audit logs / GUI badges.
   *
   * The decision itself is decided by the cross-tier deny-beats-allow rule
   * (see `query()`). The `hierarchy` / `matchedPattern` fields report the
   * first tier (in declaration order: once → session → workspace → user)
   * whose bucket actually contained the winning entry — they're purely
   * diagnostic and don't affect the decision.
 */
  resolve(
    ruleStr: string,
    sessionId?: string | null,
    opts: PermissionQueryOptions = {},
  ): ResolvedPermission {
    return this.resolveWith(ruleStr, sessionId, matchesConcreteRule, opts);
  }

  /**
   * Resolve pattern-shaped authority against the saved permission patterns.
   * A saved rule matches only when it subsumes the entire requested pattern;
   * narrower saved allows therefore cannot authorize broader grants.
   *
   * The hierarchy and conflict semantics are identical to `resolve()`:
   * covering denies across any tier win before covering allows are considered.
 */
  resolvePattern(
    patternStr: string,
    sessionId?: string | null,
    opts: PermissionQueryOptions = {},
  ): ResolvedPermission {
    return this.resolveWith(
      patternStr,
      sessionId,
      subsumesRequestedPattern,
      opts,
    );
  }

  /**
   * Convenience: which tier (if any) currently rules on this string?
   * `null` when no tier matches (i.e. the runtime has to prompt).
   *
   * Takes the same `PermissionQueryOptions` as `resolve()`: an unattended
   * caller must be able to exclude the `built-in` tier here too, rather than
   * silently inheriting the default grant set.
 */
  getEffectiveHierarchy(
    ruleStr: string,
    sessionId?: string | null,
    opts: PermissionQueryOptions = {},
  ): PermissionHierarchy | null {
    const r = this.resolve(ruleStr, sessionId, opts);
    return r.hierarchy ?? null;
  }

  // ── mutating ───────────────────────────────────────────────────────────

  async update(
    grant: PermissionGrantInput,
    opts: ManagerUpdateOptions,
  ): Promise<{ applied: boolean }> {
    const rule: PermissionRule = { effect: grant.effect, pattern: grant.pattern };

    switch (opts.hierarchy) {
      case 'built-in':
        // The built-in tier has no write path.
        return { applied: false };

      case 'once':
        return this.workspaceStore.update(rule, {
          persist: false,
          hierarchy: 'once',
          sessionId: opts.sessionId ?? this.defaultSessionId,
          grantedBy: opts.grantedBy ?? 'user',
        });

      case 'session':
        return this.workspaceStore.update(rule, {
          persist: opts.persist ?? true,
          hierarchy: 'session',
          sessionId: opts.sessionId ?? this.defaultSessionId,
          grantedBy: opts.grantedBy ?? 'user',
        });

      case 'workspace':
        return this.workspaceStore.update(rule, {
          persist: opts.persist ?? true,
          hierarchy: 'workspace',
          grantedBy: opts.grantedBy ?? 'user',
        });

      case 'user':
        return this.userStore.update(rule, {
          persist: opts.persist ?? true,
          grantedBy: opts.grantedBy ?? 'user',
        });

      default:
        return { applied: false };
    }
  }

  async remove(
    rule: PermissionRule,
    opts: ManagerRemoveOptions,
  ): Promise<{ applied: boolean }> {
    switch (opts.hierarchy) {
      case 'built-in':
        // Nothing to remove; overriding a built-in allow is
        // done by adding a deny at a writable tier.
        return { applied: false };
      case 'once':
        return this.workspaceStore.remove(rule, {
          hierarchy: 'once',
          sessionId: opts.sessionId ?? this.defaultSessionId,
        });
      case 'session':
        return this.workspaceStore.remove(rule, {
          hierarchy: 'session',
          sessionId: opts.sessionId ?? this.defaultSessionId,
          persist: opts.persist ?? true,
        });
      case 'workspace':
        return this.workspaceStore.remove(rule, {
          hierarchy: 'workspace',
          persist: opts.persist ?? true,
        });
      case 'user':
        return this.userStore.remove(rule, { persist: opts.persist ?? true });
      default:
        return { applied: false };
    }
  }

  // ── enumeration ────────────────────────────────────────────────────────

  /**
   * Snapshot the rules at a given tier. Useful for the GUI ("show me what's
   * granted at the workspace level") and for tests. `sessionId` falls back
   * to the manager's default when omitted; tiers that need it but get none
   * return an empty set.
 */
  list(tier: PermissionHierarchy, sessionId?: string): PermissionRuleSet {
    const sid = sessionId ?? this.defaultSessionId;
    return this.snapshotTier(tier, sid) ?? { allow: [], deny: [] };
  }

  /** Drop all once + persisted-session rules for a session. */
  async clearSession(sessionId?: string): Promise<void> {
    const sid = sessionId ?? this.defaultSessionId;
    if (!sid) return;
    const priorSources = this.sessionPermissionSources.get(sid);
    const priorGear = this.gearBySession.get(sid);
    this.sessionPermissionSources.delete(sid);
    this.gearBySession.delete(sid);
    const priorInheritedGear = this.inheritedGearBySession.get(sid);
    this.inheritedGearBySession.delete(sid);
    try {
      await this.workspaceStore.clearSession(sid);
    } catch (error) {
      if (priorSources) this.sessionPermissionSources.set(sid, priorSources);
      if (priorGear) this.gearBySession.set(sid, priorGear);
      if (priorInheritedGear) this.inheritedGearBySession.set(sid, priorInheritedGear);
      throw error;
    }
  }

  /**
   * Make existing persistent session buckets part of `sessionId`'s ordinary
   * permission query. `once` rules are deliberately not inherited.
 */
  bindSessionPermissionSources(
    sessionId: string,
    sourceSessionIds: readonly string[],
  ): void {
    const sources = [
      ...new Set(
        sourceSessionIds.filter(
          (sourceSessionId) =>
            sourceSessionId.length > 0 && sourceSessionId !== sessionId,
        ),
      ),
    ];
    if (sources.length === 0) {
      this.sessionPermissionSources.delete(sessionId);
      return;
    }
    this.sessionPermissionSources.set(sessionId, sources);
  }

  /** Drop all once-tier rules for every session. */
  clearOnceRules(): void {
    this.workspaceStore.clearOnceRules();
  }

  // ── session permission gear────────────────────────────

  /**
   * Set one interactive session's permission gear.
   *
   * The gear is stored alongside the `once` tier — in memory, keyed by
   * session, never written to disk — because `DELEGATED_PERMISSION_HIERARCHIES`
   * deliberately excludes `once`. That exclusion is what keeps a gear from
   * becoming covering authority for a scheduled task or sub-agent grant, which
   * would otherwise let an interactive convenience setting escape into
   * unattended execution.
   *
   * Deliberately *not* implemented by staging wildcard allow rules: a
   * `bash(**)`- or `edit(**)`-shaped rule would participate in
   * `resolvePattern()` subsumption, report a useless `matchedPattern`, and
   * satisfy the per-segment allow fast path.
   * Gears are a decision-time branch instead.
   *
   * This setter remains interactive-only. Explicit delegation snapshots use
   * bindInheritedPermissionGear(), preserving the runtime path checks without
   * turning a gear into a saved allow.
 */
  setSessionPermissionGear(
    sessionId: string,
    gear: SessionPermissionGear,
  ): void {
    if (!sessionId) return;
    if (gear === DEFAULT_SESSION_PERMISSION_GEAR) {
      this.gearBySession.delete(sessionId);
      return;
    }
    this.gearBySession.set(sessionId, gear);
  }

  /** The session's current gear; `default` when unset. */
  sessionPermissionGear(sessionId?: string | null): SessionPermissionGear {
    if (!sessionId) return DEFAULT_SESSION_PERMISSION_GEAR;
    return (
      this.gearBySession.get(sessionId) ?? DEFAULT_SESSION_PERMISSION_GEAR
    );
  }

  bindInheritedPermissionGear(sessionId: string, gear: SessionPermissionGear): void {
    this.inheritedGearBySession.set(sessionId, gear);
  }

  inheritedPermissionGear(sessionId: string): SessionPermissionGear {
    return this.inheritedGearBySession.get(sessionId) ?? 'default';
  }

  permissionSourceSessionIds(sessionId: string): string[] {
    return [sessionId, ...(this.sessionPermissionSources.get(sessionId) ?? [])];
  }

  // ── lifecycle ──────────────────────────────────────────────────────────

  async close(): Promise<void> {
    this.sessionPermissionSources.clear();
    this.gearBySession.clear();
    this.inheritedGearBySession.clear();
    await this.workspaceStore.close();
    if (this.ownsUserStore) await this.userStore.close();
  }

  // ── internals ──────────────────────────────────────────────────────────

  private resolveWith(
    input: string,
    sessionId: string | null | undefined,
    matchesEntry: PermissionEntryMatcher,
    opts: PermissionQueryOptions = {},
  ): ResolvedPermission {
    const sid = sessionId === null ? undefined : sessionId ?? this.defaultSessionId;
    const sessionIds = sid
      ? [sid, ...(this.sessionPermissionSources.get(sid) ?? [])]
      : [];
    const includeBuiltin = opts.includeBuiltin !== false;

    for (const effect of ['deny', 'allow'] as const) {
      // Within one effect pass, a *writable* tier's match is preferred over a
      // `built-in` match even though `built-in` is first in declaration order.
      //
      // The decision is identical either way — that is what makes the tier
      // order "diagnostic only" for `query()`. But `resolved.hierarchy` is
      // load-bearing in `delegation.ts`: a grant is admitted as revocable
      // `live` authority only when the matched tier is in
      // `DELEGATED_PERMISSION_HIERARCHIES`. If a built-in match shadowed a
      // real user/workspace/session allow, that grant would be re-reviewed and
      // then frozen into the child/task — silently converting authority the
      // user can revoke by editing `permissions.json` into authority they
      // cannot. So report the tier the user actually owns whenever one matches.
      let builtinMatch: ResolvedPermission | null = null;

      for (const tier of PERMISSION_HIERARCHY_ORDER) {
        // The built-in tier is allow-only; skip it entirely
        // on the deny pass rather than relying on an empty deny bucket.
        // `includeBuiltin: false` additionally withholds it from unattended
        // callers.
        if (tier === 'built-in' && (effect === 'deny' || !includeBuiltin)) {
          continue;
        }
        // once + session require a sessionId; skip silently otherwise.
        if ((tier === 'once' || tier === 'session') && !sid) continue;
        const tierSessionIds = tier === 'session'
          ? sessionIds
          : tier === 'once' && sid
            ? [sid]
            : [undefined];
        for (const tierSessionId of tierSessionIds) {
          const set = this.snapshotTier(tier, tierSessionId);
          if (!set) continue;
          const found = firstMatchEffect(input, set, effect, matchesEntry);
          if (!found) continue;
          const resolved: ResolvedPermission = {
            decision: effect,
            hierarchy: tier,
            matchedPattern: found.pattern,
            ...(found.scope ? { matchedScope: found.scope } : {}),
          };
          if (tier === 'built-in') {
            builtinMatch = resolved;
            break;
          }
          return resolved;
        }
      }

      if (builtinMatch) return builtinMatch;
    }

    return { decision: 'unknown' };
  }

  private snapshotTier(
    tier: PermissionHierarchy,
    sessionId: string | undefined,
  ): PermissionRuleSet | null {
    switch (tier) {
      case 'built-in':
        // Process constant, allow-only, never persisted and
        // never surfaced through the manual CRUD surfaces.
        return builtinPermissionRuleSet();
      case 'once':
        if (!sessionId) return null;
        return this.workspaceStore.listOnce(sessionId);
      case 'session':
        if (!sessionId) return null;
        return this.workspaceStore.listSession(sessionId);
      case 'workspace':
        return this.workspaceStore.listWorkspaceFile().workspace;
      case 'user':
        return this.userStore.asRuleSet();
      default:
        return null;
    }
  }
}

interface MatchedRule {
  pattern: string;
  scope?: 'exact' | 'pattern' | 'tool';
}

type PermissionEntryMatcher = (
  input: string,
  savedPattern: string,
) => boolean;

const matchesConcreteRule: PermissionEntryMatcher = (ruleStr, savedPattern) =>
  match(ruleStr, savedPattern);

const subsumesRequestedPattern: PermissionEntryMatcher = (
  requestedPattern,
  savedPattern,
) => {
  try {
    return subsumes(savedPattern, requestedPattern);
  } catch {
    // Callers may inspect a proposed grant before the scheduled-task schema
    // validator runs. Invalid patterns stay uncovered instead of crashing the
    // permission gate or inheriting an unrelated rule.
    return false;
  }
};

/**
 * Find the first entry in a single bucket (`set.deny` or `set.allow`,
 * selected by `effect`) accepted by the requested matching strategy.
 * Returns `null` when no entry in that bucket matches.
 *
 * Used by the shared cross-tier resolver behind `resolve()` and
 * `resolvePattern()`, which does two passes (deny-only, then allow-only) over
 * every tier so a deny in any tier overrides an allow in any other tier.
 */
function firstMatchEffect(
  input: string,
  set: PermissionRuleSet,
  effect: 'allow' | 'deny',
  matchesEntry: PermissionEntryMatcher,
): MatchedRule | null {
  const bucket = effect === 'deny' ? set.deny : set.allow;
  for (const e of bucket) {
    if (matchesEntry(input, e.pattern)) {
      return { pattern: e.pattern, ...(e.scope ? { scope: e.scope } : {}) };
    }
  }
  return null;
}

/** Helper for tests / one-shot CLIs that just need a ready-to-go manager. */
export async function createPermissionManager(
  options: PermissionManagerOptions,
): Promise<PermissionManager> {
  const m = new PermissionManager(options);
  await m.initialize();
  return m;
}
