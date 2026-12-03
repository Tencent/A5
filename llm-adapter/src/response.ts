import type {
  JsonObject,
  OpenAIChatCompletion,
  OpenAIUsage,
  ResponseConversionOptions,
} from './types.js';

export type AnthropicStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'stop_sequence'
  | 'tool_use'
  | 'refusal';

/** Convert one non-streaming Chat Completions response to Anthropic Message format. */
export function convertOpenAIChatCompletionResponse(
  response: OpenAIChatCompletion,
  options: ResponseConversionOptions,
): JsonObject {
  const choice = response.choices?.[0];
  if (!choice?.message) {
    throw new TypeError('OpenAI Chat Completions response has no choices[0].message');
  }

  const message = choice.message;
  const content: JsonObject[] = [];
  const refusal = stringValue(message.refusal);
  const reasoning = stringValue(message.reasoning_content) ?? stringValue(message.reasoning);
  if (reasoning) {
    content.push({ type: 'thinking', thinking: reasoning, signature: '' });
  }
  const text = textContent(message.content);
  if (text) {
    content.push({ type: 'text', text, citations: null });
  }
  if (refusal && refusal !== text) {
    // Chat Completions carries policy refusals outside `content`. Surface the
    // explanation as Anthropic text as well as stop_details so normal message
    // renderers do not produce an apparently empty assistant turn.
    content.push({ type: 'text', text: refusal, citations: null });
  }
  const calls = toolCalls(message.tool_calls);
  for (const call of calls) {
    content.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: parseToolArguments(call.arguments),
      caller: { type: 'direct' },
    });
  }

  // A few OpenAI-compatible gateways emit `finish_reason:"stop"` even when
  // the response contains tool_calls. The content is the stronger signal:
  // Anthropic callers must enter their tool loop rather than treating this as
  // a terminal answer.
  const stopReason =
    refusal
      ? 'refusal'
      : calls.length > 0
      ? 'tool_use'
      : mapFinishReason(choice.finish_reason);
  return {
    id: nonEmptyString(response.id) ?? options.fallbackId ?? newMessageId(),
    type: 'message',
    role: 'assistant',
    content,
    model: options.originalModel,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details:
      stopReason === 'refusal'
        ? {
            type: 'refusal',
            category: null,
            explanation: refusal ?? text,
          }
        : null,
    container: null,
    usage: anthropicUsage(response.usage),
  };
}

export function mapFinishReason(reason: unknown): AnthropicStopReason {
  switch (reason) {
    case 'length':
    case 'max_tokens':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
    case 'refusal':
      return 'refusal';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'stop':
    case null:
    case undefined:
    default:
      return 'end_turn';
  }
}

export function anthropicUsage(usage: OpenAIUsage | undefined): JsonObject {
  const prompt = finiteNumber(usage?.prompt_tokens);
  const cached = finiteNumber(usage?.prompt_tokens_details?.cached_tokens);
  const completion = finiteNumber(usage?.completion_tokens);
  return {
    input_tokens: Math.max(0, prompt - cached),
    output_tokens: completion,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: cached || null,
    cache_creation: null,
    server_tool_use: null,
    service_tier: null,
    inference_geo: null,
  };
}

export interface ConvertedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export function toolCalls(value: unknown): ConvertedToolCall[] {
  if (!Array.isArray(value)) return [];
  const result: ConvertedToolCall[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (!isObject(item)) continue;
    const fn = item['function'];
    if (!isObject(fn)) continue;
    result.push({
      id: nonEmptyString(item['id']) ?? `toolu_${index}`,
      name: nonEmptyString(fn['name']) ?? 'tool',
      arguments: stringValue(fn['arguments']) ?? '{}',
    });
  }
  return result;
}

export function parseToolArguments(value: string): unknown {
  if (!value.trim()) {
    throw new TypeError('OpenAI tool call arguments are empty; expected a JSON object');
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isObject(parsed)) {
      throw new TypeError('OpenAI tool call arguments must decode to a JSON object');
    }
    return parsed;
  } catch (error) {
    if (
      error instanceof TypeError
      && error.message === 'OpenAI tool call arguments must decode to a JSON object'
    ) {
      throw error;
    }
    throw new TypeError(
      `OpenAI tool call arguments are not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function textContent(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return null;
  const parts: string[] = [];
  for (const part of value) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (isObject(part) && part['type'] === 'text') {
      const text = stringValue(part['text']);
      if (text !== undefined) parts.push(text);
    }
  }
  return parts.length > 0 ? parts.join('') : null;
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function newMessageId(): string {
  return `msg_${crypto.randomUUID().replaceAll('-', '')}`;
}
