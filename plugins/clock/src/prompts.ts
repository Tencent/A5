// Model-facing strings for @a5/plugin-clock.

export const PLUGIN_DESCRIPTION =
  'Tells the model the real current date when a session crosses midnight';

/**
 * The whole steering body. Deliberately one short line: it rides every
 * cross-day turn, and the machine-readable identity lives in the hidden
 * `a5.current-date/v1` annotation rather than in this text.
 *
 * The timezone is explicit so a date near midnight is unambiguous.
  */
export function renderCurrentDateSteering(
  date: string,
  timeZone: string,
): string {
  return `Current date: ${date} (${timeZone}).`;
}
