import { isDeepStrictEqual } from 'node:util';
import { conversationLineToLLMMessage } from '@a5/sdk';
import type { ConversationLine, ConversationVersionRecord } from './types.js';

/** UI notices and inherited compact/fork outputs do not seal a new version. */
export function sealedPrefixLength(
  lines: ConversationLine[],
  record: ConversationVersionRecord,
  sessionId: string,
): number {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (line.role !== 'assistant' || !conversationLineToLLMMessage(line)) continue;
    const generatedHere = line.generation?.version === record.version
      && line.generation.session_id === sessionId;
    if (!record.causal_boundary || generatedHere) {
      return index + 1;
    }
  }
  return 0;
}

/** Compare the entire sealed model prefix, including outputs and tool calls. */
export function preservesSealedPrefix(
  before: ConversationLine[],
  after: ConversationLine[],
  record: ConversationVersionRecord,
  sessionId: string,
): boolean {
  const prefix = before.slice(0, sealedPrefixLength(before, record, sessionId))
    .flatMap((line) => conversationLineToLLMMessage(line) ?? []);
  const candidate = after.flatMap((line) => conversationLineToLLMMessage(line) ?? []);
  return isDeepStrictEqual(prefix, candidate.slice(0, prefix.length));
}

export function firstAffectedAssistant(
  before: ConversationLine[],
  after: ConversationLine[],
): NonNullable<ConversationVersionRecord['causal_boundary']>['first_affected_parent_assistant'] {
  const candidate = after.flatMap((line) => conversationLineToLLMMessage(line) ?? []);
  let messageIndex = 0;
  let changed = false;
  for (let index = 0; index < before.length; index++) {
    const line = before[index]!;
    const message = conversationLineToLLMMessage(line);
    if (!message) continue;
    changed ||= !isDeepStrictEqual(message, candidate[messageIndex]);
    messageIndex++;
    if (changed && line.role === 'assistant') {
      return {
        line_index: index,
        turn_id: line.turn_id,
        ...(line.generation ? { step_id: line.generation.step_id } : {}),
      };
    }
  }
  return undefined;
}
