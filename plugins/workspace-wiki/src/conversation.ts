import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  conversationLineToLLMMessage,
  type LLMMessage,
} from '@a5/sdk';
import type { WikiForegroundSnapshot, WikiProvenanceClass } from './schemas.js';
import { assertPathWithoutSymlink, safeWithin } from './paths.js';
import { WIKI_MODEL_ERROR } from './prompts.js';

interface ConversationVersionDisk {
  version: number;
  reason?: string;
  parent_version?: number;
  snapshot_line_count?: number;
  causal_boundary?: { first_assistant_step_id: string };
}
interface SessionMetaDisk {
  current_conversation_version?: number;
  conversation_versions?: ConversationVersionDisk[];
}
interface ConversationLine {
  role: 'user' | 'assistant';
  content: string | unknown[];
  turn_id: string;
  source_index?: number;
  _synthetic?: string;
}

function sessionDir(root: string, sessionId: string): string {
  const sessionsRoot = path.join(root, '.a5', 'sessions', 'interactive');
  return safeWithin(sessionsRoot, path.join(sessionsRoot, sessionId));
}

function canonicalHash(message: LLMMessage): string {
  return createHash('sha256').update(JSON.stringify(message)).digest('hex');
}

async function readRegularText(root: string, file: string): Promise<string> {
  const target = await assertPathWithoutSymlink(root, file);
  if (!(await fs.lstat(target)).isFile()) {
    throw new Error('workspace_wiki: session source is not a regular file');
  }
  return fs.readFile(target, 'utf8');
}

function parseLines(raw: string): ConversationLine[] {
  const lines: ConversationLine[] = [];
  for (const value of raw.split('\n')) {
    if (!value.trim()) continue;
    try {
      const parsed = JSON.parse(value) as ConversationLine;
      if ((parsed.role === 'user' || parsed.role === 'assistant') && typeof parsed.turn_id === 'string') {
        lines.push(parsed);
      }
    } catch {
      // A partial trailing JSONL line is a recoverable session-persistence state.
    }
  }
  return lines;
}

function isModelVisible(line: ConversationLine): boolean {
  return conversationLineToLLMMessage(line) !== null;
}

function sameMessage(left: ConversationLine, right: ConversationLine): boolean {
  return left.role === right.role
    && JSON.stringify(left.content) === JSON.stringify(right.content);
}

/** Restore turn/synthetic metadata omitted by legacy compact snapshots. */
function repairCompactTail(
  lines: ConversationLine[],
  parentLines: ConversationLine[],
  snapshotLineCount: number,
): void {
  const boundedSnapshotCount = Math.min(snapshotLineCount, lines.length);
  const tail = lines.slice(1, boundedSnapshotCount);
  if (tail.length === 0) return;
  const parentVisible = parentLines.filter(isModelVisible);
  if (parentVisible.length < tail.length) return;
  const parentTail = parentVisible.slice(-tail.length);
  if (!tail.every((line, index) => sameMessage(line, parentTail[index]!))) return;
  for (let index = 0; index < tail.length; index++) {
    const line = tail[index]!;
    const original = parentTail[index]!;
    line.turn_id = original.turn_id;
    if (original._synthetic) line._synthetic = original._synthetic;
    else delete line._synthetic;
  }
}

async function readVersionLines(
  root: string,
  dir: string,
  meta: SessionMetaDisk,
  version: number,
  seen = new Set<number>(),
): Promise<ConversationLine[]> {
  if (!Number.isSafeInteger(version) || version < 1 || seen.has(version)) {
    throw new Error('workspace_wiki: invalid session conversation version');
  }
  seen.add(version);
  const raw = await readRegularText(root, path.join(dir, `conversation.v${version}.jsonl`));
  const lines = parseLines(raw);
  const record = meta.conversation_versions?.find((candidate) => candidate.version === version);
  // Causal commits persist authoritative metadata, including same-version tail edits.
  if (
    record?.reason === 'compact'
    && record.causal_boundary === undefined
    && Number.isSafeInteger(record.parent_version)
    && record.parent_version! > 0
    && Number.isSafeInteger(record.snapshot_line_count)
    && record.snapshot_line_count! > 0
  ) {
    const parent = await readVersionLines(root, dir, meta, record.parent_version!, seen);
    repairCompactTail(lines, parent, record.snapshot_line_count!);
  }
  return lines;
}

async function readLines(root: string, sessionId: string, version?: number): Promise<{
  version: number;
  lines: ConversationLine[];
}> {
  const dir = sessionDir(root, sessionId);
  await assertPathWithoutSymlink(root, dir);
  const meta = JSON.parse(await readRegularText(root, path.join(dir, 'session.json'))) as SessionMetaDisk;
  const actualVersion = version ?? meta.current_conversation_version ?? 1;
  const lines = await readVersionLines(root, dir, meta, actualVersion);
  return { version: actualVersion, lines };
}

export function conversationMessageProvenance(input: {
  role: 'user' | 'assistant';
  content: string | unknown[];
  synthetic?: string;
}): WikiProvenanceClass {
  if (input.role !== 'user' || input.synthetic) return 'derived';
  if (Array.isArray(input.content) && input.content.some((block) =>
    typeof block === 'object' && block !== null
      && (block as { type?: unknown }).type === 'tool_result',
  )) {
    return 'derived';
  }
  return 'direct_first_party';
}

function visibleLine(line: ConversationLine): {
  message: LLMMessage;
  provenance: WikiProvenanceClass;
  turnId: string;
} | null {
  const message = conversationLineToLLMMessage(line);
  if (!message) return null;
  return {
    message,
    turnId: line.turn_id,
    provenance: conversationMessageProvenance({
      role: line.role,
      content: line.content,
      ...(line._synthetic ? { synthetic: line._synthetic } : {}),
    }),
  };
}

function visibleLines(lines: ConversationLine[]): Array<{
  message: LLMMessage;
  provenance: WikiProvenanceClass;
  turnId: string;
}> {
  return lines.flatMap((line) => {
    const visible = visibleLine(line);
    return visible ? [visible] : [];
  });
}

function visibleMessageCount(lines: ConversationLine[]): number {
  return visibleLines(lines).length;
}

function triggerLineIndex(lines: ConversationLine[], turnId: string): number {
  return lines.findIndex((line) => line.turn_id === turnId && !line._synthetic);
}

export async function captureForegroundSnapshot(input: {
  workspaceRoot: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
}): Promise<WikiForegroundSnapshot | null> {
  const loaded = await readLines(input.workspaceRoot, input.sessionId);
  const lastAssistantIndex = loaded.lines.reduce((found, line, index) =>
    line.turn_id === input.turnId && line.role === 'assistant' && !line._synthetic ? index : found,
  -1);
  if (lastAssistantIndex < 0) return null;
  const visible = visibleLines(loaded.lines.slice(0, lastAssistantIndex + 1));
  const messages = visible.map((item) => item.message);
  const last = messages.at(-1);
  if (!last) return null;
  return {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    conversationVersion: loaded.version,
    messages,
    messageProvenance: visible.map((item) => item.provenance),
    cachePrefixMessageCount: messages.length,
    triggerMessageStartIndex: visibleMessageCount(loaded.lines.slice(0, triggerLineIndex(loaded.lines, input.turnId))),
    lastMessageHash: canonicalHash(last),
    hasNonSyntheticAssistantReply: true,
  };
}

export async function readForegroundSnapshot(input: {
  workspaceRoot: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  conversationVersion: number;
  prefixMessageCount: number;
  lastMessageHash: string;
}): Promise<WikiForegroundSnapshot | null> {
  let loaded: { version: number; lines: ConversationLine[] };
  try {
    loaded = await readLines(input.workspaceRoot, input.sessionId, input.conversationVersion);
  } catch {
    return null;
  }
  const lastAssistantIndex = loaded.lines.reduce((found, line, index) =>
    line.turn_id === input.turnId && line.role === 'assistant' && !line._synthetic ? index : found,
  -1);
  if (lastAssistantIndex < 0) return null;
  const visible = visibleLines(loaded.lines.slice(0, lastAssistantIndex + 1));
  const messages = visible.map((item) => item.message);
  const last = messages.at(-1);
  if (!last || messages.length !== input.prefixMessageCount || canonicalHash(last) !== input.lastMessageHash) {
    return null;
  }
  return {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    conversationVersion: loaded.version,
    messages,
    messageProvenance: visible.map((item) => item.provenance),
    cachePrefixMessageCount: messages.length,
    triggerMessageStartIndex: visibleMessageCount(loaded.lines.slice(0, triggerLineIndex(loaded.lines, input.turnId))),
    lastMessageHash: input.lastMessageHash,
    hasNonSyntheticAssistantReply: true,
  };
}

/** Capture the complete currently-visible prefix for a manual reconcile. */
export async function captureCurrentForegroundSnapshot(input: {
  workspaceRoot: string;
  workspaceId: string;
  sessionId: string;
}): Promise<WikiForegroundSnapshot | null> {
  let loaded: { version: number; lines: ConversationLine[] };
  try { loaded = await readLines(input.workspaceRoot, input.sessionId); } catch { return null; }
  const visible = visibleLines(loaded.lines);
  const messages = visible.map((item) => item.message);
  const lastVisible = visible.at(-1);
  if (!lastVisible) return null;
  return {
    workspaceId: input.workspaceId, sessionId: input.sessionId, turnId: lastVisible.turnId,
    conversationVersion: loaded.version, messages, cachePrefixMessageCount: messages.length,
    messageProvenance: visible.map((item) => item.provenance),
    triggerMessageStartIndex: 0,
    lastMessageHash: canonicalHash(lastVisible.message),
    hasNonSyntheticAssistantReply: loaded.lines.some((line) => line.role === 'assistant' && !line._synthetic),
  };
}

export async function readCurrentForegroundSnapshot(input: {
  workspaceRoot: string;
  workspaceId: string;
  sessionId: string;
  conversationVersion: number;
  prefixMessageCount: number;
  lastMessageHash: string;
}): Promise<WikiForegroundSnapshot | null> {
  let loaded: { version: number; lines: ConversationLine[] };
  try { loaded = await readLines(input.workspaceRoot, input.sessionId, input.conversationVersion); } catch { return null; }
  const visiblePrefixLines = loaded.lines.filter(isModelVisible).slice(0, input.prefixMessageCount);
  if (input.prefixMessageCount < 1 || visiblePrefixLines.length < input.prefixMessageCount) return null;
  const prefix = visibleLines(visiblePrefixLines);
  const messages = prefix.map((item) => item.message);
  const lastVisible = prefix.at(-1);
  if (!lastVisible || canonicalHash(lastVisible.message) !== input.lastMessageHash) return null;
  return {
    workspaceId: input.workspaceId, sessionId: input.sessionId, turnId: lastVisible.turnId,
    conversationVersion: loaded.version, messages, cachePrefixMessageCount: messages.length,
    messageProvenance: prefix.map((item) => item.provenance),
    triggerMessageStartIndex: 0,
    lastMessageHash: input.lastMessageHash,
    hasNonSyntheticAssistantReply: visiblePrefixLines.some(
      (line) => line.role === 'assistant' && !line._synthetic,
    ),
  };
}

export async function readInteractiveSessionLines(
  workspaceRoot: string,
  sessionId: string,
  conversationVersion?: number,
): Promise<Array<ConversationLine & { index: number }>> {
  const loaded = await readLines(workspaceRoot, sessionId, conversationVersion);
  const indexes = new Set<number>();
  return loaded.lines.map((line, physicalIndex) => {
    const index = line.source_index === undefined ? physicalIndex : line.source_index;
    if (!Number.isSafeInteger(index) || index < 0 || indexes.has(index)) {
      throw new Error(WIKI_MODEL_ERROR.sourceCitationLocatorInvalid);
    }
    indexes.add(index);
    return { ...line, index };
  });
}

export async function listInteractiveSessionConversationVersions(
  workspaceRoot: string,
  sessionId: string,
): Promise<number[]> {
  const dir = sessionDir(workspaceRoot, sessionId);
  await assertPathWithoutSymlink(workspaceRoot, dir);
  const meta = JSON.parse(
    await readRegularText(workspaceRoot, path.join(dir, 'session.json')),
  ) as SessionMetaDisk;
  const versions = new Set<number>();
  if (
    Number.isSafeInteger(meta.current_conversation_version)
    && meta.current_conversation_version! > 0
  ) {
    versions.add(meta.current_conversation_version!);
  }
  for (const record of meta.conversation_versions ?? []) {
    if (Number.isSafeInteger(record.version) && record.version > 0) {
      versions.add(record.version);
    }
  }
  if (versions.size === 0) versions.add(1);
  return [...versions].sort((left, right) => left - right);
}

/** Return the same message sequence used by foreground snapshots, with indexes
 * scoped to that visible sequence. Trigger-turn citation URIs use these indexes
 * rather than raw JSONL line numbers. */
export async function readInteractiveSessionVisibleLines(
  workspaceRoot: string,
  sessionId: string,
  conversationVersion?: number,
): Promise<Array<ConversationLine & { index: number }>> {
  const loaded = await readLines(workspaceRoot, sessionId, conversationVersion);
  return loaded.lines
    .filter(isModelVisible)
    .map((line, index) => ({ ...line, index }));
}

/** Verify the revision only at the message's stable, version-scoped locator. */
export function findSessionLineByRevision<T extends { index: number; content: string | unknown[]; _synthetic?: string }>(
  lines: T[], index: number, revision: string,
): T | undefined {
  if (!Number.isSafeInteger(index) || index < 0) return undefined;
  const matches = lines.filter((line) => line.index === index);
  if (matches.length !== 1) return undefined;
  const line = matches[0]!;
  if (line._synthetic) return undefined;
  const actualRevision = createHash('sha256')
    .update(typeof line.content === 'string' ? line.content : JSON.stringify(line.content))
    .digest('hex');
  return actualRevision === revision ? line : undefined;
}
