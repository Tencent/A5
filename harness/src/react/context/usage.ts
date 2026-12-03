// Context-budget usage telemetry.
//
// Lives here, alongside the truncation logic in `manager.ts`, rather than in
// the ReAct engine: deciding "how much of the context window is in use" is a
// context concern, and keeping it out of `engine.ts` lets both the per-turn
// telemetry push and the session-load snapshot share one estimator + one
// `used / budget → percent` clamp so the numbers never drift.

import {
  conversationLineToLLMMessage,
  type LLMMessage,
  type LLMTool,
  type LLMUsage,
} from '@a5/sdk';
import type {
  ConversationLine,
  PersistedContextUsage,
} from '../../core/session/types.js';
import type { Session } from '../../core/session/index.js';
import type { LogWriter } from '../../core/logging/writer.js';
import type { RuntimeIO } from '../runtime-io.js';
import { estimateMessagesTokens } from './manager.js';
import { scheduledTaskSeedDisplayText } from '../../prompts.js';
import { countTokens } from '../../shared/token.js';
import {
  countMessageTokens,
  isAnthropicError,
  type A5LlmClient,
  type CountMessageTokensParams,
  type CountMessageTokensResult,
} from '../llm/anthropic-client.js';

export interface RequestTokenContext {
  /** Assembled system prompt, including optional prompt-cache block metadata. */
  system?: unknown;
  /** Full tool definitions sent beside `messages`. */
  tools?: LLMTool[];
  /** Exact provider count for this complete request, when count_tokens succeeded. */
  measuredInputTokens?: number;
  /** Local fallback already computed after count_tokens was unavailable. */
  estimatedInputTokens?: number;
}

export type ResolvedRequestInputTokens =
  | {
      status: 'counted';
      inputTokens: number;
    }
  | {
      status: 'estimated';
      inputTokens: number;
      reason: Extract<CountMessageTokensResult, { status: 'unavailable' }>['reason'];
      error?: unknown;
    }
  | { status: 'cancelled' };

export interface ReportedTokenUsage {
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  total_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

/** Estimate the non-message input that consumes the same model context window. */
export function estimateFixedRequestTokens(
  context: RequestTokenContext = {},
): number {
  let tokens = 0;
  if (context.system !== undefined) {
    tokens += countTokens(
      typeof context.system === 'string'
        ? context.system
        : JSON.stringify(context.system),
    );
  }
  if (context.tools && context.tools.length > 0) {
    tokens += countTokens(JSON.stringify(context.tools));
  }
  return tokens;
}

/** Estimate every input component of an Anthropic Messages request. */
export function estimateRequestInputTokens(
  messages: LLMMessage[],
  context: RequestTokenContext = {},
): number {
  return estimateMessagesTokens(messages) + estimateFixedRequestTokens(context);
}

/**
 * Resolve complete request input tokens online first. The local heuristic is
 * evaluated only when the provider cannot count this request.
 */
export async function resolveRequestInputTokens(
  client: A5LlmClient,
  params: CountMessageTokensParams,
  opts: {
    abort?: AbortSignal;
    timeoutMs?: number;
    cacheTransientFailures?: boolean;
  } = {},
): Promise<ResolvedRequestInputTokens> {
  const result = await countMessageTokens(client, params, opts);
  if (result.status === 'cancelled') return result;
  if (result.status === 'counted') return result;
  return {
    status: 'estimated',
    inputTokens: estimateRequestInputTokens(params.messages, {
      system: params.system,
      tools: params.tools,
    }),
    reason: result.reason,
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

/**
 * Where a `count_tokens` fallback happened. Stamped on
 * `model.token_count.unavailable` so a degraded provider is traceable to the
 * exact request that had to fall back.
 */
export type TokenCountPhase =
  | 'before_compact'
  | 'after_compact'
  | 'compact_summary'
  | 'manual_compact'
  | 'manual_compact_summary'
  | 'session_load';

/**
 * Record that a complete-request count was unavailable. Shared by the turn loop
 * and the ACP compact handler so both extract the error safely and emit one
 * event shape. Never throws — this is optional telemetry about optional
 * telemetry.
 */
export async function logTokenCountFallback(
  log: LogWriter,
  phase: TokenCountPhase,
  err: unknown,
  context: { turnId?: string; sessionId?: string } = {},
): Promise<void> {
  const detail = err instanceof Error ? err.message : String(err);
  await log
    .write({
      level: 'warn',
      source: 'model',
      event: 'model.token_count.unavailable',
      message: `count_tokens unavailable; using local estimate: ${
        detail.length > 300 ? `${detail.slice(0, 299)}…` : detail
      }`,
      fields: {
        ...(context.turnId !== undefined ? { turn_id: context.turnId } : {}),
        ...(context.sessionId !== undefined
          ? { session_id: context.sessionId }
          : {}),
        phase,
        error_name: err instanceof Error ? err.name : typeof err,
        ...(isAnthropicError(err) && err.status !== undefined
          ? { status: err.status }
          : {}),
      },
    })
    .catch(() => {
      /* optional token-count telemetry must never break the caller */
    });
}

/**
 * Normalize Anthropic usage. With prompt caching, `input_tokens` covers only
 * the uncached suffix; all three input fields occupy the context window.
 */
export function reportedTokenUsage(
  usage: LLMUsage | undefined,
): ReportedTokenUsage | null {
  if (!usage) return null;
  const inputTokens = nonNegativeNumber(usage.input_tokens);
  const outputTokens = nonNegativeNumber(usage.output_tokens);
  if (inputTokens === null || outputTokens === null) return null;
  const cacheCreation = nonNegativeNumber(usage.cache_creation_input_tokens) ?? 0;
  const cacheRead = nonNegativeNumber(usage.cache_read_input_tokens) ?? 0;
  const totalInputTokens = inputTokens + cacheCreation + cacheRead;
  return {
    input_tokens: inputTokens,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead,
    total_input_tokens: totalInputTokens,
    output_tokens: outputTokens,
    total_tokens: totalInputTokens + outputTokens,
  };
}

/**
 * Convert a persisted `ConversationLine` to the `LLMMessage` the model sees.
 * Returns `null` for lines that must never enter model context. Single
 * authority for that mapping so the turn loop (`engine.ts`) and context-usage
 * estimation stay in lockstep on what counts toward the budget.
 *
 * Frontend-only notices are dropped so daemon/runtime recovery details never
 * leak into model context.
 */
export function lineToLLMMessage(
  line: ConversationLine,
  options: { legacyScheduledSeed?: boolean } = {},
): LLMMessage | null {
  const modelMessage = conversationLineToLLMMessage(line);
  if (!modelMessage) return null;
  const legacyScheduledDisplay =
    options.legacyScheduledSeed === true &&
    line.role === 'user' &&
    !line.display?.text &&
    typeof line.content === 'string'
      ? scheduledTaskSeedDisplayText(line.content)
      : null;
  return {
    role: modelMessage.role,
    content: (legacyScheduledDisplay ?? modelMessage.content) as LLMMessage['content'],
  };
}

/**
 * The `_a5/session/context_usage` payload body (sans session/turn identity).
 * `percent = clamp(round(used / budget * 100), 0, 100)`.
 */
export interface ContextUsage {
  used_tokens: number;
  budget_tokens: number;
  percent: number;
}

export interface ContextUsagePersistence {
  messageCount: number;
  generation?: number;
}

export function contextUsageForTokens(
  usedTokens: number,
  contextBudgetTokens: number,
): ContextUsage {
  const normalizedUsedTokens = Math.max(0, Math.ceil(usedTokens));
  const percent = Math.min(
    100,
    Math.max(
      0,
      Math.round((normalizedUsedTokens / contextBudgetTokens) * 100),
    ),
  );
  return {
    used_tokens: normalizedUsedTokens,
    budget_tokens: contextBudgetTokens,
    percent,
  };
}

/**
 * Compute complete request input usage for `messages + system + tools` against
 * a budget. Single source of the `used / budget → percent` math so telemetry
 * (`pushContextUsage`) and the session-load snapshot (`computeContextUsageFromLines`,
 * consumed by `loadSession` in `core/acp/agent.ts`) report identical numbers.
 */
export function computeContextUsage(
  messages: LLMMessage[],
  contextBudgetTokens: number,
  context: RequestTokenContext = {},
): ContextUsage {
  const measured = nonNegativeNumber(context.measuredInputTokens);
  const estimated = nonNegativeNumber(context.estimatedInputTokens);
  const usedTokens =
    measured ?? estimated ?? estimateRequestInputTokens(messages, context);
  return contextUsageForTokens(usedTokens, contextBudgetTokens);
}

/**
 * Context usage for a freshly loaded session: converts persisted
 * `ConversationLine`s to `LLMMessage`s the same way the turn loop does, then
 * runs {@link computeContextUsage}. Lets `loadSession` seed the GUI status bar
 * (`context: N%`) up front instead of leaving it stale at 0% until the first
 * post-load turn pushes a real number.
 */
export function computeContextUsageFromLines(
  lines: ConversationLine[],
  contextBudgetTokens: number,
  options: RequestTokenContext & { legacyScheduledSeed?: boolean } = {},
): ContextUsage {
  const messages = lines
    .map((line) => lineToLLMMessage(line, options))
    .filter((m): m is LLMMessage => m !== null);
  return computeContextUsage(messages, contextBudgetTokens, options);
}

/**
 * Best-effort persistence for the latest known conversation footprint.
 * Context telemetry must never make an otherwise healthy turn fail.
 */
export async function persistSessionContextUsage(
  session: Session,
  turnId: string,
  usedTokens: number,
  source: PersistedContextUsage['source'],
  persistence: ContextUsagePersistence,
): Promise<boolean> {
  try {
    return await session.persistContextUsage(
      {
        used_tokens: usedTokens,
        source,
        conversation_version: session.meta.current_conversation_version,
        message_count: persistence.messageCount,
        turn_id: turnId,
      },
      persistence.generation === undefined
        ? {}
        : { generation: persistence.generation },
    );
  } catch {
    return false;
  }
}

/**
 * Push `_a5/session/context_usage` reflecting `messages`. Used before a
 * request, after tool additions, and as fallback when a provider omits usage.
 * When the count came from the provider the payload also carries
 * `total_input_tokens` — the same field name {@link pushReportedContextUsage}
 * uses for the complete request input, so a consumer reads one meaning per key.
 * `RuntimeIO.extNotification` is optional; telemetry must never break a turn.
 */
export async function pushContextUsage(
  io: RuntimeIO,
  session: Session,
  turnId: string,
  messages: LLMMessage[],
  contextBudgetTokens: number,
  context: RequestTokenContext = {},
  persistence?: ContextUsagePersistence,
): Promise<void> {
  const usage = computeContextUsage(messages, contextBudgetTokens, context);
  const measuredInputTokens = nonNegativeNumber(context.measuredInputTokens);
  if (persistence) {
    await persistSessionContextUsage(
      session,
      turnId,
      usage.used_tokens,
      measuredInputTokens === null ? 'estimated' : 'counted',
      persistence,
    );
  }
  if (!io.extNotification) return;
  try {
    await io.extNotification('_a5/session/context_usage', {
      session_id: session.meta.id,
      workspace_id: session.meta.workspace_id,
      turn_id: turnId,
      ...usage,
      ...(measuredInputTokens !== null
        ? {
            source: 'counted',
            total_input_tokens: Math.ceil(measuredInputTokens),
          }
        : {}),
    });
  } catch {
    // Telemetry must never break a turn — swallow transport errors.
  }
}

/** Push exact post-response context usage and its cache/output breakdown. */
export async function pushReportedContextUsage(
  io: RuntimeIO,
  session: Session,
  turnId: string,
  reported: ReportedTokenUsage,
  contextBudgetTokens: number,
  persistence?: ContextUsagePersistence,
): Promise<void> {
  const usage = contextUsageForTokens(
    reported.total_tokens,
    contextBudgetTokens,
  );
  if (persistence) {
    await persistSessionContextUsage(
      session,
      turnId,
      usage.used_tokens,
      'reported',
      persistence,
    );
  }
  if (!io.extNotification) return;
  try {
    await io.extNotification('_a5/session/context_usage', {
      session_id: session.meta.id,
      workspace_id: session.meta.workspace_id,
      turn_id: turnId,
      ...usage,
      source: 'reported',
      input_tokens: reported.input_tokens,
      cache_creation_input_tokens: reported.cache_creation_input_tokens,
      cache_read_input_tokens: reported.cache_read_input_tokens,
      total_input_tokens: reported.total_input_tokens,
      output_tokens: reported.output_tokens,
      total_tokens: reported.total_tokens,
    });
  } catch {
    // Telemetry must never break a turn — swallow transport errors.
  }
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}
