// @a5/sdk/permission

/**
 * Single rule in `.a5/permissions.json`.
 *
 * `pattern` syntax (glob-style):
 *   - `<tool>(<arg-glob>)` — match tool by name and an argument pattern, e.g.
 *       `bash(git diff:*)`, `read(/Users/x/**)`, `bash(rm -rf:*)`
 *   - `<tool>(*)`         — whole-tool allow
 *   - `<tool>`            — same as `<tool>(*)`, shorthand
 *   - Bare MCP tool name like `mcp__notion__search_pages` matches the exact tool
 *
 * Matching priority: deny > allow; within the same effect, first-match-wins.
 */
export interface PermissionRule {
  effect: 'allow' | 'deny';
  pattern: string;
}
