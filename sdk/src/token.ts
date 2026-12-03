// Provider-independent local token estimate shared by the harness and plugins.
//
// ASCII text averages roughly four characters per token, while CJK and other
// non-ASCII scripts are much denser. Weighting non-ASCII UTF-8 bytes separately
// avoids the severe under-count from a blanket chars/4 rule.

export function countTokens(text: string): number {
  let asciiChars = 0;
  let nonAsciiBytes = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    if (codePoint <= 0x7f) {
      asciiChars += 1;
    } else if (codePoint <= 0x7ff) {
      nonAsciiBytes += 2;
    } else if (codePoint <= 0xffff) {
      nonAsciiBytes += 3;
    } else {
      nonAsciiBytes += 4;
    }
  }
  return Math.ceil(asciiChars / 4 + nonAsciiBytes / 3);
}

/**
 * Truncate `text` to ≤ `maxTokens` using the same local estimate.
 * Walk Unicode code points so truncation never splits a surrogate pair.
  */
export function trimToTokens(
  text: string,
  maxTokens: number,
): { text: string; truncated: boolean } {
  if (countTokens(text) <= maxTokens) return { text, truncated: false };

  let asciiChars = 0;
  let nonAsciiBytes = 0;
  let cutAt = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    const nextAsciiChars = asciiChars + (codePoint <= 0x7f ? 1 : 0);
    const nextNonAsciiBytes =
      nonAsciiBytes
      + (codePoint <= 0x7f
        ? 0
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4);
    if (Math.ceil(nextAsciiChars / 4 + nextNonAsciiBytes / 3) > maxTokens) {
      break;
    }
    asciiChars = nextAsciiChars;
    nonAsciiBytes = nextNonAsciiBytes;
    cutAt += char.length;
  }
  return { text: text.slice(0, cutAt), truncated: true };
}

export interface CappedTokenText {
  content: string;
  truncated: boolean;
}

/**
 * Cap model-facing text while reserving room for a truncation notice.
 *
 * `truncated` reports the actual rendered result, including the narrow band
 * where the original text fits `maxTokens` but not `maxTokens - noticeTokens`.
  */
export function capTextToTokens(
  text: string,
  maxTokens: number,
  truncationNotice: string,
): CappedTokenText {
  const normalizedMaxTokens = Number.isFinite(maxTokens)
    ? Math.max(0, Math.floor(maxTokens))
    : 0;
  const noticeTokens = countTokens(truncationNotice);
  if (
    noticeTokens > normalizedMaxTokens
    && countTokens(text) <= normalizedMaxTokens
  ) {
    return { content: text, truncated: false };
  }
  const renderedNotice = trimToTokens(
    truncationNotice,
    normalizedMaxTokens,
  ).text;
  const renderedNoticeTokens = countTokens(renderedNotice);
  const contentBudget = Math.max(
    0,
    normalizedMaxTokens - renderedNoticeTokens,
  );
  const trimmed = trimToTokens(text, contentBudget);
  if (!trimmed.truncated) {
    return { content: text, truncated: false };
  }
  return {
    content: `${trimmed.text}${renderedNotice}`,
    truncated: true,
  };
}
