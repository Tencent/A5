import type { JsonObject } from './types.js';

export async function convertOpenAIErrorResponse(
  response: Response,
): Promise<Response> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const error = isObject(body) && isObject(body['error']) ? body['error'] : undefined;
  const message =
    (error && typeof error['message'] === 'string' && error['message']) ||
    text ||
    response.statusText ||
    `Upstream request failed with status ${response.status}`;

  return jsonResponse(
    {
      type: 'error',
      error: {
        type: anthropicErrorType(response.status),
        message,
      },
    },
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  );
}

export function unsupportedCountTokensResponse(): Response {
  return jsonResponse(
    {
      type: 'error',
      error: {
        type: 'not_found_error',
        message:
          'The OpenAI Chat Completions adapter does not provide Anthropic count_tokens',
      },
    },
    { status: 501, statusText: 'Not Implemented' },
  );
}

export function jsonResponse(
  body: unknown,
  init: ResponseInit = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify(body), { ...init, headers });
}

export function convertedHeaders(
  upstream: Headers,
  contentType: string,
): Headers {
  const headers = new Headers(upstream);
  headers.set('content-type', contentType);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('transfer-encoding');
  return headers;
}

function anthropicErrorType(status: number): string {
  switch (status) {
    case 400:
    case 422:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 429:
      return 'rate_limit_error';
    case 529:
      return 'overloaded_error';
    default:
      return status >= 500 ? 'api_error' : 'invalid_request_error';
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
