// Permissions data model — three-axis design (evolved for the multi-hierarchy work).
// A permission grant is fully described by a *triple*:
//   1. effect: 'allow' | 'deny'                                  ── the choice
//   2. scope: 'exact' | 'pattern' | 'tool'                      ── the granularity
//   3. hierarchy: 'built-in' | 'once' | 'session' | 'workspace' | 'user'
//                                                                    ── the lifetime
// Conflict resolution (cross-tier): **deny beats allow, regardless of
// hierarchy**. The PermissionManager runs two passes over the five tiers
//   (built-in → once → session → workspace → user):
//     1. If any tier has a matching `deny` entry      → verdict is `deny`.
//     2. Else if any tier has a matching `allow` entry → verdict is `allow`.
//     3. Otherwise                                     → `unknown`.
// Inside a single hierarchy the legacy "deny first-match-wins, then allow
// first-match-wins" ordering is still used to pick *which* entry produced
// the diagnostic `matchedPattern` / `matchedHierarchy`. Note `matchedHierarchy`
// is not purely cosmetic — `delegation.ts` reads it to decide `live` vs
// `frozen` authority, which is why a writable tier's match is preferred over a
// `built-in` match.
// Persistence map:
//   built-in   — process constant, allow-only, no write path
//   once       — in-memory only, never written to disk
//   session    — workspace file (`<workspace>/.a5/permissions.json`),
//                bucketed under `sessions[].session_id`
//   workspace  — workspace file, top-level `workspace.{allow,deny}` block
//   user       — XDG file (`$XDG_CONFIG_HOME/a5/permissions.json`)
// File ownership: the main process is the single writer for both files
// (PermissionsStore / UserPermissionsStore use atomic-rename + fs.watch
// invalidation, same contract as before).
// Audit log: grants used to be appended to a `history[]` array inside the
// permissions file. That responsibility has moved to the structured log
// (`core/logging`) — every `update()` now emits a `permission.grant` line
// via the injected LogWriter, so the on-disk schema only carries live
// allow/deny rules.

import type { PermissionRule } from '@a5/sdk';

// ── version constants ───────────────────────────────────────────────────────

export const PERMISSIONS_FILE_VERSION = 2 as const;
export const USER_PERMISSIONS_FILE_VERSION = 1 as const;

// ── primitives ──────────────────────────────────────────────────────────────

/** "allow" or "deny" — the decision side of the triple. */
export type PermissionEffect = PermissionRule['effect'];

/**
 * Granularity at which a grant applies.
 *
 *   exact   — the verbatim rule string (e.g. `web_fetch({"url":"…"})`)
 *   pattern — a glob over the same rule grammar (e.g. `bash(git diff:*)`)
 *   tool    — the entire tool, regardless of args (e.g. `bash`, `bash(*)`)
 */
export type PermissionScope = 'exact' | 'pattern' | 'tool';

/**
 * Lifetime/visibility of a grant. Listed from finest-grained to coarsest;
 * the order is preserved by `PERMISSION_HIERARCHY_ORDER` and is used purely
 * for diagnostic / iteration purposes — the actual decision is decided by
 * the cross-tier `deny` > `allow` rule, not by tier specificity.
 *
 * `built-in` is a process-constant, allow-only tier with no
 * write path and no on-disk representation. It carries the default grant set
 * so that the defaults keep working for workspaces whose `permissions.json`
 * already exists — the old seed-file mount point (`emptyWorkspacePermissionsFile`)
 * only applied to brand-new files and could never be extended after the fact.
 */
export type PermissionHierarchy =
  | 'built-in'
  | 'once'
  | 'session'
  | 'workspace'
  | 'user';

export const PERMISSION_HIERARCHY_ORDER: readonly PermissionHierarchy[] = [
  'built-in',
  'once',
  'session',
  'workspace',
  'user',
] as const;

/**
 * Result of a permission query.
 *   allow / deny — a tier matched (decision = cross-tier deny > allow);
 *                  caller should honor it.
 *   unknown      — no tier spoke; caller must escalate (prompt the user
 *                  for interactive sessions, deny + Inbox for autonomous).
 */
export type PermissionDecision = 'allow' | 'deny' | 'unknown';

/**
 * Provenance for one rule in a delegated child/task ceiling.
 *
 * `live` means the rule was admitted because the creating session's
 * persistent session/workspace/user authority covered it. The execution must
 * re-check those files for every concrete tool call and must not stage a
 * copied session allow.
 *
 * `gear` preserves a creation-time delegated gear without staging an allow.
 * `frozen` also represents an inherited built-in default snapshot. Otherwise
 * `frozen` means the user approved this rule specifically for the child/task
 * (or authored it directly through a user control plane). It may be staged as
 * a transient execution-session allow, while live denies still win.
 */
export interface DelegatedPermissionAuthority {
  pattern: string;
  source: 'live' | 'frozen' | 'gear';
  /** Creation-time gear delegation; never staged as an ordinary allow. */
  gear?: SessionPermissionGear;
  /**
   * Creating/approving session whose persistent session bucket remains part
   * of the live decision. Absent for direct GUI/ACP user-authored grants.
 */
  source_session_id?: string;
}

// ── rule entries (what actually lives in the file) ──────────────────────────

/**
 * A single allow/deny entry on disk. The wire format is intentionally
 * minimal — `pattern` is the rule string consumed by `matcher.match()`;
 * `scope` is metadata so the UI / audit log can render the granularity
 * without re-parsing the pattern.
 *
 * Note: `effect` is *not* duplicated on the entry — the entry already lives
 * inside an `allow[]` or `deny[]` bucket, which carries the effect.
 */
export interface PermissionRuleEntry {
  pattern: string;
  /** Optional — added when known; defaults are inferred via `inferScope()`. */
  scope?: PermissionScope;
  /**
   * Whether this entry should be written to disk when its containing tier is
   * persisted. Defaults to `true`. `false` is used by callers (e.g. the
   * autonomous-session runner) that want a grant to be visible in-memory for
   * the lifetime of the session but to never leak onto the workspace file —
   * even if some *other* update on the same store triggers a `writeToDisk()`
   * in the meantime. Serializers MUST drop entries whose `persist === false`
   * before writing JSON, and any session bucket left empty after that drop
   * MUST itself be omitted.
   *
   * The field is intentionally absent from the on-disk schema in the common
   * (persisted) case — only the explicit `false` is meaningful, and it
   * never reaches disk anyway. Older files that lack the field load as
   * `persist: true` (the default).
 */
  persist?: boolean;
}

/**
 * Pair of allow/deny rule lists. Reused at every persistent layer (workspace,
 * per-session, user) and as the in-memory representation of `once` rules.
 */
export interface PermissionRuleSet {
  allow: PermissionRuleEntry[];
  deny: PermissionRuleEntry[];
}

// ── workspace-level file schema (`<workspace>/.a5/permissions.json`) ────────

/**
 * New on-disk schema for the workspace permissions file.
 *
 *   {
 *     "version": 2,
 *     "workspace": { "allow": [...], "deny": [...] },
 *     "sessions": [
 *       { "session_id": "sess-abc", "allow": [...], "deny": [...] },
 * ...
 *     ]
 *   }
 *
 * The session list is keyed-by-id rather than a `Record<sessionId, …>` so
 * that JSON ordering is stable and trimming/rotation (Phase 7 housekeeping)
 * can use a simple FIFO. SessionManager is expected to GC entries for
 * sessions that no longer exist on daemon startup.
 *
 * Audit history is *not* persisted here — grants are written to the
 * structured log (`permission.grant` event) instead. Files written by
 * older versions of the harness may still carry a top-level `history[]`
 * field; the loader silently drops it on read.
 */
export interface WorkspacePermissionsFile {
  version: typeof PERMISSIONS_FILE_VERSION;
  /** Persistent rules that apply to *every* session in this workspace. */
  workspace: PermissionRuleSet;
  /** Per-session rules. Lookup is linear; v0 expects O(few) sessions. */
  sessions: SessionPermissionBucket[];
}

/** One session's slice of the workspace file. */
export interface SessionPermissionBucket extends PermissionRuleSet {
  session_id: string;
  /** ISO-8601, when this bucket was first touched. */
  created_at?: string;
  /** ISO-8601, last write. Helps GC stale entries on daemon boot. */
  last_used_at?: string;
}

// ── legacy view (what `PermissionsStore.list()` continues to return) ────────
//
// Old call sites (ACP `_a5/permissions/list` handler, `acp/agent.ts`'s
// `acl_snapshot` builder, session snapshot serializer) read `file.allow`
// and `file.deny` as **string arrays of patterns** and write them straight
// onto SessionMeta.acl_snapshot (`PermissionRule['pattern'][]`). Keep that
// surface stable: the v2 on-disk schema uses object entries internally, but
// `store.list()` flattens the workspace tier down to pattern strings before
// handing it to callers. Use `store.listFull()` (or read the new
// `WorkspacePermissionsFile` directly) when you need scope metadata.

/**
 * Legacy view of the workspace tier — just the pattern strings, mirroring
 * what `acl_snapshot` and the ACP `permissions/list` payload have always
 * looked like. Not a 1:1 image of the file on disk anymore; for that, see
 * `WorkspacePermissionsFile`.
 */
export interface PermissionsFile {
  version: typeof PERMISSIONS_FILE_VERSION;
  allow: string[];
  deny: string[];
}

// ── user-level file schema (`$XDG_CONFIG_HOME/a5/permissions.json`) ─────────

/**
 * Global permissions that apply to *all* workspaces for this user. Same
 * allow/deny shape as a workspace bucket but versioned independently because
 * its lifecycle (and migration cadence) is different.
 *
 * Like the workspace file, audit history is no longer persisted here — it
 * goes through `core/logging` instead. Older files with a `history[]` field
 * are tolerated on read and silently dropped on write.
 */
export interface UserPermissionsFile extends PermissionRuleSet {
  version: typeof USER_PERMISSIONS_FILE_VERSION;
}

// ── once-tier in-memory snapshot ────────────────────────────────────────────

/**
 * `once` rules never hit disk. The PermissionManager keeps a per-session map
 * of these and flushes them when the session ends (or when explicitly cleared
 * by `clearOnceRules()`). The shape mirrors `SessionPermissionBucket` minus
 * the timestamps — there's nothing to GC or audit.
 */
export interface OnceRuleBucket extends PermissionRuleSet {
  session_id: string;
}

// ── audit log entries ───────────────────────────────────────────────────────

/**
 * Identifier of who/what produced a grant. Used to be the `granted_by`
 * column on the per-file `history` array; now flows through to the
 * `permission.grant` log line emitted by the stores.
 */
export type PermissionGrantedBy = 'user' | 'plugin_install';

// ── manager-facing types (consumed by manager.ts / runtime.ts) ──────────────

/**
 * What the runtime hands to the manager when persisting a user choice.
 * `effect + pattern` is the legacy `PermissionRule` from `@a5/sdk`; we layer
 * `scope` on top so the manager knows whether the user clicked
 * "always (exact)" / "always (pattern)" / "always (tool)".
 */
export interface PermissionGrantInput {
  effect: PermissionEffect;
  pattern: string;
  scope: PermissionScope;
}

/**
 * Optional context attached to every `update()` call. Captures everything
 * needed to route the grant to the right hierarchy *and* to emit a useful
 * audit-log row.
 */
export interface PermissionUpdateContext {
  hierarchy: PermissionHierarchy;
  /** Required when `hierarchy === 'once' | 'session'`. */
  sessionId?: string;
  grantedBy?: PermissionGrantedBy;
}

/**
 * Detailed query result. `decision` is what the runtime acts on; the rest is
 * diagnostic (used by `getEffectiveHierarchy()` / GUI badges / logs).
 */
export interface ResolvedPermission {
  decision: PermissionDecision;
  /** Set when `decision!== 'unknown'` — which tier produced the verdict. */
  hierarchy?: PermissionHierarchy;
  /** Set when `decision!== 'unknown'` — which entry produced the verdict. */
  matchedPattern?: string;
  /** Set when `decision!== 'unknown'` — granularity of the match. */
  matchedScope?: PermissionScope;
}

// ── built-in tier───────────────────────────────────────────

/**
 * The default grant set, resolved as the `built-in` tier.
 *
 * **Allow-only by construction.** The type is a bare entry array rather than a
 * `PermissionRuleSet` so that a built-in *deny* is not expressible: because
 * `PermissionManager.resolveWith()` runs its deny pass across every tier
 * before its allow pass, a built-in deny would override the user's own allow
 * at any tier and leave them no way to grant the tool..
 *
 * Overridability is free for the same reason, in the other direction: one
 * `deny` at any tier (session / workspace / user) beats every entry here, so
 * there is no need for a "delete a built-in rule" API.
 *
 * Several entries are deliberately **not** side-effect-free.
 * records them as accepted trade-offs rather than oversights:
 *
 *   - `read` — `resolveContainedReadToolPath()` only containment-checks
 *     *relative* paths; an absolute path is passed straight through. Allowing
 *     `read` by default therefore also allows silent reads of files outside the
 *     workspace, including `~/.config/a5/config.json` (which holds
 *     `llm.api_key`). The "workspace-only" restriction is not expressible in
 *     the pattern grammar: `compileArgGlob()` maps `*` to `[^/:]*` and `**` to
 *     `[\s\S]*`, so there is no "does not start with /" form.
 *   - `web_fetch` — persists page bodies into the workspace
 *     ACI and may spend Jina / search-provider quota.
 *   - `aci_context_annotate` — writes node annotations; it is a mutation.
 *   - `memory_lifecycle` — restores archived notes and sets/clears expiry;
 *     user protection remains outside the model-facing tool.
 *   - `memory_compaction` / `semantic_db` — submit compaction candidates or
 *     mutate an isolated semantic candidate. Their active-run ownership
 *     checks remain required even when permission is granted by default.
 *   - `memory_move` / `memory_delete`, `workspace_wiki_page_archive`,
 *     `workspace_wiki_restore` — destructive within their own stores. They are
 *     default-allowed because Memory and Wiki are the agent's own knowledge
 *     layer, and Wiki keeps Git history.
 *   - `workspace_wiki_finish` — the widest one. `publish` runs validated
 *     atomic publication, which merges a release branch into `main`, the
 *     Wiki's Published Source. It is the only default-allowed tool
 *     that can advance `main`.
 *
 * Deliberately absent: `bash`, `edit`, `write` (the `allowEdit` gear covers the
 * latter two), plus `skill`, `scheduled_task`, and
 * unlisted third-party plugin/MCP tools. First-party plugin tools below are
 * deliberately included; sub-agent controls retain their runtime ceilings.
 */
export const BUILTIN_PERMISSION_ALLOW: readonly PermissionRuleEntry[] =
  Object.freeze(
    (
      [
        // ACI structured tools (read + annotate).
        'aci_context_list',
        'aci_context_get',
        'aci_semantic_tree',
        'aci_context_annotate',
        // Search.
        'web_search',
        // Fetch-then-digest.
        'web_fetch',
        // File reads.
        'read',
        // Memory plugin — the agent's own knowledge store.
        'memory_read',
        'memory_edit',
        'memory_write',
        'memory_list',
        'memory_search',
        'memory_move',
        'memory_delete',
        'memory_lifecycle',
        'memory_compaction',
        // Autodream: candidate SQL retains build ownership checks.
        'semantic_db',
        // Workspace Wiki — reads, mutations, history and
        // publication. `workspace_wiki_finish` is the notable one: see the
        // side-effect note above.
        'workspace_wiki_page_list',
        'workspace_wiki_tag_list',
        'workspace_wiki_page_read',
        'workspace_wiki_page_edit',
        'workspace_wiki_page_upsert',
        'workspace_wiki_page_archive',
        'workspace_wiki_restore',
        'workspace_wiki_finish',
        'workspace_wiki_history_list',
        'workspace_wiki_history_diff',
        'workspace_wiki_source_catalog',
        'workspace_wiki_source_read',
        'workspace_wiki_source_search',
        // Sub-agent meta-tools. The only behaviour this
        // actually changes is interactive `spawn_subagent`, which stops
        // prompting: `inspect`/`list`/`cancel_subagent` already never prompt,
        // and the autonomous side of all four is decided by
        // `allowSubagentDelegation` *before* any tier is consulted, so the
        // non-recursion ceiling is untouched. A spawned child still gets its
        // own grant review — the built-in tier is not delegated authority
        // (`DELEGATED_PERMISSION_HIERARCHIES`).
        'spawn_subagent',
        'inspect_subagent',
        'list_subagents',
        'cancel_subagent',
      ] as const
    ).map((pattern) =>
      Object.freeze({ pattern, scope: 'tool' as const }),
    ),
  );

/** Immutable `built-in` tier snapshot consumed by the manager's resolver. */
export function builtinPermissionRuleSet(): PermissionRuleSet {
  return { allow: [...BUILTIN_PERMISSION_ALLOW], deny: [] };
}

// ── factories ───────────────────────────────────────────────────────────────

/**
 * Empty workspace file written on first load if `permissions.json` is missing.
 *
 * The default grant set lives in `BUILTIN_PERMISSION_ALLOW` and
 * is resolved as the `built-in` tier. It is deliberately *not* copied here —
 * seeding a new file with a snapshot of the defaults would immediately fork
 * them (later additions would never reach this workspace, which is exactly the
 * bug that motivated the built-in tier).
 */
export function emptyWorkspacePermissionsFile(): WorkspacePermissionsFile {
  return {
    version: PERMISSIONS_FILE_VERSION,
    workspace: { allow: [], deny: [] },
    sessions: [],
  };
}

/** Empty user-level file written on first load if XDG file is missing. */
export function emptyUserPermissionsFile(): UserPermissionsFile {
  return {
    version: USER_PERMISSIONS_FILE_VERSION,
    allow: [],
    deny: [],
  };
}

/** Empty allow/deny pair — used as a default for any tier. */
export function emptyRuleSet(): PermissionRuleSet {
  return { allow: [], deny: [] };
}

// ── session permission gear─────────────────────────────────

/**
 * Per-session permission posture for one *interactive* session.
 *
 * Ordered and mutually exclusive — each gear strictly contains the previous
 * one, so the UI is a single-select and there is no "allow_edit on plus bypass
 * on" state to reason about:
 *
 *   default            — ordinary prompting.
 *   allow_edit         — `edit` / `write` stop prompting. Nothing else changes.
 *   bypass_permission  — every `unknown` verdict is lifted.
 *
 * No gear overrides a saved `deny` at any tier, and no gear has any effect on
 * an autonomous session. Gears are in-memory and die with the session.
 */
export type SessionPermissionGear =
  | 'default'
  | 'allow_edit'
  | 'bypass_permission';

export const SESSION_PERMISSION_GEARS: readonly SessionPermissionGear[] = [
  'default',
  'allow_edit',
  'bypass_permission',
] as const;

export const DEFAULT_SESSION_PERMISSION_GEAR: SessionPermissionGear = 'default';

/**
 * Tools the `allow_edit` gear lifts.
 *
 * Deliberately an explicit whitelist rather than `kindForTool(name) === 'edit'`:
 * that predicate also matches `aci_context_annotate`, `memory_edit`,
 * `workspace_wiki_page_edit` **and any plugin/MCP tool whose name merely ends
 * in `.edit` / `.write`** — so installing a third-party MCP server would
 * silently widen the gear. `bash` stays out too: it is `kind: 'execute'`, and
 * "let the agent edit files" must not become "let the agent run anything".
 *
 * Membership here is necessary but **not sufficient**: the gear additionally
 * requires the call's target to resolve inside the workspace. Unlike `read`,
 * `write`/`edit` resolve paths with a bare `path.resolve()`, so an absolute or
 * `../`-escaping path would otherwise be waived — and writing `~/.zshrc` or
 * `~/.ssh/authorized_keys` is arbitrary code execution, exactly what excluding
 * `bash` was meant to prevent. See `gearLiftsTool()`.
 */
export const ALLOW_EDIT_GEAR_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
]);

export function isSessionPermissionGear(
  value: unknown,
): value is SessionPermissionGear {
  return (
    typeof value === 'string' &&
    (SESSION_PERMISSION_GEARS as readonly string[]).includes(value)
  );
}

/**
 * Legacy factory kept for compatibility with `store.ts` / smoke scripts that
 * still call `emptyPermissionsFile()`. Returns a workspace-tier view that
 * matches the old shape (allow/deny at the top level), so existing serializers
 * don't break.
 *
 * @deprecated Prefer `emptyWorkspacePermissionsFile()`.
 */
export function emptyPermissionsFile(): PermissionsFile {
  return { version: PERMISSIONS_FILE_VERSION, allow: [], deny: [] };
}

// ── utilities ───────────────────────────────────────────────────────────────

/**
 * Heuristic: derive a scope label from a raw pattern string. Used when an
 * entry on disk has no explicit `scope` field (older grants, or files edited
 * by hand).
 *
 *   "bash"          → 'tool'
 *   "bash(*)"       → 'tool'
 *   "bash(git *)"   → 'pattern'
 *   "bash(git diff)"→ 'exact'
 */
export function inferScope(pattern: string): PermissionScope {
  const argStart = pattern.indexOf('(');
  if (argStart === -1) return 'tool';
  const arg = pattern.slice(argStart + 1, pattern.lastIndexOf(')'));
  if (arg === '' || arg === '*' || arg === '**') return 'tool';
  return arg.includes('*') ? 'pattern' : 'exact';
}

/**
 * Type guard distinguishing the new v2 schema from the legacy v1 file (which
 * has top-level `allow` / `deny` arrays and no `workspace` block). Used by
 * `PermissionsStore.readFromDisk()` to drive a one-shot migration.
 */
export function isWorkspacePermissionsFile(
  value: unknown,
): value is WorkspacePermissionsFile {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<WorkspacePermissionsFile>;
  return (
    v.version === PERMISSIONS_FILE_VERSION &&
    typeof v.workspace === 'object' &&
    v.workspace !== null &&
    Array.isArray((v.workspace as PermissionRuleSet).allow) &&
    Array.isArray((v.workspace as PermissionRuleSet).deny) &&
    Array.isArray(v.sessions)
  );
}
