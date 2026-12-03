import type { ConversationLine } from '../core/session/types.js';
import type { Session } from '../core/session/index.js';
import { INTERRUPTED_TOOL_RESULT_TEXT } from '../prompts.js';

export interface RepairInterruptedToolCallsInput {
  session: Session;
  lines: ConversationLine[];
  turnId: string;
}

export interface RepairInterruptedToolCallsResult {
  lines: ConversationLine[];
  repaired: boolean;
  version?: number;
  repairedToolUseIds: string[];
}

interface ToolUseRef {
  id: string;
}

type ContentBlock = Record<string, unknown>;

export async function repairInterruptedToolCalls(
  input: RepairInterruptedToolCallsInput,
): Promise<RepairInterruptedToolCallsResult> {
  const target = findLatestInterruptedToolUse(input.lines);
  if (!target) {
    return {
      lines: input.lines,
      repaired: false,
      repairedToolUseIds: [],
    };
  }

  const assistantLine = input.lines[target.assistantIndex]!;
  const repairTurnId = assistantLine.turn_id || input.turnId;
  const syntheticBlocks = target.missingToolUses.map((tu) =>
    interruptedToolResultBlock(tu.id),
  );

  let repairedLines: ConversationLine[];
  if (target.nextIsToolResultLine) {
    const next = input.lines[target.assistantIndex + 1]!;
    const nextContent = Array.isArray(next.content) ? next.content : [];
    repairedLines = [
      ...input.lines.slice(0, target.assistantIndex + 1),
      {
        ...next,
        content: [...nextContent, ...syntheticBlocks],
        turn_id: repairTurnId,
      },
      ...input.lines.slice(target.assistantIndex + 2),
    ];
  } else {
    const syntheticLine: ConversationLine = {
      role: 'user',
      content: syntheticBlocks,
      turn_id: repairTurnId,
      written_at: new Date().toISOString(),
      _synthetic: 'interrupted_tool_result',
    };
    repairedLines = [
      ...input.lines.slice(0, target.assistantIndex + 1),
      syntheticLine,
      ...input.lines.slice(target.assistantIndex + 1),
    ];
  }

  const version = await input.session.switchVersion('replace', repairedLines);
  return {
    lines: repairedLines,
    repaired: true,
    version,
    repairedToolUseIds: target.missingToolUses.map((tu) => tu.id),
  };
}

function findLatestInterruptedToolUse(lines: ConversationLine[]): {
  assistantIndex: number;
  missingToolUses: ToolUseRef[];
  nextIsToolResultLine: boolean;
} | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const toolUses = toolUsesForLine(line);
    if (toolUses.length === 0) continue;

    const next = lines[i + 1];
    const nextResultIds = next ? toolResultIdsForLine(next) : new Set<string>();
    const missingToolUses = toolUses.filter((tu) => !nextResultIds.has(tu.id));
    if (missingToolUses.length === 0) return null;

    return {
      assistantIndex: i,
      missingToolUses,
      nextIsToolResultLine: next !== undefined && nextResultIds.size > 0,
    };
  }
  return null;
}

function toolUsesForLine(line: ConversationLine): ToolUseRef[] {
  if (line.role !== 'assistant') return [];
  return blocksFor(line)
    .filter((block) => block['type'] === 'tool_use' && typeof block['id'] === 'string')
    .map((block) => ({ id: block['id'] as string }));
}

function toolResultIdsForLine(line: ConversationLine): Set<string> {
  const ids = new Set<string>();
  if (line.role !== 'user') return ids;
  for (const block of blocksFor(line)) {
    if (block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
      ids.add(block['tool_use_id'] as string);
    }
  }
  return ids;
}

function blocksFor(line: ConversationLine): ContentBlock[] {
  return Array.isArray(line.content)
    ? (line.content as ContentBlock[])
    : [];
}

function interruptedToolResultBlock(toolUseId: string): ContentBlock {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: INTERRUPTED_TOOL_RESULT_TEXT,
    is_error: true,
  };
}
