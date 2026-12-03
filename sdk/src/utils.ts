/** Small dependency-free runtime helpers shared by harness and GUI. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface BackoffParams {
  base_ms: number;
  cap_ms: number;
}

export const DEFAULT_RUN_RETRY_BACKOFF: Readonly<BackoffParams> = {
  base_ms: 250,
  cap_ms: 5_000,
};

/** Full-jitter exponential backoff. `attempt` is 1-based. */
export function computeBackoffDelay(
  attempt: number,
  cfg: BackoffParams,
  retryAfterMs: number | null = null,
  rand: () => number = Math.random,
): number {
  if (retryAfterMs != null && retryAfterMs > 0) {
    return Math.floor(retryAfterMs);
  }
  const exponent = Math.max(0, attempt - 1);
  const exp = Math.min(cfg.cap_ms, cfg.base_ms * 2 ** exponent);
  return Math.max(1, Math.floor(exp * rand()));
}

/** Browser-safe positive-integer environment reader. */
export function envPositiveInt(
  name: string,
  env: Readonly<Record<string, string | undefined>> = runtimeEnv(),
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.warn(`[a5] ignoring ${name}: expected a positive integer`);
    return undefined;
  }
  return value;
}

export function runRetryBackoffFromEnv(
  env: Readonly<Record<string, string | undefined>> = runtimeEnv(),
): BackoffParams {
  return {
    base_ms:
      envPositiveInt('A5_RUN_RETRY_BASE_MS', env) ??
      DEFAULT_RUN_RETRY_BACKOFF.base_ms,
    cap_ms:
      envPositiveInt('A5_RUN_RETRY_CAP_MS', env) ??
      DEFAULT_RUN_RETRY_BACKOFF.cap_ms,
  };
}

function runtimeEnv(): Readonly<Record<string, string | undefined>> {
  return typeof process === 'undefined' ? {} : process.env;
}

export type RunSequenceDisposition = 'duplicate' | 'contiguous' | 'gap';

/** Shared ordering rule for GUI daemon-run replay and live delivery. */
export function classifyRunSequence(
  lastAppliedSeq: number,
  nextSeq: number,
): RunSequenceDisposition {
  if (nextSeq <= lastAppliedSeq) return 'duplicate';
  if (lastAppliedSeq > 0 && nextSeq > lastAppliedSeq + 1) return 'gap';
  return 'contiguous';
}

export function replayNeedsImmediateReload(input: {
  truncated: boolean;
  reloadTiming?: unknown;
}): boolean {
  return input.truncated || input.reloadTiming === 'immediate';
}

/**
 * Opening tags of the versioned GUI reminder blocks a canonical prompt may carry
 * (attachments v1,message context v2).
 *
 * These live here rather than in `gui/src/prompts.ts` because two packages must
 * agree on the exact bytes and cannot import each other: the GUI *writes* them,
 * while the harness *strips* them when deriving a session title
 * (`core/session/title.ts`). A rename that reached only one side would silently
 * leak reminder text into titles, so the literals are a shared contract.
 *
 * The GUI still owns the surrounding reminder copy — only the markers are shared.
 */
export const GUI_REMINDER_MARKERS = {
  attachments: '<system-reminder data-a5-gui-attachments="v1">',
  messageContext: '<system-reminder data-a5-gui-message-context="v2">',
} as const;

/** Closing tag shared by every GUI reminder block. */
export const GUI_REMINDER_END = '</system-reminder>';

/**
 * Match a trailing GUI reminder block so callers can recover the visible user
 * text. Built from {@link GUI_REMINDER_MARKERS} so the two never drift.
 */
export function guiReminderTailPattern(): RegExp {
  const attributes = Object.values(GUI_REMINDER_MARKERS)
    .map((marker) => {
      const attribute = /<system-reminder (data-[a-z0-9-]+)=/.exec(marker)?.[1];
      if (!attribute) {
        throw new Error(`malformed GUI reminder marker: ${marker}`);
      }
      return attribute;
    })
    .join('|');
  return new RegExp(
    `\\s*<system-reminder (?:${attributes})=["']v\\d+["']>[\\s\\S]*$`,
  );
}
