import { APIUserAbortError } from '@anthropic-ai/sdk';
import {
  A5ErrorCode,
  type A5Error,
  type LLMMessage,
} from '@a5/sdk';
import type { HarnessServices } from '../../core/services.js';
import { resolveRetryConfig } from '../../core/daemon/config.js';
import { handleError } from '../error/handler.js';
import { anthropicErrorToA5 } from '../engine.js';
import { makeAnthropicClient, streamMessage } from './anthropic-client.js';

// Capability memory is process-local on purpose: retry native support after a
// daemon restart/config change, but do not pay one opaque gateway failure on
// every semantic batch during the same daemon lifetime.
const nativeSchemaUnsupported = new Set<string>();

export interface StructuredCompletionInput {
  workspaceId: string;
  messages: LLMMessage[];
  schemaName: string;
  outputSchema: Record<string, unknown>;
  maxOutputTokens: number;
  deadlineMs: number;
  traceId: string;
}

export async function completeStructuredModel(
  services: HarnessServices,
  input: StructuredCompletionInput,
): Promise<{
  finalText: string;
  stopReason: string | null;
  usage?: { input_tokens: number; output_tokens: number };
}> {
  const llm = services.config?.llm;
  if (!llm) throw {
    code: A5ErrorCode.HARNESS_INTERNAL,
    source: 'harness',
    retryable: false,
    message: 'no llm config; cannot complete semantic model request',
  } satisfies A5Error;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), input.deadlineMs);
  const client = makeAnthropicClient(llm);
  const retry = resolveRetryConfig(llm.retry);
  let attempt = 0;
  const capabilityKey = `${llm.provider}\n${llm.endpoint}\n${llm.model}`;
  let enforceNativeSchema = !nativeSchemaUnsupported.has(capabilityKey);
  try {
    while (true) {
      try {
        const response = await streamMessage(client, {
          model: llm.model,
          max_tokens: input.maxOutputTokens,
          messages: input.messages,
          ...(enforceNativeSchema ? {
            extra: {
              output_config: {
                format: { type: 'json_schema', schema: input.outputSchema },
              },
            },
          } : {}),
          // Deliberately omit tools: this is a single model completion, not a
          // ReAct session. Natural-language "do not use tools" is not a safety
          // or latency boundary.
        }, {
          abort: abort.signal,
          sessionId: `semantic:${input.schemaName}:${input.traceId}`,
        });
        const finalText = response.content
          .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
          .map((block) => block.text)
          .join('');
        return {
          finalText,
          stopReason: response.stop_reason,
          usage: {
            input_tokens: response.usage.input_tokens,
            output_tokens: response.usage.output_tokens,
          },
        };
      } catch (error) {
        if (error instanceof APIUserAbortError || abort.signal.aborted) {
          throw {
            code: A5ErrorCode.MODEL_INVALID_RESPONSE,
            source: 'model',
            retryable: true,
            message: `structured model request timed out after ${input.deadlineMs} ms`,
            details: { transport: 'timeout', schema_name: input.schemaName },
          } satisfies A5Error;
        }
        if (enforceNativeSchema && isUnsupportedStructuredOutput(error)) {
          // Some Anthropic-compatible gateways lag the upstream API. Preserve
          // availability and let the plugin's parser + one repair pass enforce
          // the same contract rather than failing every semantic request.
          enforceNativeSchema = false;
          nativeSchemaUnsupported.add(capabilityKey);
          await services.pickLog(input.workspaceId).then((log) => log.write({
              level: 'warn',
              source: 'react',
              event: 'semantic.structured_output.unsupported',
              message: 'provider rejected native JSON Schema; falling back to validated text output',
              fields: { schema_name: input.schemaName },
            })).catch(() => { /* Logging must not block the compatibility fallback. */ });
          continue;
        }
        attempt += 1;
        const converted = anthropicErrorToA5(error);
        const disposition = await handleError({
          workspaceId: input.workspaceId,
          sessionId: `semantic:${input.schemaName}`,
          turnId: input.traceId,
          err: converted,
          hookBus: services.hookBus,
          attempt,
          retryConfig: retry,
        });
        if (disposition.kind === 'fallback') {
          return { finalText: disposition.message, stopReason: 'error' };
        }
        if (disposition.kind === 'escalate') throw disposition.error;
        await waitForRetry(disposition.delayMs, abort.signal);
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

export function isUnsupportedStructuredOutput(error: unknown): boolean {
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const statusFromMessage = message.match(/^\s*(\d{3})\b/)?.[1];
  const effectiveStatus = typeof status === 'number' && Number.isFinite(status)
    ? status
    : Number(statusFromMessage);
  // Some compatibility gateways replace an upstream 400 body with a generic
  // 502 wrapper. On a request carrying output_config, the safe compatibility
  // action is to retry without native schema; the plugin still parses, repairs
  // once, and validates locally.
  if (effectiveStatus === 502 && /upstream error 400/i.test(message)) {
    return true;
  }
  if (Number.isFinite(effectiveStatus) && ![400, 404, 422].includes(effectiveStatus)) return false;
  return /(?:output_config|json_schema|structured output).*(?:unsupported|unknown|unrecognized|extra|not permitted|not allowed)/i.test(message) ||
    /(?:unsupported|unknown|unrecognized|extra|not permitted|not allowed).*(?:output_config|json_schema|structured output)/i.test(message);
}

async function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
