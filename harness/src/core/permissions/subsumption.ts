// Permission-pattern subsumption and autonomous ceiling checks.
//
// Phase 11.5: proper glob-vs-glob subsumption.
// Phase JSON-args: pattern grammar is now JSON-with-globs (see
// `core/permissions/matcher.ts`). When *both* sides parse as
// JSON-with-globs, `subsumes()` walks the pattern trees in lockstep and
// applies `subsumesGlob` (string-level) at each corresponding string
// position. When either side is a flat-string glob (legacy), we keep using
// the v0 token-based DP on raw arg-pattern strings.
//
// Given two patterns (ceiling = `outer`, grant = `inner`), `subsumes(outer,
// inner)` returns true iff every string accepted by `inner`'s regex is also
// accepted by `outer`'s regex.
//
// Flat-string glob semantics:
//   *       = `[^/:]*`     (any run of non-`/` non-`:`)
//   **      = `[\s\S]*`    (any run, crossing `/`, `:` and newlines)
//   <text>  = literal
//
// The token DP below assumes `star2 ⊇ star1`. That only became true when
// `compileArgGlob` moved `**` off `.*`: a bare `.` skips newlines while
// `[^/:]*` does not, so the old `**` was *narrower* than `*` on multi-line
// strings and `subsumes()` could claim a ceiling covered a call that the
// same pattern didn't `match()`. Keep the two in step.
//
// Patterns are tokenized into `Lit(text) | StarOne | StarTwo` sequences;
// `subsumesTokens(out, in)` then recurses over the pair. Memoization keeps it
// polynomial (O(|out|·|in|·avg-lit-length)).

import type { PermissionRule } from '@a5/sdk';
import { parsePattern, parseJsonGlobPattern, type GlobNode } from './matcher.js';

export function matchesAny(grantPattern: string, ceiling: PermissionRule[]): boolean {
  for (const c of ceiling) {
    if (c.effect !== 'allow') continue;
    if (subsumes(c.pattern, grantPattern)) return true;
  }
  return false;
}

/**
 * Scheduled-task grants are derived from a complete concrete tool call.  The
 * ordinary permission matcher deliberately gives object patterns subset
 * semantics, but that would let a later autonomous call append an optional,
 * execution-affecting argument which the user never reviewed.  Keep the
 * ordinary matcher unchanged and add the stricter shape check only at the
 * scheduled-task hard-ceiling boundary.
  */
export function matchesAnyWithExactJsonShape(
  grantPattern: string,
  ceiling: PermissionRule[],
): boolean {
  for (const candidate of ceiling) {
    if (candidate.effect !== 'allow') continue;
    if (!subsumes(candidate.pattern, grantPattern)) continue;
    if (hasExactJsonShape(candidate.pattern, grantPattern)) return true;
  }
  return false;
}

function hasExactJsonShape(outer: string, inner: string): boolean {
  const outerPattern = parsePattern(outer);
  const innerPattern = parsePattern(inner);
  if (outerPattern.tool !== innerPattern.tool) return false;
  // Whole-tool and explicit whole-argument wildcards are intentionally broad;
  // confirmation UIs already flag them as high risk.
  if (
    outerPattern.argPattern === undefined ||
    outerPattern.argPattern === '*' ||
    outerPattern.argPattern === '**'
  ) {
    return true;
  }
  if (innerPattern.argPattern === undefined) return false;
  const outerTree = parseJsonGlobPattern(outerPattern.argPattern);
  const innerTree = parseJsonGlobPattern(innerPattern.argPattern);
  if (outerTree === null || innerTree === null) return false;
  return sameJsonShape(outerTree, innerTree);
}

function sameJsonShape(outer: GlobNode, inner: GlobNode): boolean {
  // An explicit value wildcard intentionally covers any nested shape.
  if (outer.kind === 'wild') return true;
  if (outer.kind === 'object') {
    if (inner.kind !== 'object' || outer.entries.length !== inner.entries.length) {
      return false;
    }
    const innerByKey = new Map(inner.entries);
    return outer.entries.every(([key, child]) => {
      const innerChild = innerByKey.get(key);
      return innerChild !== undefined && sameJsonShape(child, innerChild);
    });
  }
  if (outer.kind === 'array') {
    return (
      inner.kind === 'array' &&
      outer.items.length === inner.items.length &&
      outer.items.every((child, index) =>
        sameJsonShape(child, inner.items[index]!),
      )
    );
  }
  return inner.kind !== 'object' && inner.kind !== 'array';
}

/** True when `outer` covers `inner` — every string `inner` matches, `outer` also matches. */
export function subsumes(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  const o = parsePattern(outer);
  const i = parsePattern(inner);
  if (o.tool !== i.tool) return false;
  // Whole-tool outer covers anything; whole-tool inner is wider than any
  // arg-restricted outer (so outer fails to subsume).
  if (o.argPattern === undefined) return true;
  if (i.argPattern === undefined) return false;
  // Trivial `tool(*)` / `tool(**)` outer covers any args (matches the runtime
  // shortcut in `match()`).
  if (o.argPattern === '*' || o.argPattern === '**') return true;

  // Preferred path: both sides JSON-with-globs → structural subsume.
  const oTree = parseJsonGlobPattern(o.argPattern);
  const iTree = parseJsonGlobPattern(i.argPattern);
  if (oTree !== null && iTree !== null) {
    return subsumesNode(oTree, iTree);
  }

  // Fallback: flat-string glob subsume.
  return subsumesGlob(o.argPattern, i.argPattern);
}

/**
 * Structural subsume on JSON-with-globs trees.
 *
 *   wild         ⊇ anything
 *   str(glob_o)  ⊇ str(glob_i)         iff subsumesGlob(glob_o, glob_i)
 *   str(glob_o)  ⊇ num/bool            iff outer's glob accepts the stringified primitive
 *   array        ⊇ array (same length, recurse pairwise)
 *   object_o     ⊇ object_i            iff outer's keys ⊆ inner's keys AND
 *                                          every shared key recurses; outer
 *                                          having FEWER keys means it covers
 *                                          MORE concrete objects (subset
 *                                          match semantics in `match()`).
 *   primitive    ⊇ primitive           iff strict equal
  */
function subsumesNode(outer: GlobNode, inner: GlobNode): boolean {
  if (outer.kind === 'wild') return true;
  // A non-wild outer can't cover a wild inner: inner accepts e.g. an object
  // when outer demands a string.
  if (inner.kind === 'wild') return false;
  switch (outer.kind) {
    case 'null':
      return inner.kind === 'null';
    case 'bool':
      return inner.kind === 'bool' && inner.value === outer.value;
    case 'num':
      return inner.kind === 'num' && inner.value === outer.value;
    case 'str': {
      if (inner.kind === 'str') return subsumesGlob(outer.glob, inner.glob);
      if (inner.kind === 'num' || inner.kind === 'bool') {
        // Inner is a fixed primitive — does outer's glob cover its string form?
        return subsumesGlob(outer.glob, String(inner.kind === 'num' ? inner.value : inner.value));
      }
      return false;
    }
    case 'array': {
      if (inner.kind !== 'array') return false;
      if (outer.items.length !== inner.items.length) return false;
      for (let k = 0; k < outer.items.length; k++) {
        if (!subsumesNode(outer.items[k]!, inner.items[k]!)) return false;
      }
      return true;
    }
    case 'object': {
      if (inner.kind !== 'object') return false;
      // Build a key index on inner for O(1) lookup.
      const innerByKey = new Map<string, GlobNode>();
      for (const [k, v] of inner.entries) innerByKey.set(k, v);
      // Every key the outer constrains must also appear (and recurse) in inner.
      // Outer is allowed to constrain *fewer* keys than inner — that just
      // means outer covers a wider set of concrete calls (consistent with
      // the subset-match semantics in `matchGlobNode`).
      for (const [k, oChild] of outer.entries) {
        const iChild = innerByKey.get(k);
        if (iChild === undefined) return false;
        if (!subsumesNode(oChild, iChild)) return false;
      }
      return true;
    }
  }
}

// ── glob subsumption ───────────────────────────────────────────────────────

type Token =
  | { kind: 'lit'; text: string }
  | { kind: 'star1' }
  | { kind: 'star2' };

function tokenize(glob: string): Token[] {
  const tokens: Token[] = [];
  let buf = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (buf) {
        tokens.push({ kind: 'lit', text: buf });
        buf = '';
      }
      if (glob[i + 1] === '*') {
        tokens.push({ kind: 'star2' });
        i++;
      } else {
        tokens.push({ kind: 'star1' });
      }
    } else {
      buf += c;
    }
  }
  if (buf) tokens.push({ kind: 'lit', text: buf });
  return tokens;
}

/**
 * Recursively check whether the outer token sequence subsumes the inner one.
 *
 * The algorithm: at each step we look at the head of each token list and
 * decide whether outer's head can swallow some prefix of inner's matches.
 * We represent the cursor inside a literal/star token by a `(i, off)` pair
 * so that partial-literal consumption (outer "aci " eats inner's first 4
 * chars of "aci context ") works without re-tokenizing.
  */
export function subsumesGlob(outer: string, inner: string): boolean {
  const out = tokenize(outer);
  const inn = tokenize(inner);
  // Memo keyed on (outIdx, outOff, inIdx, inOff).
  const memo = new Map<string, boolean>();

  function recur(oi: number, oo: number, ii: number, io: number): boolean {
    const key = `${oi}:${oo}:${ii}:${io}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const ans = step(oi, oo, ii, io);
    memo.set(key, ans);
    return ans;
  }

  function step(oi: number, oo: number, ii: number, io: number): boolean {
    // Advance past exhausted literal heads.
    while (oi < out.length && out[oi]!.kind === 'lit' && oo >= (out[oi] as { text: string }).text.length) {
      oi += 1;
      oo = 0;
    }
    while (ii < inn.length && inn[ii]!.kind === 'lit' && io >= (inn[ii] as { text: string }).text.length) {
      ii += 1;
      io = 0;
    }

    const outDone = oi >= out.length;
    const innDone = ii >= inn.length;

    // Both done — full match.
    if (outDone && innDone) return true;

    // Outer done but inner not — outer must accept anything inner remaining
    // could produce. But outer can't accept any more input, so only OK if
    // inner's remaining tokens all match the empty string AND outer's
    // remaining tokens (zero of them) accept everything inner's remaining
    // can accept. The only inner tokens that match empty are stars. But
    // stars match non-empty strings too, which outer (empty) can't accept.
    // So only true when inner has no more producing tokens at all → already
    // covered by `innDone`.
    if (outDone) return false;

    // Inner done — outer needs to accept the empty string. That means all
    // remaining outer tokens must be epsilon-matchable.
    if (innDone) {
      for (let k = oi; k < out.length; k++) {
        const t = out[k]!;
        if (t.kind === 'lit') return false; // a literal forces non-empty
        // star1 / star2 both match empty
      }
      return true;
    }

    const oh = out[oi]!;
    const ih = inn[ii]!;

    // Case: outer head is a literal.
    if (oh.kind === 'lit') {
      const oc = oh.text[oo]!;
      // Inner head must produce this exact char.
      if (ih.kind === 'lit') {
        const ic = ih.text[io]!;
        if (oc !== ic) return false;
        return recur(oi, oo + 1, ii, io + 1);
      }
      // Inner head is a star → it can produce any char (within its class).
      // But outer demands one specific char `oc`. So outer subsumes only if
      // inner's star is *itself* subsumed by the literal — which is never
      // the case (star accepts strings the literal can't produce, like
      // empty or different chars). So:
      return false;
    }

    // Case: outer head is star1 (matches [^/:]*).
    if (oh.kind === 'star1') {
      if (ih.kind === 'lit') {
        const c = ih.text[io]!;
        // star1 cannot consume / or : — those would have to be matched by
        // a subsequent outer token. If inner's literal contains `/` or `:`,
        // outer's star1 must end before that char.
        // Greedy try: consume `c` and recurse with outer still at star1
        // (stars are repeatable). Otherwise (or also): end the star and
        // recurse with outer at oi+1, oo=0.
        if (c === '/' || c === ':') {
          // star1 can't take this char; outer must finish this star and
          // delegate to the next outer token.
          return recur(oi + 1, 0, ii, io);
        }
        // star1 can take `c` — recurse consuming it, OR end star here.
        return (
          recur(oi, 0, ii, io + 1) || // consume one more char in inner
          recur(oi + 1, 0, ii, io)    // end the star
        );
      }
      if (ih.kind === 'star1') {
        // Outer's * subsumes inner's * (same class). We can move past inner's
        // star *and* either continue outer's star or end it. Both branches
        // must be explored.
        return (
          recur(oi, 0, ii + 1, 0) ||  // outer star keeps going, inner star done
          recur(oi + 1, 0, ii + 1, 0) // both end here
        );
      }
      // ih is star2 — inner can produce `/` or `:`, outer's star1 cannot
      // accept those. So outer's current star alone can't subsume an arbitrary
      // ** prefix. But maybe outer's later tokens can pick up. The only way
      // this works is if inner's ** can be guaranteed empty given the surrounding
      // tokens. We model that by trying to end outer's star here and recurse.
      return recur(oi + 1, 0, ii, io);
    }

    // Case: outer head is star2 (matches `[\s\S]*`).
    // star2 can consume any char including `/`, `:` and newlines.
    if (ih.kind === 'lit') {
      // Greedy: consume one char OR end the star.
      return (
        recur(oi, 0, ii, io + 1) ||
        recur(oi + 1, 0, ii, io)
      );
    }
    if (ih.kind === 'star1') {
      // star2 ⊇ star1. Move past inner's star, continue or end outer's star.
      return (
        recur(oi, 0, ii + 1, 0) ||
        recur(oi + 1, 0, ii + 1, 0)
      );
    }
    // ih is star2 — same class.
    return (
      recur(oi, 0, ii + 1, 0) ||
      recur(oi + 1, 0, ii + 1, 0)
    );
  }

  return recur(0, 0, 0, 0);
}
