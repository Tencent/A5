// Permission rule matcher.
//
// Pattern grammar (v1 — JSON-aware):
//   <tool>                         whole-tool wildcard  (e.g. `bash`)
//   <tool>(<arg-pattern>)          tool + argument pattern
//   <namespaced.tool>              MCP/plugin tool name (e.g. `mcp__notion__search`)
//
// Tool calls have JSON object args. `formatRuleString(name, args)` produces
// a concrete rule string of shape `<tool>({...stable JSON...})`. To make
// patterns ergonomic, `<arg-pattern>` accepts **JSON-with-globs**:
//
//   bash({"command":"git diff*"})
//   read({"path":"/foo/**"})
//   web_fetch({"url":"https://example.com/*","cache":false})
//
// Matching semantics for JSON arg patterns:
//   * inside a JSON string literal       → any run of non-`/` non-`:`
//   ** inside a JSON string literal       → any run of any characters
//   *      / ** as an entire value           → any value at that position
//   object                                    → subset match — every key the
//                                                pattern names must exist on
//                                                the rule and recurse; extra
//                                                keys on the rule are allowed
//   array                                     → same length, recurse pairwise
//   number / boolean / null                   → strict equality
//
// If the `<arg-pattern>` does not parse as JSON-with-globs, we fall back to
// the legacy flat-string glob — same semantics as v0:
//   *      [^/:]* **     [\s\S]*
// This keeps existing patterns like `bash(git diff:*)` and `read(/foo/**)`
// working when they don't try to look like JSON.
//
// `formatRuleString(toolName, args)` builds a concrete rule string that
// `match()` and `query()` consume. Args are stable-JSON-stringified so the
// same call always produces the same rule string.

export interface ParsedPattern {
  tool: string;
  /** undefined → whole-tool match (no arg part). */
  argPattern?: string;
}

const PATTERN_PARSE = /^([^()]+?)(?:\((.*)\))?$/;

export function parsePattern(raw: string): ParsedPattern {
  const trimmed = raw.trim();
  const m = PATTERN_PARSE.exec(trimmed);
  if (!m) throw new Error(`invalid permission pattern: ${raw}`);
  return m[2] === undefined
    ? { tool: m[1]! }
    : { tool: m[1]!, argPattern: m[2] };
}

const REGEX_META = /[.+?^${}()|[\]\\]/;

/**
 * Compile a *flat-string* glob to an anchored RegExp.
 *
 * Used for:
 *   - the legacy fallback path inside `match()` when the arg pattern is not
 *     JSON-with-globs;
 *   - non-permission callers (hook-bus tool-name / path matching, MCP tool
 *     filter) that genuinely do match flat strings, never JSON.
 */
export function compileArgGlob(glob: string): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      // Do not use `.*`: without the `s` flag it stops at newlines, which
      // made `**` *narrower* than `*` (`[^/:]*` happily crosses a newline,
      // since `\n` is neither `/` nor `:`). That inverted the documented
      // "`**` is strictly more permissive" ordering, broke the `star2 ⊇
      // star1` assumption in `autonomous/permission-ceiling.ts`, and left a
      // persisted `python3**` unable to match a heredoc segment.
      //
      // Newline-crossing does not let one grant reach a *top-level* command:
      // bash calls are split at top-level newlines before they reach this
      // matcher, and the two multi-line shapes segmentation cannot vouch for
      // are refused the store's allow fast path — a command the splitter
      // cannot segment at all, and a segment whose here-doc body bash expands
      // into a command (see react/permission/bash-split.ts and
      // react/permission/runtime.ts). Commands nested inside a single segment
      // by other means (`echo $(rm -rf ~)`) are a separate, pre-existing
      // property of the `<firstWord>**` suggestion, unchanged by `**`'s
      // character class.
      re += '[\\s\\S]*';
      i++;
    } else if (c === '*') {
      re += '[^/:]*';
    } else if (REGEX_META.test(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re);
}

// ── JSON-with-globs pattern AST ────────────────────────────────────────────

/**
 * `Wild` represents an entire-value glob:
 *   - `kind: 'star1'` is `*`  → matches any single value (string/number/.../object)
 *   - `kind: 'star2'` is `**` → same, kept distinct only so `subsumes()` can
 *     reason about ceilings; matching-wise the two are equivalent at value
 *     position because we always match against a single JSON value.
 *
 * `StrGlob` is a string node whose text may contain `*` / `**` (character-
 * level globs, compiled via `compileArgGlob`). Plain string literals with no
 * glob metas are also represented as `StrGlob` for uniform handling.
 *
 * Exported for `core/autonomous/permission-ceiling.ts`, which walks the same
 * tree shape to decide ceiling subsumption.
 */
export type GlobNode =
  | { kind: 'wild'; star: 'star1' | 'star2' }
  | { kind: 'str'; glob: string }
  | { kind: 'num'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'array'; items: GlobNode[] }
  | { kind: 'object'; entries: Array<[string, GlobNode]> };

/**
 * Parse a JSON-with-globs pattern string into a `GlobNode` tree, or return
 * `null` if it isn't valid JSON-with-globs (caller should fall back to
 * flat-string glob).
 *
 * Strategy: rewrite `*` / `**` *outside* JSON string literals into sentinel
 * tokens (`"\u0000W1\u0000"` / `"\u0000W2\u0000"`) so that the result parses
 * as ordinary JSON; then walk the resulting JS value to lift the sentinels
 * back into `Wild` nodes and to convert string literals (which kept their
 * `*` characters intact) into `StrGlob` nodes.
 */
const SENTINEL_STAR1 = '\u0000A5_PERM_W1\u0000';
const SENTINEL_STAR2 = '\u0000A5_PERM_W2\u0000';

export function parseJsonGlobPattern(src: string): GlobNode | null {
  // Normalise outside-of-string `*` / `**` into sentinel string literals.
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inStr) {
      out += c;
      if (escaped) {
        escaped = false;
      } else if (c === '\\') {
        escaped = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === '*') {
      if (src[i + 1] === '*') {
        out += JSON.stringify(SENTINEL_STAR2);
        i++;
      } else {
        out += JSON.stringify(SENTINEL_STAR1);
      }
      continue;
    }
    out += c;
  }
  if (inStr) return null; // unterminated string literal — not valid JSON

  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  return liftToGlobNode(parsed);
}

function liftToGlobNode(v: unknown): GlobNode {
  if (v === null) return { kind: 'null' };
  if (typeof v === 'boolean') return { kind: 'bool', value: v };
  if (typeof v === 'number') return { kind: 'num', value: v };
  if (typeof v === 'string') {
    if (v === SENTINEL_STAR1) return { kind: 'wild', star: 'star1' };
    if (v === SENTINEL_STAR2) return { kind: 'wild', star: 'star2' };
    // String pattern — may contain literal `*` / `**` (kept intact during the
    // outside-of-string rewrite). We treat *all* string nodes as glob strings
    // for uniform handling; `compileArgGlob` will produce a literal regex for
    // strings without glob metas.
    return { kind: 'str', glob: v };
  }
  if (Array.isArray(v)) {
    return { kind: 'array', items: v.map(liftToGlobNode) };
  }
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).map(
      ([k, val]) => [k, liftToGlobNode(val)] as [string, GlobNode],
    );
    return { kind: 'object', entries };
  }
  // undefined / function / symbol — JSON.parse can't produce these, but be
  // defensive: treat as a wildcard so we don't crash.
  return { kind: 'wild', star: 'star2' };
}

/** Recursive value match: pattern tree vs concrete rule JSON value. */
function matchGlobNode(node: GlobNode, value: unknown): boolean {
  switch (node.kind) {
    case 'wild':
      return true;
    case 'null':
      return value === null;
    case 'bool':
      return value === node.value;
    case 'num':
      return typeof value === 'number' && value === node.value;
    case 'str': {
      // Coerce primitives to string so `*` can wildcard numeric/boolean
      // values when the pattern declared a string position.
      let s: string;
      if (typeof value === 'string') s = value;
      else if (typeof value === 'number' || typeof value === 'boolean') s = String(value);
      else return false;
      return compileArgGlob(node.glob).test(s);
    }
    case 'array': {
      if (!Array.isArray(value)) return false;
      if (value.length !== node.items.length) return false;
      for (let i = 0; i < node.items.length; i++) {
        if (!matchGlobNode(node.items[i]!, value[i])) return false;
      }
      return true;
    }
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const obj = value as Record<string, unknown>;
      // Subset match: every key the pattern declared must exist & recurse.
      // Extra keys on the rule are tolerated, so users only have to constrain
      // the fields they care about.
      for (const [k, child] of node.entries) {
        if (!(k in obj)) return false;
        if (!matchGlobNode(child, obj[k])) return false;
      }
      return true;
    }
  }
}

/**
 * Test whether a concrete rule string matches a configured pattern.
 *
 *   match('bash({"command":"git diff main"})', 'bash({"command":"git diff*"})') // true
 *   match('bash({"command":"ls"})',           'bash')                          // true (whole-tool)
 *   match('memory_read',                       'memory_read')                  // true
 *   match('bash(rm -rf:/tmp/x)',               'bash(rm -rf:/tmp/**)')         // true (legacy fallback)
 */
export function match(rule: string, pattern: string): boolean {
  const r = parsePattern(rule);
  const p = parsePattern(pattern);
  // Tool names match by exact string (v0 — no tool-name globbing).
  if (r.tool !== p.tool) return false;
  if (p.argPattern === undefined) return true;
  // Trivial wildcards `tool(*)` / `tool(**)` map to "any args".
  if (p.argPattern === '*' || p.argPattern === '**') return true;
  if (r.argPattern === undefined) return false;

  // Preferred path: JSON-with-globs pattern matched against parsed rule JSON.
  const patternTree = parseJsonGlobPattern(p.argPattern);
  if (patternTree !== null) {
    let ruleValue: unknown;
    try {
      ruleValue = JSON.parse(r.argPattern);
    } catch {
      // Rule isn't JSON (legacy string-arg form). Fall through to flat glob.
      return compileArgGlob(p.argPattern).test(r.argPattern);
    }
    return matchGlobNode(patternTree, ruleValue);
  }

  // Fallback: flat-string glob — same semantics as v0.
  return compileArgGlob(p.argPattern).test(r.argPattern);
}

/** Format a tool call as the canonical rule-string for matching/logging. */
export function formatRuleString(
  toolName: string,
  args?: Record<string, unknown>,
): string {
  if (args === undefined || args === null) return toolName;
  return `${toolName}(${stableStringify(args)})`;
}

/**
 * Stable JSON stringify — keys sorted at every object level.
 *
 * Exported so `react/permission/format.ts` (suggestion builder) can produce
 * `exact` strings byte-identical to what `formatRuleString` emits for the
 * live call. If the two ever drift, "always allow this exact call" would
 * silently stop matching its originating tool use.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v as Record<string, unknown>).sort();
      const out: Record<string, unknown> = {};
      for (const k of keys) out[k] = (v as Record<string, unknown>)[k];
      return out;
    }
    return v;
  });
}
