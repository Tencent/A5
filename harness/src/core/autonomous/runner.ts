// Autonomous session runner.
//
// `spawnAutonomous` is the harness's response to plugin code calling
// `@a5/sdk/runtime`'s `spawnAutonomous` — it gets here through `main/spawn_autonomous`
// IPC routed by `PluginHostBridge`.
//
// Mechanics:
//   1. validate `permissions` are within the plugin's manifest
//      `autonomous_permission_ceiling` (OAuth scope style).
//   2. create an `autonomous` Session and seed it with `initial_messages`.
//   3. fire-and-forget a `runTurn(userInput=null, io=stub)` — autonomous
//      sessions are invisible to the frontend (no streaming, no permission
//      prompts), so `RuntimeIO` is a pair of no-ops.
//   4. return `{ session_id }` to the caller; the actual turn finishes
//      asynchronously and writes its result to `.a5/sessions/autonomous/<id>/`.
//
// Failure surface:
//   - permission ceiling violation → throws A5Error TOOL_PERMISSION_DENIED
//   - llm config missing → throws HARNESS_INTERNAL
//   - turn body errors are caught and logged but NOT re-thrown to the caller
//     (the caller already got the session id; the result is in the session
//     conversation).

import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { A5Error, LLMMessage, PermissionRule } from '@a5/sdk';
import { A5ErrorCode, conversationLineToLLMMessage } from '@a5/sdk';
import type {
  AutonomousExecutionHandle,
  AutonomousExecutionResult,
  RunCancelResult,
} from '@a5/sdk/runtime';
import type { HarnessServices } from '../services.js';
import type {
  ConversationLine,
  SystemPromptSnapshot,
} from '../session/types.js';
import { normalizeTitle } from '../session/title.js';
import { runTurn } from '../../react/engine.js';
import { logError } from '../../react/error/guarded.js';
import { matchesAny, subsumes } from './permission-ceiling.js';
import { prefixedId, uuid } from '../../shared/ids.js';
import type { RuntimeIO } from '../../react/runtime-io.js';
import type { EnqueueScheduledAgentTaskInput } from '../scheduler/agent/types.js';
import type { ExternalAdmissionLease } from '../run/types.js';
import { prepareDelegatedPermissionSession } from '../permissions/delegation.js';
import type {
  AgentExecutionBudget,
  AgentExecutionCaller,
  AgentExecutionCompletion,
  AgentExecutionDurability,
  AgentExecutionHandle,
  AgentExecutionPluginOwner,
  AgentExecutionSlotReservation,
  AgentExecutionSpec,
} from '../agent-execution/index.js';
import { capabilityDigestForToolPolicy } from '../agent-execution/capability.js';
import {
  AUTONOMOUS_TOOL_POLICY_REVISION,
  deriveAutonomousVisibleToolNames,
} from '../subagent/tool-policy.js';
import { envPositiveInt } from '../../shared/env.js';
import { SEMANTIC_BUILD_ADMISSION_OWNER_INVALID } from '../../prompts.js';

export const DEFAULT_MAX_CONCURRENT = 20;
const CANCEL_POLL_MS = 50;
const runningAutonomousJob = new AsyncLocalStorage<AutonomousJob>();

export interface SpawnAutonomousInput {
  /** Plugin name that issued the spawn — for audit + ceiling check. */
  spawnerPlugin: string;
  /** Active workspace id (taken from current; explicit for clarity). */
  workspaceId: string;
  /** Seed messages — at minimum a `user` message describing the task. */
  initialMessages: LLMMessage[];
  /** Existing autonomous session owned by the same plugin to continue. */
  resumeSessionId?: string;
  /** Candidate ownership requested only by an Autodream maintenance root. */
  semanticBuildGenerationId?: string;
  /**
   * Per-spawn permission grants. MUST be a subset of the plugin manifest's
   * `autonomous_permission_ceiling`; the caller (bridge) checks before we
   * even get here, but we re-check for defense-in-depth.
 */
  permissions: PermissionRule[];
  /** Optional reason — recorded on the session's `spawner` field. */
  reason?: string;
  /** Core-owned deadline covering queued, running, and finalizing states. */
  executionTimeoutMs?: number;
  executionDeadlineAt?: string;
  /**
   * Main-process admission-only cancellation. The pluginHost request signal
   * may stop preparation before Core accepts the run, but is deliberately not
   * retained by the admitted execution.
 */
  admissionAbort?: AbortSignal;
  /**
   * Exact assembled prompt to freeze onto the spawned session. Mutually
   * exclusive with inheritSystemPromptFromSessionId.
 */
  systemPrompt?: string;
  /** Copy the frozen prompt snapshot from this same-workspace session id. */
  inheritSystemPromptFromSessionId?: string;
  /**
   * Number of seed messages that belong to the reusable foreground prefix. If
   * present, BP2 is placed on that prefix boundary; 0 means skip message BP2.
 */
  cachePrefixMessageCount?: number;
  /** Explicit authority for this maintenance root only. */
  subagentDelegation?: import('../agent-execution/index.js').AgentSubagentDelegationPolicy;
  /**
   * Optional external abort signal. When provided, aborting it aborts the
   * spawned turn (chained to the job's internal AbortController). Same-process
   * callers can opt into this when they need parent cancellation to cancel the
   * child turn too. Omit for fire-and-forget spawns.
 */
  abort?: AbortSignal;
}

export interface SpawnAutonomousOutput {
  sessionId: string;
  finalText?: string | null;
  status?: AgentExecutionCompletion['status'];
  stopReason?: string;
  /** Canonical terminal failure when an awaited execution failed. */
  error?: A5Error;
}

interface ScheduledAutonomousInput extends EnqueueScheduledAgentTaskInput {
  origin: 'scheduled_task';
}

type AutonomousSchedulerInput = SpawnAutonomousInput | ScheduledAutonomousInput;

export async function spawnAutonomous(
  services: HarnessServices,
  input: SpawnAutonomousInput,
  caller?: AgentExecutionCaller,
  slotReservation?: AgentExecutionSlotReservation,
): Promise<AutonomousExecutionHandle> {
  return services.autonomousScheduler.enqueue(input, caller, slotReservation);
}

type AutonomousJobState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

type AutonomousSession = Awaited<ReturnType<HarnessServices['sessions']['create']>>;
type PreparedAutonomousJob = {
  session: AutonomousSession;
  io: RuntimeIO;
  abortController: AbortController;
};

interface AutonomousPreparationState {
  workspaceRoot?: string;
}

interface AutonomousJob {
  id: string;
  workspaceId: string;
  state: AutonomousJobState;
  input: AutonomousSchedulerInput;
  session: AutonomousSession;
  io: RuntimeIO;
  sessionId: string;
  abortController?: AbortController;
  cancelReason?: string;
  accepted: Promise<SpawnAutonomousOutput>;
  completion: Promise<SpawnAutonomousOutput>;
  resolveAccepted: (out: SpawnAutonomousOutput) => void;
  rejectAccepted: (err: unknown) => void;
  resolve: (out: SpawnAutonomousOutput) => void;
  reject: (err: unknown) => void;
  registryReleased: Promise<void>;
  resolveRegistryReleased: () => void;
  registryReleaseStarted: boolean;
}

export class AutonomousJobCancelledError extends Error {
  constructor(public readonly reason: string) {
    super(`autonomous job cancelled: ${reason}`);
    this.name = 'AutonomousJobCancelledError';
  }
}

export class AutonomousScheduler {
  /** Sessions created but not yet published to a workspace queue. */
  private readonly admitting = new Set<AutonomousJob>();
  private readonly queues = new Map<string, AutonomousJob[]>();
  private readonly running = new Set<AutonomousJob>();
  private nextWorkspaceIndex = 0;
  private accepting = true;
  /** Compatibility map: scheduled occurrence id → registry run id. */
  private readonly scheduledExecutionRuns = new Map<string, string>();

  constructor(private readonly services: HarnessServices) {}

  stopAccepting(): void {
    this.accepting = false;
  }

  async enqueue(
    input: SpawnAutonomousInput,
    caller?: AgentExecutionCaller,
    slotReservation?: AgentExecutionSlotReservation,
  ): Promise<AutonomousExecutionHandle> {
    if (!this.services.agentExecutions) {
      throw new Error('agent_execution_service_unavailable');
    }
    return this.enqueueThroughExecutionService(
      input,
      caller,
      slotReservation,
    );
  }

  async enqueueScheduledAgentTask(
    input: EnqueueScheduledAgentTaskInput,
  ): Promise<SpawnAutonomousOutput> {
    const verified = await this.services.scheduler.verifyScheduledAgentClaim({
      taskScope: input.taskScope,
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      taskRevision: input.taskRevision,
      runId: input.runId,
    });
    const persistedPatterns = verified.permissionCeiling
      .map((rule) => rule.pattern)
      .sort();
    const proposedPatterns = input.permissionCeiling
      .map((rule) => rule.pattern)
      .sort();
    if (
      persistedPatterns.length !== proposedPatterns.length ||
      persistedPatterns.some(
        (pattern, index) => pattern !== proposedPatterns[index],
      )
    ) {
      throw {
        code: A5ErrorCode.TOOL_PERMISSION_DENIED,
        source: 'harness',
        retryable: false,
        message: 'scheduled task permission ceiling did not match the durable claim',
      };
    }
    const scheduledInput = {
      ...input,
      taskName: verified.run.task_snapshot.name,
      permissionCeiling: verified.permissionCeiling,
      inheritedPermissions: verified.inheritedPermissions === true,
      ...(verified.permissionAuthorities
        ? { permissionAuthorities: verified.permissionAuthorities }
        : { permissionAuthorities: undefined }),
      origin: 'scheduled_task' as const,
    };
    if (!this.services.agentExecutions) {
      return this.enqueueInternal(scheduledInput);
    }
    return this.enqueueScheduledThroughExecutionService(scheduledInput);
  }

  async cancelScheduledRun(runId: string, reason: string): Promise<boolean> {
    const executionRunId = this.scheduledExecutionRuns.get(runId);
    if (executionRunId && this.services.agentExecutions) {
      const result = await this.services.agentExecutions.cancel(
        executionRunId,
        reason,
      );
      if (result.cancelled || result.reason === 'already_terminal') return true;
    }
    let cancelled = false;
    const releases = new Set<Promise<void>>();
    for (const job of [...this.admitting]) {
      if (scheduledRunId(job.input) !== runId) continue;
      cancelled = true;
      if (job.state === 'queued') {
        this.cancelQueuedJob(job, reason);
        releases.add(job.registryReleased);
      }
    }
    for (const queue of [...this.queues.values()]) {
      for (const job of [...queue]) {
        if (scheduledRunId(job.input) !== runId) continue;
        cancelled = true;
        this.cancelQueuedJob(job, reason);
        releases.add(job.registryReleased);
      }
    }
    for (const job of this.running) {
      if (scheduledRunId(job.input) !== runId) continue;
      cancelled = true;
      job.state = 'cancelled';
      job.cancelReason = reason;
      job.abortController?.abort(reason);
    }
    await Promise.allSettled(releases);
    return cancelled;
  }

  private async enqueueThroughExecutionService(
    input: SpawnAutonomousInput,
    caller?: AgentExecutionCaller,
    existingSlotReservation?: AgentExecutionSlotReservation,
  ): Promise<AutonomousExecutionHandle> {
    const slotReservation =
      existingSlotReservation ??
      (caller
        ? this.services.agentExecutions.reserveSharedPoolSlot(caller)
        : null);
    try {
      if (slotReservation && !caller) {
        throw new Error('agent_execution_slot_reservation_has_no_caller');
      }
      this.assertWorkspaceAccepting(input.workspaceId);
      this.validatePromptOptions(input);
      if (input.semanticBuildGenerationId !== undefined && (
        input.spawnerPlugin !== 'autodream' || caller !== undefined ||
        typeof input.semanticBuildGenerationId !== 'string' ||
        input.semanticBuildGenerationId.length === 0
      )) {
        throw new Error(SEMANTIC_BUILD_ADMISSION_OWNER_INVALID);
      }
      const manifestCeiling = lookupCeiling(
        this.services,
        input.workspaceId,
        input.spawnerPlugin,
      );
      if (manifestCeiling !== null) {
        for (const grant of input.permissions) {
          if (!matchesAny(grant.pattern, manifestCeiling)) {
            throw {
              code: A5ErrorCode.TOOL_PERMISSION_DENIED,
              source: 'plugin',
              retryable: false,
              message: `permission '${grant.pattern}' is not within plugin:${input.spawnerPlugin}'s autonomous_permission_ceiling`,
            };
          }
        }
      }
      if (input.subagentDelegation) {
        for (const grant of input.subagentDelegation.permission_ceiling) {
          if (
            grant.effect !== 'allow' ||
            !matchesAny(grant.pattern, input.permissions) ||
            (manifestCeiling !== null &&
              !matchesAny(grant.pattern, manifestCeiling))
          ) {
            throw {
              code: A5ErrorCode.TOOL_PERMISSION_DENIED,
              source: 'plugin',
              retryable: false,
              message: `sub-agent delegation permission '${grant.pattern}' exceeds the maintenance root ceiling`,
            };
          }
        }
      }
      const nested = caller ? deriveNestedExecution(input, caller) : null;
      const resumeMeta = input.resumeSessionId
        ? await this.services.sessions.findMetaById(
            input.workspaceId,
            input.resumeSessionId,
          )
        : null;
      if (input.resumeSessionId) {
        if (
          !resumeMeta ||
          resumeMeta.type !== 'autonomous' ||
          resumeMeta.spawner?.kind !== 'plugin' ||
          resumeMeta.spawner.plugin !== input.spawnerPlugin
        ) {
          throw new Error('spawnAutonomous resume session is not owned by this plugin');
        }
      }
      const sessionId = input.resumeSessionId ?? uuid();
      const runId = prefixedId('run');
      const snapshot = resumeMeta?.system_prompt_snapshot ??
        (await this.resolveSystemPromptSnapshot(input)) ?? {
        base: '',
        plugin_contributions: [],
        user_customization: '',
        final_assembled: '',
        assembled_at: '',
      };
      const spec: AgentExecutionSpec = {
        run_id: runId,
        session_id: sessionId,
        workspace_id: input.workspaceId,
        origin: nested?.origin ?? {
          kind: 'internal' as const,
          feature: input.reason ?? 'plugin_autonomous',
          plugin_id: input.spawnerPlugin,
          ...(input.inheritSystemPromptFromSessionId
            ? { source_session_id: input.inheritSystemPromptFromSessionId }
            : {}),
        },
        plugin_owner: {
          workspace_id: input.workspaceId,
          plugin_id: input.spawnerPlugin,
        },
        lane: 'internal',
        ...(input.resumeSessionId ? { resume_existing_session: true } : {}),
        ...(input.semanticBuildGenerationId !== undefined
          ? { semantic_build_generation_id: input.semanticBuildGenerationId }
          : {}),
        initial_messages: input.initialMessages,
        system_context: snapshot,
        permission_ceiling:
          nested?.permissionCeiling ?? clonePermissionRules(input.permissions),
        ...(nested?.permissionAuthorities
          ? { permission_authorities: nested.permissionAuthorities }
          : {}),
        ...(nested ? nested.toolPolicy : {}),
        inherited_permissions: caller?.inherited_permissions,
        workspace_may_be_modified: permissionsMayModifyWorkspace(
          nested?.permissionCeiling ?? input.permissions,
        ),
        budget: nested
          ? withRequestedExecutionTimeout(
              withRemainingDeadline(nested.budget, caller?.deadline_at_ms),
              input.executionTimeoutMs,
            )
          : resolveLegacyExecutionBudget(input.executionTimeoutMs),
        ...(input.executionDeadlineAt !== undefined
          ? { execution_deadline_at: input.executionDeadlineAt }
          : {}),
        model_token_budget_mode:
          nested?.modelTokenBudgetMode ?? ('hard' as const),
        ...(input.subagentDelegation
          ? {
              subagent_delegation: {
                permission_ceiling: clonePermissionRules(
                  input.subagentDelegation.permission_ceiling,
                ),
              },
            }
          : {}),
        ...(input.cachePrefixMessageCount !== undefined
          ? {
              prompt_cache_message_breakpoint_index:
                input.cachePrefixMessageCount > 0
                  ? input.cachePrefixMessageCount - 1
                  : null,
            }
          : {}),
        ...(caller
          ? {
              parent_abort_signal: input.abort
                ? AbortSignal.any([caller.abort_signal, input.abort])
                : caller.abort_signal,
            }
          : input.abort
            ? { parent_abort_signal: input.abort }
            : {}),
      };
      const handle =
        nested && caller && slotReservation
          ? await this.services.agentExecutions.submitSharingPoolSlot(
              spec,
              caller,
              slotReservation,
              undefined,
              { admissionSignal: input.admissionAbort },
            )
          : await this.services.agentExecutions.submit(
              spec,
              undefined,
              { admissionSignal: input.admissionAbort },
            );
      return autonomousHandleFromExecution(
        this.services,
        handle,
        {
          workspace_id: input.workspaceId,
          plugin_id: input.spawnerPlugin,
        },
      );
    } finally {
      if (slotReservation) {
        this.services.agentExecutions.releaseSharedPoolSlotReservation(
          slotReservation,
        );
      }
    }
  }

  private async enqueueScheduledThroughExecutionService(
    input: ScheduledAutonomousInput,
  ): Promise<SpawnAutonomousOutput> {
    this.assertWorkspaceAccepting(input.workspaceId);
    const sessionId = uuid();
    const registryRunId = prefixedId('run');
    this.scheduledExecutionRuns.set(input.runId, registryRunId);
    const durability: AgentExecutionDurability = {
      commitAdmission: async () => {
        await input.onAccepted?.(sessionId);
      },
      updateRuntime: async (update) => {
        if (update.status === 'running') await input.onStarted?.(sessionId);
      },
      commitTerminal: async () => undefined,
    };
    const permissionCeiling = clonePermissionRules(input.permissionCeiling);
    try {
      const handle = await this.services.agentExecutions.submit(
        {
          run_id: registryRunId,
          session_id: sessionId,
          workspace_id: input.workspaceId,
          origin: {
            kind: 'scheduled',
            external_run_id: input.runId,
            task_scope: input.taskScope,
            task_id: input.taskId,
            task_revision: input.taskRevision,
          },
          lane: 'scheduled',
          initial_messages: input.initialMessages,
          initial_message_display: {
            message_index: input.initialMessages.findIndex(
              (message) => message.role === 'user',
            ),
            text: input.initialMessageDisplayText,
          },
          system_context: {
            base: '',
            plugin_contributions: [],
            user_customization: '',
            // The ReAct engine owns final system-prompt assembly. Keeping this
            // snapshot unfrozen lets it add harness, plugin, skills, workspace,
            // and scheduled-execution sections in one consistent path.
            final_assembled: '',
            assembled_at: '',
          },
          permission_ceiling: permissionCeiling,
          inherited_permissions: input.inheritedPermissions,
          ...(input.permissionAuthorities
            ? {
                permission_authorities:
                  input.permissionAuthorities.map((authority) => ({
                    ...authority,
                  })),
              }
            : {}),
          workspace_may_be_modified: permissionsMayModifyWorkspace(permissionCeiling),
          budget: resolveLegacyExecutionBudget(),
          model_token_budget_mode: 'hard',
          title: `Scheduled: ${input.taskName}`,
          ...(input.abort ? { parent_abort_signal: input.abort } : {}),
        },
        durability,
      );
      const completion = await handle.completion;
      return agentExecutionCompletionToAutonomousOutput(completion);
    } finally {
      this.scheduledExecutionRuns.delete(input.runId);
    }
  }

  private async enqueueInternal(
    input: AutonomousSchedulerInput,
  ): Promise<SpawnAutonomousOutput> {
    this.assertWorkspaceAccepting(input.workspaceId);
    const sessionId = uuid();
    const admission = await this.services.runs.beginExternalAdmission({
      workspace_id: input.workspaceId,
      session_id: sessionId,
      kind: 'autonomous',
    });
    // Keep the historical spawnAutonomous contract: callers get a session id
    // as soon as the job is accepted. The global concurrency cap applies only
    // to runTurn(), not to session creation / accepted response latency.
    const preparation: AutonomousPreparationState = {};
    let prepared: PreparedAutonomousJob;
    try {
      this.throwIfAdmissionAborted(admission);
      prepared = await this.prepareSession(
        input,
        sessionId,
        admission.signal,
        preparation,
      );
      this.throwIfAdmissionAborted(admission);
      this.assertWorkspaceAccepting(input.workspaceId);
    } catch (err) {
      await this.rollbackPreparation(
        input,
        sessionId,
        admission,
        preparation,
      );
      throw err;
    }
    const job = this.createJob(input, prepared);
    const committed = admission.commit({
      run_id: job.id,
      external_run_id: isScheduledInput(input) ? input.runId : undefined,
      state: 'queued',
      cancel: (reason) => this.cancelJob(job, reason),
      released: job.registryReleased,
    });
    if (!committed.ok) {
      await this.rollbackPreparation(
        input,
        sessionId,
        admission,
        preparation,
      );
      job.resolveRegistryReleased();
      throw new AutonomousJobCancelledError(committed.reason);
    }
    // Admission callbacks and cancellation can settle either internal promise
    // before enqueueInternal has returned the caller's chosen awaitable.
    // Own both rejections immediately; attaching a side catch does not change
    // the original promise observed by the caller.
    void job.accepted.catch(() => undefined);
    void job.completion.catch(() => undefined);
    this.admitting.add(job);
    const cancelQueuedOnAbort = (): void => {
      if (job.state === 'queued') this.cancelQueuedJob(job, 'external_abort');
      else if (job.state === 'running') this.cancelJob(job, 'external_abort');
    };
    if (input.abort) {
      if (input.abort.aborted) cancelQueuedOnAbort();
      else input.abort.addEventListener('abort', cancelQueuedOnAbort, { once: true });
    }
    if (isScheduledInput(input) && job.state !== 'cancelled') {
      try {
        await input.onAccepted?.(prepared.session.meta.id);
      } catch (err) {
        if (this.isCancelled(job)) {
          await job.registryReleased;
          return shouldAwaitLegacyCompletion(input) ? job.completion : job.accepted;
        }
        job.state = 'failed';
        this.services.runs.updateExternalState(
          job.id,
          'failed',
          'acceptance_callback_failed',
        );
        job.rejectAccepted(err);
        job.reject(err);
        await this.releaseQueuedJob(job);
        throw err;
      }
    }
    if (job.state === 'cancelled') {
      await job.registryReleased;
      return shouldAwaitLegacyCompletion(input) ? job.completion : job.accepted;
    }
    this.admitting.delete(job);
    job.resolveAccepted({ sessionId: prepared.session.meta.id });
    this.queueFor(input.workspaceId).push(job);
    this.drain();
    if (shouldAwaitLegacyCompletion(input)) {
      void job.accepted.catch(() => {
        /* completion is the public awaitable path */
      });
      return job.completion;
    }
    void job.completion.catch(() => {
      /* background completion is logged by runJob */
    });
    return job.accepted;
  }

  /**
   * Snapshot of autonomous jobs currently in the `running` state for a
   * workspace. Backs `main/list_running_sessions` so the Diff
   * Engine steering judge knows which autonomous work is live and what it's
   * doing (`reason` / first seed message).
 */
  listRunning(
    workspaceId: string,
  ): Array<{ session_id: string; reason?: string; first_user_text?: string }> {
    const out: Array<{ session_id: string; reason?: string; first_user_text?: string }> = [];
    for (const job of this.running) {
      if (job.workspaceId !== workspaceId || job.state !== 'running') continue;
      const firstText = firstUserText(job.input.initialMessages);
      const reason = isScheduledInput(job.input)
        ? `scheduled task ${job.input.taskId}`
        : job.input.reason;
      out.push({
        session_id: job.sessionId,
        ...(reason ? { reason } : {}),
        ...(firstText ? { first_user_text: firstText } : {}),
      });
    }
    return out;
  }

  async cancelWorkspaceQueued(workspaceId: string, reason: string): Promise<void> {
    const releases = new Set<Promise<void>>();
    for (const job of [...this.admitting]) {
      if (job.workspaceId !== workspaceId) continue;
      if (job.state === 'queued') {
        this.cancelQueuedJob(job, reason);
        releases.add(job.registryReleased);
      }
    }
    const queue = this.queues.get(workspaceId);
    if (!queue) {
      await Promise.allSettled(releases);
      return;
    }
    for (const job of [...queue]) {
      if (job.workspaceId !== workspaceId) continue;
      this.cancelQueuedJob(job, reason);
      releases.add(job.registryReleased);
    }
    await Promise.allSettled(releases);
  }

  async cancelWorkspaceRunning(
    workspaceId: string,
    graceMs: number,
    reason: string,
  ): Promise<void> {
    const jobs = [...this.running].filter((job) => job.workspaceId === workspaceId);
    for (const job of jobs) {
      job.state = 'cancelled';
      job.cancelReason = reason;
      job.abortController?.abort(reason);
    }
    await this.waitForRunningJobsToLeave(jobs, graceMs).catch(() => {
      /* best-effort grace */
    });
  }

  private createJob(
    input: AutonomousSchedulerInput,
    prepared: PreparedAutonomousJob,
  ): AutonomousJob {
    let resolveAccepted!: (out: SpawnAutonomousOutput) => void;
    let rejectAccepted!: (err: unknown) => void;
    let resolveCompletion!: (out: SpawnAutonomousOutput) => void;
    let rejectCompletion!: (err: unknown) => void;
    let resolveRegistryReleased!: () => void;
    const accepted = new Promise<SpawnAutonomousOutput>((resolve, reject) => {
      resolveAccepted = resolve;
      rejectAccepted = reject;
    });
    const completion = new Promise<SpawnAutonomousOutput>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    const registryReleased = new Promise<void>((resolve) => {
      resolveRegistryReleased = resolve;
    });
    return {
      id: prefixedId('autonomous'),
      workspaceId: input.workspaceId,
      state: 'queued',
      input,
      session: prepared.session,
      io: prepared.io,
      sessionId: prepared.session.meta.id,
      abortController: prepared.abortController,
      accepted,
      completion,
      resolveAccepted,
      rejectAccepted,
      resolve: resolveCompletion,
      reject: rejectCompletion,
      registryReleased,
      resolveRegistryReleased,
      registryReleaseStarted: false,
    };
  }

  private queueFor(workspaceId: string): AutonomousJob[] {
    const existing = this.queues.get(workspaceId);
    if (existing) return existing;
    const queue: AutonomousJob[] = [];
    this.queues.set(workspaceId, queue);
    return queue;
  }

  private drain(): void {
    while (this.running.size < this.maxGlobal) {
      const job = this.pickNextByRoundRobin();
      if (!job) break;
      job.state = 'running';
      void this.runJob(job);
    }
  }

  private pickNextByRoundRobin(): AutonomousJob | null {
    const workspaceIds = [...this.queues.keys()];
    if (workspaceIds.length === 0) return null;
    for (let i = 0; i < workspaceIds.length; i++) {
      const workspaceId = workspaceIds[this.nextWorkspaceIndex % workspaceIds.length]!;
      this.nextWorkspaceIndex += 1;
      const queue = this.queues.get(workspaceId);
      if (!queue) continue;
      while (queue.length > 0 && queue[0]!.state === 'cancelled') queue.shift();
      if (queue.length === 0) {
        this.queues.delete(workspaceId);
        continue;
      }
      return queue.shift()!;
    }
    return null;
  }

  private async runJob(job: AutonomousJob): Promise<void> {
    this.running.add(job);
    this.services.runs.updateExternalState(job.id, 'running');
    try {
      if (this.isCancelled(job)) {
        this.rejectCancelled(job);
        return;
      }
      if (isScheduledInput(job.input)) {
        await job.input.onStarted?.(job.sessionId);
        if (this.isCancelled(job)) {
          this.rejectCancelled(job);
          return;
        }
      }
      const out = await runningAutonomousJob.run(job, () =>
        runTurn({
          session: job.session,
          services: this.services,
          userInput: null,
          io: job.io,
          ...(!isScheduledInput(job.input) &&
          job.input.cachePrefixMessageCount !== undefined
            ? {
                promptCacheMessageBreakpointIndex:
                  job.input.cachePrefixMessageCount > 0
                    ? job.input.cachePrefixMessageCount - 1
                    : null,
              }
            : {}),
        }),
      );
      if (this.isCancelled(job)) {
        this.rejectCancelled(job);
        return;
      }
      job.state = 'completed';
      this.services.runs.updateExternalState(job.id, 'completed');
      const result = {
        sessionId: job.sessionId,
        stopReason: out.stopReason,
        finalText: extractFinalText(out.finalMessage),
      };
      job.resolve(result);
      await this.logJob(job, 'info', 'autonomous.completed', {
        message: `autonomous session ${job.sessionId} finished: ${out.stopReason}`,
      });
    } catch (err) {
      if (job.state === 'cancelled') {
        this.rejectCancelled(job);
      } else {
        job.state = 'failed';
        this.services.runs.updateExternalState(
          job.id,
          'failed',
          err instanceof Error ? err.message : 'autonomous_failed',
        );
        job.rejectAccepted(err);
        job.reject(err);
        // L2 边界：单 job 抛错就地隔离，错误经共享 `logError`
        // 落标准 `error` 格式（scope:'autonomous'）。隔离语义不变——finally 仍 drain 后续 job。
        const writer = await this.services.pickLog(job.workspaceId).catch(() => null);
        if (writer) {
          await logError(
            writer,
            {
              kind: 'autonomous',
              workspaceId: job.workspaceId,
              ...(job.sessionId ? { sessionId: job.sessionId } : {}),
              fields: {
                origin: autonomousOriginLabel(job.input),
                ...(job.sessionId ? {} : { phase: 'before_session_creation' }),
              },
            },
            err,
          ).catch(() => {
            /* best-effort */
          });
        }
      }
    } finally {
      job.registryReleaseStarted = true;
      await this.clearJobPermissions(job);
      this.running.delete(job);
      job.resolveRegistryReleased();
      this.drain();
    }
  }

  private async prepareSession(
    input: AutonomousSchedulerInput,
    sessionId: string,
    admissionSignal: AbortSignal,
    preparation: AutonomousPreparationState,
  ): Promise<PreparedAutonomousJob> {
    this.throwIfAborted(admissionSignal);
    const llmCfg = this.services.config?.llm;
    if (!llmCfg) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'harness',
        retryable: false,
        message: 'spawnAutonomous: no llm config',
      };
    }

    const ceiling = isScheduledInput(input)
      ? input.permissionCeiling
      : lookupCeiling(this.services, input.workspaceId, input.spawnerPlugin);
    const permissions = permissionsFor(input);
    if (ceiling !== null) {
      for (const grant of permissions) {
        if (!matchesAny(grant.pattern, ceiling)) {
          throw {
            code: A5ErrorCode.TOOL_PERMISSION_DENIED,
            source: 'plugin',
            retryable: false,
            message: `permission '${grant.pattern}' is not within ${autonomousOriginLabel(input)}'s autonomous_permission_ceiling`,
          };
        }
      }
    }

    const workspace = await this.services.workspaces.findById(input.workspaceId);
    this.throwIfAborted(admissionSignal);
    if (!workspace) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message: `spawnAutonomous: workspace not found: ${input.workspaceId}`,
      };
    }
    preparation.workspaceRoot = workspace.root;

    if (!isScheduledInput(input)) this.validatePromptOptions(input);
    const systemPromptSnapshot = isScheduledInput(input)
      ? undefined
      : await this.resolveSystemPromptSnapshot(input);
    this.throwIfAborted(admissionSignal);

    const session = await this.services.sessions.create({
      id: sessionId,
      workspace_id: input.workspaceId,
      type: 'autonomous',
      model: llmCfg.model,
      spawner: isScheduledInput(input)
        ? {
            kind: 'scheduled_task',
            task_scope: input.taskScope,
            task_owner: 'user',
            task_id: input.taskId,
            task_name: input.taskName,
            task_revision: input.taskRevision,
            run_id: input.runId,
            scheduled_for: input.scheduledFor,
            execution_workspace_id: input.workspaceId,
            reason: 'scheduled-agent-task',
          }
        : {
            kind: 'plugin',
            plugin: input.spawnerPlugin,
            reason: input.reason ?? 'autonomous-spawn',
          },
      ...(isScheduledInput(input)
        ? {
            autonomous_permission_ceiling: input.permissionCeiling.map(
              (rule) => ({ ...rule }),
            ),
            scheduled_run_id: input.runId,
          }
        : ceiling !== null
          ? {
              autonomous_permission_ceiling: ceiling.map((rule) => ({ ...rule })),
            }
          : {}),
      ...(systemPromptSnapshot ? { system_prompt_snapshot: systemPromptSnapshot } : {}),
    });
    this.throwIfAborted(admissionSignal);

    let scheduledDisplayText = isScheduledInput(input)
      ? input.initialMessageDisplayText
      : undefined;
    for (const msg of input.initialMessages) {
      this.throwIfAborted(admissionSignal);
      const display =
        scheduledDisplayText !== undefined && msg.role === 'user'
          ? { text: scheduledDisplayText }
          : undefined;
      if (display) scheduledDisplayText = undefined;
      const line: ConversationLine = {
        role: msg.role,
        content: msg.content as ConversationLine['content'],
        turn_id: prefixedId('seed'),
        written_at: new Date().toISOString(),
        ...(display ? { display } : {}),
      };
      await session.appendMessage(line);
      this.throwIfAborted(admissionSignal);
    }

    // Autonomous/scheduled sessions retain descriptive seed-derived titles;
    // only new interactive sessions use the one-shot generated-title path.
    if (isScheduledInput(input)) {
      session.meta.title = `Scheduled: ${input.taskName}`;
      await session.saveMeta();
      this.throwIfAborted(admissionSignal);
    } else {
      for (let i = input.initialMessages.length - 1; i >= 0; i--) {
        const msg = input.initialMessages[i];
        if (!msg || msg.role !== 'user') continue;
        const title = normalizeTitle(llmMessageText(msg.content));
        if (title) {
          session.meta.title = title;
          await session.saveMeta();
          this.throwIfAborted(admissionSignal);
          break;
        }
      }
    }

    if (
      permissions.length > 0
      || (isScheduledInput(input) && input.permissionAuthorities !== undefined)
    ) {
      const manager = await this.services.permissionManagerFor(input.workspaceId);
      this.throwIfAborted(admissionSignal);
      try {
        await prepareDelegatedPermissionSession({
          manager,
          executionSessionId: session.meta.id,
          ceiling: permissions,
          ...(isScheduledInput(input) && input.permissionAuthorities !== undefined
            ? { authorities: input.permissionAuthorities }
            : {}),
          assertActive: () => this.throwIfAborted(admissionSignal),
        });
        this.throwIfAborted(admissionSignal);
      } catch (err) {
        await manager.clearSession(session.meta.id).catch(() => undefined);
        throw err;
      }
    }

    const abortController = new AbortController();
    // Chain an optional external signal: cancelling the caller's
    // turn cancels this spawned turn too.
    if (input.abort) {
      if (input.abort.aborted) {
        abortController.abort();
      } else {
        input.abort.addEventListener('abort', () => abortController.abort(), {
          once: true,
        });
      }
    }
    return {
      session,
      io: buildAutonomousIO(abortController.signal),
      abortController,
    };
  }

  private assertWorkspaceAccepting(workspaceId: string): void {
    if (!this.accepting) {
      throw new AutonomousJobCancelledError('daemon_shutting_down');
    }
    if (!this.services.isWorkspaceAcceptingAutonomous(workspaceId)) {
      throw new AutonomousJobCancelledError('workspace_deactivated');
    }
  }

  private throwIfAdmissionAborted(admission: ExternalAdmissionLease): void {
    this.throwIfAborted(admission.signal);
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    throw new AutonomousJobCancelledError(
      typeof signal.reason === 'string' ? signal.reason : 'admission_cancelled',
    );
  }

  private async rollbackPreparation(
    input: AutonomousSchedulerInput,
    sessionId: string,
    admission: ExternalAdmissionLease,
    preparation: AutonomousPreparationState,
  ): Promise<void> {
    const failures: unknown[] = [];
    try {
      await this.clearPreparationPermissions(input.workspaceId, sessionId);
    } catch (error) {
      failures.push(error);
    }
    if (preparation.workspaceRoot) {
      try {
        const rolledBack = await admission.rollback((permit) =>
          this.services.sessions.rollbackExternalPreparation(
            preparation.workspaceRoot!,
            input.workspaceId,
            'autonomous',
            sessionId,
            permit,
          ),
        );
        if (!rolledBack) {
          failures.push(
            new Error(
              'external admission rollback lost its session generation fence',
            ),
          );
        }
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      await this.services.daemonLog
        ?.write({
          level: 'error',
          source: 'harness',
          event: 'run.external_admission_rollback_failed',
          message: failures
            .map((error) =>
              error instanceof Error ? error.message : String(error),
            )
            .join('; '),
          fields: {
            workspace_id: input.workspaceId,
            session_id: sessionId,
            admission_id: admission.admission_id,
          },
        })
        .catch(() => undefined);
      return;
    }
    // A drain only treats preparation as released after permission cleanup
    // and the fenced writer/artifact rollback have both succeeded.
    admission.release();
  }

  private validatePromptOptions(input: SpawnAutonomousInput): void {
    if (
      input.resumeSessionId !== undefined &&
      (input.systemPrompt !== undefined ||
        input.inheritSystemPromptFromSessionId !== undefined)
    ) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message: 'spawnAutonomous: a resumed session already owns its frozen system prompt',
      };
    }
    if (
      input.systemPrompt !== undefined &&
      input.inheritSystemPromptFromSessionId !== undefined
    ) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message:
          'spawnAutonomous: system_prompt and inherit_system_prompt_from_session_id are mutually exclusive',
      };
    }
    for (let index = 0; index < input.initialMessages.length; index++) {
      const message = input.initialMessages[index]!;
      const normalized = conversationLineToLLMMessage(message);
      if (normalized && isDeepStrictEqual(normalized, message)) continue;
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message:
          `spawnAutonomous: initial_messages[${index}] contains empty or invalid text content`,
      };
    }
    if (
      input.executionTimeoutMs !== undefined &&
      (!Number.isInteger(input.executionTimeoutMs) ||
        input.executionTimeoutMs <= 0 ||
        input.executionTimeoutMs > 2_147_000_000)
    ) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message:
          'spawnAutonomous: execution_timeout_ms must be a positive integer',
      };
    }
    if (input.cachePrefixMessageCount === undefined) return;
    if (
      !Number.isInteger(input.cachePrefixMessageCount) ||
      input.cachePrefixMessageCount < 0 ||
      input.cachePrefixMessageCount > input.initialMessages.length
    ) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message:
          'spawnAutonomous: cache_prefix_message_count must be an integer between 0 and initial_messages.length',
      };
    }
  }

  private async resolveSystemPromptSnapshot(
    input: SpawnAutonomousInput,
  ): Promise<SystemPromptSnapshot | undefined> {
    if (input.systemPrompt !== undefined) {
      const now = new Date().toISOString();
      return {
        base: '',
        plugin_contributions: [
          {
            plugin: `${input.spawnerPlugin}:injected_system_prompt`,
            content: input.systemPrompt,
            truncated: false,
          },
        ],
        user_customization: '',
        final_assembled: input.systemPrompt,
        assembled_at: now,
      };
    }

    if (input.inheritSystemPromptFromSessionId === undefined) return undefined;
    const parent = await this.services.sessions.findMetaById(
      input.workspaceId,
      input.inheritSystemPromptFromSessionId,
    );
    if (!parent) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message:
          `spawnAutonomous: inherited system prompt session not found in workspace: ${input.inheritSystemPromptFromSessionId}`,
      };
    }
    const snapshot = parent.system_prompt_snapshot;
    if (snapshot.assembled_at.length === 0) {
      throw {
        code: A5ErrorCode.HARNESS_INTERNAL,
        source: 'plugin',
        retryable: false,
        message:
          `spawnAutonomous: inherited session has no frozen system prompt: ${input.inheritSystemPromptFromSessionId}`,
      };
    }
    return {
      ...snapshot,
      plugin_contributions: snapshot.plugin_contributions.map((c) => ({ ...c })),
    };
  }

  private cancelQueuedJob(job: AutonomousJob, reason: string): void {
    if (job.state === 'cancelled') return;
    job.state = 'cancelled';
    job.cancelReason = reason;
    this.rejectCancelled(job);
    void this.releaseQueuedJob(job);
  }

  private cancelJob(job: AutonomousJob, reason: string): void {
    if (
      job.state === 'completed' ||
      job.state === 'failed' ||
      job.state === 'cancelled'
    ) {
      return;
    }
    if (job.state === 'queued') {
      this.cancelQueuedJob(job, reason);
      return;
    }
    job.state = 'cancelled';
    job.cancelReason = reason;
    job.abortController?.abort(reason);
  }

  private async releaseQueuedJob(job: AutonomousJob): Promise<void> {
    if (job.registryReleaseStarted) {
      await job.registryReleased;
      return;
    }
    job.registryReleaseStarted = true;
    this.admitting.delete(job);
    const queue = this.queues.get(job.workspaceId);
    const index = queue?.indexOf(job) ?? -1;
    if (queue && index >= 0) {
      queue.splice(index, 1);
      if (queue.length === 0) this.queues.delete(job.workspaceId);
    }
    try {
      await this.clearJobPermissions(job);
    } finally {
      job.resolveRegistryReleased();
    }
  }

  private async clearJobPermissions(job: AutonomousJob): Promise<void> {
    await this.clearSessionPermissions(job.workspaceId, job.sessionId);
  }

  private async clearSessionPermissions(
    workspaceId: string,
    sessionId: string,
  ): Promise<void> {
    const manager = await this.services
      .permissionManagerFor(workspaceId)
      .catch(() => null);
    await manager?.clearSession(sessionId).catch(() => undefined);
  }

  /** Preparation release is a correctness barrier, so cleanup is not best-effort. */
  private async clearPreparationPermissions(
    workspaceId: string,
    sessionId: string,
  ): Promise<void> {
    const manager = await this.services.permissionManagerFor(workspaceId);
    await manager.clearSession(sessionId);
  }

  private isCancelled(job: AutonomousJob): boolean {
    return job.state === 'cancelled';
  }

  private rejectCancelled(job: AutonomousJob): void {
    const err = new AutonomousJobCancelledError(job.cancelReason ?? 'cancelled');
    this.services.runs.updateExternalState(
      job.id,
      'cancelled',
      job.cancelReason ?? 'cancelled',
    );
    job.rejectAccepted(err);
    job.reject(err);
  }

  private async waitForRunningJobsToLeave(
    jobs: AutonomousJob[],
    graceMs: number,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(0, graceMs);
    while (jobs.some((job) => this.running.has(job))) {
      if (Date.now() >= deadline) return;
      await sleep(Math.min(CANCEL_POLL_MS, deadline - Date.now()));
    }
  }

  private async logJob(
    job: AutonomousJob,
    level: 'info' | 'error',
    event: string,
    fields: { message: string; error?: string },
  ): Promise<void> {
    const logger = await this.services.pickLog(job.workspaceId).catch(() => null);
    if (!logger) return;
    await logger.write({
      level,
      source: 'harness',
      event,
      message: fields.message,
      fields: {
        ...(job.sessionId ? { session_id: job.sessionId } : {}),
        origin: autonomousOriginLabel(job.input),
        ...(fields.error ? { error: fields.error } : {}),
      },
    }).catch(() => {
      /* best-effort */
    });
  }

  private get maxGlobal(): number {
    const configured = this.services.config?.autonomous?.max_concurrent;
    if (typeof configured === 'number' && Number.isFinite(configured)) {
      return Math.max(1, Math.floor(configured));
    }
    return DEFAULT_MAX_CONCURRENT;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pull the assistant's final text out of an `LLMResponse`. Concatenates
 * every `text` content block; ignores `tool_use` blocks (the agent should
 * have ended on text, not on a tool call).
 */
function extractFinalText(finalMessage: import('@a5/sdk').LLMResponse | null): string | null {
  if (!finalMessage) return null;
  const blocks = finalMessage.content;
  if (!Array.isArray(blocks)) return null;
  const parts: string[] = [];
  for (const b of blocks) {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'text') {
      const t = (b as { text?: string }).text;
      if (typeof t === 'string') parts.push(t);
    }
  }
  return parts.length > 0 ? parts.join('') : null;
}

/** First user-message text in the seed messages, trimmed/clamped — titles a running autonomous job. */
function firstUserText(messages: LLMMessage[]): string | undefined {
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const text = llmMessageText(msg.content);
    if (text) return text.length > 200 ? text.slice(0, 200) : text;
  }
  return undefined;
}

function llmMessageText(content: LLMMessage['content']): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'text') {
      const t = (b as { text?: string }).text;
      if (typeof t === 'string') parts.push(t);
    }
  }
  return parts.join(' ').trim();
}

function lookupCeiling(
  services: HarnessServices,
  workspaceId: string,
  pluginName: string,
): PermissionRule[] | null {
  const reg = services.pluginHostFor(workspaceId)?.registry;
  if (!reg) return null;
  const manifest = reg.get(pluginName);
  if (!manifest) return null;
  return manifest.autonomous_permission_ceiling ?? null;
}

function isScheduledInput(
  input: AutonomousSchedulerInput,
): input is ScheduledAutonomousInput {
  return 'origin' in input && input.origin === 'scheduled_task';
}

function permissionsFor(input: AutonomousSchedulerInput): PermissionRule[] {
  return isScheduledInput(input) ? input.permissionCeiling : input.permissions;
}

function autonomousOriginLabel(input: AutonomousSchedulerInput): string {
  return isScheduledInput(input)
    ? `scheduled_task:${input.taskScope}:${input.taskId}`
    : `plugin:${input.spawnerPlugin}`;
}

function scheduledRunId(input: AutonomousSchedulerInput): string | null {
  return isScheduledInput(input) ? input.runId : null;
}

function buildAutonomousIO(abort: AbortSignal): RuntimeIO {
  return {
    // Autonomous sessions never reach the prompter (engine returns deny
    // directly), but we provide a defensive stub returning "cancelled".
    requestPermission: async (params) => ({
      _meta: null,
      outcome: { outcome: 'cancelled' },
      ...({ sessionId: params.sessionId } as Record<string, unknown>),
    }),
    sessionUpdate: async () => {
      /* autonomous: no client to stream to */
    },
    abort,
  };
}

function clonePermissionRules(rules: readonly PermissionRule[]): PermissionRule[] {
  return rules.map((rule) => ({ ...rule }));
}

function withRemainingDeadline(
  budget: AgentExecutionBudget,
  deadlineAtMs: number | undefined,
): AgentExecutionBudget {
  return {
    ...budget,
    ...(deadlineAtMs !== undefined
      ? { deadline_ms: Math.max(1, deadlineAtMs - Date.now()) }
      : {}),
  };
}

function deriveNestedExecution(
  input: SpawnAutonomousInput,
  caller: AgentExecutionCaller,
): {
  origin: Extract<AgentExecutionSpec['origin'], { kind: 'internal' }>;
  permissionCeiling: PermissionRule[];
  permissionAuthorities: NonNullable<AgentExecutionSpec['permission_authorities']>;
  toolPolicy: Required<Pick<
    AgentExecutionSpec,
    'visible_tool_names' | 'tool_policy_revision' | 'capability_digest'
  >>;
  budget: AgentExecutionBudget;
  modelTokenBudgetMode: AgentExecutionSpec['model_token_budget_mode'];
} {
  if (caller.workspace_id !== input.workspaceId) {
    throw new Error('nested_agent_execution_workspace_mismatch');
  }
  if (
    caller.source_origin.kind !== 'subagent' &&
    caller.source_origin.kind !== 'scheduled'
  ) {
    throw new Error('nested_agent_execution_not_supported');
  }

  const sourceAllows = caller.permission_ceiling.filter(
    (rule) => rule.effect === 'allow',
  );
  for (const grant of input.permissions) {
    if (grant.effect === 'allow' && !matchesAny(grant.pattern, sourceAllows)) {
      throw {
        code: A5ErrorCode.TOOL_PERMISSION_DENIED,
        source: 'harness',
        retryable: false,
        message:
          `permission '${grant.pattern}' is not within the source ` +
          `${caller.source_origin.kind} execution ceiling`,
      };
    }
  }

  const permissionCeiling = clonePermissionRules(input.permissions);
  for (const deny of caller.permission_ceiling.filter(
    (rule) => rule.effect === 'deny',
  )) {
    if (
      !permissionCeiling.some(
        (rule) => rule.effect === 'deny' && rule.pattern === deny.pattern,
      )
    ) {
      permissionCeiling.push({ ...deny });
    }
  }

  const permissionAuthorities = permissionCeiling.map((rule) => {
    const coveringSourceRule = caller.permission_ceiling.find((candidate) =>
      candidate.effect === rule.effect &&
      (candidate.pattern === rule.pattern ||
        (rule.effect === 'allow' && subsumes(candidate.pattern, rule.pattern))),
    );
    const inherited = coveringSourceRule
      ? caller.permission_authorities?.find(
          (authority) => authority.pattern === coveringSourceRule.pattern,
        )
      : undefined;
    return {
      pattern: rule.pattern,
      source: inherited?.source ?? 'frozen',
      ...(inherited?.gear ? { gear: inherited.gear } : {}),
      ...(inherited?.source_session_id
        ? { source_session_id: inherited.source_session_id }
        : { source_session_id: caller.source_session_id }),
    };
  });
  const sourceVisibleToolNames = new Set(caller.visible_tool_names);
  const visibleToolNames = deriveAutonomousVisibleToolNames(
    permissionCeiling,
  ).filter((toolName) => sourceVisibleToolNames.has(toolName));
  const toolPolicyRevision = AUTONOMOUS_TOOL_POLICY_REVISION;
  const toolPolicy = {
    visible_tool_names: visibleToolNames,
    tool_policy_revision: toolPolicyRevision,
    capability_digest: capabilityDigestForToolPolicy({
      permission_ceiling: permissionCeiling,
      visible_tool_names: visibleToolNames,
      tool_policy_revision: toolPolicyRevision,
    }),
  };

  const sourceOriginKind = caller.source_origin.kind;
  return {
    origin: {
      kind: 'internal',
      feature: input.reason ?? 'nested_autonomous_helper',
      plugin_id: input.spawnerPlugin,
      source_run_id: caller.source_run_id,
      source_session_id: caller.source_session_id,
      source_origin_kind: sourceOriginKind,
      root_run_id: sourceOriginKind === 'subagent'
        ? caller.source_origin.root_run_id
        : caller.source_run_id,
      supervisor_session_id: sourceOriginKind === 'subagent'
        ? caller.source_origin.parent_session_id
        : caller.source_session_id,
      pool_slot_owner_run_id: caller.pool_slot_owner_run_id,
    },
    permissionCeiling,
    permissionAuthorities,
    toolPolicy,
    budget: { ...caller.budget },
    modelTokenBudgetMode: caller.model_token_budget_mode,
  };
}

function autonomousHandleFromExecution(
  services: HarnessServices,
  handle: AgentExecutionHandle,
  owner: AgentExecutionPluginOwner,
): AutonomousExecutionHandle {
  return {
    run_id: handle.run_id,
    session_id: handle.session_id,
    getStatus: async () => {
      const observation = services.agentExecutions.observePluginRun(
        handle.run_id,
        handle.session_id,
        owner,
      );
      if (!observation) {
        throw new Error(
          `autonomous run not found, expired, or not owned: ${handle.run_id}`,
        );
      }
      return observation;
    },
    wait: async (options = {}) => {
      const completion = await waitForExecutionCompletion(
        handle.completion,
        options.signal,
      );
      return autonomousResultFromCompletion(completion);
    },
    cancel: async (reason): Promise<RunCancelResult> => {
      const result = await services.agentExecutions.cancelPluginRun(
        handle.run_id,
        handle.session_id,
        owner,
        reason ?? 'plugin_cancelled',
      );
      return result.cancelled
        ? { cancelled: true }
        : { cancelled: false, reason: result.reason };
    },
  };
}

function waitForExecutionCompletion(
  completion: Promise<AgentExecutionCompletion>,
  signal?: AbortSignal,
): Promise<AgentExecutionCompletion> {
  if (!signal) return completion;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    void completion.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function autonomousResultFromCompletion(
  completion: AgentExecutionCompletion,
): AutonomousExecutionResult {
  if (
    completion.status === 'completed' &&
    completion.stop_reason !== 'error'
  ) {
    return {
      run_id: completion.run_id,
      session_id: completion.session_id,
      stop_reason: completion.stop_reason,
      ...(completion.final_text !== undefined
        ? { final_text: completion.final_text }
        : {}),
    };
  }
  if (completion.status === 'cancelled') {
    throw new Error(`autonomous run cancelled: ${completion.stop_reason}`);
  }
  const message =
    completion.error?.a5_error?.message ??
    completion.error?.message ??
    completion.final_text ??
    `autonomous run failed: ${completion.stop_reason}`;
  throw new Error(
    completion.stop_reason
      ? `${message} (stop_reason=${completion.stop_reason})`
      : message,
  );
}

function withRequestedExecutionTimeout(
  budget: AgentExecutionBudget,
  executionTimeoutMs?: number,
): AgentExecutionBudget {
  if (executionTimeoutMs === undefined) return budget;
  return {
    ...budget,
    deadline_ms:
      budget.deadline_ms === undefined
        ? executionTimeoutMs
        : Math.min(budget.deadline_ms, executionTimeoutMs),
  };
}

/**
 * Plugin and scheduled executions predate historically had no
 * engine-level hard budget. Keep that compatibility by default while allowing
 * operators to opt into each limit independently.
 */
function resolveLegacyExecutionBudget(
  executionTimeoutMs?: number,
): AgentExecutionBudget {
  const deadline = executionTimeoutMs ??
    envPositiveInt('A5_AGENT_EXECUTION_LEGACY_DEADLINE_MS');
  const modelTokens = envPositiveInt(
    'A5_AGENT_EXECUTION_LEGACY_MAX_MODEL_TOKENS',
  );
  const toolCalls = envPositiveInt(
    'A5_AGENT_EXECUTION_LEGACY_MAX_TOOL_CALLS',
  );
  return {
    ...(deadline !== undefined ? { deadline_ms: deadline } : {}),
    ...(modelTokens !== undefined ? { max_model_tokens: modelTokens } : {}),
    ...(toolCalls !== undefined ? { max_tool_calls: toolCalls } : {}),
  };
}

function shouldAwaitLegacyCompletion(
  input: AutonomousSchedulerInput,
): boolean {
  return isScheduledInput(input) && input.awaitCompletion === true;
}

const NON_WORKSPACE_MUTATING_TOOLS = new Set([
  'read',
  'skill',
  'web_fetch',
  'web_search',
]);

function permissionsMayModifyWorkspace(rules: readonly PermissionRule[]): boolean {
  return rules.some((rule) => {
    if (rule.effect !== 'allow') return false;
    const tool = rule.pattern.slice(0, rule.pattern.indexOf('(') >= 0
      ? rule.pattern.indexOf('(')
      : rule.pattern.length).toLowerCase();
    return !NON_WORKSPACE_MUTATING_TOOLS.has(tool);
  });
}

/** Project the shared execution terminal record onto the plugin-facing shape. */
export function agentExecutionCompletionToAutonomousOutput(
  completion: AgentExecutionCompletion,
): SpawnAutonomousOutput {
  const status = completion.status === 'completed' && completion.stop_reason === 'error'
    ? 'failed'
    : completion.status;
  const error = completion.error?.a5_error ?? (
    status === 'failed' && completion.error
      ? {
          code: A5ErrorCode.HARNESS_INTERNAL,
          source: 'harness' as const,
          retryable: false,
          message: completion.error.message,
        }
      : status === 'failed'
        ? {
            code: A5ErrorCode.HARNESS_INTERNAL,
            source: 'harness' as const,
            retryable: false,
            message:
              completion.final_text
              ?? `autonomous run failed: ${completion.stop_reason}`,
          }
        : undefined
  );
  return {
    sessionId: completion.session_id,
    ...(completion.final_text !== undefined
      ? { finalText: completion.final_text }
      : { finalText: null }),
    status,
    stopReason:
      status === 'completed'
        ? completion.stop_reason
        : status === 'cancelled' || status === 'interrupted'
          ? completion.stop_reason
          : 'error',
    ...(error ? { error } : {}),
  };
}
