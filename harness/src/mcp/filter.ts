// MCP tool filter.
//
// Two layers stack:
//   - workspace: `.a5/mcp.json` top-level `allowedTools` / `blockedTools`
//   - session:   `session.json.mcp_filter` (not wired in v0 — reserved)
//
// Match semantics (已对齐 #10):
//   - any layer's `block` wins (deny > allow)
//   - if a layer specifies `allowedTools`, the tool name MUST match → intersect
//   - if neither layer mentions it, it's allowed
//
// Patterns use the same glob style as `core/permissions/matcher.ts`
// (`*` matches one segment, `**` matches across `.`).

import { compileArgGlob } from '../core/permissions/matcher.js';

export interface FilterLayer {
  allowedTools?: readonly string[];
  blockedTools?: readonly string[];
}

export interface FilterContext {
  workspace?: FilterLayer;
  session?: FilterLayer;
}

export function isAllowed(fullName: string, ctx: FilterContext): boolean {
  if (ctx.workspace && matchAny(ctx.workspace.blockedTools, fullName)) return false;
  if (ctx.session && matchAny(ctx.session.blockedTools, fullName)) return false;
  if (ctx.workspace?.allowedTools?.length && !matchAny(ctx.workspace.allowedTools, fullName)) {
    return false;
  }
  if (ctx.session?.allowedTools?.length && !matchAny(ctx.session.allowedTools, fullName)) {
    return false;
  }
  return true;
}

function matchAny(patterns: readonly string[] | undefined, name: string): boolean {
  if (!patterns || patterns.length === 0) return false;
  for (const p of patterns) {
    if (p === name) return true;
    if (compileArgGlob(p).test(name)) return true;
  }
  return false;
}
