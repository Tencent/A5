/** Core-owned deterministic query/ranking shared by workspace source searches. */
export interface BoundedTextQuery {
  normalized: string;
  tokens: string[];
}

export function compileBoundedTextQuery(
  value: string,
  maxCodepoints = 256,
): BoundedTextQuery | null {
  const normalized = value.normalize('NFKC').trim().toLocaleLowerCase();
  if (!normalized || [...normalized].length > maxCodepoints) return null;
  return {
    normalized,
    tokens: textTokens(normalized),
  };
}

/**
 * Literal phrase, token prefix, then one-edit fuzzy matching. All query tokens
 * must match, so callers share recall/ranking without sharing source readers.
  */
export function scoreBoundedTextQuery(
  query: BoundedTextQuery,
  title: string,
  text: string,
): number | null {
  const normalizedTitle = title.normalize('NFKC').toLocaleLowerCase();
  const normalizedText = text.normalize('NFKC').toLocaleLowerCase();
  const combined = `${normalizedTitle}\n${normalizedText}`;
  let score = 0;
  const phraseIndex = combined.indexOf(query.normalized);
  if (phraseIndex >= 0) score += 1_000 - Math.min(500, phraseIndex);
  if (normalizedTitle === query.normalized) score += 2_000;
  else if (normalizedTitle.startsWith(query.normalized)) score += 1_000;

  const documentTokens = textTokens(combined);
  for (const queryToken of query.tokens) {
    let tokenScore = 0;
    for (const candidate of documentTokens) {
      if (candidate === queryToken) tokenScore = Math.max(tokenScore, 120);
      else if (candidate.startsWith(queryToken)) tokenScore = Math.max(tokenScore, 80);
      else if (
        queryToken.length >= 4 &&
        Math.abs(candidate.length - queryToken.length) <= 1 &&
        withinOneEdit(candidate, queryToken)
      ) tokenScore = Math.max(tokenScore, 40);
    }
    if (tokenScore === 0 && phraseIndex < 0) return null;
    score += tokenScore;
  }
  return score > 0 ? score : null;
}

function textTokens(value: string): string[] {
  return value.match(/[\p{L}\p{N}_-]+/gu) ?? [];
}

function withinOneEdit(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let edits = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (left.length > right.length) leftIndex += 1;
    else if (right.length > left.length) rightIndex += 1;
    else {
      leftIndex += 1;
      rightIndex += 1;
    }
  }
  if (leftIndex < left.length || rightIndex < right.length) edits += 1;
  return edits <= 1;
}
