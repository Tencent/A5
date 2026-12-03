// localfs source — `SourceContract<LocalfsEntity>`.
// Subscribe semantics:
//   - first call (no sinceSeq): walk the workspace tree applying the ingestion ignore rules, emit one `created` event per surviving file.
//   - increments: `fs.watch(root, { recursive: true })` with 200 ms debouncing
//     per (path, kind). For each settled event we stat the file to decide
//     between `changed` / `deleted`. Renames may surface as one `deleted` +
//     one `created` depending on fs.watch's quirks (acceptable for v0).
//   - subscribe returns a {close} which tears down the watcher.
// This source is the single choke point for ingestion filtering (§3.12.8):
// skipping here means no context node, no source event, no `AciStore` write, no
// Diff Engine batch item, and no semantic build manifest row. Filtering further
// downstream would still leave DB rows, and semantic build selects candidates
// with an unconditional full `SELECT`.
// `origin: 'agent'` heuristic: harness keeps a 5 s TTL set of
// paths recently written via agent tools; events for those paths get
// `origin: 'agent'`. v0.2 implementation lands in Phase 7 with Diff Engine;
// for Phase 6 every event is `'external'`.
// `id` shape: `localfs:<workspace-relative-path>`. The `:` prefix lets the
// mentioned-tracker accept either the bare relative path or the namespaced
// id when matching candidates from user messages.

import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import {
  A5IGNORE_BASENAME,
  loadIngestionIgnoreRules,
  type IngestionIgnoreRules,
} from '../../../shared/ingestion-ignore.js';
import type {
  SourceContract,
  SourceEvent,
  SourceSubscription,
} from '@a5/sdk';
import type { AciSourceDefinition } from '../definition.js';

export const LOCALFS_SOURCE_TYPE = 'localfs';

export interface LocalfsEntity {
  path: string;     // workspace-relative
  size: number;
  mtime: string;
}

export const LOCALFS_SOURCE_DEFINITION = {
  type: LOCALFS_SOURCE_TYPE,
  create: createLocalfsSource,
} satisfies AciSourceDefinition<LocalfsEntity>;

const WATCH_DEBOUNCE_MS = 200;

export function createLocalfsSource(
  workspaceRoot: string,
): SourceContract<LocalfsEntity> {
  const absRoot = path.resolve(workspaceRoot);
  return {
    type: LOCALFS_SOURCE_TYPE,
    async subscribe(cb, sinceSeq) {
      let seq = sinceSeq ?? 0;
      const nextSeq = (): number => ++seq;
      // Track which workspace-relative paths we've already announced as
      // `created`. Without this, fs.watch increments fire `changed` events for
      // files that the ACI has never seen before, AciStore.patch returns 0
      // changes, and Diff Engine never gets the `aci_node.created` it needs.
      const seen = new Set<string>();

      // Rules are recompiled when `.a5ignore` changes so the
      // user sees an effect without restarting the workspace.
      let rules = await loadIngestionIgnoreRules(absRoot);

      /**
       * Announce one full scan. Surviving files become `created`; files that
       * exist but are now binary/oversize become an idempotent
       * `deleted{ignored}` so a node created before the file changed can still
       * retire. The receiver no-ops the latter when it has no such node.
 */
      async function scan(): Promise<void> {
        for await (const item of walk(absRoot, rules)) {
          if (isWalkSkip(item)) {
            seen.delete(item.path);
            cb({
              type: 'deleted',
              seq: nextSeq(),
              updated_at: new Date().toISOString(),
              origin: 'external',
              path: item.path,
              id: `${LOCALFS_SOURCE_TYPE}:${item.path}`,
              ignored: true,
            });
            continue;
          }
          seen.add(item.path);
          cb({
            type: 'created',
            seq: nextSeq(),
            updated_at: item.mtime,
            origin: 'external',
            entity: item,
            path: item.path,
            id: `${LOCALFS_SOURCE_TYPE}:${item.path}`,
          });
        }
      }

      // 1. initial full-scan.
      if (sinceSeq !== undefined) {
        // v0 simplification: no exact replay — re-emit `reset` so the receiver
        // re-runs full-scan path. Documents this behavior.
        cb({ type: 'reset', seq: nextSeq(), reason: 'replay_unavailable' });
      }
      await scan();

      // 2. incremental watch.
      const pending = new Map<string, NodeJS.Timeout>();
      const watcher = fs.watch(
        absRoot,
        { recursive: true, persistent: false },
        (_eventType, filename) => {
          if (typeof filename !== 'string') return;
          // Only the workspace-root `.a5ignore` is loaded, so a nested one must
          // not trigger a rescan: the recompiled rules would be identical and
          // the rescan plus main-process reconcile would be pure waste (a
          // monorepo with vendored `.a5ignore` files would do it repeatedly).
          // `fs.watch(recursive)` reports root-level files by bare basename.
          if (filename === A5IGNORE_BASENAME) {
            schedule(filename, () => {
              reloadRules().catch(() => {
                /* keep the previous rules; the watcher stays alive */
              });
            });
            return;
          }
          const relative = toPosixRelative(filename);
          // An excluded path still needs `emitOne` when we have already
          // announced it: that is the retirement path (§3.12.8). Returning
          // early for everything excluded would strand nodes ingested before
          // the rules covered them as ones that never update again.
          if (rules.classify(relative) === 'exclude' && !seen.has(relative)) {
            return;
          }
          schedule(filename, () => void emitOne(filename));
        },
      );
      watcher.on('error', () => {
        /* best-effort watcher; initial scan already ran */
      });

      function schedule(key: string, run: () => void): void {
        const existing = pending.get(key);
        if (existing) clearTimeout(existing);
        pending.set(
          key,
          setTimeout(() => {
            pending.delete(key);
            run();
          }, WATCH_DEBOUNCE_MS),
        );
      }

      // A rule change must be discoverable: without a rescan the user saves
      // `@code` and sees nothing happen. `reset` makes the receiver re-run the
      // full-scan path, which re-declares every surviving file;
      // fingerprint reconcile keeps unchanged nodes from re-entering the Diff
      // Engine pipeline, and the main process tombstones the newly-excluded
      // ones.
      //
      // `seen` is deliberately NOT cleared: it is our record of what the
      // receiver already knows about, and dropping it would both strand those
      // entities (no retirement path) and swallow deletes that land during the
      // rescan window. The rescan only ever adds to it.
      async function reloadRules(): Promise<void> {
        rules = await loadIngestionIgnoreRules(absRoot);
        cb({ type: 'reset', seq: nextSeq(), reason: 'rules_changed' });
        await scan();
      }

      async function emitOne(rel: string): Promise<void> {
        const relative = toPosixRelative(rel);
        const abs = path.join(absRoot, rel);
        let stat;
        try {
          stat = await fsp.stat(abs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            if (seen.delete(relative)) {
              cb({
                type: 'deleted',
                seq: nextSeq(),
                updated_at: new Date().toISOString(),
                origin: 'external',
                path: relative,
                id: `${LOCALFS_SOURCE_TYPE}:${relative}`,
              });
            }
            return;
          }
          return;
        }
        // `isFile()` gates the content sniff below: a `read` on a FIFO, socket,
        // or device file blocks forever.
        if (!stat.isFile()) return;
        const entity: LocalfsEntity = {
          path: relative,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
        };
        const verdict = await rules.judgeFile(absRoot, {
          relativePath: relative,
          size: stat.size,
        });
        if (verdict.skip) {
          // A file that was ingested before the rules covered it must not stay
          // as a node that never updates again, so a suppressed change carries
          // a tombstone request instead of vanishing (§3.12.8).
          //
          // For a content-derived exclusion (binary / oversize) we cannot rely
          // on `seen`: a file that was already binary at scan time never
          // entered it, yet an earlier release may well have ingested it. The
          // retirement is idempotent — the receiver no-ops when there is no
          // such node — so emit it regardless. Rule-derived exclusions do use
          // `seen`, otherwise every touch inside `node_modules` would announce
          // a retirement.
          const contentDerived =
            verdict.reason === 'size' || verdict.reason === 'binary';
          const known = seen.delete(relative);
          if (known || contentDerived) {
            cb({
              type: 'deleted',
              seq: nextSeq(),
              updated_at: new Date().toISOString(),
              origin: 'external',
              path: relative,
              id: `${LOCALFS_SOURCE_TYPE}:${relative}`,
              ignored: true,
            });
          }
          return;
        }
        const isNew = !seen.has(relative);
        seen.add(relative);
        cb({
          type: isNew ? 'created' : 'changed',
          seq: nextSeq(),
          updated_at: entity.mtime,
          origin: 'external',
          entity,
          path: relative,
          id: `${LOCALFS_SOURCE_TYPE}:${relative}`,
        });
      }

      const sub: SourceSubscription = {
        async close() {
          for (const t of pending.values()) clearTimeout(t);
          pending.clear();
          watcher.close();
        },
      };
      return sub;
    },
  };
}

/** fs.watch yields platform-separated names; ACI ids are `/`-separated. */
function toPosixRelative(relative: string): string {
  return path.sep === '/' ? relative : relative.split(path.sep).join('/');
}

// ── walker ────────────────────────────────────────────────────────────────

/**
 * A file the walk decided against. Only *content-derived* exclusions are
 * reported: a file that exists but is now binary or oversize may already be a
 * node from before it changed, and a rescan is the only chance to retire it —
 * the rules-fingerprint reconcile cannot see it, because the rules did not
 * change, only the file did.
 *
 * Rule-derived exclusions are deliberately NOT reported. Emitting them would
 * mean announcing a retirement for every file under `node_modules` on every
 * scan, and those are already covered by the fingerprint reconcile whenever the
 * rules that exclude them actually change.
 */
interface WalkSkip {
  kind: 'skip';
  path: string;
}

type WalkItem = LocalfsEntity | WalkSkip;

function isWalkSkip(item: WalkItem): item is WalkSkip {
  return (item as WalkSkip).kind === 'skip';
}

async function* walk(
  absRoot: string,
  rules: IngestionIgnoreRules,
): AsyncGenerator<WalkItem, void, void> {
  async function* recurse(
    dir: string,
    relativeDir: string,
  ): AsyncGenerator<WalkItem> {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const relative = relativeDir === '' ? e.name : `${relativeDir}/${e.name}`;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        // Content under an excluded directory cannot be rescued by a later
        // `!` — the walk never reaches it. Same trap git itself has.
        if (rules.shouldSkipDirectory(relative)) continue;
        yield* recurse(full, relative);
      } else if (e.isFile()) {
        let stat;
        try {
          stat = await fsp.stat(full);
        } catch {
          continue;
        }
        const verdict = await rules.judgeFile(absRoot, {
          relativePath: relative,
          size: stat.size,
        });
        if (verdict.skip) {
          if (verdict.reason === 'size' || verdict.reason === 'binary') {
            yield { kind: 'skip', path: relative };
          }
          continue;
        }
        yield {
          path: relative,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
        };
      }
    }
  }
  // The workspace root itself never participates in matching: a workspace may
  // legitimately live at `~/.config/notes`, and testing the traversal origin
  // against the dot-prefix rule would exclude everything.
  yield* recurse(absRoot, '');
}

/** Receivers may pass us a `SourceEvent` and we'll forward as-is. */
export type LocalfsSourceEvent = SourceEvent<LocalfsEntity>;
