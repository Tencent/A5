// Coordinator accounting and independent stage deadlines.

import type { AutodreamConfig } from './types.js';
import { todayKey } from './types.js';
import { stageTimeoutMs, type AutodreamStage } from './env.js';
import { pluginLog } from '@a5/sdk/runtime';

export interface AutodreamStageRun {
  stage: AutodreamStage;
  started_at: string;
  deadline_at: string;
}

export function startStageRun(stage: AutodreamStage): AutodreamStageRun {
  const now = Date.now();
  const run = {
    stage,
    started_at: new Date(now).toISOString(),
    deadline_at: new Date(now + stageTimeoutMs(stage)).toISOString(),
  };
  pluginLog('info', 'autodream.stage.deadline', 'stage execution deadline established', run);
  return run;
}

/** Check before admitting work; Core owns cancellation after admission. */
export function remainingStageMs(run: AutodreamStageRun): number {
  const remaining = Date.parse(run.deadline_at) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) {
    throw new Error(`autodream ${run.stage} stage deadline_exceeded (${run.deadline_at})`);
  }
  return remaining;
}

export interface CoordinatorRunFields {
  cost_used?: number;
  trace_id?: string;
  run_id?: string;
  run_started_at?: string;
  memory_failures?: Array<{ scope: string; error: string; at: string }>;
}

export function newCoordinatorTraceId(): string {
  return `autodream-${todayKey()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function coordinatorCostUsed(coord: CoordinatorRunFields): number {
  return coord.cost_used ?? 0;
}

export function hasCoordinatorSpawnBudget(
  cfg: AutodreamConfig,
  coord: CoordinatorRunFields,
  costPerSpawn: number,
): boolean {
  return coordinatorCostUsed(coord) + costPerSpawn <= cfg.cost_budget_per_run;
}

export function chargeCoordinatorSpawn(coord: CoordinatorRunFields, amount: number): void {
  coord.cost_used = coordinatorCostUsed(coord) + amount;
}

export function recordCoordinatorMemoryFailure(
  coord: CoordinatorRunFields,
  scope: string,
  error: string,
): void {
  coord.memory_failures = coord.memory_failures ?? [];
  coord.memory_failures.push({
    scope,
    error,
    at: new Date().toISOString(),
  });
}

export function ensureCoordinatorRunFields(coord: CoordinatorRunFields): void {
  coord.cost_used = coord.cost_used ?? 0;
  coord.trace_id = coord.trace_id ?? newCoordinatorTraceId();
  coord.run_started_at = coord.run_started_at ?? new Date().toISOString();
  coord.memory_failures = coord.memory_failures ?? [];
}
