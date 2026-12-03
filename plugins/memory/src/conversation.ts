// Conversation reading utilities for the memory plugin.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  conversationLineToLLMMessage,
  type LLMMessage,
} from '@a5/sdk';
import {
  canonicalMemoryPath,
  parseMemoryAnnotations,
} from './annotations.js';
import type { Scope } from './paths.js';

interface ConversationLine {
  role: 'user' | 'assistant';
  content: string | unknown[];
  turn_id?: string;
  _synthetic?: string;
  _annotations?: Array<{
    from?: unknown;
    data?: unknown;
    tool_use_id?: unknown;
  }>;
}

export interface VisibleMemoryInventory {
  digests: Set<string>;
  byScopedPath: Map<string, Set<string>>;
}

export interface ForegroundContext {
  messages: LLMMessage[];
  cachePrefixMessageCount: number;
}

/**
 * Resolve the *current* conversation jsonl for an interactive session.
 *
 * The conversation is not append-only forever: compaction / tool-result
 * dropping writes a fresh `conversation.v<n+1>.jsonl` and bumps
 * `session.json.current_conversation_version` (harness persister
 * `switchVersion`). The old version files are retained on disk but are stale,
 * so we must follow the pointer in `session.json` rather than assume v1.
 *
 * Returns null when `session.json` is missing/unreadable.
  */
async function currentConversationFile(
  wsRoot: string,
  sessionId: string,
): Promise<string | null> {
  const dir = path.join(wsRoot, '.a5/sessions/interactive', sessionId);
  try {
    const raw = await fs.readFile(path.join(dir, 'session.json'), 'utf8');
    const meta = JSON.parse(raw) as { current_conversation_version?: number };
    const version = meta.current_conversation_version ?? 1;
    return path.join(dir, `conversation.v${version}.jsonl`);
  } catch {
    return null;
  }
}

/**
 * Read all model-visible messages from the current conversation jsonl while
 * preserving their role/content structure. The shared conversion seam keeps
 * extraction and prefetch aligned with the main turn's frontend-only filters.
  */
export async function readRawMessages(
  wsRoot: string,
  sessionId: string,
): Promise<LLMMessage[]> {
  return (await readCurrentConversation(wsRoot, sessionId)).context.messages;
}

async function readCurrentConversation(
  wsRoot: string,
  sessionId: string,
): Promise<{
  context: ForegroundContext;
  visibleMemories: VisibleMemoryInventory;
}> {
  const file = await currentConversationFile(wsRoot, sessionId);
  if (!file) return emptyCurrentConversation();
  let raw = '';
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch { return emptyCurrentConversation(); }
  if (!raw) return emptyCurrentConversation();

  const lines = raw.trim().split('\n').filter(Boolean);
  const messages: LLMMessage[] = [];
  const visibleMemories: VisibleMemoryInventory = {
    digests: new Set<string>(),
    byScopedPath: new Map<string, Set<string>>(),
  };

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as ConversationLine;
      const message = conversationLineToLLMMessage(parsed);
      if (!message) continue;
      messages.push(message);
      collectVisibleMemoryAnnotations(parsed, visibleMemories);
    } catch {
      // skip malformed lines
    }
  }

  return {
    context: {
      messages,
      cachePrefixMessageCount: messages.length,
    },
    visibleMemories,
  };
}

export async function readForegroundContext(
  wsRoot: string,
  sessionId: string,
): Promise<ForegroundContext> {
  return (await readCurrentConversation(wsRoot, sessionId)).context;
}

/**
 * Read the foreground conversation excluding the latest foreground user
 * message. The prefetch agent's task prompt embeds that user message inside
 * itself, so the autonomous spawn must NOT also have it as the last entry of
 * `initial_messages` (which would either duplicate it before the task message
 * or, if engine has not yet persisted it, leave the duplicate hidden behind
 * the prompt). Behaviour:
 *
 * - If the persisted transcript's last message is `role: 'user'` carrying
 *   exactly `userMessage`, drop it; the prefetch task prompt will reintroduce
 *   it.
 * - Otherwise (engine has not yet persisted the current user turn), the
 *   transcript already excludes it — return as-is.
  */
export async function readForegroundContextExcludingUserMessage(
  wsRoot: string,
  sessionId: string,
  userMessage: string,
): Promise<ForegroundContext> {
  return (
    await readForegroundContextWithInventoryExcludingUserMessage(
      wsRoot,
      sessionId,
      userMessage,
    )
  ).context;
}

export async function readForegroundContextWithInventoryExcludingUserMessage(
  wsRoot: string,
  sessionId: string,
  userMessage: string,
): Promise<{
  context: ForegroundContext;
  visibleMemories: VisibleMemoryInventory;
}> {
  const current = await readCurrentConversation(wsRoot, sessionId);
  if (lastMessageIsUserText(current.context.messages, userMessage)) {
    current.context.messages.pop();
    current.context.cachePrefixMessageCount = current.context.messages.length;
  }
  return current;
}

export async function readVisibleMemoryInventory(
  wsRoot: string,
  sessionId: string,
): Promise<VisibleMemoryInventory> {
  return (await readCurrentConversation(wsRoot, sessionId)).visibleMemories;
}

function lastMessageIsUserText(messages: LLMMessage[], text: string): boolean {
  const last = messages[messages.length - 1];
  return last?.role === 'user' && last.content === text;
}

export function scopedMemoryKey(scope: Scope, relativePath: string): string {
  return `${scope}:${canonicalMemoryPath(relativePath)}`;
}

function collectVisibleMemoryAnnotations(
  line: ConversationLine,
  inventory: VisibleMemoryInventory,
): void {
  if (!Array.isArray(line._annotations)) return;
  for (const record of line._annotations) {
    if (!isPersistedAnnotationRecord(record)) continue;
    if (record.tool_use_id !== undefined) {
      if (!lineContainsToolResult(line, record.tool_use_id)) continue;
    } else if (line._synthetic !== 'steering_message') {
      // Line-level annotations without a tool binding only prove presence when
      // they are attached to the synthetic steering line carrying that body.
      // Ordinary assistant text and compact summaries must never suppress
      // prefetch merely because their JSON was corrupted or forged.
      continue;
    }
    for (const memory of parseMemoryAnnotations(record.data)) {
      inventory.digests.add(memory.contentDigest);
      const key = scopedMemoryKey(memory.scope, memory.path);
      const digests = inventory.byScopedPath.get(key);
      if (digests) digests.add(memory.contentDigest);
      else inventory.byScopedPath.set(key, new Set([memory.contentDigest]));
    }
  }
}

function isPersistedAnnotationRecord(
  value: unknown,
): value is {
  from: string;
  data: Record<string, unknown>;
  tool_use_id?: string;
} {
  if (!isPlainRecord(value)) return false;
  if (typeof value['from'] !== 'string' || value['from'].length === 0) {
    return false;
  }
  if (!isPlainRecord(value['data'])) return false;
  return (
    value['tool_use_id'] === undefined ||
    (typeof value['tool_use_id'] === 'string' &&
      value['tool_use_id'].length > 0)
  );
}

function lineContainsToolResult(
  line: ConversationLine,
  toolUseId: string,
): boolean {
  if (!Array.isArray(line.content)) return false;
  return line.content.some((block) => {
    if (typeof block !== 'object' || block === null) return false;
    const candidate = block as {
      type?: unknown;
      tool_use_id?: unknown;
      content?: unknown;
    };
    return (
      candidate.type === 'tool_result' &&
      candidate.tool_use_id === toolUseId &&
      !isElidedToolResultContent(candidate.content)
    );
  });
}

function isElidedToolResultContent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length !== 1) return false;
  const only = content[0];
  return (
    typeof only === 'object' &&
    only !== null &&
    (only as { type?: unknown }).type === 'text' &&
    (only as { text?: unknown }).text ===
      '[older tool result elided to save context]'
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function emptyCurrentConversation(): {
  context: ForegroundContext;
  visibleMemories: VisibleMemoryInventory;
} {
  return {
    context: {
      messages: [],
      cachePrefixMessageCount: 0,
    },
    visibleMemories: {
      digests: new Set<string>(),
      byScopedPath: new Map<string, Set<string>>(),
    },
  };
}
