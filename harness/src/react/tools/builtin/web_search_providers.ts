import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import type { A5Config, WebSearchProviderId } from '../../../core/daemon/config.js';
import { envPositiveInt } from '../../../shared/env.js';
import {
  fetchJson,
  fetchWithTimeout,
  resolveWebSearchTimeoutMs,
  statusFromError,
  toolError,
} from './web_http.js';

export interface WebSearchHit {
  title: string;
  url: string;
  description: string;
  content?: string;
  timestamp?: string;
}

export interface WebSearchRequest {
  query: string;
  limit: number;
  includeContent: boolean;
  signal?: AbortSignal;
  config: A5Config | null;
}

interface WebSearchProvider {
  id: WebSearchProviderId;
  search(input: WebSearchRequest): Promise<WebSearchHit[]>;
}

export type ProviderFailureKind =
  | 'missing_config'
  | 'unauthorized'
  | 'payment_required'
  | 'rate_limited'
  | 'timeout'
  | 'network'
  | 'server_error'
  | 'bad_response'
  | 'cancelled';

export class ProviderSearchError extends Error {
  constructor(
    public readonly provider: WebSearchProviderId,
    public readonly kind: ProviderFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderSearchError';
  }
}

export function isFallbackEligible(kind: ProviderFailureKind): boolean {
  return (
    kind === 'unauthorized' ||
    kind === 'payment_required' ||
    kind === 'rate_limited' ||
    kind === 'timeout' ||
    kind === 'network' ||
    kind === 'server_error'
  );
}

export function missingProviderConfig(
  provider: WebSearchProviderId,
  field: string,
): ProviderSearchError {
  return new ProviderSearchError(
    provider,
    'missing_config',
    `web_search provider "${provider}" is missing required config field "${field}"`,
  );
}

const ENV_REF = /^\$\{([^}]+)\}$/;

export function resolveApiKey(
  raw: string | undefined,
  provider: WebSearchProviderId,
): { resolved: string | undefined; missing: ProviderSearchError | null } {
  if (!raw || raw.trim() === '') {
    return { resolved: undefined, missing: missingProviderConfig(provider, 'api_key') };
  }
  const trimmed = raw.trim();
  const m = ENV_REF.exec(trimmed);
  if (m) {
    const value = process.env[m[1]!];
    if (!value || value.trim() === '') {
      return { resolved: undefined, missing: missingProviderConfig(provider, 'api_key') };
    }
    return { resolved: value, missing: null };
  }
  return { resolved: trimmed, missing: null };
}

function normalizeBase(url: string | undefined, fallback: string, provider: WebSearchProviderId): string {
  const raw = (url?.trim() || fallback).replace(/\/+$/, '');
  validateEndpoint(raw, provider);
  return raw;
}

function validateEndpoint(raw: string, provider: WebSearchProviderId): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProviderSearchError(provider, 'missing_config', `web_search provider "${provider}" endpoint is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProviderSearchError(provider, 'missing_config', `web_search provider "${provider}" endpoint must use http or https: ${raw}`);
  }
  if (isUnsafeHost(url.hostname)) {
    throw new ProviderSearchError(provider, 'missing_config', `web_search provider "${provider}" endpoint host is not allowed: ${url.hostname}`);
  }
}

function isUnsafeHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  const parts = h.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 0) ||
    (a >= 224)
  );
}

const DEFAULT_JINA_SEARCH_BASE = 'https://s.jina.ai';

function resolveJinaSearchConfig(config: A5Config | null): {
  apiKey: string | undefined;
  base: string;
} {
  return {
    apiKey: config?.jina?.api_key,
    base: normalizeBase(config?.jina?.search_endpoint, DEFAULT_JINA_SEARCH_BASE, 'jina'),
  };
}

interface JinaSearchEnvelope {
  code?: number;
  status?: number;
  data?: Array<Record<string, unknown>>;
  results?: JinaSearchEnvelope['data'];
}

export function coerceJinaHits(envelope: unknown): WebSearchHit[] {
  if (!envelope || typeof envelope !== 'object') return [];
  const e = envelope as JinaSearchEnvelope & { data?: unknown };
  const rows: unknown =
    Array.isArray(e) ? e :
    Array.isArray(e.data) ? e.data :
    Array.isArray(e.results) ? e.results :
    [];
  if (!Array.isArray(rows)) return [];
  const hits: WebSearchHit[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    const url = typeof row['url'] === 'string' ? row['url'] : '';
    if (!url) continue;
    const hit: WebSearchHit = {
      title: typeof row['title'] === 'string' ? row['title'] : '',
      url,
      description: typeof row['description'] === 'string' ? row['description'] : '',
    };
    if (typeof row['content'] === 'string' && row['content']) hit.content = row['content'];
    if (typeof row['timestamp'] === 'string') hit.timestamp = row['timestamp'];
    hits.push(hit);
  }
  return hits;
}

const jinaProvider: WebSearchProvider = {
  id: 'jina',
  async search(input) {
    const cfg = resolveJinaSearchConfig(input.config);
    if (!cfg.apiKey) throw missingProviderConfig('jina', 'api_key');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    };
    if (!input.includeContent) headers['X-Respond-With'] = 'no-content';
    const raw = await fetchJson(`${cfg.base}/${encodeURIComponent(input.query)}`, {
      headers,
      signal: input.signal,
    }, resolveWebSearchTimeoutMs()).catch((err) => {
      throw toProviderError('jina', err as Error);
    });
    if (!isJinaSearchEnvelope(raw)) {
      throw new ProviderSearchError(
        'jina',
        'bad_response',
        'Jina search endpoint returned a non-search response. The configured jina.search_endpoint looks ' +
          'reader-only (for example, an r.jina.ai reader endpoint rather than a search endpoint). Point ' +
          'jina.search_endpoint at a real s.jina.ai search endpoint, or set web_search.provider to another provider.',
      );
    }
    return coerceJinaHits(raw).slice(0, input.limit);
  },
};

/**
 * A real Jina search response is a `{ data: [...] }` / `{ results: [...] }`
 * envelope (or a bare array) — an empty array is still a valid "no results".
 * A reader-only endpoint (such as `r.jina.ai`) answers a search-shaped request
 * with its landing page instead, where `data` is an object; we treat that as a
 * hard provider failure so the tool reports a clear, actionable error rather
 * than silently returning zero hits.
  */
export function isJinaSearchEnvelope(raw: unknown): boolean {
  if (Array.isArray(raw)) return true;
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Record<string, unknown>;
  return Array.isArray(e['data']) || Array.isArray(e['results']);
}

const DEFAULT_DUCKDUCKGO_BASE = 'https://lite.duckduckgo.com/lite/';

const duckDuckGoProvider: WebSearchProvider = {
  id: 'duckduckgo',
  async search(input) {
    const base = normalizeBase(
      input.config?.web_search?.providers?.duckduckgo?.endpoint,
      DEFAULT_DUCKDUCKGO_BASE,
      'duckduckgo',
    );
    const url = `${base}?q=${encodeURIComponent(input.query)}`;
    const res = await withProviderLimit('duckduckgo', () =>
      fetchWithTimeout(url, {
        headers: { Accept: 'text/html', 'User-Agent': 'A5/1.0 (web_search)' },
        signal: input.signal,
      }, resolveWebSearchTimeoutMs()).catch((err) => {
        throw toProviderError('duckduckgo', err as Error);
      }),
    );
    const parsed = parseDuckDuckGoLiteHtml(await res.text());
    if (!parsed.recognized) {
      throw new ProviderSearchError('duckduckgo', 'bad_response', 'DuckDuckGo Lite HTML did not contain recognizable result rows');
    }
    return parsed.hits.slice(0, input.limit);
  },
};

export function parseDuckDuckGoLiteHtml(html: string): { recognized: boolean; hits: WebSearchHit[] } {
  const hits: WebSearchHit[] = [];
  const linkRe = /<a\b[^>]*(?:class=["'][^"']*result-link[^"']*["'][^>]*|href=["'][^"']*(?:\/l\/\?|uddg=)[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(html)) !== null) {
    const anchor = match[0]!;
    const title = cleanHtml(match[1] ?? '');
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(anchor);
    const url = decodeDuckDuckGoHref(hrefMatch?.[1] ?? '');
    if (!url) continue;
    const nextStart = linkRe.lastIndex;
    const next = html.slice(nextStart).search(/<a\b[^>]*(?:class=["'][^"']*result-link|href=["'][^"']*(?:\/l\/\?|uddg=))/i);
    const block = next >= 0 ? html.slice(nextStart, nextStart + next) : html.slice(nextStart, nextStart + 2000);
    hits.push({
      title,
      url,
      description: extractDuckDescription(block),
    });
  }
  const noResults = /no results|not found|did not find any results/i.test(cleanHtml(html));
  return { recognized: hits.length > 0 || noResults, hits };
}

function extractDuckDescription(block: string): string {
  const m = /<(?:td|div|span)\b[^>]*class=["'][^"']*(?:result-snippet|snippet)[^"']*["'][^>]*>([\s\S]*?)<\/(?:td|div|span)>/i.exec(block);
  if (m) return cleanHtml(m[1] ?? '');
  return cleanHtml(block).slice(0, 500);
}

function decodeDuckDuckGoHref(raw: string): string {
  const value = decodeHtmlEntities(raw);
  let url: URL;
  try {
    url = new URL(value, 'https://duckduckgo.com');
  } catch {
    return '';
  }
  const uddg = url.searchParams.get('uddg');
  if (uddg) {
    try {
      return new URL(uddg).toString();
    } catch {
      return uddg;
    }
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
}

const DEFAULT_SERPER_ENDPOINT = 'https://google.serper.dev/search';
const serperProvider: WebSearchProvider = {
  id: 'serper',
  async search(input) {
    const key = requireApiKey('serper', input.config);
    const endpoint = providerEndpoint('serper', input.config, DEFAULT_SERPER_ENDPOINT);
    const res = await fetchJsonProvider('serper', () =>
      fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: input.query, num: input.limit }),
        signal: input.signal,
      }, resolveWebSearchTimeoutMs()),
    );
    return mapRows(getPath(res, 'organic'), {
      title: 'title',
      url: 'link',
      description: 'snippet',
    }).slice(0, input.limit);
  },
};

const DEFAULT_BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const braveProvider: WebSearchProvider = {
  id: 'brave',
  async search(input) {
    const key = requireApiKey('brave', input.config);
    const endpoint = providerEndpoint('brave', input.config, DEFAULT_BRAVE_ENDPOINT);
    const url = `${endpoint}?q=${encodeURIComponent(input.query)}&count=${input.limit}`;
    const res = await fetchJsonProvider('brave', () =>
      fetchWithTimeout(url, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
        signal: input.signal,
      }, resolveWebSearchTimeoutMs()),
    );
    return mapRows(getPath(res, 'web.results'), {
      title: 'title',
      url: 'url',
      description: 'description',
    }).slice(0, input.limit);
  },
};

const DEFAULT_SERPAPI_ENDPOINT = 'https://serpapi.com/search';
const serpapiProvider: WebSearchProvider = {
  id: 'serpapi',
  async search(input) {
    const key = requireApiKey('serpapi', input.config);
    const endpoint = providerEndpoint('serpapi', input.config, DEFAULT_SERPAPI_ENDPOINT);
    const url = `${endpoint}?engine=google&q=${encodeURIComponent(input.query)}&num=${input.limit}&api_key=${encodeURIComponent(key)}`;
    const res = await fetchJsonProvider('serpapi', () =>
      fetchWithTimeout(url, {
        headers: { Accept: 'application/json' },
        signal: input.signal,
      }, resolveWebSearchTimeoutMs()),
    );
    return mapRows(getPath(res, 'organic_results'), {
      title: 'title',
      url: 'link',
      description: 'snippet',
    }).slice(0, input.limit);
  },
};

const DEFAULT_EXA_ENDPOINT = 'https://api.exa.ai/search';
const exaProvider: WebSearchProvider = {
  id: 'exa',
  async search(input) {
    const key = requireApiKey('exa', input.config);
    const endpoint = providerEndpoint('exa', input.config, DEFAULT_EXA_ENDPOINT);
    const res = await fetchJsonProvider('exa', () =>
      fetchWithTimeout(endpoint, {
        method: 'POST',
        headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: input.query,
          numResults: input.limit,
          contents: input.includeContent ? { text: true } : undefined,
        }),
        signal: input.signal,
      }, resolveWebSearchTimeoutMs()),
    );
    return mapRows(getPath(res, 'results'), {
      title: 'title',
      url: 'url',
      description: 'text',
      content: input.includeContent ? 'text' : undefined,
    }).slice(0, input.limit);
  },
};

function requireApiKey(id: WebSearchProviderId, config: A5Config | null): string {
  const providers = config?.web_search?.providers as Record<string, { api_key?: string } | undefined> | undefined;
  const { resolved, missing } = resolveApiKey(providers?.[id]?.api_key, id);
  if (missing) throw missing;
  return resolved!;
}

function providerEndpoint(id: WebSearchProviderId, config: A5Config | null, fallback: string): string {
  const providers = config?.web_search?.providers as Record<string, { endpoint?: string } | undefined> | undefined;
  return normalizeBase(providers?.[id]?.endpoint, fallback, id);
}

async function fetchJsonProvider(id: WebSearchProviderId, fetcher: () => Promise<Response>): Promise<unknown> {
  const res = await withProviderLimit(id, fetcher).catch((err) => {
    throw toProviderError(id, err as Error);
  });
  try {
    return await res.json();
  } catch (err) {
    throw new ProviderSearchError(id, 'bad_response', (err as Error).message);
  }
}

function getPath(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

function mapRows(
  rows: unknown,
  fields: { title: string; url: string; description?: string; content?: string },
  alternates: { titleAlternates?: string[]; urlAlternates?: string[]; descriptionAlternates?: string[] } = {},
): WebSearchHit[] {
  if (!Array.isArray(rows)) return [];
  const hits: WebSearchHit[] = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Record<string, unknown>;
    const url = firstString(row, [fields.url, ...(alternates.urlAlternates ?? [])]);
    if (!url) continue;
    const hit: WebSearchHit = {
      title: firstString(row, [fields.title, ...(alternates.titleAlternates ?? [])]),
      url,
      description: fields.description
        ? firstString(row, [fields.description, ...(alternates.descriptionAlternates ?? [])])
        : '',
    };
    if (fields.content) {
      const content = getPath(row, fields.content);
      if (typeof content === 'string' && content) hit.content = content;
    }
    hits.push(hit);
  }
  return hits;
}

function firstString(row: Record<string, unknown>, paths: string[]): string {
  for (const path of paths) {
    const value = getPath(row, path);
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

function cleanHtml(value: string): string {
  return decodeHtmlEntities(value.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function toProviderError(provider: WebSearchProviderId, err: Error): ProviderSearchError {
  const msg = err.message;
  if (/abort/i.test(msg) && !/status=/.test(msg)) {
    return new ProviderSearchError(provider, 'cancelled', `request aborted: ${msg}`);
  }
  if (/timeout/i.test(msg)) return new ProviderSearchError(provider, 'timeout', msg);
  const status = statusFromError(err);
  if (status !== undefined) {
    const kind: ProviderFailureKind =
      status === 401 ? 'unauthorized' :
      status === 402 ? 'payment_required' :
      status === 429 ? 'rate_limited' :
      status >= 500 ? 'server_error' :
      'network';
    return new ProviderSearchError(provider, kind, `HTTP ${status}`);
  }
  return new ProviderSearchError(provider, 'network', msg);
}

const PROVIDER_REGISTRY: Record<WebSearchProviderId, WebSearchProvider | undefined> = {
  jina: jinaProvider,
  duckduckgo: duckDuckGoProvider,
  serper: serperProvider,
  brave: braveProvider,
  serpapi: serpapiProvider,
  exa: exaProvider,
};

export function resolveProviderChain(config: A5Config | null): WebSearchProviderId[] {
  const ws = config?.web_search;
  if (!ws) return config?.jina?.api_key ? ['jina', 'duckduckgo'] : ['duckduckgo'];
  const primary = ws.provider ?? 'jina';
  return [primary, ...(ws.fallback_providers ?? [])];
}

function providerFor(id: WebSearchProviderId): WebSearchProvider {
  const provider = PROVIDER_REGISTRY[id];
  if (!provider) {
    throw new ProviderSearchError(id, 'missing_config', `web_search provider "${id}" is not supported in this build`);
  }
  return provider;
}

export interface ProviderFailure {
  provider: WebSearchProviderId;
  kind: ProviderFailureKind;
  message: string;
}

export async function runProviderChain(
  chain: WebSearchProviderId[],
  input: WebSearchRequest,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<
  | { ok: true; hits: WebSearchHit[]; source: WebSearchProviderId }
  | { ok: false; failures: ProviderFailure[] }
> {
  const failures: ProviderFailure[] = [];
  for (const id of chain) {
    if (input.signal?.aborted) return { ok: false, failures };
    try {
      const provider = providerFor(id);
      const hits = await provider.search(input);
      return { ok: true, hits, source: id };
    } catch (err) {
      const e =
        err instanceof ProviderSearchError
          ? err
          : new ProviderSearchError(id, 'network', (err as Error).message);
      failures.push({ provider: id, kind: e.kind, message: e.message });
      log('warn', `web_search provider ${id} failed (${e.kind}: ${e.message})`);
      if (e.kind === 'cancelled') return { ok: false, failures };
      if (e.kind === 'missing_config') return { ok: false, failures };
      if (!isFallbackEligible(e.kind)) return { ok: false, failures };
    }
  }
  return { ok: false, failures };
}

export function providerChainError(query: string, failures: ProviderFailure[]): ToolResult {
  const hasMissing = failures.some((f) => f.kind === 'missing_config');
  if (hasMissing) {
    const f = failures.find((x) => x.kind === 'missing_config')!;
    return toolError(A5ErrorCode.TOOL_INVALID_ARGS, f.message, {
      query,
      config_path: '~/.config/a5/config.json',
      failures,
    });
  }
  return toolError(
    A5ErrorCode.TOOL_EXECUTION_FAILED,
    failures.length === 0
      ? 'web_search cancelled before any provider ran'
      : 'web_search failed: all providers in the chain returned an error',
    { query, failures },
  );
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }
}

export const DEFAULT_WEB_SEARCH_GLOBAL_CONCURRENCY = 12;
export const DEFAULT_WEB_SEARCH_PROVIDER_CONCURRENCY = 4;
export const DEFAULT_WEB_SEARCH_ANON_CONCURRENCY = 2;

export function resolveWebSearchGlobalConcurrency(): number {
  return envPositiveInt('A5_WEB_SEARCH_GLOBAL_CONCURRENCY') ??
    DEFAULT_WEB_SEARCH_GLOBAL_CONCURRENCY;
}

export function resolveWebSearchProviderConcurrency(): number {
  return envPositiveInt('A5_WEB_SEARCH_PROVIDER_CONCURRENCY') ??
    DEFAULT_WEB_SEARCH_PROVIDER_CONCURRENCY;
}

export function resolveWebSearchAnonConcurrency(): number {
  return envPositiveInt('A5_WEB_SEARCH_ANON_CONCURRENCY') ??
    DEFAULT_WEB_SEARCH_ANON_CONCURRENCY;
}

let globalLimit: Semaphore | null = null;
let providerLimits: Record<WebSearchProviderId, Semaphore> | null = null;

function getGlobalLimit(): Semaphore {
  return (globalLimit ??= new Semaphore(resolveWebSearchGlobalConcurrency()));
}

function getProviderLimits(): Record<WebSearchProviderId, Semaphore> {
  if (providerLimits) return providerLimits;
  const providerConcurrency = resolveWebSearchProviderConcurrency();
  const anonConcurrency = resolveWebSearchAnonConcurrency();
  providerLimits = {
    jina: new Semaphore(providerConcurrency),
    duckduckgo: new Semaphore(anonConcurrency),
    serper: new Semaphore(providerConcurrency),
    brave: new Semaphore(providerConcurrency),
    serpapi: new Semaphore(providerConcurrency),
    exa: new Semaphore(providerConcurrency),
  };
  return providerLimits;
}

function withProviderLimit<T>(id: WebSearchProviderId, fn: () => Promise<T>): Promise<T> {
  return getGlobalLimit().run(() => getProviderLimits()[id].run(fn));
}
