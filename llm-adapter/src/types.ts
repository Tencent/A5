export type JsonObject = Record<string, unknown>;

export interface AnthropicMessagesRequest extends JsonObject {
  model: string;
  messages: AnthropicMessage[];
  max_tokens: number;
  system?: string | AnthropicTextBlock[];
  stream?: boolean;
  stop_sequences?: string[];
  temperature?: number;
  top_p?: number;
  top_k?: number;
  service_tier?: 'auto' | 'standard_only';
  inference_geo?: string | null;
  tools?: AnthropicTool[];
  tool_choice?: AnthropicToolChoice;
  metadata?: {
    user_id?: string | null;
    [key: string]: unknown;
  };
  output_config?: {
    format?: {
      type?: string;
      schema?: JsonObject;
      [key: string]: unknown;
    } | null;
    [key: string]: unknown;
  };
}

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

export interface AnthropicTextBlock extends JsonObject {
  type: 'text';
  text: string;
}

export interface AnthropicImageBlock extends JsonObject {
  type: 'image';
  source:
    | { type: 'base64'; media_type: string; data: string }
    | { type: 'url'; url: string };
}

export interface AnthropicToolUseBlock extends JsonObject {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

export interface AnthropicToolResultBlock extends JsonObject {
  type: 'tool_result';
  tool_use_id: string;
  content?: string | AnthropicContentBlock[];
  is_error?: boolean;
}

export interface AnthropicThinkingBlock extends JsonObject {
  type: 'thinking';
  thinking: string;
  signature?: string;
}

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingBlock
  | JsonObject;

export interface AnthropicTool extends JsonObject {
  name: string;
  description?: string;
  input_schema: JsonObject;
}

export type AnthropicToolChoice =
  | { type: 'auto' | 'any' | 'none'; disable_parallel_tool_use?: boolean }
  | { type: 'tool'; name: string; disable_parallel_tool_use?: boolean };

export interface OpenAIChatCompletionsRequest extends JsonObject {
  model: string;
  messages: OpenAIChatMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  user?: string;
  tools?: OpenAITool[];
  tool_choice?: 'auto' | 'required' | 'none' | OpenAIToolChoice;
  parallel_tool_calls?: boolean;
  response_format?: JsonObject;
}

export type OpenAIChatMessage =
  | { role: 'system'; content: string }
  | {
      role: 'user';
      content: string | OpenAIContentPart[];
    }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: OpenAIToolCall[];
    }
  | {
      role: 'tool';
      tool_call_id: string;
      content: string;
    };

export type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: JsonObject;
  };
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAIToolChoice {
  type: 'function';
  function: {
    name: string;
  };
}

export interface OpenAIChatCompletion extends JsonObject {
  id?: string;
  model?: string;
  choices?: Array<{
    index?: number;
    message?: {
      role?: string;
      content?: unknown;
      refusal?: unknown;
      reasoning_content?: unknown;
      reasoning?: unknown;
      tool_calls?: unknown;
      [key: string]: unknown;
    };
    finish_reason?: string | null;
    [key: string]: unknown;
  }>;
  usage?: OpenAIUsage;
}

export interface OpenAIUsage extends JsonObject {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    [key: string]: unknown;
  };
}

export type UnsupportedContentPolicy = 'error' | 'omit' | 'stringify';

export interface RequestConversionOptions {
  /**
   * Maps the model name supplied to the Anthropic SDK to the upstream model.
   * The original name is still used in the Anthropic-shaped response.
    */
  mapModel?: (model: string) => string;
  /** OpenAI token-limit field. Defaults to `max_tokens`. */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /** What to do with Anthropic blocks that Chat Completions cannot represent. */
  unsupportedContent?: UnsupportedContentPolicy;
  /**
   * Forward unknown top-level body fields to the OpenAI-compatible endpoint.
   * Defaults to true so framework-specific knobs such as `reasoning_effort`
   * survive the adapter.
    */
  forwardUnknownFields?: boolean;
}

export interface ResponseConversionOptions {
  /** Anthropic model name originally requested by the caller. */
  originalModel: string;
  /** Optional fallback id when the upstream omitted one. */
  fallbackId?: string;
}

export interface OpenAIChatFetchAdapterOptions extends RequestConversionOptions {
  /**
   * OpenAI-compatible service root, such as `https://api.openai.com`.
   * The adapter appends `/v1/chat/completions`.
    */
  baseURL: string;
  apiKey?: string;
  authMode?: 'bearer' | 'api-key' | 'none';
  headers?: ConstructorParameters<typeof Headers>[0];
  /**
   * Explicit path override for non-standard gateways. Defaults to
   * `/v1/chat/completions`.
    */
  chatCompletionsPath?: string;
  fetch?: typeof globalThis.fetch;
  /** Called after conversion and before the upstream fetch. */
  onRequest?: (request: {
    anthropic: AnthropicMessagesRequest;
    openai: OpenAIChatCompletionsRequest;
    url: string;
  }) => void | Promise<void>;
}
