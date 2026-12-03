// Context manager.
//
// Implements the context-management operators used by the ReAct pipeline.
// `truncate` drops oldest messages until token budget fits.
// The tricky part is preserving Anthropic's tool_use ↔ tool_result pairing:
// a tool_result content block must reference a tool_use that's still in the
// transcript, otherwise the API rejects the next request with a 400.
//
// Algorithm (truncate):
//   1. estimate all serialized messages with the shared Unicode-aware heuristic.
//   2. if under budget, return as-is.
//   3. otherwise, walk from the FRONT and drop in atomic pair-units:
//        - assistant message containing `tool_use` blocks + the following
//          user message with the matching `tool_result` blocks
//        - or a standalone user / assistant message
//      after each drop, re-check budget.
//   4. if dropping everything leaves us still over budget, keep the most
//      recent atomic unit and warn.
//
// Also lists three further algorithms; `ContextManager` exposes
// all of them so callers can switch strategies without churn:
//
//   - `dropOldToolResults(messages, keepRecent)` — keep the messages but
//     elide old tool_result *bodies* into a placeholder string. Unlike
//     truncate it never removes a message (so tool_use ↔ tool_result pairs
//     stay intact); it just shrinks the noisy payload of older results.
//
//   - `compact(messages, keepTail)` — produce a single summary message that
//     replaces older history. Caller chooses how many trailing atomic units
//     to keep verbatim (`keepTail`). The summary text comes from the injected
//     `summarize` closure: the engine / ACP compact handler
//     currently wire inline `summarizeInline` calls, so the context manager
//     never holds an LLM client itself. With no `summarize` injected,
//     `compact` throws. (deleted the old built-in direct-LLM path /
//     `CompactLlmConfig`.)
//
//   - `replace(messages, from, newMessages)` — chop history at `from` and
//     splice in `newMessages`. The caller is responsible for handing us a
//     pairing-correct replacement (we do not validate the splice — plugins
//     using `replace` for error recovery already know the desired shape).
//
// All four operations correspond 1:1 to `ConversationSwitchReason` values in
// `core/session/types.ts`, so a caller can `Session.switchVersion(op.type, …)`
// directly using `ContextOperation.type`.

import type { LLMMessage, LLMContentBlock } from '@a5/sdk';
import { countTokens } from '../../shared/token.js';
import { renderCompactSummaryMessage } from '../../prompts.js';

/**
 * Audit descriptor for a single context-management operation.
 * Mirrors the shape called out.
 */
export interface ContextOperation {
  type: 'drop_old_tool_results' | 'compact' | 'truncate' | 'replace';
  reason: string;
}

export interface TruncateResult {
  messages: LLMMessage[];
  dropped: number;
  /** True when even the smallest viable retention was still over budget. */
  hitFloor: boolean;
}

/**
 * Result of `compact`. `messages` is `[summary,...tail]` when
 * `compacted` is true, or the input unchanged when it is a no-op.
 */
export interface CompactResult {
  /** The compacted transcript: `[compact_summary,...verbatim tail]`, or the input when no-op. */
  messages: LLMMessage[];
  /** True when the head was actually replaced by a summary. */
  compacted: boolean;
  /** Number of trailing verbatim messages kept after the summary (excludes the summary). */
  tailMessageCount: number;
  /** Raw summary text returned by `summarize`; `''` when no-op. */
  summaryText: string;
}

/**
 * Injected summarizer. Receives the messages chosen for compaction (everything
 * except the trailing `keepTail` units, decided by `compact`) and must return
 * the summary text that becomes the synthetic `compact_summary` user message.
 * The engine / ACP compact handler wire a closure that runs the inline summary
 * call; it must throw on failure so the pipeline can handle
 * the failed compaction.
 */
export type SummarizeFn = (
  messagesToSummarize: LLMMessage[],
) => Promise<string>;

export interface ContextManagerOptions {
  /**
   * Summarizer used by `compact`. Required for `compact` to
   * work — with none injected, `compact` throws (no built-in direct-LLM path
   * remains). `truncate` / `dropOldToolResults` / `replace` do not need it.
 */
  summarize?: SummarizeFn;
}

const ELIDED_TOOL_RESULT_PLACEHOLDER =
  '[older tool result elided to save context]';

export class ContextManager {
  private readonly summarize?: SummarizeFn;

  constructor(opts: ContextManagerOptions = {}) {
    this.summarize = opts.summarize;
  }

  /** Drop oldest atomic units until the transcript fits in `maxTokens`. */
  truncate(messages: LLMMessage[], maxTokens: number): TruncateResult {
    if (estimateTokens(messages) <= maxTokens) {
      return { messages, dropped: 0, hitFloor: false };
    }

    // Build a list of atomic units. Each unit is a list of consecutive
    // messages we must drop as a group to preserve tool pairing.
    const units = groupIntoUnits(messages);
    let dropped = 0;
    while (units.length > 1 && estimateTokens(flatten(units)) > maxTokens) {
      // Drop the oldest unit. Skip any unit that's a system message if such a
      // thing slipped in (system is normally a separate API field, not in
      // `messages`, so this is defensive).
      units.shift();
      dropped += 1;
    }
    const out = flatten(units);
    const hitFloor =
      units.length === 1 && estimateTokens(out) > maxTokens;
    return { messages: out, dropped, hitFloor };
  }

  /**
   * Replace the body of all but the most recent `keepRecent` tool_result
   * blocks with a short placeholder. Pairing is preserved because the
   * messages themselves stay in place.
 */
  dropOldToolResults(
    messages: LLMMessage[],
    keepRecent: number,
  ): LLMMessage[] {
    if (keepRecent < 0) {
      throw new RangeError(`keepRecent must be >= 0, got ${keepRecent}`);
    }

    // Walk from the END backwards, count tool_result-bearing user messages,
    // and remember which ones to keep verbatim. Everything else gets its
    // tool_result block bodies replaced by a placeholder.
    const keepFromIndex = pickKeepFromIndex(messages, keepRecent);
    if (keepFromIndex <= 0) return messages.slice();

    const out: LLMMessage[] = new Array(messages.length);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      out[i] =
        i < keepFromIndex && hasToolResult(m) ? elideToolResults(m) : m;
    }
    return out;
  }

  /**
   * Compress history into a single summary message that replaces older turns
   * . The caller passes `keepTail` — the number of trailing
   * atomic units to keep verbatim. The summary text comes from the injected
   * `summarize` closure (the engine wires `summarizeInline`). When
   * there are `<= keepTail` units there is nothing to compress, so the result
   * is a no-op (`compacted: false`). Throws if no `summarize` is injected, or
   * propagates whatever `summarize` throws (the pipeline turns that into a
   * failed/cancelled compaction result).
 */
  async compact(
    messages: LLMMessage[],
    keepTail: number,
  ): Promise<CompactResult> {
    if (!Number.isInteger(keepTail) || keepTail < 0) {
      throw new RangeError(
        `compact: keepTail must be a non-negative integer, got ${keepTail}`,
      );
    }
    if (!this.summarize) {
      // The caller must wire a `summarize` closure. There is no
      // built-in direct-LLM fallback.
      throw new Error(
        'ContextManager.compact: no summarize() injected — wire one',
      );
    }

    const units = groupIntoUnits(messages);
    if (units.length <= keepTail) {
      // Nothing meaningful to compact; signal a no-op so the caller can decide
      // how to handle an over-budget transcript.
      return {
        messages: messages.slice(),
        compacted: false,
        tailMessageCount: messages.length,
        summaryText: '',
      };
    }

    const tail = units.slice(units.length - keepTail);
    const head = units.slice(0, units.length - keepTail);
    const headFlat = flatten(head);
    const tailFlat = flatten(tail);
    const summaryText = await this.summarize(headFlat);

    // Synthetic user message carrying the summary. `_synthetic` lives at the
    // persistence layer (ConversationLine), not on LLMMessage, so we just
    // shape a normal user/text message — the engine tags it with
    // `_synthetic: 'compact_summary'` when it writes via switchVersion.
    const summaryMsg: LLMMessage = {
      role: 'user',
      content: [
        {
          type: 'text',
          text: renderCompactSummaryMessage(summaryText),
        },
      ],
    };
    return {
      messages: [summaryMsg, ...tailFlat],
      compacted: true,
      tailMessageCount: tailFlat.length,
      summaryText,
    };
  }

  /**
   * Splice `newMessages` into the transcript at index `from`, dropping every
   * message at or beyond `from`. Caller owns pairing correctness of the
   * replacement segment.
 */
  replace(
    messages: LLMMessage[],
    from: number,
    newMessages: LLMMessage[],
  ): LLMMessage[] {
    if (from < 0 || from > messages.length) {
      throw new RangeError(
        `replace: from=${from} out of range [0..${messages.length}]`,
      );
    }
    return [...messages.slice(0, from), ...newMessages];
  }
}

function estimateTokens(messages: LLMMessage[]): number {
  // Include roles, block types, tool ids/names and JSON structure. Counting only
  // content bodies materially understates tool-heavy conversations.
  return countTokens(JSON.stringify(messages));
}

function groupIntoUnits(messages: LLMMessage[]): LLMMessage[][] {
  const units: LLMMessage[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === 'assistant' && hasToolUse(m)) {
      // Pair with next user message containing tool_result blocks (if any).
      const next = messages[i + 1];
      if (next && next.role === 'user' && hasToolResult(next)) {
        units.push([m, next]);
        i += 1;
        continue;
      }
    }
    units.push([m]);
  }
  return units;
}

function flatten(units: LLMMessage[][]): LLMMessage[] {
  const out: LLMMessage[] = [];
  for (const u of units) for (const m of u) out.push(m);
  return out;
}

/**
 * Public re-export of the heuristic used by `truncate` so callers (engine.ts
 * context-budget telemetry) get a number that lines up with the in-flight
 * truncation decision instead of a near-but-different second estimate.
 */
export function estimateMessagesTokens(messages: LLMMessage[]): number {
  return estimateTokens(messages);
}

function hasToolUse(m: LLMMessage): boolean {
  if (typeof m.content === 'string') return false;
  return (m.content as LLMContentBlock[]).some((b) => b.type === 'tool_use');
}

function hasToolResult(m: LLMMessage): boolean {
  if (typeof m.content === 'string') return false;
  return (m.content as Array<{ type: string }>).some(
    (b) => b.type === 'tool_result',
  );
}

/**
 * Walk messages from the end, count user messages bearing `tool_result`
 * blocks; return the index of the *first* message whose tool_result content
 * we want to keep verbatim. Returns 0 when there are <= keepRecent
 * tool_result-bearing messages in the whole transcript.
 */
function pickKeepFromIndex(
  messages: LLMMessage[],
  keepRecent: number,
): number {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (hasToolResult(messages[i]!)) {
      seen += 1;
      if (seen === keepRecent) return i;
    }
  }
  return 0;
}

/**
 * Return a shallow-cloned message whose `tool_result` block bodies are
 * replaced with a short placeholder. We keep the block's `tool_use_id` and
 * `is_error` flag so the assistant's prior `tool_use` still has its partner.
 * Non-tool_result blocks (e.g. text the model emitted alongside a result)
 * are preserved untouched.
 */
function elideToolResults(m: LLMMessage): LLMMessage {
  if (typeof m.content === 'string') return m;
  const blocks = m.content as unknown as Array<Record<string, unknown>>;
  const next = blocks.map((b) => {
    if (b['type'] !== 'tool_result') return b;
    return {
      ...b,
      content: [{ type: 'text', text: ELIDED_TOOL_RESULT_PLACEHOLDER }],
    };
  });
  return { ...m, content: next as unknown as LLMMessage['content'] };
}
