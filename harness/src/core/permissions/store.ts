// Permissions store — workspace tier.
//
//   - In-memory ruleset, loaded from `<workspace>/.a5/permissions.json` (v2
//     schema; auto-migrated from v1 on first load).
//   - Single-writer via `update()` / `remove()` (main process owns the file).
//   - External edits picked up via `fs.watch` + 200 ms debounce; emits
//     'changed'. Self-writes are coalesced via the `selfWriteToken` so we
//     don't fire spurious events.
//   - Three storage tiers live inside this store:
//       * once       — in-memory only, keyed by sessionId; never written.
//       * session    — in-memory **and** persisted under
//                      `sessions[].{allow,deny}` in the workspace file.
//       * workspace  — persisted under `workspace.{allow,deny}` in the file.
//     The user tier lives in `UserPermissionsStore` (XDG file).
//   - Matching order *within a single tier*: deny first-match-wins, then
//     allow first-match-wins, else 'unknown'. Cross-tier resolution is
//     `PermissionManager`'s job; this store doesn't know about the user tier.

import * as path from 'node:path';
import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { EventEmitter } from 'node:events';
import {
  PERMISSIONS_FILE_VERSION,
  emptyWorkspacePermissionsFile,
  emptyRuleSet,
  inferScope,
  isWorkspacePermissionsFile,
  type WorkspacePermissionsFile,
  type SessionPermissionBucket,
  type PermissionRuleEntry,
  type PermissionRuleSet,
  type PermissionDecision,
  type PermissionGrantedBy,
  type PermissionHierarchy,
  type PermissionsFile,
} from './types.js';
import type { PermissionRule } from '@a5/sdk';
import { match } from './matcher.js';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import type { LogWriter } from '../logging/index.js';

const PERMISSIONS_FILENAME = 'permissions.json';
const WATCH_DEBOUNCE_MS = 200;

export interface PermissionsStoreEvents {
  changed: () => void;
}

/**
 * Where a `query()` should look. Defaults to "workspace + the requested
 * session bucket"; pass `tiers: ['workspace']` to skip session lookup
 * entirely (e.g. for code that doesn't have a sessionId in scope).
 */
export interface PermissionsQueryOptions {
  sessionId?: string;
  tiers?: ReadonlyArray<Extract<PermissionHierarchy, 'session' | 'workspace'>>;
}

export interface PermissionsUpdateOptions {
  /**
   * `true`  → write the file after staging (workspace + session tiers).
   * `false` → keep the change in memory only (used for `once`, and for
   *           transient session grants that shouldn't survive a restart).
 */
  persist: boolean;
  /** Defaults to 'workspace'. */
  hierarchy?: Extract<PermissionHierarchy, 'once' | 'session' | 'workspace'>;
  /** Required when `hierarchy === 'once' | 'session'`. */
  sessionId?: string;
  grantedBy?: PermissionGrantedBy;
}

export interface PermissionsRemoveOptions {
  /** Defaults to 'workspace'. */
  hierarchy?: Extract<PermissionHierarchy, 'once' | 'session' | 'workspace'>;
  sessionId?: string;
  /** Defaults to true (persist removal of session/workspace rules). */
  persist?: boolean;
}

export class PermissionsStore extends EventEmitter {
  private file: WorkspacePermissionsFile = emptyWorkspacePermissionsFile();
  /** `once` rules per sessionId — never written to disk. */
  private onceBuckets: Map<string, PermissionRuleSet> = new Map();
  private watcher: fsSync.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  /** Marks updates we just did ourselves so the watcher event is a no-op. */
  private selfWriteToken = 0;
  /**
   * Optional structured logger. When set, every successful grant is mirrored
   * to it as a `permission.grant` line (replaces the on-disk `history[]`
   * field that previous schema versions persisted).
 */
  private log: LogWriter | null = null;

  constructor(public readonly workspaceRoot: string) {
    super();
  }

  /**
   * Inject a LogWriter for `permission.grant` audit lines. Optional — stores
   * constructed without one simply skip the audit trail (used by tests and
   * one-shot CLIs that don't bring up the full daemon).
 */
  setLogger(log: LogWriter | null): void {
    this.log = log;
  }

  static path(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.a5', PERMISSIONS_FILENAME);
  }

  private get filePath(): string {
    return PermissionsStore.path(this.workspaceRoot);
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  async load(): Promise<void> {
    this.file = await this.readFromDisk();
    this.startWatcher();
  }

  async close(): Promise<void> {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  // ── public API ──────────────────────────────────────────────────────────

  /**
   * Legacy view: workspace-tier `{ allow: string[], deny: string[] }`.
   *
   * Kept compatible with old call sites:
   *   - `_a5/permissions/list` handler returns these arrays verbatim.
   *   - `acp/agent.ts` copies them into `SessionMeta.acl_snapshot`, which is
   *     typed `PermissionRule['pattern'][]`.
   * For the full v2 view (sessions buckets, scope metadata) use
   * `listWorkspaceFile()`.
 */
  list(): PermissionsFile {
    return {
      version: this.file.version,
      allow: this.file.workspace.allow.map((e) => e.pattern),
      deny: this.file.workspace.deny.map((e) => e.pattern),
    };
  }

  /** Full v2 view including session buckets. */
  listWorkspaceFile(): WorkspacePermissionsFile {
    return {
      version: this.file.version,
      workspace: cloneRuleSet(this.file.workspace),
      sessions: this.file.sessions.map((b) => ({
        ...b,
        allow: [...b.allow],
        deny: [...b.deny],
      })),
    };
  }

  /**
   * Match a concrete rule string against the loaded ruleset.
   * Order *within and across the consulted tiers*:
   *
   *   once(session) → session(persisted)  → workspace
   *
   * Each tier follows: deny first-match-wins, then allow first-match-wins.
   * Returns the first non-'unknown' verdict.
   *
   * Pass `sessionId` to consult once + session tiers; otherwise only the
   * workspace tier is checked. Pass `tiers` to constrain the lookup further.
 */
  query(ruleStr: string, opts: PermissionsQueryOptions = {}): PermissionDecision {
    const tiers = opts.tiers ?? ['session', 'workspace'];
    // once: in-memory, only when sessionId is provided.
    if (opts.sessionId) {
      const once = this.onceBuckets.get(opts.sessionId);
      if (once) {
        const v = decideAgainst(ruleStr, once);
        if (v !== 'unknown') return v;
      }
    }
    if (tiers.includes('session') && opts.sessionId) {
      const bucket = this.findSessionBucket(opts.sessionId);
      if (bucket) {
        const v = decideAgainst(ruleStr, bucket);
        if (v !== 'unknown') return v;
      }
    }
    if (tiers.includes('workspace')) {
      const v = decideAgainst(ruleStr, this.file.workspace);
      if (v !== 'unknown') return v;
    }
    return 'unknown';
  }

  /**
   * Add a rule. Idempotent (duplicate patterns inside the same tier are
   * skipped). `persist: false` keeps the change in memory only — used for
   * `allow once` semantics and for non-durable session grants.
   *
   * Returns whether anything actually changed.
 */
  async update(
    rule: PermissionRule,
    opts: PermissionsUpdateOptions,
  ): Promise<{ applied: boolean }> {
    const hierarchy = opts.hierarchy ?? 'workspace';

    if (hierarchy === 'once') {
      if (!opts.sessionId) {
        throw new Error('PermissionsStore.update: `once` requires sessionId');
      }
      if (opts.persist) {
        // `once` is in-memory-only by definition
        throw new Error(
          'PermissionsStore.update: `once` rules cannot be persisted (got persist=true); use hierarchy `session` or `workspace` instead',
        );
      }
      const bucket = this.getOrCreateOnceBucket(opts.sessionId);
      // `once` is in-memory only; the entry-level `persist` flag is moot
      // here, so we don't bother stamping it.
      const applied = stageEntry(bucket, rule, true);
      if (applied) this.emit('changed');
      return { applied };
    }

    if (hierarchy === 'session') {
      if (!opts.sessionId) {
        throw new Error('PermissionsStore.update: `session` requires sessionId');
      }
      const bucket = this.getOrCreateSessionBucket(opts.sessionId);
      const applied = stageEntry(bucket, rule, opts.persist);
      if (!applied) return { applied };
      bucket.last_used_at = new Date().toISOString();
      this.logGrant(rule, opts.grantedBy ?? 'user', 'session', opts.sessionId);
      if (opts.persist) await this.writeToDisk();
      this.emit('changed');
      return { applied };
    }

    // workspace tier
    const applied = stageEntry(this.file.workspace, rule, opts.persist);
    if (!applied) return { applied };
    this.logGrant(rule, opts.grantedBy ?? 'user', 'workspace');
    if (opts.persist) await this.writeToDisk();
    this.emit('changed');
    return { applied };
  }

  /** Remove an exact `(effect, pattern)` rule from the requested tier. */
  async remove(
    rule: PermissionRule,
    opts: PermissionsRemoveOptions = {},
  ): Promise<{ applied: boolean }> {
    const hierarchy = opts.hierarchy ?? 'workspace';
    const persist = opts.persist ?? true;

    if (hierarchy === 'once') {
      if (!opts.sessionId) return { applied: false };
      const bucket = this.onceBuckets.get(opts.sessionId);
      if (!bucket) return { applied: false };
      const applied = removeEntry(bucket, rule);
      if (applied) this.emit('changed');
      return { applied };
    }

    if (hierarchy === 'session') {
      if (!opts.sessionId) return { applied: false };
      const bucket = this.findSessionBucket(opts.sessionId);
      if (!bucket) return { applied: false };
      const applied = removeEntry(bucket, rule);
      if (!applied) return { applied };
      bucket.last_used_at = new Date().toISOString();
      if (persist) await this.writeToDisk();
      this.emit('changed');
      return { applied };
    }

    const applied = removeEntry(this.file.workspace, rule);
    if (!applied) return { applied };
    if (persist) await this.writeToDisk();
    this.emit('changed');
    return { applied };
  }

  // ── tier introspection ──────────────────────────────────────────────────

  /** Enumerate session-tier rules for a given session (persisted only). */
  listSession(sessionId: string): PermissionRuleSet {
    const bucket = this.findSessionBucket(sessionId);
    if (!bucket) return emptyRuleSet();
    return cloneRuleSet(bucket);
  }

  /** Enumerate once-tier rules for a session (in-memory only). */
  listOnce(sessionId: string): PermissionRuleSet {
    const bucket = this.onceBuckets.get(sessionId);
    if (!bucket) return emptyRuleSet();
    return cloneRuleSet(bucket);
  }

  /** Drop all once + persisted-session rules for a given session. */
  async clearSession(sessionId: string, opts: { persist?: boolean } = {}): Promise<void> {
    const persist = opts.persist ?? true;
    const once = this.onceBuckets.get(sessionId);
    let touched = this.onceBuckets.delete(sessionId);
    const idx = this.file.sessions.findIndex((b) => b.session_id === sessionId);
    if (idx !== -1) {
      const [removed] = this.file.sessions.splice(idx, 1);
      touched = true;
      if (persist) {
        try {
          await this.writeToDisk();
        } catch (error) {
          if (removed) this.file.sessions.splice(idx, 0, removed);
          if (once) this.onceBuckets.set(sessionId, once);
          throw error;
        }
      }
    }
    if (touched) this.emit('changed');
  }

  /** Drop *all* once-tier rules (every session). Never touches disk. */
  clearOnceRules(): void {
    if (this.onceBuckets.size === 0) return;
    this.onceBuckets.clear();
    this.emit('changed');
  }

  /**
   * Garbage-collect persisted session buckets whose ids are not in the live
   * set. Called by SessionManager on daemon startup. Returns count removed.
 */
  async pruneSessionsExcept(liveSessionIds: ReadonlySet<string>): Promise<number> {
    const before = this.file.sessions.length;
    this.file.sessions = this.file.sessions.filter((b) =>
      liveSessionIds.has(b.session_id),
    );
    const removed = before - this.file.sessions.length;
    if (removed > 0) {
      await this.writeToDisk();
      this.emit('changed');
    }
    return removed;
  }

  // ── io ──────────────────────────────────────────────────────────────────

  private findSessionBucket(sessionId: string): SessionPermissionBucket | undefined {
    return this.file.sessions.find((b) => b.session_id === sessionId);
  }

  private getOrCreateSessionBucket(sessionId: string): SessionPermissionBucket {
    const existing = this.findSessionBucket(sessionId);
    if (existing) return existing;
    const now = new Date().toISOString();
    const bucket: SessionPermissionBucket = {
      session_id: sessionId,
      allow: [],
      deny: [],
      created_at: now,
      last_used_at: now,
    };
    this.file.sessions.push(bucket);
    return bucket;
  }

  private getOrCreateOnceBucket(sessionId: string): PermissionRuleSet {
    let bucket = this.onceBuckets.get(sessionId);
    if (!bucket) {
      bucket = emptyRuleSet();
      this.onceBuckets.set(sessionId, bucket);
    }
    return bucket;
  }

  /**
   * Mirror a successful grant to the structured log. Best-effort — logger
   * failures (e.g. a write race during shutdown) are swallowed so they
   * never block the in-memory mutation that already succeeded.
 */
  private logGrant(
    rule: PermissionRule,
    grantedBy: PermissionGrantedBy,
    hierarchy: PermissionHierarchy,
    sessionId?: string,
  ): void {
    const log = this.log;
    if (!log) return;
    void log
      .write({
        level: 'info',
        source: 'harness',
        event: 'permission.grant',
        message: `${rule.effect} ${rule.pattern} (${hierarchy})`,
        fields: {
          rule: rule.pattern,
          effect: rule.effect,
          hierarchy,
          scope: inferScope(rule.pattern),
          granted_by: grantedBy,
          ...(sessionId ? { session_id: sessionId } : {}),
          workspace_root: this.workspaceRoot,
        },
      })
      .catch(() => {
        /* best-effort audit */
      });
  }

  private async readFromDisk(): Promise<WorkspacePermissionsFile> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyWorkspacePermissionsFile();
      }
      throw e;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Corrupt JSON — start with a fresh in-memory file. The file on disk
      // is left alone; next write will overwrite it atomically.
      return emptyWorkspacePermissionsFile();
    }

    if (isWorkspacePermissionsFile(parsed)) {
      return normalizeWorkspaceFile(parsed);
    }
    // Treat anything else as legacy v1 (or hand-edited) and migrate.
    const migrated = migrateLegacy(parsed);
    // Best-effort persist the migration so the next reader sees v2 directly.
    // Failures are non-fatal — in-memory state is canonical.
    try {
      this.selfWriteToken++;
      await atomicWriteJson(this.filePath, migrated);
    } catch {
      /* best-effort */
    }
    return migrated;
  }

  private async writeToDisk(): Promise<void> {
    this.selfWriteToken++;
    await atomicWriteJson(this.filePath, serializableSnapshot(this.file));
  }

  private startWatcher(): void {
    // Watch the workspace `.a5/` dir (not the file directly): atomic rename
    // on write means the file inode changes, which breaks single-file
    // watches on some platforms. Filter events by filename.
    const dir = path.dirname(this.filePath);
    try {
      fsSync.mkdirSync(dir, { recursive: true });
      this.watcher = fsSync.watch(dir, { persistent: false }, (_event, filename) => {
        if (filename !== PERMISSIONS_FILENAME) return;
        this.scheduleReload();
      });
      this.watcher.on('error', () => {
        /* best-effort watcher */
      });
    } catch {
      // Watch is best-effort; main process is the canonical writer.
    }
  }

  private scheduleReload(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.reload().catch((err) => {
        console.warn(
          `[permissions ${this.workspaceRoot}] reload failed:`,
          (err as Error).message,
        );
      });
    }, WATCH_DEBOUNCE_MS);
  }

  private async reload(): Promise<void> {
    const next = await this.readFromDisk();
    // Transient (`persist: false`) session grants — e.g. a plugin-spawned
    // autonomous session's tool ceiling, registered by the autonomous runner —
    // live only in memory and are intentionally stripped by
    // `serializableSnapshot()` before every write. A wholesale
    // `this.file = next` would therefore revoke them the moment any concurrent
    // write (an interactive grant on another session, a `pruneSessionsExcept()`
    // sweep, another autonomous session's lifecycle) reloads the file, leaving
    // a still-live autonomous session unable to call its own declared tools —
    // the failure that made the autodream rebuild agent's semantic_* calls all
    // resolve to 'unknown' mid-turn. Re-stage the transient entries still
    // belonging to a live session bucket onto the freshly loaded snapshot so
    // they survive reloads for the session's lifetime; they are removed only by
    // `clearSession()` or a process restart (note `load()` starts from an empty
    // file, so an actual reopen correctly drops them).
    reapplyTransientSessionEntries(this.file, next);
    this.file = next;
    this.emit('changed');
  }
}

// ── shared helpers (module-private) ───────────────────────────────────────

function decideAgainst(ruleStr: string, set: PermissionRuleSet): PermissionDecision {
  for (const e of set.deny) {
    if (match(ruleStr, e.pattern)) return 'deny';
  }
  for (const e of set.allow) {
    if (match(ruleStr, e.pattern)) return 'allow';
  }
  return 'unknown';
}

function stageEntry(
  set: PermissionRuleSet,
  rule: PermissionRule,
  persist: boolean,
): boolean {
  const target = rule.effect === 'allow' ? set.allow : set.deny;
  if (target.some((e) => e.pattern === rule.pattern)) return false;
  const entry: PermissionRuleEntry = {
    pattern: rule.pattern,
    scope: inferScope(rule.pattern),
    // Only stamp the field when the caller explicitly asked for transient
    // semantics — keeps the JSON clean for the (overwhelmingly common)
    // persisted case and avoids tripping serializer expectations.
    ...(persist ? {} : { persist: false }),
  };
  target.push(entry);
  return true;
}

function removeEntry(set: PermissionRuleSet, rule: PermissionRule): boolean {
  const target = rule.effect === 'allow' ? set.allow : set.deny;
  const idx = target.findIndex((e) => e.pattern === rule.pattern);
  if (idx === -1) return false;
  target.splice(idx, 1);
  return true;
}

function cloneRuleSet(set: PermissionRuleSet): PermissionRuleSet {
  return {
    allow: set.allow.map((e) => ({ ...e })),
    deny: set.deny.map((e) => ({ ...e })),
  };
}

function normalizeWorkspaceFile(file: WorkspacePermissionsFile): WorkspacePermissionsFile {
  return {
    version: PERMISSIONS_FILE_VERSION,
    workspace: {
      allow: normalizeEntries(file.workspace?.allow),
      deny: normalizeEntries(file.workspace?.deny),
    },
    sessions: Array.isArray(file.sessions)
      ? file.sessions.map((b) => ({
          session_id: String(b.session_id),
          allow: normalizeEntries(b.allow),
          deny: normalizeEntries(b.deny),
          ...(b.created_at ? { created_at: b.created_at } : {}),
          ...(b.last_used_at ? { last_used_at: b.last_used_at } : {}),
        }))
      : [],
  };
}

/**
 * Best-effort one-shot migration from the v1 schema (top-level allow/deny
 * arrays, optional history) to the v2 schema (workspace + sessions buckets).
 *
 * Tolerant of two v1 shapes seen in the wild:
 *   - allow/deny as `string[]`           — original format
 *   - allow/deny as `[{pattern,...}]`    — current on-disk shape produced by
 *                                          the existing store.update() path
 *
 * Any legacy `history[]` array is silently dropped — audit trail now lives
 * in the structured log.
 */
function migrateLegacy(value: unknown): WorkspacePermissionsFile {
  if (!value || typeof value !== 'object') {
    return emptyWorkspacePermissionsFile();
  }
  const v = value as {
    allow?: unknown;
    deny?: unknown;
  };
  return {
    version: PERMISSIONS_FILE_VERSION,
    workspace: {
      allow: normalizeEntries(v.allow),
      deny: normalizeEntries(v.deny),
    },
    sessions: [],
  };
}

function normalizeEntries(value: unknown): PermissionRuleEntry[] {
  if (!Array.isArray(value)) return [];
  const out: PermissionRuleEntry[] = [];
  for (const raw of value) {
    if (typeof raw === 'string') {
      out.push({ pattern: raw, scope: inferScope(raw) });
    } else if (raw && typeof raw === 'object') {
      const pattern = (raw as { pattern?: unknown }).pattern;
      if (typeof pattern !== 'string' || pattern === '') continue;
      const scope = (raw as { scope?: unknown }).scope as
        | PermissionRuleEntry['scope']
        | undefined;
      // Anything that made it onto disk is by definition persistent — the
      // serializer drops `persist: false` entries before write — so we
      // intentionally ignore any `persist` field we read back. This makes
      // hand-edited / pre-existing files robust: a stray `"persist": false`
      // on disk is treated as the default (`true`) rather than vanishing
      // again on the next write.
      out.push({
        pattern,
        scope: scope ?? inferScope(pattern),
      });
    }
  }
  return out;
}

// ── serialization filter ──────────────────────────────────────────────────
//
// `this.file` is the in-memory source of truth and intentionally holds both
// persisted and transient (`persist: false`) entries — the latter need to
// participate in `query()` for the lifetime of their session bucket. But
// they MUST NOT be written to disk: do so and an unrelated `writeToDisk()`
// (e.g. a user grant on a different session, `pruneSessionsExcept()`, etc.)
// would silently leak transient autonomous-session grants into
// `permissions.json`, surviving across restarts.
//
// This helper produces a serializable view that
//   * drops every entry with `persist === false`
//   * omits any session bucket that ends up with both allow & deny empty
//     after the drop (no point persisting an empty bucket; a fresh load
//     would discard it anyway, and it would just clutter the file).
//
// Workspace-tier entries flow through the same filter for symmetry, even
// though no current caller stages a transient workspace rule.

function serializableSnapshot(
  file: WorkspacePermissionsFile,
): WorkspacePermissionsFile {
  return {
    version: file.version,
    workspace: filterPersistentSet(file.workspace),
    sessions: file.sessions.flatMap((b) => {
      const filtered = filterPersistentSet(b);
      if (filtered.allow.length === 0 && filtered.deny.length === 0) return [];
      const out: SessionPermissionBucket = {
        session_id: b.session_id,
        allow: filtered.allow,
        deny: filtered.deny,
        ...(b.created_at ? { created_at: b.created_at } : {}),
        ...(b.last_used_at ? { last_used_at: b.last_used_at } : {}),
      };
      return [out];
    }),
  };
}

function filterPersistentSet(set: PermissionRuleSet): PermissionRuleSet {
  return {
    allow: set.allow.filter((e) => e.persist !== false),
    deny: set.deny.filter((e) => e.persist !== false),
  };
}

/**
 * Carry transient (`persist: false`) session grants across a watcher-driven
 * reload. `serializableSnapshot` deliberately omits them from every disk write,
 * so a fresh `readFromDisk()` is missing every transient entry still live in
 * memory. Without this merge, `reload()` would replace `this.file` and silently
 * revoke the permission grants of a still-live autonomous session (the
 * autodream rebuild agent's `semantic_*` ceiling) the first time any other
 * write reloaded the file.
 *
 * Only `persist === false` entries are re-staged: anything that survived on
 * disk is already represented in `next`, and re-staging persisted entries would
 * clobber a concurrent external edit. `load()` is unaffected because a freshly
 * constructed store starts with an empty `this.file` — there is nothing to
 * reapply, so a genuine reopen correctly drops transient grants.
 */
function reapplyTransientSessionEntries(
  from: WorkspacePermissionsFile,
  to: WorkspacePermissionsFile,
): void {
  for (const bucket of from.sessions) {
    const transientAllow = bucket.allow.filter((e) => e.persist === false);
    const transientDeny = bucket.deny.filter((e) => e.persist === false);
    if (transientAllow.length === 0 && transientDeny.length === 0) continue;
    let target = to.sessions.find((b) => b.session_id === bucket.session_id);
    if (!target) {
      target = {
        session_id: bucket.session_id,
        allow: [],
        deny: [],
        ...(bucket.created_at ? { created_at: bucket.created_at } : {}),
        ...(bucket.last_used_at ? { last_used_at: bucket.last_used_at } : {}),
      };
      to.sessions.push(target);
    }
    for (const e of transientAllow) {
      if (!target.allow.some((x) => x.pattern === e.pattern)) {
        target.allow.push({ ...e });
      }
    }
    for (const e of transientDeny) {
      if (!target.deny.some((x) => x.pattern === e.pattern)) {
        target.deny.push({ ...e });
      }
    }
  }
}
