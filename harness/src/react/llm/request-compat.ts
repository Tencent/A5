// Request-body quirk compatibility for anthropic-compatible gateways
// the request-side sibling of `sse-compat.ts`.
//
// Some gateways accept a narrower request shape than the Anthropic Messages API
// documents. The repairs here rewrite the outgoing params **immediately before
// the call**, so nothing is persisted: the session's system-prompt snapshot, the
// context pipeline's assembled messages, and `config.json` all stay untouched.
//
// Every repair is opt-in via `llm.compat.*`. With no flag set the params object
// is returned by reference and the request body is byte-for-byte unchanged.

import type Anthropic from '@anthropic-ai/sdk';

/** The `system` shapes A5 sends: a plain string, or prompt-cache text blocks. */
type SystemPrompt = string | Anthropic.Messages.TextBlockParam[];

/** Resolved request-body repairs for one client. */
export interface RequestCompatOptions {
  /** Join block-shaped `system` into one string (`llm.compat.flatten_system_blocks`). */
  flattenSystemBlocks?: boolean;
}

/** True when at least one repair is enabled — i.e. rewriting params is warranted. */
export function hasRequestCompat(opts: RequestCompatOptions): boolean {
  return opts.flattenSystemBlocks === true;
}

/**
 * Collapse a block-shaped `system` into a single `\n\n`-joined string
 * (`llm.compat.flatten_system_blocks`).
 *
 * A plain string is returned unchanged (same reference). An array is joined from
 * its `text` blocks; empty-text blocks are dropped first so a skipped section
 * cannot leave a run of blank lines, and a result with no text at all becomes
 * `undefined` so callers omit the key entirely rather than sending `system: ""`.
 *
 * Lossy by construction: `cache_control` lives on the block, so flattening drops
 * the prompt-cache breakpoint. That is the intended trade — a gateway that
 * cannot parse the array cannot honor the breakpoint either.
 */
export function flattenSystemBlocks(
  system: SystemPrompt | undefined,
): string | undefined {
  if (system === undefined || typeof system === 'string') return system;
  const texts: string[] = [];
  for (const block of system) {
    // Defensive `type` check: the parameter is typed as text blocks, but this
    // runs on assembled request data, and silently stringifying a non-text
    // block would put `[object Object]` into the system prompt.
    if (block?.type !== 'text') continue;
    const text = typeof block.text === 'string' ? block.text : '';
    if (text.length > 0) texts.push(text);
  }
  if (texts.length === 0) return undefined;
  return texts.join('\n\n');
}

let warnedFlattenSystemBlocks = false;

/**
 * Return `params` with the enabled request-body repairs applied, or `params`
 * itself when nothing changes.
 *
 * Generic over `{ system?: … }` so it covers both `streamMessage` and
 * `countMessageTokens` params without either type importing the other. Callers
 * should only invoke it when {@link hasRequestCompat} is true, so a default
 * config never reaches this code path.
 */
export function applyRequestCompat<T extends { system?: SystemPrompt }>(
  params: T,
  opts: RequestCompatOptions,
): T {
  if (opts.flattenSystemBlocks !== true) return params;
  if (params.system === undefined || typeof params.system === 'string') {
    return params;
  }
  if (!warnedFlattenSystemBlocks) {
    warnedFlattenSystemBlocks = true;
    // Not silent: rewriting the system prompt shape is worth one line, so a
    // genuinely wrong flag is visible instead of quietly reshaping every call.
    console.warn(
      '[a5] llm.compat.flatten_system_blocks: joining block-shaped system into one string (drops prompt-cache breakpoints on system)',
    );
  }
  const flattened = flattenSystemBlocks(params.system);
  // `system: undefined` (empty after flattening) is what every call site's
  // `!== undefined` guard reads to omit the key, so assign it rather than
  // deleting — the property type is optional either way.
  return { ...params, system: flattened };
}
