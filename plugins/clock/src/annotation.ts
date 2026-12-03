// `a5.current-date/v1` schema — owned entirely by this plugin.
//
// The harness transports and projects this payload verbatim and never parses
// it, so every validation rule lives here.

import { isCalendarDateKey, isSupportedTimeZone } from '@a5/sdk';
import type { Annotations } from '@a5/sdk';

export const CURRENT_DATE_NAMESPACE = 'a5.current-date/v1';

/**
 * Steering slot this plugin occupies. Deliberately date-free so a stale
 * notice left queued by a failed turn is replaced by the next one rather than
 * delivered alongside it.
 */
export const CURRENT_DATE_SLOT = 'current-date';

export interface CurrentDateIdentity {
  /** Calendar date `YYYY-MM-DD` in `timezone`. */
  date: string;
  /** IANA zone the date was computed in. */
  timezone: string;
}

/** Build the annotation payload for one steering message. */
export function currentDateAnnotations(
  identity: CurrentDateIdentity,
): Annotations {
  return {
    [CURRENT_DATE_NAMESPACE]: {
      date: identity.date,
      timezone: identity.timezone,
    },
  };
}

/**
 * Parse a persisted identity, or `null` when it is unusable.
 *
 * `session.json` is untrusted input, so a malformed record degrades to "never
 * told" — which re-injects once — instead of being partially repaired. A
 * repaired record could claim a date was delivered when it never was, and
 * that failure is silent.
 */
export function parseCurrentDateIdentity(
  data: unknown,
): CurrentDateIdentity | null {
  if (!isPlainRecord(data)) return null;
  const payload = data[CURRENT_DATE_NAMESPACE];
  if (!isPlainRecord(payload)) return null;
  const { date, timezone } = payload;
  if (!isCalendarDateKey(date)) return null;
  if (!isSupportedTimeZone(timezone)) return null;
  return { date, timezone };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value)
  );
}
