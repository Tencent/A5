// Error handler — fire session.error hook, decide retry/fallback/escalate
//
// Loop ergonomics:
//   - retryable transport errors (timeout / connection / 429 / 5xx) retry with
//     bounded exponential backoff: up to `retryConfig.max_attempts` total
//     attempts, full-jitter delay via `computeBackoffDelay` (429 Retry-After
//     takes precedence). `attempt` is the 1-based count of failures so far.
//   - hook can override via `retry: true` (force one more, no delay) or
//     `fallback_message:...` (synthesize a user-visible assistant message)
//     or `escalate: true` (let it bubble up to ACP).

import type {
  A5Error,
  A5ErrorCode as ErrCode,
  HookResult,
} from '@a5/sdk';
import { A5ErrorCode, isA5Error } from '@a5/sdk';
import type { HookBus } from '../../core/hooks/bus.js';
import { computeBackoffDelay } from './backoff.js';
import type { RetryConfig } from '../../core/daemon/config.js';

export type ErrorDisposition =
  | { kind: 'retry'; delayMs: number; attempt: number; maxAttempts: number }
  | { kind: 'fallback'; message: string }
  | { kind: 'escalate'; error: A5Error };

export interface HandleErrorInput {
  workspaceId: string;
  sessionId: string;
  turnId: string;
  err: A5Error;
  hookBus: HookBus;
  /** 本次 API 调用已发生的失败次数（含当前这次；1-based）。 */
  attempt: number;
  retryConfig: RetryConfig;
  /** 注入随机源以便测试；默认 Math.random。 */
  rand?: () => number;
}

export async function handleError(
  input: HandleErrorInput,
): Promise<ErrorDisposition> {
  const r: HookResult<'session.error'> = await input.hookBus.fire(
    'session.error',
    {
      workspace_id: input.workspaceId,
      session_id: input.sessionId,
      error: input.err,
      turn_id: input.turnId,
    },
  );

  if (r.retry === true) {
    // hook 可强制重试，但仍受 max_attempts 硬上限约束（有界重试）。
    if (input.attempt < input.retryConfig.max_attempts) {
      return {
        kind: 'retry',
        delayMs: 0,
        attempt: input.attempt,
        maxAttempts: input.retryConfig.max_attempts,
      };
    }
    return { kind: 'escalate', error: input.err };
  }
  if (r.fallback_message !== undefined) {
    return { kind: 'fallback', message: r.fallback_message };
  }
  if (r.escalate === true) {
    return { kind: 'escalate', error: input.err };
  }

  // Default policy: bounded exponential backoff for retryable errors.
  if (input.err.retryable && input.attempt < input.retryConfig.max_attempts) {
    const rawRetryAfter = input.err.details?.['retry_after_ms'];
    const retryAfterMs = typeof rawRetryAfter === 'number' ? rawRetryAfter : null;
    const delayMs = computeBackoffDelay(
      input.attempt,
      input.retryConfig,
      retryAfterMs,
      input.rand,
    );
    return {
      kind: 'retry',
      delayMs,
      attempt: input.attempt,
      maxAttempts: input.retryConfig.max_attempts,
    };
  }
  return { kind: 'escalate', error: input.err };
}

/** Cheap helper used by ReAct sites to wrap unknown errors in A5Error shape. */
export function toA5Error(
  err: unknown,
  fallback: {
    code: ErrCode;
    source: A5Error['source'];
    retryable: boolean;
  },
): A5Error {
  if (isA5Error(err)) return err;
  return {
    code: fallback.code,
    source: fallback.source,
    retryable: fallback.retryable,
    message: err instanceof Error ? err.message : String(err),
  };
}

export { A5ErrorCode };
