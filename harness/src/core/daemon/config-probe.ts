import { randomUUID } from 'node:crypto';
import {
  APIError,
  APIConnectionError,
  APIConnectionTimeoutError,
  APIUserAbortError,
} from '@anthropic-ai/sdk';
import type { LLMTool } from '@a5/sdk';
import {
  CONFIG_PROBE_NONCE_DESCRIPTION,
  CONFIG_PROBE_SYSTEM_PROMPT,
  CONFIG_PROBE_TOOL_DESCRIPTION,
  CONFIG_PROBE_TOOL_NAME,
  renderConfigProbeUserPrompt,
} from '../../prompts.js';
import { envPositiveInt } from '../../shared/env.js';
import {
  makeAnthropicClient,
  streamMessage,
} from '../../react/llm/anthropic-client.js';
import type { LlmConfig } from './config.js';

export const DEFAULT_CONFIG_PROBE_TIMEOUT_MS = 30_000;

export type ConfigProbeErrorCode =
  | 'authentication_failed'
  | 'model_not_found'
  | 'transport_failed'
  | 'timeout'
  | 'protocol_incompatible'
  | 'tool_use_unsupported';

export class ConfigProbeError extends Error {
  override readonly name = 'ConfigProbeError';

  constructor(
    public readonly code: ConfigProbeErrorCode,
    message: string,
    public readonly retryable: boolean,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

export function resolveConfigProbeTimeoutMs(): number {
  return (
    envPositiveInt('A5_CONFIG_PROBE_TIMEOUT_MS') ??
    DEFAULT_CONFIG_PROBE_TIMEOUT_MS
  );
}

export async function probeLlmConfig(llm: LlmConfig): Promise<void> {
  const nonce = randomUUID();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), resolveConfigProbeTimeoutMs());
  const tool: LLMTool = {
    name: CONFIG_PROBE_TOOL_NAME,
    description: CONFIG_PROBE_TOOL_DESCRIPTION,
    input_schema: {
      type: 'object',
      properties: {
        nonce: {
          type: 'string',
          description: CONFIG_PROBE_NONCE_DESCRIPTION,
        },
      },
      required: ['nonce'],
      additionalProperties: false,
    },
  };

  try {
    const response = await streamMessage(
      makeAnthropicClient(llm),
      {
        model: llm.model,
        max_tokens: 128,
        system: CONFIG_PROBE_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: renderConfigProbeUserPrompt(nonce),
          },
        ],
        tools: [tool],
        extra: {
          tool_choice: {
            type: 'tool',
            name: CONFIG_PROBE_TOOL_NAME,
          },
          ...(isOfficialDeepSeekAnthropicEndpoint(llm)
            ? {
                // DeepSeek V4 enables high-effort thinking by default. The
                // compatibility probe intentionally has a tiny output budget,
                // so disable thinking for this one forced-tool request rather
                // than letting reasoning consume the budget before tool_use.
                // Caller-specific `extra` wins over llm.extra_body without
                // changing the configuration that is committed.
                thinking: { type: 'disabled' as const },
              }
            : {}),
        },
      },
      {
        abort: abort.signal,
        sessionId: `config-probe:${nonce}`,
      },
    );

    const call = response.content.find(
      (block) =>
        block.type === 'tool_use' &&
        block.name === CONFIG_PROBE_TOOL_NAME,
    ) as Extract<(typeof response.content)[number], { type: 'tool_use' }> | undefined;
    if (!call) {
      throw new ConfigProbeError(
        'tool_use_unsupported',
        'The model did not call the required compatibility test tool.',
        false,
      );
    }
    const input =
      typeof call.input === 'object' &&
      call.input !== null &&
      !Array.isArray(call.input)
        ? call.input as Record<string, unknown>
        : {};
    if (input['nonce'] !== nonce) {
      throw new ConfigProbeError(
        'protocol_incompatible',
        'The model returned an invalid compatibility test tool payload.',
        false,
      );
    }
  } catch (error) {
    if (error instanceof ConfigProbeError) throw error;
    throw classifyProbeError(error, abort.signal.aborted);
  } finally {
    clearTimeout(timer);
  }
}

function isOfficialDeepSeekAnthropicEndpoint(llm: LlmConfig): boolean {
  if (llm.provider !== 'anthropic_compatible') return false;
  if (/^deepseek-v4(?:-|$)/i.test(llm.model.trim())) return true;
  try {
    const endpoint = new URL(llm.endpoint);
    return (
      endpoint.hostname.toLowerCase() === 'api.deepseek.com' &&
      /^\/anthropic(?:\/|$)/i.test(endpoint.pathname)
    );
  } catch {
    return false;
  }
}

function classifyProbeError(
  error: unknown,
  timedOut: boolean,
): ConfigProbeError {
  if (
    timedOut ||
    error instanceof APIConnectionTimeoutError ||
    error instanceof APIUserAbortError
  ) {
    return new ConfigProbeError(
      'timeout',
      'The model compatibility check timed out.',
      true,
      safeProbeCause(error),
    );
  }
  if (error instanceof APIConnectionError) {
    return new ConfigProbeError(
      'transport_failed',
      'A5 could not connect to the configured model endpoint.',
      true,
      safeProbeCause(error),
    );
  }
  if (error instanceof APIError) {
    if (error.status === 401 || error.status === 403) {
      return new ConfigProbeError(
        'authentication_failed',
        'The model endpoint rejected the configured credentials.',
        false,
        safeProbeCause(error),
      );
    }
    if (error.status === 404) {
      return new ConfigProbeError(
        'model_not_found',
        'The configured model or endpoint was not found.',
        false,
        safeProbeCause(error),
      );
    }
    return new ConfigProbeError(
      'protocol_incompatible',
      'The model endpoint returned an incompatible response.',
      error.status === 429 || (error.status ?? 0) >= 500,
      safeProbeCause(error),
    );
  }
  return new ConfigProbeError(
    'protocol_incompatible',
    'The model endpoint did not complete the compatibility check.',
    false,
    safeProbeCause(error),
  );
}

/**
 * Provider SDK errors may embed response bodies or request metadata in their
 * message/stack. Keep the protected diagnostic useful without ever carrying a
 * credential-reflecting body or header into A5's structured logs.
  */
function safeProbeCause(error: unknown): Error {
  let message = 'Model compatibility probe failed.';
  if (error instanceof APIError) {
    message =
      error.status === undefined
        ? 'Model endpoint returned an API error.'
        : `Model endpoint returned HTTP ${error.status}.`;
  } else if (error instanceof APIConnectionTimeoutError) {
    message = 'Model endpoint connection timed out.';
  } else if (error instanceof APIUserAbortError) {
    message = 'Model compatibility probe was aborted.';
  } else if (error instanceof APIConnectionError) {
    message = 'Model endpoint connection failed.';
  }
  const safe = new Error(message);
  safe.name =
    error instanceof Error && error.name
      ? error.name
      : 'ConfigProbeCause';
  return safe;
}
