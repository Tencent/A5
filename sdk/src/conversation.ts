import type { LLMMessage } from './llm.js';

/** Structural subset of a persisted conversation line needed by model mapping. */
export interface ModelConversationLine {
  role: 'user' | 'assistant';
  content: string | unknown[];
  _synthetic?: string;
}

const FRONTEND_ONLY_SYNTHETIC_LINES = new Set([
  'interrupted_notice',
  'compact_auto_failed_notice',
  'compact_notice',
  'turn_error_notice',
  'turn_stopped_notice',
]);

function modelVisibleContent(
  content: ModelConversationLine['content'],
): LLMMessage['content'] | null {
  if (typeof content === 'string') return content.length > 0 ? content : null;

  const blocks = content.filter((block) => {
    if (typeof block !== 'object' || block === null) return true;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type !== 'text') return true;
    return typeof candidate.text === 'string' && candidate.text.length > 0;
  });
  return blocks.length > 0 ? blocks as LLMMessage['content'] : null;
}

/**
 * Convert persisted conversation content into the exact message visible to a
 * model. Frontend-only recovery and error notices must use this shared seam so
 * secondary autonomous consumers cannot drift from the interactive turn loop.
  */
export function conversationLineToLLMMessage(
  line: ModelConversationLine,
): LLMMessage | null {
  if (line._synthetic && FRONTEND_ONLY_SYNTHETIC_LINES.has(line._synthetic)) {
    return null;
  }
  const content = modelVisibleContent(line.content);
  if (content === null) return null;
  return {
    role: line.role,
    content,
  };
}
