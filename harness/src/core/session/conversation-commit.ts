import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { nextSourceIndex } from './source-index.js';
import { CONVERSATION_COMMIT_ERROR } from '../../prompts.js';
import { atomicWriteFile, atomicWriteJson } from '../../shared/atomic-write.js';
import type { ConversationLine, ConversationVersionRecord, SessionMeta } from './types.js';

const JOURNAL = 'conversation-commit.json';

/** Redo record for the three files that make one causal conversation commit. */
export interface ConversationCommit {
  schema_version: 1;
  session_id: string;
  from_version: number;
  record: ConversationVersionRecord;
  messages: ConversationLine[];
  display: ConversationLine[];
  rewrite_backup?: SessionMeta['conversation_rewrite_backup'] | null;
}

export async function readConversationCommit(
  dir: string,
  sessionId: string,
): Promise<ConversationCommit | null> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, JOURNAL), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const value = JSON.parse(raw) as ConversationCommit;
  if (!value || value.schema_version !== 1 || value.session_id !== sessionId
    || !positiveInteger(value.from_version) || !positiveInteger(value.record?.version)
    || value.record.version < value.from_version
    || (value.record.version !== value.from_version && value.record.parent_version !== value.from_version)
    || (value.record.parent_version !== undefined
      && (!positiveInteger(value.record.parent_version) || value.record.parent_version >= value.record.version))
    || !['initial', 'compact', 'truncate', 'drop', 'replace', 'rewrite'].includes(value.record.reason)
    || !['harness', 'plugin'].includes(value.record.operator)
    || typeof value.record.created_at !== 'string'
    || !validLines(value.messages) || !validLines(value.display)
    || value.record.snapshot_line_count !== value.messages.length
    || (value.record.next_source_index !== undefined
      && (!Number.isSafeInteger(value.record.next_source_index) || value.record.next_source_index < 0))
    || (value.record.causal_boundary !== undefined
      && (typeof value.record.causal_boundary?.first_assistant_step_id !== 'string'
        || !value.record.causal_boundary.first_assistant_step_id))
    || (value.rewrite_backup != null
      && (value.rewrite_backup.version !== value.from_version
        || typeof value.rewrite_backup.rewrite_request_nonce !== 'string'
        || typeof value.rewrite_backup.created_at !== 'string'))) {
    throw new Error(CONVERSATION_COMMIT_ERROR.invalidJournal);
  }
  const next = nextSourceIndex(value.messages);
  if (value.record.next_source_index !== undefined && value.record.next_source_index < next) {
    throw new Error(CONVERSATION_COMMIT_ERROR.invalidSourceIndex);
  }
  return value;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validLines(value: unknown): value is ConversationLine[] {
  return Array.isArray(value) && value.every((line) => line !== null
    && typeof line === 'object' && (line.role === 'user' || line.role === 'assistant')
    && (typeof line.content === 'string' || Array.isArray(line.content))
    && typeof line.turn_id === 'string' && typeof line.written_at === 'string'
    && (line.generation === undefined || (line.generation !== null
      && typeof line.generation.step_id === 'string' && typeof line.generation.session_id === 'string'
      && positiveInteger(line.generation.version))));
}

export async function prepareConversationCommit(dir: string, commit: ConversationCommit): Promise<void> {
  await atomicWriteJson(path.join(dir, JOURNAL), commit);
}

export async function writeConversationCommitFiles(dir: string, commit: ConversationCommit): Promise<void> {
  const base = path.join(dir, `conversation.v${commit.record.version}`);
  await atomicWriteFile(`${base}.display.jsonl`, jsonl(commit.display));
  await atomicWriteFile(`${base}.jsonl`, jsonl(commit.messages));
}

export async function finishConversationCommit(dir: string): Promise<void> {
  await fs.unlink(path.join(dir, JOURNAL));
}

export function jsonl(lines: ConversationLine[]): string {
  return lines.length ? lines.map((line) => JSON.stringify(line)).join('\n') + '\n' : '';
}
