import type { SchedulerTaskRef } from './agent/types.js';
import { canonicalTaskKey } from './agent/identity.js';

interface ArbiterEntry {
  planning: boolean;
  activeRunIds: Set<string>;
}

/**
 * Short synchronous critical sections keyed by the canonical scheduler ref.
 * No callback may return a Promise: filesystem, IPC, activation and LLM work
 * must happen after the decision has released this critical section.
  */
export class TaskArbiter {
  private readonly entries = new Map<string, ArbiterEntry>();

  beginPlanning(ref: SchedulerTaskRef): boolean {
    const entry = this.entry(ref);
    if (entry.planning) return false;
    entry.planning = true;
    return true;
  }

  endPlanning(ref: SchedulerTaskRef): void {
    this.entry(ref).planning = false;
    this.prune(ref);
  }

  tryClaim(ref: SchedulerTaskRef, runId: string, singleFlight: boolean): boolean {
    const entry = this.entry(ref);
    if (singleFlight && entry.activeRunIds.size > 0) return false;
    entry.activeRunIds.add(runId);
    return true;
  }

  release(ref: SchedulerTaskRef, runId: string): void {
    this.entry(ref).activeRunIds.delete(runId);
    this.prune(ref);
  }

  snapshot(ref: SchedulerTaskRef): {
    planning_in_flight: boolean;
    active_run_ids: string[];
  } {
    const entry = this.entries.get(canonicalTaskKey(ref));
    return {
      planning_in_flight: entry?.planning ?? false,
      active_run_ids: [...(entry?.activeRunIds ?? [])],
    };
  }

  private entry(ref: SchedulerTaskRef): ArbiterEntry {
    const key = canonicalTaskKey(ref);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { planning: false, activeRunIds: new Set() };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private prune(ref: SchedulerTaskRef): void {
    const key = canonicalTaskKey(ref);
    const entry = this.entries.get(key);
    if (entry && !entry.planning && entry.activeRunIds.size === 0) {
      this.entries.delete(key);
    }
  }
}
