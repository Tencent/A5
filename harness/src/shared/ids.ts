// Identifier generators. Centralized so v1 can swap to a different scheme
// without hunting through call sites.

import * as crypto from 'node:crypto';

/** UUID. */
export function uuid(): string {
  return crypto.randomUUID();
}

/**
 * Short, URL-safe, monotonic-ish id (16 hex chars from random bytes).
 * Use for trace_id / span_id / turn_id where UUID's verbosity is wasted.
 */
export function shortId(): string {
  return crypto.randomBytes(8).toString('hex');
}

/** Prefixed id, e.g. `prefix='turn'` → `turn-ab12cd34ef567890`. */
export function prefixedId(prefix: string): string {
  return `${prefix}-${shortId()}`;
}
