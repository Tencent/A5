import {
  anthropicUsage,
  mapFinishReason,
  parseToolArguments,
  type AnthropicStopReason,
} from './response.js';
import type { JsonObject, OpenAIUsage } from './types.js';

interface ToolState {
  upstreamIndex: number;
  contentIndex?: number;
  id?: string;
  name: string;
  argumentChunks: string[];
  opened: boolean;
}

interface StreamOptions {
  originalModel: string;
  fallbackId?: string;
}

/**
 * Convert an OpenAI Chat Completions SSE body into Anthropic Messages SSE.
 *
 * The returned stream is deliberately a plain Web ReadableStream so it can be
 * installed through the Anthropic SDK's custom `fetch` hook without depending
 * on Fastify, Express, the OpenAI SDK, or Node stream adapters.
  */
export function transformOpenAIChatCompletionStream(
  body: ReadableStream<Uint8Array>,
  options: StreamOptions,
): ReadableStream<Uint8Array> {
  const state = new OpenAIStreamState(options);
  let pending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller): void {
        pending = concatBytes(pending, chunk);
        let end = findEventEnd(pending);
        while (end !== -1) {
          state.consumeEvent(pending.subarray(0, end), controller);
          pending = pending.slice(end);
          end = findEventEnd(pending);
        }
      },
      flush(controller): void {
        if (pending.length > 0) state.consumeEvent(pending, controller);
        state.finish(controller);
      },
    }),
  );
}

/** Turn a complete Anthropic-shaped message into a valid Messages SSE sequence. */
export function anthropicMessageToSse(
  message: JsonObject,
): ReadableStream<Uint8Array> {
  const events: JsonObject[] = [];
  const content = Array.isArray(message['content']) ? message['content'] : [];
  events.push({
    type: 'message_start',
    message: { ...message, content: [], stop_reason: null, stop_sequence: null },
  });
  content.forEach((block, index) => {
    if (isObject(block) && block['type'] === 'text') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '', citations: null },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: stringValue(block['text']) ?? '' },
      });
    } else if (isObject(block) && block['type'] === 'thinking') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: {
          type: 'thinking_delta',
          thinking: stringValue(block['thinking']) ?? '',
        },
      });
    } else if (isObject(block) && block['type'] === 'tool_use') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { ...block, input: {} },
      });
      events.push({
        type: 'content_block_delta',
        index,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify(block['input'] ?? {}),
        },
      });
    } else {
      events.push({ type: 'content_block_start', index, content_block: block });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({
    type: 'message_delta',
    delta: {
      stop_reason: message['stop_reason'] ?? 'end_turn',
      stop_sequence: message['stop_sequence'] ?? null,
      container: null,
      stop_details: message['stop_details'] ?? null,
    },
    usage: message['usage'] ?? {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
    },
  });
  events.push({ type: 'message_stop' });
  return new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const event of events) enqueueEvent(controller, event);
      controller.close();
    },
  });
}

class OpenAIStreamState {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private readonly options: StreamOptions;
  private messageStarted = false;
  private finished = false;
  private messageId?: string;
  private nextContentIndex = 0;
  private activeBlock?: { kind: 'text' | 'thinking'; index: number };
  private readonly tools = new Map<number, ToolState>();
  private finishReason: AnthropicStopReason = 'end_turn';
  private refusalText = '';
  private refusalEmitted = false;
  private usage?: OpenAIUsage;

  constructor(options: StreamOptions) {
    this.options = options;
  }

  consumeEvent(
    bytes: Uint8Array,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    if (this.finished) return;
    const parsed = parseSseBlock(this.decoder.decode(bytes));
    if (!parsed.data) return;
    if (parsed.data === '[DONE]') {
      this.finish(controller);
      return;
    }

    let chunk: JsonObject;
    try {
      const value: unknown = JSON.parse(parsed.data);
      if (!isObject(value)) throw new TypeError('stream chunk is not an object');
      chunk = value;
    } catch (error) {
      throw new Error(
        `Invalid OpenAI Chat Completions SSE data: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (isObject(chunk['error'])) {
      this.emit(controller, {
        type: 'error',
        error: {
          type: 'api_error',
          message:
            stringValue(chunk['error']['message']) ??
            'OpenAI-compatible upstream returned a streaming error',
        },
      });
      this.finished = true;
      return;
    }

    this.messageId ??= nonEmptyString(chunk['id']);
    if (isObject(chunk['usage'])) this.usage = chunk['usage'] as OpenAIUsage;
    const choices = Array.isArray(chunk['choices']) ? chunk['choices'] : [];
    for (const rawChoice of choices) {
      if (!isObject(rawChoice)) continue;
      const choiceIndex = numberValue(rawChoice['index']);
      if (choiceIndex !== undefined && choiceIndex !== 0) continue;
      const delta = isObject(rawChoice['delta']) ? rawChoice['delta'] : {};
      // Refusal-only streams need their complete explanation in
      // message_start.stop_details because the SDK version A5 currently pins
      // does not merge message_delta.stop_details into its final snapshot.
      // Buffer this rare path until finish; ordinary text/reasoning continues
      // to stream immediately.
      if (!this.messageStarted && shouldBufferBeforeMessageStart(delta)) {
        const refusal = stringValue(delta['refusal']);
        if (refusal) this.refusalText += refusal;
      } else {
        this.ensureMessageStart(controller);
        this.consumeDelta(delta, controller);
      }
      if (rawChoice['finish_reason'] != null) {
        this.finishReason = mapFinishReason(rawChoice['finish_reason']);
      }
    }
  }

  finish(controller: TransformStreamDefaultController<Uint8Array>): void {
    if (this.finished) return;
    this.ensureMessageStart(controller);
    this.emitBufferedRefusal(controller);
    this.closeActiveBlock(controller);
    const tools = [...this.tools.values()].sort(
      (left, right) => left.upstreamIndex - right.upstreamIndex,
    );
    // Validate every completed arguments buffer before emitting any tool_use.
    // Anthropic's incremental parser accepts some truncated JSON prefixes; if
    // we emitted first and validated later, the engine could execute a call
    // whose wire representation never formed valid JSON.
    for (const tool of tools) {
      parseToolArguments(tool.argumentChunks.join(''));
    }
    for (const tool of tools) {
      this.openTool(tool, controller);
      this.emit(controller, {
        type: 'content_block_stop',
        index: tool.contentIndex,
      });
    }
    if (this.refusalText) {
      this.finishReason = 'refusal';
    } else if (this.tools.size > 0 && this.finishReason === 'end_turn') {
      this.finishReason = 'tool_use';
    }

    const usage = anthropicUsage(this.usage);
    this.emit(controller, {
      type: 'message_delta',
      delta: {
        stop_reason: this.finishReason,
        stop_sequence: null,
        container: null,
        stop_details:
          this.finishReason === 'refusal'
            ? {
                type: 'refusal',
                category: null,
                explanation: this.refusalText || null,
              }
            : null,
      },
      usage: {
        input_tokens: usage['input_tokens'],
        output_tokens: usage['output_tokens'],
        cache_creation_input_tokens: usage['cache_creation_input_tokens'],
        cache_read_input_tokens: usage['cache_read_input_tokens'],
        server_tool_use: null,
      },
    });
    this.emit(controller, { type: 'message_stop' });
    this.finished = true;
  }

  private consumeDelta(
    delta: JsonObject,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    const reasoning =
      stringValue(delta['reasoning_content']) ?? stringValue(delta['reasoning']);
    if (reasoning) {
      const index = this.ensureActiveBlock('thinking', controller);
      this.emit(controller, {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: reasoning },
      });
    }

    const content = textDelta(delta['content']);
    if (content) {
      const index = this.ensureActiveBlock('text', controller);
      this.emit(controller, {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: content },
      });
    }

    const refusal = stringValue(delta['refusal']);
    if (refusal) {
      this.refusalText += refusal;
      const index = this.ensureActiveBlock('text', controller);
      this.emit(controller, {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: refusal },
      });
      this.refusalEmitted = true;
    }

    const calls = Array.isArray(delta['tool_calls']) ? delta['tool_calls'] : [];
    for (let position = 0; position < calls.length; position += 1) {
      const raw = calls[position];
      if (!isObject(raw)) continue;
      const upstreamIndex = numberValue(raw['index']) ?? position;
      let tool = this.tools.get(upstreamIndex);
      if (!tool) {
        tool = {
          upstreamIndex,
          id: nonEmptyString(raw['id']),
          name: '',
          argumentChunks: [],
          opened: false,
        };
        this.tools.set(upstreamIndex, tool);
      }
      tool.id ??= nonEmptyString(raw['id']);
      const fn = isObject(raw['function']) ? raw['function'] : {};
      const name = stringValue(fn['name']);
      if (name) tool.name += name;
      const args = stringValue(fn['arguments']);
      if (args) tool.argumentChunks.push(args);
    }
  }

  private ensureActiveBlock(
    kind: 'text' | 'thinking',
    controller: TransformStreamDefaultController<Uint8Array>,
  ): number {
    if (this.activeBlock?.kind === kind) return this.activeBlock.index;
    this.closeActiveBlock(controller);
    const index = this.nextContentIndex++;
    this.activeBlock = { kind, index };
    this.emit(
      controller,
      kind === 'text'
        ? {
            type: 'content_block_start',
            index,
            content_block: { type: 'text', text: '', citations: null },
          }
        : {
            type: 'content_block_start',
            index,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          },
    );
    return index;
  }

  private closeActiveBlock(
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    if (!this.activeBlock) return;
    this.emit(controller, {
      type: 'content_block_stop',
      index: this.activeBlock.index,
    });
    this.activeBlock = undefined;
  }

  private emitBufferedRefusal(
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    if (!this.refusalText || this.refusalEmitted) return;
    const index = this.ensureActiveBlock('text', controller);
    this.emit(controller, {
      type: 'content_block_delta',
      index,
      delta: { type: 'text_delta', text: this.refusalText },
    });
    this.refusalEmitted = true;
  }

  private openTool(
    tool: ToolState,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    if (tool.opened) return;
    this.closeActiveBlock(controller);
    tool.opened = true;
    tool.contentIndex = this.nextContentIndex++;
    this.emit(controller, {
      type: 'content_block_start',
      index: tool.contentIndex,
      content_block: {
        type: 'tool_use',
        id: tool.id ?? `toolu_${tool.upstreamIndex}`,
        name: tool.name || 'tool',
        input: {},
        caller: { type: 'direct' },
      },
    });
    // Replay the original upstream chunk boundaries only after the complete
    // argument buffer has passed validation. This preserves Anthropic
    // `inputJson` delta semantics without exposing a partially parseable,
    // ultimately invalid tool call to the SDK/engine.
    for (const partialJson of tool.argumentChunks) {
      this.emit(controller, {
        type: 'content_block_delta',
        index: tool.contentIndex,
        delta: {
          type: 'input_json_delta',
          partial_json: partialJson,
        },
      });
    }
  }

  private ensureMessageStart(
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    if (this.messageStarted) return;
    this.messageStarted = true;
    this.emit(controller, {
      type: 'message_start',
      message: {
        id:
          this.messageId ??
          this.options.fallbackId ??
          `msg_${crypto.randomUUID().replaceAll('-', '')}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model: this.options.originalModel,
        stop_reason: null,
        stop_sequence: null,
        stop_details: this.refusalText
          ? {
              type: 'refusal',
              category: null,
              explanation: this.refusalText,
            }
          : null,
        container: null,
        usage: anthropicUsage(undefined),
      },
    });
  }

  private emit(
    controller: TransformStreamDefaultController<Uint8Array>,
    event: JsonObject,
  ): void {
    controller.enqueue(
      this.encoder.encode(`event: ${event['type']}\ndata: ${JSON.stringify(event)}\n\n`),
    );
  }
}

function enqueueEvent(
  controller: ReadableStreamDefaultController<Uint8Array>,
  event: JsonObject,
): void {
  controller.enqueue(
    new TextEncoder().encode(
      `event: ${event['type']}\ndata: ${JSON.stringify(event)}\n\n`,
    ),
  );
}

function parseSseBlock(block: string): { event?: string; data?: string } {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r\n|[\r\n]/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    if (field === 'data') data.push(value);
  }
  return {
    ...(event !== undefined ? { event } : {}),
    ...(data.length > 0 ? { data: data.join('\n') } : {}),
  };
}

function findEventEnd(buf: Uint8Array): number {
  const LF = 0x0a;
  const CR = 0x0d;
  for (let i = 0; i < buf.length - 1; i += 1) {
    if (buf[i] === LF && buf[i + 1] === LF) return i + 2;
    if (buf[i] === CR && buf[i + 1] === CR) return i + 2;
    if (
      buf[i] === CR &&
      buf[i + 1] === LF &&
      i + 3 < buf.length &&
      buf[i + 2] === CR &&
      buf[i + 3] === LF
    ) {
      return i + 4;
    }
  }
  return -1;
}

function concatBytes(
  left: Uint8Array<ArrayBufferLike>,
  right: Uint8Array<ArrayBufferLike>,
): Uint8Array<ArrayBufferLike> {
  if (left.length === 0) return right;
  const merged = new Uint8Array(left.length + right.length);
  merged.set(left);
  merged.set(right, left.length);
  return merged;
}

function textDelta(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const text: string[] = [];
  for (const part of value) {
    if (typeof part === 'string') text.push(part);
    else if (isObject(part) && part['type'] === 'text') {
      const value = stringValue(part['text']);
      if (value) text.push(value);
    }
  }
  return text.join('') || undefined;
}

function shouldBufferBeforeMessageStart(delta: JsonObject): boolean {
  // OpenAI streams commonly begin with a role-only delta. Do not let that
  // force an Anthropic message_start before we know whether the response is a
  // refusal: A5's pinned SDK does not merge message_delta.stop_details into the
  // final snapshot, so refusal details must be present on message_start.
  return (
    !textDelta(delta['content'])
    && !stringValue(delta['reasoning_content'])
    && !stringValue(delta['reasoning'])
    && (!Array.isArray(delta['tool_calls']) || delta['tool_calls'].length === 0)
  );
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
