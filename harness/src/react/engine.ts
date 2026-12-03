// ReAct engine — runs one user turn.
//
// `runTurn` is the only thing ACP `prompt` calls. It owns:
//   - firing the seven session lifecycle hooks at A5's canonical points
//   - LLM streaming via `streamMessage` + ACP `session/update` notifications
//   - tool dispatch loop (permission → dispatch → archive → tool_result)
//   - error handling (retry / fallback / escalate)
//   - basic token-budget truncation
//
// What's intentionally *not* here yet:
//   - HookBus is a no-op stub until Phase 5
//   - SteeringQueue drain (Phase 5)

import type Anthropic from '@anthropic-ai/sdk';
import { recordMemoryUse, acquireMemoryReadLease } from '@a5/sdk/runtime';
import * as path from 'node:path';
import * as os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import {
  A5ErrorCode,
  normalizeAnnotations,
  FILE_CHANGES_ANNOTATION,
  parseFileChanges,
  type A5Error,
  type LLMContentBlock,
  type LLMMessage,
  type LLMResponse,
  type SkillManifest,
  type ToolCallContext,
  type ToolResult,
} from '@a5/sdk';
import { APIUserAbortError } from '@anthropic-ai/sdk';
import type { Session } from '../core/session/index.js';
import { projectSessionAnnotationIndex } from '../core/session/annotation-index.js';
import type {
  ConversationLine,
  PersistedAnnotationRecord,
  UserInputSnapshot,
} from '../core/session/types.js';
import {
  generateSessionTitle,
  shouldGenerateSessionTitle,
} from '../core/session/title-generation.js';
import type { HarnessServices } from '../core/services.js';
import type {
  AgentExecutionBudget,
  ModelTokenBudgetMode,
} from '../core/agent-execution/types.js';
import { capabilityDigestForToolPolicy } from '../core/agent-execution/capability.js';
import {
  SubagentDomainError,
  type ApprovedSubagentSpawnPlan,
  type SubagentCallerContext,
  type SubagentSpawnPreview,
} from '../core/subagent/index.js';
import type { ScheduledTaskCommandInput } from '../core/scheduler/index.js';
import {
  AUTONOMOUS_TOOL_POLICY_REVISION,
  permissionPatternsForVisibleTools,
} from '../core/subagent/tool-policy.js';
import { DelegatedPermissionGrantDeniedError } from '../core/permissions/index.js';
import type { SteeringInjectionRecord } from '../core/steering/injections.js';
import {
  withTrace,
  currentTrace,
  type TraceContext,
} from '../core/logging/tracer.js';
import type { LogWriter } from '../core/logging/writer.js';
import { shortId, prefixedId } from '../shared/ids.js';
import {
  makeAnthropicClient,
  streamMessage,
  applyPromptCache,
  isAnthropicError,
  isAnthropicConnectionError,
  isAnthropicTimeoutError,
} from './llm/anthropic-client.js';
import {
  assembleSystemPrompt,
  refreshSystemPromptSkills,
  sessionStartedEnv,
} from './system-prompt/assembler.js';
import {
  aggregateTools,
  dispatchTool,
  toAnthropicTools,
  type AggregateOutput,
} from './tools/registry.js';
import type { RuntimeToolProfile } from './tools/profile.js';
import { ContentDigestTurn } from '../core/content-digest/activity.js';
import {
  checkPermission,
  renderToolPermissionDeniedMessage,
  ScheduledTaskPreviewError,
} from './permission/runtime.js';
import { normalizeScheduledTaskToolArgs } from './tools/builtin/scheduled-task.js';
import { maybeArchive } from './tool-archive/archive.js';
import { acceptFileInputSnapshots, prepareFileInputs } from './file-inputs.js';
import { ContextManager, estimateMessagesTokens } from './context/manager.js';
import {
  assemble as assembleContext,
  preserveCompactedTailMetadata,
  preserveTransformedLineMetadata,
  summarizeInline,
} from './context/pipeline.js';
import {
  lineToLLMMessage,
  logTokenCountFallback,
  pushContextUsage,
  pushReportedContextUsage,
  reportedTokenUsage,
  resolveRequestInputTokens,
  type TokenCountPhase,
} from './context/usage.js';
import { handleError, toA5Error } from './error/handler.js';
import {
  logErrorBestEffort,
  runGuarded,
} from './error/guarded.js';
import { parseRetryAfterMs } from './error/backoff.js';
import { pLimit } from './p-limit.js';
import { spawnAutonomous as spawnAutonomousRunner } from '../core/autonomous/runner.js';
import { envPositiveInt } from '../shared/env.js';
import {
  resolveRetryConfig,
  resolveMaxTokens,
  resolveContextBudgetTokens,
  resolveContextBudget,
  deriveRequestMaxTokens,
} from '../core/daemon/config.js';
import {
  renderDelegatedPermissionGrantDenied,
  renderMaintenanceDelegationSystemContext,
  renderScheduledTaskSystemContext,
  renderSubagentDomainError,
  retryStatusLine,
  renderToolNotVisibleMessage,
  renderReadToolContent,
  SUBAGENT_TOOL_BUDGET_EXHAUSTED_MESSAGE,
} from '../prompts.js';
import { xdgConfigA5 } from '../core/daemon/xdg.js';
import { collectSkillsForWorkspace } from '../skills/discovery.js';
export { collectSkillsForWorkspace } from '../skills/discovery.js';
import type { RuntimeIO } from './runtime-io.js';
import {
  renderSkillInjectionMessage,
  type SyntheticInjection,
} from './skill-loader.js';
import { repairInterruptedToolCalls } from './history-repair.js';
import {
  REQUEST_USER_INPUT_EXCLUSIVE_BATCH_ERROR,
  REQUEST_USER_INPUT_TOOL_NAME,
  summarizeRequestUserInputResult,
} from './user-input.js';

export interface RunTurnInput {
  session: Session;
  services: HarnessServices;
  /** When `null`, runTurn resumes the current state (no new user message). */
  userInput: {
    text: string;
    turn_id?: string;
    displayText?: string;
    displayContext?: unknown;
    request_nonce?: string;
    inputSnapshot?: UserInputSnapshot;
    persist?: (line: ConversationLine) => Promise<void>;
    suppressTitleGeneration?: boolean;
  } | null;
  io: RuntimeIO;
  /** Registry-owned interactive runs persist/clear active_turn themselves. */
  activeTurnOwner?: 'engine' | 'registry';
  /** Daemon registry execution identity; authoritative when supplied. */
  turnId?: string;
  /** Daemon-global run identity, threaded into builtin tool context. */
  runId?: string;
  /** Registry-owned durable projection of user steering actually consumed by this turn. */
  onUserSteeringConsumed?: (texts: string[]) => Promise<void>;
  /** Pre-derived trace for continuations crossing a durable async boundary. */
  traceContext?: TraceContext;
  /** Frozen autonomous execution budget. */
  executionBudget?: AgentExecutionBudget;
  /** Defaults to hard for legacy/direct callers. */
  executionBudgetMode?: ModelTokenBudgetMode;
  /** Daemon-internal frozen profile resolution; never accepted from ACP/tools. */
  llmConfigOverride?: import('../core/daemon/config.js').LlmConfig;
  /** Main-process-only exact-name/provider tool capability for this execution. */
  toolProfile?: RuntimeToolProfile;
  /** Mutable daemon-internal accumulator; model_tokens counts request messages only. */
  executionUsage?: { model_tokens: number; tool_calls: number };
  /**
   * Shared source-tree accumulator used by nested autonomous executions. The
   * per-run executionUsage remains local for completion records.
 */
  executionAggregateUsage?: { model_tokens: number; tool_calls: number };
  /** Immutable descriptor/handler binding owned by one autonomous execution. */
  toolRegistrySnapshot?: AggregateOutput;
  /**
   * Optional prompt-cache BP2 override for this run. `undefined` keeps legacy
   * behavior (cache the final message); `null` skips BP2; a number caches that
   * message's last cacheable block.
 */
  promptCacheMessageBreakpointIndex?: number | null;
}

export interface RunTurnOutput {
  stopReason:
    | 'end_turn'
    | 'max_tokens'
    | 'stop_sequence'
    | 'tool_use'
    | 'refusal'
    | 'cancelled'
    | 'error';
  finalMessage: LLMResponse | null;
  /** Original canonical failure when a hook converts it to a fallback message. */
  error?: A5Error;
}

// Max tools dispatched concurrently in a single tool round.
// A model can return dozens of `tool_use` blocks at once; this caps how many
// hit pluginHost / MCP servers / file handles simultaneously. Same back-pressure
// rationale as `autonomous.max_concurrent` (default 20) but at tool granularity,
// so it's set more conservatively. NOTE: this is a PER-ROUND local cap (a fresh
// pLimit per tool round), ORTHOGONAL to the global autonomous semaphore — under
// many concurrent autonomous turns the two MULTIPLY (N turns × configured tool
// cap in flight), not add. The default is intentionally env-overridable rather
// than an A5Config field: this is a process-level back-pressure knob.
export const DEFAULT_TOOL_CONCURRENCY = 8;
export const DEFAULT_PAUSE_TURN_MAX_CONTINUATIONS = 10;

export function resolveToolConcurrency(): number {
  return envPositiveInt('A5_TOOL_CONCURRENCY') ?? DEFAULT_TOOL_CONCURRENCY;
}

export function resolvePauseTurnMaxContinuations(): number {
  return envPositiveInt('A5_PAUSE_TURN_MAX_CONTINUATIONS') ??
    DEFAULT_PAUSE_TURN_MAX_CONTINUATIONS;
}

export async function runTurn(input: RunTurnInput): Promise<RunTurnOutput> {
  const { session, services, userInput } = input;
  const llmCfg = input.llmConfigOverride ?? services.config?.llm;
  if (!llmCfg) {
    throw {
      code: A5ErrorCode.HARNESS_INTERNAL,
      source: 'harness',
      retryable: false,
      message: 'no llm config; cannot run turn',
    } satisfies A5Error;
  }

  const turnId = input.turnId ?? userInput?.turn_id ?? prefixedId('turn');
  const workspaceId = session.meta.workspace_id;
  const digestTurn = input.runId ? new ContentDigestTurn(input.runId, turnId) : undefined;
  const traceContext: TraceContext = {
    ...(input.traceContext ?? {
      trace_id: shortId(),
      span_id: shortId(),
    }),
    workspace_id: workspaceId,
    session_id: session.meta.id,
  };
  return withTrace(
    traceContext,
    async () => {
      // L1 Turn 边界：runGuarded 包住*整个* runTurnInner（非仅 LLM 调用），
      // 任意阶段的 throw 都经 logError 落盘（scope:'turn'）后归一成 A5Error escalate，由
      // prompt() 转错误响应而非裸冒泡炸 daemon。LLM 调用额外走 §3.3 重试/fallback 预算后才到此。
      const writer = await services.pickLog(workspaceId);
      const res = await runGuarded(
        writer,
        {
          kind: 'turn',
          workspaceId,
          sessionId: session.meta.id,
          fields: { turn_id: turnId },
        },
        () => runTurnInner({ ...input, llmCfg, turnId, digestTurn }),
      );
      const stoppedByUser =
        input.io.abort?.aborted === true &&
        input.io.abort.reason === 'user_cancelled';
      if (
        !res.ok &&
        session.meta.type === 'interactive' &&
        input.io.abort?.aborted !== true
      ) {
        await publishTurnError({
          session,
          io: input.io,
          writer,
          turnId,
          error: res.error,
        });
      }
      if (stoppedByUser && session.meta.type === 'interactive') {
        await publishTurnStopped({
          session,
          io: input.io,
          writer,
          turnId,
        });
      }
      // Clear the in-flight sentinel on any *clean* completion (success, handled
      // error, or cancel). Only a process crash leaves it set → swept on restart
      //. No-op when the turn threw before the sentinel was set.
      if (input.activeTurnOwner !== 'registry') {
        await clearActiveTurn(session, turnId);
      }
      if (!res.ok) {
        if (stoppedByUser) {
          return { stopReason: 'cancelled', finalMessage: null };
        }
        throw res.error;
      }
      return res.value;
    },
  );
}

const TURN_ERROR_MESSAGE_MAX_CHARS = 4_000;

/**
 * Build the canonical user conversation line. Shared by the normal turn path and
 * the already-cancelled projection pass so both persist byte-identical history —
 * `display` / `request_nonce` shape must not diverge between them.
 */
function userConversationLine(
  userInput: NonNullable<RunTurnInput['userInput']>,
  turnId: string,
  content: string,
): ConversationLine {
  return {
    role: 'user',
    content,
    turn_id: turnId,
    written_at: new Date().toISOString(),
    ...(userInput.displayText !== undefined || userInput.displayContext
      ? {
          display: {
            ...(userInput.displayText !== undefined
              ? { text: userInput.displayText }
              : {}),
            ...(userInput.displayContext
              ? { context: userInput.displayContext }
              : {}),
          },
        }
      : {}),
    ...(userInput.request_nonce
      ? { request_nonce: userInput.request_nonce }
      : {}),
    ...(userInput.inputSnapshot
      ? { input_snapshot: structuredClone(userInput.inputSnapshot) }
      : {}),
  };
}

async function publishTurnStopped(input: {
  session: Session;
  io: RuntimeIO;
  writer: LogWriter;
  turnId: string;
}): Promise<void> {
  const line: ConversationLine = {
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    turn_id: input.turnId,
    written_at: new Date().toISOString(),
    _synthetic: 'turn_stopped_notice',
  };
  const [persisted, pushed] = await Promise.allSettled([
    Promise.resolve().then(() => input.session.appendMessage(line)),
    Promise.resolve().then(() =>
      input.io.sessionUpdate({
        sessionId: input.session.meta.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { a5_notice: 'turn_stopped_by_user' },
        },
      }),
    ),
  ]);
  const failed = [
    ...(persisted.status === 'rejected' ? ['persist'] : []),
    ...(pushed.status === 'rejected' ? ['push'] : []),
  ];
  if (failed.length === 0) return;

  try {
    await input.writer.write({
      level: 'warn',
      source: 'harness',
      event: 'turn.stop_projection_failed',
      message: `turn stop projection failed: ${failed.join(', ')}`,
      fields: { turn_id: input.turnId, failed_destinations: failed },
    });
  } catch {
    /* best-effort — never turn a successful cancellation into a failure */
  }
}

async function publishTurnError(input: {
  session: Session;
  io: RuntimeIO;
  writer: LogWriter;
  turnId: string;
  error: A5Error;
}): Promise<void> {
  const message = presentTurnErrorMessage(input.error.message);
  const publicError = {
    code: input.error.code,
    source: input.error.source,
    message,
  };
  const line: ConversationLine = {
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    turn_id: input.turnId,
    written_at: new Date().toISOString(),
    _synthetic: 'turn_error_notice',
    display: {
      text: message,
      error: {
        code: input.error.code,
        source: input.error.source,
      },
    },
  };

  const [persisted, pushed] = await Promise.allSettled([
    Promise.resolve().then(() => input.session.appendMessage(line)),
    Promise.resolve().then(() =>
      input.io.sessionUpdate({
        sessionId: input.session.meta.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { a5_error: publicError },
        },
      }),
    ),
  ]);
  const failed = [
    ...(persisted.status === 'rejected' ? ['persist'] : []),
    ...(pushed.status === 'rejected' ? ['push'] : []),
  ];
  if (failed.length === 0) return;

  // Error projection is secondary to the original A5Error. Record degradation
  // without replacing that error or writing a duplicate `error.turn` entry.
  try {
    await input.writer.write({
      level: 'warn',
      source: 'harness',
      event: 'turn.error_projection_failed',
      message: `turn error projection failed: ${failed.join(', ')}`,
      fields: { turn_id: input.turnId, failed_destinations: failed },
    });
  } catch {
    /* best-effort — never mask the original turn failure */
  }
}

function presentTurnErrorMessage(message: unknown): string {
  const raw = typeof message === 'string' ? message : String(message ?? '');
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (!cleaned) return 'The turn failed.';
  if (cleaned.length <= TURN_ERROR_MESSAGE_MAX_CHARS) return cleaned;
  return `${cleaned.slice(0, TURN_ERROR_MESSAGE_MAX_CHARS - 1)}…`;
}

/** Clear the in-flight turn sentinel iff it still names this turn. Best-effort. */
async function clearActiveTurn(session: Session, turnId: string): Promise<void> {
  if (session.meta.active_turn?.turn_id !== turnId) return;
  session.meta.active_turn = undefined;
  try {
    await session.saveMeta();
  } catch {
    /* best-effort — a failed clear just re-marks the turn interrupted on next restart */
  }
}

async function runTurnInner(args: {
  digestTurn?: ContentDigestTurn;
  session: Session;
  services: HarnessServices;
  userInput: RunTurnInput['userInput'];
  io: RuntimeIO;
  activeTurnOwner?: 'engine' | 'registry';
  llmCfg: NonNullable<HarnessServices['config']>['llm'];
  turnId: string;
  runId?: string;
  onUserSteeringConsumed?: (texts: string[]) => Promise<void>;
  executionBudget?: AgentExecutionBudget;
  executionBudgetMode?: ModelTokenBudgetMode;
  executionUsage?: { model_tokens: number; tool_calls: number };
  executionAggregateUsage?: { model_tokens: number; tool_calls: number };
  toolProfile?: RuntimeToolProfile;
  toolRegistrySnapshot?: AggregateOutput;
  promptCacheMessageBreakpointIndex?: number | null;
}): Promise<RunTurnOutput> {
  const { session, services, io, llmCfg, turnId } = args;
  let { userInput } = args;
  if (!llmCfg) throw new Error('unreachable');
  const suppressLifecycleHooks =
    args.toolProfile?.lifecycleHooks === 'suppress';

  const workspaceId = session.meta.workspace_id;
  // A turn is a newer interaction even before its first conversation append or
  // provider preflight reaches the event loop. Detached load-time counts must
  // not be allowed to land during hook/tool setup.
  session.invalidateContextUsageRefresh();
  const sessionWs = await services.workspaces.findById(workspaceId);
  if (!sessionWs) {
    throw {
      code: A5ErrorCode.HARNESS_INTERNAL,
      source: 'harness',
      retryable: false,
      message: `workspace not found for session: ${workspaceId}`,
      details: { workspace_id: workspaceId, session_id: session.meta.id },
    } satisfies A5Error;
  }
  const workspaceRoot = sessionWs.root;

  const turnLog = await services.pickLog(workspaceId);
  const turnStartedAt = Date.now();
  await turnLog.write({
    level: 'info',
    source: 'react',
    event: 'turn.start',
    message: userInput ? `turn started: ${truncate(userInput.text, 120)}` : 'turn started (autoflush, no user input)',
    fields: {
      turn_id: turnId,
      model: llmCfg.model,
      ...(userInput ? { user_text_len: userInput.text.length } : { autoflush: true }),
    },
  });

  // In-flight sentinel: persist that a turn is running so a
  // mid-turn process crash is detectable on restore. Cleared by `clearActiveTurn`
  // in the L1 wrapper on any clean completion.
  if (args.activeTurnOwner !== 'registry') {
    session.meta.active_turn = {
      turn_id: turnId,
      started_at: new Date().toISOString(),
    };
    await session.saveMeta();
  }

  // A prompt can reach here already cancelled: the user pressed Stop while it
  // was still queued.'s invisible `queued → cancelled` terminal
  // would silently drop the message they typed, so the registry grants such a
  // run one execution pass purely to make it visible history. That pass never
  // reaches the model, so persisting the user line is the *only* work worth
  // doing — every side effect that presumes a model call is skipped:
  // `session.user_message` (whose subscribers spawn prefetch agents) and title
  // generation (which would burn a model call and permanently consume
  // `title_generation_pending` on a turn that produced no answer).
  if (userInput && io.abort?.aborted && io.abort.reason === 'user_cancelled') {
    const line = userConversationLine(userInput, turnId, userInput.text);
    await (userInput.persist ? userInput.persist(line) : session.appendMessage(line));
    await io.runCheckpoint?.({
      type: 'user_message_persisted',
      turn_id: turnId,
    });
    return { stopReason: 'cancelled', finalMessage: null };
  }

  // ── 1. user_message hook ──────────────────────────────────────────────
  if (userInput) {
    if (userInput.inputSnapshot?.file_inputs === undefined) {
      let prepared;
      try {
        prepared = await prepareFileInputs({
          session,
          text: userInput.text,
          context: userInput.displayContext,
          abort: io.abort,
          logError: (error, fields) => logErrorBestEffort(turnLog, {
            kind: 'turn', workspaceId, sessionId: session.meta.id, fields,
          }, error),
        });
      } catch (error) {
        if (io.abort?.aborted && io.abort.reason === 'user_cancelled') {
          const line = userConversationLine(userInput, turnId, userInput.text);
          await (userInput.persist ? userInput.persist(line) : session.appendMessage(line));
          await io.runCheckpoint?.({ type: 'user_message_persisted', turn_id: turnId });
          return { stopReason: 'cancelled', finalMessage: null };
        }
        throw error;
      }
      if (prepared.fileInputs.length > 0) {
        userInput = {
          ...userInput,
          text: prepared.text,
          displayText: userInput.displayText ?? userInput.text,
          inputSnapshot: {
            ...(userInput.inputSnapshot ?? {
              schema_version: 1,
              text: userInput.displayText ?? userInput.text,
              context: userInput.displayContext,
            }),
            file_inputs: prepared.fileInputs,
          },
        };
      }
    }
    const r = await services.hookBus.fire('session.user_message', {
      workspace_id: session.meta.workspace_id,
      session_id: session.meta.id,
      message: userInput.text,
      turn_id: turnId,
    });
    if (r.block) {
      throw {
        code: A5ErrorCode.HOOK_BLOCKED,
        source: 'hook',
        retryable: false,
        message: r.block.user_message ?? r.block.reason,
      } satisfies A5Error;
    }
    const finalText = r.modify?.message ?? userInput.text;
    const line = userConversationLine(userInput, turnId, finalText);
    await (userInput.persist ? userInput.persist(line) : session.appendMessage(line));
    await io.runCheckpoint?.({
      type: 'user_message_persisted',
      turn_id: turnId,
    });
    // Only sessions created with the new marker are eligible. Consuming it on
    // the first accepted user message prevents retries on later turns and also
    // deliberately leaves pre-feature unnamed sessions untouched.
    if (!userInput.suppressTitleGeneration && shouldGenerateSessionTitle(session.meta)) {
      const firstUserMessage = userInput.displayText ?? finalText;
      session.meta.title_generation_pending = false;
      await session.saveMeta();
      // Title generation is best-effort background work. It uses the same
      // global autonomous scheduler but never delays or fails the foreground
      // turn. runGuarded owns the detached error boundary and logging.
      void runGuarded(
        turnLog,
        {
          kind: 'autonomous',
          workspaceId,
          sessionId: session.meta.id,
          fields: { origin: 'session_title_generation' },
        },
        async () => {
          const title = await generateSessionTitle({
            session,
            services,
            firstUserMessage,
            spawnAutonomous: spawnAutonomousRunner,
          });
          if (title) {
            await io
              .sessionNotification?.('_a5/session/title_changed', {
                workspace_id: workspaceId,
                session_id: session.meta.id,
                title,
              })
              .catch(() => {
                /* UI refresh notification is best-effort */
              });
          }
          return title;
        },
      );
    }
  }

  if (io.abort?.aborted) {
    return { stopReason: 'cancelled', finalMessage: null };
  }

  // ── 2. tools + system prompt ──────────────────────────────────────────
  const bridge = services.pluginHostFor(workspaceId);
  const skills = await collectSkillsForWorkspace(services, workspaceId);
  const skillByName = new Map(skills.map((s) => [s.name, s]));

  // System prompt is cached per session. First turn → call each plugin's
  // contribution provider via IPC (passing the session's workspace_id).
  // Subsequent turns retain that snapshot and only refresh the skill catalogue
  // for this request; unchanged skills preserve the cached prefix.
  let systemPrompt: string;
  if (session.meta.system_prompt_snapshot.assembled_at !== '') {
    const snapshot = session.meta.system_prompt_snapshot;
    // Children execute their admitted context and provenance digest.
    // A later skill installation must not alter that frozen system prompt.
    systemPrompt = session.meta.spawner?.kind === 'subagent'
      ? snapshot.final_assembled
      : refreshSystemPromptSkills(snapshot, skills);
  } else {
    const pluginContributions: Array<{
      plugin: string;
      raw: string;
    }> = [];
    if (bridge) {
      for (const manifest of bridge.registry.list()) {
        const def = manifest.system_prompt_section;
        if (!def) continue;
        // IPC round-trip: the host handler awaits `content(ctx)` when it is a
        // provider function, resolving against this session's workspace_id.
        const raw = await bridge.getSystemPromptSection(
          manifest.name,
          sessionWs.id,
        );
        if (raw) {
          pluginContributions.push({
            plugin: manifest.name,
            raw,
          });
        }
      }
    }
    const assembled = assembleSystemPrompt({
      pluginContributions,
      userCustomization: '',
      skills,
      workspace: { id: sessionWs.id, name: sessionWs.name, root: sessionWs.root },
      env: {
        platform: process.platform,
        osRelease: os.release(),
        arch: process.arch,
        ...sessionStartedEnv(session.meta.created_at),
      },
    });
    systemPrompt = assembled.final;
    session.meta.system_prompt_snapshot = assembled.snapshot;
    await session.saveMeta();
  }
  let autonomousVisibleToolNames: string[] | undefined;
  if (session.meta.type === 'autonomous') {
    if (
      session.meta.autonomous_tool_policy_revision !== undefined &&
      (!Number.isInteger(session.meta.autonomous_tool_policy_revision) ||
        session.meta.autonomous_tool_policy_revision < 1 ||
        session.meta.autonomous_tool_policy_revision >
          AUTONOMOUS_TOOL_POLICY_REVISION)
    ) {
      throw new Error('unsupported autonomous tool policy revision');
    }
    // Proposal jobs carry an execution-local tool profile whose core tools are
    // intentionally absent from the global runtime registry. Re-resolving the
    // manifest against that registry would silently hide those tools before the
    // already-frozen execution snapshot is assembled.
    autonomousVisibleToolNames = args.toolProfile
      ? [...(
          session.meta.autonomous_visible_tool_names ??
          [...new Set(args.toolProfile.bindings.map((binding) => binding.name))].sort()
        )]
      : await services.agentExecutions.resolveRuntimeToolManifest(
          workspaceId,
          session.meta.autonomous_permission_ceiling ?? [],
          session.meta.autonomous_visible_tool_names,
          session.meta.subagent_delegation !== undefined,
        );
    // Runtime restore may omit tools that are temporarily unavailable. Audit
    // identity must continue to describe the complete persisted frozen set.
    const frozenVisibleToolNames =
      session.meta.autonomous_visible_tool_names ?? autonomousVisibleToolNames;
    const toolPolicyRevision =
      session.meta.autonomous_tool_policy_revision ??
      AUTONOMOUS_TOOL_POLICY_REVISION;
    const capabilityDigest = capabilityDigestForToolPolicy({
      permission_ceiling: session.meta.autonomous_permission_ceiling ?? [],
      visible_tool_names: frozenVisibleToolNames,
      tool_policy_revision: toolPolicyRevision,
    });
    if (
      session.meta.autonomous_capability_digest !== undefined &&
      session.meta.autonomous_capability_digest !== capabilityDigest
    ) {
      throw new Error('autonomous capability digest does not match tool policy');
    }
    if (
      session.meta.autonomous_visible_tool_names === undefined ||
      session.meta.autonomous_tool_policy_revision === undefined ||
      session.meta.autonomous_capability_digest === undefined
    ) {
      session.meta.autonomous_visible_tool_names = [...frozenVisibleToolNames];
      session.meta.autonomous_tool_policy_revision = toolPolicyRevision;
      session.meta.autonomous_capability_digest = capabilityDigest;
      await session.saveMeta();
    }
  }
  const scheduledSpawner =
    session.meta.spawner?.kind === 'scheduled_task'
      ? session.meta.spawner
      : null;
  if (
    scheduledSpawner &&
    !systemPrompt.includes('\n## Scheduled execution\n')
  ) {
    systemPrompt = [
      systemPrompt,
      renderScheduledTaskSystemContext({
        permissionPatterns: permissionPatternsForVisibleTools(
          session.meta.autonomous_permission_ceiling ?? [],
          autonomousVisibleToolNames ?? [],
        ),
      }),
    ].join('\n\n');
    session.meta.system_prompt_snapshot.final_assembled = systemPrompt;
    await session.saveMeta();
  }
  if (
    session.meta.subagent_delegation &&
    !systemPrompt.includes('## Maintenance sub-agent delegation')
  ) {
    systemPrompt = [
      systemPrompt,
      renderMaintenanceDelegationSystemContext({
        permissionPatterns: session.meta.subagent_delegation.permission_ceiling
          .filter((rule) => rule.effect === 'allow')
          .map((rule) => rule.pattern),
      }),
    ].join('\n\n');
    session.meta.system_prompt_snapshot.final_assembled = systemPrompt;
    await session.saveMeta();
  }

  const aggregateSources = {
    pluginHost: bridge,
    mcpRuntime: services.mcpFor(workspaceId),
  };
  const aggregated = args.toolRegistrySnapshot ?? (
    session.meta.type === 'autonomous'
      ? await aggregateTools({
          ...aggregateSources,
          sessionKind: 'autonomous',
          visibleToolNames: autonomousVisibleToolNames!,
          ...(session.meta.subagent_delegation
            ? { allowSubagentDelegation: true }
            : {}),
          ...(args.toolProfile ? { toolProfile: args.toolProfile } : {}),
        })
      : await aggregateTools({
          ...aggregateSources,
          sessionKind: 'interactive',
          ...(args.toolProfile ? { toolProfile: args.toolProfile } : {}),
        })
  );
  const anthropicTools = toAnthropicTools(aggregated.tools);

  // ── 3. load persisted history ─────────────────────────────────────────
  let persistedLines = await session.loadCurrentMessages();
  const repairedHistory = await repairInterruptedToolCalls({
    session,
    lines: persistedLines,
    turnId,
  });
  persistedLines = repairedHistory.lines;
  if (repairedHistory.repaired) {
    await turnLog.write({
      level: 'warn',
      source: 'react',
      event: 'history.repair.interrupted_tool_result',
      message: `repaired ${repairedHistory.repairedToolUseIds.length} interrupted tool result(s)`,
      fields: {
        turn_id: turnId,
        conversation_version: repairedHistory.version,
        tool_use_ids: repairedHistory.repairedToolUseIds,
      },
    });
  }
  const legacyScheduledSeed = session.meta.spawner?.kind === 'scheduled_task';
  let messages: LLMMessage[] = persistedLines
    .map((line) => lineToLLMMessage(line, { legacyScheduledSeed }))
    .filter((m): m is LLMMessage => m !== null);

  // ── 4. LLM ↔ tool loop ────────────────────────────────────────────────
  const client = makeAnthropicClient(llmCfg);
  const retryConfig = resolveRetryConfig(llmCfg.retry);
  const maxTokens = resolveMaxTokens(llmCfg.max_tokens);
  // Prompt caching is on by default; `llm.prompt_cache: false` opts out (e.g.
  // for anthropic-compatible proxies that reject `cache_control`)..
  const cacheEnabled = llmCfg.prompt_cache !== false;
  // Model context window: GUI `context: N%` denominator AND the source the
  // Summary Compact `hard` threshold derives from.
  const contextBudgetTokens = resolveContextBudgetTokens(
    llmCfg.context_budget_tokens,
  );
  // Summary Compact budget: `hard` derives from the window
  // (`context_budget_tokens`) and output cap (`max_tokens`); `config.context`
  // can only tighten it. Pure function of config, so resolve once per turn.
  const contextBudget = resolveContextBudget(
    services.config?.context,
    contextBudgetTokens,
    maxTokens,
  );
  if (contextBudget.hard_clamped) {
    await turnLog
      .write({
        level: 'warn',
        source: 'react',
        event: 'context.budget.hard_clamped',
        message:
          `config.context.hard=${contextBudget.hard_clamped.requested} exceeds the `
          + `derived request safety line; using ${contextBudget.hard_clamped.applied}`,
        fields: {
          turn_id: turnId,
          requested: contextBudget.hard_clamped.requested,
          applied: contextBudget.hard_clamped.applied,
        },
      })
      .catch(() => {
        /* config advisory must never break a turn */
      });
  }
  let attempt = 0; // 当前 API 调用已失败次数；成功后归零
  let modelCallIndex = 0;
  // The compact summarizer runs INLINE in this same session (v0.5): the instruction is appended after the conversation head and sent with
  // the turn's own `client / systemPrompt / anthropicTools`, so the summary call
  // reuses the warm `tools + system + head` prefix cache. Marking the session
  // `compacting` for the summary window makes a concurrent prompt reject with
  // `compact_in_flight` (the user can't replace a compaction mid-flight) while
  // `session/cancel` still aborts via `io.abort`.
  const ctxMgr = new ContextManager({
    summarize: async (messagesToSummarize) => {
      services.compacting.add(session.meta.id);
      await io
        .sessionUpdate({
          sessionId: session.meta.id,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: '' },
            _meta: { a5_notice: 'compact_progress' },
          },
        })
        .catch(() => {
          /* status notice is best-effort */
        });
      try {
        return await summarizeInline({
          client,
          sessionId: session.meta.id,
          model: llmCfg.model,
          system: systemPrompt,
          tools: anthropicTools,
          maxTokens,
          contextBudgetTokens,
          onTokenCountFallback: (err) =>
            logTokenCountFallback(turnLog, 'compact_summary', err, { turnId }),
          usageLog: {
            log: turnLog,
            turnId,
            requestKind: 'compact_summary',
          },
          cacheEnabled,
          head: messagesToSummarize,
          ...(io.abort ? { abort: io.abort } : {}),
        });
      } finally {
        services.compacting.delete(session.meta.id);
      }
    },
  });
  const permManager = await services.permissionManagerFor(workspaceId);

  // Count the complete request online; the local estimator runs only when this
  // provider cannot expose count_tokens. Reserved for the two decisions that
  // actually need an authoritative number — the Compact threshold check and the
  // recount of a Compact result. Pure telemetry refreshes use the local
  // estimate instead, so a turn never pays a second full-transcript upload just
  // to move the status bar.
  let latestContextCountGeneration = 0;
  let executionMessageTokens = 0;
  let executionToolCalls = 0;
  let consecutivePauseTurns = 0;
  const aggregateExecutionUsage = args.executionAggregateUsage;
  const countRequestInput = async (
    requestMessages: LLMMessage[],
    phase: TokenCountPhase,
  ) => {
    const generation = session.beginContextUsageRefresh();
    latestContextCountGeneration = generation;
    const count = await resolveRequestInputTokens(
      client,
      {
        model: llmCfg.model,
        system: systemPrompt,
        messages: requestMessages,
        tools: anthropicTools,
      },
      io.abort ? { abort: io.abort } : {},
    );
    if (count.status === 'estimated' && count.error !== undefined) {
      await logTokenCountFallback(turnLog, phase, count.error, { turnId });
    }
    return count;
  };

  while (true) {
    if (io.abort?.aborted) {
      return { stopReason: 'cancelled', finalMessage: null };
    }
    if (
      args.executionBudget &&
      executionBudgetExhausted(
        {
          model_tokens:
            aggregateExecutionUsage?.model_tokens ?? executionMessageTokens,
          tool_calls:
            aggregateExecutionUsage?.tool_calls ?? executionToolCalls,
        },
        args.executionBudget,
        args.executionBudgetMode ?? 'hard',
      )
    ) {
      return { stopReason: 'max_tokens', finalMessage: null };
    }

    // 4a. before_model_call hook
    const pre = suppressLifecycleHooks
      ? {}
      : await services.hookBus.fire('session.before_model_call', {
          workspace_id: session.meta.workspace_id,
          session_id: session.meta.id,
          messages: structuredClone(messages),
          model: llmCfg.model,
          turn_id: turnId,
        });
    const beforeTrunc = structuredClone(pre.modify?.messages ?? messages);
    // Steering is PEEKED (not drained) by the middleware: items stay in the
    // queue until the model below successfully consumes them. Capture the
    // pending injection records now, but COMMIT (remove from queue) + persist
    // only after the call succeeds — so a fallback/escalate/abort leaves the
    // steering queued for the next turn instead of silently dropping it (#122
    // review pt.2). Plugin steering stranded on a failed turn is
    // then dropped by the turn-end `dropBySource('plugin_async')`; user steering
    // survives and is re-flushed.
    const pendingInjections = suppressLifecycleHooks
      ? []
      : services.steeringInjections.drain(session.meta.id, turnId);
    const pendingSteeringCount = pendingInjections.reduce(
      (n, r) => n + r.items.length,
      0,
    );
    // Establish provenance against the original history before compaction can
    // rebuild rows. Compaction then retains these identities with its tail.
    const steeredLines = structuredClone(applySteeringInjections({
      persistedLines,
      records: pendingInjections,
      turnId,
    }));
    const transformedLines = structuredClone(preserveRequestMetadata(beforeTrunc, steeredLines, turnId));
    // The hard threshold is a complete-request input threshold, so it is
    // compared against the provider count directly, with no local calibration
    // baseline in between.
    const beforeCount = await countRequestInput(beforeTrunc, 'before_compact');
    if (beforeCount.status === 'cancelled') {
      return { stopReason: 'cancelled', finalMessage: null };
    }
    // Context-management pipeline: under `hard` →
    // no-op; over `hard` → inline Summary Compact in this same session. The
    // returned `persist` (if any) is written via switchVersion only AFTER the
    // model call succeeds — same window as the steering commit below — so a
    // failed/aborted turn never persists a half-baked version.
    const ctx = await assembleContext({
      messages: beforeTrunc,
      budget: contextBudget,
      requestInputTokens: beforeCount,
      countInputTokens: (compactedMessages) =>
        countRequestInput(compactedMessages, 'after_compact'),
      manager: ctxMgr,
      turnId,
      log: await services.pickLog(workspaceId),
    });
    if (ctx.status === 'cancelled') {
      // User aborted the inline summary call — end the turn as cancelled (no
      // truncate, no guidance notice; it was the user's own action).
      return { stopReason: 'cancelled', finalMessage: null };
    }
    if (ctx.status === 'compact_failed') {
      // Auto-compact failed and we do NOT degrade to a lossy truncate. End the turn with a user-facing notice so the user can fall
      // back to manual `/compact` or a fresh session. Persist a short assistant
      // line (mirrors the fallback path) so history stays consistent.
      const notice = synthesizeAssistantMessage(
        llmCfg.model,
        '',
      );
      await io.sessionUpdate({
        sessionId: session.meta.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { a5_notice: 'compact_auto_failed' },
        },
      });
      const noticeLine: ConversationLine = {
        role: 'assistant',
        content: notice.content,
        turn_id: turnId,
        written_at: new Date().toISOString(),
        _synthetic: 'compact_auto_failed_notice',
      };
      await session.appendMessage(noticeLine);
      persistedLines.push(noticeLine);
      await pushContextUsage(
        io,
        session,
        turnId,
        beforeTrunc,
        contextBudgetTokens,
        {
          system: systemPrompt,
          tools: anthropicTools,
          ...(beforeCount.status === 'counted'
            ? { measuredInputTokens: beforeCount.inputTokens }
            : { estimatedInputTokens: beforeCount.inputTokens }),
        },
        { messageCount: persistedLines.length },
      );
      if (!suppressLifecycleHooks) {
        await services.hookBus.fire('session.stop', {
          workspace_id: session.meta.workspace_id,
          session_id: session.meta.id,
          stop_reason: 'end_turn',
          turn_id: turnId,
        });
      }
      return { stopReason: 'end_turn', finalMessage: notice };
    }
    const callMessages = ctx.callMessages;
    const requestLines = ctx.persist
      ? preserveCompactedTailMetadata(ctx.persist.lines, transformedLines)
      : transformedLines;
    const requestInputTokens = ctx.requestInputTokens.inputTokens;
    const inputTokenSource = ctx.requestInputTokens.status;
    // Autonomous token budgets deliberately charge only the
    // post-pipeline `messages` sent on each successful request. System prompt,
    // tool schemas, cache metadata, and completion tokens remain part of the
    // provider/context telemetry below but do not consume this budget.
    const requestMessageTokens = executionBudgetMessageTokens(callMessages);
    if (
      args.executionBudget &&
      executionBudgetModelTokensExceeded(
        aggregateExecutionUsage?.model_tokens ?? executionMessageTokens,
        requestMessageTokens,
        args.executionBudget,
        args.executionBudgetMode ?? 'hard',
      )
    ) {
      return { stopReason: 'max_tokens', finalMessage: null };
    }
    if (ctx.requestInputTokens.status === 'counted') {
      await turnLog.write({
        level: 'info',
        source: 'model',
        event: 'model.token_count',
        message: `model request ${modelCallIndex + 1} contains ${requestInputTokens} input token(s)`,
        fields: {
          turn_id: turnId,
          request_index: modelCallIndex + 1,
          input_tokens: requestInputTokens,
        },
      });
    }
    const requestMaxTokens = deriveRequestMaxTokens(
      contextBudgetTokens,
      maxTokens,
      requestInputTokens,
      { exact: inputTokenSource === 'counted' },
    );
    if (requestMaxTokens < 1) {
      throw new Error(
        `${inputTokenSource} model input (${requestInputTokens} tokens) leaves no completion capacity in llm.context_budget_tokens=${contextBudgetTokens}`,
      );
    }

    // Live context-budget telemetry. Push
    // post-truncation `tokens / budget` as an integer percent so the GUI
    // status bar can render `context: N%` next to the busy indicator. We push
    // throughout each turn so the bar stays current end-to-end:
    //   ① here, BEFORE the model call — reflects the prompt we are about
    //      to send (post-truncation), giving the user immediate feedback at
    //      turn start (especially the first turn);
    //   ② immediately after a successful model call — provider-reported
    //      input/cache/output usage replaces the estimate;
    //   ③ after a tool round — recounts assistant tool_use + tool_results
    //      before the next request.
    // `extNotification` is optional on `RuntimeIO` (mocks/tests skip wiring
    // it); silently drop when absent. Telemetry must never break a turn —
    // any push error is swallowed.
    await pushContextUsage(
      io,
      session,
      turnId,
      callMessages,
      contextBudgetTokens,
      {
        system: systemPrompt,
        tools: anthropicTools,
        ...(ctx.requestInputTokens.status === 'counted'
          ? { measuredInputTokens: requestInputTokens }
          : { estimatedInputTokens: requestInputTokens }),
      },
      ctx.persist
        ? undefined
        : {
            messageCount: persistedLines.length,
            generation: latestContextCountGeneration,
          },
    );

    // Live steering echo: stream each user-authored steering
    // item the model is about to consume as a `user_message_chunk`, so it lands
    // in the frontend transcript at the moment of consumption — ahead of the
    // response it informs — instead of only surfacing on the post-turn history
    // reload. Only `from='user'` items echo (plugin steering is real-time-only
    // and never replayed), matching the `_steering_messages`
    // persistence side-channel. Emitted BEFORE the model call so the ordering is
    // [pre-steering output] → [user steering] → [response]; a rare non-committing
    // call (fallback/escalate/abort) re-peeks next turn and re-echoes, and the
    // frontend reconciles on turn end (exactly-once upper bound).
    for (const display of steeringEchoDisplays(pendingInjections)) {
      await io
        .sessionUpdate({
          sessionId: session.meta.id,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: display.text },
            _meta: {
              a5_steering: true,
              ...(display.steering_id ? { a5_steering_id: display.steering_id } : {}),
              ...(display.context !== undefined
                ? { a5_display_context: display.context }
                : {}),
            },
          },
        })
        .catch(() => {
          /* live echo is best-effort; the persisted `_synthetic` line is the source of truth */
        });
    }

    if (args.runId && session.meta.type === 'interactive') {
      services.runs.recordModelInput(args.runId, {
        messages: callMessages,
        system: systemPrompt,
        request_index: modelCallIndex + 1,
      });
    }

    const consumeSteering = () => {
      services.steeringQueue.commitFor(session.meta.id, pendingSteeringCount);
    };
    const acknowledgeSteering = async () => {
      acceptFileInputSnapshots(session, pendingInjections.flatMap(record =>
        record.items.flatMap(item => item.file_inputs ?? [])));
      const consumedUserSteering = steeringEchoTexts(pendingInjections);
      if (consumedUserSteering.length > 0) {
        try {
          await args.onUserSteeringConsumed?.(consumedUserSteering);
        } catch (error) {
          await logErrorBestEffort(turnLog, {
            kind: session.meta.type === 'autonomous' ? 'autonomous' : 'turn',
            source: 'harness', workspaceId: session.meta.workspace_id, sessionId: session.meta.id,
            fields: { phase: 'user_steering_consumed', turn_id: turnId },
          }, error);
          // Preserve the required run-journal callback's failure semantics;
          // the model history is already committed and must not be replayed.
          throw error;
        }
      }
      if (pendingSteeringCount > 0) {
        const completionEventIds = pendingInjections.flatMap((record) =>
          record.items.flatMap((item) => item.completion_event_id ? [item.completion_event_id] : []),
        );
        if (completionEventIds.length > 0) {
          await services.subagents.ackCompletionEvents(
            session.meta.workspace_id, session.meta.id, completionEventIds,
          ).catch(async (error) => {
            const writer = await services.pickLog(session.meta.workspace_id).catch(() => null);
            await logErrorBestEffort(writer, {
              kind: session.meta.type === 'autonomous' ? 'autonomous' : 'turn',
              source: 'harness', workspaceId: session.meta.workspace_id, sessionId: session.meta.id,
              fields: { phase: 'subagent_completion_ack', completion_event_ids: completionEventIds },
            }, error);
          });
        }
      }
    };

    // Hold short-lived retirement barriers while these exact bodies are in use.
    const releaseMemoryInputs: Array<() => Promise<void>> = [];
    if (session.meta.type === 'interactive') {
      const references = consumedMemoryReferences(requestLines);
      try {
        if (references.workspace.length) releaseMemoryInputs.push(await acquireMemoryReadLease(path.join(workspaceRoot, '.a5', 'memory'), references.workspace));
        if (references.user.length) releaseMemoryInputs.push(await acquireMemoryReadLease(path.join(xdgConfigA5(), 'memory'), references.user));
      } catch (error) {
        await logErrorBestEffort(turnLog, { kind: 'turn', source: 'harness', workspaceId, sessionId: session.meta.id, fields: { phase: 'memory_read_lease' } }, error);
      }
    }
    // 4b. call LLM
    let response: LLMResponse;
    let latestResponseSnapshot: LLMResponse | null = null;
    try {
    while (true) {
      try {
        latestResponseSnapshot = null;
        const baseParams = {
          model: llmCfg.model,
          // `llm.max_tokens` is the per-call ceiling. The actual completion
          // cap shrinks with the estimated prompt so input + output stays
          // inside the configured model context window.
          max_tokens: requestMaxTokens,
          system: systemPrompt,
          messages: callMessages,
          ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
        };
        response = await streamMessage(
          client,
          cacheEnabled
            ? applyPromptCache(baseParams, {
                messageBreakpointIndex: args.promptCacheMessageBreakpointIndex,
              })
            : baseParams,
          {
            ...(io.abort ? { abort: io.abort } : {}),
            sessionId: session.meta.id,
            // Hold the live snapshot by reference only. This fires once per SSE
            // delta, so deep-cloning here would be quadratic in the growing
            // assistant message. The single consumer — the `user_cancelled`
            // branch below — runs after the stream stopped advancing, and
            // `partialAssistantLineFromSnapshot` clones the content it keeps.
            onEvent: (_event, snapshot) => {
              latestResponseSnapshot = snapshot;
            },
            onText: async (delta) => {
              await io.sessionUpdate({
                sessionId: session.meta.id,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: delta },
                },
              });
            },
            onThinking: async (delta) => {
              // Extended-thinking deltas: surface to the GUI as
              // `agent_thought_chunk` so they render in the dedicated thought
              // lane instead of being silently dropped. The SDK fires this
              // only when the request enables thinking; on plain runs it is
              // never invoked.
              await io.sessionUpdate({
                sessionId: session.meta.id,
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: delta },
                },
              });
            },
            onContentBlock: async (block) => {
              if (block.type === 'tool_use') {
                await io.sessionUpdate({
                  sessionId: session.meta.id,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: block.id,
                    title: `${block.name}`,
                    kind: kindForTool(block.name),
                    status: 'pending',
                    rawInput: block.input,
                  },
                });
              }
            },
          },
        );
        if (modelCallIndex === 0) acceptFileInputSnapshots(session, userInput?.inputSnapshot?.file_inputs ?? []);
        attempt = 0; // 本次模型调用成功 → 重置重试预算
        break;
      } catch (err) {
        if (err instanceof APIUserAbortError) {
          if (io.abort?.reason === 'user_cancelled') {
            const partialLine = partialAssistantLineFromSnapshot(
              latestResponseSnapshot,
              turnId,
            );
            if (partialLine) {
              await session.commitModelStep({
                messages: requestLines,
                assistant: { ...partialLine, ...completionMarkers(pendingInjections) },
                reason: ctx.persist?.reason ?? 'replace',
                displayMessages: steeredLines,
                incomplete: true,
              }, consumeSteering);
              if (modelCallIndex === 0) acceptFileInputSnapshots(session, userInput?.inputSnapshot?.file_inputs ?? []);
              await acknowledgeSteering();
              // The steering is canonical and off the queue even though the
              // user cancelled, so the baseline must advance with it — leaving
              // it behind would re-inject what the model already received.
              await advanceSessionAnnotationIndex({
                session,
                records: pendingInjections,
                namespaces: bridge?.registry.sessionAnnotationIndexNamespaces(),
                log: turnLog,
              });
            }
          }
          return { stopReason: 'cancelled', finalMessage: null };
        }
        attempt += 1;
        const a5Err = anthropicErrorToA5(err);
        const disp = await handleError({
          workspaceId: session.meta.workspace_id,
          sessionId: session.meta.id,
          turnId,
          err: a5Err,
          hookBus: services.hookBus,
          attempt,
          retryConfig,
        });
        if (disp.kind === 'retry') {
          if (disp.delayMs > 0) {
            await io.sessionUpdate({
              sessionId: session.meta.id,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: {
                  type: 'text',
                  text: retryStatusLine(disp.attempt, disp.maxAttempts, disp.delayMs),
                },
              },
            });
            await sleepAbortable(disp.delayMs, io.abort);
            if (io.abort?.aborted) {
              return { stopReason: 'cancelled', finalMessage: null };
            }
          }
          continue;
        }
        if (disp.kind === 'fallback') {
          const synth: LLMResponse = synthesizeAssistantMessage(
            llmCfg.model,
            disp.message,
          );
          const fallbackLine: ConversationLine = {
            role: 'assistant',
            content: synth.content,
            turn_id: turnId,
            written_at: new Date().toISOString(),
          };
          await session.appendMessage(fallbackLine);
          persistedLines.push(fallbackLine);
          // A failed model call never commits `ctx.persist`; `callMessages` may
          // therefore be a temporary Compact that does not exist on disk.
          // Snapshot only the durable conversation plus this fallback line.
          const persistedFallbackMessages = modelMessagesFromPersistedLines(
            persistedLines,
            legacyScheduledSeed,
          );
          await pushContextUsage(
            io,
            session,
            turnId,
            persistedFallbackMessages,
            contextBudgetTokens,
            {
              system: systemPrompt,
              tools: anthropicTools,
            },
            { messageCount: persistedLines.length },
          );
          if (!suppressLifecycleHooks) {
            await services.hookBus.fire('session.stop', {
              workspace_id: session.meta.workspace_id,
              session_id: session.meta.id,
              stop_reason: 'error',
              turn_id: turnId,
            });
          }
          return { stopReason: 'error', finalMessage: synth, error: a5Err };
        }
        throw disp.error;
      }
    }
    if (session.meta.type === 'interactive') {
      try {
        await recordConsumedMemoryLines(workspaceRoot, requestLines);
      } catch (error) {
        await logErrorBestEffort(turnLog, {
          kind: 'turn', source: 'harness', workspaceId,
          sessionId: session.meta.id, fields: { phase: 'memory_consumption' },
        }, error);
      }
    }
    } finally {
      for (const release of releaseMemoryInputs.reverse()) {
        try { await release(); }
        catch (error) {
          await logErrorBestEffort(turnLog, { kind: 'turn', source: 'harness', workspaceId, sessionId: session.meta.id, fields: { phase: 'memory_read_release' } }, error);
        }
      }
    }
    modelCallIndex += 1;
    const reportedUsage = reportedTokenUsage(response.usage);
    executionMessageTokens += requestMessageTokens;
    if (aggregateExecutionUsage) {
      aggregateExecutionUsage.model_tokens += requestMessageTokens;
    }
    if (args.executionUsage && args.executionUsage !== aggregateExecutionUsage) {
      args.executionUsage.model_tokens = executionMessageTokens;
    }
    if (reportedUsage) {
      await turnLog.write({
        level: 'info',
        source: 'model',
        event: 'model.usage',
        message: `model request ${modelCallIndex} used ${reportedUsage.total_tokens} token(s)`,
        fields: {
          turn_id: turnId,
          request_index: modelCallIndex,
          preflight_input_tokens: requestInputTokens,
          input_token_source: inputTokenSource,
          ...(args.executionBudget
            ? {
                request_message_tokens: requestMessageTokens,
                execution_message_tokens:
                  aggregateExecutionUsage?.model_tokens ?? executionMessageTokens,
              }
            : {}),
          ...reportedUsage,
        },
      });
    }

    // 4c. after_model_call hook
    const providerAssistantContent = structuredClone(response.content);
    const post = suppressLifecycleHooks
      ? {}
      : await services.hookBus.fire('session.after_model_call', {
          workspace_id: session.meta.workspace_id,
          session_id: session.meta.id,
          response,
          stop_reason: (response.stop_reason ?? 'end_turn') as
            | 'end_turn'
            | 'max_tokens'
            | 'tool_use'
            | 'stop_sequence'
            | 'pause_turn'
            | 'refusal'
            | 'error',
          turn_id: turnId,
        });
    const finalAssistant = post.modify?.response ?? response;
    const assistantContentModified = assistantContentWasModified(
      providerAssistantContent,
      finalAssistant.content,
    );

    // persist assistant message
    const assistantLine: ConversationLine = {
      ...completionMarkers(pendingInjections),
      role: 'assistant',
      content: finalAssistant.content,
      turn_id: turnId,
      written_at: new Date().toISOString(),
    };
    persistedLines = await session.commitModelStep({
      messages: requestLines,
      assistant: assistantLine,
      reason: ctx.persist?.reason ?? 'replace',
      displayMessages: steeredLines,
      outputModified: assistantContentModified,
    }, consumeSteering);
    await acknowledgeSteering();
    await advanceSessionAnnotationIndex({
      session,
      records: pendingInjections,
      namespaces: bridge?.registry.sessionAnnotationIndexNamespaces(),
      log: turnLog,
    });
    if (reportedUsage && !assistantContentModified) {
      // Only publish/persist provider usage after the hook confirms that the
      // durable assistant content still matches the provider response.
      await pushReportedContextUsage(
        io,
        session,
        turnId,
        reportedUsage,
        contextBudgetTokens,
        { messageCount: persistedLines.length },
      );
    } else if (reportedUsage && assistantContentModified) {
      // The provider usage describes `response.content`, but the hook changed
      // the content that became the durable conversation. Recompute the
      // snapshot from the actual persisted lines rather than blessing the
      // pre-hook number as authoritative.
      const persistedMessages = modelMessagesFromPersistedLines(
        persistedLines,
        legacyScheduledSeed,
      );
      await pushContextUsage(
        io,
        session,
        turnId,
        persistedMessages,
        contextBudgetTokens,
        {
          system: systemPrompt,
          tools: anthropicTools,
        },
        { messageCount: persistedLines.length },
      );
    }
    messages = [
      ...callMessages,
      { role: 'assistant', content: finalAssistant.content },
    ];

    // Anthropic uses pause_turn to ask the client to send the response back
    // unchanged and continue long-running server-tool work.
    if (
      shouldContinueProviderTurn(
        finalAssistant.stop_reason,
        consecutivePauseTurns,
      )
    ) {
      consecutivePauseTurns += 1;
      continue;
    }
    if (finalAssistant.stop_reason === 'pause_turn') {
      const maxContinuations = resolvePauseTurnMaxContinuations();
      throw {
        code: A5ErrorCode.MODEL_INVALID_RESPONSE,
        source: 'model',
        retryable: false,
        message: `Provider exceeded ${maxContinuations} consecutive pause_turn continuations.`,
        details: {
          pause_turn_continuations: consecutivePauseTurns,
          max_pause_turn_continuations: maxContinuations,
        },
      } satisfies A5Error;
    }
    consecutivePauseTurns = 0;

    // 4d. tool_use? dispatch and loop
    if (finalAssistant.stop_reason === 'tool_use') {
      const toolUses = (finalAssistant.content as LLMContentBlock[]).filter(
        (b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use',
      );
      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      const pendingInjections: SyntheticInjection[] = [];
      // Two-phase tool round. Phase A decides serially (pre_tool_use
      // hook + permission gate) so interactive prompts stay one-at-a-time, bash
      // segment prompts are unchanged, and deny/block don't short-circuit later
      // tools. Phase B dispatches the approved tools concurrently under a fixed
      // cap; `Promise.all` preserves order so `tool_result` blocks line up with
      // their `tool_use` blocks.
      const toolDeps: RunToolDeps = {
        digestTurn: args.digestTurn,
        session,
        services,
        io,
        permManager,
        aggregated,
        workspaceId,
        turnId,
        ...(args.runId ? { runId: args.runId } : {}),
        ...(args.toolProfile ? { toolProfile: args.toolProfile } : {}),
        resolveSkill: (name) => skillByName.get(name),
      };
      // Phase A — serial decisions.
      const plans: ToolPlan[] = [];
      const firstUserInputToolUse = toolUses.find(
        (tu) => tu.name === REQUEST_USER_INPUT_TOOL_NAME,
      );
      for (const tu of toolUses) {
        if (
          args.executionBudget &&
          args.executionBudget.max_tool_calls !== undefined &&
          (aggregateExecutionUsage?.tool_calls ?? executionToolCalls) >=
            args.executionBudget.max_tool_calls
        ) {
          plans.push({
            status: 'early',
            earlyResult: errorOutcome(
              tu.id,
              SUBAGENT_TOOL_BUDGET_EXHAUSTED_MESSAGE,
            ),
          });
          continue;
        }
        if (firstUserInputToolUse && tu.id !== firstUserInputToolUse.id) {
          await io.sessionUpdate({
            sessionId: session.meta.id,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: tu.id,
              status: 'failed',
              content: [
                {
                  type: 'content',
                  content: {
                    type: 'text',
                    text: REQUEST_USER_INPUT_EXCLUSIVE_BATCH_ERROR,
                  },
                },
              ],
            },
          });
          plans.push({
            status: 'early',
            earlyResult: errorOutcome(
              tu.id,
              REQUEST_USER_INPUT_EXCLUSIVE_BATCH_ERROR,
            ),
          });
          continue;
        }
        // If the user cancelled while the model was still streaming tool_use
        // blocks (or part-way through these serial decisions), stop prompting
        // for the rest: short-circuit each remaining tool to a cancelled
        // is_error result instead of running its hook + permission gate. We
        // still push ONE plan per tool_use so every tool_use keeps a paired
        // tool_result (I1) — a bare `break` would leave later tool_use blocks
        // unpaired. The outer loop returns 'cancelled' after this round.
        if (io.abort?.aborted) {
          plans.push({
            status: 'early',
            earlyResult: errorOutcome(tu.id, `Tool ${tu.name} was cancelled.`),
          });
          continue;
        }
        const plan = await planTool(toolDeps, tu);
        args.digestTurn?.reserve(tu.id, tu.name,
          plan.status === 'ready' ? plan.finalArgs : (tu.input ?? {}) as Record<string, unknown>);
        plans.push(plan);
        executionToolCalls += 1;
        if (aggregateExecutionUsage) {
          aggregateExecutionUsage.tool_calls += 1;
        }
        if (args.executionUsage && args.executionUsage !== aggregateExecutionUsage) {
          args.executionUsage.tool_calls = executionToolCalls;
        }
      }
      // Phase B — bounded-concurrent execution, results in plan order.
      const limit = pLimit(resolveToolConcurrency());
      const outcomes = await Promise.all(
        plans.map((p) => {
          if (p.status === 'early') return Promise.resolve(p.earlyResult);
          const execute = () => limit(() => executeTool(toolDeps, p));
          // Queue duplicate pages before logger/notification awaits can reorder
          // dispatch. Waiting rereads do not occupy concurrent execution slots.
          return args.digestTurn
            ? args.digestTurn.queueExecution(p.toolUse.name, p.finalArgs, execute)
            : execute();
        }),
      );
      for (const o of outcomes) {
        toolResults.push(o.toolResult);
        pendingInjections.push(...o.injections);
      }
      const toolMsg: LLMMessage = { role: 'user', content: toolResults };
      const toolLine: ConversationLine = {
        role: 'user',
        content: toolResults as unknown as ConversationLine['content'],
        turn_id: turnId,
        written_at: new Date().toISOString(),
        ...toolOutcomeAnnotationSideChannel(outcomes),
      };
      await session.appendMessage(toolLine);
      persistedLines.push(toolLine);
      messages.push(toolMsg);
      for (const injection of pendingInjections) {
        const line: ConversationLine = {
          role: 'user',
          content: renderSkillInjectionMessage(injection),
          turn_id: turnId,
          written_at: new Date().toISOString(),
          _synthetic: 'skill_injection',
          display: { hidden: true },
        };
        await session.appendMessage(line);
        persistedLines.push(line);
        const msg = lineToLLMMessage(line);
        if (msg) messages.push(msg);
      }
      // Re-push context usage after a tool round so the status bar reflects
      // the freshly appended assistant tool_use + tool_results + any skill
      // injections, not the pre-LLM snapshot taken at the top of this loop.
      // Deliberately a local estimate: the loop's next `before_compact` count
      // re-measures this exact transcript milliseconds later, so counting it
      // online here would upload the whole transcript twice per tool round for
      // a status bar that is about to be corrected anyway.
      await pushContextUsage(
        io,
        session,
        turnId,
        messages,
        contextBudgetTokens,
        {
          system: systemPrompt,
          tools: anthropicTools,
        },
        { messageCount: persistedLines.length },
      );
      continue;
    }

    // 4e. end turn
    if (!suppressLifecycleHooks) {
      await services.hookBus.fire('session.stop', {
        workspace_id: session.meta.workspace_id,
        session_id: session.meta.id,
        stop_reason: (finalAssistant.stop_reason ?? 'end_turn') as
          | 'end_turn'
          | 'max_tokens'
          | 'tool_use'
          | 'stop_sequence'
          | 'refusal'
          | 'error',
        turn_id: turnId,
      });
    }
    // Final post-turn push: assistant text is now persisted into `messages`,
    // so the percent settles on the true end-of-turn footprint rather than
    // the pre-LLM estimate from the top of this iteration. Only needed when the
    // provider reported no usage (gateways that omit it); a local
    // estimate is the right cost here since the turn is over and the next turn
    // opens with an exact count anyway.
    if (!reportedUsage) {
      await pushContextUsage(
        io,
        session,
        turnId,
        messages,
        contextBudgetTokens,
        {
          system: systemPrompt,
          tools: anthropicTools,
        },
        { messageCount: persistedLines.length },
      );
    }
    await turnLog.write({
      level: 'info',
      source: 'react',
      event: 'turn.end',
      message: `turn ended: ${finalAssistant.stop_reason ?? 'end_turn'}`,
      fields: {
        turn_id: turnId,
        stop_reason: finalAssistant.stop_reason ?? 'end_turn',
        elapsed_ms: Date.now() - turnStartedAt,
      },
    });
    // Only a normal model completion closes a digest work unit. Keep publication
    // in memory until the run owner commits its final cancellation decision.
    const digestTurn = args.digestTurn;
    if (digestTurn && io.abort?.aborted !== true &&
        (finalAssistant.stop_reason === 'end_turn' ||
         finalAssistant.stop_reason === 'stop_sequence' ||
         finalAssistant.stop_reason == null)) {
      const record = digestTurn.finish();
      if (record) {
        const publish = async (): Promise<void> => {
          await runGuarded(turnLog, {
            kind: 'source', workspaceId, sessionId: session.meta.id,
            fields: { turn_id: turnId, run_id: args.runId, source_id: 'content-digest' },
          }, async () => {
            await services.contentDigestActivityFor(workspaceId).save(record);
            services.emit('activity.changed', {
              workspace_id: workspaceId, authority: 'content-digest', source_id: record.id,
            });
          });
        };
        if (io.afterSuccessfulRun) io.afterSuccessfulRun(publish);
        else await publish();
      }
    }
    return {
      stopReason:
        (finalAssistant.stop_reason as RunTurnOutput['stopReason']) ??
        'end_turn',
      finalMessage: finalAssistant,
    };
  }
}

/** Budget charge for one model request: messages, and only messages. */
export function executionBudgetMessageTokens(messages: readonly LLMMessage[]): number {
  return estimateMessagesTokens([...messages]);
}

export function executionBudgetExhausted(
  usage: { model_tokens: number; tool_calls: number },
  budget: AgentExecutionBudget,
  mode: ModelTokenBudgetMode = 'hard',
): boolean {
  return (
    (budget.max_tool_calls !== undefined &&
      usage.tool_calls >= budget.max_tool_calls) ||
    (mode === 'hard' &&
      budget.max_model_tokens !== undefined &&
      usage.model_tokens >= budget.max_model_tokens)
  );
}

export function executionBudgetModelTokensExceeded(
  usedTokens: number,
  requestTokens: number,
  budget: AgentExecutionBudget,
  mode: ModelTokenBudgetMode = 'hard',
): boolean {
  return (
    mode === 'hard' &&
    budget.max_model_tokens !== undefined &&
    usedTokens + requestTokens > budget.max_model_tokens
  );
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Two-phase tool round. `RunToolDeps` is the per-turn context shared by
// both phases — the old `runOneTool` args minus the per-tool `toolUse`.
interface RunToolDeps {
  digestTurn?: ContentDigestTurn;
  session: Session;
  services: HarnessServices;
  io: RuntimeIO;
  permManager: import('../core/permissions/index.js').PermissionManager;
  aggregated: Awaited<ReturnType<typeof aggregateTools>>;
  workspaceId: string;
  turnId: string;
  runId?: string;
  toolProfile?: RuntimeToolProfile;
  resolveSkill: (name: string) => SkillManifest | undefined;
}

interface ToolOutcome {
  toolResult: Anthropic.Messages.ToolResultBlockParam;
  injections: SyntheticInjection[];
  annotation?: PersistedAnnotationRecord;
}

// The `ToolOutcome` for a tool that failed or was skipped: an is_error
// tool_result keeping the tool_use_id (so it pairs with its tool_use, I1) and no
// injections. Shared by Phase A early exits (block / deny / cancel) and the
// Phase B degrade paths.
function errorOutcome(toolUseId: string, content: string): ToolOutcome {
  return {
    toolResult: { type: 'tool_result', tool_use_id: toolUseId, content, is_error: true },
    injections: [],
  };
}

// Phase A output. `ready` tools advance to concurrent execution; `early` tools
// (pre_tool_use block / permission deny) already hold their is_error result and
// skip the execution pool entirely.
type ToolPlan =
  | {
      status: 'ready';
      toolUse: Anthropic.Messages.ToolUseBlock;
      finalArgs: Record<string, unknown>;
      approvedSubagentSpawnPlan?: ApprovedSubagentSpawnPlan;
    }
  | { status: 'early'; earlyResult: ToolOutcome };

// Phase A — decide one tool SERIALLY: pre_tool_use hook + permission gate
//. The caller runs this in declaration order, so interactive
// permission prompts stay one-at-a-time, bash segment prompts are unchanged, and
// a deny/block yields an is_error result WITHOUT short-circuiting later tools. No
// dispatch happens here — that is Phase B (`executeTool`).
async function planTool(
  deps: RunToolDeps,
  toolUse: Anthropic.Messages.ToolUseBlock,
): Promise<ToolPlan> {
  const {
    session,
    services,
    io,
    permManager,
    aggregated,
    turnId,
    runId,
    resolveSkill,
  } = deps;
  const rawArgs = (toolUse.input ?? {}) as Record<string, unknown>;

  // session.pre_tool_use
  const pre = deps.toolProfile?.lifecycleHooks === 'suppress'
    ? {}
    : await services.hookBus.fire('session.pre_tool_use', {
        workspace_id: session.meta.workspace_id,
        session_id: session.meta.id,
        tool_name: toolUse.name,
        tool_args: rawArgs,
        tool_use_id: toolUse.id,
        turn_id: turnId,
      });
  if (pre.block) {
    await io.sessionUpdate({
      sessionId: session.meta.id,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUse.id,
        status: 'failed',
      },
    });
    return {
      status: 'early',
      earlyResult: errorOutcome(
        toolUse.id,
        pre.block.user_message ?? pre.block.reason,
      ),
    };
  }
  const hookArgs =
    (pre.modify?.tool_args as Record<string, unknown>) ?? rawArgs;
  let finalArgs =
    toolUse.name === 'scheduled_task'
      ? normalizeScheduledTaskToolArgs(hookArgs)
      : hookArgs;
  let subagentPreview: SubagentSpawnPreview | undefined;
  let subagentCaller: SubagentCallerContext | undefined;
  if (toolUse.name === 'spawn_subagent') {
    const turnTrace = currentTrace();
    const parentExecutionCaller =
      session.meta.type === 'autonomous' && runId
        ? services.agentExecutions.resolveCaller(runId, session.meta.id)
        : null;
    if (
      !runId ||
      (session.meta.type !== 'interactive' &&
        (!session.meta.subagent_delegation || !parentExecutionCaller))
    ) {
      return phaseASubagentError(
        deps,
        toolUse,
        new SubagentDomainError(
          'parent_not_eligible',
          'spawn_subagent requires an interactive prompt or opted-in maintenance root',
        ),
      );
    }
    subagentCaller = {
      parentRunId: runId,
      parentSession: session,
      spawnToolCallId: toolUse.id,
      causalTrace: {
        trace_id: turnTrace?.trace_id ?? shortId(),
        span_id: turnTrace?.span_id ?? shortId(),
        workspace_id: session.meta.workspace_id,
        session_id: session.meta.id,
      },
      ...(io.abort ? { parentAbort: io.abort } : {}),
      requestPermission: io.requestPermission,
      resolveSkill,
      visibleToolNames: aggregated.tools.map((tool) => tool.name),
      ...(parentExecutionCaller
        ? { parentExecutionCaller }
        : {}),
    };
    try {
      subagentPreview = await services.subagents.previewSpawn(
        finalArgs as unknown as import('../core/subagent/index.js').SpawnSubagentInput,
        subagentCaller,
      );
      // The overall permission card and the later digest check see the same
      // canonical defaults, grants, claims, and frozen budget.
      finalArgs = subagentPreview.canonical_input as unknown as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof SubagentDomainError)) throw error;
      return phaseASubagentError(deps, toolUse, error);
    }
  }

  // permission gate
  const permissionCheck = checkPermission({
    sessionId: session.meta.id,
    toolName: toolUse.name,
    toolUseId: toolUse.id,
    toolArgs: finalArgs,
    sessionKind:
      session.meta.type === 'autonomous' ? 'autonomous' : 'interactive',
    workspaceRoot: session.workspace.root,
    allowSubagentDelegation:
      session.meta.type === 'autonomous' &&
      session.meta.subagent_delegation !== undefined,
    ...(session.meta.type === 'autonomous' && session.meta.autonomous_permission_ceiling
      ? { autonomousCeiling: session.meta.autonomous_permission_ceiling }
      : {}),
    ...(aggregated.visibleToolNames
      ? { visibleToolNames: aggregated.visibleToolNames }
      : {}),
    manager: permManager,
    io,
    toolTitle: toolUse.name,
    toolKind: kindForTool(toolUse.name),
    ...(session.meta.autonomous_permission_ceiling
      ? {
          autonomousPermissionCeiling:
            session.meta.autonomous_permission_ceiling,
          strictAutonomousPermissionCeiling:
            !session.meta.autonomous_inherited_permissions && (session.meta.spawner?.kind === 'scheduled_task' ||
            session.meta.spawner?.kind === 'subagent' ||
            (session.meta.spawner?.kind === 'plugin' &&
              session.meta.spawner.source_origin_kind !== undefined)),
        }
      : {}),
    scheduledTaskPreview: async (args) => {
      const action = args['action'];
      if (typeof action !== 'string') return null;
      const preview = await services.scheduler.previewScheduledTaskMutation({
        ...(args as unknown as Omit<
          ScheduledTaskCommandInput,
          'actor' | 'workspace_id'
        >),
        action: action as ScheduledTaskCommandInput['action'],
        workspace_id: session.meta.workspace_id,
        actor: {
          kind: 'assistant',
          session_id: session.meta.id,
          tool_use_id: toolUse.id,
        },
        client_request_id: `${session.meta.id}:${toolUse.id}`,
      });
      // Bind an approved run_now card to the exact definition it displayed.
      // checkPermission receives the same args object that executeTool uses.
      if (
        action === 'run_now' &&
        args['expected_revision'] === undefined &&
        typeof preview['task_revision'] === 'number'
      ) {
        args['expected_revision'] = preview['task_revision'];
      }
      return preview;
    },
  });
  let decision: Awaited<ReturnType<typeof checkPermission>>;
  try {
    decision = await permissionCheck;
  } catch (error) {
    if (error instanceof DelegatedPermissionGrantDeniedError) {
      return phaseADelegatedPermissionDenied(
        deps,
        toolUse,
        'scheduled_agent',
        error,
      );
    }
    if (!(error instanceof ScheduledTaskPreviewError)) throw error;
    await io.sessionUpdate({
      sessionId: session.meta.id,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUse.id,
        status: 'failed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: error.message },
          },
        ],
      },
    });
    return {
      status: 'early',
      earlyResult: errorOutcome(toolUse.id, error.message),
    };
  }
  if (decision === 'tool_not_visible') {
    const message = renderToolNotVisibleMessage(toolUse.name);
    await io.sessionUpdate({
      sessionId: session.meta.id,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUse.id,
        status: 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: message } },
        ],
      },
    });
    return {
      status: 'early',
      earlyResult: errorOutcome(toolUse.id, message),
    };
  }
  if (decision === 'deny') {
    await io.sessionUpdate({
      sessionId: session.meta.id,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUse.id,
        status: 'failed',
      },
    });
    return {
      status: 'early',
      earlyResult: errorOutcome(
        toolUse.id,
        renderToolPermissionDeniedMessage({
          toolName: toolUse.name,
          sessionKind:
            session.meta.type === 'autonomous' ? 'autonomous' : 'interactive',
          scheduledTask: session.meta.spawner?.kind === 'scheduled_task',
        }),
      ),
    };
  }

  let approvedSubagentSpawnPlan: ApprovedSubagentSpawnPlan | undefined;
  if (subagentPreview && subagentCaller) {
    try {
      approvedSubagentSpawnPlan = await services.subagents.reviewSpawn(
        subagentPreview,
        subagentCaller,
      );
    } catch (error) {
      if (error instanceof DelegatedPermissionGrantDeniedError) {
        return phaseADelegatedPermissionDenied(
          deps,
          toolUse,
          'subagent',
          error,
        );
      }
      if (!(error instanceof SubagentDomainError)) throw error;
      return phaseASubagentError(deps, toolUse, error);
    }
  }

  return {
    status: 'ready',
    toolUse,
    finalArgs,
    ...(approvedSubagentSpawnPlan ? { approvedSubagentSpawnPlan } : {}),
  };
}

async function phaseASubagentError(
  deps: RunToolDeps,
  toolUse: Anthropic.Messages.ToolUseBlock,
  error: SubagentDomainError,
): Promise<ToolPlan> {
  const message = renderSubagentDomainError(error.code);
  await deps.io.sessionUpdate({
    sessionId: deps.session.meta.id,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolUse.id,
      status: 'failed',
      content: [
        {
          type: 'content',
          content: { type: 'text', text: message },
        },
      ],
    },
  });
  return {
    status: 'early',
    earlyResult: errorOutcome(toolUse.id, message),
  };
}

async function phaseADelegatedPermissionDenied(
  deps: RunToolDeps,
  toolUse: Anthropic.Messages.ToolUseBlock,
  subject: 'subagent' | 'scheduled_agent',
  error: DelegatedPermissionGrantDeniedError,
): Promise<ToolPlan> {
  const message = renderDelegatedPermissionGrantDenied({
    subject,
    review: error.review,
  });
  await deps.io.sessionUpdate({
    sessionId: deps.session.meta.id,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolUse.id,
      status: 'failed',
      content: [
        {
          type: 'content',
          content: { type: 'text', text: message },
        },
      ],
    },
  });
  return {
    status: 'early',
    earlyResult: errorOutcome(toolUse.id, message),
  };
}

// Phase B — execute one approved tool. The caller runs these CONCURRENTLY under
// the engine's pLimit pool. The body lives in
// `executeToolInner` (the back half of the old `runOneTool`); this wrapper holds
// the boundary: a mid-execute throw must NOT reject
// the batch's `Promise.all` — that would drop sibling outcomes and break
// tool_use/tool_result pairing — so `runGuarded` classifies + logs it and we
// degrade to an is_error tool_result.
async function executeTool(
  deps: RunToolDeps,
  plan: Extract<ToolPlan, { status: 'ready' }>,
): Promise<ToolOutcome> {
  const { session, services, io, workspaceId, turnId } = deps;
  const { toolUse } = plan;
  let committedFileAnnotation: PersistedAnnotationRecord | undefined;
  // Acquiring the workspace logger can itself reject (assertWorkspaceOpen on a
  // mid-turn deactivate; first-call ensureDir/rotate on a fs error). That await
  // is OUTSIDE runGuarded, so a throw here would reject the batch's Promise.all
  // and drop sibling results — violating R4/I1. Fall back to daemonLog so
  // executeTool stays reject-proof; executeToolInner's own pickLog is inside the
  // guard and degrades there.
  const writer = await services
    .pickLog(workspaceId)
    .catch(() => services.daemonLog);
  const guarded = await runGuarded(
    writer,
    {
      kind: 'tool',
      source: 'tool',
      workspaceId,
      sessionId: session.meta.id,
      fields: { turn_id: turnId, tool_use_id: toolUse.id, tool_name: toolUse.name },
    },
    // Reuse the writer we already resolved as the tool's ctx logger, so we don't
    // resolve the same workspace logger twice per tool on the hot path.
    () => executeToolInner(deps, plan, writer, annotation => { committedFileAnnotation = annotation; }),
  );
  if (guarded.ok) return guarded.value;
  await io
    .sessionUpdate({
      sessionId: session.meta.id,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolUse.id,
        status: 'failed',
        ...(committedFileAnnotation ? { _meta: { _a5: {
          file_changes: committedFileAnnotation.data[FILE_CHANGES_ANNOTATION],
        } } } : {}),
      },
    })
    .catch(() => {
      /* status update is best-effort; the throw is already logged by runGuarded */
    });
  return { ...errorOutcome(toolUse.id, guarded.error.message),
    ...(committedFileAnnotation ? { annotation: committedFileAnnotation } : {}),
  };
}

async function executeToolInner(
  deps: RunToolDeps,
  plan: Extract<ToolPlan, { status: 'ready' }>,
  // The workspace LogWriter, already resolved (and fs-error-tolerant) by the
  // caller. Engine-side ToolCallContext.log → this writer: builtin tools (bash,
  // read, …) emit structured entries to `<ws>/.a5/logs/<date>.jsonl` via
  // `ctx.log('info', msg, fields)`.
  toolCtxLogger: import('../core/logging/writer.js').LogWriter,
  captureFileAnnotation: (annotation: PersistedAnnotationRecord) => void,
): Promise<ToolOutcome> {
  const {
    session,
    services,
    io,
    aggregated,
    workspaceId,
    resolveSkill,
    turnId,
  } = deps;
  const { toolUse, finalArgs } = plan;
  const trace = currentTrace();
  const toolCtx: ToolCallContext = {
    trace_id: trace?.trace_id ?? shortId(),
    span_id: shortId(),
    workspace_id: session.meta.workspace_id,
    session_id: session.meta.id,
    tool_use_id: toolUse.id,
    ...(io.abort ? { abort: io.abort } : {}),
    log: (level, msg, fields) => {
      void toolCtxLogger
        .write({
          level,
          source: 'tool',
          source_detail: toolUse.name,
          event: 'tool.log',
          message: msg,
          ...(fields ? { fields } : {}),
        })
        .catch(() => { /* best-effort */ });
    },
  };
  const agentExecutionCaller =
    session.meta.type === 'autonomous' && deps.runId
      ? services.agentExecutions.resolveCaller(deps.runId, session.meta.id)
      : null;

  // dispatch — log start + end with elapsed; this is the most-asked-about
  // diagnostic dimension when something is slow or misbehaving.
  // Promote the tool call from `pending` (the neutral "created, not yet
  // started" status we emit in onContentBlock — ACP has no "awaiting approval"
  // status; that's the orthogonal session/request_permission RPC, raised in
  // Phase A) to `in_progress` now that Phase A cleared the permission gate.
  // Without this the tool sits visually frozen at its queued/"waiting to run"
  // indicator for the entire dispatch duration, even though it is approved.
  await io.sessionUpdate({
    sessionId: session.meta.id,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolUse.id,
      status: 'in_progress',
    },
  });
  const toolStartedAt = Date.now();
  await toolCtxLogger.write({
    level: 'info',
    source: 'tool',
    source_detail: toolUse.name,
    event: 'tool.dispatch.start',
    fields: { tool_use_id: toolUse.id, args_preview: truncate(JSON.stringify(finalArgs), 200) },
  });
  const outcome = await dispatchTool({
    digestTurn: deps.digestTurn,
    name: toolUse.name,
    args: finalArgs,
    ctx: toolCtx,
    logError: (error, fields) =>
      logErrorBestEffort(
        toolCtxLogger,
        {
          kind: 'tool',
          source: 'tool',
          workspaceId,
          sessionId: session.meta.id,
          fields: {
            turn_id: turnId,
            tool_use_id: toolUse.id,
            tool_name: toolUse.name,
            ...(fields ?? {}),
          },
        },
        error,
      ),
    session: session,
    pluginHost: aggregated.pluginHost,
    ...(aggregated.pluginRegistryRevision !== undefined
      ? { pluginRegistryRevision: aggregated.pluginRegistryRevision }
      : {}),
    mcpRuntime: aggregated.mcpRuntime,
    builtinByName: aggregated.builtinByName,
    ...(aggregated.visibleToolNames
      ? { visibleToolNames: aggregated.visibleToolNames }
      : {}),
    resolveSkill,
    config: services.config,
    ...(io.requestUserInput ? { requestUserInput: io.requestUserInput } : {}),
    requestPermission: io.requestPermission,
    aciFor: services.aciFor.bind(services),
    spawnAutonomous: (spec) =>
      spawnAutonomousRunner(
        services,
        spec,
        agentExecutionCaller ?? undefined,
      ),
    commandScheduledTask: (command) =>
      services.scheduler.commandAgentTask(command),
    subagents: services.subagents,
    ...(plan.approvedSubagentSpawnPlan
      ? { approvedSubagentSpawnPlan: plan.approvedSubagentSpawnPlan }
      : {}),
    ...(agentExecutionCaller
      ? { parentExecutionCaller: agentExecutionCaller }
      : {}),
    turnId,
    ...(deps.runId ? { runId: deps.runId } : {}),
    ...(io.abort ? { abort: io.abort } : {}),
    ...(deps.toolProfile ? { toolProfile: deps.toolProfile } : {}),
    providerByName: aggregated.providerByName,
    profileBindingByName: aggregated.profileBindingByName,
  });
  let result: ToolResult = normalizeToolResultAnnotations(outcome.result);
  // File provenance belongs to the committed builtin mutation. Post-hooks may
  // rewrite model content, but cannot invent, remove or relabel that mutation.
  const fileChanges = (toolUse.name === 'write' || toolUse.name === 'edit') && result.type === 'ok'
    ? parseFileChanges(result.annotations?.[FILE_CHANGES_ANNOTATION]) : [];
  const fileAnnotation = fileChanges.length > 0 ? {
    from: toolUse.name,
    tool_use_id: toolUse.id,
    data: { [FILE_CHANGES_ANNOTATION]: fileChanges.map(change => ({ ...change })) },
  } : undefined;
  if (fileAnnotation) captureFileAnnotation(fileAnnotation);
  if (result.type === 'error') {
    await logErrorBestEffort(toolCtxLogger, {
      kind: 'tool', source: 'tool', workspaceId, sessionId: session.meta.id,
      fields: { turn_id: turnId, tool_use_id: toolUse.id, tool_name: toolUse.name },
    }, result.error);
  }
  await toolCtxLogger.write({
    level: result.type === 'ok' ? 'info' : 'warn',
    source: 'tool',
    source_detail: toolUse.name,
    event: 'tool.dispatch.end',
    fields: {
      tool_use_id: toolUse.id,
      outcome: result.type,
      elapsed_ms: Date.now() - toolStartedAt,
      ...(result.type === 'error' ? { error_code: result.error.code, error_message: result.error.message } : {}),
    },
  });

  // archive
  if (deps.toolProfile?.archiveToolResults !== false) {
    result = await maybeArchive({
      session,
      toolName: toolUse.name,
      toolUseId: toolUse.id,
      result,
    });
  }

  // session.post_tool_use
  const post = deps.toolProfile?.lifecycleHooks === 'suppress'
    ? {}
    : await services.hookBus.fire('session.post_tool_use', {
        workspace_id: session.meta.workspace_id,
        session_id: session.meta.id,
        tool_name: toolUse.name,
        tool_args: finalArgs,
        tool_result: result,
        tool_use_id: toolUse.id,
        turn_id: turnId,
      });
  const modifiedResult = post.modify?.tool_result ?? result;
  const finalResult = normalizeToolResultAnnotations(modifiedResult);
  const resultText =
    finalResult.type === 'ok'
      ? toolUse.name === REQUEST_USER_INPUT_TOOL_NAME
        ? summarizeRequestUserInputResult(finalResult.content) ??
          stringifyToolContent(finalResult.content, toolUse.name)
        : stringifyToolContent(finalResult.content, toolUse.name)
      : finalResult.error.message;

  // tool call status notification
  await io.sessionUpdate({
    sessionId: session.meta.id,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: toolUse.id,
      status: finalResult.type === 'ok' ? 'completed' : 'failed',
      ...(fileChanges.length ? { _meta: { _a5: { file_changes: fileChanges } } } : {}),
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: truncate(resultText, 2_000),
          },
        },
      ],
    },
  });

  if (finalResult.type === 'ok') {
    return {
      toolResult: {
        type: 'tool_result',
        tool_use_id: toolUse.id,
        content: stringifyToolContent(finalResult.content, toolUse.name),
      },
      injections: outcome.injections,
      ...(finalResult.annotations !== undefined || fileAnnotation
        ? {
            annotation: {
              from: toolUse.name,
              data: {
                ...Object.fromEntries(Object.entries(finalResult.annotations ?? {}).filter(([key]) => key !== FILE_CHANGES_ANNOTATION)),
                ...fileAnnotation?.data,
              },
              tool_use_id: toolUse.id,
            },
          }
        : {}),
    };
  }
  return { ...errorOutcome(toolUse.id, finalResult.error.message),
    ...(fileAnnotation ? { annotation: fileAnnotation } : {}),
  };
}

// ── helpers ────────────────────────────────────────────────────────────────

function applySteeringInjections(args: {
  persistedLines: ConversationLine[];
  records: SteeringInjectionRecord[];
  turnId: string;
}): ConversationLine[] {
  const { records, turnId } = args;
  if (records.length === 0) return args.persistedLines;

  let next = [...args.persistedLines];
  for (const record of records) {
    const annotationToolUseId =
      record.kind === 'replace'
        ? lastToolResultId(record.message)
        : undefined;
    const line: ConversationLine = {
      role: record.message.role,
      content: record.message.content as ConversationLine['content'],
      turn_id: turnId,
      written_at: new Date().toISOString(),
      _synthetic: 'steering_message',
      ...steeringSideChannel(record.items, annotationToolUseId),
    };

    if (record.kind === 'insert') {
      const lineIndex = lineIndexForInsert(next, record.message_index);
      next = [
        ...next.slice(0, lineIndex),
        line,
        ...next.slice(lineIndex),
      ];
    } else {
      const lineIndex = lineIndexForMessage(next, record.message_index);
      if (lineIndex === -1) {
        throw new Error(
          `cannot persist steering replacement: missing message index ${record.message_index}`,
        );
      }
      const annotations = [
        ...(next[lineIndex]!._annotations ?? []),
        ...(line._annotations ?? []),
      ];
      next = [
        ...next.slice(0, lineIndex),
        {
          ...next[lineIndex]!,
          ...line,
          ...(annotations.length > 0 ? { _annotations: annotations } : {}),
        },
        ...next.slice(lineIndex + 1),
      ];
    }
  }

  return next;
}

/**
 * Advance the declared-namespace session annotation index.
 *
 * Call only after `commitModelStep` resolves: the index answers "was this
 * session ever told X?", so it must never claim a delivery the conversation
 * does not already contain.
 *
 * Never rejects. This is bookkeeping that runs *after* the assistant message
 * is durable and the steering queue is drained, so letting a `saveMeta` fault
 * (ENOSPC, EACCES, a session archived mid-turn) escape would hand L1 a throw
 * that kills a turn the user already saw answered — and mid-tool-loop it would
 * strand a committed `tool_use` with no `tool_result`. Swallowing it instead
 * costs one re-injection, which is the whole point of the index's crash
 * ordering (recoverable errors degrade rather than abort).
 */
async function advanceSessionAnnotationIndex(args: {
  session: Session;
  records: SteeringInjectionRecord[];
  namespaces: ReadonlySet<string> | undefined;
  log?: LogWriter;
}): Promise<void> {
  const { session, records, namespaces } = args;
  if (!namespaces?.size || records.length === 0) return;

  try {
    const committed = records.flatMap((record) =>
      steeringSideChannel(
        record.items,
        record.kind === 'replace' ? lastToolResultId(record.message) : undefined,
      )._annotations ?? [],
    );
    if (committed.length === 0) return;

    const projection = projectSessionAnnotationIndex({
      current: session.meta.session_annotation_index,
      records: committed,
      declared: namespaces,
      committedAt: new Date().toISOString(),
    });
    if (projection.next) {
      session.meta.session_annotation_index = projection.next;
      await session.saveMeta();
    }
    if (projection.rejected.length > 0) {
      await args.log
        ?.write({
          level: 'warn',
          source: 'harness',
          event: 'session.annotation_index_rejected',
          message: 'session annotation index is at its bounds',
          fields: {
            session_id: session.meta.id,
            namespaces: projection.rejected,
          },
        })
        .catch(() => { /* diagnostic only */ });
    }
  } catch (error) {
    await logErrorBestEffort(args.log ?? null, {
      kind: session.meta.type === 'autonomous' ? 'autonomous' : 'turn',
      source: 'harness',
      workspaceId: session.meta.workspace_id,
      sessionId: session.meta.id,
      fields: { phase: 'session_annotation_index' },
    }, error);
  }
}

function consumedMemoryReferences(lines: ConversationLine[]) {
  const refs: Record<'workspace' | 'user', Array<{ path: string; contentDigest: string; memoryId?: string }>> = { workspace: [], user: [] };
  for (const line of lines) for (const annotation of line._annotations ?? []) {
    const value = annotation.data['a5.memory/v1'];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const memories = value['memories'];
    if (!Array.isArray(memories)) continue;
    for (const raw of memories) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const scope = raw['scope'];
      if ((scope !== 'workspace' && scope !== 'user') || typeof raw['path'] !== 'string' ||
          typeof raw['contentDigest'] !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(raw['contentDigest'])) continue;
      refs[scope].push({ path: raw['path'], contentDigest: raw['contentDigest'],
        ...(typeof raw['memoryId'] === 'string' ? { memoryId: raw['memoryId'] } : {}) });
    }
  }
  return refs;
}

export async function recordConsumedMemoryLines(root: string, lines: ConversationLine[]): Promise<void> {
  const refs = consumedMemoryReferences(lines);
  if (refs.workspace.length) await recordMemoryUse(path.join(root, '.a5', 'memory'), refs.workspace);
  if (refs.user.length) await recordMemoryUse(path.join(xdgConfigA5(), 'memory'), refs.user);
}

function completionMarkers(records: SteeringInjectionRecord[]): Pick<ConversationLine, '_subagent_completion_event_ids'> {
  const ids = records.flatMap((record) => record.items.flatMap((item) =>
    item.completion_event_id ? [item.completion_event_id] : []));
  return ids.length ? { _subagent_completion_event_ids: ids } : {};
}

/** Preserve UI-only rows while persisting the exact final hook-modified request. */
function preserveRequestMetadata(
  messages: LLMMessage[],
  source: ConversationLine[],
  turnId: string,
): ConversationLine[] {
  if (isDeepStrictEqual(messages, source.flatMap((line) => lineToLLMMessage(line) ?? []))) return source;
  return preserveTransformedLineMetadata(messages, source, turnId);
}

function steeringSideChannel(
  items: SteeringInjectionRecord['items'],
  toolUseId?: string,
): Pick<
  ConversationLine,
  '_steering_messages' | '_subagent_completion_event_ids' | '_annotations'
> {
  const userDisplays = items
    .filter((item) => item.message.from === 'user')
    .map((item) => item.steering_id
      ? { ...(item.display ?? { text: item.message.content }), steering_id: item.steering_id }
      : item.display ?? item.message.content);
  const completionEventIds = items.flatMap((item) =>
    item.completion_event_id ? [item.completion_event_id] : [],
  );
  const annotations = items.flatMap((item) =>
    item.message.annotations !== undefined
      ? [{
          from: item.message.from,
          data: item.message.annotations,
          ...(toolUseId ? { tool_use_id: toolUseId } : {}),
        }]
      : [],
  );
  return {
    ...(userDisplays.length > 0
      ? { _steering_messages: userDisplays }
      : {}),
    ...(completionEventIds.length > 0
      ? { _subagent_completion_event_ids: completionEventIds }
      : {}),
    ...(annotations.length > 0 ? { _annotations: annotations } : {}),
  };
}

function toolOutcomeAnnotationSideChannel(
  outcomes: ToolOutcome[],
): Pick<ConversationLine, '_annotations'> {
  const annotations = outcomes.flatMap((outcome) =>
    outcome.annotation ? [outcome.annotation] : [],
  );
  return annotations.length > 0 ? { _annotations: annotations } : {};
}

function normalizeToolResultAnnotations(result: ToolResult): ToolResult {
  if (result.type !== 'ok' || result.annotations === undefined) return result;
  return {
    ...result,
    annotations: normalizeAnnotations(result.annotations),
  };
}

function lastToolResultId(message: LLMMessage): string | undefined {
  if (!Array.isArray(message.content)) return undefined;
  for (let index = message.content.length - 1; index >= 0; index--) {
    const block = message.content[index];
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'tool_result' &&
      typeof (block as { tool_use_id?: unknown }).tool_use_id === 'string'
    ) {
      return (block as { tool_use_id: string }).tool_use_id;
    }
  }
  return undefined;
}

/**
 * User-authored steering texts to echo live as `user_message_chunk` at the
 * moment the model consumes a batch of injections. Only
 * `from='user'` items surface in the transcript — plugin steering is
 * real-time-only and never replayed, so it never echoes. Same
 * `from==='user'` filter as `steeringSideChannel`; kept a pure function so the
 * smoke can pin the echo set.
 */
export function steeringEchoTexts(records: SteeringInjectionRecord[]): string[] {
  return steeringEchoDisplays(records).map((display) => display.text);
}

export function steeringEchoDisplays(
  records: SteeringInjectionRecord[],
): Array<{ text: string; context?: unknown; steering_id?: string }> {
  const displays: Array<{ text: string; context?: unknown; steering_id?: string }> = [];
  for (const record of records) {
    for (const item of record.items) {
      if (item.message.from !== 'user') continue;
      displays.push({ ...(item.display ?? { text: item.message.content }),
        ...(item.steering_id ? { steering_id: item.steering_id } : {}),
      });
    }
  }
  return displays;
}

function lineIndexForInsert(lines: ConversationLine[], messageIndex: number): number {
  if (messageIndex <= 0) return 0;
  let llmIndex = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lineToLLMMessage(lines[i]!) === null) continue;
    if (llmIndex === messageIndex) return i;
    llmIndex++;
  }
  return lines.length;
}

function lineIndexForMessage(lines: ConversationLine[], messageIndex: number): number {
  let llmIndex = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lineToLLMMessage(lines[i]!) === null) continue;
    if (llmIndex === messageIndex) return i;
    llmIndex++;
  }
  return -1;
}


export const _engineTestHooks = {
  lineToLLMMessage,
  modelMessagesFromPersistedLines,
  assistantContentWasModified,
  partialAssistantLineFromSnapshot,
  applySteeringInjections,
  advanceSessionAnnotationIndex,
  completionMarkers,
  executeTool,
  toolOutcomeAnnotationSideChannel,
  steeringEchoTexts,
  shouldContinueProviderTurn,
  resolvePauseTurnMaxContinuations,
};

function partialAssistantLineFromSnapshot(
  snapshot: LLMResponse | null,
  turnId: string,
): ConversationLine | null {
  if (!snapshot || !hasVisibleAssistantContent(snapshot.content)) return null;
  return {
    role: 'assistant',
    content: structuredClone(snapshot.content),
    turn_id: turnId,
    written_at: new Date().toISOString(),
  };
}

function hasVisibleAssistantContent(content: LLMResponse['content']): boolean {
  return content.some((block) => {
    if (block.type === 'text') return block.text.length > 0;
    if (block.type === 'thinking') return block.thinking.length > 0;
    if (block.type === 'redacted_thinking') return block.data.length > 0;
    return true;
  });
}

function modelMessagesFromPersistedLines(
  lines: ConversationLine[],
  legacyScheduledSeed = false,
): LLMMessage[] {
  return lines
    .map((line) => lineToLLMMessage(line, { legacyScheduledSeed }))
    .filter((message): message is LLMMessage => message !== null);
}

function assistantContentWasModified(
  providerContent: unknown,
  finalContent: unknown,
): boolean {
  return !isDeepStrictEqual(providerContent, finalContent);
}

function stringifyToolContent(value: unknown, toolName?: string): string {
  if (toolName === 'read') return renderReadToolContent(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function synthesizeAssistantMessage(model: string, text: string): LLMResponse {
  return {
    id: shortId(),
    type: 'message',
    role: 'assistant',
    model,
    stop_reason: 'end_turn',
    stop_sequence: null,
    content: [{ type: 'text', text, citations: null }],
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation: null,
      server_tool_use: null,
      service_tier: null,
    } as unknown as Anthropic.Messages.Usage,
    container: null as unknown as Anthropic.Messages.Message['container'],
  } as LLMResponse;
}

function shouldContinueProviderTurn(
  stopReason: LLMResponse['stop_reason'],
  continuationCount = 0,
  maxContinuations = resolvePauseTurnMaxContinuations(),
): boolean {
  return stopReason === 'pause_turn' && continuationCount < maxContinuations;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function anthropicErrorToA5(err: unknown): A5Error {
  // 连接/超时：APIError 子类但 status 为 undefined → 必须先于通用分支判定，否则误判不可重试
  // (#87)。timeout ⊂ connection，故只判一次外层、内层据 isTimeout 取 transport 标签。
  if (isAnthropicConnectionError(err)) {
    const cause = connectionCauseDetails(err);
    return {
      code: A5ErrorCode.MODEL_INVALID_RESPONSE,
      source: 'model',
      retryable: true,
      message: (err as Error).message,
      details: {
        transport: isAnthropicTimeoutError(err) ? 'timeout' : 'connection',
        ...cause,
      },
    };
  }
  if (isAnthropicError(err)) {
    // Anthropic's SSE parser represents an `event: error` received after the
    // HTTP response started as a plain APIError with no HTTP status. This is a
    // failed stream/transport, not a 4xx validation response. Treat that narrow
    // status-less APIError shape as retryable while keeping explicit 400/401/403
    // and other HTTP failures non-retryable.
    const status = err.status;
    const streamError = status === undefined;
    const code =
      status === 429 ? A5ErrorCode.MODEL_RATE_LIMITED : A5ErrorCode.MODEL_INVALID_RESPONSE;
    const retryable = streamError || status === 429 || status >= 500;
    const retryAfterMs = parseRetryAfterMs((err as { headers?: unknown }).headers);
    return {
      code,
      source: 'model',
      retryable,
      message: err.message,
      details: {
        status: status ?? 0,
        ...(streamError ? { transport: 'stream_error' } : {}),
        ...(retryAfterMs != null ? { retry_after_ms: retryAfterMs } : {}),
      },
    };
  }
  return toA5Error(err, {
    code: A5ErrorCode.MODEL_INVALID_RESPONSE,
    source: 'model',
    retryable: false,
  });
}

function connectionCauseDetails(err: unknown): Record<string, string> {
  const cause = typeof err === 'object' && err !== null && 'cause' in err
    ? (err as { cause?: unknown }).cause
    : undefined;
  if (typeof cause !== 'object' || cause === null) return {};
  const record = cause as Record<string, unknown>;
  const details: Record<string, string> = {};
  if (typeof record.name === 'string') details.cause_name = record.name.slice(0, 80);
  if (typeof record.code === 'string') details.cause_code = record.code.slice(0, 80);
  if (typeof record.syscall === 'string') details.cause_syscall = record.syscall.slice(0, 80);
  if (typeof record.message === 'string') {
    details.cause_message = record.message
      .replace(/(?:bearer\s+|sk-)[^\s]+/gi, '[redacted]')
      .replace(/([?&](?:key|token|api_key)=)[^&\s]+/gi, '$1[redacted]')
      .slice(0, 300);
  }
  return details;
}

export function kindForTool(name: string): import('@agentclientprotocol/sdk').ToolKind {
  if (
    name === 'read' ||
    name === 'aci_context_list' ||
    name === 'aci_context_get' ||
    name === 'aci_semantic_tree'
  ) return 'read';
  if (name === 'bash') return 'execute';
  if (
    name === 'edit' ||
    name === 'write' ||
    name === 'aci_context_annotate' ||
    name === 'memory_edit' ||
    name === 'workspace_wiki_page_edit' ||
    name.endsWith('.edit') ||
    name.endsWith('.write')
  ) return 'edit';
  return 'other';
}
