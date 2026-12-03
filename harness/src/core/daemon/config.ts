// User config loader.
//
// File: `$XDG_CONFIG_HOME/a5/config.json` (fallback `~/.a5/config.json`).
// Permissions: file MUST be 0o600 since it carries an API key.
//
// The ReAct engine consumes `llm.*` to build per-client LLM transports.

import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { xdgConfigA5, legacyA5 } from './xdg.js';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import chokidar from 'chokidar';

export const CONFIG_FILENAME = 'config.json';

export interface ResolvedDiffEngineConfig {
  summary_cooldown_ms: number;
}

export const DEFAULT_DIFF_ENGINE_CONFIG: ResolvedDiffEngineConfig = {
  summary_cooldown_ms: 60_000,
};

/**
 * Sentinel string written into the template `api_key` field on first-run.
 * Bootstrap readiness checks for this exact value. Keep the constant and the
 * template in lock-step — anything matching this is treated as unconfigured.
 */
export const PLACEHOLDER_API_KEY = '<fill-me-in>';
export const DEFAULT_LLM_PROVIDER = 'anthropic_compatible' as const;
export const DEFAULT_LLM_ENDPOINT = 'https://api.anthropic.com';
export const DEFAULT_LLM_MODEL = 'claude-sonnet-4-5';
/**
 * Auth header a *newly created* configuration should use. This is deliberately
 * NOT the fallback for an omitted `llm.auth_mode` — see
 * {@link LlmConfig.auth_mode} for why that stays provider-derived.
 */
export const DEFAULT_LLM_AUTH_MODE = 'bearer' as const;

export interface A5Config {
  llm?: LlmConfig;
  plugins?: PluginsConfig;
  autonomous?: AutonomousConfig;
  /** Core Proposal Engine interruption policy. */
  proposal?: ProposalConfig;
  /** Jina credentials for `web_search` / `web_fetch` builtin tools. */
  jina?: JinaConfig;
  /**
   * Provider selection for the `web_search` builtin.
   * Jina remains top-level because its key is shared with `web_fetch`.
 */
  web_search?: WebSearchConfig;
  /** Diff Engine plugin tuning knobs. Defaults are applied when omitted. */
  diff_engine?: DiffEngineConfig;
  /** Context-management pipeline tuning knobs. Defaults applied when omitted. */
  context?: ContextConfig;
  /**
   * Fetch-then-Digest tuning for `web_fetch`.
   * Model-agnostic; defaults are applied when omitted. Set `enabled:false` to
   * return full content — the tool-result archive does NOT cover fetch tools
   * so an oversized body enters the conversation whole.
 */
  fetch_digest?: FetchDigestConfig;
}

export type ValidA5Config = A5Config & { llm: LlmConfig };

export type ConfigReadiness =
  | { state: 'missing' }
  | { state: 'placeholder'; path: string; revision: string }
  | {
      state: 'invalid';
      path: string;
      code: 'invalid_json' | 'invalid_schema' | 'invalid_permissions';
      public_message: string;
      revision?: string;
    }
  | {
      state: 'valid';
      path: string;
      revision: string;
      config: ValidA5Config;
    };

export type ProposalCadence = 'frequent' | 'balanced' | 'low_interruption';

export interface ProposalConfig {
  /** User-global preference; each workspace maintains independent activity. */
  cadence?: ProposalCadence;
}

export function validateProposalConfig(raw: unknown): void {
  if (!isJsonObject(raw)) return;
  const proposal = raw['proposal'];
  if (proposal === undefined) return;
  if (!isJsonObject(proposal)) {
    throw new Error('proposal must be a JSON object when configured');
  }
  const cadence = proposal['cadence'];
  if (
    cadence !== undefined &&
    cadence !== 'frequent' &&
    cadence !== 'balanced' &&
    cadence !== 'low_interruption'
  ) {
    throw new Error(
      'proposal.cadence must be "frequent", "balanced", or "low_interruption" when configured',
    );
  }
}

export function proposalCadence(cfg: A5Config | null): ProposalCadence {
  const value = cfg?.proposal?.cadence;
  return value === 'frequent' || value === 'low_interruption' || value === 'balanced'
    ? value
    : 'balanced';
}

/**
 * Startup is fail-soft for the optional Proposal cadence: preserve the rest
 * of a valid config, use the documented balanced default, and surface a
 * diagnostic. Mutation and hot-reload paths remain strict.
 */
export function proposalConfigAtStartup(
  raw: unknown,
  reportDiagnostic: (message: string) => void = (message) => console.warn(message),
): A5Config {
  try {
    validateProposalConfig(raw);
    return raw as A5Config;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reportDiagnostic(`[a5 config] ${message}; using proposal.cadence="balanced"`);
    if (!isJsonObject(raw)) return { proposal: { cadence: 'balanced' } };
    return {
      ...raw,
      proposal: { cadence: 'balanced' },
    } as A5Config;
  }
}

export interface PluginsConfig {
  /** Bare package names, built-in plugin names, or absolute file URLs. */
  active?: string[];
}

export interface AutonomousConfig {
  /** Future global autonomous concurrency cap. */
  max_concurrent?: number;
  /** Stagger daemon startup restore to avoid fullscan/fork/plugin-load spikes. */
  restore_stagger_ms?: number;
}

export interface LlmConfig {
  /**
   * Provider / wire-protocol selector.
   *   - `anthropic_compatible`: standard Anthropic Messages API
   *     (`POST /v1/messages` + SSE); covers the Claude API and drop-in proxies.
   *   - `openai_chat_completions`: OpenAI-compatible
   *     (`POST /v1/chat/completions` + SSE), adapted in-process while callers
   *     continue to use the Anthropic SDK.
 */
  provider:
    | 'anthropic_compatible'
    | 'openai_chat_completions';
  /**
   * Provider service root URL, without the protocol route. The Anthropic SDK
   * appends `/v1/messages`; the OpenAI adapter appends `/v1/chat/completions`.
 */
  endpoint: string;
  /** Secret. Never log; redact when printing. */
  api_key: string;
  /**
   * Auth header for compatible gateways.
   *
   * Newly created configurations default to {@link DEFAULT_LLM_AUTH_MODE}
   * (`bearer`) because most compatible gateways accept a Bearer token. Official
   * `api.anthropic.com` accepts `Authorization: Bearer <api key>` too — it is
   * the primary documented header there, with `x-api-key` kept as a supported
   * legacy fallback — so `bearer` is a safe default for both. Select `api_key`
   * for gateways that only accept the `x-api-key` header.
   *
   * When the field is **omitted**, the effective header stays provider-derived
   * for backward compatibility: `x-api-key` on the Anthropic SDK path
   * (`react/llm/anthropic-client.ts`) and `Bearer` on the OpenAI adapter path
   * (`llm-adapter/src/fetch.ts`). That fallback is preserved because a gateway
   * behind an `anthropic_compatible` endpoint may accept only `x-api-key`, so
   * silently switching an existing install's header could break it.
 */
  auth_mode?: 'api_key' | 'bearer';
  /** Default model id; can be overridden per-session. */
  model: string;
  /**
   * 每轮模型调用的输出 token 上限（Anthropic `max_tokens`，）。
   * 实际请求值还会按 `context_budget_tokens - estimated_input - safety_margin`
   * 动态收缩，保证 input + output 不越过配置的模型窗口。省略则用
   * {@link DEFAULT_MAX_TOKENS}。
 */
  max_tokens?: number;
  /**
   * Anthropic prompt caching（ephemeral `cache_control`，）。
   * 省略 / `true` = 启用（默认）；`false` = 关闭。默认开箱即用；接不支持
   * `cache_control` 字段的 anthropic-compatible 代理时设 `false` 关闭。
 */
  prompt_cache?: boolean;
  /**
   * 模型上下文窗口总长（input+output 合计可用 token）。一处定义、两处消费：
   *   1. GUI `context: N%` 状态栏的分母（"满"的口径）；
   *   2. 派生 Summary Compact 的硬阈值 = `context_budget_tokens
   *      - min(20_000, max_tokens) - 10_000`（见 {@link deriveCompactHardThreshold}，）。
   * 接 anthropic-compatible 代理时真实窗口由后端模型决定，故允许自定义；省略则用
   * {@link DEFAULT_CONTEXT_BUDGET_TOKENS}。与 {@link max_tokens}（输出上限）共用这一窗口。
 */
  context_budget_tokens?: number;
  /** API transport 重试预算。省略则用 DEFAULT_RETRY_CONFIG。 */
  retry?: Partial<RetryConfig>;
  /**
   * 逃生舱：原样透传给每次模型请求 body 的额外字段。
   *
   * 用于 anthropic-compatible 网关自定义的非标准参数（例如
   * `reasoning_effort`）。**值不做校验**——A5 不认识这些字段的语义，网关自己
   * 报 400 比 A5 猜一套白名单更诚实。请求结构字段（见
   * {@link RESERVED_EXTRA_BODY_KEYS}）不允许经此覆盖：那是 A5 自己的契约，
   * 让它可被覆盖等于把 engine 的不变式交给 config。
   *
   * 省略 / 空对象 = 完全不注入该键，请求体逐字节不变。
 */
  extra_body?: Record<string, unknown>;
  /**
   * 网关协议 quirk 的定向修复。**全部默认关闭**，
   * 只在确诊某网关违反 Anthropic 契约时逐项开启；官方 Claude API 与行为
   * 正确的代理不应设置任何一项。实现见 `react/llm/sse-compat.ts`（SSE 侧）
   * 与 `react/llm/request-compat.ts`（请求体侧）。
 */
  compat?: LlmCompatConfig;
}

/**
 * Opt-in 协议修复开关。
 *
 * 每一项都对应一个已确诊的真实网关缺陷，且都必须显式开启：默认路径下
 * A5 连 `fetch` 都不包装、请求体也逐字节不变，行为与未引入本机制时完全一致。
 */
export interface LlmCompatConfig {
  /**
   * 丢弃首个之后重复的 `message_start` SSE 事件。
   *
   * 症状：网关把 `message_start` 发两次，官方 SDK 的累加器在第二次抛
   * `Unexpected event order, got message_start before receiving "message_stop"`，
   * 整轮以不可重试的 `model.invalid_response` 失败。
 */
  duplicate_message_start?: boolean;
  /**
   * 把 block 数组形态的 `system` 压平成单个字符串（`\n\n` 连接各 text block）。
   *
   * 症状：网关把 `system` 硬绑成 string，收到 Anthropic 官方同样合法的
   * `TextBlockParam[]` 时直接 400，例如
   * `cannot unmarshal array into Go struct field MessagesRequest.system of type string`。
   * 由于 prompt caching 的 BP1 会把 system 字符串包成带 `cache_control` 的
   * 单 text block（见 `applyPromptCache`），这类网关在**默认配置下每一轮都失败**。
   *
   * 只在发请求前动态改写，不落盘、不改 session 快照。压平会丢掉 block 上的
   * `cache_control`，故该网关上 system 前缀缓存自然失效——但它本来就收不下
   * 这个字段。
 */
  flatten_system_blocks?: boolean;
}

/**
 * 每一个 `llm.compat` flag 的键名，用于加载期逐项校验。
 *
 * 类型标注刻意写成 `readonly (keyof LlmCompatConfig)[]`：新增一个 flag 却忘了
 * 登记在此，校验就会静默放过任意类型的值——把它绑到接口上，让漏登记至少在
 * 改名 / 删字段时被编译器抓住。
 */
export const LLM_COMPAT_FLAGS: readonly (keyof LlmCompatConfig)[] = [
  'duplicate_message_start',
  'flatten_system_blocks',
];

export const LLM_PROVIDERS: readonly LlmConfig['provider'][] = [
  'anthropic_compatible',
  'openai_chat_completions',
];

/**
 * 不允许经 `llm.extra_body` 覆盖的请求结构字段。
 *
 * 这些字段由 engine 拥有：`model` / `max_tokens` 来自已解析的配置，
 * `messages` / `system` / `tools` 是组装好的上下文与工具契约，`stream` 由
 * 调用路径决定。允许 config 覆盖它们会让 prompt caching、context pipeline
 * 与 tool 派发的不变式全部失去意义。
 */
export const RESERVED_EXTRA_BODY_KEYS: readonly string[] = [
  'model',
  'messages',
  'tools',
  'system',
  'max_tokens',
  'stream',
];

/**
 * Strict validation for the LLM transport selector and opt-in gateway escape
 * hatches.
 *
 * This lives beside {@link loadConfig} so daemon startup, GUI onboarding, and
 * Settings all use the same validation boundary.
 *
 * The parameter is `unknown` because it runs directly on parsed JSON before the
 * result is trusted as {@link A5Config}. It deliberately validates only the
 * provider enum and these two escape hatches; the rest of the historical config
 * schema keeps its existing resolver behavior.
 */
export function validateGatewayCompatConfig(raw: unknown): void {
  if (!isJsonObject(raw)) return;
  const llm = raw['llm'];
  if (!isJsonObject(llm)) return;
  const provider = llm['provider'];
  if (
    provider !== undefined
    && (
      typeof provider !== 'string'
      || !LLM_PROVIDERS.includes(provider as LlmConfig['provider'])
    )
  ) {
    throw new Error(
      `llm.provider must be one of: ${LLM_PROVIDERS.join(', ')}`,
    );
  }

  const extraBody = llm['extra_body'];
  if (extraBody !== undefined) {
    if (!isJsonObject(extraBody)) {
      throw new Error('llm.extra_body must be a JSON object when configured');
    }
    // Hard-reject rather than silently strip: a user who wrote `max_tokens`
    // here expects it to take effect, and a config that quietly does something
    // else is worse than one that refuses to load.
    for (const key of Object.keys(extraBody)) {
      if (RESERVED_EXTRA_BODY_KEYS.includes(key)) {
        throw new Error(
          `llm.extra_body must not override the request field "${key}" ` +
            `(reserved: ${RESERVED_EXTRA_BODY_KEYS.join(', ')})`,
        );
      }
    }
  }

  const compat = llm['compat'];
  if (compat !== undefined) {
    if (!isJsonObject(compat)) {
      throw new Error('llm.compat must be a JSON object when configured');
    }
    for (const flag of LLM_COMPAT_FLAGS) {
      const value = compat[flag];
      if (value !== undefined && typeof value !== 'boolean') {
        throw new Error(
          `llm.compat.${flag} must be a boolean when configured`,
        );
      }
    }
  }
}

/**
 * 解析 `llm.extra_body`：保留可透传字段，静默剔除保留字段。
 *
 * 返回 `undefined` 表示「无可透传字段」，调用方据此**完全不注入**该键——
 * 这样默认配置下请求体与未引入本机制时逐字节相同。
 *
 * 保留字段在此处剔除属 defense-in-depth：`loadConfig()` 与 GUI mutation 已通过
 * {@link validateGatewayCompatConfig} 硬拒，但程序内直接构造 `LlmConfig` 的调用方
 * 仍可能绕过文件加载路径，故请求组装前再挡一道。
 */
export function resolveExtraBody(
  raw: unknown,
): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_EXTRA_BODY_KEYS.includes(key)) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface RetryConfig {
  /** 单次 API 调用的总尝试次数（含首次）。耗尽后 escalate。 */
  max_attempts: number;
  /** 指数退避基数（毫秒）。 */
  base_ms: number;
  /** 单次退避上限（毫秒）。 */
  cap_ms: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  max_attempts: 5,
  base_ms: 1000,
  cap_ms: 16000,
};

export function resolveRetryConfig(raw: Partial<RetryConfig> | undefined): RetryConfig {
  return {
    max_attempts: positiveInt(raw?.max_attempts, DEFAULT_RETRY_CONFIG.max_attempts),
    base_ms: positiveInt(raw?.base_ms, DEFAULT_RETRY_CONFIG.base_ms),
    cap_ms: positiveInt(raw?.cap_ms, DEFAULT_RETRY_CONFIG.cap_ms),
  };
}

/** 每轮模型调用输出 token 上限的默认值。64K,留足写大文件的余量。 */
export const DEFAULT_MAX_TOKENS = 65536;

/** 解析 `llm.max_tokens`:正整数则采用,否则回落 {@link DEFAULT_MAX_TOKENS}。 */
export function resolveMaxTokens(raw: number | undefined): number {
  return positiveInt(raw, DEFAULT_MAX_TOKENS);
}

/**
 * 模型上下文窗口默认值。200K 对齐 Claude 系默认窗口；input 端预算 + 输出端
 * {@link DEFAULT_MAX_TOKENS} 共用同一 window。同时作为 GUI `context: N%` 分母与
 * Summary Compact 硬阈值的派生源；接 anthropic-compatible 代理 /
 * 大 window 模型时可经 `llm.context_budget_tokens` 上调。
 */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 200_000;

/** 解析 `llm.context_budget_tokens`:正整数则采用,否则回落 {@link DEFAULT_CONTEXT_BUDGET_TOKENS}。 */
export function resolveContextBudgetTokens(raw: number | undefined): number {
  return positiveInt(raw, DEFAULT_CONTEXT_BUDGET_TOKENS);
}

/**
 * Context-management pipeline 调参。两个字段都可省略：
 * `hard` 省略则由 {@link deriveCompactHardThreshold} 从窗口派生，`keep_tail_units`
 * 省略则用 {@link DEFAULT_KEEP_TAIL_UNITS}。
 */
export interface ContextConfig {
  /** Summary Compact 的完整请求 input 预警线；可收紧，不能放宽派生的请求安全线。 */
  hard?: number;
  /** Compact 保留的原始尾部原子单元数。省略 → {@link DEFAULT_KEEP_TAIL_UNITS}。 */
  keep_tail_units?: number;
}

/** 解析后的 Compact 预算。所有字段必有值。 */
export interface ContextBudget {
  /** 触发 Compact 的完整请求 input 硬阈值（inputTokens ≥ hard 即压缩）。 */
  hard: number;
  /** Compact 产物保留的原始尾部原子单元数。 */
  keep_tail_units: number;
  /** 仅当 `config.context.hard` 被派生安全线收窄时出现，供调用方 warn 一次。 */
  hard_clamped?: { requested: number; applied: number };
}

/** Compact 保留的尾部原子单元数默认值（需真实长 session 校准）。 */
export const DEFAULT_KEEP_TAIL_UNITS = 8;

/** 为本轮输出预留的最大 token 空间（，`min(20_000, max_tokens)` 的上限）。 */
export const COMPACT_OUTPUT_RESERVE_CAP = 20_000;

/** 本地 token 估算误差 + provider 边界差异的安全余量。 */
export const COMPACT_SAFETY_MARGIN = 10_000;

/**
 * provider 已精确计数时的安全余量。input 已是权威值，只需覆盖计数请求与真实
 * 请求之间的细微差异（`applyPromptCache` 追加的 `cache_control` 元数据等），
 * 无需为本地启发式误差买单，否则白白让出上万 token 的输出空间。
 */
export const COUNTED_SAFETY_MARGIN = 1_000;

/**
 * 派生 Compact 硬阈值：
 *   hard = context_budget_tokens - min(20_000, max_tokens) - 10_000
 * `hard` 直接与完整 system + tools + messages 请求的 provider count 比较；
 * provider 无法在线计数时才使用本地启发式估算完整请求。
 * `min(20_000, max_tokens)` 给本轮输出留空间但最多 20k；额外 10k 是估算安全余量。
 * 结果 clamp 到正整数（窗口过小则回落 1，避免负阈值导致每轮都压缩）。
 * 默认 200_000 / 65_536 计算 → 170_000。
 */
export function deriveCompactHardThreshold(
  contextBudgetTokens: number,
  maxTokens: number,
): number {
  const reserve = Math.min(COMPACT_OUTPUT_RESERVE_CAP, maxTokens);
  const hard = contextBudgetTokens - reserve - COMPACT_SAFETY_MARGIN;
  return hard >= 1 ? Math.floor(hard) : 1;
}

/**
 * Derive the `max_tokens` sent on one request. `llm.max_tokens` is an upper
 * bound, not a fixed reservation: large prompts receive only the completion
 * capacity left in the configured context window. Returns 0 when even one
 * output token cannot fit; callers must fail/compact locally instead of sending
 * a provider request that is guaranteed to be rejected.
 *
 * Pass `exact: true` when `inputTokens` came from the provider's `count_tokens`
 * so the reserved margin drops to {@link COUNTED_SAFETY_MARGIN}.
 */
export function deriveRequestMaxTokens(
  contextBudgetTokens: number,
  maxTokens: number,
  inputTokens: number,
  opts: { exact?: boolean } = {},
): number {
  const margin =
    opts.exact === true ? COUNTED_SAFETY_MARGIN : COMPACT_SAFETY_MARGIN;
  const available =
    Math.floor(contextBudgetTokens)
    - Math.max(0, Math.ceil(inputTokens))
    - margin;
  return Math.max(0, Math.min(Math.floor(maxTokens), available));
}

/**
 * 解析 `config.context` → {@link ContextBudget}。容错风格同
 * 其它 resolver：非法值回落默认，不抛。`hard` 显式正整数只能收紧派生值；
 * 完整请求窗口产生的安全上限不可被配置放宽——被收窄时置 `hard_clamped`，
 * 调用方据此提示用户，而不是静默改掉他配的数字。
 */
export function resolveContextBudget(
  raw: ContextConfig | undefined,
  contextBudgetTokens: number,
  maxTokens: number,
): ContextBudget {
  const derivedHard = deriveCompactHardThreshold(
    contextBudgetTokens,
    maxTokens,
  );
  const requestedHard = positiveInt(raw?.hard, derivedHard);
  return {
    hard: Math.min(requestedHard, derivedHard),
    keep_tail_units: positiveInt(raw?.keep_tail_units, DEFAULT_KEEP_TAIL_UNITS),
    ...(requestedHard > derivedHard
      ? { hard_clamped: { requested: requestedHard, applied: derivedHard } }
      : {}),
  }
}
 /* Fetch-then-Digest tuning. Model-agnostic — the digest
 * subagent reuses `llm.model`, so there is intentionally no `model` field here.
 */
export interface FetchDigestConfig {
  /**
   * Master switch. Default true. When false, `web_fetch`
   * returns the full fetched body and never spawns a digest subagent. The
   * tool-result archive does not cover this tool, so nothing
   * truncates an oversized body on this path.
 */
  enabled?: boolean;
  /**
   * Bodies at or below this many characters are returned verbatim — too small
   * to be worth a summarization round-trip. Larger bodies are summarized into a
   * digest. Default 4000.
 */
  full_below_chars?: number;
}

export interface ResolvedFetchDigestConfig {
  enabled: boolean;
  full_below_chars: number;
}

export const DEFAULT_FETCH_DIGEST_CONFIG: ResolvedFetchDigestConfig = {
  enabled: true,
  full_below_chars: 4000,
};

/**
 * Resolve `fetch_digest`, applying {@link DEFAULT_FETCH_DIGEST_CONFIG} for any
 * omitted field. Mirrors {@link resolveMaxTokens} / {@link resolveContextBudgetTokens}:
 * `enabled` is on unless explicitly `false`; `full_below_chars` falls back to
 * the default unless a positive integer is supplied.
 */
export function resolveFetchDigestConfig(
  raw: FetchDigestConfig | undefined,
): ResolvedFetchDigestConfig {
  return {
    enabled: raw?.enabled !== false,
    full_below_chars: positiveInt(
      raw?.full_below_chars,
      DEFAULT_FETCH_DIGEST_CONFIG.full_below_chars,
    ),
  };
}

export interface JinaConfig {
  /** Personal API key from https://jina.ai/?sui=apikey. Never log. */
  api_key: string;
  /**
   * Base URL for the search endpoint used by `web_search`, no trailing path.
   * Defaults to `https://s.jina.ai`. Set to a regional mirror (e.g.
   * `https://s.jinaai.cn`) when the canonical host is unreachable.
 */
  search_endpoint?: string;
  /**
   * Base URL for the reader endpoint used by `web_fetch`, no trailing path.
   * Defaults to `https://r.jina.ai`. Set to a regional mirror (e.g.
   * `https://r.jinaai.cn`) when the canonical host is unreachable.
 */
  reader_endpoint?: string;
}

export type WebSearchProviderId =
  | 'jina'
  | 'duckduckgo'
  | 'serper'
  | 'brave'
  | 'serpapi'
  | 'exa';

export const WEB_SEARCH_PROVIDER_CHOICES: readonly WebSearchProviderId[] = [
  'jina',
  'serper',
  'brave',
  'serpapi',
  'exa',
  'duckduckgo',
];

const IMPLEMENTED_WEB_SEARCH_PROVIDERS: ReadonlySet<WebSearchProviderId> =
  new Set(WEB_SEARCH_PROVIDER_CHOICES);

const KEY_WEB_SEARCH_PROVIDERS: ReadonlySet<WebSearchProviderId> = new Set([
  'serper',
  'brave',
  'serpapi',
  'exa',
]);

export interface WebSearchConfig {
  /** Primary provider. Default: 'jina'. */
  provider?: WebSearchProviderId;
  /**
   * Ordered fallback chain. When `web_search` exists but this is omitted, the
   * chain is empty; no `web_search` block defaults to `jina` -> `duckduckgo`
   * (or `duckduckgo` when no Jina API key is configured).
 */
  fallback_providers?: WebSearchProviderId[];
  /**
   * Search-only provider config. `jina` is intentionally absent/reserved:
   * configure it via top-level `jina.*` so web_search and web_fetch share one
   * truth source.
 */
  providers?: {
    serper?: WebSearchKeyProviderConfig;
    brave?: WebSearchKeyProviderConfig;
    serpapi?: WebSearchKeyProviderConfig;
    exa?: WebSearchKeyProviderConfig;
    duckduckgo?: WebSearchEndpointOnlyProviderConfig;
    /** Reserved; runtime validation rejects this when present. */
    jina?: never;
  };
}

export interface WebSearchKeyProviderConfig {
  /** Plain key or "${ENV_NAME}" indirection. Never log expanded values. */
  api_key?: string;
  /** Optional provider-specific endpoint override. Runtime validates safety. */
  endpoint?: string;
}

export interface WebSearchEndpointOnlyProviderConfig {
  /** Optional provider-specific endpoint override. Runtime validates safety. */
  endpoint?: string;
}

export interface DiffEngineConfig {
  /**
   * Minimum age before Diff Engine refreshes an ACI node summary again.
   * Set to 0 to disable the cooldown.
 */
  summary_cooldown_ms?: number;
}

export class ConfigMissingError extends Error {
  constructor(public readonly searchedPaths: string[]) {
    super(
      `A5 config not found. Looked in:\n  - ${searchedPaths.join('\n  - ')}`,
    );
    this.name = 'ConfigMissingError';
  }
}

export class ConfigPermissionError extends Error {
  constructor(public readonly file: string, public readonly mode: number) {
    super(
      `A5 config ${file} has mode 0o${mode.toString(8)}; ` +
        `must be 0o600 (read/write for owner only) because it contains an API key.`,
    );
    this.name = 'ConfigPermissionError';
  }
}

/**
 * Validate the complete user-facing config schema.
 *
 * `loadConfig()` historically validated only hand-edited gateway escape
 * hatches. Makes this function the shared mutation/startup boundary
 * used by GUI onboarding, Settings, and daemon readiness checks.
 */
export function validateA5Config(
  raw: unknown,
  opts: { proposalValidation?: 'fallback' | 'strict' } = {},
): asserts raw is ValidA5Config {
  if (!isJsonObject(raw)) {
    throw new Error('config must be a JSON object');
  }

  const llm = raw['llm'];
  if (!isJsonObject(llm)) throw new Error('llm config is required');
  const provider = llm['provider'];
  if (
    typeof provider !== 'string' ||
    !LLM_PROVIDERS.includes(provider as LlmConfig['provider'])
  ) {
    throw new Error(
      `llm.provider must be one of: ${LLM_PROVIDERS.join(', ')}`,
    );
  }
  const endpoint = llm['endpoint'];
  if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    throw new Error('llm.endpoint is required');
  }
  try {
    new URL(endpoint);
  } catch {
    throw new Error('llm.endpoint is not a valid URL');
  }
  const model = llm['model'];
  if (typeof model !== 'string' || model.trim() === '') {
    throw new Error('llm.model is required');
  }
  const apiKey = llm['api_key'];
  if (
    typeof apiKey !== 'string' ||
    apiKey.trim() === '' ||
    apiKey === PLACEHOLDER_API_KEY
  ) {
    throw new Error('llm.api_key is required');
  }
  const authMode = llm['auth_mode'];
  if (
    authMode !== undefined &&
    authMode !== 'api_key' &&
    authMode !== 'bearer'
  ) {
    throw new Error(
      'llm.auth_mode must be "api_key" or "bearer" when configured',
    );
  }
  validateOptionalPositiveInteger(llm['max_tokens'], 'llm.max_tokens');
  validateOptionalPositiveInteger(
    llm['context_budget_tokens'],
    'llm.context_budget_tokens',
  );
  if (
    llm['prompt_cache'] !== undefined &&
    typeof llm['prompt_cache'] !== 'boolean'
  ) {
    throw new Error('llm.prompt_cache must be a boolean when configured');
  }
  const retry = llm['retry'];
  if (retry !== undefined) {
    if (!isJsonObject(retry)) {
      throw new Error('llm.retry must be a JSON object when configured');
    }
    validateOptionalPositiveInteger(
      retry['max_attempts'],
      'llm.retry.max_attempts',
    );
    validateOptionalPositiveInteger(retry['base_ms'], 'llm.retry.base_ms');
    validateOptionalPositiveInteger(retry['cap_ms'], 'llm.retry.cap_ms');
  }

  const plugins = raw['plugins'];
  if (plugins !== undefined) {
    if (!isJsonObject(plugins)) {
      throw new Error('plugins must be a JSON object when configured');
    }
    const active = plugins['active'];
    if (
      active !== undefined &&
      (!Array.isArray(active) ||
        active.some((entry) => typeof entry !== 'string' || entry.trim() === ''))
    ) {
      throw new Error(
        'plugins.active must be an array of non-empty strings when configured',
      );
    }
  }

  const autonomous = raw['autonomous'];
  if (autonomous !== undefined) {
    if (!isJsonObject(autonomous)) {
      throw new Error('autonomous must be a JSON object when configured');
    }
    validateOptionalPositiveInteger(
      autonomous['max_concurrent'],
      'autonomous.max_concurrent',
    );
    validateOptionalNonNegativeInteger(
      autonomous['restore_stagger_ms'],
      'autonomous.restore_stagger_ms',
    );
  }

  const context = raw['context'];
  if (context !== undefined) {
    if (!isJsonObject(context)) {
      throw new Error('context must be a JSON object when configured');
    }
    validateOptionalPositiveInteger(context['hard'], 'context.hard');
    validateOptionalPositiveInteger(
      context['keep_tail_units'],
      'context.keep_tail_units',
    );
  }

  const diffEngine = raw['diff_engine'];
  if (diffEngine !== undefined) {
    if (!isJsonObject(diffEngine)) {
      throw new Error('diff_engine must be a JSON object when configured');
    }
    validateOptionalNonNegativeInteger(
      diffEngine['summary_cooldown_ms'],
      'diff_engine.summary_cooldown_ms',
    );
  }

  validateGatewayCompatConfig(raw);
  if (opts.proposalValidation !== 'fallback') {
    validateProposalConfig(raw);
  }

  const jina = raw['jina'];
  if (jina !== undefined) {
    if (!isJsonObject(jina)) {
      throw new Error('jina must be a JSON object when configured');
    }
    const jinaKey = jina['api_key'];
    if (typeof jinaKey !== 'string' || jinaKey.trim() === '') {
      throw new Error('jina.api_key must be non-empty when configured');
    }
    for (const field of ['search_endpoint', 'reader_endpoint'] as const) {
      const value = jina[field];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        throw new Error(`jina.${field} must be a string when configured`);
      }
      validateUrl(value, `jina.${field}`);
    }
  }

  const fetchDigest = raw['fetch_digest'];
  if (fetchDigest !== undefined) {
    if (!isJsonObject(fetchDigest)) {
      throw new Error('fetch_digest must be a JSON object when configured');
    }
    if (
      fetchDigest['enabled'] !== undefined &&
      typeof fetchDigest['enabled'] !== 'boolean'
    ) {
      throw new Error(
        'fetch_digest.enabled must be a boolean when configured',
      );
    }
    validateOptionalPositiveInteger(
      fetchDigest['full_below_chars'],
      'fetch_digest.full_below_chars',
    );
  }

  validateWebSearchConfig(raw['web_search']);
}

/**
 * Preserve the pre-provider-discriminator config shape. Older installs and
 * deterministic smokes omitted `llm.provider`, which historically meant the
 * Anthropic Messages wire protocol.
 */
function normalizeLegacyConfig(raw: unknown): unknown {
  if (!isJsonObject(raw) || !isJsonObject(raw['llm'])) return raw;
  if (raw['llm']['provider'] !== undefined) return raw;
  return {
    ...raw,
    llm: {
      ...raw['llm'],
      provider: DEFAULT_LLM_PROVIDER,
    },
  };
}

/**
 * Inspect configuration without throwing across daemon startup. Invalid
 * permissions are reported before reading file contents so Bootstrap Mode
 * never consumes a secret from an over-broad file.
 */
export async function inspectConfigReadiness(): Promise<ConfigReadiness> {
  const file = await resolveExistingConfigPath();
  if (!file) return { state: 'missing' };

  const stat = await fs.stat(file);
  const mode = stat.mode & 0o777;
  if (mode & 0o077) {
    return {
      state: 'invalid',
      path: file,
      code: 'invalid_permissions',
      public_message:
        `A5 config permissions are 0o${mode.toString(8)}; expected 0o600.`,
      revision: configStatRevision(stat),
    };
  }

  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return {
      state: 'invalid',
      path: file,
      code: 'invalid_schema',
      public_message: 'A5 could not read the configuration file.',
      revision: configStatRevision(stat),
    };
  }

  const revision = configContentRevision(raw);
  let parsed: unknown;
  try {
    parsed = normalizeLegacyConfig(JSON.parse(raw));
  } catch {
    return {
      state: 'invalid',
      path: file,
      code: 'invalid_json',
      public_message: 'A5 configuration is not valid JSON.',
      revision,
    };
  }

  if (isUnconfiguredShape(parsed)) {
    return { state: 'placeholder', path: file, revision };
  }

  try {
    validateA5Config(parsed, { proposalValidation: 'fallback' });
  } catch (error) {
    return {
      state: 'invalid',
      path: file,
      code: 'invalid_schema',
      public_message:
        error instanceof Error ? error.message : 'A5 configuration is invalid.',
      revision,
    };
  }

  const config = proposalConfigAtStartup(parsed);
  validateA5Config(config);
  return {
    state: 'valid',
    path: file,
    revision,
    config,
  };
}

export function configContentRevision(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function configStatRevision(stat: Awaited<ReturnType<typeof fs.stat>>): string {
  return createHash('sha256')
    .update(
      [
        stat.dev,
        stat.ino,
        stat.size,
        stat.mtimeMs,
        Number(stat.mode) & 0o777,
      ].join(':'),
    )
    .digest('hex');
}

function isUnconfiguredShape(raw: unknown): boolean {
  if (!isJsonObject(raw)) return false;
  const llm = raw['llm'];
  if (llm === undefined) return true;
  if (!isJsonObject(llm)) return false;
  const key = llm['api_key'];
  return (
    key === undefined ||
    (typeof key === 'string' &&
      (key.trim() === '' || key === PLACEHOLDER_API_KEY))
  );
}

function validateOptionalPositiveInteger(
  value: unknown,
  label: string,
): void {
  if (value === undefined) return;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1
  ) {
    throw new Error(`${label} must be a positive integer when configured`);
  }
}

function validateOptionalNonNegativeInteger(
  value: unknown,
  label: string,
): void {
  if (value === undefined) return;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    throw new Error(
      `${label} must be a non-negative integer when configured`,
    );
  }
}

function validateWebSearchConfig(raw: unknown): void {
  if (raw === undefined) return;
  if (!isJsonObject(raw)) {
    throw new Error('web_search must be a JSON object when configured');
  }
  const providersRaw = raw['providers'];
  if (providersRaw !== undefined && !isJsonObject(providersRaw)) {
    throw new Error(
      'web_search.providers must be a JSON object when configured',
    );
  }
  const providers = providersRaw as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  if (providers?.['jina'] !== undefined) {
    throw new Error(
      'web_search.providers.jina is not allowed; configure Jina via top-level "jina"',
    );
  }

  const primary = raw['provider'] ?? 'jina';
  assertImplementedWebSearchProvider(primary);
  const fallback = raw['fallback_providers'] ?? [];
  if (!Array.isArray(fallback)) {
    throw new Error(
      'web_search.fallback_providers must be an array when configured',
    );
  }
  const seen = new Set<WebSearchProviderId>();
  for (const value of fallback) {
    assertImplementedWebSearchProvider(value);
    const id = value as WebSearchProviderId;
    if (id === primary) {
      throw new Error(
        `web_search.fallback_providers must not contain primary provider "${id}"`,
      );
    }
    if (seen.has(id)) {
      throw new Error(
        `web_search.fallback_providers must not repeat provider "${id}"`,
      );
    }
    seen.add(id);
  }

  const chain = [primary as WebSearchProviderId, ...seen];
  for (const id of chain) {
    if (!KEY_WEB_SEARCH_PROVIDERS.has(id)) continue;
    const provider = providers?.[id];
    const key = provider?.['api_key'];
    if (typeof key !== 'string' || key.trim() === '') {
      throw new Error(
        `web_search provider "${id}" requires providers.${id}.api_key`,
      );
    }
  }

  for (const [id, provider] of Object.entries(providers ?? {})) {
    assertImplementedWebSearchProvider(id);
    if (provider !== undefined && !isJsonObject(provider)) {
      throw new Error(
        `web_search.providers.${id} must be a JSON object when configured`,
      );
    }
    const endpoint = provider?.['endpoint'];
    if (endpoint === undefined) continue;
    if (typeof endpoint !== 'string') {
      throw new Error(
        `web_search.providers.${id}.endpoint must be a string when configured`,
      );
    }
    validateSafeWebEndpoint(
      endpoint,
      `web_search.providers.${id}.endpoint`,
    );
  }
}

function assertImplementedWebSearchProvider(
  raw: unknown,
): asserts raw is WebSearchProviderId {
  if (
    typeof raw !== 'string' ||
    !IMPLEMENTED_WEB_SEARCH_PROVIDERS.has(raw as WebSearchProviderId)
  ) {
    throw new Error(
      `web_search provider "${String(raw)}" is not supported; use one of ` +
        WEB_SEARCH_PROVIDER_CHOICES.join(', '),
    );
  }
}

function validateUrl(raw: string, label: string): void {
  try {
    new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
}

function validateSafeWebEndpoint(raw: string, label: string): void {
  validateUrl(raw, label);
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${label} must use http or https`);
  }
  if (isUnsafeEndpointHost(url.hostname)) {
    throw new Error(`${label} host is not allowed`);
  }
}

function isUnsafeEndpointHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80')
  ) {
    return true;
  }
  const parts = host.split('.').map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some(
      (part) =>
        !Number.isInteger(part) ||
        part < 0 ||
        part > 255,
    )
  ) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 0 ||
    a >= 224
  );
}

/**
 * Load `config.json`, preferring XDG path. Throws if missing OR if file mode
 * is wider than 0o600 (defensive against accidental world-readable secrets),
 * or if an opt-in gateway escape hatch is malformed.
 *
 * Pass `{ validate: false }` only on controlled GUI diagnose/repair paths.
 * Proposal cadence is fail-soft only on initial loads; pass
 * `proposalValidation: 'strict'` for hot reload so an invalid edit retains the
 * last valid live config.
 */
export async function loadConfig(
  opts: { validate?: boolean; proposalValidation?: 'fallback' | 'strict' } = {},
): Promise<A5Config> {
  const candidates = configSearchPaths();
  for (const file of candidates) {
    const stat = await safeStat(file);
    if (!stat) continue;
    const mode = stat.mode & 0o777;
    if (mode & 0o077) {
      throw new ConfigPermissionError(file, mode);
    }
    const raw = await fs.readFile(file, 'utf8');
    const parsed: unknown = normalizeLegacyConfig(JSON.parse(raw));
    if (opts.validate !== false) {
      validateGatewayCompatConfig(parsed);
      if (opts.proposalValidation === 'strict') validateProposalConfig(parsed);
      else return proposalConfigAtStartup(parsed);
    }
    return parsed as A5Config;
  }
  throw new ConfigMissingError(candidates);
}

/**
 * Like {@link loadConfig} but returns `null` instead of throwing when missing.
 *
 * `opts` is forwarded verbatim; see {@link loadConfig} for when
 * `{ validate: false }` is appropriate.
 */
export async function tryLoadConfig(
  opts: { validate?: boolean; proposalValidation?: 'fallback' | 'strict' } = {},
): Promise<A5Config | null> {
  try {
    return await loadConfig(opts);
  } catch (e) {
    if (e instanceof ConfigMissingError) return null;
    throw e;
  }
}

/** Strip secrets for logging. */
export function redactConfig(cfg: A5Config): unknown {
  const out: Record<string, unknown> = { ...cfg };
  if (isJsonObject(cfg.llm)) {
    out['llm'] = {
      ...cfg.llm,
      ...(typeof cfg.llm.api_key === 'string'
        ? { api_key: redactKey(cfg.llm.api_key) }
        : {}),
    };
  }
  if (isJsonObject(cfg.jina)) {
    out['jina'] = {
      ...cfg.jina,
      ...(typeof cfg.jina.api_key === 'string'
        ? { api_key: redactKey(cfg.jina.api_key) }
        : {}),
    };
  }
  if (cfg.web_search?.providers) {
    const providers: Record<string, unknown> = {};
    for (const [id, provider] of Object.entries(cfg.web_search.providers)) {
      if (!provider || typeof provider !== 'object') {
        providers[id] = provider;
        continue;
      }
      const p = provider as Record<string, unknown>;
      providers[id] = {
        ...p,
        ...(typeof p['api_key'] === 'string' && !isEnvRef(p['api_key'])
          ? { api_key: redactKey(p['api_key']) }
          : {}),
      };
    }
    out['web_search'] = { ...cfg.web_search, providers };
  }
  return out;
}

export function configSearchPaths(): string[] {
  return [
    path.join(xdgConfigA5(), CONFIG_FILENAME),
    path.join(legacyA5(), CONFIG_FILENAME),
  ];
}

export async function resolveExistingConfigPath(): Promise<string | null> {
  for (const file of configSearchPaths()) {
    if (await safeStat(file)) return file;
  }
  return null;
}

export async function hardenConfigPermissions(file: string): Promise<void> {
  await fs.chmod(file, 0o600);
}

export function configWritePath(): string {
  return path.join(xdgConfigA5(), CONFIG_FILENAME);
}

export async function writeConfig(
  file: string,
  cfg: A5Config,
): Promise<void> {
  await atomicWriteJson(file, cfg, { mode: 0o600 });
  await fs.chmod(file, 0o600);
}

export function diffEngineConfig(cfg: A5Config | null): ResolvedDiffEngineConfig {
  const raw = cfg?.diff_engine;
  return {
    summary_cooldown_ms: nonNegativeInt(
      raw?.summary_cooldown_ms,
      DEFAULT_DIFF_ENGINE_CONFIG.summary_cooldown_ms,
    ),
  };
}

/** Compatibility: old knobs remain readable but are ignored. */
export function deprecatedDiffEngineProposalConfigKeys(
  cfg: A5Config | null,
): string[] {
  const raw = cfg?.diff_engine as Record<string, unknown> | undefined;
  if (!raw) return [];
  return [
    'proposal_cooldown_ms',
    'proposal_cooldown_scope',
    'proposal_analysis_window_ms',
  ].filter((key) => Object.prototype.hasOwnProperty.call(raw, key));
}

function redactKey(key: string): string {
  if (key.length <= 10) return '<redacted>';
  return `<redacted ${key.slice(0, 6)}…${key.slice(-4)}>`;
}

function isEnvRef(value: string): boolean {
  return /^\$\{[^}]+\}$/.test(value.trim());
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

async function safeStat(file: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.stat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * 监听配置文件变化并调用回调。使用防抖避免连续事件触发。
 */
export function watchConfig(
  onConfigChanged: (newConfig: A5Config | null, path: string) => Promise<void>,
  onError?: (error: Error, path: string) => void,
): () => void {
  const watchPaths = configSearchPaths();
  let debounceTimer: NodeJS.Timeout | null = null;
  let lastPath = '';

  // 监听父目录
  const parentDirs = [...new Set(watchPaths.map((p) => path.dirname(p)))];
  const configFileNames = new Set(watchPaths.map((p) => path.basename(p)));

  const watcher = chokidar.watch(parentDirs, {
    persistent: true,
    ignoreInitial: true,
    depth: 0,  // 只监听直接子文件，不递归
  });

  const handleFileChange = async (filePath: string) => {
    if (!configFileNames.has(path.basename(filePath))) {
      return;
    }

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      try {
        // 重新搜索配置
        const existingPath = await resolveExistingConfigPath();
        if (!existingPath) {
          await onConfigChanged(null, filePath);
          return;
        }
        const newConfig = await tryLoadConfig({ proposalValidation: 'strict' });
        if (newConfig) validateA5Config(newConfig);
        lastPath = existingPath;
        await onConfigChanged(newConfig, existingPath);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        onError?.(err, filePath);
      }
    }, 300);
  };

  watcher.on('change', handleFileChange);
  watcher.on('add', handleFileChange);
  watcher.on('unlink', handleFileChange);

  // 添加错误处理
  watcher.on('error', (error) => {
    onError?.(error instanceof Error ? error : new Error(String(error)), '');
  });

  return () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    watcher.close();
  };
}
