import {
  A5ErrorCode,
  computeBackoffDelay,
  runRetryBackoffFromEnv,
  type BackoffParams,
  type LLMMessage,
  type LLMResponse,
  type PermissionRule,
} from '@a5/sdk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { envPositiveInt } from '../../shared/env.js';
import { prefixedId } from '../../shared/ids.js';
import { runTurn } from '../../react/engine.js';
import {
  AGENT_EXECUTION_ABSOLUTE_DEADLINE_INVALID,
  SEMANTIC_BUILD_ADMISSION_OWNER_INVALID,
} from '../../prompts.js';
import {
  aggregateTools,
  collectAutonomousToolRegistry,
  resolveAutonomousToolManifest,
  type AggregateOutput,
} from '../../react/tools/registry.js';
import type { RuntimeIO } from '../../react/runtime-io.js';
import type { ConversationLine, SessionMeta } from '../session/types.js';
import { serializeRunError } from '../run/error.js';
import type { SerializedRunError } from '../run/types.js';
import type { LlmConfig } from '../daemon/config.js';
import {
  prepareDelegatedPermissionSession,
  validateDelegatedPermissionAuthorities,
} from '../permissions/delegation.js';
import type { HarnessServices } from '../services.js';
import { logErrorBestEffort } from '../../react/error/guarded.js';
import { childOf } from '../logging/tracer.js';
import { parsePattern } from '../permissions/matcher.js';
import { subsumes } from '../permissions/subsumption.js';
import {
  AUTONOMOUS_TOOL_POLICY_REVISION,
  deriveAutonomousVisibleToolNames,
} from '../subagent/tool-policy.js';
import { capabilityDigestForToolPolicy } from './capability.js';
import {
  laneForOrigin,
  type AgentExecutionCancelResult,
  type AgentExecutionCaller,
  type AgentExecutionCompletion,
  type AgentExecutionDurability,
  type AgentExecutionHandle,
  type AgentExecutionLane,
  type AgentExecutionPluginObservation,
  type AgentExecutionPluginOwner,
  type AgentExecutionRuntimeSnapshot,
  type AgentExecutionSlotReservation,
  type AgentExecutionSpec,
  type ModelTokenBudgetMode,
} from './types.js';

export const DEFAULT_AGENT_EXECUTION_MAX_CONCURRENT = 20;
export const DEFAULT_AGENT_EXECUTION_AGING_MS = 30_000;
export const DEFAULT_AGENT_EXECUTION_FINALIZATION_MAX_ATTEMPTS = 8;
export const DEFAULT_AGENT_EXECUTION_TERMINAL_RETENTION_MS = 60 * 60_000;

const LANE_WEIGHTS: Record<AgentExecutionLane, number> = {
  interactive_waited: 8,
  interactive_background: 4,
  scheduled: 2,
  internal: 1,
};

type AgentSession = Awaited<ReturnType<HarnessServices['sessions']['create']>>;
type ExecutionState = AgentExecutionRuntimeSnapshot['state'];
type FrozenAgentExecutionSpec = AgentExecutionSpec & Required<Pick<
  AgentExecutionSpec,
  'visible_tool_names' | 'tool_policy_revision' | 'capability_digest'
>>;

interface ExecutionJob {
  spec: FrozenAgentExecutionSpec;
  usageTracker: { model_tokens: number; tool_calls: number };
  aggregateUsageTracker: { model_tokens: number; tool_calls: number };
  durability?: AgentExecutionDurability;
  session: AgentSession | null;
  controller: AbortController;
  state: ExecutionState;
  queueReason?: AgentExecutionRuntimeSnapshot['queue_reason'];
  admittedAt: string;
  startedAt?: string;
  endedAt?: string;
  completion: Promise<AgentExecutionCompletion>;
  resolveCompletion(value: AgentExecutionCompletion): void;
  released: Promise<void>;
  resolveReleased(): void;
  deadlineTimer?: NodeJS.Timeout;
  finalizationIntent?: AgentExecutionCompletion;
  finalizationRunning: boolean;
  finalizationAttempts: number;
  finalizationRetry?: NodeJS.Timeout;
  capabilitiesReleased: boolean;
  executionSlotReleased: boolean;
  terminalCommitStarted: boolean;
  terminalDurabilityCommitted: boolean;
  toolRegistrySnapshot: AggregateOutput;
  terminal?: AgentExecutionCompletion;
  poolSlotLease?: PoolSlotLease;
}

interface PoolSlotLease {
  owner: ExecutionJob;
  activeMembers: number;
  terminalCommitFailures: Set<string>;
  pendingAdmissions: number;
  pendingAdmissionWaiters: Set<() => void>;
  childCompletionWaiters: Set<() => void>;
}

interface TerminalObservationRecord {
  owner: AgentExecutionPluginOwner;
  sessionId: string;
  observation: AgentExecutionPluginObservation;
  expiresAt: number;
}

const runningExecution = new AsyncLocalStorage<ExecutionJob>();

/**
 * Daemon-owned execution core shared by one-shot autonomous origins.
 *
 * Origin owners keep their domain records; this service owns preparation,
 * capacity/fairness, runTurn, cancellation, cleanup, and the
 * released barrier.
 */
export class AgentExecutionService {
  private readonly jobs = new Map<string, ExecutionJob>();
  private readonly terminalObservations = new Map<
    string,
    TerminalObservationRecord
  >();
  private terminalObservationSweep?: NodeJS.Timeout;
  private readonly queued: ExecutionJob[] = [];
  private readonly running = new Set<ExecutionJob>();
  private readonly laneSchedule: AgentExecutionLane[];
  private laneCursor = 0;
  private agedLaneCursor = 0;
  private picksSinceAgingBonus = 0;
  private readonly workspaceCursorByLane = new Map<AgentExecutionLane, number>();
  private readonly trustedCallers = new WeakSet<AgentExecutionCaller>();
  private readonly trustedSlotReservations = new WeakMap<
    AgentExecutionSlotReservation,
    { source: ExecutionJob; lease: PoolSlotLease }
  >();
  private readonly retryBackoff: BackoffParams;
  private accepting = true;

  constructor(private readonly services: HarnessServices) {
    const weights = resolvedLaneWeights();
    this.laneSchedule = (Object.keys(weights) as AgentExecutionLane[])
      .flatMap((lane) => Array.from({ length: weights[lane] }, () => lane));
    this.retryBackoff = runRetryBackoffFromEnv();
  }

  stopAccepting(): void {
    this.accepting = false;
  }

  async submit(
    spec: AgentExecutionSpec,
    durability?: AgentExecutionDurability,
    options: { admissionSignal?: AbortSignal } = {},
  ): Promise<AgentExecutionHandle> {
    try {
      throwIfAborted(options.admissionSignal);
      const frozenSpec = await this.freezeToolPolicy(spec);
      throwIfAborted(options.admissionSignal);
      void this.logEvent(frozenSpec, 'agent_execution.submit');
      return await this.submitImpl(
        frozenSpec,
        durability,
        undefined,
        options.admissionSignal,
      );
    } catch (error) {
      await this.logEvent(spec, 'agent_execution.rejected', {
        stop_reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /** Mint a main-process-only capability for the active execution. */
  resolveCaller(runId: string, sessionId: string): AgentExecutionCaller | null {
    const job = this.jobs.get(runId);
    if (
      !job ||
      job.spec.session_id !== sessionId ||
      job.state !== 'running' ||
      job.controller.signal.aborted
    ) {
      return null;
    }
    const caller: AgentExecutionCaller = {
      source_run_id: job.spec.run_id,
      source_session_id: job.spec.session_id,
      source_origin: structuredClone(job.spec.origin),
      pool_slot_owner_run_id:
        job.poolSlotLease?.owner.spec.run_id ?? job.spec.run_id,
      workspace_id: job.spec.workspace_id,
      permission_ceiling: cloneRules(job.spec.permission_ceiling),
      inherited_permissions: job.spec.inherited_permissions,
      ...(job.spec.permission_authorities
        ? {
            permission_authorities: job.spec.permission_authorities.map(
              (authority) => ({ ...authority }),
            ),
          }
        : {}),
      visible_tool_names: [...job.spec.visible_tool_names],
      tool_policy_revision: job.spec.tool_policy_revision,
      capability_digest: job.spec.capability_digest,
      budget: {
        ...job.spec.budget,
        ...(job.spec.budget.deadline_ms !== undefined
          ? {
              deadline_ms: Math.max(
                1,
                job.spec.budget.deadline_ms -
                  (Date.now() - Date.parse(job.admittedAt)),
              ),
            }
          : {}),
      },
      ...(job.spec.budget.deadline_ms !== undefined
        ? {
            deadline_at_ms:
              Date.parse(job.admittedAt) + job.spec.budget.deadline_ms,
          }
        : {}),
      model_token_budget_mode: job.spec.model_token_budget_mode,
      abort_signal: job.controller.signal,
      ...(job.spec.subagent_delegation
        ? {
            subagent_delegation: {
              permission_ceiling: cloneRules(
                job.spec.subagent_delegation.permission_ceiling,
              ),
            },
          }
        : {}),
    };
    this.trustedCallers.add(caller);
    return caller;
  }

  reserveSharedPoolSlot(
    caller: AgentExecutionCaller,
  ): AgentExecutionSlotReservation {
    const source = this.sourceForTrustedCaller(caller);
    if (
      source.spec.origin.kind !== 'subagent' &&
      source.spec.origin.kind !== 'scheduled' &&
      !(
        source.spec.origin.kind === 'internal' &&
        source.spec.origin.source_origin_kind === undefined &&
        source.spec.subagent_delegation
      )
    ) {
      throw new Error('nested_agent_execution_not_supported');
    }
    const lease = source.poolSlotLease;
    if (!lease) throw new Error('source_agent_execution_has_no_pool_slot');
    lease.activeMembers += 1;
    lease.pendingAdmissions += 1;
    const reservation: AgentExecutionSlotReservation = {
      pool_slot_owner_run_id: lease.owner.spec.run_id,
    };
    this.trustedSlotReservations.set(reservation, { source, lease });
    return reservation;
  }

  releaseSharedPoolSlotReservation(
    reservation: AgentExecutionSlotReservation,
  ): void {
    const held = this.trustedSlotReservations.get(reservation);
    if (!held) return;
    this.trustedSlotReservations.delete(reservation);
    this.settlePendingSharedAdmission(held.lease);
    this.releasePoolSlotLease(held.lease);
  }

  /**
   * Start a trusted helper inline under its source execution. It receives a
   * distinct durable session/run, but does not acquire another shared slot.
 */
  async submitSharingPoolSlot(
    spec: AgentExecutionSpec,
    caller: AgentExecutionCaller,
    reservation: AgentExecutionSlotReservation,
    durability?: AgentExecutionDurability,
    options: { admissionSignal?: AbortSignal } = {},
  ): Promise<AgentExecutionHandle> {
    const held = this.trustedSlotReservations.get(reservation);
    let lease = held?.lease;
    try {
      if (!held) throw new Error('invalid_agent_execution_slot_reservation');
      throwIfAborted(options.admissionSignal);
      const frozenSpec = await this.freezeToolPolicy(spec);
      throwIfAborted(options.admissionSignal);
      void this.logEvent(frozenSpec, 'agent_execution.submit');
      const source = this.validateSharedSlotCaller(
        frozenSpec,
        caller,
        held.source,
      );
      if (source !== held.source) {
        throw new Error('agent_execution_slot_reservation_source_mismatch');
      }
      const boundedSpec = this.boundNestedDeadline(frozenSpec, source);
      this.validateSharedSlotCaller(boundedSpec, caller, source);
      const handle = await this.submitImpl(
        boundedSpec,
        durability,
        {
          aggregateUsageTracker: source.aggregateUsageTracker,
          poolSlotLease: held.lease,
        },
        options.admissionSignal,
      );
      this.trustedSlotReservations.delete(reservation);
      this.settlePendingSharedAdmission(held.lease);
      lease = undefined;
      return handle;
    } catch (error) {
      if (lease) {
        this.trustedSlotReservations.delete(reservation);
        this.settlePendingSharedAdmission(lease);
        this.releasePoolSlotLease(lease);
        lease = undefined;
      }
      await this.logEvent(spec, 'agent_execution.rejected', {
        stop_reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async submitImpl(
    spec: FrozenAgentExecutionSpec,
    durability?: AgentExecutionDurability,
    sharedSlot?: {
      aggregateUsageTracker: { model_tokens: number; tool_calls: number };
      poolSlotLease: PoolSlotLease;
    },
    admissionSignal?: AbortSignal,
  ): Promise<AgentExecutionHandle> {
    throwIfAborted(admissionSignal);
    this.assertSpec(spec);
    const absoluteDeadline = spec.execution_deadline_at === undefined
      ? undefined : Date.parse(spec.execution_deadline_at);
    if (absoluteDeadline !== undefined && absoluteDeadline <= Date.now()) {
      throw new Error('deadline_exceeded');
    }
    if (!this.accepting) throw new Error('daemon_shutting_down');
    if (this.jobs.has(spec.run_id)) throw new Error(`duplicate execution run id: ${spec.run_id}`);
    if (runningExecution.getStore() && !sharedSlot) {
      throw new Error('nested_agent_execution_not_supported');
    }
    const llmConfig = this.services.config?.llm;
    if (!llmConfig) throw new Error('no_llm_config');
    const toolRegistrySnapshot = await aggregateTools({
      pluginHost:
        typeof this.services.pluginHostFor === 'function'
          ? this.services.pluginHostFor(spec.workspace_id)
          : null,
      mcpRuntime:
        typeof this.services.mcpFor === 'function'
          ? this.services.mcpFor(spec.workspace_id)
          : null,
      sessionKind: 'autonomous',
      visibleToolNames: spec.visible_tool_names,
      ...(spec.tool_profile ? { toolProfile: spec.tool_profile } : {}),
      ...(spec.subagent_delegation
        ? { allowSubagentDelegation: true }
        : {}),
    });
    throwIfAborted(admissionSignal);
    const admission = await this.services.runs.beginExternalAdmission({
      workspace_id: spec.workspace_id,
      session_id: spec.session_id,
      ...(spec.origin.kind === 'subagent'
        ? { supervisor_session_id: spec.origin.parent_session_id }
        : spec.origin.kind === 'internal' && spec.origin.supervisor_session_id
          ? { supervisor_session_id: spec.origin.supervisor_session_id }
          : {}),
      kind: 'autonomous',
    });
    let admittedAt: string | undefined;
    let durableAdmission = false;
    let session: AgentSession | null = null;
    let preparationDeadlineTimer: NodeJS.Timeout | undefined;
    const preparationDeadline = new AbortController();
    const pluginHandleAdmission =
      spec.plugin_owner !== undefined && durability === undefined;
    try {
      throwIfAborted(admission.signal);
      throwIfAborted(admissionSignal);
      await durability?.commitAdmission();
      durableAdmission = durability !== undefined;
      if (!pluginHandleAdmission) admittedAt = new Date().toISOString();
      const relativePreparationTimeout = !pluginHandleAdmission
        ? spec.budget.deadline_ms : undefined;
      const preparationTimeout = absoluteDeadline === undefined
        ? relativePreparationTimeout
        : Math.min(absoluteDeadline - Date.now(), relativePreparationTimeout ?? Infinity);
      if (preparationTimeout !== undefined) {
        if (preparationTimeout <= 0) throw new Error('deadline_exceeded');
        preparationDeadlineTimer = setTimeout(() => {
          preparationDeadline.abort('deadline_exceeded');
        }, preparationTimeout);
        preparationDeadlineTimer.unref?.();
      }
      const preparationSignal = AbortSignal.any([
        admission.signal,
        preparationDeadline.signal,
        ...(admissionSignal ? [admissionSignal] : []),
        ...(spec.parent_abort_signal ? [spec.parent_abort_signal] : []),
      ]);
      throwIfAborted(preparationSignal);
      session = await this.prepareSession(spec, preparationSignal, llmConfig);
      throwIfAborted(preparationSignal);
      if (absoluteDeadline !== undefined && absoluteDeadline <= Date.now()) {
        throw new Error('deadline_exceeded');
      }
      if (pluginHandleAdmission) admittedAt = new Date().toISOString();
      if (absoluteDeadline !== undefined) {
        spec = {
          ...spec,
          budget: {
            ...spec.budget,
            deadline_ms: Math.min(
              spec.budget.deadline_ms ?? Infinity,
              absoluteDeadline - Date.parse(admittedAt!),
            ),
          },
        };
      }
      if (spec.semantic_build_generation_id !== undefined) {
        // No await between this binding and registry admission/queueing. SQL
        // rejects unowned candidates throughout asynchronous preparation.
        this.services.aciFor(spec.workspace_id).semanticBuild.bindAgent(
          spec.semantic_build_generation_id,
          spec.run_id,
        );
      }
    } catch (error) {
      if (preparationDeadlineTimer) clearTimeout(preparationDeadlineTimer);
      const workspace = await this.services.workspaces.findById(spec.workspace_id);
      if (workspace) {
        if (session) {
          await this.clearPermissions(spec.workspace_id, spec.session_id);
        }
        const rolledBack = await admission.rollback((permit) =>
          spec.resume_existing_session
            ? Promise.resolve()
            : this.services.sessions.rollbackExternalPreparation(
                workspace.root,
                spec.workspace_id,
                'autonomous',
                spec.session_id,
                permit,
              ),
        ).catch(() => false);
        if (rolledBack) admission.release();
      } else {
        admission.release();
      }
      if (!durableAdmission) throw error;

      const terminalAt = admittedAt ?? new Date().toISOString();
      const cancellationReason = preparationDeadline.signal.aborted
        ? 'deadline_exceeded'
        : admissionSignal?.aborted
          ? abortReason(admissionSignal)
          : spec.parent_abort_signal?.aborted
            ? 'parent_run_cancelled'
            : admission.signal.aborted
              ? abortReason(admission.signal)
              : null;
      const completion = cancellationReason
        ? cancelledCompletion(spec, terminalAt, cancellationReason)
        : failedPreparationCompletion(spec, terminalAt, error);
      const job = this.createJob(
        spec,
        session,
        durability,
        terminalAt,
        toolRegistrySnapshot,
        sharedSlot?.aggregateUsageTracker,
        sharedSlot?.poolSlotLease,
      );
      this.jobs.set(spec.run_id, job);
      await this.finalize(job, completion);
      return handleFor(job);
    }
    if (preparationDeadlineTimer) clearTimeout(preparationDeadlineTimer);

    const job = this.createJob(
      spec,
      session,
      durability,
      admittedAt!,
      toolRegistrySnapshot,
      sharedSlot?.aggregateUsageTracker,
      sharedSlot?.poolSlotLease,
    );
    this.jobs.set(spec.run_id, job);
    const committed = admission.commit({
      run_id: spec.run_id,
      ...(spec.origin.kind === 'scheduled'
        ? { external_run_id: spec.origin.external_run_id }
        : {}),
      state: sharedSlot ? 'running' : 'queued',
      cancel: (reason) => {
        this.detach(spec, 'cancel', () => this.cancel(spec.run_id, reason));
      },
      released: job.released,
    });
    if (!committed.ok) {
      const workspace = await this.services.workspaces.findById(spec.workspace_id);
      if (workspace) {
        await this.clearPermissions(spec.workspace_id, spec.session_id);
        const rolledBack = await admission.rollback((permit) =>
          spec.resume_existing_session
            ? Promise.resolve()
            : this.services.sessions.rollbackExternalPreparation(
                workspace.root,
                spec.workspace_id,
                'autonomous',
                spec.session_id,
                permit,
              ),
        ).catch(() => false);
        if (rolledBack) admission.release();
      } else {
        admission.release();
      }
      const completion = cancelledCompletion(
        spec,
        admittedAt!,
        `admission_${committed.reason}`,
      );
      await this.finalize(job, completion);
      if (!durability) {
        this.terminalObservations.delete(spec.run_id);
        this.scheduleTerminalObservationSweep();
        throw new Error(`agent execution admission rejected: ${committed.reason}`);
      }
      return handleFor(job);
    }

    void this.logEvent(spec, 'agent_execution.accepted');

    // From this point the registry run, not the admission lease, owns drain.
    if (spec.parent_abort_signal) {
      const abortFromParent = (): void => {
        this.detach(spec, 'parent_cancel', () =>
          this.cancel(spec.run_id, 'parent_run_cancelled'));
      };
      if (spec.parent_abort_signal.aborted) abortFromParent();
      else spec.parent_abort_signal.addEventListener('abort', abortFromParent, { once: true });
    }
    if (spec.budget.deadline_ms !== undefined) {
      const remainingMs = spec.budget.deadline_ms - (Date.now() - Date.parse(admittedAt!));
      if (remainingMs <= 0) {
        await this.cancel(spec.run_id, 'deadline_exceeded');
        return handleFor(job);
      }
      job.deadlineTimer = setTimeout(() => {
        this.detach(spec, 'deadline_cancel', () =>
          this.cancel(spec.run_id, 'deadline_exceeded'));
      }, remainingMs);
      job.deadlineTimer.unref?.();
    }
    if (sharedSlot) {
      job.state = 'running';
      job.startedAt = new Date().toISOString();
      void this.logEvent(job.spec, 'agent_execution.started', {
        pool_slot_owner_run_id: sharedSlot.poolSlotLease.owner.spec.run_id,
        source_run_id:
          spec.origin.kind === 'internal'
            ? spec.origin.source_run_id
            : undefined,
      });
      this.startDetached(job);
      return handleFor(job);
    }
    this.queued.push(job);
    try {
      await this.publishRuntime(job, 'queued', 'capacity');
    } catch (error) {
      this.takeQueued(job);
      await this.finalize(job, failedPreparationCompletion(spec, admittedAt!, error));
      throw error;
    }
    this.drain();
    return handleFor(job);
  }

  /** Shared admission resolver used by sub-agent preview and every execution origin. */
  async resolveToolRegistrySnapshot(
    workspaceId: string,
  ): Promise<ReadonlySet<string>> {
    const resolve = (mcpRuntime: ReturnType<HarnessServices['mcpFor']>) =>
      collectAutonomousToolRegistry({
        pluginHost:
          typeof this.services.pluginHostFor === 'function'
            ? this.services.pluginHostFor(workspaceId)
            : null,
        ...(mcpRuntime ? { mcpRuntime } : {}),
      });
    if (typeof this.services.withMcpForToolManifest === 'function') {
      return this.services.withMcpForToolManifest(workspaceId, resolve);
    }
    return resolve(
      typeof this.services.mcpFor === 'function'
        ? this.services.mcpFor(workspaceId)
        : null,
    );
  }

  async resolveToolManifest(
    workspaceId: string,
    permissionCeiling: readonly PermissionRule[],
    frozenVisibleToolNames?: readonly string[],
    registeredToolNames?: ReadonlySet<string>,
    allowSubagentDelegation = false,
  ): Promise<string[]> {
    if (
      frozenVisibleToolNames === undefined &&
      deriveAutonomousVisibleToolNames(permissionCeiling, {
        ...(allowSubagentDelegation
          ? { allowSubagentDelegation: true }
          : {}),
      }).length === 0
    ) {
      return [];
    }
    const snapshot = registeredToolNames ??
      await this.resolveToolRegistrySnapshot(workspaceId);
    return resolveAutonomousToolManifest({
      permissionCeiling,
      pluginHost: null,
      registeredToolNames: snapshot,
      ...(frozenVisibleToolNames
        ? { frozenVisibleToolNames }
        : {}),
      ...(allowSubagentDelegation
        ? { allowSubagentDelegation: true }
        : {}),
    });
  }

  /** Runtime restoration is fail-soft when a previously frozen tool vanished. */
  async resolveRuntimeToolManifest(
    workspaceId: string,
    permissionCeiling: readonly PermissionRule[],
    frozenVisibleToolNames?: readonly string[],
    allowSubagentDelegation = false,
  ): Promise<string[]> {
    const registeredToolNames = await this.resolveToolRegistrySnapshot(workspaceId);
    return resolveAutonomousToolManifest({
      permissionCeiling,
      pluginHost: null,
      registeredToolNames,
      ...(frozenVisibleToolNames
        ? { frozenVisibleToolNames }
        : {}),
      allowUnavailableFrozenToolNames: true,
      ...(allowSubagentDelegation
        ? { allowSubagentDelegation: true }
        : {}),
    });
  }

  private async freezeToolPolicy(
    spec: AgentExecutionSpec,
  ): Promise<FrozenAgentExecutionSpec> {
    const suppliedManifestFields = [
      spec.visible_tool_names !== undefined,
      spec.tool_policy_revision !== undefined,
      spec.capability_digest !== undefined,
    ];
    if (
      suppliedManifestFields.some(Boolean) &&
      !suppliedManifestFields.every(Boolean)
    ) {
      throw new Error('autonomous tool manifest fields must be supplied together');
    }
    if (
      spec.tool_policy_revision !== undefined &&
      (!Number.isInteger(spec.tool_policy_revision) ||
        spec.tool_policy_revision < 1 ||
        spec.tool_policy_revision > AUTONOMOUS_TOOL_POLICY_REVISION)
    ) {
      throw new Error('unsupported autonomous tool policy revision');
    }
    const profileToolNames = spec.tool_profile
      ? [...new Set(spec.tool_profile.bindings.map((binding) => binding.name))]
          .sort()
      : undefined;
    const visibleToolNames = await this.resolveToolManifest(
      spec.workspace_id,
      spec.permission_ceiling,
      spec.visible_tool_names,
      profileToolNames ? new Set(profileToolNames) : undefined,
      spec.subagent_delegation !== undefined,
    );
    const toolPolicyRevision =
      spec.tool_policy_revision ?? AUTONOMOUS_TOOL_POLICY_REVISION;
    const capabilityDigest = capabilityDigestForToolPolicy({
      permission_ceiling: spec.permission_ceiling,
      visible_tool_names: visibleToolNames,
      tool_policy_revision: toolPolicyRevision,
    });
    if (
      spec.capability_digest !== undefined &&
      spec.capability_digest !== capabilityDigest
    ) {
      throw new Error('autonomous capability digest does not match tool policy');
    }
    return {
      ...spec,
      ...(spec.plugin_owner
        ? { plugin_owner: { ...spec.plugin_owner } }
        : {}),
      permission_ceiling: cloneRules(spec.permission_ceiling),
      ...(spec.permission_authorities
        ? {
            permission_authorities: spec.permission_authorities.map(
              (authority) => ({ ...authority }),
            ),
          }
        : {}),
      visible_tool_names: visibleToolNames,
      tool_policy_revision: toolPolicyRevision,
      capability_digest: capabilityDigest,
    };
  }

  async cancel(runId: string, reason: string): Promise<AgentExecutionCancelResult> {
    const job = this.jobs.get(runId);
    if (!job) return { cancelled: false, run_id: runId, reason: 'not_found' };
    const pluginDeadlineCanStillWin =
      reason === 'deadline_exceeded' &&
      job.spec.plugin_owner !== undefined &&
      !job.terminalCommitStarted &&
      !job.terminalDurabilityCommitted &&
      !isTerminal(job.state);
    if (
      !pluginDeadlineCanStillWin &&
      (isTerminal(job.state) ||
        job.terminalCommitStarted ||
        job.terminalDurabilityCommitted ||
        (job.finalizationIntent !== undefined &&
          job.finalizationIntent.status !== 'completed'))
    ) {
      return { cancelled: false, run_id: runId, reason: 'already_terminal' };
    }
    if (job.state === 'queued' || job.state === 'admitting') {
      const index = this.queued.indexOf(job);
      if (index >= 0) this.queued.splice(index, 1);
      const completion = cancelledCompletion(
        job.spec,
        job.admittedAt,
        reason,
      );
      // cancel() acknowledges the request; cleanup and terminal publication
      // remain Core-owned and observable through the handle.
      this.detach(job.spec, 'cancel_finalize', () =>
        this.finalize(job, completion));
    } else {
      job.controller.abort(reason);
    }
    return { cancelled: true, run_id: runId };
  }

  observePluginRun(
    runId: string,
    sessionId: string,
    owner: AgentExecutionPluginOwner,
  ): AgentExecutionPluginObservation | null {
    this.pruneTerminalObservations();
    const terminal = this.terminalObservations.get(runId);
    if (terminal) {
      if (
        terminal.sessionId !== sessionId ||
        !ownersEqual(terminal.owner, owner)
      ) return null;
      return structuredClone(terminal.observation);
    }
    const job = this.jobs.get(runId);
    if (
      !job ||
      job.spec.session_id !== sessionId ||
      !jobOwnedBy(job, owner)
    ) return null;
    if (isTerminal(job.state)) {
      // Terminal is not observable until the released barrier publishes the
      // lightweight retained observation.
      return { state: 'finalizing' };
    }
    if (job.state === 'admitting' || job.state === 'queued') {
      return { state: 'queued' };
    }
    if (job.state === 'running') return { state: 'running' };
    return { state: 'finalizing' };
  }

  async cancelPluginRun(
    runId: string,
    sessionId: string,
    owner: AgentExecutionPluginOwner,
    reason: string,
  ): Promise<AgentExecutionCancelResult> {
    this.pruneTerminalObservations();
    const terminal = this.terminalObservations.get(runId);
    if (terminal) {
      if (
        terminal.sessionId !== sessionId ||
        !ownersEqual(terminal.owner, owner)
      ) {
        return { cancelled: false, run_id: runId, reason: 'not_found' };
      }
      return { cancelled: false, run_id: runId, reason: 'already_terminal' };
    }
    const job = this.jobs.get(runId);
    if (
      !job ||
      job.spec.session_id !== sessionId ||
      !jobOwnedBy(job, owner)
    ) {
      return { cancelled: false, run_id: runId, reason: 'not_found' };
    }
    return this.cancel(runId, reason);
  }

  /** A serial plugin workflow must settle its previous executions before restarting. */
  async settlePluginExecutions(pluginId: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const jobs = [...this.jobs.values()].filter((job) =>
      job.spec.plugin_owner?.plugin_id === pluginId && !job.terminal,
    );
    if (jobs.length === 0) return true;
    let onAbort!: () => void;
    const aborted = new Promise<boolean>((resolve) => {
      onAbort = () => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.all(jobs.map((job) => this.cancel(job.spec.run_id, 'plugin_workflow_recovery')));
      return await Promise.race([
        Promise.all(jobs.map((job) => job.released)).then(() => true),
        aborted,
      ]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  inspect(runId: string): AgentExecutionRuntimeSnapshot | null {
    const job = this.jobs.get(runId);
    if (!job) return null;
    return {
      run_id: job.spec.run_id,
      session_id: job.spec.session_id,
      workspace_id: job.spec.workspace_id,
      origin: structuredClone(job.spec.origin),
      lane: job.spec.lane,
      state: job.state,
      ...(job.queueReason ? { queue_reason: job.queueReason } : {}),
      admitted_at: job.admittedAt,
      ...(job.startedAt ? { started_at: job.startedAt } : {}),
      ...(job.endedAt ? { ended_at: job.endedAt } : {}),
    };
  }

  listRunning(workspaceId: string): Array<{
    session_id: string;
    reason?: string;
    first_user_text?: string;
  }> {
    return [...this.running]
      .filter(
        (job) =>
          job.state === 'running' && job.spec.workspace_id === workspaceId,
      )
      .map((job) => ({
        session_id: job.spec.session_id,
        reason: originLabel(job.spec),
        ...(firstUserText(job.spec.initial_messages)
          ? { first_user_text: firstUserText(job.spec.initial_messages) }
          : {}),
      }));
  }

  private assertSpec(spec: AgentExecutionSpec): void {
    if (spec.semantic_build_generation_id !== undefined && (
      typeof spec.semantic_build_generation_id !== 'string' ||
      spec.semantic_build_generation_id.length === 0 ||
      spec.origin.kind !== 'internal' || spec.origin.source_origin_kind !== undefined ||
      spec.origin.plugin_id !== 'autodream' || spec.plugin_owner?.plugin_id !== 'autodream'
    )) {
      throw new Error(SEMANTIC_BUILD_ADMISSION_OWNER_INVALID);
    }
    if (spec.execution_deadline_at !== undefined && (
      typeof spec.execution_deadline_at !== 'string' ||
      !Number.isFinite(Date.parse(spec.execution_deadline_at)) ||
      Date.parse(spec.execution_deadline_at) - Date.now() > 2_147_000_000
    )) {
      throw new Error(AGENT_EXECUTION_ABSOLUTE_DEADLINE_INVALID);
    }
    if (spec.lane !== laneForOrigin(spec.origin)) {
      throw new Error('agent execution lane does not match origin');
    }
    if (!spec.run_id || !spec.session_id || !spec.workspace_id) {
      throw new Error('agent execution identity is incomplete');
    }
    if (
      spec.resume_existing_session &&
      (spec.origin.kind !== 'internal' || !spec.plugin_owner)
    ) {
      throw new Error('only a plugin-owned internal execution may resume a session');
    }
    if (
      spec.plugin_owner &&
      (spec.plugin_owner.workspace_id !== spec.workspace_id ||
        !spec.plugin_owner.plugin_id)
    ) {
      throw new Error('agent execution plugin owner is invalid');
    }
    const display = spec.initial_message_display;
    if (
      display &&
      (!Number.isInteger(display.message_index) ||
        display.message_index < 0 ||
        display.message_index >= spec.initial_messages.length ||
        spec.initial_messages[display.message_index]?.role !== 'user')
    ) {
      throw new Error('agent execution initial message display must target a user seed');
    }
    for (const [name, value] of [
      ['deadline', spec.budget.deadline_ms],
      ['tool-call', spec.budget.max_tool_calls],
    ] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
        throw new Error(`agent execution ${name} budget must be positive when configured`);
      }
    }
    if (
      (spec.origin.kind === 'subagent' ||
        (spec.origin.kind === 'internal' &&
          spec.origin.source_origin_kind === 'subagent')) &&
      (spec.budget.deadline_ms === undefined ||
        spec.budget.max_tool_calls === undefined)
    ) {
      throw new Error('delegated execution requires deadline and tool-call budgets');
    }
    if (
      spec.origin.kind === 'internal' &&
      spec.origin.source_origin_kind !== undefined &&
      (!spec.origin.source_run_id ||
        !spec.origin.source_session_id ||
        !spec.origin.root_run_id ||
        !spec.origin.supervisor_session_id ||
        !spec.origin.pool_slot_owner_run_id)
    ) {
      throw new Error('nested autonomous provenance is incomplete');
    }
    if (
      spec.budget.max_model_tokens !== undefined &&
      (!Number.isFinite(spec.budget.max_model_tokens) || spec.budget.max_model_tokens <= 0)
    ) {
      throw new Error('agent execution model-token budget must be positive when configured');
    }
    if (!isModelTokenBudgetMode(spec.model_token_budget_mode)) {
      throw new Error('agent execution model-token budget mode is invalid');
    }
    if (spec.permission_authorities !== undefined) {
      validateDelegatedPermissionAuthorities(
        spec.permission_ceiling,
        spec.permission_authorities,
      );
    }
    if (spec.subagent_delegation) {
      if (
        spec.origin.kind !== 'internal' ||
        spec.origin.source_origin_kind !== undefined
      ) {
        throw new Error('sub-agent delegation requires an internal autonomous root');
      }
      for (const rule of spec.subagent_delegation.permission_ceiling) {
        if (
          rule.effect !== 'allow' ||
          !spec.permission_ceiling.some(
            (outer) =>
              outer.effect === 'allow' && subsumes(outer.pattern, rule.pattern),
          )
        ) {
          throw new Error('sub-agent delegation ceiling exceeds root permission ceiling');
        }
      }
    }
  }

  private async prepareSession(
    spec: FrozenAgentExecutionSpec,
    admissionSignal: AbortSignal,
    llmConfig: LlmConfig,
  ): Promise<AgentSession> {
    const model = llmConfig.model;
    const spawner: NonNullable<SessionMeta['spawner']> =
      spec.origin.kind === 'subagent'
        ? {
            kind: 'subagent',
            parent_run_id: spec.origin.parent_run_id,
            parent_session_id: spec.origin.parent_session_id,
            root_run_id: spec.origin.root_run_id,
            spawn_tool_call_id: spec.origin.spawn_tool_call_id,
            mode: spec.origin.mode,
            reason: 'subagent-execution',
          }
        : spec.origin.kind === 'scheduled'
          ? {
              kind: 'scheduled_task',
              task_scope: spec.origin.task_scope,
              task_owner: 'user',
              task_id: spec.origin.task_id,
              task_revision: spec.origin.task_revision,
              run_id: spec.origin.external_run_id,
              execution_workspace_id: spec.workspace_id,
              reason: 'scheduled-agent-task',
            }
          : {
              kind: 'plugin',
              plugin: spec.origin.plugin_id ?? '__harness__',
              reason: spec.origin.feature,
              ...(spec.origin.source_run_id
                ? { source_run_id: spec.origin.source_run_id }
                : {}),
              ...(spec.origin.source_session_id
                ? { source_session_id: spec.origin.source_session_id }
                : {}),
              ...(spec.origin.source_origin_kind
                ? { source_origin_kind: spec.origin.source_origin_kind }
                : {}),
              ...(spec.origin.root_run_id
                ? { root_run_id: spec.origin.root_run_id }
                : {}),
              ...(spec.origin.supervisor_session_id
                ? { supervisor_session_id: spec.origin.supervisor_session_id }
                : {}),
              ...(spec.origin.pool_slot_owner_run_id
                ? { pool_slot_owner_run_id: spec.origin.pool_slot_owner_run_id }
                : {}),
            };
    throwIfAborted(admissionSignal);
    const session = spec.resume_existing_session
      ? await this.services.sessions.load(
          spec.workspace_id,
          'autonomous',
          spec.session_id,
        )
      : await this.services.sessions.create({
          id: spec.session_id,
          workspace_id: spec.workspace_id,
          type: 'autonomous',
          model,
          spawner,
          autonomous_permission_ceiling: cloneRules(spec.permission_ceiling),
          autonomous_inherited_permissions: spec.inherited_permissions,
          autonomous_visible_tool_names: [...spec.visible_tool_names],
          autonomous_tool_policy_revision: spec.tool_policy_revision,
          autonomous_capability_digest: spec.capability_digest,
          ...(spec.subagent_delegation
            ? {
                subagent_delegation: {
                  permission_ceiling: cloneRules(
                    spec.subagent_delegation.permission_ceiling,
                  ),
                },
              }
            : {}),
          ...(spec.origin.kind === 'scheduled'
            ? { scheduled_run_id: spec.origin.external_run_id }
            : {}),
          system_prompt_snapshot: structuredClone(spec.system_context),
        });
    if (spec.resume_existing_session) {
      if (
        session.meta.spawner?.kind !== 'plugin' ||
        session.meta.spawner.plugin !== spec.plugin_owner?.plugin_id ||
        session.meta.autonomous_capability_digest !== spec.capability_digest
      ) {
        throw new Error('resumed autonomous session capability or owner mismatch');
      }
    }
    const display = spec.initial_message_display;
    for (const [messageIndex, message] of spec.initial_messages.entries()) {
      throwIfAborted(admissionSignal);
      const line: ConversationLine = {
        role: message.role,
        content: message.content as ConversationLine['content'],
        turn_id: prefixedId('seed'),
        written_at: new Date().toISOString(),
        ...(display && messageIndex < display.message_index
          ? { display: { hidden: true } }
          : display && messageIndex === display.message_index
            ? { display: { text: display.text } }
            : {}),
      };
      await session.appendMessage(line);
    }
    if (spec.title) {
      session.meta.title = spec.title;
      await session.saveMeta();
    }
    const manager = await this.services.permissionManagerFor(spec.workspace_id);
    await prepareDelegatedPermissionSession({
      manager,
      executionSessionId: spec.session_id,
      ceiling: spec.permission_ceiling,
      ...(spec.permission_authorities
        ? { authorities: spec.permission_authorities }
        : {}),
      assertActive: () => throwIfAborted(admissionSignal),
    });
    return session;
  }

  private createJob(
    spec: FrozenAgentExecutionSpec,
    session: AgentSession | null,
    durability: AgentExecutionDurability | undefined,
    admittedAt: string,
    toolRegistrySnapshot: AggregateOutput,
    aggregateUsageTracker?: { model_tokens: number; tool_calls: number },
    poolSlotLease?: PoolSlotLease,
  ): ExecutionJob {
    let resolveCompletion!: (value: AgentExecutionCompletion) => void;
    let resolveReleased!: () => void;
    const completion = new Promise<AgentExecutionCompletion>((resolve) => {
      resolveCompletion = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    const usageTracker = { model_tokens: 0, tool_calls: 0 };
    return {
      spec,
      usageTracker,
      aggregateUsageTracker: aggregateUsageTracker ?? usageTracker,
      ...(poolSlotLease ? { poolSlotLease } : {}),
      ...(durability ? { durability } : {}),
      session,
      controller: new AbortController(),
      state: 'queued',
      admittedAt,
      completion,
      resolveCompletion,
      released,
      resolveReleased,
      finalizationRunning: false,
      finalizationAttempts: 0,
      capabilitiesReleased: false,
      executionSlotReleased: false,
      terminalCommitStarted: false,
      terminalDurabilityCommitted: false,
      toolRegistrySnapshot,
    };
  }

  private drain(): void {
    while (this.running.size < this.maxConcurrent) {
      const job = this.pickRunnable();
      if (!job) break;
      job.poolSlotLease ??= {
        owner: job,
        activeMembers: 1,
        terminalCommitFailures: new Set(),
        pendingAdmissions: 0,
        pendingAdmissionWaiters: new Set(),
        childCompletionWaiters: new Set(),
      };
      this.running.add(job);
      job.state = 'running';
      job.startedAt = new Date().toISOString();
      const queueWaitMs = Math.max(0, Date.now() - Date.parse(job.admittedAt));
      void this.logEvent(job.spec, 'agent_execution.queue_wait_ms', {
        queue_wait_ms: queueWaitMs,
        ...(job.queueReason ? { queue_reason: job.queueReason } : {}),
      });
      void this.logEvent(job.spec, 'agent_execution.started');
      this.startDetached(job);
    }
    const reason = this.running.size >= this.maxConcurrent
      ? 'capacity' as const
      : 'lane_fairness' as const;
    for (const job of this.queued) {
      this.publishRuntimeDetached(job, 'queued', reason);
    }
  }

  private pickRunnable(): ExecutionJob | null {
    if (this.queued.length === 0) return null;

    // Aging adds one bounded bonus after a complete weighted cycle. It never
    // bypasses the lane hierarchy or the selected lane's workspace RR.
    if (this.picksSinceAgingBonus >= this.laneSchedule.length) {
      const agedLane = this.nextAgedLane(Date.now());
      if (agedLane) {
        const aged = this.takeFromLane(agedLane);
        if (aged) {
          this.picksSinceAgingBonus = 0;
          return aged;
        }
      }
    }

    for (let step = 0; step < this.laneSchedule.length; step += 1) {
      const lane = this.laneSchedule[this.laneCursor % this.laneSchedule.length]!;
      this.laneCursor += 1;
      const chosen = this.takeFromLane(lane);
      if (!chosen) continue;
      this.picksSinceAgingBonus += 1;
      return chosen;
    }
    return null;
  }

  private nextAgedLane(now: number): AgentExecutionLane | null {
    const lanes = Object.keys(LANE_WEIGHTS) as AgentExecutionLane[];
    const agedLanes = new Set<AgentExecutionLane>();
    for (const job of this.queued) {
      if (now - Date.parse(job.admittedAt) >= this.agingMs) {
        agedLanes.add(job.spec.lane);
      }
    }
    for (let step = 0; step < lanes.length; step += 1) {
      const index = (this.agedLaneCursor + step) % lanes.length;
      const lane = lanes[index]!;
      if (!agedLanes.has(lane)) continue;
      this.agedLaneCursor = index + 1;
      return lane;
    }
    return null;
  }

  private takeFromLane(lane: AgentExecutionLane): ExecutionJob | null {
    const workspaces: string[] = [];
    const seen = new Set<string>();
    for (const job of this.queued) {
      if (job.spec.lane !== lane || seen.has(job.spec.workspace_id)) continue;
      seen.add(job.spec.workspace_id);
      workspaces.push(job.spec.workspace_id);
    }
    if (workspaces.length === 0) return null;
    const cursor = this.workspaceCursorByLane.get(lane) ?? 0;
    const workspace = workspaces[cursor % workspaces.length]!;
    this.workspaceCursorByLane.set(lane, cursor + 1);
    const chosen = this.queued.find(
      (job) =>
        job.spec.lane === lane && job.spec.workspace_id === workspace,
    );
    return chosen ? this.takeQueued(chosen) : null;
  }

  private takeQueued(job: ExecutionJob): ExecutionJob {
    const index = this.queued.indexOf(job);
    if (index >= 0) this.queued.splice(index, 1);
    return job;
  }

  private async run(job: ExecutionJob): Promise<void> {
    try {
      if (!job.session) throw new Error('agent execution session was not prepared');
      const session = job.session;
      const io = this.runtimeIO(job);
      if (job.controller.signal.aborted) {
        throw abortError(job.controller.signal.reason);
      }
      let out;
      while (true) {
        const completionTrace = this.services.steeringQueue
          .peekFor(job.spec.session_id)
          .find((item) => item.source === 'subagent_completion')
          ?.causal_trace;
        out = await runningExecution.run(job, () =>
          runTurn({
            session,
            services: this.services,
            userInput: null,
            io,
            runId: job.spec.run_id,
            executionBudget: job.spec.budget,
            executionBudgetMode: job.spec.model_token_budget_mode,
            executionUsage: job.usageTracker,
            executionAggregateUsage: job.aggregateUsageTracker,
            toolRegistrySnapshot: job.toolRegistrySnapshot,
            ...(job.spec.tool_profile
              ? { toolProfile: job.spec.tool_profile }
              : {}),
            ...(completionTrace
              ? {
                  traceContext: childOf(completionTrace, {
                    workspace_id: job.spec.workspace_id,
                    session_id: job.spec.session_id,
                  }),
                }
              : {}),
            ...(job.spec.prompt_cache_message_breakpoint_index !== undefined
              ? {
                  promptCacheMessageBreakpointIndex:
                    job.spec.prompt_cache_message_breakpoint_index,
                }
              : {}),
          }),
        );
        if (job.controller.signal.aborted || out.stopReason === 'cancelled') break;
        if (job.spec.subagent_delegation) {
          // A maintenance root owns the shared slot. Let accepted background
          // children finish so their durable completion is available before
          // deciding whether the root really reached terminal.
          await this.waitForSharedPoolChildren(job, true);
        }
        const hasBackgroundCompletion =
          job.spec.subagent_delegation !== undefined &&
          this.services.steeringQueue.hasSource(
            job.spec.session_id,
            'subagent_completion',
          );
        if (
          hasBackgroundCompletion &&
          (out.stopReason === 'end_turn' ||
            out.stopReason === 'stop_sequence' ||
            out.stopReason === 'tool_use')
        ) continue;
        break;
      }
      if (job.controller.signal.aborted || out.stopReason === 'cancelled') {
        await this.finalize(
          job,
          cancelledCompletion(
            job.spec,
            job.admittedAt,
            abortReason(job.controller.signal),
            job.startedAt,
            await usageFor(job),
          ),
        );
        return;
      }
      if (out.stopReason === 'error') {
        const finalText = extractFinalText(out.finalMessage);
        await this.finalize(job, {
          run_id: job.spec.run_id,
          session_id: job.spec.session_id,
          status: 'failed',
          stop_reason: 'execution_failed',
          ...(finalText ? { final_text: finalText } : {}),
          error: serializeAgentExecutionError(out.error ?? {
            code: A5ErrorCode.HARNESS_INTERNAL,
            source: 'harness',
            retryable: false,
            message: finalText ?? 'autonomous run ended with an error fallback',
          }),
          usage: await usageFor(job),
          workspace_may_be_modified: workspaceMayBeModified(job.spec),
        });
        return;
      }
      await this.finalize(job, {
        run_id: job.spec.run_id,
        session_id: job.spec.session_id,
        status: 'completed',
        stop_reason: out.stopReason,
        ...(extractFinalText(out.finalMessage)
          ? { final_text: extractFinalText(out.finalMessage)! }
          : {}),
        usage: await usageFor(job),
        workspace_may_be_modified: workspaceMayBeModified(job.spec),
      });
    } catch (error) {
      if (job.controller.signal.aborted) {
        await this.finalize(
          job,
          cancelledCompletion(
            job.spec,
            job.admittedAt,
            abortReason(job.controller.signal),
            job.startedAt,
            await usageFor(job),
          ),
        );
      } else {
        await this.finalize(job, {
          run_id: job.spec.run_id,
          session_id: job.spec.session_id,
          status: 'failed',
          stop_reason: 'execution_failed',
          error: serializeAgentExecutionError(error),
          usage: await usageFor(job),
          workspace_may_be_modified: workspaceMayBeModified(job.spec),
        });
      }
    }
  }

  private runtimeIO(job: ExecutionJob): RuntimeIO {
    const registryIO = this.services.runs.externalRuntimeIO(job.spec.run_id);
    if (!registryIO) throw new Error(`external run IO not found: ${job.spec.run_id}`);
    return {
      ...(registryIO.afterSuccessfulRun
        ? { afterSuccessfulRun: (effect: () => Promise<void>) => registryIO.afterSuccessfulRun!(effect) }
        : {}),
      requestPermission: (params) => registryIO.requestPermission(params),
      requestUserInput: (params) => registryIO.requestUserInput!(params),
      sessionUpdate: (params) => registryIO.sessionUpdate(params),
      extNotification: (method, params) => registryIO.extNotification!(method, params),
      sessionNotification: (method, params) =>
        registryIO.sessionNotification!(method, params),
      abort: job.controller.signal,
    };
  }

  private async finalize(
    job: ExecutionJob,
    completion: AgentExecutionCompletion,
  ): Promise<void> {
    job.finalizationIntent ??= completion;
    await this.attemptFinalize(job);
  }

  private async attemptFinalize(job: ExecutionJob): Promise<void> {
    if (job.terminal || job.finalizationRunning) return;
    let completion = job.finalizationIntent;
    if (!completion) return;
    job.finalizationRunning = true;
    try {
      await this.waitForSharedPoolChildren(job);
      if (job.poolSlotLease?.owner === job) {
        completion.usage.model_tokens = job.aggregateUsageTracker.model_tokens;
        completion.usage.tool_calls = job.aggregateUsageTracker.tool_calls;
      }
      if (cancellationWinsFinalization(job, completion)) {
        completion = cancelledCompletion(
          job.spec,
          job.admittedAt,
          abortReason(job.controller.signal),
          job.startedAt,
          completion.usage,
        );
        job.finalizationIntent = completion;
      }
      if (
        completion.status !== 'completed' &&
        job.spec.subagent_delegation
      ) {
        await this.services.subagents?.suppressCompletionEvents(
          job.spec.workspace_id,
          job.spec.session_id,
          job.spec.run_id,
        );
      }
      job.state = 'finalizing';
      await this.publishRuntimeGuarded(job, 'finalizing');
      this.releaseExecutionSlot(job);
      await this.updateExternalStateGuarded(job, 'finalizing');

      // S8: a terminal/released state is truthful only after all transient
      // child capability state has actually been removed. A failed cleanup is
      // logged and retried from this stable finalization intent.
      if (!job.capabilitiesReleased) {
        await this.clearPermissions(job.spec.workspace_id, job.spec.session_id);
        job.capabilitiesReleased = true;
      }

      // The execution deadline owns finalizing as well as queued/running. A
      // deadline that fires while transient capabilities are being released
      // must still change a would-be completed result into cancellation.
      if (cancellationWinsFinalization(job, completion)) {
        completion = cancelledCompletion(
          job.spec,
          job.admittedAt,
          abortReason(job.controller.signal),
          job.startedAt,
          completion.usage,
        );
        job.finalizationIntent = completion;
      }

      job.endedAt ??= new Date().toISOString();
      completion.usage.elapsed_ms = Math.max(
        completion.usage.elapsed_ms,
        Date.now() - Date.parse(job.admittedAt),
      );
      // This is the cancellation/terminal linearization point for a would-be
      // successful result. A cancel that wins before it aborts the controller
      // and is reflected by the checks above; once terminal commit starts, the
      // finalization intent is fixed and cancel must report already_terminal
      // instead of being accepted and then silently ignored. Failed/cancelled
      // intents are already fixed when finalize() receives them.
      job.terminalCommitStarted = true;
      if (job.durability) await job.durability.commitTerminal(completion);
      job.terminalDurabilityCommitted = true;
      this.releaseExecutionSlot(job);
      this.notifySharedChildTerminal(job);
      this.services.runs.updateExternalState(
        job.spec.run_id,
        completion.status === 'interrupted' ? 'failed' : completion.status,
        completion.stop_reason,
      );
      await this.services.runs.publishExternalCompletionEffects?.(
        job.spec.run_id, completion.status === 'completed',
      );
      job.terminal = completion;
      job.state = completion.status;
      this.clearDeadline(job);
      job.resolveReleased();
      this.publishTerminalObservation(job, completion);
      await this.logEvent(job.spec, 'agent_execution.terminal', {
        status: completion.status,
        stop_reason: completion.stop_reason,
        elapsed_ms: completion.usage.elapsed_ms,
        model_tokens: completion.usage.model_tokens,
        tool_calls: completion.usage.tool_calls,
      });
      await this.logEvent(job.spec, 'agent_execution.released', {
        stop_reason: completion.stop_reason,
      });
      job.resolveCompletion(completion);
      if (job.finalizationRetry) clearTimeout(job.finalizationRetry);
      job.finalizationRetry = undefined;
      job.finalizationAttempts = 0;
      job.finalizationIntent = undefined;
      // Durable origin state and RunRegistry's bounded terminal retention own
      // all post-terminal queries; the execution core must not retain Session,
      // messages, controllers, or settled promises indefinitely.
      this.jobs.delete(job.spec.run_id);
    } catch (error) {
      job.finalizationAttempts += 1;
      await this.reportBoundaryError(job.spec, error, {
        phase: 'finalize',
        attempt: job.finalizationAttempts,
      });
      if (
        job.capabilitiesReleased &&
        job.finalizationAttempts >= this.finalizationMaxAttempts
      ) {
        await this.forceTerminal(job, error);
      } else {
        this.scheduleFinalizationRetry(job);
      }
    } finally {
      job.finalizationRunning = false;
      this.drain();
    }
  }

  private releaseExecutionSlot(
    job: ExecutionJob,
    allowUndurableSharedChild = false,
  ): void {
    if (job.executionSlotReleased) return;
    if (
      job.poolSlotLease &&
      job.poolSlotLease.owner !== job &&
      !job.terminalDurabilityCommitted &&
      !allowUndurableSharedChild
    ) {
      return;
    }
    job.executionSlotReleased = true;
    if (job.poolSlotLease) {
      this.releasePoolSlotLease(job.poolSlotLease);
    } else {
      this.running.delete(job);
    }
  }

  private releasePoolSlotLease(lease: PoolSlotLease): void {
    lease.activeMembers = Math.max(0, lease.activeMembers - 1);
    if (lease.activeMembers === 0) {
      this.running.delete(lease.owner);
    }
  }

  private notifySharedChildTerminal(job: ExecutionJob): void {
    const lease = job.poolSlotLease;
    if (!lease || lease.owner === job || lease.activeMembers > 1) return;
    for (const resolve of lease.childCompletionWaiters) resolve();
    lease.childCompletionWaiters.clear();
  }

  private settlePendingSharedAdmission(lease: PoolSlotLease): void {
    lease.pendingAdmissions = Math.max(0, lease.pendingAdmissions - 1);
    if (lease.pendingAdmissions !== 0) return;
    for (const resolve of lease.pendingAdmissionWaiters) resolve();
    lease.pendingAdmissionWaiters.clear();
  }

  private async waitForPendingSharedAdmissions(job: ExecutionJob): Promise<void> {
    const lease = job.poolSlotLease;
    if (
      !lease ||
      lease.owner !== job ||
      lease.pendingAdmissions === 0
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      lease.pendingAdmissionWaiters.add(resolve);
    });
  }

  private async waitForSharedPoolChildren(
    job: ExecutionJob,
    failOnTerminalCommitFailure = false,
  ): Promise<void> {
    const lease = job.poolSlotLease;
    if (!lease || lease.owner !== job) return;
    await this.waitForPendingSharedAdmissions(job);
    if (lease.activeMembers > 1) {
      await new Promise<void>((resolve) => {
        lease.childCompletionWaiters.add(resolve);
      });
    }
    if (
      failOnTerminalCommitFailure &&
      lease.terminalCommitFailures.size > 0
    ) {
      throw new Error(
        `shared child terminal commit failed: ${[
          ...lease.terminalCommitFailures,
        ].join(', ')}`,
      );
    }
  }

  private scheduleFinalizationRetry(job: ExecutionJob): void {
    if (job.finalizationRetry || job.terminal || !job.finalizationIntent) return;
    const delay = computeBackoffDelay(job.finalizationAttempts, this.retryBackoff);
    job.finalizationRetry = setTimeout(() => {
      job.finalizationRetry = undefined;
      this.detach(job.spec, 'finalization_retry', () => this.attemptFinalize(job));
    }, delay);
    job.finalizationRetry.unref?.();
  }

  /**
   * Once transient capabilities are gone, a permanently failing owner commit
   * must not hold every teardown barrier forever. If the durable terminal write
   * itself never committed, publish an explicit failed terminal in memory; a
   * later startup sweep can still reconcile the origin-owned durable record.
 */
  private async forceTerminal(job: ExecutionJob, error: unknown): Promise<void> {
    const intent = job.finalizationIntent;
    if (!intent || job.terminal) return;
    const completion: AgentExecutionCompletion = job.terminalDurabilityCommitted
      ? intent
      : {
          run_id: job.spec.run_id,
          session_id: job.spec.session_id,
          status: 'failed',
          stop_reason: 'terminal_commit_failed',
          error: serializeAgentExecutionError(error),
          usage: intent.usage,
          workspace_may_be_modified: intent.workspace_may_be_modified,
        };
    job.endedAt ??= new Date().toISOString();
    completion.usage.elapsed_ms = Math.max(
      completion.usage.elapsed_ms,
      Date.now() - Date.parse(job.admittedAt),
    );
    await this.updateExternalTerminalGuarded(job, completion);
    if (
      !job.terminalDurabilityCommitted &&
      job.poolSlotLease &&
      job.poolSlotLease.owner !== job
    ) {
      job.poolSlotLease.terminalCommitFailures.add(job.spec.run_id);
      // Release a permanently failed durability seam so teardown can finish,
      // but make the owner fail instead of treating this as a committed child.
      this.releaseExecutionSlot(job, true);
    }
    this.notifySharedChildTerminal(job);
    await this.services.runs.publishExternalCompletionEffects?.(
      job.spec.run_id, completion.status === 'completed',
    );
    job.terminal = completion;
    job.state = completion.status;
    await this.logEvent(job.spec, 'agent_execution.forced_terminal', {
      status: completion.status,
      stop_reason: completion.stop_reason,
      finalization_attempts: job.finalizationAttempts,
    });
    this.clearDeadline(job);
    job.resolveReleased();
    this.publishTerminalObservation(job, completion);
    await this.logEvent(job.spec, 'agent_execution.released', {
      stop_reason: completion.stop_reason,
      forced_terminal: true,
    });
    job.resolveCompletion(completion);
    if (job.finalizationRetry) clearTimeout(job.finalizationRetry);
    job.finalizationRetry = undefined;
    job.finalizationIntent = undefined;
    this.jobs.delete(job.spec.run_id);
  }

  private clearDeadline(job: ExecutionJob): void {
    if (job.deadlineTimer) clearTimeout(job.deadlineTimer);
    job.deadlineTimer = undefined;
  }

  private publishTerminalObservation(
    job: ExecutionJob,
    completion: AgentExecutionCompletion,
  ): void {
    const owner = pluginOwnerFor(job.spec);
    if (!owner) return;
    const observation = pluginObservationFor(completion);
    this.terminalObservations.set(job.spec.run_id, {
      owner,
      sessionId: job.spec.session_id,
      observation,
      expiresAt: Date.now() + this.terminalRetentionMs,
    });
    this.scheduleTerminalObservationSweep();
  }

  private pruneTerminalObservations(now = Date.now()): void {
    let changed = false;
    for (const [runId, record] of this.terminalObservations) {
      if (record.expiresAt > now) continue;
      this.terminalObservations.delete(runId);
      changed = true;
    }
    if (changed) this.scheduleTerminalObservationSweep();
  }

  private scheduleTerminalObservationSweep(): void {
    if (this.terminalObservationSweep) {
      clearTimeout(this.terminalObservationSweep);
      this.terminalObservationSweep = undefined;
    }
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const record of this.terminalObservations.values()) {
      nextExpiry = Math.min(nextExpiry, record.expiresAt);
    }
    if (!Number.isFinite(nextExpiry)) return;
    this.terminalObservationSweep = setTimeout(() => {
      this.terminalObservationSweep = undefined;
      this.pruneTerminalObservations();
      if (this.terminalObservations.size > 0) {
        this.scheduleTerminalObservationSweep();
      }
    }, Math.max(1, nextExpiry - Date.now()));
    this.terminalObservationSweep.unref?.();
  }

  private async updateExternalTerminalGuarded(
    job: ExecutionJob,
    completion: AgentExecutionCompletion,
  ): Promise<void> {
    try {
      await Promise.resolve(this.services.runs.updateExternalState(
        job.spec.run_id,
        completion.status === 'interrupted' ? 'failed' : completion.status,
        completion.stop_reason,
      ));
    } catch (error) {
      await this.reportBoundaryError(job.spec, error, {
        phase: 'forced_terminal_registry_update',
      });
    }
  }

  private async publishRuntime(
    job: ExecutionJob,
    status: 'queued' | 'running' | 'finalizing',
    queueReason?: AgentExecutionRuntimeSnapshot['queue_reason'],
  ): Promise<void> {
    if (job.state !== 'finalizing') job.state = status;
    job.queueReason = status === 'queued' ? queueReason : undefined;
    await job.durability?.updateRuntime?.({
      status,
      ...(queueReason ? { queue_reason: queueReason } : {}),
      ...(job.startedAt ? { started_at: job.startedAt } : {}),
    });
  }

  private async publishRuntimeGuarded(
    job: ExecutionJob,
    status: 'queued' | 'running' | 'finalizing',
    queueReason?: AgentExecutionRuntimeSnapshot['queue_reason'],
  ): Promise<void> {
    try {
      await this.publishRuntime(job, status, queueReason);
    } catch (error) {
      await this.reportBoundaryError(job.spec, error, {
        phase: 'publish_runtime',
        status,
      });
    }
  }

  private publishRuntimeDetached(
    job: ExecutionJob,
    status: 'queued' | 'running' | 'finalizing',
    queueReason?: AgentExecutionRuntimeSnapshot['queue_reason'],
  ): void {
    this.detach(job.spec, 'publish_runtime', () =>
      this.publishRuntime(job, status, queueReason));
  }

  private async updateExternalStateGuarded(
    job: ExecutionJob,
    state: 'running' | 'finalizing',
  ): Promise<void> {
    try {
      await Promise.resolve(
        this.services.runs.updateExternalState(job.spec.run_id, state),
      );
    } catch (error) {
      await this.reportBoundaryError(job.spec, error, {
        phase: 'update_external_state',
        state,
      });
    }
  }

  private updateExternalStateDetached(
    job: ExecutionJob,
    state: 'running' | 'finalizing',
  ): void {
    this.detach(job.spec, 'update_external_state', () =>
      Promise.resolve(this.services.runs.updateExternalState(job.spec.run_id, state)));
  }

  private startDetached(job: ExecutionJob): void {
    this.detach(job.spec, 'start', async () => {
      try {
        // The origin-owned running transition is part of execution startup.
        // A scheduled audit write failure must fail this occurrence instead of
        // being swallowed while runTurn proceeds with stale durable state.
        await this.publishRuntime(job, 'running');
        await Promise.resolve(
          this.services.runs.updateExternalState(job.spec.run_id, 'running'),
        );
        await this.run(job);
      } catch (error) {
        const usage = await usageFor(job).catch(() => ({
          model_tokens: job.usageTracker.model_tokens,
          tool_calls: job.usageTracker.tool_calls,
          elapsed_ms: Math.max(0, Date.now() - Date.parse(job.admittedAt)),
        }));
        await this.finalize(job, {
          run_id: job.spec.run_id,
          session_id: job.spec.session_id,
          status: 'failed',
          stop_reason: 'execution_failed',
          error: serializeAgentExecutionError(error),
          usage,
          workspace_may_be_modified: workspaceMayBeModified(job.spec),
        });
        throw error;
      }
    });
  }

  private detach(
    spec: AgentExecutionSpec,
    phase: string,
    operation: () => Promise<unknown> | unknown,
  ): void {
    void Promise.resolve()
      .then(operation)
      .catch((error) => this.reportBoundaryError(spec, error, { phase }));
  }

  private async clearPermissions(workspaceId: string, sessionId: string): Promise<void> {
    const manager = await this.services.permissionManagerFor(workspaceId);
    await manager.clearSession(sessionId);
  }

  private async reportBoundaryError(
    spec: AgentExecutionSpec,
    error: unknown,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const writer = typeof this.services.pickLog === 'function'
      ? await this.services.pickLog(spec.workspace_id).catch(() => null)
      : null;
    await logErrorBestEffort(writer, {
      kind: 'autonomous',
      source: 'harness',
      workspaceId: spec.workspace_id,
      sessionId: spec.session_id,
      fields: {
        run_id: spec.run_id,
        origin: spec.origin.kind,
        ...fields,
      },
    }, error);
  }

  private async logEvent(
    spec: AgentExecutionSpec,
    event: string,
    fields: Record<string, unknown> = {},
  ): Promise<void> {
    if (typeof this.services.pickLog !== 'function') return;
    const logger = await this.services.pickLog(spec.workspace_id).catch(() => null);
    if (!logger) return;
    await logger.write({
      level: event === 'agent_execution.rejected' ? 'warn' : 'info',
      source: 'harness',
      event,
      fields: {
        run_id: spec.run_id,
        session_id: spec.session_id,
        workspace_id: spec.workspace_id,
        origin: spec.origin.kind,
        lane: spec.lane,
        ...(spec.origin.kind === 'subagent'
          ? {
              parent_run_id: spec.origin.parent_run_id,
              parent_session_id: spec.origin.parent_session_id,
            }
          : {}),
        ...(spec.origin.kind === 'scheduled'
          ? { external_run_id: spec.origin.external_run_id }
          : {}),
        ...(spec.origin.kind === 'internal' && spec.origin.source_origin_kind
          ? {
              source_run_id: spec.origin.source_run_id,
              source_session_id: spec.origin.source_session_id,
              source_origin_kind: spec.origin.source_origin_kind,
              root_run_id: spec.origin.root_run_id,
              supervisor_session_id: spec.origin.supervisor_session_id,
              pool_slot_owner_run_id: spec.origin.pool_slot_owner_run_id,
            }
          : {}),
        ...fields,
      },
    }).catch(() => undefined);
  }

  private sourceForTrustedCaller(caller: AgentExecutionCaller): ExecutionJob {
    if (!this.trustedCallers.has(caller)) {
      throw new Error('untrusted_nested_agent_execution_caller');
    }
    const source = this.jobs.get(caller.source_run_id);
    if (
      !source ||
      source.state !== 'running' ||
      source.controller.signal.aborted ||
      source.spec.session_id !== caller.source_session_id ||
      source.spec.workspace_id !== caller.workspace_id ||
      source.poolSlotLease?.owner.spec.run_id !==
        caller.pool_slot_owner_run_id
    ) {
      throw new Error('stale_nested_agent_execution_caller');
    }
    return source;
  }

  private validateSharedSlotCaller(
    spec: FrozenAgentExecutionSpec,
    caller: AgentExecutionCaller,
    source: ExecutionJob,
  ): ExecutionJob {
    if (!this.trustedCallers.has(caller)) {
      throw new Error('untrusted_nested_agent_execution_caller');
    }
    if (
      source.spec.origin.kind === 'internal' &&
      source.spec.origin.source_origin_kind === undefined &&
      source.spec.subagent_delegation !== undefined
    ) {
      return this.validateMaintenanceChildSharedSlot(spec, caller, source);
    }
    if (
      spec.origin.kind !== 'internal' ||
      spec.origin.source_origin_kind === undefined
    ) {
      throw new Error('trusted nested submit requires internal source provenance');
    }
    if (
      source.spec.session_id !== caller.source_session_id ||
      source.spec.workspace_id !== spec.workspace_id ||
      spec.origin.source_run_id !== caller.source_run_id ||
      spec.origin.source_session_id !== caller.source_session_id
    ) {
      throw new Error('stale_nested_agent_execution_caller');
    }
    if (
      source.spec.origin.kind !== 'subagent' &&
      source.spec.origin.kind !== 'scheduled'
    ) {
      throw new Error('nested_agent_execution_not_supported');
    }
    const expectedRootRunId = source.spec.origin.kind === 'subagent'
      ? source.spec.origin.root_run_id
      : source.spec.run_id;
    const expectedSupervisorSessionId = source.spec.origin.kind === 'subagent'
      ? source.spec.origin.parent_session_id
      : source.spec.session_id;
    if (
      spec.origin.source_origin_kind !== source.spec.origin.kind ||
      spec.origin.root_run_id !== expectedRootRunId ||
      spec.origin.supervisor_session_id !== expectedSupervisorSessionId ||
      spec.origin.pool_slot_owner_run_id !==
        source.poolSlotLease?.owner.spec.run_id ||
      spec.model_token_budget_mode !== source.spec.model_token_budget_mode
    ) {
      throw new Error('nested_agent_execution_provenance_mismatch');
    }
    const sourceVisibleToolNames = new Set(source.spec.visible_tool_names);
    if (
      spec.visible_tool_names.some(
        (toolName) => !sourceVisibleToolNames.has(toolName),
      )
    ) {
      throw new Error('nested_agent_execution_tool_visibility_escalation');
    }
    const sourceAllows = source.spec.permission_ceiling.filter(
      (rule) => rule.effect === 'allow',
    );
    if (
      spec.permission_ceiling.some(
        (rule) =>
          rule.effect === 'allow' &&
          !sourceAllows.some((sourceRule) =>
            subsumes(sourceRule.pattern, rule.pattern)),
      )
    ) {
      throw new Error('nested_agent_execution_permission_escalation');
    }
    const nestedDenies = new Set(
      spec.permission_ceiling
        .filter((rule) => rule.effect === 'deny')
        .map((rule) => rule.pattern),
    );
    if (
      source.spec.permission_ceiling.some(
        (rule) => rule.effect === 'deny' && !nestedDenies.has(rule.pattern),
      )
    ) {
      throw new Error('nested_agent_execution_permission_deny_dropped');
    }
    if (spec.inherited_permissions !== source.spec.inherited_permissions) {
      throw new Error('nested_agent_execution_permission_authority_mismatch');
    }
    if (!spec.permission_authorities) {
      throw new Error('nested_agent_execution_permission_authority_missing');
    }
    for (const rule of spec.permission_ceiling) {
      const authority = spec.permission_authorities.find(
        (candidate) => candidate.pattern === rule.pattern,
      );
      const coveringSourceRule = source.spec.permission_ceiling.find(
        (candidate) =>
          candidate.effect === rule.effect &&
          (candidate.pattern === rule.pattern ||
            (rule.effect === 'allow' &&
              subsumes(candidate.pattern, rule.pattern))),
      );
      const sourceAuthority = coveringSourceRule
        ? source.spec.permission_authorities?.find(
            (candidate) => candidate.pattern === coveringSourceRule.pattern,
          )
        : undefined;
      const expectedSource = sourceAuthority?.source ?? 'frozen';
      const expectedSourceSessionId =
        sourceAuthority?.source_session_id ?? source.spec.session_id;
      if (
        !authority ||
        authority.source !== expectedSource ||
        authority.source_session_id !== expectedSourceSessionId ||
        authority.gear !== sourceAuthority?.gear
      ) {
        throw new Error('nested_agent_execution_permission_authority_mismatch');
      }
    }
    for (const key of [
      'deadline_ms',
      'max_model_tokens',
      'max_tool_calls',
    ] as const) {
      const sourceLimit = source.spec.budget[key];
      const nestedLimit = spec.budget[key];
      if (
        sourceLimit !== undefined &&
        (nestedLimit === undefined || nestedLimit > sourceLimit)
      ) {
        throw new Error('nested_agent_execution_budget_escalation');
      }
    }
    return source;
  }

  /** Direct child admitted by an explicitly delegated maintenance root. */
  private validateMaintenanceChildSharedSlot(
    spec: FrozenAgentExecutionSpec,
    caller: AgentExecutionCaller,
    source: ExecutionJob,
  ): ExecutionJob {
    if (
      spec.origin.kind !== 'subagent' ||
      source.spec.origin.kind !== 'internal' ||
      source.spec.origin.source_origin_kind !== undefined ||
      source.spec.subagent_delegation === undefined
    ) {
      throw new Error('maintenance_subagent_execution_not_supported');
    }
    if (
      source.spec.run_id !== caller.source_run_id ||
      source.spec.session_id !== caller.source_session_id ||
      source.spec.workspace_id !== caller.workspace_id ||
      source.spec.workspace_id !== spec.workspace_id ||
      source.poolSlotLease?.owner.spec.run_id !== caller.pool_slot_owner_run_id ||
      spec.origin.parent_run_id !== source.spec.run_id ||
      spec.origin.parent_session_id !== source.spec.session_id ||
      spec.origin.root_run_id !== source.spec.run_id
    ) {
      throw new Error('stale_maintenance_subagent_execution_caller');
    }
    if (
      spec.model_token_budget_mode !== 'reference' ||
      spec.subagent_delegation !== undefined
    ) {
      throw new Error('maintenance_subagent_execution_provenance_mismatch');
    }

    const sourceAllows = source.spec.permission_ceiling.filter(
      (rule) => rule.effect === 'allow',
    );
    const delegationAllows = source.spec.subagent_delegation.permission_ceiling.filter(
      (rule) => rule.effect === 'allow',
    );
    const sourceVisibleToolNames = new Set(source.spec.visible_tool_names);
    if (
      spec.visible_tool_names.some(
        (toolName) => !sourceVisibleToolNames.has(toolName),
      )
    ) {
      throw new Error('maintenance_subagent_execution_tool_visibility_escalation');
    }
    const childAllowTools = new Set(
      spec.permission_ceiling
        .filter((rule) => rule.effect === 'allow')
        .map((rule) => parsePattern(rule.pattern).tool),
    );
    const inheritedSourceDenies = source.spec.permission_ceiling.filter(
      (rule) =>
        rule.effect === 'deny' &&
        childAllowTools.has(parsePattern(rule.pattern).tool),
    );
    if (
      spec.permission_ceiling.some(
        (rule) =>
          rule.effect === 'allow'
            ? !sourceAllows.some((sourceRule) =>
                subsumes(sourceRule.pattern, rule.pattern),
              ) ||
              !delegationAllows.some((delegationRule) =>
                subsumes(delegationRule.pattern, rule.pattern),
              )
            : !source.spec.permission_ceiling.some(
                (sourceRule) =>
                  sourceRule.effect === 'deny' &&
                  sourceRule.pattern === rule.pattern,
              ),
      )
    ) {
      throw new Error('maintenance_subagent_execution_permission_escalation');
    }
    if (
      inheritedSourceDenies.some(
        (sourceDeny) =>
          !spec.permission_ceiling.some(
            (rule) =>
              rule.effect === 'deny' &&
              rule.pattern === sourceDeny.pattern,
          ),
      )
    ) {
      throw new Error('maintenance_subagent_execution_permission_deny_dropped');
    }
    if (!spec.permission_authorities) {
      throw new Error('maintenance_subagent_permission_authority_missing');
    }
    for (const rule of spec.permission_ceiling) {
      const authority = spec.permission_authorities.find(
        (candidate) => candidate.pattern === rule.pattern,
      );
      const coveringSourceRule = source.spec.permission_ceiling.find(
        (candidate) =>
          candidate.effect === rule.effect &&
          (rule.effect === 'deny'
            ? candidate.pattern === rule.pattern
            : subsumes(candidate.pattern, rule.pattern)),
      );
      const sourceAuthority = coveringSourceRule
        ? source.spec.permission_authorities?.find(
            (candidate) => candidate.pattern === coveringSourceRule.pattern,
          )
        : undefined;
      const expectedSource = sourceAuthority?.source ?? 'frozen';
      const expectedSourceSessionId =
        sourceAuthority?.source_session_id ?? source.spec.session_id;
      if (
        !authority ||
        authority.source !== expectedSource ||
        authority.source_session_id !== expectedSourceSessionId ||
        authority.gear !== sourceAuthority?.gear
      ) {
        throw new Error('maintenance_subagent_permission_authority_mismatch');
      }
    }
    for (const key of [
      'deadline_ms',
      'max_model_tokens',
      'max_tool_calls',
    ] as const) {
      const sourceLimit = source.spec.budget[key];
      const childLimit = spec.budget[key];
      if (
        sourceLimit !== undefined &&
        (childLimit === undefined || childLimit > sourceLimit)
      ) {
        throw new Error('maintenance_subagent_execution_budget_escalation');
      }
    }
    return source;
  }

  private boundNestedDeadline(
    spec: FrozenAgentExecutionSpec,
    source: ExecutionJob,
  ): FrozenAgentExecutionSpec {
    const sourceDeadlineMs = source.spec.budget.deadline_ms;
    if (sourceDeadlineMs === undefined) return spec;
    const remainingMs =
      Date.parse(source.admittedAt) + sourceDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error('nested_agent_execution_deadline_exceeded');
    }
    return {
      ...spec,
      budget: {
        ...spec.budget,
        deadline_ms:
          spec.budget.deadline_ms === undefined
            ? remainingMs
            : Math.min(spec.budget.deadline_ms, remainingMs),
      },
    };
  }

  private get maxConcurrent(): number {
    return envPositiveInt('A5_AGENT_EXECUTION_MAX_CONCURRENT')
      ?? this.services.config?.autonomous?.max_concurrent
      ?? DEFAULT_AGENT_EXECUTION_MAX_CONCURRENT;
  }

  private get agingMs(): number {
    return envPositiveInt('A5_AGENT_EXECUTION_AGING_MS')
      ?? DEFAULT_AGENT_EXECUTION_AGING_MS;
  }

  private get finalizationMaxAttempts(): number {
    return envPositiveInt('A5_AGENT_EXECUTION_FINALIZATION_MAX_ATTEMPTS')
      ?? DEFAULT_AGENT_EXECUTION_FINALIZATION_MAX_ATTEMPTS;
  }

  private get terminalRetentionMs(): number {
    return envPositiveInt('A5_AGENT_EXECUTION_TERMINAL_RETENTION_MS')
      ?? DEFAULT_AGENT_EXECUTION_TERMINAL_RETENTION_MS;
  }

}

function resolvedLaneWeights(): Record<AgentExecutionLane, number> {
  return {
    interactive_waited:
      envPositiveInt('A5_AGENT_EXECUTION_WEIGHT_INTERACTIVE_WAITED') ??
      LANE_WEIGHTS.interactive_waited,
    interactive_background:
      envPositiveInt('A5_AGENT_EXECUTION_WEIGHT_INTERACTIVE_BACKGROUND') ??
      LANE_WEIGHTS.interactive_background,
    scheduled:
      envPositiveInt('A5_AGENT_EXECUTION_WEIGHT_SCHEDULED') ??
      LANE_WEIGHTS.scheduled,
    internal:
      envPositiveInt('A5_AGENT_EXECUTION_WEIGHT_INTERNAL') ??
      LANE_WEIGHTS.internal,
  };
}

function handleFor(job: ExecutionJob): AgentExecutionHandle {
  return {
    run_id: job.spec.run_id,
    session_id: job.spec.session_id,
    completion: job.completion,
    released: job.released,
  };
}

function pluginOwnerFor(
  spec: FrozenAgentExecutionSpec,
): AgentExecutionPluginOwner | null {
  return spec.plugin_owner ? { ...spec.plugin_owner } : null;
}

function jobOwnedBy(
  job: ExecutionJob,
  owner: AgentExecutionPluginOwner,
): boolean {
  const actual = pluginOwnerFor(job.spec);
  return actual !== null && ownersEqual(actual, owner);
}

function ownersEqual(
  left: AgentExecutionPluginOwner,
  right: AgentExecutionPluginOwner,
): boolean {
  return left.workspace_id === right.workspace_id &&
    left.plugin_id === right.plugin_id;
}

function pluginObservationFor(
  completion: AgentExecutionCompletion,
): AgentExecutionPluginObservation {
  if (
    completion.status === 'completed' &&
    completion.stop_reason !== 'error'
  ) {
    return {
      state: 'completed',
      result: {
        run_id: completion.run_id,
        session_id: completion.session_id,
        stop_reason: completion.stop_reason,
        ...(completion.final_text !== undefined
          ? { final_text: completion.final_text }
          : {}),
      },
    };
  }
  if (completion.status === 'cancelled') {
    return {
      state: 'cancelled',
      stop_reason: completion.stop_reason,
    };
  }
  return {
    state: 'failed',
    error:
      completion.error?.a5_error?.message ??
      completion.error?.message ??
      completion.final_text ??
      `autonomous run failed: ${completion.stop_reason}`,
    ...(completion.stop_reason
      ? { stop_reason: completion.stop_reason }
      : {}),
  };
}

function isTerminal(state: ExecutionState): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'interrupted';
}

function cloneRules(rules: readonly PermissionRule[]): PermissionRule[] {
  return rules.map((rule) => ({ ...rule }));
}

function extractFinalText(finalMessage: LLMResponse | null): string | null {
  if (!finalMessage || !Array.isArray(finalMessage.content)) return null;
  const text = finalMessage.content.flatMap((block) =>
    block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string'
      ? [block.text]
      : [],
  ).join('');
  return text || null;
}

/** Preserve canonical A5 metadata while retaining the legacy native envelope. */
export function serializeAgentExecutionError(error: unknown): SerializedRunError {
  return serializeRunError(error);
}

async function usageFor(job: ExecutionJob) {
  return {
    model_tokens: job.usageTracker.model_tokens,
    tool_calls: job.usageTracker.tool_calls,
    elapsed_ms: Date.now() - Date.parse(job.admittedAt),
  };
}

function cancelledCompletion(
  spec: AgentExecutionSpec,
  admittedAt: string,
  reason: string,
  startedAt?: string,
  usage?: AgentExecutionCompletion['usage'],
): AgentExecutionCompletion {
  return {
    run_id: spec.run_id,
    session_id: spec.session_id,
    status: 'cancelled',
    stop_reason: reason,
    usage: usage ?? {
      model_tokens: 0,
      tool_calls: 0,
      elapsed_ms: Date.now() - Date.parse(startedAt ?? admittedAt),
    },
    workspace_may_be_modified: workspaceMayBeModified(spec) && startedAt !== undefined,
  };
}

function failedPreparationCompletion(
  spec: AgentExecutionSpec,
  admittedAt: string,
  error: unknown,
): AgentExecutionCompletion {
  return {
    run_id: spec.run_id,
    session_id: spec.session_id,
    status: 'failed',
    stop_reason: 'preparation_failed',
    error: serializeAgentExecutionError(error),
    usage: {
      model_tokens: 0,
      tool_calls: 0,
      elapsed_ms: Date.now() - Date.parse(admittedAt),
    },
    workspace_may_be_modified: false,
  };
}

function workspaceMayBeModified(spec: AgentExecutionSpec): boolean {
  return spec.workspace_may_be_modified;
}

function cancellationWinsFinalization(
  job: ExecutionJob,
  completion: AgentExecutionCompletion,
): boolean {
  if (!job.controller.signal.aborted) return false;
  if (completion.status === 'completed') return true;
  return job.spec.plugin_owner !== undefined &&
    abortReason(job.controller.signal) === 'deadline_exceeded';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal.reason);
}

function abortError(reason: unknown): Error {
  return new Error(typeof reason === 'string' ? reason : 'cancelled');
}

function abortReason(signal: AbortSignal): string {
  return typeof signal.reason === 'string' ? signal.reason : 'cancelled';
}

function originLabel(spec: AgentExecutionSpec): string {
  if (spec.origin.kind === 'subagent') return `subagent:${spec.origin.mode}`;
  if (spec.origin.kind === 'scheduled') return `scheduled:${spec.origin.task_id}`;
  return `internal:${spec.origin.feature}`;
}

function firstUserText(messages: LLMMessage[]): string | undefined {
  const message = messages.find((candidate) => candidate.role === 'user');
  if (!message) return undefined;
  if (typeof message.content === 'string') return message.content.slice(0, 200);
  const text = message.content.flatMap((block) =>
    block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string'
      ? [block.text]
      : [],
  ).join(' ');
  return text ? text.slice(0, 200) : undefined;
}

function isModelTokenBudgetMode(value: string): value is ModelTokenBudgetMode {
  return value === 'hard' || value === 'reference';
}
