// Stateless linear conversation rewrite seam.

import type { Session } from './persister.js';
import type { ConversationLine, UserInputSnapshot } from './types.js';

export type ConversationRewriteKind = 'edit' | 'retry';

export interface ConversationRewriteDraft {
  session_id: string;
  target_turn_id: string;
  input: UserInputSnapshot;
}

export class ConversationRewriteError extends Error {
  constructor(
    public readonly code:
      | 'conversation_target_not_found'
      | 'conversation_target_not_replayable'
      | 'conversation_rewrite_invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ConversationRewriteError';
  }
}

export async function prepareConversationRewrite(
  session: Session,
  targetTurnId: string,
): Promise<ConversationRewriteDraft> {
  if (session.meta.type !== 'interactive') {
    throw new ConversationRewriteError(
      'conversation_target_not_replayable',
      'only interactive sessions can be rewritten',
    );
  }
  const line = findTarget(await session.loadDisplayMessages(), targetTurnId);
  if (!line) {
    throw new ConversationRewriteError(
      'conversation_target_not_found',
      `target turn ${targetTurnId} is not in the current conversation`,
    );
  }
  const input = inputSnapshot(line);
  if (!input) {
    throw new ConversationRewriteError(
      'conversation_target_not_replayable',
      `target turn ${targetTurnId} cannot be replayed safely`,
    );
  }
  return {
    session_id: session.meta.id,
    target_turn_id: targetTurnId,
    input,
  };
}

/** Revalidate the target at execution time, then atomically publish prefix + user. */
export async function commitConversationRewrite(
  session: Session,
  input: {
    targetTurnId: string;
    kind: ConversationRewriteKind;
    requestNonce: string;
    userMessage: ConversationLine;
  },
): Promise<number> {
  const display = await session.loadDisplayMessages();
  const targetIndex = display.findIndex(
    (line) => isTarget(line, input.targetTurnId),
  );
  if (targetIndex < 0) {
    throw new ConversationRewriteError(
      'conversation_target_not_found',
      `target turn ${input.targetTurnId} is no longer in the current conversation`,
    );
  }
  if (
    input.userMessage.role !== 'user' ||
    input.userMessage._synthetic ||
    input.userMessage.request_nonce !== input.requestNonce ||
    !input.userMessage.input_snapshot
  ) {
    throw new ConversationRewriteError(
      'conversation_rewrite_invalid',
      'rewrite did not produce a valid durable user message',
    );
  }
  validateToolPairs(display.slice(0, targetIndex));
  return session.rewriteConversation(
    [...structuredClone(display.slice(0, targetIndex)), input.userMessage],
    {
      kind: input.kind,
      targetTurnId: input.targetTurnId,
      requestNonce: input.requestNonce,
    },
  );
}

function findTarget(
  lines: readonly ConversationLine[],
  targetTurnId: string,
): ConversationLine | undefined {
  return lines.find((line) => isTarget(line, targetTurnId));
}

function isTarget(line: ConversationLine, targetTurnId: string): boolean {
  return (
    line.turn_id === targetTurnId &&
    line.role === 'user' &&
    !line._synthetic &&
    line.display?.hidden !== true
  );
}

function inputSnapshot(line: ConversationLine): UserInputSnapshot | null {
  if (validSnapshot(line.input_snapshot)) {
    return structuredClone(line.input_snapshot);
  }
  const modelText = textContent(line.content);
  if (modelText === null) return null;
  return {
    schema_version: 1,
    text: line.display?.text ?? modelText,
    ...(line.display?.context !== undefined
      ? { context: structuredClone(line.display.context) }
      : {}),
  };
}

export function validSnapshot(value: unknown): value is UserInputSnapshot {
  if (!value || typeof value !== 'object') return false;
  const input = value as Partial<UserInputSnapshot>;
  return Boolean(
    input.schema_version === 1 &&
      typeof input.text === 'string' &&
      (input.file_inputs === undefined || (Array.isArray(input.file_inputs) &&
        input.file_inputs.every(item => item && typeof item.path === 'string' && item.result &&
          (item.result.type === 'ok' || item.result.type === 'error')))) &&
      (input.skill === undefined ||
        (typeof input.skill.name === 'string' &&
          input.skill.name.length > 0 &&
          typeof input.skill.arguments === 'string')),
  );
}

function textContent(content: ConversationLine['content']): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      !block ||
      typeof block !== 'object' ||
      (block as { type?: unknown }).type !== 'text' ||
      typeof (block as { text?: unknown }).text !== 'string'
    ) return null;
    parts.push((block as { text: string }).text);
  }
  return parts.join('');
}

function validateToolPairs(prefix: readonly ConversationLine[]): void {
  const uses = new Set<string>();
  const results = new Set<string>();
  for (const line of prefix) {
    if (!Array.isArray(line.content)) continue;
    for (const block of line.content) {
      if (!block || typeof block !== 'object') continue;
      const item = block as { type?: unknown; id?: unknown; tool_use_id?: unknown };
      if (item.type === 'tool_use' && typeof item.id === 'string') uses.add(item.id);
      if (item.type === 'tool_result' && typeof item.tool_use_id === 'string') {
        results.add(item.tool_use_id);
      }
    }
  }
  for (const id of uses) {
    if (!results.has(id)) {
      throw new ConversationRewriteError(
        'conversation_target_not_replayable',
        `rewrite prefix contains an incomplete tool call: ${id}`,
      );
    }
  }
}
