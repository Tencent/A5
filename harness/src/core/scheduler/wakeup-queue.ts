import type { SchedulerTaskRef } from './agent/types.js';
import { canonicalTaskKey } from './agent/identity.js';

export type SchedulerWakeReason =
  | 'poll'
  | 'occurrence'
  | 'manual'
  | 'recovery'
  | 'pending';

export interface SchedulerWake {
  ref: SchedulerTaskRef;
  due_at: string;
  generation: number;
  reason: SchedulerWakeReason;
}

const CORE_PROPOSAL_OPERATION_ORDER = [
  'close_aci_epoch',
  'expire_sweep',
  'drain_capacity',
  'analyze',
] as const;

/**
 * All wakes in this input are already due. Requires each workspace's
 * store-only maintenance to be enqueued before model analysis, irrespective
 * of which historical due timestamp happens to be older.
 */
export function orderDueWakesForDispatch(wakes: SchedulerWake[]): SchedulerWake[] {
  const coreByWorkspace = new Map<string, SchedulerWake[]>();
  for (const wake of wakes) {
    if (wake.ref.kind !== 'core_proposal') continue;
    const group = coreByWorkspace.get(wake.ref.workspace_id) ?? [];
    group.push(wake);
    coreByWorkspace.set(wake.ref.workspace_id, group);
  }
  const emitted = new Set<string>();
  const out: SchedulerWake[] = [];
  for (const wake of wakes) {
    if (wake.ref.kind !== 'core_proposal') {
      out.push(wake);
      continue;
    }
    const workspaceId = wake.ref.workspace_id;
    if (emitted.has(workspaceId)) continue;
    emitted.add(workspaceId);
    const group = coreByWorkspace.get(workspaceId)!;
    group.sort((left, right) => {
      const leftOperation = extractCoreProposalOperation(left);
      const rightOperation = extractCoreProposalOperation(right);
      return CORE_PROPOSAL_OPERATION_ORDER.indexOf(leftOperation) -
        CORE_PROPOSAL_OPERATION_ORDER.indexOf(rightOperation);
    });
    out.push(...group);
  }
  return out;
}

/**
 * Pure derived min-heap for wakeups. Payloads deliberately contain no
 * prompt, permission grant, plugin candidate, or executor bridge.
 */
export class WakeupQueue {
  private static readonly COMPACTION_MIN_SIZE = 64;
  private static readonly COMPACTION_FACTOR = 4;
  private readonly heap: SchedulerWake[] = [];
  private readonly generations = new Map<string, number>();
  private readonly staleDrops: SchedulerWake[] = [];

  upsert(
    ref: SchedulerTaskRef,
    dueAt: string,
    reason: SchedulerWakeReason,
  ): SchedulerWake {
    const key = canonicalTaskKey(ref);
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    const wake = { ref, due_at: dueAt, generation, reason };
    this.heap.push(wake);
    this.siftUp(this.heap.length - 1);
    this.compactIfNeeded();
    return wake;
  }

  invalidate(ref: SchedulerTaskRef): number {
    const key = canonicalTaskKey(ref);
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    // A removed task will never publish another wake in many common paths.
    // Purge its tombstones now so both the heap and generation index remain
    // bounded when distinct tasks are repeatedly created and deleted.
    const retained: SchedulerWake[] = [];
    for (const wake of this.heap) {
      if (canonicalTaskKey(wake.ref) === key) this.staleDrops.push(wake);
      else retained.push(wake);
    }
    this.rebuild(retained);
    this.generations.delete(key);
    return generation;
  }

  peek(): SchedulerWake | null {
    this.dropStaleHead();
    return this.heap[0] ?? null;
  }

  popDue(now: string): SchedulerWake[] {
    const nowMs = Date.parse(now);
    const out: SchedulerWake[] = [];
    while (true) {
      this.dropStaleHead();
      const head = this.heap[0];
      if (!head || Date.parse(head.due_at) > nowMs) break;
      const wake = this.popHead();
      if (wake) out.push(wake);
    }
    return out;
  }

  get size(): number {
    return this.heap.length;
  }

  /** Returns stale generation entries discarded by the latest queue reads. */
  takeStaleDrops(): SchedulerWake[] {
    return this.staleDrops.splice(0);
  }

  private dropStaleHead(): void {
    while (this.heap[0] && !this.isCurrent(this.heap[0])) {
      const stale = this.popHead();
      if (stale) this.staleDrops.push(stale);
    }
  }

  private isCurrent(wake: SchedulerWake): boolean {
    return (
      this.generations.get(canonicalTaskKey(wake.ref)) === wake.generation
    );
  }

  /**
   * Lazy generation invalidation is cheap for near-term entries, but a stale
   * far-future node may otherwise never reach the heap head. Periodically
   * rebuild the derived heap so repeated upserts stay O(number of refs).
 */
  private compactIfNeeded(): void {
    const threshold = Math.max(
      WakeupQueue.COMPACTION_MIN_SIZE,
      this.generations.size * WakeupQueue.COMPACTION_FACTOR,
    );
    if (this.heap.length <= threshold) return;
    const current: SchedulerWake[] = [];
    for (const wake of this.heap) {
      if (this.isCurrent(wake)) current.push(wake);
      else this.staleDrops.push(wake);
    }
    this.rebuild(current);
  }

  private rebuild(wakes: SchedulerWake[]): void {
    this.heap.splice(0, this.heap.length, ...wakes);
    for (let index = Math.floor(this.heap.length / 2) - 1; index >= 0; index--) {
      this.siftDown(index);
    }
  }

  private popHead(): SchedulerWake | null {
    const head = this.heap[0];
    const tail = this.heap.pop();
    if (!head) return null;
    if (this.heap.length > 0 && tail) {
      this.heap[0] = tail;
      this.siftDown(0);
    }
    return head;
  }

  private siftUp(index: number): void {
    let current = index;
    while (current > 0) {
      const parent = Math.floor((current - 1) / 2);
      if (compareWake(this.heap[parent]!, this.heap[current]!) <= 0) break;
      [this.heap[parent], this.heap[current]] = [
        this.heap[current]!,
        this.heap[parent]!,
      ];
      current = parent;
    }
  }

  private siftDown(index: number): void {
    let current = index;
    while (true) {
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;
      if (
        left < this.heap.length &&
        compareWake(this.heap[left]!, this.heap[smallest]!) < 0
      ) {
        smallest = left;
      }
      if (
        right < this.heap.length &&
        compareWake(this.heap[right]!, this.heap[smallest]!) < 0
      ) {
        smallest = right;
      }
      if (smallest === current) return;
      [this.heap[current], this.heap[smallest]] = [
        this.heap[smallest]!,
        this.heap[current]!,
      ];
      current = smallest;
    }
  }
}

function compareWake(left: SchedulerWake, right: SchedulerWake): number {
  const due = Date.parse(left.due_at) - Date.parse(right.due_at);
  if (due !== 0) return due;
  return canonicalTaskKey(left.ref).localeCompare(canonicalTaskKey(right.ref));
}

function extractCoreProposalOperation(
  wake: SchedulerWake,
): (typeof CORE_PROPOSAL_OPERATION_ORDER)[number] {
  if (wake.ref.kind !== 'core_proposal') {
    throw new Error('expected Core Proposal scheduler wake');
  }
  return wake.ref.operation;
}
