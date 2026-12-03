// System hook: steering-middleware on `session.before_model_call`.
//
// Drains the per-session `SteeringQueue` and injects the collected items as a
// `<harness-messages>` block. Insertion respects Anthropic's tool_use ↔
// tool_result pairing:
//
//   - Normal case (the call's trailing message run is genuine user input, or
//     there is none): inject a standalone `user`-role steering message before
//     that run (or at the end).
//   - Mid-tool-loop (the trailing user run holds `tool_result` blocks answering
//     the previous assistant `tool_use`): a standalone user message inserted
//     before the tool_result would orphan the tool_use. Instead we append the
//     steering INTO the last tool_result block's own `content` — "与 tool_result
//     同处一条 user 消息" — so that user message still contains ONLY tool_result
//     blocks. This keeps the pairing intact AND avoids mixed-block user messages
//     (`[tool_result, text]`), which some Anthropic-compatible endpoints (e.g.
//     DeepSeek) reject.

import type {
  EventMap,
  HookResult,
  LLMMessage,
} from '@a5/sdk';
import type { SteeringQueue } from '../../steering/queue.js';
import type {
  SteeringInjectionRecorder,
  SteeringInjectionRecord,
} from '../../steering/injections.js';
import type { SystemHookFn } from '../bus.js';
import {
  renderSteeringAsUserMessage,
  renderSteeringBody,
} from '../../steering/render.js';

export interface SteeringMiddlewareDeps {
  steeringQueue: SteeringQueue;
  injectionRecorder?: SteeringInjectionRecorder;
}

export function createSteeringMiddleware(
  deps: SteeringMiddlewareDeps,
): SystemHookFn<'session.before_model_call'> {
  return async (payload: EventMap['session.before_model_call']) => {
    // PEEK, do not drain: the react engine commits (removes) these items only
    // after the model call succeeds, so a failed call leaves them queued for
    // the next turn. The recorder still captures the splice so
    // the engine can persist `_synthetic` audit lines on that same success.
    // `reserve`: this prefix is about to be rendered into the request, so a
    // `supersede_key` arriving mid-call must not rewrite those positions —
    // `commitFor` will address them by count.
    const items = deps.steeringQueue.peekFor(payload.session_id, true);
    if (items.length === 0) return {};
    const spliced = spliceSteering(payload.messages, items);
    deps.injectionRecorder?.record({
      session_id: payload.session_id,
      turn_id: payload.turn_id,
      kind: spliced.kind,
      message_index: spliced.messageIndex,
      message: spliced.message,
      items: items.map((item) => ({ ...item })),
    });
    const r: Partial<HookResult<'session.before_model_call'>> = {
      modify: { messages: spliced.messages },
    };
    return r;
  };
}

interface SplicedSteering {
  messages: LLMMessage[];
  kind: SteeringInjectionRecord['kind'];
  messageIndex: number;
  message: LLMMessage;
}

/**
 * Insert the rendered steering into `messages` at a position that preserves
 * tool_use ↔ tool_result adjacency (see file header).
 */
function spliceSteering(
  messages: LLMMessage[],
  items: Parameters<typeof renderSteeringBody>[0],
): SplicedSteering {
  if (messages.length === 0) {
    const synthetic = renderSteeringAsUserMessage(items);
    return {
      messages: [synthetic],
      kind: 'insert',
      messageIndex: 0,
      message: synthetic,
    };
  }

  // Start of the trailing run of consecutive `user` messages.
  let runStart = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') {
      runStart = i;
    } else {
      break;
    }
  }

  const prev = runStart > 0 ? messages[runStart - 1] : undefined;
  if (
    runStart < messages.length &&
    prev !== undefined &&
    hasToolUse(prev)
  ) {
    // Mid-tool-loop: the trailing user run answers a tool_use. Append the
    // steering into the last tool_result block's content so the tool_use stays
    // immediately followed by its tool_result, and the user message keeps
    // containing only tool_result blocks.
    const body = renderSteeringBody(items).body;
    const merged = injectIntoLastToolResult(messages[runStart]!, body);
    return {
      messages: [
        ...messages.slice(0, runStart),
        merged,
        ...messages.slice(runStart + 1),
      ],
      kind: 'replace',
      messageIndex: runStart,
      message: merged,
    };
  }

  // Normal case: standalone steering user message before the trailing run
  // (or at the end if there is no trailing user run).
  const synthetic = renderSteeringAsUserMessage(items);
  if (runStart === messages.length) {
    return {
      messages: [...messages, synthetic],
      kind: 'insert',
      messageIndex: messages.length,
      message: synthetic,
    };
  }
  return {
    messages: [
      ...messages.slice(0, runStart),
      synthetic,
      ...messages.slice(runStart),
    ],
    kind: 'insert',
    messageIndex: runStart,
    message: synthetic,
  };
}

/** True if `msg` is an assistant message carrying at least one tool_use block. */
function hasToolUse(msg: LLMMessage): boolean {
  if (msg.role !== 'assistant') return false;
  const c = msg.content;
  if (typeof c === 'string') return false;
  return Array.isArray(c) && c.some((b) => (b as { type?: string }).type === 'tool_use');
}

/**
 * Append `text` into the LAST `tool_result` block's content of `msg`, keeping
 * the message a pure tool_result message. `tool_result.content` may be a string
 * or an array of blocks; we handle both. Falls back to a trailing text block
 * only if no tool_result block is present (shouldn't happen — caller guards on
 * an assistant tool_use immediately before).
 */
function injectIntoLastToolResult(msg: LLMMessage, text: string): LLMMessage {
  const content = msg.content;
  if (typeof content === 'string' || !Array.isArray(content)) {
    return appendTextBlock(msg, text);
  }
  let idx = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    if ((content[i] as { type?: string }).type === 'tool_result') {
      idx = i;
      break;
    }
  }
  if (idx === -1) return appendTextBlock(msg, text);

  const block = content[idx] as unknown as {
    type: 'tool_result';
    content?: string | Array<{ type: string; text?: string }>;
    [k: string]: unknown;
  };
  const tc = block.content;
  let newToolContent: string | Array<{ type: 'text'; text: string }>;
  if (tc === undefined || typeof tc === 'string') {
    const base = typeof tc === 'string' ? tc : '';
    newToolContent = base ? `${base}\n\n${text}` : text;
  } else {
    newToolContent = [
      ...(tc as Array<{ type: 'text'; text: string }>),
      { type: 'text', text },
    ];
  }

  const blocks = [...content];
  blocks[idx] = { ...block, content: newToolContent } as unknown as (typeof content)[number];
  return { ...msg, content: blocks };
}

/** Defensive fallback: append `text` as a trailing text content block. */
function appendTextBlock(msg: LLMMessage, text: string): LLMMessage {
  const block = { type: 'text' as const, text };
  const content = typeof msg.content === 'string'
    ? [{ type: 'text' as const, text: msg.content }, block]
    : [...msg.content, block];
  return { ...msg, content };
}
