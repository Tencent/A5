import { routeBatch } from './router.js';
import {
  getBatchBucket,
  getState,
  IDLE_WINDOW_MS,
  MAX_BATCH_SIZE,
  sourceTypeForItem,
  type BatchItem,
} from './state.js';

export function addBatchItem(workspaceId: string, item: BatchItem): void {
  const workspaceState = getState();
  const sourceType = sourceTypeForItem(item);
  const bucket = getBatchBucket(workspaceState, sourceType);
  bucket.items.push(item);
  if (bucket.items.length >= MAX_BATCH_SIZE) {
    flush(workspaceId, sourceType);
    return;
  }

  schedule(workspaceId, sourceType);
}

function schedule(workspaceId: string, sourceType: string): void {
  const workspaceState = getState();
  const bucket = getBatchBucket(workspaceState, sourceType);
  if (bucket.timer) return;

  // Steady-state idle window. Cold-start anti-storm now lives in the store
  // layer (fingerprint reconcile), so there is no longer a stretched
  // cold-start window — unchanged replay events never reach the batcher.
  bucket.timer = setTimeout(() => {
    flush(workspaceId, sourceType);
  }, IDLE_WINDOW_MS);
}

function flush(workspaceId: string, sourceType: string): void {
  const workspaceState = getState();
  const bucket = workspaceState.buckets.get(sourceType);
  if (!bucket) return;

  if (bucket.timer) {
    clearTimeout(bucket.timer);
    bucket.timer = null;
  }

  const batch = bucket.items;
  bucket.items = [];
  workspaceState.buckets.delete(sourceType);
  // Errors here must not throw. Diff Engine runs after the hook has returned,
  // so throwing would only surface as an unhandled rejection.
  void routeBatch(workspaceId, batch).catch(() => {});
}
