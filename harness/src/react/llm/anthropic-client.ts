// Anthropic Messages API client wrapper.
//
// Thin layer over `@anthropic-ai/sdk`:
//   - constructs a client from A5Config.llm (baseURL + apiKey)
//   - exposes capability-aware `messages.countTokens()` preflight counting
//   - exposes `streamMessage()` that runs one `messages.stream()` call,
//     surfaces events through optional callbacks, and resolves to the final
//     `Message`
//   - `maxRetries: 0` — A5's error handler (Phase 4.4) is the single retry
//     decision point, not the SDK
//
// This file is the only place that imports the Anthropic SDK directly; the
// rest of the engine consumes the public LLM* type aliases from `@a5/sdk`.

import Anthropic, {
  APIError,
  APIUserAbortError,
  APIConnectionError,
  APIConnectionTimeoutError,
} from '@anthropic-ai/sdk';
import { createAnthropicToOpenAIChatFetch } from '@a5/llm-adapter';
import type {
  LLMMessage,
  LLMResponse,
  LLMStreamEvent,
  LLMTool,
  LLMContentBlock,
} from '@a5/sdk';
import { resolveExtraBody, type LlmConfig } from '../../core/daemon/config.js';
import { envPositiveInt } from '../../shared/env.js';
import { hasSseCompat, makeSseCompatFetch } from './sse-compat.js';
import {
  applyRequestCompat,
  hasRequestCompat,
  type RequestCompatOptions,
} from './request-compat.js';

export const DEFAULT_LLM_TIMEOUT_MS = 300_000;

export function resolveLlmTimeoutMs(): number {
  return envPositiveInt('A5_LLM_TIMEOUT_MS') ?? DEFAULT_LLM_TIMEOUT_MS;
}

/**
 * A5's LLM client handle: the Anthropic SDK client plus A5's provider mode and
 * resolved config. `anthropic_compatible` uses the SDK directly (standard
 * `/v1/messages` + SSE); `openai_chat_completions` injects the in-process
 * `@a5/llm-adapter` fetch transport. The extras are attached to the SDK
 * instance so the engine and its callers stay Anthropic-shaped in every mode.
 */
export type A5LlmClient = Anthropic & {
  readonly a5Provider: LlmConfig['provider'];
  readonly a5Cfg: LlmConfig;
};

/**
 * Resolve the request-body repairs for one config.
 *
 * Mirrors the SSE-side resolution in {@link makeAnthropicClient}: an omitted
 * flag stays omitted, so `hasRequestCompat()` is false and the request params
 * are passed through by reference.
 */
function resolveRequestCompat(cfg: LlmConfig): RequestCompatOptions {
  return {
    ...(cfg.compat?.flatten_system_blocks !== undefined
      ? { flattenSystemBlocks: cfg.compat.flatten_system_blocks }
      : {}),
  };
}

/** Reusable client per LlmConfig. Construct once; share across many `streamMessage` calls. */
export function makeAnthropicClient(cfg: LlmConfig): A5LlmClient {
  // Gateway SSE quirk repairs. Every flag defaults off, so a
  // config without `llm.compat` never installs a custom `fetch` and the SDK's
  // own transport stays byte-for-byte the default path.
  const compat = {
    ...(cfg.compat?.duplicate_message_start !== undefined
      ? { duplicateMessageStart: cfg.compat.duplicate_message_start }
      : {}),
  };
  const protocolFetch =
    cfg.provider === 'openai_chat_completions'
      ? createAnthropicToOpenAIChatFetch({
          baseURL: cfg.endpoint,
          apiKey: cfg.api_key,
          authMode: cfg.auth_mode === 'api_key' ? 'api-key' : 'bearer',
          // OpenAI's current Chat Completions contract uses
          // max_completion_tokens; mapping Anthropic max_tokens here keeps the
          // A5 request surface stable while supporting models that reject the
          // deprecated max_tokens field.
          maxTokensField: 'max_completion_tokens',
        })
      : undefined;
  const clientFetch = hasSseCompat(compat)
    ? makeSseCompatFetch(compat, protocolFetch ?? fetch)
    : protocolFetch;
  const client = new Anthropic({
    baseURL: cfg.endpoint,
    ...(cfg.auth_mode === 'bearer'
      ? { apiKey: null, authToken: cfg.api_key }
      : { apiKey: cfg.api_key }),
    timeout: resolveLlmTimeoutMs(),
    ...(clientFetch ? { fetch: clientFetch } : {}),
    // A5 owns retry policy via the session.error hook + handler. The Anthropic
    // SDK default of 2 silent retries would hide errors from our handler and
    // shift retry decisions away from the policy seam.
    maxRetries: 0,
  }) as A5LlmClient;
  return Object.assign(client, { a5Provider: cfg.provider, a5Cfg: cfg });
}

export interface StreamMessageParams {
  model: string;
  /** Anthropic max_tokens; capped by `llm.max_tokens` and remaining context. */
  max_tokens: number;
  /**
   * Assembled system prompt (three-part, no tools). A plain string, or — when
   * prompt caching is applied (see {@link applyPromptCache}) — a one-element
   * text-block array carrying `cache_control`. The Messages API accepts both.
 */
  system?: string | Anthropic.Messages.TextBlockParam[];
  messages: LLMMessage[];
  tools?: LLMTool[];
  /** Pass through any other valid MessageCreateParams field (top_p, temperature, …). */
  extra?: Partial<Anthropic.Messages.MessageCreateParams>;
}

export type CountMessageTokensParams = Pick<
  StreamMessageParams,
  'model' | 'system' | 'messages' | 'tools'
>;

export type CountMessageTokensResult =
  | { status: 'counted'; inputTokens: number }
  | {
      status: 'unavailable';
      reason:
        | 'provider_unsupported'
        | 'capability_cached'
        | 'request_failed';
      error?: unknown;
    }
  | { status: 'cancelled' };

/**
 * How long a transient count failure suppresses further probes of the same
 * endpoint. Long enough to stop a broken gateway from being re-probed once per
 * model call, short enough that a 429 / 5xx blip self-heals within a session.
 */
export const DEFAULT_TOKEN_COUNT_COOLDOWN_MS = 60_000;

export function resolveTokenCountCooldownMs(): number {
  return (
    envPositiveInt('A5_TOKEN_COUNT_COOLDOWN_MS')
    ?? DEFAULT_TOKEN_COUNT_COOLDOWN_MS
  );
}

/**
 * Budget for a `count_tokens` call made on an interactive path (currently the
 * `session/load` context-bar seed). Far below {@link DEFAULT_LLM_TIMEOUT_MS}:
 * the caller has a local fallback, so waiting minutes buys nothing.
 */
export const DEFAULT_INTERACTIVE_TOKEN_COUNT_TIMEOUT_MS = 5_000;

export function resolveInteractiveTokenCountTimeoutMs(): number {
  return (
    envPositiveInt('A5_TOKEN_COUNT_TIMEOUT_MS')
    ?? DEFAULT_INTERACTIVE_TOKEN_COUNT_TIMEOUT_MS
  );
}

/**
 * `count_tokens` availability per endpoint. Keyed by endpoint rather than by
 * client because clients are constructed per turn — a client-scoped cache
 * would re-probe an unsupported gateway on every turn.
 */
type TokenCountCapability =
  | { kind: 'unsupported' }
  | { kind: 'cooldown'; until: number };
const tokenCountCapability = new Map<string, TokenCountCapability>();

/** Statuses that mean "this route does not exist here", not "try again later". */
function isRouteMissingStatus(status: number | undefined): boolean {
  return status === 404 || status === 405 || status === 501;
}

/** Test seam: drop all cached `count_tokens` capability state. */
export function resetTokenCountCapabilityCache(): void {
  tokenCountCapability.clear();
}

/**
 * Count the complete Messages request without inference.
 *
 * Anthropic-compatible gateways are probed lazily and the outcome is cached per
 * endpoint. A missing route (404/405/501) disables counting for the daemon
 * lifetime; any other failure — rate limits, 5xx, connection errors — only
 * starts a {@link DEFAULT_TOKEN_COUNT_COOLDOWN_MS} cooldown, so a transient
 * blip does not silently downgrade the rest of the session to the local
 * estimator. Non-Anthropic providers return `provider_unsupported` without
 * network I/O.
 */
export async function countMessageTokens(
  client: A5LlmClient,
  params: CountMessageTokensParams,
  opts: {
    abort?: AbortSignal;
    timeoutMs?: number;
    /**
     * Whether transient failures update the endpoint-wide cooldown. Missing
     * routes are still cached as unsupported. Short best-effort background
     * probes set this false so their caller-owned timeout cannot put healthy
     * foreground requests into cooldown.
 */
    cacheTransientFailures?: boolean;
  } = {},
): Promise<CountMessageTokensResult> {
  if (client.a5Provider !== 'anthropic_compatible') {
    return { status: 'unavailable', reason: 'provider_unsupported' };
  }
  if (opts.abort?.aborted) {
    return { status: 'cancelled' };
  }

  const endpointKey = client.a5Cfg.endpoint.replace(/\/+$/, '');
  const cached = tokenCountCapability.get(endpointKey);
  if (cached?.kind === 'unsupported') {
    return { status: 'unavailable', reason: 'capability_cached' };
  }
  if (cached?.kind === 'cooldown') {
    if (Date.now() < cached.until) {
      return { status: 'unavailable', reason: 'capability_cached' };
    }
    tokenCountCapability.delete(endpointKey);
  }

  // Same request-body repairs as `streamMessage`: `count_tokens` carries the
  // identical `system` shape, so a gateway that rejects block-shaped `system`
  // rejects it here too — and the fallback would then be a silent
  // downgrade to the local estimator for the rest of the daemon's life.
  const requestCompat = resolveRequestCompat(client.a5Cfg);
  const counted: CountMessageTokensParams = hasRequestCompat(requestCompat)
    ? applyRequestCompat(params, requestCompat)
    : params;

  try {
    const result = await client.messages.countTokens(
      {
        model: counted.model,
        messages:
          counted.messages as Anthropic.Messages.MessageCountTokensParams['messages'],
        ...(counted.system !== undefined ? { system: counted.system } : {}),
        ...(counted.tools && counted.tools.length > 0
          ? {
              tools:
                counted.tools as Anthropic.Messages.MessageCountTokensParams['tools'],
            }
          : {}),
      },
      {
        ...(opts.abort ? { signal: opts.abort } : {}),
        ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
      },
    );
    if (
      !Number.isFinite(result.input_tokens)
      || result.input_tokens < 0
    ) {
      throw new Error(
        `count_tokens returned invalid input_tokens: ${String(result.input_tokens)}`,
      );
    }
    tokenCountCapability.delete(endpointKey);
    return {
      status: 'counted',
      inputTokens: Math.ceil(result.input_tokens),
    };
  } catch (err) {
    if (opts.abort?.aborted || isAnthropicAbortError(err)) {
      return { status: 'cancelled' };
    }
    const routeMissing =
      isAnthropicError(err) && isRouteMissingStatus(err.status);
    if (routeMissing || opts.cacheTransientFailures !== false) {
      tokenCountCapability.set(
        endpointKey,
        routeMissing
          ? { kind: 'unsupported' }
          : {
              kind: 'cooldown',
              until: Date.now() + resolveTokenCountCooldownMs(),
            },
      );
    }
    return { status: 'unavailable', reason: 'request_failed', error: err };
  }
}

export interface PromptCacheOptions {
  /**
   * Message index for BP2. Omit for legacy "last message" behavior. Use null
   * to skip BP2 while still applying BP1 to the system prompt.
 */
  messageBreakpointIndex?: number | null;
}

export interface StreamMessageCallbacks {
  /** Fires once when the underlying HTTP response is open. */
  onConnect?: () => void | Promise<void>;
  /** Each text delta chunk. */
  onText?: (delta: string, snapshot: string) => void | Promise<void>;
  /**
   * Each thinking (extended-thinking) delta chunk. Surfaced separately from
   * `onText` so callers can route it to a different UI lane (e.g. ACP
   * `agent_thought_chunk` vs `agent_message_chunk`). The SDK only emits this
   * when the request enables `thinking`; otherwise it's a no-op subscription.
 */
  onThinking?: (delta: string, snapshot: string) => void | Promise<void>;
  /** Each raw SSE event — for full-fidelity logging if you need it. */
  onEvent?: (
    event: LLMStreamEvent,
    snapshot: LLMResponse,
  ) => void | Promise<void>;
  /** A complete content block (tool_use / text / thinking / …) became available. */
  onContentBlock?: (block: LLMContentBlock) => void | Promise<void>;
}

export interface StreamMessageOptions extends StreamMessageCallbacks {
  /** Plumbed into `client.messages.stream()` and forwarded to `controller.abort()`. */
  abort?: AbortSignal;
  /** Optional A5 session identifier for caller tracing. */
  sessionId?: string;
}

/**
 * Run one Messages API streaming call. Resolves to the final assistant message.
 *
 * Errors are propagated as the SDK's native classes (`APIError`,
 * `APIConnectionError`, etc.); the caller is expected to translate to
 * `A5Error` at the engine boundary (Phase 4.4).
 *
 * `llm.extra_body` is merged here — one seam covering both
 * providers and every `streamMessage` caller. Caller-supplied `params.extra`
 * wins on key collision: it carries request-shape decisions the engine made for
 * this specific call (e.g. `output_config` for structured completion), whereas
 * `extra_body` is a static per-gateway default.
 *
 * `llm.compat` request-body repairs (currently `flatten_system_blocks`) are
 * applied at this same seam, and only to the outgoing params — the caller's
 * object, the session system-prompt snapshot, and `config.json` are untouched.
 */
export async function streamMessage(
  client: A5LlmClient,
  params: StreamMessageParams,
  opts: StreamMessageOptions = {},
): Promise<LLMResponse> {
  const extraBody = resolveExtraBody(client.a5Cfg.extra_body);
  const withExtra: StreamMessageParams = extraBody
    ? { ...params, extra: { ...extraBody, ...(params.extra ?? {}) } }
    : params;
  const requestCompat = resolveRequestCompat(client.a5Cfg);
  const effective: StreamMessageParams = hasRequestCompat(requestCompat)
    ? applyRequestCompat(withExtra, requestCompat)
    : withExtra;

  const stream = client.messages.stream({
    model: effective.model,
    max_tokens: effective.max_tokens,
    ...(effective.system !== undefined ? { system: effective.system } : {}),
    messages: effective.messages,
    ...(effective.tools ? { tools: effective.tools } : {}),
    ...(effective.extra ?? {}),
  });

  if (opts.abort) {
    if (opts.abort.aborted) {
      stream.abort();
      throw new APIUserAbortError();
    }
    const onAbort = (): void => stream.abort();
    opts.abort.addEventListener('abort', onAbort, { once: true });
    // Best-effort cleanup of the listener after the stream terminates. We
    // attach to stream events rather than `finalMessage()` because chaining
    // `.finally()` on that promise creates an orphan rejection path: when the
    // upstream errors (e.g. 502), the unconsumed rejection escapes as an
    // `unhandledRejection` and crashes the daemon. The caller-facing
    // `return stream.finalMessage()` below is the single owner of that promise.
    const cleanup = (): void => {
      opts.abort?.removeEventListener('abort', onAbort);
    };
    stream.on('end', cleanup);
    stream.on('abort', cleanup);
    stream.on('error', cleanup);
  }

  // Anthropic's MessageStream is an EventEmitter: it does not await async
  // listeners. Registering an `async` ACP update callback directly therefore
  // turns a client disconnect into an orphan rejection and trips the daemon's
  // process-level unhandledRejection guard. Track every callback explicitly,
  // abort the model stream on the first callback failure, then propagate that
  // failure through the owned `streamMessage()` promise.
  const pendingCallbacks = new Set<Promise<void>>();
  let callbackFailed = false;
  let callbackError: unknown;
  const track = (callback: () => void | Promise<void>): void => {
    const task = Promise.resolve()
      .then(callback)
      .catch((err: unknown) => {
        if (!callbackFailed) {
          callbackFailed = true;
          callbackError = err;
        }
        try {
          stream.abort();
        } catch {
          /* the stream may already be terminal */
        }
      });
    pendingCallbacks.add(task);
    void task.then(() => pendingCallbacks.delete(task));
  };

  if (opts.onConnect) {
    stream.on('connect', () => track(() => opts.onConnect!()));
  }
  if (opts.onText) {
    stream.on('text', (delta, snapshot) =>
      track(() => opts.onText!(delta, snapshot)));
  }
  if (opts.onThinking) {
    stream.on('thinking', (delta, snapshot) =>
      track(() => opts.onThinking!(delta, snapshot)));
  }
  if (opts.onEvent) {
    stream.on('streamEvent', (event, snapshot) =>
      track(() => opts.onEvent!(event, snapshot)));
  }
  if (opts.onContentBlock) {
    stream.on('contentBlock', (block) => {
      // Tool execution cannot start until finalMessage() resolves. Defer
      // tool_use callbacks to that canonical response instead of trusting the
      // live event stream: some Anthropic-compatible gateways emit only the
      // last contentBlock event in a parallel tool batch even though the final
      // message contains every tool. Replaying the final tool list below keeps
      // the live ACP projection complete, de-duplicated, and in history order.
      if (block.type === 'tool_use') return;
      track(() => opts.onContentBlock!(block));
    });
  }

  let response: LLMResponse | undefined;
  let streamError: unknown;
  try {
    response = await stream.finalMessage();
  } catch (err) {
    streamError = err;
  }
  await Promise.all([...pendingCallbacks]);
  if (callbackFailed) throw callbackError;
  if (streamError !== undefined) throw streamError;
  if (!response) throw new Error('Anthropic stream ended without a final message');
  if (opts.onContentBlock) {
    for (const block of response.content) {
      if (block.type === 'tool_use') await opts.onContentBlock(block);
    }
  }
  return response;
}

/** Fresh ephemeral `cache_control` marker (5-min TTL). One object per call to
 * avoid sharing a reference across breakpoints. */
function ephemeral(): Anthropic.Messages.CacheControlEphemeral {
  return { type: 'ephemeral' };
}

/**
 * Return a shallow-rebuilt copy of `params` carrying two ephemeral prompt-cache
 * breakpoints. Pure — never mutates the input (its `messages`
 * array is reused across the engine loop); only the last message is cloned.
 *
 *   BP1 — system: the string prompt becomes a single text block with
 *     `cache_control`. Messages API render order is tools → system, so this one
 *     breakpoint caches the whole stable tools + system prefix. Relies on the
 *     per-session system snapshot being byte-stable.
 *   BP2 — conversation: the last content block of the last message carries
 *     `cache_control`, so the growing conversation prefix is cached incrementally.
 *
 * A breakpoint is skipped when it can't apply: an empty system prompt, an empty
 * message list / empty content, or a trailing block that can't carry
 * `cache_control` (`thinking` / `redacted_thinking`).
 */
export function applyPromptCache(
  params: StreamMessageParams,
  opts: PromptCacheOptions = {},
): StreamMessageParams {
  const next: StreamMessageParams = { ...params };

  // BP1 — system. Only when a non-empty string prompt is present (an already
  // block-shaped system is left as-is).
  if (typeof params.system === 'string' && params.system.length > 0) {
    next.system = [
      { type: 'text', text: params.system, cache_control: ephemeral() },
    ];
  }

  // BP2 — last content block of the selected message. Legacy callers omit the
  // option and still get the final message; cache-aware background tasks pass a
  // foreground boundary so their one-off task instruction is not cached.
  const { messages } = params;
  const selectedIdx = opts.messageBreakpointIndex === undefined
    ? messages.length - 1
    : opts.messageBreakpointIndex;
  if (
    selectedIdx !== null &&
    Number.isInteger(selectedIdx) &&
    selectedIdx >= 0 &&
    selectedIdx < messages.length
  ) {
    const selected = messages[selectedIdx];
    if (selected !== undefined) {
      const cached = cacheLastBlock(selected);
      if (cached !== selected) {
        next.messages = messages.slice();
        next.messages[selectedIdx] = cached;
      }
    }
  }

  return next;
}

/**
 * Return a copy of `msg` with `cache_control` on its last content block, or the
 * original `msg` unchanged when no breakpoint can be placed (empty content, or
 * a trailing block that can't be cached).
 */
function cacheLastBlock(msg: LLMMessage): LLMMessage {
  const { content } = msg;
  if (typeof content === 'string') {
    if (content.length === 0) return msg;
    return {
      ...msg,
      content: [{ type: 'text', text: content, cache_control: ephemeral() }],
    };
  }
  if (content.length === 0) return msg;
  const lastIdx = content.length - 1;
  const block = content[lastIdx];
  if (block === undefined) return msg;
  // `thinking` / `redacted_thinking` blocks reject `cache_control`.
  if (block.type === 'thinking' || block.type === 'redacted_thinking') {
    return msg;
  }
  const nextContent = content.slice();
  // Safe widening cast: we only add `cache_control` (optional on every cacheable
  // block); TS can't preserve each union member's required props through a
  // spread, so it collapses the result type. Runtime shape is unchanged.
  nextContent[lastIdx] = {
    ...block,
    cache_control: ephemeral(),
  } as Anthropic.Messages.ContentBlockParam;
  return { ...msg, content: nextContent };
}

/** Type guard for SDK errors so callers can route to `model.*` A5Error codes. */
export function isAnthropicError(err: unknown): err is APIError {
  return err instanceof APIError;
}

export function isAnthropicAbortError(err: unknown): err is APIUserAbortError {
  return err instanceof APIUserAbortError;
}

/** 连接级错误（无 HTTP 响应）：DNS/ECONNRESET/ECONNREFUSED 等。可重试。 */
export function isAnthropicConnectionError(err: unknown): err is APIConnectionError {
  return err instanceof APIConnectionError;
}

/** 连接超时（APIConnectionTimeoutError ⊂ APIConnectionError）。可重试。 */
export function isAnthropicTimeoutError(err: unknown): err is APIConnectionTimeoutError {
  return err instanceof APIConnectionTimeoutError;
}
