import { envPositiveInt } from './env.js';

export const DEFAULT_ACTIVITY_SOURCE_TIMEOUT_MS = 2_000;
export const ACTIVITY_SOURCE_IPC_GRACE_MS = 1_000;
const MAX_TIMER_MS = 2_147_000_000;
const MAX_ACTIVITY_SOURCE_TIMEOUT_MS =
  MAX_TIMER_MS - ACTIVITY_SOURCE_IPC_GRACE_MS;

/** Resolve the per-provider deadline shared by main and the pluginHost child. */
export function resolveActivitySourceTimeoutMs(): number {
  return Math.min(
    envPositiveInt('A5_ACTIVITY_SOURCE_TIMEOUT_MS') ??
      DEFAULT_ACTIVITY_SOURCE_TIMEOUT_MS,
    MAX_ACTIVITY_SOURCE_TIMEOUT_MS,
  );
}

/**
 * The outer IPC request must outlive the child-side provider deadline long
 * enough for cancellation, diagnostics, and the response envelope to cross.
  */
export function activitySourceIpcTimeoutMs(
  providerTimeoutMs = resolveActivitySourceTimeoutMs(),
): number {
  return Math.min(
    MAX_TIMER_MS,
    providerTimeoutMs + ACTIVITY_SOURCE_IPC_GRACE_MS,
  );
}
