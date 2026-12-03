// Tool-call → permission-rule helpers.
//
// `formatRuleString` lives in `core/permissions/matcher.ts`; this file adds
// **suggestion** logic — given a concrete tool call, what `pattern` should we
// offer as a sensible "always allow this kind of thing" rule.
//
// All three suggestions are emitted in the **JSON-with-globs** pattern
// grammar that `matcher.ts` parses (see its header). That keeps every
// pattern persisted to `permissions.json` in one consistent shape:
//
//   exact      — stable JSON of the permission identity args, identical to
//                what `formatRuleString` queries for the live call. For
//                content-bearing mutations this intentionally excludes the
//                content while retaining the durable target identity.
//   pattern    — JSON object with one or more glob-bearing strings. Matches
//                via the JSON subset semantics in `matcher.ts`: keys the
//                pattern names must exist on the call and recurse, extra
//                keys on the call are tolerated.
//   wholeTool  — `tool(*)`. The `*` here is the matcher's "any args"
//                short-circuit, not a JSON value, by design.
//
// v0 heuristics (kept simple; the GUI shows the suggestion + lets the user
// edit it before saving):
//   bash({command})  → bash({"command":"<first-word>**"})
//   read/edit/write({path}) → <tool>({"path":"<dirname>/**"})
//   memory_edit({scope,path}) → memory_edit({"scope":...,"path":"<dirname>/**"})
//   workspace_wiki_page_edit({page_id}) → same page identity
//   aci_context_annotate({id,summary}) → same context identity
//   <ns>.<tool>(...) → <ns>.<tool>(*)                  whole-tool allow
//   <ns>.<tool>      → same (no args)
//
// Why `**` (not `*`) for bash: matcher.ts compiles `*` inside a JSON string
// as `[^/:]*` (won't cross `/` or `:`) and `**` as `[\s\S]*`. Real bash
// command strings almost always carry path arguments (`cat /Users/...`),
// times (`echo 12:00`), URLs, heredoc bodies, etc., so a single-`*` tail
// like `cat*` would miss common calls. `**` matches all of those characters,
// including heredoc newlines. Top-level command newlines are independently
// split and permission-checked by `bash-split.ts` — and `runtime.ts` denies
// the store's allow fast path to the multi-line shapes segmentation cannot
// vouch for (an unsplittable command, or a segment whose here-doc body bash
// expands into a command) — so this does not turn a later command into part
// of the first one's grant.

import * as path from 'node:path';
import { stableStringify } from '../../core/permissions/matcher.js';

export interface PatternSuggestions {
  exact: string;
  pattern: string;
  wholeTool: string;
}

export function suggestPatterns(
  toolName: string,
  args: Record<string, unknown>,
): PatternSuggestions {
  // Normalise: anything that isn't a plain JSON object collapses to `{}` so
  // the rest of this function can rely on a real key/value bag. Callers
  // already type `args` as `Record<string, unknown>`, but the runtime ACP
  // payload could in principle hand us a primitive.
  const obj = permissionArgsForTool(toolName, args);

  const argStr = stableStringify(obj);
  const exact =
    Object.keys(obj).length === 0 ? toolName : `${toolName}(${argStr})`;
  const wholeTool = `${toolName}(*)`;

  let pattern: string;
  if (toolName === 'bash') {
    const cmd = typeof obj['command'] === 'string' ? (obj['command'] as string) : '';
    const firstWord = cmd.trim().split(/\s+/)[0] ?? '';
    // `{"command":"<firstWord>**"}` — the `**` lives inside a JSON string
    // literal, so matcher.ts compiles it as a permissive glob (`[\s\S]*`)
    // that matches across `/`, `:`, and heredoc newlines. We use `**` (not
    // `*`) because real bash commands routinely carry path / URL / time
    // arguments and heredoc bodies; a `*` tail would silently miss them and
    // re-prompt.
    // Subset semantics let the call carry extra keys (e.g. `cwd`) without
    // tightening the pattern to enumerate them.
    pattern = firstWord
      ? `bash(${stableStringify({ command: `${firstWord}**` })})`
      : wholeTool;
  } else if (
    toolName === 'read' ||
    toolName === 'edit' ||
    toolName === 'write' ||
    toolName === 'memory_edit'
  ) {
    const p = typeof obj['path'] === 'string' ? (obj['path'] as string) : '';
    // `**` matches across `/` and `:`, so `<dir>/**` correctly covers every
    // file under the directory the user just authorised.
    const patternArgs = toolName === 'memory_edit' && typeof obj['scope'] === 'string'
      ? { scope: obj['scope'], path: directoryGlob(p) }
      : { path: directoryGlob(p) };
    pattern = p
      ? `${toolName}(${stableStringify(patternArgs)})`
      : wholeTool;
  } else {
    pattern = wholeTool;
  }
  return { exact, pattern, wholeTool };
}

/**
 * Project content-bearing mutation calls onto their permission identity.
 * The full call remains available to the ACP permission card as rawInput.
 */
export function permissionArgsForTool(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const obj = isPlainObject(args) ? args : {};
  if (toolName === 'memory_edit') {
    if (typeof obj['path'] !== 'string') return {};
    return {
      ...(typeof obj['scope'] === 'string' ? { scope: obj['scope'] } : {}),
      path: obj['path'],
    };
  }
  if (toolName === 'workspace_wiki_page_edit') {
    return typeof obj['page_id'] === 'string' ? { page_id: obj['page_id'] } : {};
  }
  if (toolName === 'aci_context_annotate') {
    return typeof obj['id'] === 'string' ? { id: obj['id'] } : {};
  }
  if (toolName !== 'edit' && toolName !== 'write') return obj;
  return typeof obj['path'] === 'string' ? { path: obj['path'] } : {};
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function directoryGlob(filePath: string): string {
  const directory = path.dirname(filePath);
  if (directory === '.') return '**';
  return directory.endsWith(path.sep)
    ? `${directory}**`
    : `${directory}${path.sep}**`;
}
