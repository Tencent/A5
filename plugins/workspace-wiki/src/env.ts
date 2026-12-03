import { pluginLog } from '@a5/sdk/runtime';

/**
 * Read an `A5_WIKI_*` integer override.
 *
 * Plugins cannot import the harness `shared/env.ts` helper, so this is the
 * package-local equivalent of the same convention: an invalid value warns and
 * falls back to the in-code default instead of propagating `NaN` into a timer,
 * a byte budget or a process timeout. `Number(process.env[...] ?? default)` is not
 * an acceptable substitute — `A5_WIKI_RUN_TIMEOUT_MS=5m` would otherwise create
 * an almost immediate timeout.
  */
export function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min) return value;
  pluginLog('warn', 'workspace_wiki.config.invalid_env', 'Invalid Wiki runtime environment value; using default', {
    name, value: raw, default_value: fallback,
  });
  return fallback;
}
