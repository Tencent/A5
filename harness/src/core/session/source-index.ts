import { isDeepStrictEqual } from 'node:util';
import type { ConversationLine } from './types.js';
import { CONVERSATION_COMMIT_ERROR } from '../../prompts.js';

export function sourceIndex(line: ConversationLine, position: number): number {
  const index = line.source_index ?? position;
  if (!Number.isSafeInteger(index) || index < 0 || line.source_index === null) {
    throw new Error(CONVERSATION_COMMIT_ERROR.invalidSourceIndex);
  }
  return index;
}

export function nextSourceIndex(lines: ConversationLine[], reserved = 0): number {
  const used = new Set<number>();
  if (!Number.isSafeInteger(reserved) || reserved < 0) {
    throw new Error(CONVERSATION_COMMIT_ERROR.invalidSourceIndex);
  }
  let next = reserved;
  for (const [position, line] of lines.entries()) {
    const index = sourceIndex(line, position);
    if (used.has(index)) throw new Error(CONVERSATION_COMMIT_ERROR.invalidSourceIndex);
    used.add(index);
    next = Math.max(next, index + 1);
  }
  if (!Number.isSafeInteger(next)) throw new Error(CONVERSATION_COMMIT_ERROR.invalidSourceIndex);
  return next;
}

/** Keep identities only where the candidate refers to an existing row. */
export function assignSourceIndexes(
  messages: ConversationLine[],
  before: ConversationLine[],
  reserved: number,
): { messages: ConversationLine[]; nextIndex: number } {
  let nextIndex = nextSourceIndex(before, reserved);
  const used = new Set<number>();
  const mapped = messages.map((line, position) => {
    let prior = -1;
    if (line.source_index !== undefined) {
      prior = before.findIndex((candidate, index) => sourceIndex(candidate, index) === line.source_index);
    } else {
      // Legacy rows have no locator metadata. Preserve exact row identity,
      // including turn/timestamp, rather than searching by content revision.
      const matches = before.flatMap((candidate, index) => {
        const { source_index: _source, ...body } = candidate;
        return !used.has(sourceIndex(candidate, index)) && isDeepStrictEqual(body, line) ? [index] : [];
      });
      if (matches.length === 1) prior = matches[0]!;
      else if (matches.includes(position)) prior = position;

    }
    const index = prior >= 0 ? sourceIndex(before[prior]!, prior) : nextIndex++;
    if (used.has(index)) throw new Error(CONVERSATION_COMMIT_ERROR.invalidSourceIndex);
    used.add(index);
    return { ...line, source_index: index };
  });
  return { messages: mapped, nextIndex };
}
