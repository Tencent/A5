import { DEFAULTS, type AutodreamConfig } from './types.js';
import { pluginLog } from '@a5/sdk/runtime';

export type AutodreamStage = 'W' | 'S' | 'U';
const DEFAULT_STAGE_TIMEOUT_MS = 2 * 60 * 60_000;
const MAX_TIMER_MS = 2_147_000_000;

export function stageTimeoutMs(stage: AutodreamStage): number {
  const name = `A5_AUTODREAM_${stage}_TIMEOUT_MS`;
  const raw = process.env[name];
  if (raw === undefined) return DEFAULT_STAGE_TIMEOUT_MS;
  const value = Number(raw);
  if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MS) {
    return value;
  }
  pluginLog('warn', 'autodream.config.invalid_stage_timeout', 'invalid stage timeout; using default', {
    name, value: raw, default_ms: DEFAULT_STAGE_TIMEOUT_MS,
  });
  return DEFAULT_STAGE_TIMEOUT_MS;
}

export function semanticRuntimeDefaults(): Pick<
  AutodreamConfig,
  'semantic_full_review_interval_days'
> {
  return {
    semantic_full_review_interval_days: DEFAULTS.semantic_full_review_interval_days,
  };
}
