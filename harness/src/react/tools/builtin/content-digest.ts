// Fetch-then-Digest shared helper.
//
// `web_fetch` fetches a remote page, persists its full
// body into the workspace ACI (webpage source), and then — for large pages —
// summarize it into a compact, fidelity-preserving digest so only the digest
// (not the full body) re-enters the main conversation on every ReAct step. The
// full text stays durable in the ACI cache and is re-readable verbatim via
// `aci_context_get` / `read <cache_path>`.
//
// Two reusable pieces live here:
//   - `cacheWebpage` / `setWebpageSummary`: write the full body to
//     `.a5/aci/webpage-cache/<slug>.txt` + upsert the `webpage:<slug>` node.
//   - `summarizeFetched`: the length-gated digest. Default-on, code-controlled;
//     there is NO model-facing full-text switch. Summarization failures degrade
//     to a truncated prefix and NEVER fail the original fetch.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import type { AciContextNode } from '@a5/sdk';
import type { BuiltinToolContext } from '../types.js';
import { resolveFetchDigestConfig } from '../../../core/daemon/config.js';
import { FETCH_DIGEST_PROMPT } from '../../../prompts.js';
import { withWebpageCacheWrite, writeWebpageArchiveMeta } from '../../../aci/sources/webpage/cache.js';
import { atomicWriteFile } from '../../../shared/atomic-write.js';

const CACHE_REL = '.a5/aci/webpage-cache';

// ───────────────────────── shared webpage cache ────────────────────────────

/**
 * Where a cached webpage body durably lives, as handed back to the model.
 *
 * `path` is workspace-relative on purpose: every capability
 * profile that can call a fetch tool already holds `read(*)`, so a path closes
 * the permission loop without a dedicated resolver tool. `revision` is the
 * context node's `updated_at` — the *body* revision, not the summary's.
 */
export interface CachedWebpage {
  id: string;
  path: string;
  revision: string;
}

/**
 * Write `body` into `<ws>/.a5/aci/webpage-cache/<slug>.txt` and upsert a
 * `webpage:<slug>` context node so future turns can find it via
 * `aci_context_list({source: "webpage"})` without another network round-trip.
 *
 * Reuses the inbox source's legacy slug when it is free or identifies this URL.
 * Actual slug collisions allocate a hash-suffixed identity; a bounded per-URL
 * sidecar preserves it across URL variants and restarts. `summary` (the page
 * title on the first write; the digest after summarization) is the node summary.
 * Returns the node id + re-readable location, or `null` when the URL can't be
 * slugified.
 */
export async function cacheWebpage(
  ctx: BuiltinToolContext,
  url: string,
  body: string,
  summary: string | undefined,
): Promise<CachedWebpage | null> {
  const workspaceRoot = path.resolve(ctx.session.workspace.root);
  const workspaceId = ctx.session.meta.workspace_id;
  return withWebpageCacheWrite(workspaceRoot, url, async (slug, canonicalUrl) => {
    ctx.abort?.throwIfAborted();

    const cacheDir = path.join(workspaceRoot, CACHE_REL);
    await fs.mkdir(cacheDir, { recursive: true });
    const cacheRel = path.join(CACHE_REL, `${slug}.txt`);
    await atomicWriteFile(path.join(workspaceRoot, cacheRel), body, { signal: ctx.abort });
    const fetchedAt = new Date().toISOString();

    // Persist the source URL (+ title) so `_a5/aci/browse` can hand frontends the
    // real page to open and a proper label — the context_node row only carries the
    // cache path, and this fetch path never writes the webpage inbox/archive that
    // would otherwise hold the URL. Best-effort: never fail the cache over it.
    await writeWebpageArchiveMeta(workspaceRoot, slug, {
      url: canonicalUrl,
      ...(summary ? { title: summary } : {}),
      content_text: body,
      fetched_at: fetchedAt,
    }).catch((err) => {
      ctx.log('warn', `web cache meta write failed: ${(err as Error).message}`, { url });
    });

    const id = `webpage:${slug}`;
    const node: AciContextNode = {
      id,
      path: cacheRel,
      source: 'webpage',
      created_at: fetchedAt,
      updated_at: fetchedAt,
      mentioned: [],
      ...(summary ? { summary } : {}),
    };
    await ctx.aciFor(workspaceId).upsertContext(node);
    return { id, path: cacheRel, revision: fetchedAt };
  }, undefined, ctx.abort);
}

/**
 * Replace the digest into an already-cached `webpage:<slug>` node's `summary`
 * field without rewriting the cache file. No-op when the node is gone. The
 * rest of the node (path / created_at / mentioned) is preserved by reading the
 * live row first. Best-effort by contract — callers swallow failures.
 *
 * A digest write moves `summary_updated_at` only; `updated_at` stays pinned to
 * the body revision written by {@link cacheWebpage}. That is the same
 * discipline Diff Engine's summary refresh follows (`patch` with `summary` +
 * `summary_updated_at`), and two things depend on it:
 *   -derives summary staleness from
 *     `summary_updated_at < updated_at` — bumping `updated_at` here would mark
 *     every freshly digested page stale the moment it was written.
 *   - Binds a webpage citation by matching the archive
 *     envelope's `fetched_at` against the node's body revision. The digest
 *     touches neither the cache file nor the archive, so moving `updated_at`
 *     would break that binding and permanently demote normal fetched pages to
 *     `unverified` (i.e. non-citable by the Wiki).
 */
export async function setWebpageSummary(
  ctx: BuiltinToolContext,
  nodeId: string,
  summary: string,
): Promise<void> {
  ctx.abort?.throwIfAborted();
  const store = ctx.aciFor(ctx.session.meta.workspace_id);
  await store.annotateContext(nodeId, summary);
}

// ───────────────────────── length-gated digest ─────────────────────────────

/**
 * How a fetch tool's `content` relates to the page it came from.
 *
 * Replaces the old `summarized: boolean`, which could not tell a digest apart
 * from a hard prefix truncation and reported the latter as `false` — i.e. as if
 * the model were holding the full body.
 *
 *   full   — `content` IS the complete body (small page, or digest disabled)
 *   digest — `content` is an LLM-written summary of the body
 *   prefix — `content` is the body's leading characters, digest having degraded
 *
 * Anything other than `full` MUST ship a `raw_content_path`: we only replace a
 * body with a derived form once that body is durably re-readable.
 */
export type FetchContentMode = 'full' | 'digest' | 'prefix';

export interface DigestInput {
  /** Provides spawnAutonomous / config / abort / session. */
  ctx: BuiltinToolContext;
  /** The fetched full body (markdown / text / html). */
  body: string;
  url: string;
  format: 'markdown' | 'text' | 'html';
  title?: string;
  /** The querying agent's stated intent for this fetch (optional). */
  goal?: string;
}

export type DigestOutcome =
  /** Small page / digest disabled — returned verbatim, no LLM call. */
  | { kind: 'full'; content: string; fullLength: number }
  /** Large page → summarized into a digest by the subagent. */
  | { kind: 'summary'; content: string; fullLength: number }
  /** Subagent failed / returned empty → truncated original prefix. */
  | { kind: 'fallback_prefix'; content: string; fullLength: number };

/** Map a digest outcome onto the model-facing content mode. */
export function contentModeOf(outcome: DigestOutcome): FetchContentMode {
  switch (outcome.kind) {
    case 'summary':
      return 'digest';
    case 'fallback_prefix':
      return 'prefix';
    case 'full':
      return 'full';
  }
}

/**
 * Length-gated, fidelity-preserving digest. The decision to
 * summarize is taken entirely in code from `config.fetch_digest` — there is no
 * model-facing per-call full-text switch.
 *
 *   - `enabled === false` or `body.length <= full_below_chars` → return full
 *     body verbatim (no LLM round-trip).
 *   - otherwise spawn a one-shot, tool-less autonomous subagent (main model,
 *     `permissions: []`) and explicitly waits for the §3.3 prompt result.
 *   - subagent throws or returns empty → degrade to a truncated prefix and log
 *     a warning. NEVER rethrow: the fetch itself already succeeded and the full
 *     text is durable in the ACI cache; the digest is a best-effort bonus.
 */
export async function summarizeFetched(input: DigestInput): Promise<DigestOutcome> {
  const { ctx, body, url, format, title, goal } = input;
  const cfg = resolveFetchDigestConfig(ctx.config?.fetch_digest);
  const fullLength = body.length;

  if (!cfg.enabled || fullLength <= cfg.full_below_chars) {
    return { kind: 'full', content: body, fullLength };
  }

  const prompt = FETCH_DIGEST_PROMPT({
    url,
    format,
    body,
    ...(title ? { title } : {}),
    ...(goal ? { goal } : {}),
  });

  try {
    const handle = await ctx.spawnAutonomous({
      spawnerPlugin: 'harness:fetch_digest',
      workspaceId: ctx.session.meta.workspace_id,
      initialMessages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      // No tools — the page body travels in the initial user message; the
      // subagent only needs to emit the digest text.
      permissions: [],
      reason: `fetch digest for ${url}`,
    });
    const out = await handle.wait({ ...(ctx.abort ? { signal: ctx.abort } : {}) });
    const text = out.final_text?.trim();
    if (text) return { kind: 'summary', content: text, fullLength };
    ctx.log(
      'warn',
      `fetch_digest: subagent returned empty digest for ${url}; falling back to truncated prefix`,
    );
  } catch (err) {
    ctx.log(
      'warn',
      `fetch_digest: subagent failed for ${url}: ${(err as Error).message}; falling back to truncated prefix`,
    );
  }

  return {
    kind: 'fallback_prefix',
    content: body.slice(0, cfg.full_below_chars),
    fullLength,
  };
}
