// Workspace lifecycle.
//
// Surface (matches interface table):
//   list()  — known workspaces from the global registry
//   mount() — open an existing dir as a workspace (initialize `.a5/` if absent)
//   pin()   — desired active; runtime activation is handled by HarnessServices
//   unpin() — desired dormant; runtime teardown is handled by HarnessServices
//
// The daemon persists only registered workspaces and desired active ids.
// Frontends own their focused/selected workspace locally.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  ensureWorkspaceDirs,
  readWorkspaceMeta,
  writeWorkspaceMeta,
  type WorkspaceMeta,
} from './meta.js';
import {
  readRegistry,
  writeRegistry,
  type WorkspaceRegistry,
} from './registry.js';
import { uuid } from '../../shared/ids.js';
import { retireLegacyWorkspaceAciShim } from '../../aci/legacy-shim.js';
import { ensureHarnessSkills } from '../../skills/index.js';
import type { LogWriter } from '../logging/writer.js';
import {
  KeyedSerialQueue,
  SerialQueue,
} from '../../shared/with-timeout.js';

function dedupe(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => id !== ''))];
}

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((id, idx) => id === right[idx]);
}

const WORKSPACE_METADATA_UNAVAILABLE_CODES = new Set([
  'EACCES',
  'EBUSY',
  'EPERM',
  'EIO',
  'ENODEV',
  'ENOTDIR',
  'ENXIO',
  'EISDIR',
  'ELOOP',
  'ESTALE',
  'ETIMEDOUT',
]);

function isWorkspaceMetadataUnavailableError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return (
    typeof code === 'string' &&
    WORKSPACE_METADATA_UNAVAILABLE_CODES.has(code)
  );
}

export type WorkspaceHealth =
  | 'starting'
  | 'running'
  | 'restarting'
  | 'degraded'
  | 'stopping'
  | 'gave_up';

export interface WorkspaceListEntry extends WorkspaceMeta {
  state: 'dormant' | 'active';
  health?: WorkspaceHealth;
  health_message?: string;
}

export interface RegisteredWorkspaceEntry {
  id: string;
  root: string;
  state: 'dormant' | 'active';
}

export type WorkspacePinOwner = 'user' | 'scheduler-transient';

interface RegistryMutation<T> {
  reg: WorkspaceRegistry;
  value: T;
  commitMemory?: () => void;
  lifecycleKey?: string;
  afterCommit?: () => Promise<void> | void;
  rollback?: () => Promise<void> | void;
}

interface RegistryView {
  entries: WorkspaceListEntry[];
  survivors: WorkspaceRegistry['entries'];
  activeIds: string[];
  cleanupNeeded: boolean;
  unavailableIds: Set<string>;
}

export class WorkspaceNotFoundError extends Error {
  constructor(public readonly id: string) {
    super(`workspace not found in registry: id=${id}`);
    this.name = 'WorkspaceNotFoundError';
  }
}

interface CanonicalRegistryForMeta {
  entries: WorkspaceRegistry['entries'];
  activeIds: string[];
  aliasIds: Set<string>;
}

export class WorkspaceManager {
  constructor(private readonly skillLogger?: () => LogWriter | undefined) {}

  private readonly registryQueue = new SerialQueue();
  /** Preserve open/close order per workspace without serializing unrelated roots. */
  private readonly lifecycleQueues = new KeyedSerialQueue<string>();
  private activeIds = new Set<string>();
  /**
   * Runtime activation ownership. User ownership is
   * idempotent; scheduler-transient ownership is reference-counted so two
   * concurrent background jobs cannot tear each other's executor down.
 */
  private pinOwners = new Map<string, Map<WorkspacePinOwner, number>>();
  /** id -> meta cache (loaded on demand from `.a5/workspace.json`). */
  private cache = new Map<string, WorkspaceMeta>();
  /** 产品版本，由 HarnessServices 构造时注入；写入新 workspace.json 的 a5_version。 */
  agentVersion = '0.0.0';

  /**
   * Restore registry state into memory. Runtime restoration happens when
   * HarnessServices.restoreDesiredActiveSet() re-pins each active id.
 */
  async restoreActive(): Promise<WorkspaceMeta[]> {
    return this.withRegistryTransaction(async (reg) => {
      const view = await this.buildRegistryView(reg);
      const nextReg = {
        entries: view.survivors,
        active_ids: view.activeIds,
      };
      const activeMetas = view.entries.filter((entry) => entry.state === 'active');
      for (const meta of activeMetas) {
        await this.ensureWorkspaceRuntimeFiles(meta);
      }
      return {
        reg: nextReg,
        value: activeMetas,
        commitMemory: () => {
          this.activeIds = new Set(view.activeIds);
          this.pinOwners = new Map(
            view.activeIds.map((id) => [
              id,
              new Map<WorkspacePinOwner, number>([['user', 1]]),
            ]),
          );
          this.pruneCacheToRegistry(view.survivors);
          this.dropUnavailableCacheEntries(view.unavailableIds);
          this.cacheMetas(view.entries);
        },
      };
    });
  }

  private async withRegistryTransaction<T>(
    fn: (reg: WorkspaceRegistry) => Promise<RegistryMutation<T>>,
  ): Promise<T> {
    const run = this.registryQueue.run(async () => {
      const current = await readRegistry();
      const {
        reg,
        value,
        commitMemory,
        lifecycleKey,
        afterCommit,
        rollback,
      } =
        await fn(current);
      if (afterCommit && !lifecycleKey) {
        throw new Error('workspace lifecycle mutation is missing its key');
      }
      try {
        await writeRegistry(reg);
      } catch (err) {
        await rollback?.();
        throw err;
      }
      commitMemory?.();
      const lifecycle = afterCommit
        ? this.enqueueLifecycle(lifecycleKey!, afterCommit)
        : undefined;
      return { value, lifecycle };
    });
    const { value, lifecycle } = await run;
    if (lifecycle) await lifecycle;
    return value;
  }

  private enqueueLifecycle(
    key: string,
    fn: () => Promise<void> | void,
  ): Promise<void> {
    return this.lifecycleQueues.run(key, fn);
  }

  private async findByIdNoTransaction(
    id: string,
    reg: WorkspaceRegistry,
  ): Promise<WorkspaceMeta | undefined> {
    let entry = reg.entries.find((e) => e.id === id);
    if (!entry) {
      for (const candidate of reg.entries) {
        const meta = await readWorkspaceMeta(candidate.root);
        if (meta?.id === id) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return undefined;
    const cached = this.cache.get(id);
    if (cached && cached.root === entry.root) return cached;
    const meta = await readWorkspaceMeta(entry.root);
    return meta ?? undefined;
  }

  private canonicalizeRegistryForMeta(
    reg: WorkspaceRegistry,
    meta: WorkspaceMeta,
    aliases: string[] = [],
  ): CanonicalRegistryForMeta {
    const aliasIds = new Set([
      ...aliases,
      meta.id,
      ...reg.entries
        .filter((entry) => entry.root === meta.root || entry.id === meta.id)
        .map((entry) => entry.id),
    ]);
    const entries = reg.entries
      .filter((entry) => !aliasIds.has(entry.id) && entry.root !== meta.root)
      .concat({ id: meta.id, root: meta.root });
    const entryIds = new Set(entries.map((entry) => entry.id));
    const activeIds = dedupe(
      reg.active_ids.map((activeId) =>
        aliasIds.has(activeId) ? meta.id : activeId,
      ),
    ).filter((activeId) => entryIds.has(activeId));
    return { entries, activeIds, aliasIds };
  }

  private pruneCacheToRegistry(entries: WorkspaceRegistry['entries']): void {
    const ids = new Set(entries.map((entry) => entry.id));
    for (const id of this.cache.keys()) {
      if (!ids.has(id)) this.cache.delete(id);
    }
  }

  private cacheMetas(metas: readonly WorkspaceMeta[]): void {
    for (const meta of metas) {
      this.cache.set(meta.id, meta);
    }
  }

  private dropUnavailableCacheEntries(ids: ReadonlySet<string>): void {
    for (const id of ids) this.cache.delete(id);
  }

  private async buildRegistryView(reg: WorkspaceRegistry): Promise<RegistryView> {
    const metas: WorkspaceMeta[] = [];
    let cleanupNeeded = false;
    const survivors: WorkspaceRegistry['entries'] = [];
    const seenIds = new Set<string>();
    const seenRoots = new Set<string>();
    const idRemap = new Map<string, string>();
    const unavailableIds = new Set<string>();
    for (const entry of reg.entries) {
      let meta: WorkspaceMeta | null;
      try {
        meta = await readWorkspaceMeta(entry.root);
      } catch (error) {
        if (!isWorkspaceMetadataUnavailableError(error)) throw error;
        try {
          await this.onMetadataUnavailable?.(error, {
            id: entry.id,
            root: entry.root,
          });
        } catch (reportingError) {
          try {
            process.stderr.write(
              `[workspace_metadata_read] logging failed for ${entry.id} (${entry.root}): ${
                reportingError instanceof Error
                  ? reportingError.stack ?? reportingError.message
                  : String(reportingError)
              }; original: ${
                error instanceof Error
                  ? error.stack ?? error.message
                  : String(error)
              }\n`,
            );
          } catch {
            // stderr unavailable; list degradation must still continue.
          }
        }
        // One temporarily inaccessible workspace root must not block discovery
        // of other healthy roots. Preserve the registry entry, record the
        // original failure, and expose this one as degraded through the
        // include_unavailable projection.
        survivors.push(entry);
        unavailableIds.add(entry.id);
        continue;
      }
      if (!meta) {
        // A missing workspace root may be a temporarily unmounted external
        // volume. Preserve its durable registry entry and desired-active
        // intent; only the explicit forget/delete path may remove it.
        survivors.push(entry);
        unavailableIds.add(entry.id);
        continue;
      }
      idRemap.set(entry.id, meta.id);
      if (
        seenIds.has(meta.id) ||
        seenRoots.has(meta.root) ||
        entry.id !== meta.id ||
        entry.root !== meta.root
      ) {
        cleanupNeeded = true;
      }
      if (seenIds.has(meta.id) || seenRoots.has(meta.root)) {
        continue;
      }
      seenIds.add(meta.id);
      seenRoots.add(meta.root);
      metas.push(meta);
      survivors.push({ id: meta.id, root: meta.root });
    }
    const survivorIds = new Set(survivors.map((s) => s.id));
    const activeIds = dedupe(
      reg.active_ids.map((id) => idRemap.get(id) ?? id),
    ).filter((id) => survivorIds.has(id));
    cleanupNeeded = cleanupNeeded || !sameIds(activeIds, reg.active_ids);
    return {
      entries: metas.map((meta) => ({
        ...meta,
        state: activeIds.includes(meta.id) ? 'active' : 'dormant',
      })),
      survivors,
      activeIds,
      cleanupNeeded,
      unavailableIds,
    };
  }

  private async maybePruneRegistry(): Promise<void> {
    await this.withRegistryTransaction(async (reg) => {
      const view = await this.buildRegistryView(reg);
      const nextReg = {
        entries: view.survivors,
        active_ids: view.activeIds,
      };
      return {
        reg: nextReg,
        value: undefined,
        commitMemory: () => {
          this.activeIds = new Set([
            ...view.activeIds,
            ...[...this.pinOwners.entries()]
              .filter(([, owners]) => owners.size > 0)
              .map(([id]) => id),
          ]);
          this.pruneCacheToRegistry(view.survivors);
          this.dropUnavailableCacheEntries(view.unavailableIds);
          this.cacheMetas(view.entries);
        },
      };
    });
  }

  private async ensureWorkspaceRuntimeFiles(meta: WorkspaceMeta): Promise<void> {
    await retireLegacyWorkspaceAciShim(meta.root);
    await ensureHarnessSkills(this.skillLogger?.());
  }

  /**
   * List currently accessible registered workspaces. Temporarily unavailable
   * roots are omitted from this runtime view but retained in the registry so a
   * later remount can recover them without user intervention.
 */
  async list(): Promise<WorkspaceListEntry[]> {
    const reg = await readRegistry();
    const view = await this.buildRegistryView(reg);
    this.dropUnavailableCacheEntries(view.unavailableIds);
    this.cacheMetas(view.entries);
    if (view.cleanupNeeded) {
      void this.maybePruneRegistry().catch(() => {});
    }
    return view.entries;
  }

  /**
   * Return the durable registry without probing workspace-local metadata.
   * Used by discovery UIs so a temporarily unavailable external volume remains
   * visible and recoverable instead of looking like an unregistered workspace.
 */
  async listRegistered(): Promise<RegisteredWorkspaceEntry[]> {
    const reg = await readRegistry();
    const activeIds = new Set(reg.active_ids);
    return reg.entries.map((entry) => ({
      ...entry,
      state: activeIds.has(entry.id) ? 'active' : 'dormant',
    }));
  }

  /** Resolve one durable registry entry without touching its workspace root. */
  async findRegisteredById(
    id: string,
  ): Promise<RegisteredWorkspaceEntry | undefined> {
    return (await this.listRegistered()).find((entry) => entry.id === id);
  }

  /**
   * Mount an existing directory (or one we're about to create) as a workspace.
   * If `.a5/workspace.json` is absent we create it; otherwise we update
   * `last_active_at` and return the existing meta.
   *
   * `make` controls directory creation: `'require_dir'` rejects missing roots,
   * `'create_dir'` runs mkdir -p on the workspace root (used by `_a5/workspace/create`).
 */
  async mount(
    root: string,
    opts: { name?: string; make?: 'require_dir' | 'create_dir' } = {},
  ): Promise<WorkspaceMeta> {
    const absRoot = path.resolve(root);
    const make = opts.make ?? 'require_dir';

    if (make === 'create_dir') {
      await fs.mkdir(absRoot, { recursive: true });
    } else {
      const stat = await fs.stat(absRoot).catch(() => null);
      if (!stat || !stat.isDirectory()) {
        throw new Error(`mount: root is not a directory: ${absRoot}`);
      }
    }

    await ensureWorkspaceDirs(absRoot);
    await retireLegacyWorkspaceAciShim(absRoot);
    await ensureHarnessSkills(this.skillLogger?.());

    const now = new Date().toISOString();
    let meta = await readWorkspaceMeta(absRoot);
    if (meta) {
      meta = { ...meta, last_active_at: now };
    } else {
      meta = {
        id: uuid(),
        name: opts.name ?? path.basename(absRoot),
        root: absRoot,
        created_at: now,
        last_active_at: now,
        a5_version: this.agentVersion,
        active_plugins: [],
      };
    }
    await writeWorkspaceMeta(meta);

    return this.withRegistryTransaction(async (reg) => {
      const canonical = this.canonicalizeRegistryForMeta(reg, meta);
      const activeIds = dedupe([...canonical.activeIds, meta.id]);
      const nextReg = {
        entries: canonical.entries,
        active_ids: activeIds,
      };
      const nextOwners = new Map(this.pinOwners.get(meta.id) ?? []);
      nextOwners.set('user', 1);
      return {
        reg: nextReg,
        value: meta,
        commitMemory: () => {
          this.activeIds = new Set([
            ...this.activeIds,
            ...activeIds,
            meta.id,
          ]);
          this.pinOwners.set(meta.id, nextOwners);
          this.pruneCacheToRegistry(canonical.entries);
          this.cache.set(meta.id, meta);
        },
      };
    });
  }

  async pin(
    id: string,
    opts: { owner?: WorkspacePinOwner } = {},
  ): Promise<void> {
    const owner = opts.owner ?? 'user';
    try {
      await this.withRegistryTransaction(async (reg) => {
        const meta = await this.findByIdNoTransaction(id, reg);
        if (!meta) throw new WorkspaceNotFoundError(id);
        const canonical = this.canonicalizeRegistryForMeta(reg, meta, [id]);
        // Durable `active_ids` represents user intent. A scheduler lease is
        // runtime-only, so a daemon crash cannot promote a transient activation
        // into a user-pinned workspace on the next start.
        const persistedActiveIds =
          owner === 'user'
            ? dedupe([...canonical.activeIds, meta.id])
            : canonical.activeIds;
        const previousOwners = this.pinOwners.get(meta.id);
        const nextOwners = new Map(
          previousOwners ??
            (canonical.activeIds.includes(meta.id)
              ? ([['user', 1]] as Array<[WorkspacePinOwner, number]>)
              : []),
        );
        if (owner === 'user') {
          nextOwners.set(owner, 1);
        } else {
          nextOwners.set(owner, (nextOwners.get(owner) ?? 0) + 1);
        }
        await this.onBeforeActiveChanged?.(meta);
        return {
          reg: {
            entries: canonical.entries,
            active_ids: persistedActiveIds,
          },
          value: undefined,
          commitMemory: () => {
            this.activeIds = new Set([
              ...this.activeIds,
              ...persistedActiveIds,
              meta.id,
            ]);
            this.pinOwners.set(meta.id, nextOwners);
            this.pruneCacheToRegistry(canonical.entries);
            this.cache.set(meta.id, meta);
          },
          // pin is the canonical "desired active" entry point.
          // Always run the lifecycle callback so an active registry entry with a
          // missing runtime self-heals through HarnessServices.openWorkspace(id).
          lifecycleKey: meta.id,
          afterCommit: () => this.onActiveChanged?.(meta),
        };
      });
    } catch (error) {
      // A transient pin is a lease, not desired user state. Its in-memory owner
      // count is committed before lifecycle activation runs, so roll that count
      // back when activation fails; otherwise each retry leaks another lease.
      if (owner === 'scheduler-transient') {
        await this.deactivate(id, { drop: false, owner }).catch(() => undefined);
      }
      throw error;
    }
  }

  async unpin(
    id: string,
    opts: { owner?: WorkspacePinOwner; force?: boolean } = {},
  ): Promise<void> {
    await this.deactivate(id, {
      drop: false,
      owner: opts.owner ?? 'user',
      force: opts.force === true,
    });
  }

  /**
   * Remove a workspace from the global registry. Drops its entry
   * and removes it from `active_ids`.
   *
   * This never touches the workspace's on-disk `.a5/` or user files. Runtime
   * teardown is serialized through `onActiveRemoved`, including when an
   * activation callback was already queued but had not opened the runtime yet.
 */
  async forget(id: string): Promise<void> {
    await this.deactivate(id, { drop: true, owner: 'user', force: true });
  }

  /**
   * Shared transaction for `unpin` (deactivate, keep the entry) and `forget`
   * (deactivate + drop the entry). Both pull the workspace out of `active_ids`;
   * `drop` additionally removes the registry entry and evicts it from cache.
 */
  private async deactivate(
    id: string,
    {
      drop,
      owner,
      force = false,
    }: { drop: boolean; owner: WorkspacePinOwner; force?: boolean },
  ): Promise<void> {
    await this.withRegistryTransaction(async (reg) => {
      const meta = await this.findByIdNoTransaction(id, reg);
      if (!meta) throw new WorkspaceNotFoundError(id);
      const canonical = this.canonicalizeRegistryForMeta(reg, meta, [id]);
      const wasActive = this.activeIds.has(meta.id);
      const nextOwners = new Map(this.pinOwners.get(meta.id) ?? []);
      if (drop || force) {
        nextOwners.clear();
      } else if (owner === 'user') {
        nextOwners.delete(owner);
      } else {
        const count = nextOwners.get(owner) ?? 0;
        if (count <= 1) nextOwners.delete(owner);
        else nextOwners.set(owner, count - 1);
      }
      const remainsActive = nextOwners.size > 0;
      const needsRuntimeRemoval = (drop || wasActive) && !remainsActive;
      // The preflight installs runtime fences that the paired after-commit
      // callback clears. Never run only the first half when lifecycle handling
      // is intentionally detached (tests/embedders).
      const notifyRuntimeRemoval =
        needsRuntimeRemoval && this.onActiveRemoved !== undefined;
      const needsNonRemovingPreflight =
        !notifyRuntimeRemoval &&
        owner === 'user' &&
        wasActive &&
        !force;
      const rollback = notifyRuntimeRemoval
        ? await this.onBeforeActiveRemoved?.(meta, {
            force,
            installFence: true,
          })
        : needsNonRemovingPreflight
          ? await this.onBeforeActiveRemoved?.(meta, {
              force: false,
              installFence: false,
            })
          : undefined;
      const entries = drop
        ? canonical.entries.filter((entry) => entry.id !== meta.id)
        : canonical.entries;
      const persistedActiveIds =
        drop || owner === 'user'
          ? canonical.activeIds.filter((activeId) => activeId !== meta.id)
          : canonical.activeIds;
      const runtimeActiveIds = new Set([
        ...this.activeIds,
        ...persistedActiveIds,
      ]);
      if (remainsActive) runtimeActiveIds.add(meta.id);
      else runtimeActiveIds.delete(meta.id);
      return {
        reg: { entries, active_ids: persistedActiveIds },
        value: undefined,
        ...(rollback ? { rollback } : {}),
        commitMemory: () => {
          this.activeIds = runtimeActiveIds;
          if (nextOwners.size > 0) this.pinOwners.set(meta.id, nextOwners);
          else this.pinOwners.delete(meta.id);
          this.pruneCacheToRegistry(entries);
          if (drop) this.cache.delete(meta.id);
          else this.cache.set(meta.id, meta);
        },
        // unpin is the canonical "active -> dormant" exit.
        // A forget always queues teardown, even for an apparently dormant
        // workspace: a concurrent pin may already have queued an open callback.
        // The lifecycle queue guarantees open -> close ordering and prevents a
        // registry-deleted "ghost" runtime.
        ...(notifyRuntimeRemoval
          ? {
              lifecycleKey: meta.id,
              afterCommit: () => this.onActiveRemoved?.(meta),
            }
          : {}),
      };
    });
  }

  /**
   * Forget a workspace whose runtime has already been drained and closed by the
   * caller. This is the commit half of the workspace-delete two-phase protocol:
   * the caller retains the admission fence until this transaction completes.
 */
  async forgetClosed(id: string): Promise<void> {
    await this.withRegistryTransaction(async (reg) => {
      const meta = await this.findByIdNoTransaction(id, reg);
      if (!meta) {
        if (!reg.entries.some((entry) => entry.id === id)) {
          throw new WorkspaceNotFoundError(id);
        }
        const entries = reg.entries.filter((entry) => entry.id !== id);
        const persistedActiveIds = reg.active_ids.filter(
          (activeId) => activeId !== id,
        );
        return {
          reg: { entries, active_ids: persistedActiveIds },
          value: undefined,
          commitMemory: () => {
            this.activeIds.delete(id);
            this.pinOwners.delete(id);
            this.pruneCacheToRegistry(entries);
            this.cache.delete(id);
          },
        };
      }
      const canonical = this.canonicalizeRegistryForMeta(reg, meta, [id]);
      const entries = canonical.entries.filter((entry) => entry.id !== meta.id);
      const persistedActiveIds = canonical.activeIds.filter(
        (activeId) => activeId !== meta.id,
      );
      return {
        reg: { entries, active_ids: persistedActiveIds },
        value: undefined,
        commitMemory: () => {
          this.activeIds.delete(meta.id);
          this.pinOwners.delete(meta.id);
          this.pruneCacheToRegistry(entries);
          this.cache.delete(meta.id);
        },
        // Serialize a final close behind any activation callback that committed
        // immediately before this forget transaction. For an already-drained
        // runtime the close is idempotent; for a racing transient pin it
        // prevents a registry-deleted ghost runtime.
        ...(this.onActiveRemoved
          ? {
              lifecycleKey: meta.id,
              afterCommit: () => this.onActiveRemoved?.(meta),
            }
          : {}),
      };
    });
  }

  /** Look up a workspace by id without changing daemon activation state. */
  async findById(id: string): Promise<WorkspaceMeta | undefined> {
    const meta = await this.findByIdNoTransaction(id, await readRegistry());
    if (!meta) {
      this.cache.delete(id);
      return undefined;
    }
    this.cache.set(meta.id, meta);
    return meta;
  }

  /** Persist the manifests that actually loaded for this workspace runtime. */
  async setActivePlugins(id: string, pluginNames: string[]): Promise<WorkspaceMeta> {
    const activePlugins = dedupe(pluginNames);
    return this.withRegistryTransaction(async (reg) => {
      const meta = await this.findByIdNoTransaction(id, reg);
      if (!meta) throw new WorkspaceNotFoundError(id);
      const next = { ...meta, active_plugins: activePlugins };
      await writeWorkspaceMeta(next);
      const canonical = this.canonicalizeRegistryForMeta(reg, next, [id]);
      return {
        reg: {
          entries: canonical.entries,
          active_ids: canonical.activeIds,
        },
        value: next,
        commitMemory: () => {
          // `active_ids` only records durable user intent. Keep runtime-only
          // owners (notably SchedulerService's transient lease) active while
          // persisting the plugin manifests that were loaded for this runtime.
          this.activeIds = new Set([
            ...canonical.activeIds,
            ...[...this.pinOwners.entries()]
              .filter(([, owners]) => owners.size > 0)
              .map(([activeId]) => activeId),
          ]);
          this.pruneCacheToRegistry(canonical.entries);
          this.cache.set(next.id, next);
        },
      };
    });
  }

  /**
   * Resolve `id` to root via the synchronous in-memory cache or throw.
 */
  rootById(id: string): string {
    const meta = this.cache.get(id);
    if (!meta) throw new WorkspaceNotFoundError(id);
    return meta.root;
  }

  activeIdsSnapshot(): string[] {
    return [...this.activeIds];
  }

  /** Durable desired-active set, excluding runtime-only scheduler leases. */
  userActiveIdsSnapshot(): string[] {
    return [...this.pinOwners.entries()]
      .filter(([, owners]) => (owners.get('user') ?? 0) > 0)
      .map(([id]) => id);
  }

  /** Diagnostic/test snapshot of activation owners for one workspace. */
  pinOwnersSnapshot(id: string): Record<WorkspacePinOwner, number> {
    const owners = this.pinOwners.get(id);
    return {
      user: owners?.get('user') ?? 0,
      'scheduler-transient': owners?.get('scheduler-transient') ?? 0,
    };
  }

  /** Subscribe to "dormant -> active" transition. */
  onActiveChanged?: (meta: WorkspaceMeta) => Promise<void> | void;

  /** Record an inaccessible registered root without failing workspace discovery. */
  onMetadataUnavailable?: (
    error: unknown,
    entry: { id: string; root: string },
  ) => Promise<void> | void;

  /** Reject activation while a prior closing generation is unfinished. */
  onBeforeActiveChanged?: (meta: WorkspaceMeta) => Promise<void> | void;

  /** Subscribe to "active -> dormant" transition. */
  onActiveRemoved?: (meta: WorkspaceMeta) => Promise<void> | void;

  /** Admission fence/preflight performed inside the registry transaction. */
  onBeforeActiveRemoved?: (
    meta: WorkspaceMeta,
    opts: { force: boolean; installFence: boolean },
  ) => Promise<(() => Promise<void> | void) | void> | (() => Promise<void> | void) | void;
}
