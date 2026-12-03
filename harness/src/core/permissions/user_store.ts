// User-level permissions store — XDG file `$XDG_CONFIG_HOME/a5/permissions.json`.
//
// This is the lowest-priority tier in the four-axis hierarchy
// (once → session → workspace → user). Rules here apply to *every* workspace
// for the current user; they're typically maintained by the user editing the
// file by hand or via a future "global permissions" UI.
//
// Same write contract as the workspace `PermissionsStore`:
//   - main process is the single writer
//   - atomic-rename on update
//   - `fs.watch` invalidation on a 200 ms debounce so external edits surface
//   - matching: deny first-match-wins, allow first-match-wins, else 'unknown'
//
// We keep this in a separate class (rather than parameterising
// PermissionsStore on a path) because the file lives outside any workspace,
// has its own version constant, and never carries per-session buckets.

import * as path from 'node:path';
import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { EventEmitter } from 'node:events';
import {
  USER_PERMISSIONS_FILE_VERSION,
  emptyUserPermissionsFile,
  inferScope,
  type UserPermissionsFile,
  type PermissionRuleEntry,
  type PermissionRuleSet,
  type PermissionDecision,
  type PermissionGrantedBy,
} from './types.js';
import type { PermissionRule } from '@a5/sdk';
import { match } from './matcher.js';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import { xdgConfigA5, resolveUserPath } from '../daemon/xdg.js';
import type { LogWriter } from '../logging/index.js';

const USER_PERMISSIONS_FILENAME = 'permissions.json';
const WATCH_DEBOUNCE_MS = 200;

export interface UserPermissionsUpdateOptions {
  /** Defaults to true. `false` keeps the change in memory only. */
  persist?: boolean;
  grantedBy?: PermissionGrantedBy;
}

export interface UserPermissionsRemoveOptions {
  persist?: boolean;
}

export class UserPermissionsStore extends EventEmitter {
  private file: UserPermissionsFile = emptyUserPermissionsFile();
  /** Concrete file path used for both reads and writes. */
  private resolvedPath: string | null = null;
  private watcher: fsSync.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private selfWriteToken = 0;
  /**
   * Optional structured logger for `permission.grant` audit lines. Replaces
   * the on-disk `history[]` array used by previous versions. When unset
   * (tests / one-shot CLIs) grants are still applied, just not logged.
    */
  private log: LogWriter | null = null;

  /** Standard write target (XDG, never the legacy fallback). */
  static writePath(): string {
    return path.join(xdgConfigA5(), USER_PERMISSIONS_FILENAME);
  }

  /** Inject a LogWriter for `permission.grant` audit lines. */
  setLogger(log: LogWriter | null): void {
    this.log = log;
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  async load(): Promise<void> {
    // Reads honour the legacy `~/.a5/` fallback; writes always go to XDG.
    this.resolvedPath = await resolveUserPath(USER_PERMISSIONS_FILENAME);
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

  /** Full file view (allow/deny entries with optional scope). */
  list(): UserPermissionsFile {
    return {
      version: this.file.version,
      allow: this.file.allow.map((e) => ({ ...e })),
      deny: this.file.deny.map((e) => ({ ...e })),
    };
  }

  /** Pattern-only view, mirroring the workspace store's `list()` shape. */
  listPatterns(): { version: typeof USER_PERMISSIONS_FILE_VERSION; allow: string[]; deny: string[] } {
    return {
      version: this.file.version,
      allow: this.file.allow.map((e) => e.pattern),
      deny: this.file.deny.map((e) => e.pattern),
    };
  }

  /**
   * Match a concrete rule string against the user-tier ruleset.
   * Order: deny first-match-wins, then allow first-match-wins, else 'unknown'.
    */
  query(ruleStr: string): PermissionDecision {
    for (const e of this.file.deny) {
      if (match(ruleStr, e.pattern)) return 'deny';
    }
    for (const e of this.file.allow) {
      if (match(ruleStr, e.pattern)) return 'allow';
    }
    return 'unknown';
  }

  /** Add a rule. Idempotent. */
  async update(
    rule: PermissionRule,
    opts: UserPermissionsUpdateOptions = {},
  ): Promise<{ applied: boolean }> {
    // NB: `opts.persist === false` on this tier is currently unused — every
    // caller persists user-tier grants. If a transient user-tier grant ever
    // becomes a thing, mirror the `persist`-on-entry / serializer-filter
    // pattern from `PermissionsStore` (workspace store) so that an unrelated
    // persisting `update()` can't leak the transient entry to the XDG file.
    const persist = opts.persist ?? true;
    const target = rule.effect === 'allow' ? this.file.allow : this.file.deny;
    if (target.some((e) => e.pattern === rule.pattern)) {
      return { applied: false };
    }
    const entry: PermissionRuleEntry = {
      pattern: rule.pattern,
      scope: inferScope(rule.pattern),
    };
    target.push(entry);
    this.logGrant(rule, opts.grantedBy ?? 'user', entry.scope ?? inferScope(rule.pattern));
    if (persist) await this.writeToDisk();
    this.emit('changed');
    return { applied: true };
  }

  /** Remove an exact `(effect, pattern)` rule. */
  async remove(
    rule: PermissionRule,
    opts: UserPermissionsRemoveOptions = {},
  ): Promise<{ applied: boolean }> {
    const persist = opts.persist ?? true;
    const target = rule.effect === 'allow' ? this.file.allow : this.file.deny;
    const idx = target.findIndex((e) => e.pattern === rule.pattern);
    if (idx === -1) return { applied: false };
    target.splice(idx, 1);
    if (persist) await this.writeToDisk();
    this.emit('changed');
    return { applied: true };
  }

  /** Convenience accessor — used by `PermissionManager` for cross-tier scans. */
  asRuleSet(): PermissionRuleSet {
    return {
      allow: this.file.allow.map((e) => ({ ...e })),
      deny: this.file.deny.map((e) => ({ ...e })),
    };
  }

  // ── io ──────────────────────────────────────────────────────────────────

  private async readFromDisk(): Promise<UserPermissionsFile> {
    const filePath = this.resolvedPath ?? UserPermissionsStore.writePath();
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyUserPermissionsFile();
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Corrupt JSON — start fresh in-memory; next write rewrites the file.
      return emptyUserPermissionsFile();
    }
    if (!parsed || typeof parsed !== 'object') {
      return emptyUserPermissionsFile();
    }
    const v = parsed as Partial<UserPermissionsFile> & {
      allow?: unknown;
      deny?: unknown;
    };
    return {
      version: USER_PERMISSIONS_FILE_VERSION,
      allow: normalizeEntries(v.allow),
      deny: normalizeEntries(v.deny),
    };
  }

  private async writeToDisk(): Promise<void> {
    this.selfWriteToken++;
    // Always write to the canonical XDG path even if we read from `~/.a5/`.
    const target = UserPermissionsStore.writePath();
    await atomicWriteJson(target, this.file);
    // Re-anchor reads to the path we just wrote, so subsequent loads don't
    // race the legacy file.
    this.resolvedPath = target;
  }

  private startWatcher(): void {
    if (!this.resolvedPath) return;
    const dir = path.dirname(this.resolvedPath);
    try {
      fsSync.mkdirSync(dir, { recursive: true });
      this.watcher = fsSync.watch(dir, { persistent: false }, (_event, filename) => {
        if (filename !== USER_PERMISSIONS_FILENAME) return;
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
          `[user-permissions] reload failed:`,
          (err as Error).message,
        );
      });
    }, WATCH_DEBOUNCE_MS);
  }

  private async reload(): Promise<void> {
    this.file = await this.readFromDisk();
    this.emit('changed');
  }

  /** Best-effort `permission.grant` audit line. */
  private logGrant(
    rule: PermissionRule,
    grantedBy: PermissionGrantedBy,
    scope: ReturnType<typeof inferScope>,
  ): void {
    const log = this.log;
    if (!log) return;
    void log
      .write({
        level: 'info',
        source: 'harness',
        event: 'permission.grant',
        message: `${rule.effect} ${rule.pattern} (user)`,
        fields: {
          rule: rule.pattern,
          effect: rule.effect,
          hierarchy: 'user',
          scope,
          granted_by: grantedBy,
        },
      })
      .catch(() => {
        /* best-effort audit */
      });
  }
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
      out.push({ pattern, scope: scope ?? inferScope(pattern) });
    }
  }
  return out;
}
