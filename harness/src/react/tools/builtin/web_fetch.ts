// `web_fetch` builtin tool — Jina `r.jina.ai`.
//
// One POST → the target URL rendered as clean markdown/text/html. Same auth
// path as `web_search` (config.jina.api_key). On success the body is
// auto-cached into the workspace's ACI under `source = 'webpage'` so a later
// `aci_context_list({source: "webpage"})` picks it up without re-fetching. Cache
// failures are non-fatal (logged + body still returned) so a missing ACI
// dir never blocks the agent.

import { readDirectWeb } from './direct-web.js';
import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import type { BuiltinTool } from '../types.js';
import {
  DIRECT_WEB_ERRORS,
  WEB_FETCH_READER_EMPTY_DATA_ERROR,
  WEB_FETCH_READER_MISSING_DATA_ERROR,
  WEB_FETCH_TOOL,
} from '../../../prompts.js';
import {
  cacheWebpage,
  contentModeOf,
  setWebpageSummary,
  summarizeFetched,
  type FetchContentMode,
} from './content-digest.js';
import {
  fetchWithTimeout,
  httpErrorToTool,
  resolveWebFetchTimeoutMs,
  toolError,
} from './web_http.js';

const DEFAULT_JINA_READER_BASE = 'https://r.jina.ai';

/**
 * Resolve the Jina reader base URL, preferring `config.jina.reader_endpoint`
 * (a regional mirror such as `https://r.jinaai.cn`) over the canonical default.
 * Trailing slashes are trimmed so the `${base}/${url}` join stays clean.
 */
export function resolveReaderBase(config: { jina?: { reader_endpoint?: string } } | null | undefined): string {
  const override = config?.jina?.reader_endpoint?.trim();
  return (override || DEFAULT_JINA_READER_BASE).replace(/\/+$/, '');
}

/**
 * Extract the rendered body (and title) from a Jina reader response. With
 * `Accept: application/json`, Jina-compatible reader endpoints answer with a
 * `{ code, status, data: { content, title, … } }` envelope. Some gateways
 * expose the rendered body as `data.text` instead. Both fields are
 * accepted, with `content` taking precedence when both are present. A non-empty
 * object with neither body field is serialized as content so metadata-only
 * responses remain observable. A parsed JSON object with missing, empty, or
 * invalid `data` is rejected before it can enter the cache/digest path. If a
 * reader returns a plain markdown/text body (older/raw mode), it is used
 * verbatim.
 */
export type ParsedReaderResponse =
  | { ok: true; content: string; title?: string }
  | { ok: false; reason: 'missing_data' | 'empty_data' };

export function parseReaderResponse(raw: string): ParsedReaderResponse {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (
        obj !== null &&
        typeof obj === 'object' &&
        !Array.isArray(obj)
      ) {
        if (!Object.prototype.hasOwnProperty.call(obj, 'data')) {
          return { ok: false, reason: 'missing_data' };
        }
        const data = (obj as { data: unknown }).data;
        if (typeof data === 'string') {
          return data.trim()
            ? { ok: true, content: data }
            : { ok: false, reason: 'empty_data' };
        }
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
          return { ok: false, reason: 'empty_data' };
        }
        const fields = data as Record<string, unknown>;
        if (Object.keys(fields).length === 0) {
          return { ok: false, reason: 'empty_data' };
        }
        const body = typeof fields['content'] === 'string'
          ? fields['content']
          : typeof fields['text'] === 'string'
            ? fields['text']
            : undefined;
        if (body !== undefined && !body.trim()) {
          return { ok: false, reason: 'empty_data' };
        }
        const title = typeof fields['title'] === 'string' && fields['title'].trim()
          ? fields['title']
          : undefined;
        const content = body ?? JSON.stringify(data, null, 2)!;
        return title ? { ok: true, content, title } : { ok: true, content };
      }
    } catch {
      // Not a JSON envelope — fall through and treat the body as raw content.
    }
  }
  return { ok: true, content: raw };
}

type RespondFormat = 'markdown' | 'text' | 'html';

interface FetchArgs {
  url: string;
  /** Query-aware digest hint — the question this fetch should answer. */
  goal?: string;
  /** `r.jina.ai` rendering mode. Default markdown. */
  format?: RespondFormat;
  /** Optional cap forwarded as `X-Max-Tokens`. */
  max_tokens?: number;
  /** When true (default), write the result into the workspace's ACI. */
  cache?: boolean;
}

interface FetchResult {
  url: string;
  format: RespondFormat;
  /**
   * What the model sees. Code-controlled by `full_below_chars`:
   * the full body for small pages, a digest for large ones, or a truncated
   * prefix when summarization degraded. Read `content_mode` to tell which.
 */
  content: string;
  /** How `content` relates to the fetched body. */
  content_mode: FetchContentMode;
  /** Length of `content` (digest / prefix length when not `full`). */
  length: number;
  /** Character length of the original full body (so the model can judge how much was compressed). */
  full_length: number;
  /**
   * Workspace-relative path holding the verbatim full body. Present whenever
   * `content_mode!== 'full'` — a derived result always stays dereferenceable
   * through plain `read`.
 */
  raw_content_path?: string;
  /** Body revision at cache time (the context node's `updated_at`). */
  raw_content_revision?: string;
  title?: string;
  /** ACI context_node id when cache succeeded — `webpage:<slug>`. */
  aci_node_id?: string;
  /** Provider that rendered the content. */
  source: 'jina' | 'http';
}

export const webFetch: BuiltinTool<FetchArgs, FetchResult> = {
  name: 'web_fetch',
  ...WEB_FETCH_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    const url = args.url?.trim();
    if (!url) {
      return toolError(A5ErrorCode.TOOL_INVALID_ARGS, '`url` is required', { argument: 'url' });
    }
    if (!/^https?:\/\//i.test(url)) {
      return toolError(
        A5ErrorCode.TOOL_INVALID_ARGS,
        '`url` must start with `http://` or `https://`',
        { url },
      );
    }
    const apiKey = ctx.config?.jina?.api_key;


    const format: RespondFormat = args.format ?? 'markdown';
    const cache = args.cache !== false;
    ctx.log(
      'info',
      `web_fetch url=${url} format=${format} cache=${cache}` +
        (args.max_tokens ? ` max_tokens=${args.max_tokens}` : ''),
    );

    // Jina reader is driven as `POST <base>/` with a JSON body `{ url }` and
    // `Accept: application/json`. Public `r.jina.ai` and compatible proxies
    // accept this form reliably, whereas path-style `GET <base>/<url>` can be
    // ignored by some gateways.
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Return-Format': format,
    };
    if (typeof args.max_tokens === 'number' && args.max_tokens > 0) {
      headers['X-Token-Budget'] = String(Math.floor(args.max_tokens));
    }

    const target = `${resolveReaderBase(ctx.config)}/`;
    const timeoutMs = resolveWebFetchTimeoutMs();
    let content: string;
    let title: string | undefined;
    try {
      if (!apiKey) {
        const direct = await readDirectWeb(url, format, ctx.abort);
        content = direct.content;
        title = direct.title;
      } else {
      const res = await fetchWithTimeout(target, {
        method: 'POST',
        headers,
        body: JSON.stringify({ url }),
        signal: ctx.abort,
      }, timeoutMs);
      const parsed = parseReaderResponse(await res.text());
      if (!parsed.ok) {
        const message = parsed.reason === 'missing_data'
          ? WEB_FETCH_READER_MISSING_DATA_ERROR
          : WEB_FETCH_READER_EMPTY_DATA_ERROR;
        return toolError(A5ErrorCode.TOOL_EXECUTION_FAILED, message, {
          url,
          kind: `reader_${parsed.reason}`,
        });
      }
      content = parsed.content;
      if (parsed.title) {
        title = parsed.title;
      } else {
        const titleHeader = res.headers.get('x-title') ?? res.headers.get('x-original-url-title');
        if (titleHeader) title = titleHeader;
      }
      }
    } catch (err) {
      if (!apiKey) {
        await ctx.logError(err, { operation: 'web_fetch.direct', url });
        const message = (err as Error).message;
        const publicMessage = Object.values(DIRECT_WEB_ERRORS).some(value => value === message) || /^The page returned HTTP \d+\.$/.test(message) ? message : DIRECT_WEB_ERRORS.failed;
        return toolError(A5ErrorCode.TOOL_EXECUTION_FAILED, publicMessage, { url, source: 'http' });
      }
      return httpErrorToTool(err as Error, { url }, timeoutMs);
    }

    // Default: full body returned, no digest. Adjusted below once we know the
    // full text is durably cached (digesting requires a re-readable copy — §3.5).
    const result: FetchResult = {
      url,
      format,
      content,
      content_mode: 'full',
      length: content.length,
      full_length: content.length,
      source: apiKey ? 'jina' : 'http',
      ...(title ? { title } : {}),
    };

    // Persist the FULL body before summarizing (step 2 / §3.5):
    // the digest discards the body from the conversation, so the full text must
    // already be re-readable via ACI or we skip digesting entirely. `cache:false`
    // and a cache-write failure therefore both keep `content_mode:'full'` — a
    // derived result with nowhere to read back from is exactly what forbids, and the tool-result archive does not cover fetch tools.
    if (cache) {
      const cached = await cacheWebpage(ctx, url, content, title).catch((err) => {
        ctx.log(
          'warn',
          `web_fetch.aci_cache.failed: ${(err as Error).message}`,
          { url },
        );
        return null;
      });
      if (cached) {
        result.aci_node_id = cached.id;
        const outcome = await summarizeFetched({
          ctx,
          body: content,
          url,
          format,
          ...(title ? { title } : {}),
          ...(args.goal ? { goal: args.goal } : {}),
        });
        result.content = outcome.content;
        result.content_mode = contentModeOf(outcome);
        result.length = outcome.content.length;
        result.full_length = outcome.fullLength;
        if (result.content_mode !== 'full') {
          result.raw_content_path = cached.path;
          result.raw_content_revision = cached.revision;
        }
        if (outcome.kind === 'summary') {
          // Write the digest back over the node's title summary (best-effort).
          await setWebpageSummary(ctx, cached.id, outcome.content).catch((err) => {
            ctx.log(
              'warn',
              `web_fetch.summary_writeback.failed: ${(err as Error).message}`,
              { url },
            );
          });
        }
      }
    }

    return { type: 'ok', content: result };
  },
};
