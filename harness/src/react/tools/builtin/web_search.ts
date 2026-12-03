// `web_search` builtin tool — configurable provider chain.

import type { BuiltinTool } from '../types.js';
import { WEB_SEARCH_TOOL } from '../../../prompts.js';
import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import { toolError } from './web_http.js';
import {
  providerChainError,
  resolveProviderChain,
  runProviderChain,
  type WebSearchHit,
} from './web_search_providers.js';

interface SearchArgs {
  query: string;
  /** How many hits to return (sliced client-side). Default 5. */
  limit?: number;
  /** When true, include per-hit `content` when supported. Default false. */
  include_content?: boolean;
}

interface SearchResult {
  query: string;
  hits: WebSearchHit[];
  /** Provider id that produced the hits. */
  source: string;
}

export const webSearch: BuiltinTool<SearchArgs, SearchResult> = {
  name: 'web_search',
  ...WEB_SEARCH_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    const query = args.query?.trim();
    if (!query) {
      return toolError(
        A5ErrorCode.TOOL_INVALID_ARGS,
        '`query` is required',
        { argument: 'query' },
      );
    }
    const limit = clampLimit(args.limit);
    const includeContent = args.include_content === true;
    const chain = resolveProviderChain(ctx.config);
    ctx.log(
      'info',
      `web_search query="${query}" limit=${limit} include_content=${includeContent} chain=${chain.join('>')}`,
    );

    const out = await runProviderChain(
      chain,
      { query, limit, includeContent, signal: ctx.abort, config: ctx.config },
      ctx.log,
    );
    if (!out.ok) return providerChainError(query, out.failures);
    ctx.log('info', `web_search via ${out.source} returned ${out.hits.length} hits`);
    return {
      type: 'ok',
      content: { query, hits: out.hits, source: out.source } satisfies SearchResult,
    };
  },
};

export function clampLimit(raw: number | undefined): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 5;
  return Math.max(1, Math.min(20, n));
}
