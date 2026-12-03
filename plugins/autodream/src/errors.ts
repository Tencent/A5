import { A5ErrorCode, extractA5Error, truncateCauseChain, type A5Error } from '@a5/sdk';
import { pluginLog } from '@a5/sdk/runtime';

function envelope(error: unknown, depth = 0): A5Error {
  const existing = extractA5Error(error);
  if (existing) return truncateCauseChain(existing);
  const native = error instanceof Error ? error : new Error(String(error));
  return {
    code: A5ErrorCode.HARNESS_INTERNAL,
    source: 'plugin',
    retryable: false,
    message: native.message,
    details: { scope: 'autonomous', ...(native.stack ? { stack: native.stack } : {}) },
    ...(native.cause !== undefined && depth < 2
      ? { cause: envelope(native.cause, depth + 1) }
      : { cause: { name: native.name, message: native.message, stack: native.stack } }),
  };
}

export function logAutodreamError(
  event: string,
  error: unknown,
  fields: Record<string, unknown> = {},
): void {
  const normalized = envelope(error);
  pluginLog('error', event, normalized.message, { ...fields, scope: 'autonomous' }, normalized);
}
