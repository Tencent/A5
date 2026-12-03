// Bash compound-command splitter.
//
// `splitBashSegments(cmd)` slices a single `bash({"command":...})` payload
// along the shell meta-operators that compose multiple commands into one
// string:
//
//     &&   ||;   |   &
//
// Each split site sits *between* two segments; the operator itself is
// dropped from the output. Each returned segment is trimmed of surrounding
// whitespace; empty trailing segments (e.g. a dangling `;`) are dropped.
//
// The hard part is *not* splitting at meta-operators that live inside
// quoting / nesting structures, because that would change the meaning of
// the user's command:
//
//   * single-quoted strings   '…'         (no escapes inside; only ' ends)
//   * double-quoted strings   "…"         (\" / \\ / \$ / \` / \newline)
//   * command substitution    $( … )      (recursively quoted/nested)
//   * here-docs               <<EOF … EOF (inert until terminator line)
//   * subshells               ( … )       (recursively quoted/nested)
//   * shell comments          # …          (inert until newline)
//
// `( subshell )` is treated as a *single* segment: we emit the whole
// `(…)` form (including the parens) as one segment so the matcher can
// decide on it as an opaque unit. We deliberately do NOT split inside the
// subshell — splitting would let users grant `(rm -rf /)` by approving an
// `echo` segment somewhere outside.
//
// On unrecoverable parse problems (unclosed quote, unclosed `$(…)`,
// unclosed `(...)` subshell, unclosed heredoc) we throw `BashParseError`.
// The caller is expected to fall back to "ask the user about the whole
// string as one segment" with `parseFailed: true`.
//
// Heredoc handling note: shell heredoc terminators sit on their own line
// (optionally tab-indented for `<<-`). We parse heredoc bodies as inert
// text from the *next newline* until a line that consists solely of the
// terminator (with optional leading tabs for `<<-`). For multi-heredoc
// commands like `cmd <<A <<B …`, each is consumed in declared order.
//
// "Inert" is about *segmentation*, not about execution: a heredoc body is
// never a separate command, but bash still expands it unless the terminator
// word was quoted (`<<'EOF'` / `<<"EOF"`). An *unquoted* terminator means
// bash resolves parameter, command and arithmetic expansions in the body, so
// `cat <<EOF … $(rm -rf ~) … EOF` runs `rm` even though the whole thing is
// one segment. `splitBashSegmentsDetailed` flags such segments so the
// permission runtime can refuse to clear them from a stored allow — see
// `expandingHeredoc` below.
//
// Backticks are ordinary characters here: no special boundary, escape, or
// inner-process-substitution scan. Their execution semantics belong to the Agent.
//
// This is a *grammar approximation* — bash's real parser is much more
// permissive (process substitution `<( … )`, brace expansion, `;;` in
// case bodies, etc.). For the permission-gate use case we err on the
// side of throwing rather than silently mis-segmenting; throwing routes
// through the fail-safe "ask about whole string" path, which is safe.

export class BashParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BashParseError';
  }
}

/**
 * True when the physical newline at `newlineIndex` is a bash line
 * continuation rather than a separator.
 */
function isEscapedPhysicalNewline(
  source: string,
  newlineIndex: number,
  contentStart: number,
): boolean {
  let backslashCount = 0;
  for (
    let i = newlineIndex - 1;
    i >= contentStart && source[i] === '\\';
    i -= 1
  ) {
    backslashCount += 1;
  }
  // Bash removes backslash-newline only when the newline is preceded by an
  // odd-length run. With an even run, the backslashes pair off and the
  // physical newline remains a shell separator.
  return backslashCount % 2 === 1;
}

/**
 * Bash starts a comment when an unquoted `#` begins a shell word. At the top
 * level operators have already flushed `buf`; nested scanners pass
 * their source range directly, so control/redirection metacharacters are also
 * word boundaries here. Ignore escaped physical newlines when locating the
 * previous logical character: `foo\<newline>#bar` remains one word, while
 * `foo <blank>\<newline>#comment` starts a comment.
 */
function isShellCommentStart(
  source: string,
  hashIndex = source.length,
  contentStart = 0,
): boolean {
  let i = hashIndex - 1;
  while (
    i >= contentStart + 1
    && source[i] === '\n'
    && isEscapedPhysicalNewline(source, i, contentStart)
  ) {
    // Remove only the trailing backslash-newline pair. Any preceding paired
    // backslashes represent a literal backslash and therefore remain the
    // previous logical word character.
    i -= 2;
  }
  if (i < contentStart) return true;
  const prev = source[i]!;
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === '\n' ||
    prev === ';' ||
    prev === '|' ||
    prev === '&' ||
    prev === '(' ||
    prev === '<' ||
    prev === '>'
  );
}

/** Return the next newline (kept for normal scanning), or EOF. */
function skipShellComment(source: string, hashIndex: number): number {
  const newline = source.indexOf('\n', hashIndex + 1);
  return newline < 0 ? source.length : newline;
}

interface PendingHeredoc {
  /** Terminator word (already stripped of any quoting). */
  terminator: string;
  /** `<<-` strips leading tabs from terminator-line match. */
  stripTabs: boolean;
  /**
   * True when the terminator word was written *unquoted*, which is what makes
   * bash expand the body; `<<'EOF'` / `<<"EOF"` keep it literal. (Bash also
   * accepts `<<\EOF` as quoted, but `parseHeredocDecl` doesn't recognise that
   * form as a heredoc at all — see there.)
 */
  expands: boolean;
}

/**
 * True when `body` contains an expansion that bash resolves by running a
 * command. Only meaningful for bodies bash actually expands.
 *
 * The three prefixes are exhaustive for command execution because an expanded
 * heredoc body is subject to exactly parameter, command and arithmetic
 * expansion — no word splitting, no globbing, no ANSI-C quoting:
 *
 *   `$(` command substitution, and `$((` arithmetic (which can only reach a
 *         command through a nested `$(` / backtick anyway)
 *   `` ` `` legacy command substitution
 *   `${` parameter expansion. Conservative: the forms that can execute nest a
 *         `$(` we already match (`${x:=$(cmd)}`), except `${x@P}` (bash ≥ 4.4)
 *         which re-expands the *value* of `x` as a prompt string — text this
 *         parser never sees, so we don't try to prove it harmless.
 *
 * A bare `$x` cannot execute anything: its value is not re-evaluated.
 *
 * Escaped occurrences (`\$(date)`) are not expanded by bash but still match
 * here. That direction only costs an extra prompt, so we don't track it.
 */
function hasExecutableExpansion(body: string): boolean {
  return body.includes('$(') || body.includes('`') || body.includes('${');
}

export interface BashSegment {
  /** Segment text, trimmed — exactly what the matcher will be asked about. */
  text: string;
  /**
   * True when the segment carries a here-doc body that bash expands *and*
   * whose text can reach a command (see `hasExecutableExpansion`). Such a
   * segment executes commands the splitter never surfaced on their own, so
   * the permission runtime must not clear it from a stored `allow`.
 */
  expandingHeredoc: boolean;
}

/**
 * Split a bash command string at top-level meta-operators, keeping the
 * per-segment metadata the permission runtime needs.
 *
 * @throws {BashParseError} on unclosed quotes / nesting / heredoc.
 */
export function splitBashSegmentsDetailed(cmd: string): BashSegment[] {
  const out: BashSegment[] = [];
  let buf = '';
  let bufExpandingHeredoc = false;
  // FIFO of heredocs declared on the *current* logical line; consumed in
  // order at the next newline.
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;
  const n = cmd.length;

  const pushSegment = () => {
    const seg = buf.trim();
    if (seg.length > 0) {
      out.push({ text: seg, expandingHeredoc: bufExpandingHeredoc });
    }
    buf = '';
    bufExpandingHeredoc = false;
  };

  while (i < n) {
    const c = cmd[i] ?? '';
    const c2 = cmd.slice(i, i + 2);

    // ── shell comment: ignore everything through end-of-line ─────────
    //
    // This must run before heredoc/operator recognition. Otherwise text
    // such as `echo ok # <<EOF` registers a fake heredoc and causes later
    // top-level commands to be swallowed into the first permission segment.
    // Keep the newline for the normal separator/heredoc-body path below.
    if (c === '#' && isShellCommentStart(buf)) {
      i = skipShellComment(cmd, i);
      continue;
    }

    // ── meta-operator splits (top level only) ─────────────────────────
    if (c2 === '&&' || c2 === '||') {
      pushSegment();
      i += 2;
      continue;
    }
    if (c === ';' || c === '|') {
      pushSegment();
      i += 1;
      continue;
    }
    if (c === '&') {
      // `&` is *usually* a background-job operator (split point), but bash
      // also uses it inside several redirection idioms where it is NOT a
      // separator and must stay attached to the surrounding token:
      //
      //   N>&M  / N<&M fd duplicate  (e.g. `2>&1`, `<&0`, `>&-`)
      //   >&word shorthand for `1>&word`  (e.g. `>&2`, `>&file`)
      //   <&word shorthand for `0<&word`
      //   &>file / &>>file bash-only "redirect both stdout+stderr"
      //
      // The disambiguator is simple because bash requires `&` be glued to
      // the `>`/`<` with no whitespace in these forms:
      //
      //   * `&` immediately follows `>` or `<`  → fd-duplicate (`>&` / `<&`).
      //     `buf` ends with that `>` or `<` (possibly with a numeric fd
      //     prefix that we don't need to inspect).
      //   * `&` immediately precedes `>`        → `&>` / `&>>` redirect.
      //
      // Anything else — including `cmd &  other`, `cmd & other`, EOF after
      // `&` — is the background-job operator and a split point.
      const prev = buf.length > 0 ? buf[buf.length - 1] : '';
      const next = i + 1 < n ? cmd[i + 1] : '';
      if (prev === '>' || prev === '<' || next === '>') {
        // Part of a redirection — keep `&` attached to the current segment.
        buf += '&';
        i += 1;
        continue;
      }
      // `&` as background operator is also a split point. We don't try
      // to distinguish `&` from `&&` here because `&&` is matched above.
      pushSegment();
      i += 1;
      continue;
    }

    // ── newline: top-level command separator ──────────────────────────
    //
    // Shell treats unescaped \n as a command terminator (same role as `;`).
    // Quoting / heredoc bodies / `$(...)` already short-circuit
    // above, so by the time we get here a `\n` is genuinely top-level.
    //
    // Pending heredocs declared on the same logical line consume their
    // bodies first — the body itself doesn't separate commands.
    if (c === '\n') {
      if (pendingHeredocs.length > 0) {
        // Consume each declared heredoc body in declaration order. The
        // body is appended to `buf` so the *current* segment retains its
        // heredoc text; the segment then ends after all bodies are drained.
        i += 1; // step past the \n that began the body
        while (pendingHeredocs.length > 0) {
          const h = pendingHeredocs.shift() as PendingHeredoc;
          const consumed = consumeHeredocBody(cmd, i, h);
          buf += '\n' + consumed.text;
          if (h.expands && hasExecutableExpansion(consumed.text)) {
            bufExpandingHeredoc = true;
          }
          i = consumed.nextIdx;
        }
        // After bodies are drained, the next byte is a fresh logical line —
        // close out the current segment so subsequent commands stand alone.
        pushSegment();
        continue;
      }
      // Plain newline → segment break.
      pushSegment();
      i += 1;
      continue;
    }

    // ── single-quoted string ──────────────────────────────────────────
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) throw new BashParseError("unclosed single quote");
      buf += cmd.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // ── double-quoted string ──────────────────────────────────────────
    if (c === '"') {
      const end = scanDoubleQuoted(cmd, i);
      buf += cmd.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // zsh =(...) and Bourne <(...)/>(...) execute commands inside words.
    // They are outside this approximation's grammar. Reuse the established
    // whole-command fail-safe instead of letting a first-word allow clear it.
    if ((c === '=' || c === '<' || c === '>') && cmd[i + 1] === '(') {
      throw new BashParseError('unsupported process substitution');
    }

    // ── $( … ) command substitution ───────────────────────────────────
    if (c === '$' && cmd[i + 1] === '(') {
      const end = scanDollarParen(cmd, i);
      buf += cmd.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // ── ( subshell ): emit whole `(...)` as one segment ───────────────
    //
    // Subshell only counts when it sits at a "command position" — i.e.
    // after a meta-operator boundary, with only whitespace before it in
    // the current segment. Otherwise `(` could be part of a function
    // declaration `name() { … }` (not currently supported) or an arith
    // `((…))`. We special-case `((…))` below.
    if (c === '(' && cmd[i + 1] === '(') {
      const end = scanArith(cmd, i);
      buf += cmd.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (c === '(' && /^\s*$/.test(buf)) {
      const end = scanSubshell(cmd, i);
      // Emit whatever leading whitespace is in `buf`, then the entire
      // subshell as one segment, then continue.
      buf = ''; // discard whitespace-only buf
      // A subshell body is opaque: we never parse heredocs inside it, so this
      // flag speaks only for heredocs declared at *this* level.
      out.push({ text: cmd.slice(i, end + 1).trim(), expandingHeredoc: false });
      i = end + 1;
      // Skip a trailing meta-operator if any so the *next* segment is
      // cleanly framed (handled by main loop on next iter).
      continue;
    }

    // ── here-doc declaration: `<<` or `<<-` followed by a word ────────
    if (c2 === '<<') {
      const decl = parseHeredocDecl(cmd, i);
      if (decl) {
        buf += cmd.slice(i, decl.nextIdx);
        pendingHeredocs.push({
          terminator: decl.terminator,
          stripTabs: decl.stripTabs,
          expands: decl.expands,
        });
        i = decl.nextIdx;
        continue;
      }
      // Not a heredoc (e.g. `<<<` here-string) — fall through.
    }

    // ── escape: backslash quotes the next character ───────────────────
    if (c === '\\' && i + 1 < n) {
      buf += cmd.slice(i, i + 2);
      i += 2;
      continue;
    }

    // Default: copy verbatim.
    buf += c;
    i += 1;
  }

  // Any pending heredocs at EOF means the user never typed the
  // terminator. Treat as parse error.
  if (pendingHeredocs.length > 0) {
    throw new BashParseError(`unclosed heredoc (terminator: ${pendingHeredocs[0]?.terminator})`);
  }

  pushSegment();
  return out;
}

/**
 * Segment texts only. Callers that make permission decisions want
 * `splitBashSegmentsDetailed` instead.
 *
 * @throws {BashParseError} on unclosed quotes / nesting / heredoc.
 */
export function splitBashSegments(cmd: string): string[] {
  return splitBashSegmentsDetailed(cmd).map((seg) => seg.text);
}

// ───────────────────────────────────────────────────────────────────────
// Internal scanners — each returns the index of the *closing* delimiter
// (inclusive). Throw BashParseError on EOF before close.
// ───────────────────────────────────────────────────────────────────────

function scanDoubleQuoted(s: string, start: number): number {
  // s[start] === '"'
  let i = start + 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      i = scanDollarParen(s, i) + 1;
      continue;
    }
    if (c === '"') return i;
    i += 1;
  }
  throw new BashParseError('unclosed double quote');
}

function scanDollarParen(s: string, start: number): number {
  // s[start] === '$' and s[start+1] === '('
  let i = start + 2;
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    const c2 = s.slice(i, i + 2);
    if (c === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (c === '#' && isShellCommentStart(s, i, start + 2)) {
      i = skipShellComment(s, i);
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new BashParseError("unclosed single quote inside \\$()");
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i = scanDoubleQuoted(s, i) + 1;
      continue;
    }
    if ((c === '=' || c === '<' || c === '>') && s[i + 1] === '(') {
      throw new BashParseError('unsupported process substitution');
    }
    if (c2 === '$(') {
      i = scanDollarParen(s, i) + 1;
      continue;
    }
    if (c === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  throw new BashParseError('unclosed $( … ) command substitution');
}

function scanArith(s: string, start: number): number {
  // s[start..start+2] === '(('. Closes at matching `))`.
  let i = start + 2;
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    const c2 = s.slice(i, i + 2);
    if (c === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (c2 === '((') {
      depth += 1;
      i += 2;
      continue;
    }
    if (c2 === '))') {
      depth -= 1;
      if (depth === 0) return i + 1; // include the second ')'
      i += 2;
      continue;
    }
    i += 1;
  }
  throw new BashParseError('unclosed (( … )) arithmetic expansion');
}

function scanSubshell(s: string, start: number): number {
  // s[start] === '('. Closes at matching unquoted `)`.
  let i = start + 1;
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    const c2 = s.slice(i, i + 2);
    if (c === '\\' && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (c === '#' && isShellCommentStart(s, i, start + 1)) {
      i = skipShellComment(s, i);
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) throw new BashParseError("unclosed single quote inside subshell");
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i = scanDoubleQuoted(s, i) + 1;
      continue;
    }
    if ((c === '=' || c === '<' || c === '>') && s[i + 1] === '(') {
      throw new BashParseError('unsupported process substitution');
    }
    if (c2 === '$(') {
      i = scanDollarParen(s, i) + 1;
      continue;
    }
    if (c === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  throw new BashParseError('unclosed ( … ) subshell');
}

interface HeredocDecl {
  terminator: string;
  stripTabs: boolean;
  /** False when the terminator word was quoted — see `PendingHeredoc.expands`. */
  expands: boolean;
  /** Index right after the terminator word in the input string. */
  nextIdx: number;
}

/**
 * Parse a here-doc declaration starting at `cmd[i] === '<' && cmd[i+1] === '<'`.
 * Returns `null` when the construct after `<<` is not a heredoc (e.g.
 * `<<<` here-string, or a redirection without a word). When recognised,
 * returns the terminator word + `<<-` flag + expansion flag + cursor advance.
 *
 * The terminator may be quoted (`'EOF'`, `"EOF"`); we strip the quotes for
 * body-end matching but keep the *fact* that it was quoted, because that is
 * what decides whether bash expands the body. The bare-word branch below
 * accepts no quote or backslash characters, so a bare match is genuinely
 * unquoted; partially quoted forms like `<<E'O'F` fail to find their body and
 * land on the `BashParseError` fail-safe instead of being mis-flagged.
 */
function parseHeredocDecl(cmd: string, i: number): HeredocDecl | null {
  // i points at the first '<'
  let j = i + 2;
  // `<<<` is a here-string, not a heredoc.
  if (cmd[j] === '<') return null;
  let stripTabs = false;
  if (cmd[j] === '-') {
    stripTabs = true;
    j += 1;
  }
  // Skip whitespace between `<<[-]` and the terminator word.
  while (j < cmd.length && (cmd[j] === ' ' || cmd[j] === '\t')) j += 1;
  if (j >= cmd.length) return null;

  // Terminator is either a quoted string or a bare word (letters/digits/
  // `_`/`.` etc., stopping at whitespace or shell meta).
  let terminator = '';
  const tc = cmd[j];
  const expands = tc !== "'" && tc !== '"';
  if (tc === "'") {
    const end = cmd.indexOf("'", j + 1);
    if (end < 0) return null;
    terminator = cmd.slice(j + 1, end);
    j = end + 1;
  } else if (tc === '"') {
    const end = scanDoubleQuoted(cmd, j);
    terminator = cmd.slice(j + 1, end);
    j = end + 1;
  } else {
    const m = /^[A-Za-z0-9_.\-]+/.exec(cmd.slice(j));
    if (!m) return null;
    terminator = m[0];
    j += terminator.length;
  }
  if (!terminator) return null;
  return { terminator, stripTabs, expands, nextIdx: j };
}

/**
 * Consume a heredoc body starting at `cmd[start]` (which is the first byte
 * after the newline that began the body). Returns the consumed text
 * (verbatim, including the terminator line and its trailing newline if
 * present) plus the next index to resume at.
 *
 * Body ends at the first line that, after optional leading-tab stripping
 * (when `stripTabs`), equals `terminator`.
 *
 * Throws BashParseError when EOF arrives before the terminator line.
 */
function consumeHeredocBody(
  cmd: string,
  start: number,
  h: PendingHeredoc,
): { text: string; nextIdx: number } {
  let lineStart = start;
  while (lineStart <= cmd.length) {
    // Find end of current line.
    let lineEnd = cmd.indexOf('\n', lineStart);
    const eof = lineEnd < 0;
    if (eof) lineEnd = cmd.length;
    let line = cmd.slice(lineStart, lineEnd);
    if (h.stripTabs) {
      // `<<-` strips leading tabs (only tabs, not spaces) on the
      // terminator line and on body lines.
      let k = 0;
      while (k < line.length && line[k] === '\t') k += 1;
      line = line.slice(k);
    }
    if (line === h.terminator) {
      // Include the terminator line + its newline (if any) in the
      // returned text so callers reconstitute the original command
      // byte-for-byte.
      const next = eof ? cmd.length : lineEnd + 1;
      return { text: cmd.slice(start, next), nextIdx: next };
    }
    if (eof) {
      throw new BashParseError(`unclosed heredoc (terminator: ${h.terminator})`);
    }
    lineStart = lineEnd + 1;
  }
  throw new BashParseError(`unclosed heredoc (terminator: ${h.terminator})`);
}
