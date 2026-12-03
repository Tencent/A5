import {
  convertedHeaders,
  convertOpenAIErrorResponse,
  jsonResponse,
  unsupportedCountTokensResponse,
} from './errors.js';
import { convertAnthropicMessagesRequest } from './request.js';
import { convertOpenAIChatCompletionResponse } from './response.js';
import {
  anthropicMessageToSse,
  transformOpenAIChatCompletionStream,
} from './stream.js';
import type {
  AnthropicMessagesRequest,
  OpenAIChatCompletion,
  OpenAIChatFetchAdapterOptions,
} from './types.js';

type FetchInput = Parameters<typeof globalThis.fetch>[0];

/**
 * Build an in-process `fetch` adapter for `new Anthropic({ fetch })`.
 *
 * Calls to `/v1/messages` are sent to an OpenAI-compatible
 * `/v1/chat/completions` endpoint. Responses are converted back to Anthropic
 * JSON or SSE before the official SDK parses them. Other routes pass through,
 * except `/v1/messages/count_tokens`, which returns 501 so callers can use
 * their normal capability fallback.
  */
export function createAnthropicToOpenAIChatFetch(
  options: OpenAIChatFetchAdapterOptions,
): typeof fetch {
  const baseFetch = options.fetch ?? globalThis.fetch;
  if (typeof baseFetch !== 'function') {
    throw new TypeError('A fetch implementation is required');
  }
  const upstreamURL = resolveChatCompletionsURL(
    options.baseURL,
    options.chatCompletionsPath,
  );

  return async (input, init = {}) => {
    const requestURL = inputURL(input);
    const pathname = new URL(requestURL).pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/v1/messages/count_tokens')) {
      return unsupportedCountTokensResponse();
    }
    if (!pathname.endsWith('/v1/messages')) {
      return baseFetch(input, init);
    }

    let anthropic: AnthropicMessagesRequest;
    let openai;
    try {
      anthropic = JSON.parse(
        await bodyText(input, init),
      ) as AnthropicMessagesRequest;
      openai = convertAnthropicMessagesRequest(anthropic, options);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return adapterErrorResponse(
        400,
        `Cannot convert Anthropic request: ${errorMessage(error)}`,
      );
    }
    const originalModel = anthropic.model;
    await options.onRequest?.({
      anthropic,
      openai,
      url: upstreamURL,
    });

    const headers = upstreamHeaders(input, init, options);
    const response = await baseFetch(upstreamURL, {
      ...init,
      method: 'POST',
      headers,
      body: JSON.stringify(openai),
    });

    if (!response.ok) return convertOpenAIErrorResponse(response);

    if (anthropic.stream === true) return convertStreamingResponse(response, originalModel);

    let converted;
    try {
      const payload = (await response.json()) as OpenAIChatCompletion;
      converted = convertOpenAIChatCompletionResponse(payload, {
        originalModel,
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      return adapterErrorResponse(
        502,
        `Cannot convert OpenAI Chat Completions response: ${errorMessage(error)}`,
      );
    }
    const convertedResponse = jsonResponse(converted, {
      status: response.status,
      statusText: response.statusText,
      headers: convertedHeaders(response.headers, 'application/json'),
    });
    const id = typeof converted['id'] === 'string' ? converted['id'] : undefined;
    if (id) convertedResponse.headers.set('request-id', id);
    return convertedResponse;
  };
}

async function convertStreamingResponse(
  response: Response,
  originalModel: string,
): Promise<Response> {
  if (!response.body) {
    return jsonResponse(
      {
        type: 'error',
        error: {
          type: 'api_error',
          message: 'OpenAI-compatible upstream returned an empty streaming body',
        },
      },
      { status: 502 },
    );
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('application/json')) {
    return syntheticSseFromJSON(response, originalModel);
  }

  return new Response(
    transformOpenAIChatCompletionStream(response.body, { originalModel }),
    {
      status: response.status,
      statusText: response.statusText,
      headers: convertedHeaders(
        response.headers,
        'text/event-stream; charset=utf-8',
      ),
    },
  );
}

async function syntheticSseFromJSON(
  response: Response,
  originalModel: string,
): Promise<Response> {
  try {
    const payload = (await response.json()) as OpenAIChatCompletion;
    const converted = convertOpenAIChatCompletionResponse(payload, {
      originalModel,
    });
    return new Response(anthropicMessageToSse(converted), {
      status: response.status,
      statusText: response.statusText,
      headers: convertedHeaders(
        response.headers,
        'text/event-stream; charset=utf-8',
      ),
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    return adapterErrorResponse(
      502,
      `Cannot convert OpenAI Chat Completions streaming response: ${errorMessage(error)}`,
    );
  }
}

function upstreamHeaders(
  input: FetchInput,
  init: RequestInit,
  options: OpenAIChatFetchAdapterOptions,
): Headers {
  const source =
    init.headers ??
    (typeof Request !== 'undefined' && input instanceof Request
      ? input.headers
      : undefined);
  const headers = new Headers(source);
  headers.delete('x-api-key');
  headers.delete('anthropic-version');
  headers.delete('anthropic-beta');
  headers.delete('content-length');
  headers.delete('host');
  headers.delete('authorization');
  for (const [key, value] of new Headers(options.headers)) {
    headers.set(key, value);
  }
  headers.set('content-type', 'application/json');
  const authMode = options.authMode ?? 'bearer';
  if (options.apiKey && authMode === 'bearer') {
    headers.set('authorization', `Bearer ${options.apiKey}`);
  } else if (options.apiKey && authMode === 'api-key') {
    headers.set('x-api-key', options.apiKey);
  }
  return headers;
}

function resolveChatCompletionsURL(
  baseURL: string,
  explicitPath: string | undefined,
): string {
  const base = new URL(baseURL);
  const path = explicitPath ?? '/v1/chat/completions';
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  return base.href;
}

async function bodyText(
  input: FetchInput,
  init: RequestInit,
): Promise<string> {
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === 'string') return init.body;
    if (init.body instanceof URLSearchParams) return init.body.toString();
    if (init.body instanceof ArrayBuffer) {
      return new TextDecoder().decode(init.body);
    }
    if (ArrayBuffer.isView(init.body)) {
      return new TextDecoder().decode(
        new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength),
      );
    }
    return new Response(init.body).text();
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.clone().text();
  }
  return '';
}

function inputURL(input: FetchInput): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function adapterErrorResponse(status: number, message: string): Response {
  return jsonResponse(
    {
      type: 'error',
      error: {
        type: status >= 500 ? 'api_error' : 'invalid_request_error',
        message,
      },
    },
    { status },
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'name' in error
    && (error as { name?: unknown }).name === 'AbortError'
  );
}
