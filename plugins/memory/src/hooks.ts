import { observeCompactionTool } from './compaction.js';
// Memory plugin hook definitions.

import * as path from 'node:path';
import { releaseOverviewReads } from './tools.js';
import { promises as fs } from 'node:fs';
import {
  defineHook,
  spawnAutonomous,
  pluginLog,
  ipcRequest,
  notifyActivityChanged,
  type AutonomousExecutionResult,
} from '@a5/sdk/runtime';
import type { HookResult, LLMMessage, PermissionRule } from '@a5/sdk';
import {
  buildExtractionInstruction,
  buildPrefetchPrompt,
  buildPrefetchSteeringBody,
  PREFETCH_MAX_FILES,
  PREFETCH_MAX_FILE_LINES,
  PREFETCH_MAX_FILE_BYTES,
  type PrefetchPromptCandidate,
} from './prompts.js';
import {
  workspaceRoot,
  isInteractiveSession,
  userMemoryDir,
  workspaceMemoryDir,
  type Scope,
} from './paths.js';
import {
  readForegroundContext,
  readForegroundContextWithInventoryExcludingUserMessage,
  scopedMemoryKey,
  type VisibleMemoryInventory,
} from './conversation.js';
import { searchMemoryRoot } from './search.js';
import { logMemoryActivityError } from './activity-store.js';
import { recordWorkspaceMemoryProposalProvenance } from './proposal-provenance.js';
import {
  beginExtractionActivity,
  initializeExtractionActivity,
  finishExtractionActivity,
} from './activity.js';
import {
  canonicalMemoryPath,
  memoryAnnotations,
  readMemorySnapshot,
  type MemorySnapshot,
} from './annotations.js';

// ── hook: extraction agent (session.stop) ─────────────────────────────────

const EXTRACTION_PERMISSIONS: PermissionRule[] = [
  { effect: 'allow', pattern: 'memory_read' },
  { effect: 'allow', pattern: 'memory_edit' },
  { effect: 'allow', pattern: 'memory_write' },
  { effect: 'allow', pattern: 'memory_delete' },
  { effect: 'allow', pattern: 'memory_list' },
  { effect: 'allow', pattern: 'memory_search' },
];

// Number of recent messages the extraction agent should focus on.
const EXTRACTION_RECENT_MESSAGE_COUNT = 20;
const extractionOrigins = new Map<string, { sessionId: string; turnId: string }>();

export const extractMemoryHook = defineHook(
  'session.stop',
  async (payload, ctx): Promise<HookResult<'session.stop'>> => {
    if (payload.stop_reason !== 'end_turn') return {};
    const wsRoot = await workspaceRoot(ctx);
    if (!wsRoot) return {};

    if (!(await isInteractiveSession(ctx.workspace_id, payload.session_id))) return {};

    // Skip extraction if the main agent already changed memory this turn — the
    // model recorded what it deemed worth keeping/removing, so re-extracting is
    // redundant and would race the main agent on the same files.
    if (memoryChangedThisTurn.has(payload.session_id)) {
      pluginLog(
        'info',
        'memory-extract-skipped',
        'main agent changed memory this turn',
        { session_id: payload.session_id },
      );
      return {};
    }

    const foreground = await readForegroundContext(wsRoot, payload.session_id);
    if (foreground.messages.length === 0) return {};

    const instruction = buildExtractionInstruction({
      currentTurnId: payload.turn_id,
      recentMessageCount: EXTRACTION_RECENT_MESSAGE_COUNT,
    });

    const initial_messages: LLMMessage[] = [
      ...foreground.messages,
      { role: 'user', content: instruction },
    ];

    await initializeExtractionActivity(ctx.workspace_id!, wsRoot).catch((error) => {
      logMemoryActivityError('memory.activity.restore_failed', error, ctx.workspace_id!, payload.session_id);
    });

    // Detached on purpose: `spawnAutonomous` can queue behind the execution
    // pool, and awaiting it here would hold up the foreground turn's terminal
    // commit. Every failure degrades to a log — nothing throws
    // across the IPC boundary.
    void spawnAutonomous({
      workspace_id: ctx.workspace_id!,
      initial_messages,
      permissions: EXTRACTION_PERMISSIONS,
      subagent_delegation: {
        permission_ceiling: EXTRACTION_PERMISSIONS,
      },
      inherit_system_prompt_from_session_id: payload.session_id,
      cache_prefix_message_count: foreground.cachePrefixMessageCount,
      reason: 'memory.extract',
    }).then((handle) => {
      extractionOrigins.set(handle.session_id, {
        sessionId: payload.session_id,
        turnId: payload.turn_id,
      });
      beginExtractionActivity({
        workspaceId: ctx.workspace_id!,
        parentSessionId: payload.session_id,
        turnId: payload.turn_id,
        childSessionId: handle.session_id,
        runId: handle.run_id,
      });
      return handle
        .wait()
        .catch((err) => {
          // A run that already wrote memory still publishes its row below.
          pluginLog('warn', 'memory-extract-run-failed', String(err));
        })
        .finally(async () => {
          const published = await finishExtractionActivity(handle.session_id).catch((error) => {
            logMemoryActivityError('memory.activity.commit_failed', error, ctx.workspace_id!, handle.session_id);
            return null;
          });
          if (published) {
            notifyActivityChanged({
              workspace_id: published.workspaceId,
              source_id: `memory-extraction:${published.parentSessionId}:${published.turnId}`,
            });
          }
        });
    }).catch((err) => {
      pluginLog('warn', 'memory-extract-spawn-failed', String(err));
    });

    return {};
  },
  { id: 'memory-extract-on-stop' },
);

// ── turn tracking (for non-blocking prefetch) ───────────────
//
// Prefetch is fire-and-forget: the hook returns immediately and the spawned
// subagent's result is handled in a detached `.then()`. By the time it
// resolves, the originating user turn may already be over (a simple question
// answered in one round) or superseded by a newer user message. In either
// case the prefetched memories are DISCARDED — they only get injected if their
// originating turn is still running, so a simple question never pays the
// injection token cost.
//
// We key on the harness-issued `turn_id` (`session.user_message` payload) — no
// home-grown counter. `currentTurn` records each session's latest turn_id;
// `activeTurns` holds sessions whose turn is still running (cleared on
// `session.stop`).

const currentTurn = new Map<string, string>();
const activeTurns = new Set<string>();

/** True iff `sid`'s current turn is still the one identified by `turnId`. */
function isTurnLive(sid: string, turnId: string): boolean {
  return activeTurns.has(sid) && currentTurn.get(sid) === turnId;
}

// Interactive sessions whose MAIN agent changed memory during the current user
// turn. If set at `session.stop`, we skip the extraction agent —
// the user already had the model record memory this turn, so re-extracting
// would be redundant and risks read/write races on the same files. Reset at
// each turn start (`session.user_message`).
const memoryChangedThisTurn = new Set<string>();
const prefetchSpawnedTurns = new Set<string>();

function turnKey(sid: string, turnId: string): string {
  return `${sid}:${turnId}`;
}

// ── hook: mark turn end (session.stop, no guards) ──────────────────────────
//
// Always clears the active flag so a prefetch that resolves after the turn
// ended is discarded. Distinct from extractMemoryHook (which guards on
// stop_reason / interactive) because turn-end bookkeeping must run regardless.

export const markTurnEndHook = defineHook(
  'session.stop',
  async (payload): Promise<HookResult<'session.stop'>> => {
    releaseOverviewReads(payload.session_id);
    activeTurns.delete(payload.session_id);
    prefetchSpawnedTurns.delete(turnKey(payload.session_id, payload.turn_id));
    extractionOrigins.delete(payload.session_id);
    return {};
  },
  { id: 'memory-mark-turn-end' },
);

// ── hook: track main-agent memory mutation (session.post_tool_use) ─────────
//
// Marks the interactive session when its MAIN agent calls `memory_edit`,
// `memory_write`, `memory_move`, or `memory_delete`, so extraction can be skipped
// for that turn. Only interactive sessions are tracked (subagents mutate
// memory on their own autonomous session ids, which never reach extraction).

export const trackMemoryMutationHook = defineHook(
  'session.post_tool_use',
  async (payload, ctx): Promise<HookResult<'session.post_tool_use'>> => {
    observeCompactionTool(payload);
    if (
      payload.tool_name !== 'memory_edit' &&
      payload.tool_name !== 'memory_write' &&
      payload.tool_name !== 'memory_move' &&
      payload.tool_name !== 'memory_delete'
    ) {
      return {};
    }
    // post_tool_use fires for both successful and failed tool executions.
    // A rejected edit/write/move/delete did not mutate memory and must not suppress
    // the extraction agent for the rest of the foreground turn.
    if (payload.tool_result.type !== 'ok') return {};
    const content = payload.tool_result.content;
    if (payload.tool_name === 'memory_write' && content && typeof content === 'object' &&
      'changed' in content && content.changed === false) return {};
    const interactive = await isInteractiveSession(ctx.workspace_id, payload.session_id);
    const wsRoot = await workspaceRoot(ctx);
    // Activity facts are recorded in the tools' mutation lock. Post-tool IPC
    // may arrive out of commit order and must never replay those changes.
    const origin = interactive
      ? { sessionId: payload.session_id, turnId: payload.turn_id }
      : extractionOrigins.get(payload.session_id);
    if (origin && wsRoot) {
      await recordWorkspaceMemoryProposalProvenance({
        workspaceRoot: wsRoot,
        toolName: payload.tool_name,
        toolArgs: payload.tool_args,
        sessionId: origin.sessionId,
        turnId: origin.turnId,
      });
    }
    if (interactive) memoryChangedThisTurn.add(payload.session_id);
    return {};
  },
  { id: 'memory-track-mutation' },
);

// ── hook: turn start bookkeeping (session.user_message) ───────────────────

const PREFETCH_PERMISSIONS: PermissionRule[] = [];

const PREFETCH_CANDIDATE_LIMIT = 20;
const PREFETCH_BM25_MIN_SCORE = 0.01;
const PREFETCH_QUERY_MAX_CHARS = 4_000;
const PREFETCH_PRIOR_USER_MESSAGES = 4;
const PREFETCH_PROMPT_SNAPSHOT_WAIT_MS = 2_000;
const PREFETCH_PROMPT_SNAPSHOT_POLL_MS = 25;

type PrefetchSelection = { scope: Scope; path: string };
type MemoryRoots = Record<Scope, string>;
type PreparedPrefetchCandidate = PrefetchPromptCandidate & MemorySnapshot;

interface PrefetchDecisionCounts {
  candidates: number;
  already_visible: number;
  duplicate_body: number;
  sent_to_selector: number;
  selected: number;
  injected: number;
}

export const trackTurnStartHook = defineHook(
  'session.user_message',
  async (payload, ctx): Promise<HookResult<'session.user_message'>> => {
    const sid = payload.session_id;
    // Only interactive sessions prefetch — this also prevents the prefetch
    // subagent's own (autonomous) session from recursively spawning prefetch.
    if (!(await isInteractiveSession(ctx.workspace_id, sid))) return {};

    // Record this session's current turn (harness-issued turn_id).
    const myTurnId = payload.turn_id;
    currentTurn.set(sid, myTurnId);
    activeTurns.add(sid);
    // New turn → clear the "main agent changed memory" flag.
    memoryChangedThisTurn.delete(sid);
    prefetchSpawnedTurns.delete(turnKey(sid, myTurnId));

    return {};
  },
  { id: 'memory-track-turn-start' },
);

// ── hook: prefetch agent (session.user_message) ───────────────────────────

export const prefetchMemoryHook = defineHook(
  'session.user_message',
  async (payload, ctx): Promise<HookResult<'session.user_message'>> => {
    const wsRoot = await workspaceRoot(ctx);
    if (!wsRoot) return {};

    const sid = payload.session_id;
    if (!(await isInteractiveSession(ctx.workspace_id, sid))) return {};
    const myTurnId = payload.turn_id;
    if (!isTurnLive(sid, myTurnId)) return {};

    const key = turnKey(sid, myTurnId);
    if (prefetchSpawnedTurns.has(key)) return {};
    prefetchSpawnedTurns.add(key);

    void runPrefetchForTurn({
      workspaceId: ctx.workspace_id!,
      wsRoot,
      sid,
      turnId: myTurnId,
      userMessage: payload.message,
    }).catch((err) => {
      pluginLog('warn', 'memory-prefetch-spawn-failed', String(err));
    });

    return {};
  },
  { id: 'memory-prefetch-on-user-message' },
);

async function runPrefetchForTurn(input: {
  workspaceId: string;
  wsRoot: string;
  sid: string;
  turnId: string;
  userMessage: string;
}): Promise<void> {
  const counts: PrefetchDecisionCounts = {
    candidates: 0,
    already_visible: 0,
    duplicate_body: 0,
    sent_to_selector: 0,
    selected: 0,
    injected: 0,
  };
  const workspaceMemRoot = workspaceMemoryDir(input.wsRoot);
  const userMemRoot = userMemoryDir();
  try {
    if (!(await waitForFrozenSystemPrompt(input.wsRoot, input.sid))) return;
    // Foreground history WITHOUT the latest foreground user message — the
    // prefetch task prompt embeds that message verbatim, so the autonomous
    // spawn must not have it as the last `initial_messages` entry as well.
    const foregroundSnapshot =
      await readForegroundContextWithInventoryExcludingUserMessage(
        input.wsRoot,
        input.sid,
        input.userMessage,
      );
    const foreground = foregroundSnapshot.context;
    const ranked = await rankPrefetchCandidates(
      foreground.messages,
      foregroundSnapshot.visibleMemories,
      input.userMessage,
      userMemRoot,
      workspaceMemRoot,
    );
    Object.assign(counts, ranked.counts);
    const candidates = ranked.candidates;
    if (candidates.length === 0) return;
    if (!isTurnLive(input.sid, input.turnId)) return;

    const handle = await spawnAutonomous({
      workspace_id: input.workspaceId,
      initial_messages: [
        ...foreground.messages,
        {
          role: 'user',
          content: buildPrefetchPrompt({
            candidates,
            userMessage: input.userMessage,
          }),
        },
      ],
      permissions: PREFETCH_PERMISSIONS,
      reason: 'memory.prefetch',
      inherit_system_prompt_from_session_id: input.sid,
      cache_prefix_message_count: foreground.cachePrefixMessageCount,
    });
    const result = await handle.wait();
    const delivered = await onPrefetchDone(
      result,
      input.sid,
      input.turnId,
      {
        user: userMemRoot,
        workspace: workspaceMemRoot,
      },
      candidates,
    );
    counts.selected = delivered.selected;
    counts.injected = delivered.injected;
  } finally {
    pluginLog(
      'info',
      'memory-prefetch-decision',
      'memory prefetch candidate decision',
      {
        session_id: input.sid,
        turn_id: input.turnId,
        ...counts,
      },
    );
  }
}

async function waitForFrozenSystemPrompt(
  wsRoot: string,
  sid: string,
): Promise<boolean> {
  const deadline = Date.now() + PREFETCH_PROMPT_SNAPSHOT_WAIT_MS;
  while (Date.now() <= deadline) {
    if (await hasFrozenSystemPrompt(wsRoot, sid)) return true;
    await sleep(PREFETCH_PROMPT_SNAPSHOT_POLL_MS);
  }
  pluginLog(
    'debug',
    'memory-prefetch-skipped-no-system-prompt',
    'parent session system prompt snapshot was not frozen before prefetch timeout',
    { session_id: sid },
  );
  return false;
}

async function hasFrozenSystemPrompt(wsRoot: string, sid: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(
      path.join(wsRoot, '.a5/sessions/interactive', sid, 'session.json'),
      'utf8',
    );
    const meta = JSON.parse(raw) as {
      system_prompt_snapshot?: { assembled_at?: unknown };
    };
    return typeof meta.system_prompt_snapshot?.assembled_at === 'string' &&
      meta.system_prompt_snapshot.assembled_at.length > 0;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rankPrefetchCandidates(
  foregroundMessages: LLMMessage[],
  visibleMemories: VisibleMemoryInventory,
  latestUserMessage: string,
  userRoot: string,
  workspaceRootAbs: string,
): Promise<{
  candidates: PreparedPrefetchCandidate[];
  counts: Pick<
    PrefetchDecisionCounts,
    'candidates' | 'already_visible' | 'duplicate_body' | 'sent_to_selector'
  >;
}> {
  const query = buildPrefetchQuery(foregroundMessages, latestUserMessage);
  if (query.trim().length === 0) {
    return {
      candidates: [],
      counts: {
        candidates: 0,
        already_visible: 0,
        duplicate_body: 0,
        sent_to_selector: 0,
      },
    };
  }

  const [userHits, workspaceHits] = await Promise.all([
    searchScopedPrefetchCandidates('user', userRoot, query),
    searchScopedPrefetchCandidates('workspace', workspaceRootAbs, query),
  ]);
  const scored = [...userHits, ...workspaceHits]
    .filter((hit) => (hit.score ?? 0) > PREFETCH_BM25_MIN_SCORE)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const counts = {
    candidates: scored.length,
    already_visible: 0,
    duplicate_body: 0,
    sent_to_selector: 0,
  };
  const seenDigests = new Set<string>();
  const eligible: PreparedPrefetchCandidate[] = [];
  for (const candidate of scored) {
    if (visibleMemories.digests.has(candidate.contentDigest)) {
      counts.already_visible += 1;
      pluginLog(
        'debug',
        'memory-prefetch-filtered',
        'memory version is already visible in current context',
        { scope: candidate.scope, path: candidate.path },
      );
      continue;
    }
    if (seenDigests.has(candidate.contentDigest)) {
      counts.duplicate_body += 1;
      pluginLog(
        'debug',
        'memory-prefetch-filtered',
        'duplicate unseen memory body lost to a higher-scoring candidate',
        { scope: candidate.scope, path: candidate.path },
      );
      continue;
    }
    seenDigests.add(candidate.contentDigest);
    const visibleAtPath = visibleMemories.byScopedPath.get(
      scopedMemoryKey(candidate.scope, candidate.path),
    );
    eligible.push({
      ...candidate,
      ...(visibleAtPath && !visibleAtPath.has(candidate.contentDigest)
        ? { updatedSinceVisible: true }
        : {}),
    });
  }
  const candidates = eligible.slice(0, PREFETCH_CANDIDATE_LIMIT);
  counts.sent_to_selector = candidates.length;
  return { candidates, counts };
}

async function searchScopedPrefetchCandidates(
  scope: Scope,
  root: string,
  query: string,
): Promise<PreparedPrefetchCandidate[]> {
  try {
    const hits = await searchMemoryRoot(root, query);
    const candidates: PreparedPrefetchCandidate[] = [];
    for (const hit of hits) {
      try {
        const snapshot = await readMemorySnapshot(root, scope, hit.path, { resolveIdentity: false });
        candidates.push({
          ...snapshot,
          score: hit.score,
        });
      } catch (err) {
        pluginLog(
          'debug',
          'memory-prefetch-candidate-skipped',
          String(err),
          { scope, path: hit.path },
        );
      }
    }
    return candidates;
  } catch (err) {
    pluginLog('debug', 'memory-prefetch-bm25-failed', String(err), { scope });
    return [];
  }
}

function buildPrefetchQuery(
  priorMessages: LLMMessage[],
  latestUserMessage: string,
): string {
  // Latest foreground user message is no longer in `priorMessages` (it is
  // embedded into the prefetch task prompt instead), so we must seed the
  // BM25 query with it explicitly. We then back-fill with up to
  // PREFETCH_PRIOR_USER_MESSAGES earlier user messages from the prior
  // history for context ("continue with that approach" etc.).
  const userTexts: string[] = [];
  const latest = latestUserMessage.trim();
  if (latest) userTexts.push(latest);
  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const msg = priorMessages[i];
    if (!msg || msg.role !== 'user') continue;
    const text = userTextForQuery(msg);
    if (!text) continue;
    userTexts.push(text);
    if (userTexts.length >= PREFETCH_PRIOR_USER_MESSAGES + 1) break;
  }
  return userTexts.join('\n\n').slice(0, PREFETCH_QUERY_MAX_CHARS);
}

function userTextForQuery(msg: LLMMessage): string {
  const { content } = msg;
  if (typeof content === 'string') return content.trim();
  const parts: string[] = [];
  for (const block of content) {
    if ((block as { type?: string }).type !== 'text') continue;
    const text = (block as { text?: unknown }).text;
    if (typeof text === 'string' && text.trim()) parts.push(text.trim());
  }
  return parts.join('\n').trim();
}

/**
 * Detached handler for a completed prefetch subagent. Reads the selected
 * memory files (truncated) and injects them into the originating interactive
 * session via `main/push_steering` — but only if that turn is still live.
 */
async function onPrefetchDone(
  result: AutonomousExecutionResult,
  sid: string,
  myTurnId: string,
  roots: MemoryRoots,
  candidates: PreparedPrefetchCandidate[],
): Promise<{ selected: number; injected: number }> {
  if (!isTurnLive(sid, myTurnId)) {
    pluginLog('debug', 'memory-prefetch-discarded', 'turn ended before prefetch returned', {
      session_id: sid,
      turn_id: myTurnId,
    });
    return { selected: 0, injected: 0 };
  }

  const selected = parseSelectedMemories(result.final_text ?? '', candidates);
  if (selected.length === 0) return { selected: 0, injected: 0 };

  const candidateByRef = new Map(
    candidates.map((candidate) => [
      scopedMemoryKey(candidate.scope, candidate.path),
      candidate,
    ]),
  );
  const files: Array<MemorySnapshot & { content: string }> = [];
  const injectedDigests = new Set<string>();
  for (const ref of selected) {
    if (ref.path === 'MEMORY.md') continue;
    let canonicalPath: string;
    try {
      canonicalPath = canonicalMemoryPath(ref.path);
    } catch {
      continue;
    }
    const prepared = candidateByRef.get(scopedMemoryKey(ref.scope, canonicalPath));
    if (!prepared) continue;
    try {
      const snapshot = await readMemorySnapshot(
        roots[ref.scope],
        ref.scope,
        canonicalPath,
      );
      if (
        snapshot.name !== prepared.name ||
        snapshot.description !== prepared.description
      ) {
        pluginLog(
          'debug',
          'memory-prefetch-selection-stale',
          'memory selector metadata changed before injection',
          { scope: ref.scope, path: canonicalPath },
        );
        continue;
      }
      if (injectedDigests.has(snapshot.contentDigest)) continue;
      injectedDigests.add(snapshot.contentDigest);
      files.push({
        ...snapshot,
        content: truncateForInjection(snapshot.content),
      });
    } catch (err) {
      pluginLog(
        'debug',
        'memory-prefetch-selection-stale',
        String(err),
        { scope: ref.scope, path: canonicalPath },
      );
    }
  }
  if (files.length === 0) {
    return { selected: selected.length, injected: 0 };
  }

  // Re-check just before pushing: the turn may have ended while we read files.
  if (!isTurnLive(sid, myTurnId)) {
    pluginLog('debug', 'memory-prefetch-discarded', 'turn ended while reading memory files', {
      session_id: sid,
      turn_id: myTurnId,
    });
    return { selected: selected.length, injected: 0 };
  }

  const body = buildPrefetchSteeringBody(files);
  if (!body) return { selected: selected.length, injected: 0 };

  await ipcRequest('main/push_steering', {
    target_sessions: [sid],
    items: [
      {
        message: {
          from: 'memory',
          content: body,
          annotations: memoryAnnotations(files),
        },
        arrived_at: new Date().toISOString(),
        source: 'plugin_async',
      },
    ],
  });
  pluginLog('info', 'memory-prefetch-injected', `${files.length} memories`, {
    count: files.length,
    session_id: sid,
    turn_id: myTurnId,
    memories: files.map((file) => ({ scope: file.scope, path: file.path })),
  });
  return { selected: selected.length, injected: files.length };
}

/**
 * Atomically validate the selector's `{"selected_memories": [...]}` output.
 * Any malformed or manifest-external entry invalidates the whole response.
 */
function parseSelectedMemories(
  text: string,
  candidates: PrefetchPromptCandidate[],
): PrefetchSelection[] {
  const trimmed = text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed)) return [];
  if (
    Object.keys(parsed).some((key) => key !== 'selected_memories') ||
    !Array.isArray(parsed['selected_memories']) ||
    parsed['selected_memories'].length > PREFETCH_MAX_FILES
  ) {
    return [];
  }
  const arr = parsed['selected_memories'];
  const candidateRefs = new Set(
    candidates.map((candidate) =>
      scopedMemoryKey(candidate.scope, candidate.path),
    ),
  );
  const seen = new Set<string>();
  const out: PrefetchSelection[] = [];
  for (const item of arr) {
    let selection: PrefetchSelection;
    if (typeof item === 'string') {
      try {
        selection = {
          scope: 'workspace',
          path: canonicalMemoryPath(item),
        };
      } catch {
        return [];
      }
    } else if (isPlainRecord(item)) {
      if (
        Object.keys(item).some((key) => key !== 'scope' && key !== 'path') ||
        (item['scope'] !== 'user' && item['scope'] !== 'workspace') ||
        typeof item['path'] !== 'string'
      ) {
        return [];
      }
      try {
        selection = {
          scope: item['scope'],
          path: canonicalMemoryPath(item['path']),
        };
      } catch {
        return [];
      }
    } else {
      return [];
    }
    const key = scopedMemoryKey(selection.scope, selection.path);
    if (!candidateRefs.has(key) || seen.has(key)) return [];
    seen.add(key);
    out.push(selection);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Truncate a memory file to the first N lines, then cap at the byte limit. */
function truncateForInjection(content: string): string {
  let out = content.split('\n').slice(0, PREFETCH_MAX_FILE_LINES).join('\n');
  if (Buffer.byteLength(out, 'utf8') > PREFETCH_MAX_FILE_BYTES) {
    out = Buffer.from(out, 'utf8')
      .subarray(0, PREFETCH_MAX_FILE_BYTES)
      .toString('utf8')
      .replace(/�+$/, ''); // drop a partial trailing multibyte char
  }
  return out;
}

export const _memoryPrefetchTestHooks = {
  rankPrefetchCandidates,
  parseSelectedMemories,
  truncateForInjection,
};
