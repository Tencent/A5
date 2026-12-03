// Single hook execution with timeout.
//
// pluginHost orchestrates ONE hook at a time on behalf of main; the chain
// (manifest order, modify accumulation, block termination) is owned by main.
//
// Failure modes:
//   - handler throws  → 'pass' result (empty HookResult), emit log warn
//   - timeout         → 'pass' result, log warn — main treats as skip
//   - block / modify  → return verbatim to main

import { runWithTimeout } from '../shared/with-timeout.js';
import { runWithPlugin } from '@a5/sdk/runtime';
import {
  normalizeAnnotations,
  type EventName,
  type HookResult,
  type HookContext,
  type HookHandler,
} from '@a5/sdk';

export interface ExecuteHookInput {
  event: EventName;
  payload: unknown;
  ctx: HookContext;
  handler: HookHandler<EventName>;
  timeoutMs: number;
  /** Used to scope the handler's async chain so `currentPlugin()` resolves correctly. */
  plugin: string;
}

export interface ExecuteHookOutput {
  result: HookResult;
  /** Set to a short tag when we substituted an empty result (caller logs). */
  fallback?: 'timeout' | 'threw';
  /** When `fallback === 'threw'`, the original error for logging. */
  error?: Error;
}

const PASS_RESULT: HookResult = {};

export async function executeHook(
  input: ExecuteHookInput,
): Promise<ExecuteHookOutput> {
  try {
    const outcome = await runWithTimeout(
      () => runWithPlugin(
        input.plugin,
        () => Promise.resolve(input.handler(input.payload as never, input.ctx)),
      ),
      input.timeoutMs,
    );
    if (outcome.kind === 'timeout') {
      return { result: PASS_RESULT, fallback: 'timeout' };
    }
    const result = outcome.value ?? PASS_RESULT;
    if (
      result.additional_context !== undefined &&
      result.annotations !== undefined
    ) {
      result.annotations = normalizeAnnotations(result.annotations);
    }
    return { result };
  } catch (err) {
    return {
      result: PASS_RESULT,
      fallback: 'threw',
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}
