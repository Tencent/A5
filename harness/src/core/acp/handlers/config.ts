// `_a5/config/*` handler logic — read and write the user's config.json.
//
// These handlers power the GUI settings dialog. `get` returns the full
// (redacted) config so the frontend can populate form fields; `update` accepts
// a deep-merge patch, writes atomically, and lets the existing file-watcher in
// HarnessServices pick up the change and broadcast `config.reloaded`.

import type { HarnessServices } from '../../services.js';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_RESTORE_STAGGER_MS } from '../../services.js';
import { DEFAULT_MAX_CONCURRENT } from '../../autonomous/runner.js';
import {
  type A5Config,
  type ConfigReadiness,
  type ValidA5Config,
  tryLoadConfig,
  writeConfig,
  configWritePath,
  resolveExistingConfigPath,
  redactConfig,
  DEFAULT_RETRY_CONFIG,
  DEFAULT_MAX_TOKENS,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  DEFAULT_KEEP_TAIL_UNITS,
  DEFAULT_FETCH_DIGEST_CONFIG,
  DEFAULT_DIFF_ENGINE_CONFIG,
  DEFAULT_LLM_ENDPOINT,
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_PROVIDER,
  DEFAULT_LLM_AUTH_MODE,
  LLM_PROVIDERS,
  inspectConfigReadiness,
  validateA5Config,
} from '../../daemon/config.js';
import {
  ConfigProbeError,
  probeLlmConfig,
} from '../../daemon/config-probe.js';
let configMutationTail: Promise<void> = Promise.resolve();

export type ConfigApplyMode =
  | 'live_reload'
  | 'restart_required'
  | 'validate_and_restart';

/**
 * Backend default values for the GUI to show in the settings dialog.
  */
function computeDefaults(): Record<string, unknown> {
  return {
    llm: {
      provider: DEFAULT_LLM_PROVIDER,
      providers: LLM_PROVIDERS,
      endpoint: DEFAULT_LLM_ENDPOINT,
      model: DEFAULT_LLM_MODEL,
      auth_mode: DEFAULT_LLM_AUTH_MODE,
      max_tokens: DEFAULT_MAX_TOKENS,
      context_budget_tokens: DEFAULT_CONTEXT_BUDGET_TOKENS,
      retry: DEFAULT_RETRY_CONFIG,
    },
    autonomous: {
      max_concurrent: DEFAULT_MAX_CONCURRENT,
      restore_stagger_ms: DEFAULT_RESTORE_STAGGER_MS,
    },
    diff_engine: DEFAULT_DIFF_ENGINE_CONFIG,
    proposal: { cadence: 'balanced' },
    fetch_digest: DEFAULT_FETCH_DIGEST_CONFIG,
    context: {
      keep_tail_units: DEFAULT_KEEP_TAIL_UNITS,
    }
  };
}

/**
 * Return the current config with secrets redacted so they can be shown in the
 * GUI without leaking raw API keys. The raw value is preserved for the `update`
 * path (the GUI sends back the redacted placeholder only when the user did NOT
 * change the secret field).
  */
export async function handleGet(
  services: HarnessServices,
): Promise<Record<string, unknown>> {
  // Always read from disk rather than trusting `services.config`: that cache
  // is only refreshed by ConfigWatcher's 300ms-debounced file watcher, so a
  // `get` issued right after `update` returns could otherwise race the
  // debounce and observe the pre-update value.
  const readiness = await services.refreshConfigReadiness();
  let cfg: A5Config = {};
  if (readiness.state === 'valid') {
    cfg = readiness.config;
  } else if (
    readiness.state !== 'invalid' ||
    readiness.code !== 'invalid_permissions'
  ) {
    cfg = (await tryLoadConfig({ validate: false }).catch(() => null)) ?? {};
  }
  return {
    config: redactConfig(cfg),
    defaults: computeDefaults(),
    readiness: publicReadiness(readiness),
  };
}

/**
 * Merge a partial config patch into the current config and persist it.
 *
 * Strategy: deep-merge the patch on top of the current on-disk config so that
 * fields omitted from the patch are preserved. Top-level `null` in the patch
 * removes the key (lets the GUI clear an entire optional section).
 *
 * Secret fields that arrive as the redacted placeholder (`<redacted …>`) are
 * left unchanged — the GUI sends back the placeholder when the user hasn't
 * touched the field.
  */
export async function handleUpdate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const patch = params['patch'];
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new Error('patch must be a JSON object');
  }

  await withConfigMutationLock(async () => {
    // Read the current raw (un-redacted) config from disk as the authoritative
    // base so we don't accidentally lose a real API key.
    const filePath = (await resolveExistingConfigPath()) ?? configWritePath();
    const base = (await tryLoadConfig()) ?? {};
    const merged = deepMergeConfig(
      base as Record<string, unknown>,
      patch as Record<string, unknown>,
    );
    validateA5Config(merged);
    await writeConfig(filePath, merged);
  });

  // The file-watcher in HarnessServices will notice the change and emit
  // `config.reloaded`; no manual emit needed here.
  return { ok: true };
}

export async function handleBootstrapStatus(
  services: HarnessServices,
): Promise<Record<string, unknown>> {
  const readiness = await services.refreshConfigReadiness();
  return {
    mode: services.runtimeMode,
    daemon_instance_id: services.runs.daemonInstanceId,
    version: services.agentVersion,
    config: publicReadiness(readiness),
  };
}

export async function handleValidateAndCommit(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const intent = params['intent'];
  if (
    intent !== 'onboarding' &&
    intent !== 'settings' &&
    intent !== 'recovery'
  ) {
    return configFailure(
      'invalid_config',
      'intent must be onboarding, settings, or recovery',
      false,
    );
  }
  const mode = params['mode'];
  if (mode !== 'merge' && mode !== 'replace') {
    return configFailure(
      'invalid_config',
      'mode must be merge or replace',
      false,
    );
  }
  const candidate = params['candidate'];
  if (!isPlainObject(candidate)) {
    return configFailure(
      'invalid_config',
      'candidate must be a JSON object',
      false,
    );
  }
  const expectedRevision =
    typeof params['expected_revision'] === 'string'
      ? params['expected_revision']
      : undefined;
  const confirmedRecoveryDrop = Array.isArray(
    params['confirm_recovery_drop'],
  )
    ? params['confirm_recovery_drop'].filter(
        (value): value is string =>
          typeof value === 'string' && value.trim() !== '',
      )
    : [];
  if (
    params['confirm_recovery_drop'] !== undefined &&
    (
      !Array.isArray(params['confirm_recovery_drop']) ||
      confirmedRecoveryDrop.length !== params['confirm_recovery_drop'].length
    )
  ) {
    return configFailure(
      'invalid_config',
      'confirm_recovery_drop must be an array of non-empty strings',
      false,
    );
  }
  if (intent === 'settings' && expectedRevision === undefined) {
    return configFailure(
      'invalid_config',
      'expected_revision is required for Settings updates',
      false,
    );
  }

  const before = await inspectConfigReadiness();
  if (
    expectedRevision !== undefined &&
    readinessRevision(before) !== expectedRevision
  ) {
    return configFailure(
      'revision_conflict',
      'The configuration changed while it was being edited.',
      true,
    );
  }

  let base: Record<string, unknown> = {};
  if (mode === 'merge') {
    if (before.state === 'invalid') {
      return configFailure(
        'invalid_config',
        'Merge is unavailable while the existing configuration is invalid.',
        false,
      );
    }
    base =
      ((await tryLoadConfig({ validate: false }).catch(() => null)) as
        | Record<string, unknown>
        | null) ?? {};
  }

  const resolvedCandidate: unknown =
    mode === 'merge'
      ? deepMergeConfig(base, candidate)
      : structuredClone(candidate);
  try {
    validateA5Config(resolvedCandidate);
  } catch (error) {
    return configFailure(
      'invalid_config',
      error instanceof Error ? error.message : 'The configuration is invalid.',
      false,
    );
  }
  let resolved: ValidA5Config = resolvedCandidate;

  let recoveryDroppedSections: string[] = [];
  if (
    intent === 'recovery' &&
    mode === 'replace' &&
    before.state === 'invalid' &&
    before.code === 'invalid_schema'
  ) {
    const previous = await tryLoadConfig({ validate: false }).catch(
      () => null,
    );
    if (previous) {
      const recovered = preserveValidRecoverySections(
        resolved,
        previous as unknown as Record<string, unknown>,
      );
      resolved = recovered.config;
      recoveryDroppedSections = recovered.droppedSections;
    }
  }
  if (
    recoveryDroppedSections.length > 0 &&
    !sameStringSet(recoveryDroppedSections, confirmedRecoveryDrop)
  ) {
    return configFailure(
      'recovery_confirmation_required',
      `The invalid configuration sections ${recoveryDroppedSections.join(', ')} cannot be preserved. Confirm recovery to omit them; the original file will remain in a protected backup.`,
      false,
      { dropped_sections: recoveryDroppedSections },
    );
  }

  const apply = classifyConfigApplyMode(base, resolved);
  if (apply === 'validate_and_restart') {
    try {
      await probeLlmConfig(resolved.llm);
    } catch (error) {
      if (error instanceof ConfigProbeError) {
        await services.reportError(error, {
          kind: 'ipc',
          fields: {
            method: '_a5/config/validate_and_commit',
            phase: 'model_probe',
            probe_error_code: error.code,
          },
        });
        return configFailure(error.code, error.message, error.retryable);
      }
      throw error;
    }
  }

  try {
    const committed = await withConfigMutationLock(async () => {
      const current = await inspectConfigReadiness();
      if (!sameReadinessRevision(before, current)) {
        return configFailure(
          'revision_conflict',
          'The configuration changed during validation.',
          true,
        );
      }

      const filePath = (await resolveExistingConfigPath()) ?? configWritePath();
      if (intent === 'recovery' && current.state !== 'missing') {
        const backupPath =
          `${filePath}.invalid-${Date.now()}-${randomUUID()}.bak`;
        await fs.copyFile(filePath, backupPath);
        await fs.chmod(backupPath, 0o600);
      }
      await writeConfig(filePath, resolved);
      const after = await inspectConfigReadiness();
      if (after.state !== 'valid') {
        throw new Error('configuration commit did not produce a valid config');
      }
      services.configReadiness = after;
      return {
        ok: true,
        config_revision: after.revision,
        apply,
        ...(recoveryDroppedSections.length > 0
          ? { recovery_dropped_sections: recoveryDroppedSections }
          : {}),
      };
    });
    return committed;
  } catch (error) {
    await services.reportError(error, {
      kind: 'ipc',
      fields: {
        method: '_a5/config/validate_and_commit',
        phase: 'commit',
      },
    });
    return configFailure(
      'commit_failed',
      'A5 could not save the validated configuration.',
      true,
    );
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

const REDACTED_PREFIX = '<redacted';
const REPLACE_WHOLE_PATHS = new Set(['llm.extra_body']);

/**
 * Deep-merge `patch` on top of `base`.
 * - Plain objects are merged recursively.
 * - Primitives (string, number, boolean) in `patch` overwrite.
 * - A string that starts with `<redacted` is treated as a placeholder and the
 *   original value from `base` is kept.
 * - `null` at any level removes the key from the result.
  */
export function deepMergeConfig(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  path = '',
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };

  for (const [key, patchVal] of Object.entries(patch)) {
    const keyPath = path ? `${path}.${key}` : key;

    if (patchVal === null) {
      delete result[key];
      continue;
    }

    if (typeof patchVal === 'string' && patchVal.startsWith(REDACTED_PREFIX)) {
      // Keep the original value; don't overwrite with the placeholder.
      continue;
    }

    const baseVal = result[key];
    if (
      isPlainObject(patchVal) &&
      isPlainObject(baseVal) &&
      !REPLACE_WHOLE_PATHS.has(keyPath)
    ) {
      result[key] = deepMergeConfig(
        baseVal as Record<string, unknown>,
        patchVal as Record<string, unknown>,
        keyPath,
      );
    } else {
      result[key] = patchVal;
    }
  }

  return result;
}

/**
 * Recovery replaces the invalid LLM section supplied by the GUI, then
 * salvages every other top-level section that remains valid. Invalid sections
 * stay available in the protected recovery backup but cannot block model
 * onboarding or cause unrelated valid settings to be discarded.
  */
export function preserveValidRecoverySections(
  candidate: ValidA5Config,
  previous: Record<string, unknown>,
): {
  config: ValidA5Config;
  droppedSections: string[];
} {
  let config: ValidA5Config = structuredClone(candidate);
  const pending = Object.entries(previous).filter(
    ([key]) => key !== 'llm' && !Object.hasOwn(candidate, key),
  );
  const dropped = new Set(pending.map(([key]) => key));

  // Retry until no additional section can be restored so a section that
  // depends on another valid top-level block is not discarded due only to
  // iteration order.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [key, value] of pending) {
      if (!dropped.has(key)) continue;
      const trial = {
        ...config,
        [key]: structuredClone(value),
      };
      try {
        validateA5Config(trial);
      } catch {
        continue;
      }
      config = trial;
      dropped.delete(key);
      changed = true;
    }
  }

  return {
    config,
    droppedSections: [...dropped].sort(),
  };
}

/**
 * Classify how the already-resolved config change takes effect. The comparison
 * runs after redacted sentinels have been merged back into the raw base, so an
 * untouched secret never creates a false restart/probe.
  */
export function classifyConfigApplyMode(
  before: unknown,
  after: unknown,
): ConfigApplyMode {
  const beforeRoot = isPlainObject(before) ? before : {};
  const afterRoot = isPlainObject(after) ? after : {};
  const beforeLlm = isPlainObject(beforeRoot['llm']) ? beforeRoot['llm'] : {};
  const afterLlm = isPlainObject(afterRoot['llm']) ? afterRoot['llm'] : {};
  const validatedLlmKeys = [
    'provider',
    'endpoint',
    'api_key',
    'model',
    'auth_mode',
    'prompt_cache',
    'extra_body',
    'compat',
  ];
  if (
    validatedLlmKeys.some(
      (key) => !isDeepStrictEqual(beforeLlm[key], afterLlm[key]),
    )
  ) {
    return 'validate_and_restart';
  }

  const beforePlugins = isPlainObject(beforeRoot['plugins'])
    ? beforeRoot['plugins']
    : {};
  const afterPlugins = isPlainObject(afterRoot['plugins'])
    ? afterRoot['plugins']
    : {};
  if (!isDeepStrictEqual(beforePlugins['active'], afterPlugins['active'])) {
    return 'restart_required';
  }
  return 'live_reload';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function publicReadiness(
  readiness: ConfigReadiness,
): Record<string, unknown> {
  switch (readiness.state) {
    case 'missing':
      return { state: readiness.state };
    case 'placeholder':
      return {
        state: readiness.state,
        revision: readiness.revision,
      };
    case 'invalid':
      return {
        state: readiness.state,
        code: readiness.code,
        public_message: readiness.public_message,
        ...(readiness.revision ? { revision: readiness.revision } : {}),
      };
    case 'valid':
      return {
        state: readiness.state,
        revision: readiness.revision,
      };
  }
}

function readinessRevision(readiness: ConfigReadiness): string | undefined {
  return readiness.state === 'missing' ? undefined : readiness.revision;
}

function sameReadinessRevision(
  left: ConfigReadiness,
  right: ConfigReadiness,
): boolean {
  return left.state === right.state &&
    readinessRevision(left) === readinessRevision(right);
}

function configFailure(
  code:
    | 'authentication_failed'
    | 'model_not_found'
    | 'transport_failed'
    | 'timeout'
    | 'protocol_incompatible'
    | 'tool_use_unsupported'
    | 'invalid_config'
    | 'recovery_confirmation_required'
    | 'revision_conflict'
    | 'commit_failed',
  message: string,
  retryable: boolean,
  details: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ok: false,
    error: { code, message, retryable, ...details },
  };
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((value) => rightSet.has(value));
}

async function withConfigMutationLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = configMutationTail;
  let release!: () => void;
  configMutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}
