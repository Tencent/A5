import type { AciContextNode, AciNode } from '@a5/sdk';

export const PLUGIN_NAME = 'diff-engine';
export const IDLE_WINDOW_MS = 2_000;
export const MAX_BATCH_SIZE = 50;
export const CONCURRENT_SPAWN_LIMIT = 3;
export const UNKNOWN_SOURCE_TYPE = 'unknown';

export type BatchItem =
  | { kind: 'created'; node: AciContextNode }
  | {
      kind: 'changed';
      nodeId: string;
      node?: AciContextNode;
      before: Partial<AciNode>;
      after: Partial<AciNode>;
    }
  | { kind: 'deleted'; nodeId: string; node: AciNode };

export interface BatchBucket {
  items: BatchItem[];
  timer: NodeJS.Timeout | null;
}

export interface WorkspaceState {
  buckets: Map<string, BatchBucket>;
}

const state: WorkspaceState = {
  buckets: new Map(),
};
let activeSummaryFillSpawns = 0;
const spawnWaiters: Array<() => void> = [];

export function getState(): WorkspaceState {
  return state;
}

export function getBatchBucket(
  workspaceState: WorkspaceState,
  sourceType: string,
): BatchBucket {
  let bucket = workspaceState.buckets.get(sourceType);
  if (!bucket) {
    bucket = { items: [], timer: null };
    workspaceState.buckets.set(sourceType, bucket);
  }
  return bucket;
}

export function sourceTypeForItem(item: BatchItem): string {
  if (item.kind === 'created') return item.node.source;
  if (item.kind === 'changed') {
    if (item.node) return item.node.source;

    const afterSource = sourceFromSnapshot(item.after);
    if (afterSource) return afterSource;

    const beforeSource = sourceFromSnapshot(item.before);
    if (beforeSource) return beforeSource;
  }
  if (item.kind === 'deleted') {
    const deletedSource = sourceFromSnapshot(item.node);
    if (deletedSource) return deletedSource;
  }
  return UNKNOWN_SOURCE_TYPE;
}

export async function withSummaryFillSpawnSlot<T>(
  fn: () => Promise<T>,
): Promise<T> {
  await acquireSummaryFillSpawnSlot();
  try {
    return await fn();
  } finally {
    releaseSummaryFillSpawnSlot();
  }
}

function sourceFromSnapshot(node: Partial<AciNode>): string | null {
  const source = (node as Partial<AciContextNode>).source;
  return typeof source === 'string' && source.trim() !== '' ? source : null;
}

async function acquireSummaryFillSpawnSlot(): Promise<void> {
  if (activeSummaryFillSpawns < CONCURRENT_SPAWN_LIMIT) {
    activeSummaryFillSpawns += 1;
    return;
  }

  await new Promise<void>((resolve) => {
    spawnWaiters.push(resolve);
  });
}

function releaseSummaryFillSpawnSlot(): void {
  const next = spawnWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeSummaryFillSpawns -= 1;
}
