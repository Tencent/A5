import {
  extractA5Error,
  truncateCauseChain,
} from '@a5/sdk';
import type { SerializedRunError } from './types.js';

/** Serialize one run failure without changing its identity across owners. */
export function serializeRunError(error: unknown): SerializedRunError {
  const a5Error = extractA5Error(error);
  if (a5Error) {
    return {
      name: error instanceof Error ? error.name : 'A5Error',
      message: a5Error.message,
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      a5_error: truncateCauseChain(a5Error),
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack ? { stack: error.stack } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}
