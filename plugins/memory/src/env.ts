import { pluginLog } from '@a5/sdk/runtime';

/**
 * Read an `A5_MEMORY_*` positive integer override.
 *
 * Plugins cannot import the harness env helper. Invalid values warn and fall
 * back to the in-code default instead of changing prompt budgets unpredictably.
  */
export function envPositiveInt(
  name: string,
  fallback: number,
  min = 1,
): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min) return value;
  pluginLog(
    'warn',
    'memory.config.invalid_env',
    'Invalid Memory runtime environment value; using default',
    { name, value: raw, default_value: fallback, minimum_value: min },
  );
  return fallback;
}
