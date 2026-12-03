// @a5/sdk/clock — user-local calendar helpers.
//
// "What day is it for the user?" must have ONE answer across the whole
// product: the clock plugin tells the model the current date, Autodream
// normalizes dates inside memory bodies, and the system prompt renders
// `Session started`. If any of them resolved the timezone differently, the
// model would see two contradicting dates in one context window.
//
// Only the user-facing calendar lives here. Autodream's coordinator
// `cycle_date` and semantic `updated_at` basetimes stay UTC.

/**
 * IANA zone used for every user-facing calendar date.
 *
 * `TZ` is skipped when it names UTC/GMT: a daemon launched by a service
 * manager commonly inherits `TZ=UTC`, which describes the environment rather
 * than where the user lives.
 *
 * That skip is weaker than it looks, and deliberately kept as-is from
 * Node derives `Intl`'s resolved zone from `TZ` too, so with
 * `TZ=UTC` the final fallback also answers `UTC`. The guard only changes the
 * outcome where the host zone is discoverable independently. `A5_USER_TIMEZONE`
 * is the reliable override, which is why it is checked first.
 *
 * Env values are validated before use. This resolver feeds system-prompt
 * assembly, where an unvalidated typo would raise `RangeError` out of
 * `Intl.DateTimeFormat` and fail the first turn of every new session — so an
 * unusable zone falls through to the next candidate instead.
 */
export function resolveUserTimeZone(): string {
  const explicit = process.env['A5_USER_TIMEZONE']?.trim();
  if (explicit && isSupportedTimeZone(explicit)) return explicit;
  const tz = process.env['TZ']?.trim();
  if (tz && tz !== 'UTC' && tz !== 'GMT' && isSupportedTimeZone(tz)) return tz;
  // Node leaves the resolved zone `undefined` when `TZ` holds an unparsable
  // value, so the host default is not guaranteed usable either. UTC is the
  // last resort — a defensible calendar beats throwing out of prompt assembly.
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isSupportedTimeZone(host) ? host : 'UTC';
}

/** Calendar date `YYYY-MM-DD` in the given IANA timezone. */
export function localDateKey(timeZone: string, at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** Human-readable local date-time for prompts (never a gate baseline). */
export function formatLocalDateTime(
  timeZone: string,
  at: Date = new Date(),
): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(at);
}

/** True if `value` is a `YYYY-MM-DD` string naming a real calendar date. */
export function isCalendarDateKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Round-trip through UTC so a well-formed but impossible date such as
  // `2026-02-30` is rejected instead of silently rolling over to March.
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/** True if `value` is an IANA zone this runtime's `Intl` accepts. */
export function isSupportedTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
