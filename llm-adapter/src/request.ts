import type {
  AnthropicContentBlock,
  AnthropicMessage,
  AnthropicMessagesRequest,
  AnthropicTool,
  JsonObject,
  OpenAIChatCompletionsRequest,
  OpenAIChatMessage,
  OpenAIContentPart,
  OpenAITool,
  OpenAIToolCall,
  RequestConversionOptions,
  UnsupportedContentPolicy,
} from './types.js';

const ANTHROPIC_REQUEST_FIELDS = new Set([
  'model',
  'messages',
  'max_tokens',
  'system',
  'stream',
  'stop_sequences',
  'temperature',
  'top_p',
  'top_k',
  'service_tier',
  'inference_geo',
  'tools',
  'tool_choice',
  'metadata',
  'output_config',
  'thinking',
  'cache_control',
  'container',
  'context_management',
  'anthropic_version',
]);

export class UnsupportedAnthropicContentError extends Error {
  constructor(readonly blockType: string, context: string) {
    super(`Cannot convert Anthropic ${blockType} block in ${context} to OpenAI Chat Completions`);
    this.name = 'UnsupportedAnthropicContentError';
  }
}

/** Convert one Anthropic Messages request into an OpenAI Chat Completions body. */
export function convertAnthropicMessagesRequest(
  request: AnthropicMessagesRequest,
  options: RequestConversionOptions = {},
): OpenAIChatCompletionsRequest {
  assertMessagesRequest(request);
  const unsupported = options.unsupportedContent ?? 'error';
  const model = options.mapModel?.(request.model) ?? request.model;
  const messages: OpenAIChatMessage[] = [];

  const system = systemText(request.system, unsupported);
  if (system) messages.push({ role: 'system', content: system });
  for (const message of request.messages) {
    messages.push(...convertMessage(message, unsupported));
  }

  const result: OpenAIChatCompletionsRequest =
    options.forwardUnknownFields === false
      ? { model, messages }
      : {
          ...unknownTopLevelFields(request),
          model,
          messages,
        };

  const maxTokensField = options.maxTokensField ?? 'max_tokens';
  result[maxTokensField] = request.max_tokens;
  if (request.stream !== undefined) result.stream = request.stream;
  if (request.stream) {
    result.stream_options = {
      ...asObject(result.stream_options),
      include_usage: true,
    };
  }
  if (request.temperature !== undefined) result.temperature = request.temperature;
  if (request.top_p !== undefined) result.top_p = request.top_p;
  if (request.stop_sequences !== undefined) result.stop = request.stop_sequences;
  if (request.metadata?.user_id) result.user = request.metadata.user_id;

  if (request.tools?.length) {
    result.tools = request.tools.map(convertTool);
  }
  if (request.tool_choice) {
    switch (request.tool_choice.type) {
      case 'auto':
        result.tool_choice = 'auto';
        break;
      case 'any':
        result.tool_choice = 'required';
        break;
      case 'none':
        result.tool_choice = 'none';
        break;
      case 'tool':
        result.tool_choice = {
          type: 'function',
          function: { name: request.tool_choice.name },
        };
        break;
    }
    if (request.tool_choice.disable_parallel_tool_use === true) {
      result.parallel_tool_calls = false;
    }
  }

  const format = request.output_config?.format;
  if (format?.type === 'json_schema' && isObject(format.schema)) {
    result.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'response',
        strict: true,
        schema: format.schema,
      },
    };
  }

  return result;
}

function convertMessage(
  message: AnthropicMessage,
  unsupported: UnsupportedContentPolicy,
): OpenAIChatMessage[] {
  if (typeof message.content === 'string') {
    return [{ role: message.role, content: message.content }];
  }
  if (!Array.isArray(message.content)) {
    throw new TypeError('Anthropic message.content must be a string or array');
  }
  return message.role === 'assistant'
    ? [convertAssistantMessage(message.content, unsupported)]
    : convertUserMessage(message.content, unsupported);
}

function convertAssistantMessage(
  blocks: AnthropicContentBlock[],
  unsupported: UnsupportedContentPolicy,
): OpenAIChatMessage {
  const text: string[] = [];
  const toolCalls: OpenAIToolCall[] = [];

  for (const block of blocks) {
    const type = blockType(block);
    if (type === 'text') {
      text.push(String(block['text'] ?? ''));
    } else if (type === 'tool_use') {
      const id = requiredString(block['id'], 'tool_use.id');
      const name = requiredString(block['name'], 'tool_use.name');
      toolCalls.push({
        id,
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(block['input'] ?? {}),
        },
      });
    } else if (type === 'thinking' || type === 'redacted_thinking') {
      // Chat Completions has no portable equivalent. It is safe to omit because
      // the target backend will not require Anthropic thinking signatures.
      continue;
    } else {
      const rendered = handleUnsupported(block, unsupported, 'assistant message');
      if (rendered !== undefined) text.push(rendered);
    }
  }

  return {
    role: 'assistant',
    content: text.length > 0 ? text.join('') : null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

function convertUserMessage(
  blocks: AnthropicContentBlock[],
  unsupported: UnsupportedContentPolicy,
): OpenAIChatMessage[] {
  const messages: OpenAIChatMessage[] = [];
  let parts: OpenAIContentPart[] = [];

  const flushUser = (): void => {
    if (parts.length === 0) return;
    messages.push({
      role: 'user',
      content:
        parts.length === 1 && parts[0]?.type === 'text'
          ? parts[0].text
          : parts,
    });
    parts = [];
  };

  for (const block of blocks) {
    const type = blockType(block);
    if (type === 'text') {
      parts.push({ type: 'text', text: String(block['text'] ?? '') });
      continue;
    }
    if (type === 'image') {
      const source = block['source'];
      if (isObject(source) && source['type'] === 'url' && typeof source['url'] === 'string') {
        parts.push({ type: 'image_url', image_url: { url: source['url'] } });
        continue;
      }
      if (
        isObject(source) &&
        source['type'] === 'base64' &&
        typeof source['media_type'] === 'string' &&
        typeof source['data'] === 'string'
      ) {
        parts.push({
          type: 'image_url',
          image_url: {
            url: `data:${source['media_type']};base64,${source['data']}`,
          },
        });
        continue;
      }
      const rendered = handleUnsupported(block, unsupported, 'user message');
      if (rendered !== undefined) parts.push({ type: 'text', text: rendered });
      continue;
    }
    if (type === 'tool_result') {
      flushUser();
      messages.push({
        role: 'tool',
        tool_call_id: requiredString(block['tool_use_id'], 'tool_result.tool_use_id'),
        content: toolResultText(block['content'], unsupported),
      });
      continue;
    }
    const rendered = handleUnsupported(block, unsupported, 'user message');
    if (rendered !== undefined) parts.push({ type: 'text', text: rendered });
  }
  flushUser();
  return messages;
}

function toolResultText(
  content: unknown,
  unsupported: UnsupportedContentPolicy,
): string {
  if (content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content);

  const text: string[] = [];
  for (const item of content) {
    if (!isObject(item)) {
      text.push(String(item));
      continue;
    }
    if (item['type'] === 'text') {
      text.push(String(item['text'] ?? ''));
      continue;
    }
    const rendered = handleUnsupported(item, unsupported, 'tool result');
    if (rendered !== undefined) text.push(rendered);
  }
  return text.join('');
}

function convertTool(tool: AnthropicTool): OpenAITool {
  if (!isObject(tool.input_schema)) {
    throw new TypeError(`Anthropic tool "${tool.name}" is missing input_schema`);
  }
  return {
    type: 'function',
    function: {
      name: requiredString(tool.name, 'tool.name'),
      ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      parameters: tool.input_schema,
    },
  };
}

function systemText(
  system: AnthropicMessagesRequest['system'],
  unsupported: UnsupportedContentPolicy,
): string | undefined {
  if (system === undefined) return undefined;
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) {
    throw new TypeError('Anthropic system must be a string or text block array');
  }
  const text: string[] = [];
  for (const block of system) {
    if (blockType(block) === 'text') {
      text.push(String(block['text'] ?? ''));
    } else {
      const rendered = handleUnsupported(block, unsupported, 'system prompt');
      if (rendered !== undefined) text.push(rendered);
    }
  }
  return text.join('\n\n');
}

function unknownTopLevelFields(request: AnthropicMessagesRequest): JsonObject {
  const fields: JsonObject = {};
  for (const [key, value] of Object.entries(request)) {
    if (!ANTHROPIC_REQUEST_FIELDS.has(key)) fields[key] = value;
  }
  return fields;
}

function handleUnsupported(
  block: JsonObject,
  policy: UnsupportedContentPolicy,
  context: string,
): string | undefined {
  if (policy === 'omit') return undefined;
  if (policy === 'stringify') return JSON.stringify(block);
  throw new UnsupportedAnthropicContentError(blockType(block), context);
}

function assertMessagesRequest(
  request: AnthropicMessagesRequest,
): asserts request is AnthropicMessagesRequest {
  if (!isObject(request)) throw new TypeError('Anthropic request body must be an object');
  requiredString(request.model, 'model');
  if (!Array.isArray(request.messages)) throw new TypeError('Anthropic messages must be an array');
  if (!Number.isFinite(request.max_tokens)) {
    throw new TypeError('Anthropic max_tokens must be a finite number');
  }
}

function blockType(block: JsonObject): string {
  return typeof block['type'] === 'string' ? block['type'] : 'unknown';
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}
