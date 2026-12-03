import {
  A5ErrorCode,
  extractA5Error,
  isA5Error,
  truncateCauseChain,
  type A5Error,
} from '@a5/sdk';
import { pluginLog } from '@a5/sdk/runtime';

function wikiErrorCause(error: unknown, scope: string): A5Error {
  const native = error instanceof Error ? error : new Error(String(error));
  return {
    code: A5ErrorCode.HARNESS_INTERNAL,
    source: 'plugin',
    retryable: false,
    message: native.message,
    details: {
      scope,
      ...(native.stack ? { stack: native.stack } : {}),
      ...(typeof (native as NodeJS.ErrnoException).code === 'string'
        ? { native_code: (native as NodeJS.ErrnoException).code }
        : {}),
    },
    ...(native.cause !== undefined
      ? { cause: wikiErrorCause(native.cause, scope) }
      : {}),
  };
}

/** Normalize a plugin failure for the standard top-level LogLine.error field. */
export function toWikiLogError(error: unknown, scope: string): A5Error {
  const structured = extractA5Error(error);
  if (structured) {
    return truncateCauseChain({
      ...structured,
      details: {
        ...(structured.details ?? {}),
        scope: structured.details?.['scope'] ?? scope,
      },
    });
  }
  return truncateCauseChain(wikiErrorCause(error, scope));
}

export function serializeWikiLogError(
  error: unknown,
  remainingCauseDepth = 3,
): Record<string, unknown> {
  if (isA5Error(error)) return { ...truncateCauseChain(error) };
  if (!(error instanceof Error)) return { message: String(error) };
  const code = (error as NodeJS.ErrnoException).code;
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(error.stack ? { stack: error.stack } : {}),
    ...(remainingCauseDepth > 0 && error.cause !== undefined
      ? { cause: serializeWikiLogError(error.cause, remainingCauseDepth - 1) }
      : {}),
  };
}

export function safeWikiLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  message: string,
  fields: Record<string, unknown>,
  error?: A5Error,
): void {
  try {
    pluginLog(level, event, message, fields, error);
  } catch (loggingError) {
    try {
      process.stderr.write(`${JSON.stringify({
        timestamp: new Date().toISOString(),
        level,
        event,
        message,
        ...fields,
        ...(error ? { error } : {}),
        logging_error: serializeWikiLogError(loggingError),
      })}\n`);
    } catch {
      // stderr unavailable; diagnostic I/O must never replace the primary result.
    }
  }
}

export function logWikiCleanupFailure(input: {
  event: string;
  message: string;
  scope: string;
  error: unknown;
  fields?: Record<string, unknown>;
}): void {
  safeWikiLog('error', input.event, input.message, {
    scope: input.scope,
    ...(input.fields ?? {}),
    error: serializeWikiLogError(input.error),
  });
}
