// Session persistence — the `Session` class.
//
// Responsibilities:
//   - `session.json` read/write (atomic; tmp → fsync → rename)
//   - `conversation.v<n>.jsonl` append and atomic unconsumed-tail updates
//   - version switch (`switchVersion`) — used by token watchdog (Phase 4) and
//     plugin-provided compact (Phase 4+); atomic write of the new jsonl, then
//     atomic update of session.json's pointer
//   - `tool_results/<tool_use_id>.txt` archive (Phase 4
//     populates, Phase 2 just provides the surface)
//
// Recovery is dead simple: `loadCurrentMessages()` reads
// `conversation.v<current_version>.jsonl` and returns the lines. No replay /
// fold logic.

import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONVERSATION_COMMIT_ERROR } from '../../prompts.js';
import { promises as fs } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { conversationLineToLLMMessage } from '@a5/sdk';
import {
  atomicWriteJson,
  readJsonl,
  atomicWriteFile,
} from '../../shared/atomic-write.js';
import type {
  SessionMeta,
  ConversationLine,
  ConversationSwitchReason,
  ConversationVersionRecord,
  PersistedContextUsage,
} from './types.js';
import { sessionDir } from './paths.js';
import type { WorkspaceMeta } from '../workspace/meta.js';
import { SerialQueue } from '../../shared/with-timeout.js';
import { firstAffectedAssistant, preservesSealedPrefix, sealedPrefixLength } from './causality.js';
import { assignSourceIndexes, nextSourceIndex } from './source-index.js';
import {
  readConversationCommit, prepareConversationCommit, writeConversationCommitFiles,
  finishConversationCommit, type ConversationCommit,
} from './conversation-commit.js';

const SESSION_JSON = 'session.json';
const TOOL_RESULTS_DIRNAME = 'tool_results';
const FINAL_RESULT_FILENAME = 'final_result.txt';

export interface ToolResultArchiveInfo {
  path: string;
  relativePath: string;
  sizeBytes: number;
}

export interface SessionOptions {
  reportError?(
    error: unknown,
    scope: {
      kind: 'ipc';
      workspaceId: string;
      sessionId: string;
      fields: Record<string, unknown>;
    },
  ): void | Promise<void>;
}

/** Expected when detached work finishes after its owning session was removed. */
export class SessionRetiredError extends Error {
  constructor(public readonly sessionId: string) {
    super(`session ${sessionId} is no longer writable`);
    this.name = 'SessionRetiredError';
  }
}

function conversationFileName(version: number): string {
  return `conversation.v${version}.jsonl`;
}

export class Session {
  /** Serialize metadata writes shared by foreground and background work. */
  private readonly metaWrites = new SerialQueue();
  private readonly conversationWrites = new SerialQueue();
  private sourceIndexCursor: { version: number; next: number } | null = null;
  /**
   * In-memory freshness fence for detached token counts. Conversation writes
   * and newer count attempts advance it synchronously, before either side can
   * yield to stale background work.
 */
  private contextUsageGeneration = 0;
  /** Prevent stale background handles from recreating an archived/deleted session. */
  private writerState: 'writable' | 'retiring' | 'retired' = 'writable';
  private activeWrites = 0;
  private writerDrained: Promise<void> = Promise.resolve();
  private resolveWriterDrained: (() => void) | null = null;

  constructor(
    public meta: SessionMeta,
    /** Workspace metadata snapshot (captured at create/load time). */
    public readonly workspace: Readonly<WorkspaceMeta>,
    private readonly options: SessionOptions = {},
  ) {}

  // ── paths ───────────────────────────────────────────────────────────────

  get dir(): string {
    return sessionDir(this.workspace.root, this.meta.type, this.meta.id);
  }

  private metaPath(): string {
    return path.join(this.dir, SESSION_JSON);
  }

  private conversationPath(version = this.meta.current_conversation_version): string {
    return path.join(this.dir, conversationFileName(version));
  }

  private toolResultPath(toolUseId: string): string {
    return path.join(this.dir, TOOL_RESULTS_DIRNAME, `${toolUseId}.txt`);
  }

  private finalResultPath(): string {
    return path.join(this.dir, FINAL_RESULT_FILENAME);
  }

  // ── persistence ─────────────────────────────────────────────────────────

  /** Persist current `meta` to `session.json`. Call after mutating meta fields. */
  async saveMeta(): Promise<void> {
    const release = this.beginWrite();
    try {
      await this.persistMeta();
    } finally {
      release();
    }
  }

  private async persistMeta(): Promise<void> {
    await this.metaWrites.run(async () => {
      this.meta.last_active_at = new Date().toISOString();
      await atomicWriteJson(this.metaPath(), this.meta);
    });
  }

  /** Start a token-count attempt and invalidate every older detached result. */
  beginContextUsageRefresh(): number {
    return ++this.contextUsageGeneration;
  }

  /** Invalidate detached token counts before mutating the conversation. */
  invalidateContextUsageRefresh(): void {
    this.contextUsageGeneration += 1;
  }

  /**
   * Return the persisted usage only when it describes the current conversation
   * snapshot. Legacy/malformed values and append/version drift are misses.
 */
  persistedContextUsageFor(messageCount: number): PersistedContextUsage | null {
    const usage = this.meta.context_usage;
    if (
      !usage
      || !Number.isFinite(usage.used_tokens)
      || usage.used_tokens < 0
      || !Number.isInteger(usage.message_count)
      || usage.message_count !== messageCount
      || usage.conversation_version !== this.meta.current_conversation_version
    ) {
      return null;
    }
    return usage;
  }

  /**
   * Persist a context-usage snapshot without changing session recency.
   *
   * Passing `generation` makes the write conditional on no newer interaction
   * or count attempt having started. A detached load-time provider count also
   * supplies `minimumUsedTokens`, so it cannot replace the conservative local
   * estimate with a smaller value.
 */
  async persistContextUsage(
    usage: Omit<PersistedContextUsage, 'updated_at'>,
    options: {
      generation?: number;
      minimumUsedTokens?: number;
    } = {},
  ): Promise<boolean> {
    const release = this.beginWrite();
    try {
      if (!Number.isFinite(usage.used_tokens) || usage.used_tokens < 0) {
        throw new Error(`invalid context used_tokens: ${String(usage.used_tokens)}`);
      }
      const generation =
        options.generation ?? this.beginContextUsageRefresh();
      return await this.metaWrites.run(async (): Promise<boolean> => {
        this.assertWritable();
        if (
          generation !== this.contextUsageGeneration
          || (
            options.minimumUsedTokens !== undefined
            && usage.used_tokens < options.minimumUsedTokens
          )
        ) {
          return false;
        }

        const previous = this.meta.context_usage;
        this.meta.context_usage = {
          ...usage,
          used_tokens: Math.ceil(usage.used_tokens),
          updated_at: new Date().toISOString(),
        };
        await atomicWriteJson(this.metaPath(), this.meta);

        // A conversation append or newer count can start while fsync is in
        // progress. Restore the prior snapshot before releasing the write queue
        // so the stale result is absent both in memory and on disk.
        if (generation !== this.contextUsageGeneration) {
          if (previous) {
            this.meta.context_usage = previous;
          } else {
            delete this.meta.context_usage;
          }
          await atomicWriteJson(this.metaPath(), this.meta);
          return false;
        }
        return true;
      });
    } finally {
      release();
    }
  }

  /**
   * Run the on-disk delete/move after pending metadata writes, then permanently
   * reject later saves through this in-memory handle. If the action fails the
   * session remains writable, allowing the caller to recover or retry.
 */
  async retireAfter(action: () => Promise<void>): Promise<void> {
    this.assertWritable();
    this.writerState = 'retiring';
    try {
      await this.writerDrained;
      await action();
      this.writerState = 'retired';
    } catch (err) {
      this.writerState = 'writable';
      throw err;
    }
  }

  private assertWritable(): void {
    if (this.writerState !== 'writable') {
      throw new SessionRetiredError(this.meta.id);
    }
  }

  private beginWrite(): () => void {
    this.assertWritable();
    if (this.activeWrites === 0) {
      this.writerDrained = new Promise<void>((resolve) => {
        this.resolveWriterDrained = resolve;
      });
    }
    this.activeWrites += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeWrites -= 1;
      if (this.activeWrites === 0) {
        this.resolveWriterDrained?.();
        this.resolveWriterDrained = null;
      }
    };
  }

  /** Append a durable message; only actual model commits carry generation metadata. */
  async appendMessage(line: ConversationLine, onCommitted?: () => void): Promise<void> {
    line = structuredClone(line);
    await this.withConversationWrite(async () => {
      if (onCommitted) {
        // Queue consumption needs the same atomic commit point as model steps.
        // An append followed by a failed fsync is ambiguous: bytes may already
        // be visible while the queue still owns the input. Prepare the existing
        // redo journal first, then retire the queue before publishing its files.
        const before = await this.loadVersionMessages(this.meta.current_conversation_version);
        await this.commitContextUnlocked({ before, messages: [...before, line] }, onCommitted);
      } else {
        await this.appendConversationLine(line);
      }
      const backup = this.meta.conversation_rewrite_backup;
      if (backup && line.role === 'user' && !line._synthetic
        && line.request_nonce !== backup.rewrite_request_nonce) {
        delete this.meta.conversation_rewrite_backup;
        await this.persistMeta();
      }
    });
  }

  /** Repair an interrupted final write before O_APPEND can absorb the next row. */
  private async appendConversationLine(line: ConversationLine): Promise<void> {
    const file = this.conversationPath();
    const handle = await fs.open(file, 'a+');
    try {
      const { size } = await handle.stat();
      if (size > 0) {
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        if (last[0] !== 10) {
          const bytes = await fs.readFile(file);
          const boundary = bytes.lastIndexOf(10) + 1;
          let parseError: unknown;
          try {
            JSON.parse(bytes.subarray(boundary).toString('utf8'));
          } catch (error) {
            parseError = error;
          }
          if (parseError === undefined) {
            await handle.writeFile('\n');
          } else {
            await this.options.reportError?.(parseError, {
              kind: 'ipc', workspaceId: this.meta.workspace_id, sessionId: this.meta.id,
              fields: { phase: 'conversation_partial_tail', conversation_version: this.meta.current_conversation_version },
            });
            if (!this.options.reportError) console.warn(`[session ${this.meta.id}] repairing interrupted conversation tail`, parseError);
            await handle.truncate(boundary);
            await handle.sync();
          }
        }
      }
      const version = this.meta.current_conversation_version;
      if (this.sourceIndexCursor?.version !== version) {
        const record = this.meta.conversation_versions.find((candidate) => candidate.version === version)!;
        const current = await this.loadVersionMessages(version, true, true);
        this.sourceIndexCursor = { version, next: nextSourceIndex(current, record.next_source_index ?? 0) };
      }
      line.source_index = this.sourceIndexCursor.next++;
      await handle.writeFile(JSON.stringify(line) + '\n');
    } catch (error) {
      this.sourceIndexCursor = null;
      throw error;
    } finally {
      await handle.close();
    }
  }

  private async withConversationWrite<T>(action: () => Promise<T>): Promise<T> {
    this.invalidateContextUsageRefresh();
    const release = this.beginWrite();
    try {
      return await this.conversationWrites.run(async () => {
        await this.recoverConversationCommitUnlocked();
        return action();
      });
    } finally {
      release();
    }
  }

  async recoverConversationCommit(): Promise<void> {
    const release = this.beginWrite();
    try {
      await this.conversationWrites.run(() => this.recoverConversationCommitUnlocked());
    } finally {
      release();
    }
  }

  private async recoverConversationCommitUnlocked(): Promise<void> {
    const commit = await readConversationCommit(this.dir, this.meta.id);
    if (commit) {
      this.invalidateContextUsageRefresh();
      await this.applyConversationCommit(commit);
    }
  }

  private async applyConversationCommit(commit: ConversationCommit): Promise<void> {
    if (this.meta.current_conversation_version !== commit.from_version
      && this.meta.current_conversation_version !== commit.record.version) {
      throw new Error(CONVERSATION_COMMIT_ERROR.mismatchedVersion);
    }
    await writeConversationCommitFiles(this.dir, commit);
    await this.metaWrites.run(async () => {
      const records = this.meta.conversation_versions.filter((r) => r.version !== commit.record.version);
      this.meta.conversation_versions = [...records, commit.record];
      this.meta.current_conversation_version = commit.record.version;
      delete this.meta.context_usage;
      if (commit.rewrite_backup === null) delete this.meta.conversation_rewrite_backup;
      else if (commit.rewrite_backup) this.meta.conversation_rewrite_backup = commit.rewrite_backup;
      this.meta.last_active_at = new Date().toISOString();
      await atomicWriteJson(this.metaPath(), this.meta);
    });
    await finishConversationCommit(this.dir);
    this.sourceIndexCursor = null;
  }

  /**
   * Commit the final request and its response together. Candidate steering and
   * compaction never create intermediate snapshots.
 */
  async commitModelStep(input: {
    messages: ConversationLine[];
    assistant: ConversationLine;
    reason?: ConversationSwitchReason;
    displayMessages?: ConversationLine[];
    outputModified?: boolean;
    incomplete?: boolean;
  }, onCommitted?: () => void): Promise<ConversationLine[]> {
    const snapshot = structuredClone(input);
    return this.withConversationWrite(async () => {
      const before = await this.loadVersionMessages(this.meta.current_conversation_version);
      return this.commitContextUnlocked({ ...snapshot, before }, onCommitted);
    });
  }

  private async commitContextUnlocked(input: {
    before: ConversationLine[];
    messages: ConversationLine[];
    display?: ConversationLine[];
    displayMessages?: ConversationLine[];
    assistant?: ConversationLine;
    outputModified?: boolean;
    incomplete?: boolean;
    reason?: ConversationSwitchReason;
    operator?: 'harness' | 'plugin';
    rewrite?: ConversationVersionRecord['rewrite'];
  }, onCommitted?: () => void): Promise<ConversationLine[]> {
    input.messages = preserveGenerationMetadata(input.messages, input.before);
    const current = this.meta.current_conversation_version;
    const record = this.meta.conversation_versions.find((r) => r.version === current)!;
    const changed = !preservesSealedPrefix(input.before, input.messages, record, this.meta.id);
    if (!changed) {
      // Same-version writes cannot replace the identity of an already generated
      // prefix, even when hooks reconstructed identical repeated message bodies.
      input.messages = retainSealedRows(input.before, input.messages, sealedPrefixLength(input.before, record, this.meta.id));
    }
    const next = changed || input.rewrite ? await this.nextConversationVersion() : current;
    const boundary = next !== current || !record.causal_boundary
      ? {
          first_assistant_step_id: randomUUID(),
          ...(next !== current ? {
            first_affected_parent_assistant: firstAffectedAssistant(input.before, input.messages),
          } : {}),
        }
      : structuredClone(record.causal_boundary);
    if (next === current && record.causal_boundary && record.parent_version
      && sealedPrefixLength(input.before, record, this.meta.id) === 0) {
      const parent = await this.loadVersionMessages(record.parent_version);
      boundary.first_affected_parent_assistant = firstAffectedAssistant(parent, input.messages);
    }
    const existingStep = input.before.some((line) => line.generation?.step_id === boundary.first_assistant_step_id);
    const assistant = input.assistant ? {
      ...input.assistant,
      generation: {
        step_id: existingStep ? randomUUID() : boundary.first_assistant_step_id,
        version: next,
        session_id: this.meta.id,
        ...(input.outputModified ? { output_modified: true } : {}),
        ...(input.incomplete ? { incomplete: true } : {}),
      },
    } : undefined;
    let messages = [...input.messages, ...(assistant ? [assistant] : [])];
    if (assistant && next === current && record.causal_boundary
      && input.before.length === input.messages.length
      && input.before.every((line, index) => sameDisplayLine(line, input.messages[index]!))) {
      await this.appendConversationLine(assistant);
      onCommitted?.();
      return [...input.before, assistant];
    }
    const sourceIndexes = next !== current
      ? { messages: messages.map((line, source_index) => ({ ...line, source_index })), nextIndex: messages.length }
      : assignSourceIndexes(messages, input.before, record.next_source_index ?? 0);
    messages = sourceIndexes.messages;
    const display = input.rewrite
      ? [...messages]
      : projectConversationDisplay(
          input.before,
          input.displayMessages ?? input.messages,
          input.display ?? await this.loadDisplayMessagesUnlocked(input.before),
        );
    if (assistant && !input.rewrite) display.push(assistant);
    const nextRecord: ConversationVersionRecord = {
      ...(next === current ? record : {
        version: next,
        parent_version: current,
        created_at: new Date().toISOString(),
        reason: input.reason ?? 'replace',
        operator: input.operator ?? 'harness',
      }),
      ...((next !== current || record.causal_boundary || input.assistant)
        ? { causal_boundary: boundary } : {}),
      snapshot_line_count: messages.length,
      next_source_index: sourceIndexes.nextIndex,
      ...(input.rewrite ? { rewrite: input.rewrite } : {}),
    };
    const commit: ConversationCommit = {
      schema_version: 1,
      session_id: this.meta.id,
      from_version: current,
      record: nextRecord,
      messages,
      display,
      ...(input.rewrite ? { rewrite_backup: {
        version: current,
        rewrite_request_nonce: input.rewrite.request_nonce,
        created_at: new Date().toISOString(),
      } } : {}),
    };
    await prepareConversationCommit(this.dir, commit);
    // From this point recovery will publish this exact step even if a later
    // file write fails. Retire in-memory consumption at the same commit point.
    onCommitted?.();
    await this.applyConversationCommit(commit);
    return messages;
  }

  /**
   * Load all messages from the current conversation version.
   * Tolerates a partial trailing line from a crashed write (drops + warns).
 */
  async loadCurrentMessages(): Promise<ConversationLine[]> {
    return this.readConversation(async () => this.loadVersionMessages(this.meta.current_conversation_version));
  }

  /** Read a version for revision-aware inspectors; its unconsumed tail may move. */
  async loadConversationVersionMessages(
    version: number,
  ): Promise<ConversationLine[]> {
    return this.readConversation(async () => {
      const messages = await this.loadVersionMessages(version, true, true);
      nextSourceIndex(messages);
      return messages;
    });
  }

  /** Full user transcript; model compaction never substitutes a displayed summary. */
  async loadDisplayMessages(): Promise<ConversationLine[]> {
    // Re-read a coherent snapshot: a same-version tail update may have happened
    // since a caller sampled its model rows.
    return this.readConversation(async () => {
      const version = this.meta.current_conversation_version;
      return this.loadDisplayMessagesUnlocked(await this.loadVersionMessages(version), version);
    });
  }

  async loadHistory(): Promise<{
    version: number;
    messages: ConversationLine[];
    display: ConversationLine[];
    usageGeneration: number;
  }> {
    return this.readConversation(async () => {
      const version = this.meta.current_conversation_version;
      const messages = await this.loadVersionMessages(version);
      const display = await this.loadDisplayMessagesUnlocked(messages, version);
      return { version, messages, display, usageGeneration: this.beginContextUsageRefresh() };
    });
  }

  private async readConversation<T>(action: () => Promise<T>): Promise<T> {
    const release = this.beginWrite();
    try {
      return await this.conversationWrites.run(async () => {
        await this.recoverConversationCommitUnlocked();
        return action();
      });
    } finally {
      release();
    }
  }

  private async loadDisplayMessagesUnlocked(
    currentMessages: ConversationLine[],
    currentVersion = this.meta.current_conversation_version,
  ): Promise<ConversationLine[]> {
    const current = currentMessages;
    const displayPath = path.join(this.dir, `conversation.v${currentVersion}.display.jsonl`);
    try {
      await fs.access(displayPath);
      const display = await readJsonl<ConversationLine>(displayPath);
      const record = this.meta.conversation_versions.find((r) => r.version === currentVersion)!;
      return withoutCompactSummaries([...display, ...current.slice(record.snapshot_line_count ?? 0)]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const lineage = conversationVersionLineage(this.meta, currentVersion);
    if (!lineage || lineage.length <= 1) {
      return withoutCompactSummaries(current);
    }

    try {
      const versions = new Map<number, ConversationLine[]>();
      versions.set(currentVersion, current);
      const display: ConversationLine[] = [];
      let parentLines: ConversationLine[] | undefined;

      for (let i = 0; i < lineage.length; i++) {
        const record = lineage[i]!;
        let lines = versions.get(record.version);
        if (!lines) {
          lines = await this.loadVersionMessages(record.version, true);
          versions.set(record.version, lines);
        }

        if (i === 0) {
          display.push(...lines);
        } else {
          const snapshotLineCount = resolveSnapshotLineCount(
            record,
            parentLines!,
            lines,
          );
          if (record.reason === 'replace') {
            display.push(
              ...replaceDisplayDeltas(
                parentLines!,
                lines.slice(0, snapshotLineCount),
              ),
            );
          }
          display.push(...lines.slice(snapshotLineCount));
        }
        parentLines = lines;
      }

      return withoutCompactSummaries(display);
    } catch (err) {
      console.warn(
        `[session ${this.meta.id}] unable to rebuild display history; using current conversation: ${(err as Error).message}`,
      );
      return withoutCompactSummaries(current);
    }
  }

  private async loadVersionMessages(
    version: number,
    requireFile = false,
    strict = false,
  ): Promise<ConversationLine[]> {
    if (requireFile) await fs.access(this.conversationPath(version));
    return readJsonl<ConversationLine>(
      this.conversationPath(version),
      (line, err, info) => {
        // `strict` callers (immutable citation reads) treat corruption as a hard
        // failure. A trailing partial line is not corruption — it is a write that
        // was interrupted mid-append, which `readJsonl` documents as safe to drop.
        // Throwing on it would report a healthy, actively-appended conversation as
        // unreadable.
        if (strict && !info.trailing) {
          throw new Error(
            `invalid conversation v${version} line: ${line.slice(0, 80)}…`,
            { cause: err },
          );
        }
        console.warn(
          `[session ${this.meta.id}] dropping bad conversation v${version} line: ${(err as Error).message}; raw=${line.slice(0, 80)}…`,
        );
      },
    );
  }

  /** Update context in place unless it changes an already generated prefix. */
  async switchVersion(
    reason: ConversationSwitchReason,
    newMessages: ConversationLine[],
    operator: 'harness' | 'plugin' = 'harness',
  ): Promise<number> {
    newMessages = structuredClone(newMessages);
    return this.withConversationWrite(async () => {
      const before = await this.loadVersionMessages(this.meta.current_conversation_version);
      await this.commitContextUnlocked({ before, messages: newMessages, reason, operator });
      return this.meta.current_conversation_version;
    });
  }

  /** Explicit user rewrite creates a display root and preserves one Undo pointer. */
  async rewriteConversation(
    messages: ConversationLine[],
    input: { kind: 'edit' | 'retry'; targetTurnId: string; requestNonce: string },
  ): Promise<number> {
    messages = structuredClone(messages);
    return this.withConversationWrite(async () => {
      const before = await this.loadVersionMessages(this.meta.current_conversation_version);
      await this.commitContextUnlocked({
        before, messages, display: [], reason: 'rewrite',
        rewrite: { kind: input.kind, target_turn_id: input.targetTurnId, request_nonce: input.requestNonce },
      });
      return this.meta.current_conversation_version;
    });
  }

  /** Undo moves the head; both causal histories remain addressable by citations. */
  async undoConversationRewrite(): Promise<number> {
    return this.withConversationWrite(async () => {
      const backup = this.meta.conversation_rewrite_backup;
      if (!backup) throw new ConversationRewriteUnavailableError();
      await fs.access(this.conversationPath(backup.version));
      this.meta.current_conversation_version = backup.version;
      this.sourceIndexCursor = null;
      delete this.meta.conversation_rewrite_backup;
      delete this.meta.context_usage;
      await this.persistMeta();
      return backup.version;
    });
  }

  private async nextConversationVersion(): Promise<number> {
    let maximum = this.meta.conversation_versions.reduce(
      (value, record) => Math.max(value, record.version),
      this.meta.current_conversation_version,
    );
    const entries = await fs.readdir(this.dir, { withFileTypes: true });
    for (const entry of entries) {
      const match = /^conversation\.v(\d+)\.jsonl$/.exec(entry.name);
      if (entry.isFile() && match) maximum = Math.max(maximum, Number(match[1]));
    }
    return maximum + 1;
  }

  // ── tool result archive────────────────────────────────

  async writeToolResult(toolUseId: string, content: string): Promise<ToolResultArchiveInfo> {
    const release = this.beginWrite();
    try {
      const p = this.toolResultPath(toolUseId);
      await fs.mkdir(path.dirname(p), { recursive: true });
      await atomicWriteFile(p, content);
      const stat = await fs.stat(p);
      return {
        path: p,
        relativePath: path.relative(this.workspace.root, p),
        sizeBytes: stat.size,
      };
    } finally {
      release();
    }
  }

  async readToolResult(toolUseId: string): Promise<string | null> {
    try {
      return await fs.readFile(this.toolResultPath(toolUseId), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  // ── final result archive────────────────────────────────

  /**
   * Persist a run's COMPLETE final text so a truncated preview stays
   * dereferenceable. Callers write this only when truncation
   * actually happened — an untruncated preview already *is* the full result, and
   * a second copy would just be dead weight.
   *
   * A different axis from {@link writeToolResult}: this is one run's final
   * result, that is one tool call's output. Both land under the session dir and
   * both are dereferenced with plain `read`, so both travel with the session
   * through archive / delete and need no separate lifecycle.
 */
  async writeFinalResult(content: string): Promise<ToolResultArchiveInfo> {
    const release = this.beginWrite();
    try {
      const p = this.finalResultPath();
      await fs.mkdir(path.dirname(p), { recursive: true });
      await atomicWriteFile(p, content);
      const stat = await fs.stat(p);
      return {
        path: p,
        relativePath: path.relative(this.workspace.root, p),
        sizeBytes: stat.size,
      };
    } finally {
      release();
    }
  }
}

function retainSealedRows(
  before: ConversationLine[],
  candidate: ConversationLine[],
  sealedCount: number,
): ConversationLine[] {
  if (sealedCount === 0) return candidate;
  const visibleCount = before.slice(0, sealedCount)
    .filter((line) => conversationLineToLLMMessage(line) !== null).length;
  let consumed = 0;
  let end = 0;
  while (end < candidate.length && consumed < visibleCount) {
    if (conversationLineToLLMMessage(candidate[end]!) !== null) consumed++;
    end++;
  }
  return [...before.slice(0, sealedCount), ...candidate.slice(end)];
}

function preserveGenerationMetadata(
  messages: ConversationLine[],
  before: ConversationLine[],
): ConversationLine[] {
  let cursor = 0;
  return messages.map((line) => {
    if (line.role !== 'assistant') return line;
    const match = before.findIndex((candidate, index) => index >= cursor
      && candidate.role === 'assistant'
      && (line.generation
        ? candidate.generation?.step_id === line.generation.step_id
        : candidate.turn_id === line.turn_id)
      && isDeepStrictEqual(candidate.content, line.content));
    if (match < 0) return line;
    cursor = match + 1;
    const generation = before[match]!.generation;
    return generation ? { ...line, generation } : line;
  });
}

function sameDisplayLine(left: ConversationLine, right: ConversationLine): boolean {
  const { source_index: _left, ...leftBody } = left;
  const { source_index: _right, ...rightBody } = right;
  return isDeepStrictEqual(leftBody, rightBody);
}

/** Keep original display history while replacing only the unconsumed input tail. */
function projectConversationDisplay(
  before: ConversationLine[],
  after: ConversationLine[],
  display: ConversationLine[],
): ConversationLine[] {
  let common = 0;
  while (common < before.length && common < after.length
    && sameDisplayLine(before[common]!, after[common]!)) common++;
  const removed = before.slice(common);
  const displaySuffix = display.slice(display.length - removed.length);
  if (removed.length === 0) return [...display, ...after.slice(common)];
  if (removed.length === displaySuffix.length && removed.every((line, index) => sameDisplayLine(line, displaySuffix[index]!))) {
    // A change before a generated assistant is a model-context rewrite; keep
    // those original user-visible turns and add only steering/repair deltas.
    if (!removed.some((line) => line.role === 'assistant' && conversationLineToLLMMessage(line))) {
      return [...display.slice(0, display.length - removed.length), ...after.slice(common)];
    }
  }
  return [...display, ...replaceDisplayDeltas(before, after)];
}

function conversationVersionLineage(
  meta: SessionMeta,
  currentVersion: number,
): ConversationVersionRecord[] | null {
  if (!Array.isArray(meta.conversation_versions)) return null;
  const byVersion = new Map(
    meta.conversation_versions.map((record) => [record.version, record]),
  );
  const reversed: ConversationVersionRecord[] = [];
  const seen = new Set<number>();
  let version: number | undefined = currentVersion;

  while (version !== undefined) {
    if (seen.has(version)) return null;
    seen.add(version);
    const record = byVersion.get(version);
    if (!record) return null;
    reversed.push(record);
    if (record.reason === 'rewrite') break;
    version = record.parent_version;
  }

  return reversed.reverse();
}

export class ConversationRewriteUnavailableError extends Error {
  constructor() {
    super('conversation rewrite backup is unavailable');
    this.name = 'ConversationRewriteUnavailableError';
  }
}

function resolveSnapshotLineCount(
  record: ConversationVersionRecord,
  parentLines: ConversationLine[],
  lines: ConversationLine[],
): number {
  if (record.snapshot_line_count !== undefined) {
    if (
      !Number.isInteger(record.snapshot_line_count) ||
      record.snapshot_line_count < 0 ||
      record.snapshot_line_count > lines.length
    ) {
      throw new Error(
        `invalid snapshot_line_count ${record.snapshot_line_count} for conversation v${record.version} (${lines.length} line(s))`,
      );
    }
    return record.snapshot_line_count;
  }

  if (record.reason === 'compact') {
    const inferred = inferLegacyCompactSnapshotLineCount(parentLines, lines);
    if (inferred !== null) return inferred;
  }
  return inferLegacySnapshotLineCountByTime(record, lines);
}

/** Recover `[compact_summary,...verbatim parent tail]` without new metadata. */
function inferLegacyCompactSnapshotLineCount(
  parentLines: ConversationLine[],
  lines: ConversationLine[],
): number | null {
  if (lines[0]?._synthetic !== 'compact_summary') return null;

  // Compaction operates on the model-facing list, which omits UI-only notices.
  // Ignore those rows when matching an old compact snapshot back to its parent.
  const parentModelLines = parentLines.filter(
    (line) => conversationLineToLLMMessage(line) !== null,
  );
  const maxOverlap = Math.min(parentModelLines.length, lines.length - 1);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      const parent = parentModelLines[parentModelLines.length - overlap + i]!;
      const child = lines[1 + i]!;
      if (
        parent.role !== child.role ||
        !isDeepStrictEqual(parent.content, child.content)
      ) {
        matches = false;
        break;
      }
    }
    if (matches) return 1 + overlap;
  }

  // A one-line compact snapshot has no retained tail. When more rows exist,
  // zero overlap is ambiguous (they may be post-compact appends), so let the
  // timestamp fallback find the boundary instead of treating every row after
  // the summary as a new display event.
  return lines.length === 1 ? 1 : null;
}

function inferLegacySnapshotLineCountByTime(
  record: ConversationVersionRecord,
  lines: ConversationLine[],
): number {
  const createdAt = Date.parse(record.created_at);
  if (!Number.isFinite(createdAt)) return lines.length;
  const firstAppend = lines.findIndex((line) => {
    const writtenAt = Date.parse(line.written_at);
    return Number.isFinite(writtenAt) && writtenAt > createdAt;
  });
  return firstAppend === -1 ? lines.length : firstAppend;
}

/**
 * A replace snapshot can introduce UI-visible state before its append boundary:
 * user steering merged into a tool_result, or an interrupted-tool repair. Emit
 * only candidates that were not already present in the parent snapshot.
 */
function replaceDisplayDeltas(
  parentLines: ConversationLine[],
  snapshotLines: ConversationLine[],
): ConversationLine[] {
  const parentCounts = new Map<string, number>();
  for (const line of parentLines) {
    if (!isReplaceDisplayDelta(line)) continue;
    const key = displayDeltaKey(line);
    parentCounts.set(key, (parentCounts.get(key) ?? 0) + 1);
  }

  const deltas: ConversationLine[] = [];
  for (const line of snapshotLines) {
    if (!isReplaceDisplayDelta(line)) continue;
    const key = displayDeltaKey(line);
    const remaining = parentCounts.get(key) ?? 0;
    if (remaining > 0) {
      parentCounts.set(key, remaining - 1);
    } else {
      deltas.push(line);
    }
  }

  deltas.push(...interruptedToolResultDeltas(parentLines, snapshotLines));
  return deltas;
}

/**
 * History repair sometimes appends a missing error tool_result block to an
 * existing user row instead of inserting a separately tagged row. Preserve
 * that repair in the display projection so the corresponding tool does not
 * regress from `error` to `running` when the parent transcript is replayed.
 */
function interruptedToolResultDeltas(
  parentLines: ConversationLine[],
  snapshotLines: ConversationLine[],
): ConversationLine[] {
  const parentCounts = new Map<string, number>();
  for (const line of parentLines) {
    for (const block of errorToolResultBlocks(line)) {
      const key = JSON.stringify(block);
      parentCounts.set(key, (parentCounts.get(key) ?? 0) + 1);
    }
  }

  const deltas: ConversationLine[] = [];
  for (const line of snapshotLines) {
    // A tagged replacement is already emitted in full by the loop above.
    if (isReplaceDisplayDelta(line)) continue;
    const added: Record<string, unknown>[] = [];
    for (const block of errorToolResultBlocks(line)) {
      const key = JSON.stringify(block);
      const remaining = parentCounts.get(key) ?? 0;
      if (remaining > 0) {
        parentCounts.set(key, remaining - 1);
      } else {
        added.push(block);
      }
    }
    if (added.length > 0) {
      deltas.push({
        role: 'user',
        content: added,
        turn_id: line.turn_id,
        written_at: line.written_at,
        _synthetic: 'interrupted_tool_result',
      });
    }
  }
  return deltas;
}

function errorToolResultBlocks(
  line: ConversationLine,
): Record<string, unknown>[] {
  if (line.role !== 'user' || !Array.isArray(line.content)) return [];
  return line.content.filter(
    (block): block is Record<string, unknown> => {
      if (typeof block !== 'object' || block === null) return false;
      const record = block as Record<string, unknown>;
      return (
        record['type'] === 'tool_result' &&
        typeof record['tool_use_id'] === 'string' &&
        record['is_error'] === true
      );
    },
  );
}

function isReplaceDisplayDelta(line: ConversationLine): boolean {
  return (
    line._synthetic === 'interrupted_tool_result' ||
    (line._synthetic === 'steering_message' &&
      (line._steering_messages?.length ?? 0) > 0)
  );
}

function displayDeltaKey(line: ConversationLine): string {
  return JSON.stringify({
    role: line.role,
    content: line.content,
    turn_id: line.turn_id,
    _synthetic: line._synthetic,
    _steering_messages: line._steering_messages,
    _subagent_completion_event_ids: line._subagent_completion_event_ids,
    display: line.display,
  });
}

function withoutCompactSummaries(
  lines: ConversationLine[],
): ConversationLine[] {
  return lines.filter((line) => line._synthetic !== 'compact_summary')
    .map(({ source_index: _sourceIndex, ...line }) => line);
}

/** Read `session.json` from disk. Returns null when the file is missing. */
export async function loadSessionMeta(
  workspaceRoot: string,
  type: SessionMeta['type'],
  id: string,
): Promise<SessionMeta | null> {
  return loadSessionMetaFromDir(sessionDir(workspaceRoot, type, id));
}

/**
 * Read `session.json` from an arbitrary session directory, independent of
 * the live `sessions/<type>/<id>` path shape. Used for archived sessions
 * under `sessions/.deleted/<id>`, which have no `type` subdirectory.
 */
export async function loadSessionMetaFromDir(
  dir: string,
): Promise<SessionMeta | null> {
  const file = path.join(dir, SESSION_JSON);
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw) as SessionMeta;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw e;
  }
}

/** Initial-version file writer for newly created sessions. */
export async function writeInitialConversation(
  workspaceRoot: string,
  meta: SessionMeta,
  initialMessages: ConversationLine[] = [],
): Promise<void> {
  const file = path.join(
    sessionDir(workspaceRoot, meta.type, meta.id),
    conversationFileName(meta.current_conversation_version),
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  const body = initialMessages.length
    ? initialMessages.map((m) => JSON.stringify(m)).join('\n') + '\n'
    : '';
  await atomicWriteFile(file, body);
}
