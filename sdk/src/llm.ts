// @a5/sdk/llm — (v0.5)
//
// A5 talks to LLMs through the official `@anthropic-ai/sdk` Messages API
// (also covers Anthropic-compatible proxies via `baseURL` override). The SDK
// is only an HTTP client + type source; A5 owns the ReAct loop.
//
// This file is the **single seam** for vendor switching. If
// a future non-Anthropic vendor is accepted, replace these aliases and let
// the type system surface the call-site impact.

import type Anthropic from '@anthropic-ai/sdk';

/** Input message — what we send to the model (`messages[]` items). */
export type LLMMessage = Anthropic.Messages.MessageParam;

/** Output message — one full assistant turn. */
export type LLMResponse = Anthropic.Messages.Message;

/** Response content block union (text / tool_use / thinking / …). */
export type LLMContentBlock = Anthropic.Messages.ContentBlock;

/** Input content block union (text / tool_result / image / …). */
export type LLMContentBlockParam = Anthropic.Messages.ContentBlockParam;

/** Streaming SSE event union from `client.messages.stream()`. */
export type LLMStreamEvent = Anthropic.Messages.MessageStreamEvent;

/** Tool declaration shape (what we pass in `messages.create({ tools })`). */
export type LLMTool = Anthropic.Messages.Tool;

/** `stop_reason` enum on the response message. */
export type LLMStopReason = Anthropic.Messages.StopReason;

/** Token usage stats — populated on every assistant message. */
export type LLMUsage = Anthropic.Messages.Usage;
