import * as path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentWikiGitSignal, withWikiGitSignal } from './operation-signal.js';
import { logWikiCleanupFailure } from './diagnostics.js';
import { WIKI_MODEL_ERROR } from './prompts.js';

interface PublicationOperation {
  rollback: Array<() => Promise<void>>;
  complete: Array<() => void>;
  committed: Array<() => Promise<void>>;
  lanes: Map<string, () => void>;
  rollingBack: boolean;
  finished: boolean;
}

const publicationOperation = new AsyncLocalStorage<PublicationOperation>();

export function hasWikiPublicationOperation(): boolean {
  const operation = publicationOperation.getStore();
  return Boolean(operation && !operation.finished && !operation.rollingBack);
}

export function onWikiPublicationRollback(rollback: () => Promise<void>): void {
  if (hasWikiPublicationOperation()) publicationOperation.getStore()!.rollback.push(rollback);
}

export function onWikiPublicationComplete(complete: () => void): void {
  if (hasWikiPublicationOperation()) publicationOperation.getStore()!.complete.push(complete);
  else complete();
}

/** Synchronize reader-facing files only after cancellation can no longer roll
 * back main. A failed refresh preserves the publication and is logged. */
export function onWikiPublicationCommitted(committed: () => Promise<void>): void {
  const operation = publicationOperation.getStore();
  if (!hasWikiPublicationOperation()) throw new Error(WIKI_MODEL_ERROR.publicationCommittedCallbackFailed);
  operation!.committed.push(committed);
}

/** Keep publication reversible, and retain its lane, until the caller's tool
 * handler has completed. A nested store call shares that same boundary. */
export async function withWikiPublicationOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (hasWikiPublicationOperation()) return operation();
  const signal = currentWikiGitSignal();
  const state: PublicationOperation = {
    rollback: [], complete: [], committed: [], lanes: new Map(), rollingBack: false, finished: false,
  };
  return publicationOperation.run(state, async () => {
    try {
      signal?.throwIfAborted();
      const result = await operation();
      signal?.throwIfAborted();
      for (const complete of state.complete) complete();
      state.finished = true;
      await withWikiGitSignal(undefined, async () => {
        for (const committed of state.committed) {
          try { await committed(); } catch (error) {
            logWikiCleanupFailure({
              event: 'workspace_wiki.publication.sync_failed',
              message: WIKI_MODEL_ERROR.localUserSyncFailed,
              scope: 'workspace_wiki.publication.sync', error,
              fields: { workspace_roots: [...state.lanes.keys()] },
            });
          }
        }
      });
      return result;
    } catch (error) {
      if (state.finished) throw error;
      state.rollingBack = true;
      const failures: unknown[] = [];
      await withWikiGitSignal(undefined, async () => {
        for (const rollback of [...state.rollback].reverse()) {
          try { await rollback(); } catch (rollbackError) {
            failures.push(rollbackError);
            logWikiCleanupFailure({
              event: 'workspace_wiki.publication.rollback_failed',
              message: WIKI_MODEL_ERROR.publicationRollbackFailed,
              scope: 'workspace_wiki.publication.rollback',
              error: rollbackError,
              fields: { workspace_roots: [...state.lanes.keys()] },
            });
          }
        }
      });
      if (failures.length) throw new AggregateError([error, ...failures],
        WIKI_MODEL_ERROR.publicationRollbackFailed, { cause: error });
      throw error;
    } finally {
      state.finished = true;
      for (const release of state.lanes.values()) release();
    }
  });
}

interface PublicationLane {
  tail: Promise<void>;
  queued: number;
  inFlight: boolean;
}

const lanes = new Map<string, PublicationLane>();

function laneFor(workspaceRoot: string): PublicationLane {
  const key = path.resolve(workspaceRoot);
  let lane = lanes.get(key);
  if (!lane) {
    lane = { tail: Promise.resolve(), queued: 0, inFlight: false };
    lanes.set(key, lane);
  }
  return lane;
}

function waitForPublicationTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  return new Promise((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const onAbort = (): void => { cleanup(); reject(signal.reason); };
    previous.then(() => { cleanup(); resolve(); }, (error) => { cleanup(); reject(error); });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Serialize only release validation and main integration for one workspace.
 *
 * Writers never cross this seam. They keep editing the shared workspace branch
 * while an immutable release snapshot waits here, is validated, and is merged.
  */
export async function publishWikiSnapshot<T>(
  workspaceRoot: string,
  publish: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(workspaceRoot);
  const operation = publicationOperation.getStore();
  if (hasWikiPublicationOperation() && operation!.lanes.has(key)) return publish();
  const lane = laneFor(key);
  const previous = lane.tail.catch(() => {});
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  lane.tail = previous.then(() => current);
  lane.queued += 1;

  let entered = false;
  let retained = false;
  const releaseLane = (): void => {
    if (entered) lane.inFlight = false;
    else lane.queued -= 1;
    release();
    void lane.tail.then(() => {
      if (lanes.get(key) === lane && lane.queued === 0 && !lane.inFlight) {
        lanes.delete(key);
      }
    });
  };
  try {
    const signal = currentWikiGitSignal();
    await waitForPublicationTurn(previous, signal);
    signal?.throwIfAborted();
    entered = true;
    lane.queued -= 1;
    lane.inFlight = true;
    retained = hasWikiPublicationOperation();
    if (retained) operation!.lanes.set(key, releaseLane);
    return await publish();
  } finally {
    if (!retained) releaseLane();
  }
}

export function wikiPublicationStatus(workspaceRoot: string): {
  queueLength: number;
  inFlight: boolean;
} {
  const lane = lanes.get(path.resolve(workspaceRoot));
  return {
    queueLength: lane?.queued ?? 0,
    inFlight: lane?.inFlight ?? false,
  };
}
