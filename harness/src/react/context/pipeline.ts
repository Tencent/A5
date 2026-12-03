// Context-management pipeline.
// `assemble()` is the single context-management step the ReAct engine runs each
// turn, replacing the old one-shot `ctxMgr.truncate(...)`. It is a read over
// `messages` that decides what to send to the model:
//   - tokens < budget.hard  → no-op: send `messages` unchanged, no persist.
//   - tokens ≥ budget.hard  → Summary Compact: replace the head with an
//     LLM-produced structured summary (via the manager's injected `summarize`
//     closure → an INLINE summary call in the main session, `summarizeInline`)
//     and keep the trailing `keep_tail_units` atomic units verbatim. The
//     compacted history is handed back as `persist` so the engine can
//     `switchVersion('compact', …)` AFTER the model call succeeds — the pipeline itself never holds a `Session`, keeping the react/ →
//     core/ dependency one-directional. The compacted result is re-estimated
//     first: if it is STILL ≥ budget.hard (a long summary or an oversized
//     tool_result in the kept tail) it is treated as a failed compaction.
//   - Compact failure (summary call error / empty `<summary>` / over-budget
//     result / nothing to compact) → `{ status: 'compact_failed' }`. The
//     automatic path NO LONGER degrades to a lossy `truncate` (v0.5); the engine ends the turn and surfaces a guidance notice instead.
//   - Cancellation (user aborted the summary call) → `{ status: 'cancelled' }`.
// `summarizeInline` + `extractCompactSummary` live here so the smoke can
// exercise them directly.

import type Anthropic from '@anthropic-ai/sdk';
import { isDeepStrictEqual } from 'node:util';
import {
  conversationLineToLLMMessage,
  type LLMMessage,
  type LLMResponse,
  type LLMTool,
} from '@a5/sdk';
import type {
  ConversationLine,
  ConversationSwitchReason,
} from '../../core/session/types.js';
import {
  deriveRequestMaxTokens,
  type ContextBudget,
} from '../../core/daemon/config.js';
import type { LogWriter } from '../../core/logging/writer.js';
import {
  streamMessage,
  applyPromptCache,
  isAnthropicAbortError,
  type StreamMessageParams,
  type A5LlmClient,
} from '../llm/anthropic-client.js';
import { buildCompactInstruction } from '../../prompts.js';
import type { ContextManager } from './manager.js';
import {
  reportedTokenUsage,
  resolveRequestInputTokens,
  type ResolvedRequestInputTokens,
} from './usage.js';

type AvailableRequestInputTokens = Exclude<
  ResolvedRequestInputTokens,
  { status: 'cancelled' }
>;

export type RequestInputTokenCounter = (
  messages: LLMMessage[],
) => Promise<ResolvedRequestInputTokens>;

/**
 * Thrown by {@link summarizeInline} when the in-flight summary model call is
 * aborted (the user cancelled the turn / `/compact`). {@link assemble} and
 * {@link compactNow} catch it to report a clean cancellation rather than a
 * failure.
 */
export class CompactCancelledError extends Error {
  readonly reason: string;
  constructor(reason = 'cancelled') {
    super(`context compact cancelled: ${reason}`);
    this.name = 'CompactCancelledError';
    this.reason = reason;
  }
}

export interface ContextPipelineInput {
  /** The messages about to be sent to the model (post `before_model_call` modify). */
  messages: LLMMessage[];
  /** Resolved Compact budget (`hard` threshold + `keep_tail_units`). */
  budget: ContextBudget;
  /** Provider count, or a local estimate only after provider counting failed. */
  requestInputTokens: AvailableRequestInputTokens;
  /** Recount a Compact result using the same online-first policy. */
  countInputTokens: RequestInputTokenCounter;
  /** Reused `ContextManager`; must carry the injected `summarize` closure. */
  manager: ContextManager;
  /** Current turn id — stamped onto persisted compact lines. */
  turnId: string;
  /** Workspace logger for `context.compact` / `context.compact.failed`. */
  log: LogWriter;
}

export type ContextPipelineResult =
  | {
      /** Proceed with the turn using `callMessages`. */
      status: 'proceed';
      /** The final messages to send to the model. */
      callMessages: LLMMessage[];
      /** Count for the final complete request represented by `callMessages`. */
      requestInputTokens: AvailableRequestInputTokens;
      /**
       * Set only when a Compact produced a new history that must be persisted.
       * The engine calls `session.switchVersion(persist.reason, persist.lines)`
       * AFTER the model call succeeds and then replaces its in-memory
       * `persistedLines`. `lines[0]` is the synthetic
       * `compact_summary`.
 */
      persist?: { reason: ConversationSwitchReason; lines: ConversationLine[] };
    }
  /** The user aborted the inline summary call — the engine ends the turn as cancelled. */
  | { status: 'cancelled' }
  /**
   * Compaction failed (summary error / empty `<summary>` / over-budget result /
   * nothing to compact). The automatic path does NOT degrade to `truncate`
   * ; the engine ends the turn with a guidance notice.
 */
  | { status: 'compact_failed' };

/**
 * Assemble the messages to send this turn. Read + decide; the
 * engine owns the actual persistence side-effect and the failure/cancel UX.
 */
export async function assemble(
  input: ContextPipelineInput,
): Promise<ContextPipelineResult> {
  const {
    messages,
    budget,
    requestInputTokens,
    countInputTokens,
    manager,
    turnId,
    log,
  } = input;

  const tokens = requestInputTokens.inputTokens;
  if (tokens < budget.hard) {
    // Under the hard threshold → leave history untouched.
    return {
      status: 'proceed',
      callMessages: messages,
      requestInputTokens,
    };
  }

  // Over the hard threshold → Summary Compact (the only LLM-using path; the
  // injected `summarize` makes an inline call in the main session).
  let result;
  try {
    result = await manager.compact(messages, budget.keep_tail_units);
  } catch (err) {
    if (err instanceof CompactCancelledError) {
      // User cancelled the summary call — end the turn quietly (no failure log).
      return { status: 'cancelled' };
    }
    // Summary error / empty <summary> / transient error → no truncate fallback;
    // the engine surfaces a guidance notice.
    await logCompactFailed(log, {
      turn_id: turnId,
      before_tokens: tokens,
      hard: budget.hard,
      detail: (err as Error).message,
    });
    return { status: 'compact_failed' };
  }

  if (!result.compacted || result.summaryText.trim() === '') {
    // Nothing to compact (too few units / empty <summary>) while over budget —
    // we can't shrink it, so fail rather than send an over-budget request.
    await logCompactFailed(log, {
      turn_id: turnId,
      before_tokens: tokens,
      hard: budget.hard,
      detail: 'nothing to compact while over budget',
    });
    return { status: 'compact_failed' };
  }

  // Re-check the budget on the COMPACTED result before committing to it. A
  // compaction can still land at/over `hard` when the produced summary is long
  // or the kept verbatim tail holds an oversized tool_result. Sending that would
  // still 400 the next model call, and persisting it would write an over-budget
  // `compact` version the next turn loads straight back into overflow. Treat it
  // as a failed compaction.
  const compactedCount = await countInputTokens(result.messages);
  if (compactedCount.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  const compactedTokens = compactedCount.inputTokens;
  if (compactedTokens >= budget.hard) {
    await logCompactFailed(log, {
      turn_id: turnId,
      before_tokens: tokens,
      after_tokens: compactedTokens,
      hard: budget.hard,
      detail: `compact result still over budget (${compactedTokens} >= hard ${budget.hard})`,
    });
    return { status: 'compact_failed' };
  }

  const lines = reconstructCompactedLines(result.messages, turnId);
  await log
    .write({
      level: 'info',
      source: 'model',
      event: 'context.compact',
      message: `compacted ${messages.length} message(s) into summary + ${result.tailMessageCount} verbatim tail message(s)`,
      fields: {
        turn_id: turnId,
        before_tokens: tokens,
        after_tokens: compactedTokens,
        hard: budget.hard,
        keep_tail_units: budget.keep_tail_units,
        tail_messages: result.tailMessageCount,
      },
    })
    .catch(() => {
      /* logging must never break a turn */
    });
  return {
    status: 'proceed',
    callMessages: result.messages,
    requestInputTokens: compactedCount,
    persist: { reason: 'compact', lines },
  };
}

/** Write a `context.compact.failed` event, swallowing logging errors. */
async function logCompactFailed(
  log: LogWriter,
  fields: {
    turn_id: string;
    before_tokens: number;
    after_tokens?: number;
    hard: number;
    detail: string;
    manual?: boolean;
  },
): Promise<void> {
  await log
    .write({
      level: 'warn',
      source: 'model',
      event: 'context.compact.failed',
      message: `context compact failed: ${fields.detail}`,
      fields,
    })
    .catch(() => {
      /* logging must never break the operation */
    });
}

/**
 * Rebuild the persisted history from the compacted LLMMessage list. `messages`
 * is `[summary,...verbatim tail]` straight from `compact`, so persisting it
 * verbatim guarantees the next turn loads exactly what this turn sent the model
 * . `messages[0]` is tagged `_synthetic: 'compact_summary'`.
 *
 * The summary intentionally has no inherited annotations. The caller uses
 * {@link preserveCompactedTailMetadata} immediately before persistence to
 * restore side channels only for exact verbatim tail messages.
 */
function reconstructCompactedLines(
  messages: LLMMessage[],
  turnId: string,
): ConversationLine[] {
  const now = new Date().toISOString();
  return messages.map((m, i) => ({
    role: m.role,
    content: m.content as ConversationLine['content'],
    turn_id: turnId,
    written_at: now,
    ...(i === 0 ? { _synthetic: 'compact_summary' as const } : {}),
  }));
}

/**
 * Restore hidden/UI metadata for the exact suffix that Compact preserved
 * verbatim. Any summarized, replaced, elided, or otherwise changed body fails
 * the equality check and therefore cannot retain stale provenance.
 */
export function preserveCompactedTailMetadata(
  compactedLines: ConversationLine[],
  sourceLines: ConversationLine[],
): ConversationLine[] {
  if (compactedLines.length <= 1) return compactedLines;
  const sourceVisible = sourceLines.flatMap((line) => {
    const message = conversationLineToLLMMessage(line);
    return message ? [{ line, message }] : [];
  });
  const tail = compactedLines.slice(1);
  if (tail.length > sourceVisible.length) return compactedLines;
  const sourceTail = sourceVisible.slice(sourceVisible.length - tail.length);
  if (
    !tail.every((line, index) => {
      const source = sourceTail[index];
      return source !== undefined &&
        isDeepStrictEqual(
          conversationLineToLLMMessage(line),
          source.message,
        );
    })
  ) {
    return compactedLines;
  }
  return [
    compactedLines[0]!,
    ...tail.map((line, index) => ({
      ...sourceTail[index]!.line,
      role: line.role,
      content: line.content,
    })),
  ];
}

/**
 * Preserve line side channels while applying a model-message transform.
 *
 * A line keeps its metadata only when its projected model message is byte-for-
 * byte equivalent. Tool-result annotations are retained per block only while
 * the matching `tool_use_id` still carries the same content.
 */
export function preserveTransformedLineMetadata(
  transformedMessages: LLMMessage[],
  sourceLines: ConversationLine[],
  turnId: string,
): ConversationLine[] {
  const now = new Date().toISOString();
  const sourceVisible = sourceLines.flatMap((line) => {
    const message = conversationLineToLLMMessage(line);
    return message ? [{ line, message }] : [];
  });
  if (transformedMessages.length === sourceVisible.length &&
      transformedMessages.every((message, index) => isDeepStrictEqual(message, sourceVisible[index]!.message))) {
    return sourceVisible.map(source => source.line);
  }
  const canonicalKey = (value: unknown): string => JSON.stringify(value, (_key, entry: unknown) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
    }
    return entry;
  });
  const exact = new Map<string, typeof sourceVisible>();
  const tools = new Map<string, typeof sourceVisible>();
  for (const source of sourceVisible) {
    const key = canonicalKey(source.message);
    exact.set(key, [...(exact.get(key) ?? []), source]);
    for (const id of toolResultContentById(source.message).keys()) {
      tools.set(id, [...(tools.get(id) ?? []), source]);
    }
  }
  const targetCounts = new Map<string, number>();
  for (const message of transformedMessages) {
    const key = canonicalKey(message);
    targetCounts.set(key, (targetCounts.get(key) ?? 0) + 1);
  }
  let commonPrefix = 0;
  while (commonPrefix < transformedMessages.length && commonPrefix < sourceVisible.length
    && isDeepStrictEqual(transformedMessages[commonPrefix], sourceVisible[commonPrefix]!.message)) {
    commonPrefix++;
  }
  const used = new Set<ConversationLine>();
  return transformedMessages.map((message, index) => {
    const positional = sourceVisible[index];
    if (index < commonPrefix && positional) {
      used.add(positional.line);
      return positional.line;
    }
    const key = canonicalKey(message);
    const matches = exact.get(key) ?? [];
    // Only unique original bodies may relocate. Ambiguous equal texts cannot
    // transfer a different note's provenance to an inserted/copied message.
    if (matches.length === 1 && targetCounts.get(key) === 1 && !used.has(matches[0]!.line)) {
      used.add(matches[0]!.line);
      return matches[0]!.line;
    }
    const annotations = positional && isDeepStrictEqual(message, positional.message)
      ? positional.line._annotations ?? []
      : [...toolResultContentById(message).keys()].flatMap(id => {
      const candidates = tools.get(id) ?? [];
      if (candidates.length !== 1) return [];
      const source = candidates[0]!;
      return retainMatchingToolResultAnnotations(source.line._annotations, source.message, message)
        .filter(record => record.tool_use_id === id);
    });
    return {
      role: message.role,
      content: message.content as ConversationLine['content'],
      turn_id: turnId,
      written_at: now,
      _synthetic: 'hook_context',
      ...(annotations.length > 0 ? { _annotations: annotations } : {}),
    };
  });
}

function retainMatchingToolResultAnnotations(
  annotations: ConversationLine['_annotations'],
  before: LLMMessage,
  after: LLMMessage,
): NonNullable<ConversationLine['_annotations']> {
  if (!annotations || annotations.length === 0) return [];
  const beforeBlocks = toolResultContentById(before);
  const afterBlocks = toolResultContentById(after);
  return annotations.filter((record) => {
    if (!record.tool_use_id) return false;
    return (
      beforeBlocks.has(record.tool_use_id) &&
      afterBlocks.has(record.tool_use_id) &&
      isDeepStrictEqual(
        beforeBlocks.get(record.tool_use_id),
        afterBlocks.get(record.tool_use_id),
      )
    );
  });
}

function toolResultContentById(message: LLMMessage): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!Array.isArray(message.content)) return out;
  for (const block of message.content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'tool_result' &&
      typeof (block as { tool_use_id?: unknown }).tool_use_id === 'string'
    ) {
      out.set(
        (block as { tool_use_id: string }).tool_use_id,
        (block as { content?: unknown }).content,
      );
    }
  }
  return out;
}

// ── Manual compact──────────────────────────────────────────
//
// `/compact` in the GUI lets the user force a Summary Compact at any time,
// regardless of the `hard` threshold. It reuses the exact same machinery as the
// automatic path (`manager.compact` → injected `summarize` → inline summary
// call `summarizeInline` → `switchVersion('compact', …)`) but differs in its
// failure stance: a user-triggered compact reports failure and leaves history
// untouched — an explicit user action must not silently drop messages (the
// automatic path likewise no longer truncates; it ends the turn with a guidance
// notice, §3.6 v0.5). The caller (agent) owns the `switchVersion` side-effect,
// exactly like `assemble`.

export interface CompactNowInput {
  /** The session's current messages (post `lineToLLMMessage`). */
  messages: LLMMessage[];
  /** Reused `ContextManager`; must carry the injected `summarize` closure. */
  manager: ContextManager;
  /** Count complete requests online first; estimate only after count failure. */
  countInputTokens: RequestInputTokenCounter;
  /** Trailing atomic units kept verbatim after the summary (`budget.keep_tail_units`). */
  keepTail: number;
  /** Turn id stamped onto the persisted compact lines. */
  turnId: string;
  /** Workspace logger for `context.compact` / `context.compact.failed`. */
  log: LogWriter;
}

export type CompactNowResult =
  | {
      status: 'compacted';
      /** The compacted transcript: `[summary,...verbatim tail]`. */
      callMessages: LLMMessage[];
      /** Hand to `session.switchVersion(persist.reason, persist.lines)`. */
      persist: { reason: ConversationSwitchReason; lines: ConversationLine[] };
      beforeTokens: number;
      afterTokens: number;
      requestInputTokens: AvailableRequestInputTokens;
      tailMessageCount: number;
    }
  /** Nothing was rewritten (too few units / summary did not shrink history). */
  | { status: 'noop'; reason: 'nothing_to_compact' | 'already_minimal'; beforeTokens: number }
  /** The user (or workspace lifecycle) cancelled the inline summary call. */
  | { status: 'cancelled'; reason: string; beforeTokens: number }
  /** The summary call failed; history is left untouched (no truncate). */
  | { status: 'failed'; reason: string; beforeTokens: number };

/**
 * Force a Summary Compact now, ignoring the `hard` threshold.
 * Read + decide: the caller persists via `switchVersion` only when the result
 * is `compacted`. Like {@link assemble} (v0.5) this never falls back to
 * `truncate` — it reports a `noop` / `failed` / `cancelled` status and leaves
 * history untouched rather than dropping messages silently.
 */
export async function compactNow(
  input: CompactNowInput,
): Promise<CompactNowResult> {
  const { messages, manager, countInputTokens, keepTail, turnId, log } = input;
  const beforeCount = await countInputTokens(messages);
  if (beforeCount.status === 'cancelled') {
    return { status: 'cancelled', reason: 'cancelled', beforeTokens: 0 };
  }
  const beforeTokens = beforeCount.inputTokens;

  let result;
  try {
    result = await manager.compact(messages, keepTail);
  } catch (err) {
    if (err instanceof CompactCancelledError) {
      return { status: 'cancelled', reason: err.reason, beforeTokens };
    }
    await log
      .write({
        level: 'warn',
        source: 'model',
        event: 'context.compact.failed',
        message: `manual compact failed: ${(err as Error).message}`,
        fields: { turn_id: turnId, manual: true, before_tokens: beforeTokens },
      })
      .catch(() => {
        /* logging must never break the operation */
      });
    return { status: 'failed', reason: (err as Error).message, beforeTokens };
  }

  if (!result.compacted || result.summaryText.trim() === '') {
    // <= keepTail units to summarize, or an empty <summary>. Nothing rewritten.
    return { status: 'noop', reason: 'nothing_to_compact', beforeTokens };
  }

  const afterCount = await countInputTokens(result.messages);
  if (afterCount.status === 'cancelled') {
    return { status: 'cancelled', reason: 'cancelled', beforeTokens };
  }
  const afterTokens = afterCount.inputTokens;
  if (afterTokens >= beforeTokens) {
    // The summary + kept tail did not actually shrink the transcript (e.g. a
    // verbose summary over an already-small history). Persisting would be a
    // regression, so treat it as a no-op and keep the original history.
    return { status: 'noop', reason: 'already_minimal', beforeTokens };
  }

  const lines = reconstructCompactedLines(result.messages, turnId);
  await log
    .write({
      level: 'info',
      source: 'model',
      event: 'context.compact',
      message: `manual compact: ${messages.length} message(s) → summary + ${result.tailMessageCount} verbatim tail message(s)`,
      fields: {
        turn_id: turnId,
        manual: true,
        before_tokens: beforeTokens,
        after_tokens: afterTokens,
        keep_tail_units: keepTail,
        tail_messages: result.tailMessageCount,
      },
    })
    .catch(() => {
      /* logging must never break the operation */
    });
  return {
    status: 'compacted',
    callMessages: result.messages,
    persist: { reason: 'compact', lines },
    beforeTokens,
    afterTokens,
    requestInputTokens: afterCount,
    tailMessageCount: result.tailMessageCount,
  };
}

export interface SummarizeInlineOptions {
  /** LLM client handle (same one the turn uses). */
  client: A5LlmClient;
  /** Current A5 session id; forwarded to AWS as the gateway cache_task_id. */
  sessionId?: string;
  model: string;
  /**
   * Assembled system prompt — MUST be the exact same `system` the main turn
   * sends, so the `tools → system → head` prefix matches the warm cache.
 */
  system?: string | Anthropic.Messages.TextBlockParam[];
  /**
   * The turn's tool set — also sent verbatim for the same cache-prefix reason.
   * The summary instruction tells the model not to call any of them; a stray
   * tool call yields no `<summary>` and is treated as a failed compaction.
 */
  tools?: LLMTool[];
  /** Per-call output ceiling for the summary call (`llm.max_tokens`). */
  maxTokens: number;
  /** Model input+output context window (`llm.context_budget_tokens`). */
  contextBudgetTokens: number;
  /** Observe an online counting failure without changing fallback behavior. */
  onTokenCountFallback?: (error: unknown) => void | Promise<void>;
  /** Record successful inline-summary response usage. */
  usageLog: {
    log: LogWriter;
    turnId: string;
    requestKind: 'compact_summary' | 'manual_compact_summary';
  };
  /** Prompt caching on (`llm.prompt_cache!== false`). */
  cacheEnabled: boolean;
  /**
   * The conversation head chosen for compaction (everything except the kept
   * tail). Sent verbatim and reused from cache; the summary instruction is
   * appended after it as one extra user message.
 */
  head: LLMMessage[];
  /** Propagated from the turn / handler so cancelling aborts the summary call. */
  abort?: AbortSignal;
  /** Optional progress sink (e.g. a GUI status surface). */
  onProgress?: (delta: string) => void;
}

/**
 * Produce a compact summary INLINE in the main session.
 * Instead of serializing the head into a fresh `spawnAutonomous` subagent, the
 * instruction is appended as one extra user message AFTER the real conversation
 * head and sent with the same `client / system / tools` the turn uses — so the
 * `tools + system + head` prefix hits the already-warm prompt cache and we only
 * pay for the instruction + the summary output. Returns the extracted
 * `<summary>` body. Throws {@link CompactCancelledError} on user abort, or a
 * plain `Error` when the model produced no usable `<summary>` (the pipeline
 * treats both as a failed compaction, except cancel which is reported cleanly).
 */
export async function summarizeInline(
  opts: SummarizeInlineOptions,
): Promise<string> {
  const instruction: LLMMessage = {
    role: 'user',
    content: [{ type: 'text', text: buildCompactInstruction() }],
  };
  const messages = [...opts.head, instruction];
  const tokenCount = await resolveRequestInputTokens(
    opts.client,
    {
      model: opts.model,
      system: opts.system,
      messages,
      tools: opts.tools,
    },
    opts.abort ? { abort: opts.abort } : {},
  );
  if (tokenCount.status === 'cancelled') {
    throw new CompactCancelledError('cancelled');
  }
  if (tokenCount.status === 'estimated' && tokenCount.error !== undefined) {
    await opts.onTokenCountFallback?.(tokenCount.error);
  }
  const inputTokens = tokenCount.inputTokens;
  const requestMaxTokens = deriveRequestMaxTokens(
    opts.contextBudgetTokens,
    opts.maxTokens,
    inputTokens,
    { exact: tokenCount.status === 'counted' },
  );
  if (requestMaxTokens < 1) {
    throw new Error(
      `${tokenCount.status} compact input (${inputTokens} tokens) leaves no completion capacity in llm.context_budget_tokens=${opts.contextBudgetTokens}`,
    );
  }
  const params: StreamMessageParams = {
    model: opts.model,
    max_tokens: requestMaxTokens,
    ...(opts.system !== undefined ? { system: opts.system } : {}),
    messages,
    ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
  };
  let out: LLMResponse;
  try {
    out = await streamMessage(
      opts.client,
      opts.cacheEnabled
        ? applyPromptCache(params, {
            messageBreakpointIndex:
              opts.head.length > 0 ? opts.head.length - 1 : null,
          })
        : params,
      {
        ...(opts.abort ? { abort: opts.abort } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.onProgress
          ? { onText: (delta: string) => opts.onProgress!(delta) }
          : {}),
      },
    );
  } catch (err) {
    if (isAnthropicAbortError(err)) {
      throw new CompactCancelledError('cancelled');
    }
    throw err;
  }
  const reportedUsage = reportedTokenUsage(out.usage);
  if (reportedUsage) {
    await opts.usageLog.log
      .write({
        level: 'info',
        source: 'model',
        event: 'model.usage',
        message: `${opts.usageLog.requestKind} request used ${reportedUsage.total_tokens} token(s)`,
        fields: {
          turn_id: opts.usageLog.turnId,
          ...(opts.sessionId !== undefined
            ? { session_id: opts.sessionId }
            : {}),
          request_kind: opts.usageLog.requestKind,
          preflight_input_tokens: inputTokens,
          input_token_source: tokenCount.status,
          ...reportedUsage,
        },
      })
      .catch(() => {
        /* usage logging must never change the compact result */
      });
  }
  const summary = extractCompactSummary(responseText(out));
  if (summary.trim() === '') {
    throw new Error(
      'context compact: model returned no usable <summary> block',
    );
  }
  return summary;
}

/** Join the `text` blocks of an assistant response into one string. */
function responseText(resp: LLMResponse): string {
  if (!Array.isArray(resp.content)) return '';
  const parts: string[] = [];
  for (const b of resp.content) {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'text') {
      const t = (b as { text?: string }).text;
      if (typeof t === 'string') parts.push(t);
    }
  }
  return parts.join('');
}

/**
 * Extract the compact summary from the model's final text:
 * keep only the contents of the `<summary>…</summary>` block and discard any
 * surrounding text. Returns `''` when there is no `<summary>` block — the
 * caller treats that as a failed compaction.
 */
export function extractCompactSummary(text: string): string {
  const m = /<summary>([\s\S]*?)<\/summary>/i.exec(text);
  return m ? m[1]!.trim() : '';
}
