import { EventEmitter } from 'node:events';
import type * as schema from '@agentclientprotocol/sdk';
import type { LLMMessage, PermissionRule, SkillManifest } from '@a5/sdk';
import { envPositiveInt } from '../../shared/env.js';
import { prefixedId, uuid } from '../../shared/ids.js';
import { KeyedSerialQueue } from '../../shared/with-timeout.js';
import { logErrorBestEffort } from '../../react/error/guarded.js';
import { pLimit } from '../../react/p-limit.js';
import {
  renderSubagentCompletion,
  renderSubagentSystemContext,
  renderSubagentTask,
  SUBAGENT_DAEMON_RESTART_INTERRUPTION_MESSAGE,
  SUBAGENT_INHERITED_CAPABILITIES_MESSAGE,
} from '../../prompts.js';
import { parsePattern } from '../permissions/matcher.js';
import { inheritExecutionPermissions } from '../permissions/delegation.js';
import type { DelegatedPermissionAuthority } from '../permissions/types.js';
import { SessionNotFoundError } from '../session/manager.js';
import type { Session } from '../session/persister.js';
import type { SystemPromptSnapshot } from '../session/types.js';
import {
  type AgentExecutionCaller,
  type AgentExecutionCompletion,
  type AgentExecutionDurability,
  type AgentExecutionSpec,
  type AgentExecutionService,
  type FrozenExecutionBudget,
  capabilityDigestForToolPolicy,
} from '../agent-execution/index.js';
import { matchesAny, subsumes } from '../permissions/subsumption.js';
import type { HarnessServices } from '../services.js';
import type { ScopedTraceContext } from '../logging/tracer.js';
import { sha256 } from '../scheduler/agent/identity.js';
import { SubagentStore } from './store.js';
import {
  AUTONOMOUS_TOOL_POLICY_REVISION,
  AutonomousToolPolicyError,
  FORBIDDEN_SUBAGENT_TOOL_NAMES,
  permissionPatternsForVisibleTools,
} from './tool-policy.js';
import {
  SubagentDomainError,
  isSubagentTerminal,
  type ContextSnapshotProvenance,
  type SpawnSubagentInput,
  type SpawnSubagentOutput,
  type SpawnedSubagentHandle,
  type SubagentAdmissionReceipt,
  type SubagentCompletionEvent,
  type SubagentPublicStatus,
  type SubagentResult,
  type SubagentRunRecord,
  type SubagentSnapshot,
} from './types.js';

const DEFAULT_DEADLINE_MS = 10 * 60_000;
const MAX_DEADLINE_MS = 60 * 60_000;
const MAX_MODEL_TOKENS = 128_000;
const DEFAULT_TOOL_CALLS = 64;
const MAX_TOOL_CALLS = 256;
const DEFAULT_RESULT_CHARS = 12_000;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const DEFAULT_MAX_ACTIVE_PER_PARENT_RUN = 8;
const DEFAULT_MAX_BACKGROUND_PER_SESSION = 20;
const DEFAULT_MAX_QUEUED_PER_SESSION = 50;
const DEFAULT_MAX_AGGREGATE_MODEL_TOKENS = 256_000;
const WAIT_FINALIZATION_GRACE_MS = 60_000;
const MAX_WAIT_BACKSTOP_MS = MAX_DEADLINE_MS + WAIT_FINALIZATION_GRACE_MS;
const MAX_TASK_CHARS = 20_000;
const MAX_ROLE_CHARS = 2_000;
// Bound parent-store recovery I/O without serializing every historical session.
const SUBAGENT_SWEEP_PARENT_CONCURRENCY = 8;

export interface SubagentCallerContext {
  parentRunId: string;
  parentSession: Session;
  spawnToolCallId: string;
  /** Parent trace active while the spawn request is being planned. */
  causalTrace: ScopedTraceContext;
  parentAbort?: AbortSignal;
  requestPermission(
    params: schema.RequestPermissionRequest,
  ): Promise<schema.RequestPermissionResponse>;
  resolveSkill(name: string): SkillManifest | undefined;
  visibleToolNames?: readonly string[];
  /** Required for an explicitly delegated maintenance autonomous root. */
  parentExecutionCaller?: AgentExecutionCaller;
}

interface CanonicalAdmission {
  input: Required<
    Pick<
      SpawnSubagentInput,
      'task' | 'mode' | 'fork_context' | 'skills'
    >
  > & Pick<SpawnSubagentInput, 'role' | 'retry_of_run_id'>;
  digest: string;
  /** Pre-tool-manifest digests accepted only for idempotent legacy replay. */
  legacyDigests: string[];
  permissionCeiling: PermissionRule[];
  visibleToolNames: string[];
  toolPolicyRevision: number;
  permissionAuthorities: DelegatedPermissionAuthority[];
  workspaceMayBeModified: boolean;
  budget: FrozenExecutionBudget;
  capabilityDigest: string;
  toolInput: SpawnSubagentInput;
}

interface AdmittedChild {
  record: SubagentRunRecord;
}

export interface SubagentSpawnPreview {
  canonical_input: SpawnSubagentInput;
  canonical_spec_digest: string;
  /** @internal Phase-A state; never serialized into model-visible arguments. */
  readonly admission: CanonicalAdmission;
  readonly parent_run_id: string;
  readonly parent_session_id: string;
  readonly spawn_tool_call_id: string;
  /** @internal Stable replay skips a second child-grant interaction. */
  readonly replay_permission_authorities?: DelegatedPermissionAuthority[];
}

export interface ApprovedSubagentSpawnPlan {
  plan_id: string;
  canonical_spec_digest: string;
  /** @internal Unforgeable in-process Phase-A authority. */
  readonly [APPROVED_SPAWN_STATE]: ApprovedSpawnState;
}

interface ApprovedSpawnState {
  preview: SubagentSpawnPreview;
  permissionAuthorities: DelegatedPermissionAuthority[];
  causalTrace: ScopedTraceContext;
  consumed: boolean;
}

const APPROVED_SPAWN_STATE: unique symbol = Symbol('approvedSubagentSpawnState');

export class SubAgentService extends EventEmitter {
  private readonly stores = new Map<string, SubagentStore>();
  private readonly admissions = new KeyedSerialQueue<string>();
  private readonly parentByRun = new Map<string, { workspaceId: string; parentSessionId: string }>();
  private readonly enqueuedCompletionEvents = new Map<
    string,
    { workspaceId: string; parentSessionId: string }
  >();

  constructor(
    private readonly services: HarnessServices,
    private readonly executions: AgentExecutionService,
  ) {
    super();
  }

  /** Drop every runtime cache owned by a dormant workspace. */
  closeWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}\0`;
    for (const key of this.stores.keys()) {
      if (key.startsWith(prefix)) this.stores.delete(key);
    }
    for (const [runId, parent] of this.parentByRun) {
      if (parent.workspaceId === workspaceId) this.parentByRun.delete(runId);
    }
    this.dropEnqueuedCompletionEvents(workspaceId);
  }

  /** Parent deletion makes its store and run-location hints unreachable. */
  forgetParent(workspaceId: string, parentSessionId: string): void {
    this.stores.delete(`${workspaceId}\0${parentSessionId}`);
    for (const [runId, parent] of this.parentByRun) {
      if (
        parent.workspaceId === workspaceId &&
        parent.parentSessionId === parentSessionId
      ) {
        this.parentByRun.delete(runId);
      }
    }
    this.dropEnqueuedCompletionEvents(workspaceId, parentSessionId);
  }

  private dropEnqueuedCompletionEvents(
    workspaceId: string,
    parentSessionId?: string,
  ): void {
    const eventIdsByParent = new Map<string, Set<string>>();
    for (const [eventId, owner] of this.enqueuedCompletionEvents) {
      if (
        owner.workspaceId !== workspaceId ||
        (parentSessionId !== undefined &&
          owner.parentSessionId !== parentSessionId)
      ) {
        continue;
      }
      const eventIds = eventIdsByParent.get(owner.parentSessionId) ?? new Set();
      eventIds.add(eventId);
      eventIdsByParent.set(owner.parentSessionId, eventIds);
      this.enqueuedCompletionEvents.delete(eventId);
    }
    for (const [sessionId, eventIds] of eventIdsByParent) {
      this.services.steeringQueue.dropCompletionEvents(sessionId, eventIds);
    }
  }

  async previewSpawn(
    raw: SpawnSubagentInput,
    caller: SubagentCallerContext,
  ): Promise<SubagentSpawnPreview> {
    await this.assertParentEligible(caller);
    const canonical = await this.canonicalize(raw, caller);
    const store = await this.storeFor(
      caller.parentSession.meta.workspace_id,
      caller.parentSession.meta.id,
    );
    const existing = await store.readReceipt(
      caller.parentRunId,
      caller.spawnToolCallId,
    );
    let replayPermissionAuthorities: DelegatedPermissionAuthority[] | undefined;
    if (existing) {
      if (!matchesCanonicalReceipt(existing, canonical)) {
        throw new SubagentDomainError(
          'idempotency_conflict',
          'the replayed spawn tool call has different canonical input',
        );
      }
      if (existing.outcome.kind === 'denied') {
        throw new SubagentDomainError(
          existing.outcome.reason,
          'the original spawn was denied',
        );
      }
      const record = await store.get(existing.outcome.run_id);
      if (!record) {
        throw new SubagentDomainError(
          'admission_rejected',
          'admitted child record is missing',
        );
      }
      replayPermissionAuthorities = record.permission_authorities?.map(
        (authority) => ({ ...authority }),
      ) ?? record.permission_ceiling.map((grant) => ({
        pattern: grant.pattern,
        source: 'frozen' as const,
        source_session_id: record.parent_session_id,
      }));
    }
    return {
      canonical_input: structuredClone(canonical.toolInput),
      canonical_spec_digest: canonical.digest,
      admission: canonical,
      parent_run_id: caller.parentRunId,
      parent_session_id: caller.parentSession.meta.id,
      spawn_tool_call_id: caller.spawnToolCallId,
      ...(replayPermissionAuthorities
        ? { replay_permission_authorities: replayPermissionAuthorities }
        : {}),
    };
  }

  async reviewSpawn(
    preview: SubagentSpawnPreview,
    caller: SubagentCallerContext,
  ): Promise<ApprovedSubagentSpawnPlan> {
    this.assertPreviewCaller(preview, caller);
    const permissionAuthorities = preview.replay_permission_authorities?.map(
      (authority) => ({ ...authority }),
    ) ?? preview.admission.permissionAuthorities.map((authority) => ({ ...authority }));
    const planId = prefixedId('subplan');
    return {
      plan_id: planId,
      canonical_spec_digest: preview.canonical_spec_digest,
      [APPROVED_SPAWN_STATE]: {
        preview,
        permissionAuthorities,
        causalTrace: { ...caller.causalTrace },
        consumed: false,
      },
    };
  }

  async spawn(
    raw: SpawnSubagentInput,
    caller: SubagentCallerContext,
    approvedPlan: ApprovedSubagentSpawnPlan,
  ): Promise<SpawnSubagentOutput> {
    const approved = approvedPlan[APPROVED_SPAWN_STATE];
    if (
      !approved ||
      approved.consumed ||
      approvedPlan.canonical_spec_digest !== approved.preview.canonical_spec_digest
    ) {
      throw new SubagentDomainError(
        'admission_rejected',
        'approved spawn plan is missing or invalid',
      );
    }
    approved.consumed = true;
    this.assertPreviewCaller(approved.preview, caller);
    await this.assertParentEligible(caller);
    const canonical = approved.preview.admission;
    if (stableStringify(raw) !== stableStringify(canonical.toolInput)) {
      throw new SubagentDomainError(
        'idempotency_conflict',
        'approved spawn plan does not match dispatch input',
      );
    }
    // Aggregate limits belong to the parent/root, not a tool-call id. Holding
    // this lock through the durable admitted receipt makes sibling check +
    // reserve + commit one atomic admission decision.
    const key = `${caller.parentSession.meta.workspace_id}\0${caller.parentSession.meta.id}`;
    const admitted = await this.admissions.run(key, () =>
      this.admit(canonical, approved.permissionAuthorities, {
        ...caller,
        // Phase A runs in the parent turn span. Preserve that stable parent
        // instead of the Phase B tool-dispatch span created later.
        causalTrace: approved.causalTrace,
      }),
    );
    const handle = publicHandle(admitted.record);
    if (canonical.input.mode === 'background') {
      return { mode: 'background', handle };
    }
    const result = await this.waitOne(
      admitted.record.workspace_id,
      admitted.record.parent_session_id,
      admitted.record.run_id,
      undefined,
      caller.parentAbort,
    );
    return { mode: 'wait', handle, result };
  }

  private assertPreviewCaller(
    preview: SubagentSpawnPreview,
    caller: SubagentCallerContext,
  ): void {
    if (
      preview.parent_run_id !== caller.parentRunId ||
      preview.parent_session_id !== caller.parentSession.meta.id ||
      preview.spawn_tool_call_id !== caller.spawnToolCallId
    ) {
      throw new SubagentDomainError(
        'admission_rejected',
        'spawn plan belongs to another parent tool call',
      );
    }
  }

  async wait(
    workspaceId: string,
    parentSessionId: string,
    input: { run_ids: string[]; strategy: 'any' | 'all'; timeout_ms?: number },
    abort?: AbortSignal,
  ): Promise<{ timed_out: boolean; results: SubagentSnapshot[] }> {
    const ids = [...new Set(input.run_ids)];
    const maxItems = envPositiveInt('A5_SUBAGENT_LIST_LIMIT') ?? MAX_LIST_LIMIT;
    if (
      ids.length === 0 ||
      ids.length > maxItems ||
      ids.length !== input.run_ids.length
    ) {
      throw new SubagentDomainError('invalid_input', 'run_ids must be non-empty and unique');
    }
    if (input.strategy !== 'any' && input.strategy !== 'all') {
      throw new SubagentDomainError('invalid_input', 'strategy must be any or all');
    }
    const records = await Promise.all(
      ids.map((id) => this.requireAccessible(workspaceId, parentSessionId, id)),
    );

    const inspectAll = () => Promise.all(
      ids.map((id) => this.inspect(workspaceId, parentSessionId, id)),
    );
    const completedFrom = (snapshots: SubagentSnapshot[]): SubagentSnapshot[] | null => {
      const terminals = snapshots.filter((snapshot) => isSubagentTerminal(snapshot.status));
      if (input.strategy === 'any') return terminals.length > 0 ? terminals : null;
      return terminals.length === snapshots.length ? snapshots : null;
    };
    const ready = async (): Promise<SubagentSnapshot[] | null> => completedFrom(
      await inspectAll(),
    );
    const requestedTimeoutMs = normalizeTimeout(input.timeout_ms);
    const backstopTimeoutMs = waitBackstopTimeout(records);
    const timeoutMs = requestedTimeoutMs === undefined
      ? backstopTimeoutMs
      : Math.min(requestedTimeoutMs, backstopTimeoutMs);
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.off('changed', onChanged);
        abort?.removeEventListener('abort', onAbort);
      };
      const settle = (value: { timed_out: boolean; results: SubagentSnapshot[] }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const finishFromProbe = (snapshots: SubagentSnapshot[]) => {
        const completed = completedFrom(snapshots);
        if (completed) {
          settle({ timed_out: false, results: this.projectSnapshots(completed) });
          return true;
        }
        return false;
      };
      const onChanged = () => {
        void ready()
          .then((snapshots) => {
            if (snapshots) {
              settle({ timed_out: false, results: this.projectSnapshots(snapshots) });
            }
          })
          .catch(fail);
      };
      const onAbort = () => {
        void inspectAll()
          .then((results) => settle({
            timed_out: true,
            results: this.projectSnapshots(results),
          }))
          .catch(fail);
      };

      // Subscribe before the first asynchronous durable-state probe. A child
      // may publish its only terminal change while that probe is reading.
      this.on('changed', onChanged);
      abort?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        void inspectAll()
          .then((results) => {
            if (!finishFromProbe(results)) {
              settle({ timed_out: true, results: this.projectSnapshots(results) });
            }
          })
          .catch(fail);
      }, timeoutMs);
      timer.unref?.();

      if (abort?.aborted) onAbort();
      else onChanged();
    });
  }

  async inspect(
    workspaceId: string,
    parentSessionId: string,
    runId: string,
  ): Promise<SubagentSnapshot> {
    const record = await this.requireAccessible(workspaceId, parentSessionId, runId);
    return publicSnapshot(record);
  }

  async list(
    workspaceId: string,
    parentSessionId: string,
    input: { status?: SubagentPublicStatus[]; cursor?: string; limit?: number } = {},
  ): Promise<{ items: SubagentSnapshot[]; next_cursor?: string }> {
    const store = await this.storeFor(workspaceId, parentSessionId);
    const statuses = input.status ? new Set(input.status) : null;
    const limit = Math.min(
      Math.max(1, input.limit ?? DEFAULT_LIST_LIMIT),
      envPositiveInt('A5_SUBAGENT_LIST_LIMIT') ?? MAX_LIST_LIMIT,
    );
    const cursor = decodeCursor(input.cursor);
    let records = await store.list();
    for (const record of records) this.remember(record);
    records = records.filter((record) => record.status !== 'admitting');
    if (statuses) records = records.filter((record) => statuses.has(record.status as SubagentPublicStatus));
    if (cursor) {
      records = records.filter(
        (record) =>
          record.created_at < cursor.created_at ||
          (record.created_at === cursor.created_at && record.run_id < cursor.run_id),
      );
    }
    const page = records.slice(0, limit);
    const last = page.at(-1);
    return {
      items: this.projectSnapshots(page.map(publicSnapshot)),
      ...(records.length > page.length && last
        ? { next_cursor: encodeCursor(last.created_at, last.run_id) }
        : {}),
    };
  }

  async cancel(
    workspaceId: string,
    parentSessionId: string,
    runId: string,
    reason = 'user_cancelled',
  ): Promise<
    | { cancelled: true; run_id: string }
    | { cancelled: false; run_id: string; reason: 'already_terminal' }
  > {
    const record = await this.requireAccessible(workspaceId, parentSessionId, runId);
    if (isSubagentTerminal(record.status)) {
      return { cancelled: false, run_id: runId, reason: 'already_terminal' };
    }
    const result = await this.executions.cancel(runId, canonicalCancelReason(reason));
    if (!result.cancelled && result.reason === 'already_terminal') {
      return { cancelled: false, run_id: runId, reason: 'already_terminal' };
    }
    // Generic run cancellation remains the fallback when an execution was
    // restored into RunRegistry by another owner seam.
    if (!result.cancelled) this.services.runs.cancel(runId, canonicalCancelReason(reason));
    return { cancelled: true, run_id: runId };
  }

  async ackCompletionEvents(
    workspaceId: string,
    parentSessionId: string,
    eventIds: readonly string[],
  ): Promise<void> {
    const store = await this.storeFor(workspaceId, parentSessionId);
    await store.withCompletionDelivery(async () => {
      const consumedAt = new Date().toISOString();
      for (const eventId of new Set(eventIds)) {
        const runId = runIdFromCompletionEvent(eventId);
        if (!runId) continue;
        const record = await store.get(runId);
        if (
          !record?.completion_event ||
          record.completion_event.event_id !== eventId ||
          record.completion_event.consumed_at ||
          record.completion_event.suppressed_at
        ) {
          this.enqueuedCompletionEvents.delete(eventId);
          continue;
        }
        await store.update(runId, (current) => ({
          ...current,
          ...(current.completion_event?.event_id === eventId
            ? {
                completion_event: {
                  ...current.completion_event,
                  consumed_at: consumedAt,
                },
              }
            : {}),
        }));
        this.enqueuedCompletionEvents.delete(eventId);
      }
    });
  }

  /** Durable cancellation/failure wins over any queued background delivery. */
  async suppressCompletionEvents(
    workspaceId: string,
    parentSessionId: string,
    parentRunId: string,
  ): Promise<void> {
    const store = await this.storeFor(workspaceId, parentSessionId);
    await store.withCompletionDelivery(() =>
      this.suppressCompletionEventsUnlocked(
        store,
        parentSessionId,
        parentRunId,
      ),
    );
  }

  private async suppressCompletionEventsUnlocked(
    store: SubagentStore,
    parentSessionId: string,
    parentRunId: string,
  ): Promise<void> {
    const suppressedAt = new Date().toISOString();
    const suppressedEventIds = new Set<string>();
    for (const record of await store.list()) {
      if (record.parent_run_id !== parentRunId) continue;
      const event = record.completion_event;
      if (
        record.mode !== 'background' ||
        event?.consumed_at ||
        (record.completion_delivery_suppressed_at &&
          (!event || event.suppressed_at))
      ) continue;
      const updated = await store.update(record.run_id, (current) => ({
        ...current,
        completion_delivery_suppressed_at: suppressedAt,
        completion_delivery_suppression_reason:
          'parent_cancelled_or_failed',
        ...(current.completion_event &&
        !current.completion_event.consumed_at
          ? {
              completion_event: {
                ...current.completion_event,
                suppressed_at: suppressedAt,
                suppression_reason: 'parent_cancelled_or_failed',
              },
            }
          : {}),
      }));
      const updatedEvent = updated.completion_event;
      if (updatedEvent) {
        this.enqueuedCompletionEvents.delete(updatedEvent.event_id);
        suppressedEventIds.add(updatedEvent.event_id);
      }
    }
    this.services.steeringQueue.dropCompletionEvents(
      parentSessionId,
      suppressedEventIds,
    );
  }

  async getForOperator(workspaceId: string, runId: string): Promise<SubagentSnapshot | null> {
    const record = await this.locateRecord(workspaceId, runId);
    return record ? publicSnapshot(record) : null;
  }

  async childSessionIds(
    workspaceId: string,
    parentSessionId: string,
  ): Promise<string[]> {
    const records = await (await this.storeFor(workspaceId, parentSessionId)).list();
    return records.flatMap((record) => record.session_id ? [record.session_id] : []);
  }

  async markChildSessionDeleted(
    workspaceId: string,
    parentSessionId: string,
    childSessionId: string,
  ): Promise<void> {
    const store = await this.storeFor(workspaceId, parentSessionId);
    const record = (await store.list()).find(
      (candidate) => candidate.session_id === childSessionId,
    );
    if (!record) return;
    await store.update(record.run_id, (current) => ({
      ...current,
      session_id: null,
      session_deleted_at: new Date().toISOString(),
      full_result_ref: undefined,
    }));
    this.notifyChanged(workspaceId, parentSessionId, record.run_id, record.status);
  }

  async sweepWorkspace(workspaceId: string): Promise<number> {
    const parents = [
      ...(await this.services.sessions.list(workspaceId, 'interactive')),
      ...(await this.services.sessions.list(workspaceId, 'autonomous')),
    ];
    const limit = pLimit(SUBAGENT_SWEEP_PARENT_CONCURRENCY);
    const batches = (
      await Promise.all(
        parents.map((parent) => limit(async () => {
          const store = await this.storeFor(workspaceId, parent.id);
          await store.recoverAdmissionJournals();
          // The overwhelming majority of historical sessions have never owned a
          // sub-agent. Check the tiny durable child store first so startup does not
          // hydrate every parent transcript merely to discover there is no recovery
          // work for it (especially expensive on cold/cloud-backed workspaces).
          const records = await store.list();
          if (records.length === 0) return null;
          let parentSession: Session | null;
          try {
            parentSession = await this.services.sessions.load(
              workspaceId,
              parent.type,
              parent.id,
            );
          } catch (error) {
            if (error instanceof SessionNotFoundError) {
              parentSession = null;
            } else {
              await this.reportCompletionDeliveryError(
                workspaceId,
                parent.id,
                error,
                'recovery_parent_load',
              );
              throw error;
            }
          }
          const parentLines = parentSession
            ? await parentSession.loadCurrentMessages()
            : [];
          const consumedEventIds = new Set(
            parentLines.flatMap((line) =>
              line._subagent_completion_event_ids ?? [],
            ),
          );
          const interruptedParentRunIds = new Set(
            parentLines.flatMap((line) =>
              line._synthetic === 'interrupted_notice' && line.recovery?.run_id
                ? [line.recovery.run_id]
                : [],
            ),
          );
          for (const parentRunId of interruptedParentRunIds) {
            await store.withCompletionDelivery(() =>
              this.suppressCompletionEventsUnlocked(
                store,
                parent.id,
                parentRunId,
              ),
            );
          }
          return {
            parentId: parent.id,
            store,
            records,
            consumedEventIds,
          };
        })),
      )
    ).filter((batch) => batch !== null);
    if (!batches.some(({ records }) => records.length > 0)) return 0;
    const registrySnapshot = await this.executions.resolveToolRegistrySnapshot(
      workspaceId,
    );
    let interrupted = 0;
    for (const batch of batches) {
      const recoveredRecords: SubagentRunRecord[] = [];
      for (const storedRecord of batch.records) {
        let record = storedRecord;
        try {
          record = await this.ensureRecordToolManifest(
            record,
            registrySnapshot,
          );
        } catch (error) {
          if (isSubagentTerminal(record.status)) {
            this.remember(record);
            recoveredRecords.push(record);
            continue;
          }
          await batch.store.withCompletionDelivery(async () => {
            const completionSequence = record.mode === 'background' &&
              record.completion_delivery_version === 1
              ? await batch.store.nextCompletionSequence()
              : undefined;
            record = await batch.store.commitTerminal(
              record.run_id,
              (current) => ({
                ...current,
                status: 'interrupted',
                queue_reason: undefined,
                ended_at: new Date().toISOString(),
                stop_reason: 'tool_policy_restore_failed',
                error: {
                  name: 'ToolPolicyRestoreError',
                  message: error instanceof Error ? error.message : String(error),
                },
                ...completionEventUpdate(current, completionSequence),
              }),
            );
            await this.enqueueCompletionUnlocked(batch.store, record);
          });
          this.parentByRun.delete(record.run_id);
          interrupted += 1;
          this.notifyChanged(
            record.workspace_id,
            record.parent_session_id,
            record.run_id,
            record.status,
          );
          continue;
        }
        this.remember(record);
        recoveredRecords.push(record);
      }
      const pendingCompletions = recoveredRecords
        .filter(
          (record) =>
            record.completion_event !== undefined &&
            record.completion_event.consumed_at === undefined &&
            record.completion_event.suppressed_at === undefined,
        )
        .sort(compareCompletionDeliveryOrder);
      for (const record of pendingCompletions) {
        const eventId = record.completion_event!.event_id;
        if (batch.consumedEventIds.has(eventId)) {
          await this.ackCompletionEvents(
            workspaceId,
            batch.parentId,
            [eventId],
          );
        } else if (isSubagentTerminal(record.status)) {
          await batch.store.withCompletionDelivery(async () => {
            const current = await batch.store.get(record.run_id);
            if (current && isSubagentTerminal(current.status)) {
              await this.enqueueCompletionUnlocked(batch.store, current);
            }
          });
        }
      }
      for (const record of recoveredRecords) {
        if (isSubagentTerminal(record.status)) continue;
        await batch.store.withCompletionDelivery(async () => {
          const completionSequence = record.mode === 'background' &&
            record.completion_delivery_version === 1
            ? await batch.store.nextCompletionSequence()
            : undefined;
          const terminal = await batch.store.commitTerminal(record.run_id, (current) => ({
            ...current,
            status: 'interrupted',
            queue_reason: undefined,
            ended_at: new Date().toISOString(),
            stop_reason: 'daemon_restarted',
            error: {
              name: 'InterruptedError',
              message: SUBAGENT_DAEMON_RESTART_INTERRUPTION_MESSAGE,
            },
            ...completionEventUpdate(current, completionSequence),
          }));
          await this.enqueueCompletionUnlocked(batch.store, terminal);
          return terminal;
        });
        this.parentByRun.delete(record.run_id);
        interrupted += 1;
        await this.logEvent(record.workspace_id, 'subagent.interrupted_recovery', {
          run_id: record.run_id,
          session_id: record.session_id,
          parent_run_id: record.parent_run_id,
          parent_session_id: record.parent_session_id,
          mode: record.mode,
        });
        this.notifyChanged(record.workspace_id, record.parent_session_id, record.run_id, 'interrupted');
      }
    }
    return interrupted;
  }

  private async admit(
    canonical: CanonicalAdmission,
    permissionAuthorities: DelegatedPermissionAuthority[],
    caller: SubagentCallerContext,
  ): Promise<AdmittedChild> {
    const workspaceId = caller.parentSession.meta.workspace_id;
    const parentSessionId = caller.parentSession.meta.id;
    const store = await this.storeFor(workspaceId, parentSessionId);
    const existing = await store.readReceipt(caller.parentRunId, caller.spawnToolCallId);
    if (existing) {
      if (!matchesCanonicalReceipt(existing, canonical)) {
        await this.logEvent(workspaceId, 'subagent.idempotency_conflict', {
          parent_run_id: caller.parentRunId,
          parent_session_id: parentSessionId,
          spawn_tool_call_id: caller.spawnToolCallId,
        });
        throw new SubagentDomainError(
          'idempotency_conflict',
          'the replayed spawn tool call has different canonical input',
        );
      }
      await this.logEvent(workspaceId, 'subagent.spawn_duplicate', {
        parent_run_id: caller.parentRunId,
        parent_session_id: parentSessionId,
        spawn_tool_call_id: caller.spawnToolCallId,
        outcome: existing.outcome.kind,
        ...(existing.outcome.kind === 'admitted'
          ? {
              run_id: existing.outcome.run_id,
              session_id: existing.outcome.session_id,
            }
          : {}),
      });
      if (existing.outcome.kind === 'denied') {
        throw new SubagentDomainError(existing.outcome.reason, 'the original spawn was denied');
      }
      let record = await store.get(existing.outcome.run_id);
      if (!record) throw new SubagentDomainError('admission_rejected', 'admitted child record is missing');
      record = await this.ensureRecordToolManifest(record);
      this.remember(record);
      return { record };
    }

    try {
      await this.assertAggregateLimits(
        store,
        canonical.input.mode,
        caller.parentRunId,
        canonical.budget,
      );
    } catch (error) {
      if (error instanceof SubagentDomainError && error.code === 'admission_rejected') {
        await store.writeDenied({
          schema_version: 1,
          parent_run_id: caller.parentRunId,
          parent_session_id: parentSessionId,
          spawn_tool_call_id: caller.spawnToolCallId,
          canonical_spec_digest: canonical.digest,
          ...receiptToolPolicy(canonical),
          decided_at: new Date().toISOString(),
          outcome: { kind: 'denied', reason: 'admission_rejected' },
        });
      }
      throw error;
    }
    const context = await this.materializeContext(canonical, caller);
    const runId = prefixedId('run');
    const sessionId = uuid();
    const createdAt = new Date().toISOString();
    const record: SubagentRunRecord = {
      schema_version: 1,
      run_id: runId,
      session_id: sessionId,
      workspace_id: workspaceId,
      parent_run_id: caller.parentRunId,
      parent_session_id: parentSessionId,
      root_run_id: caller.parentRunId,
      spawn_tool_call_id: caller.spawnToolCallId,
      ...(canonical.input.retry_of_run_id
        ? { retry_of_run_id: canonical.input.retry_of_run_id }
        : {}),
      mode: canonical.input.mode,
      status: 'admitting',
      ...(canonical.input.mode === 'background'
        ? { completion_delivery_version: 1 as const }
        : {}),
      ...(canonical.input.mode === 'background'
        ? { causal_trace: { ...caller.causalTrace } }
        : {}),
      canonical_spec_digest: canonical.digest,
      task_preview: truncate(canonical.input.task, 400),
      ...(canonical.input.role ? { role: canonical.input.role } : {}),
      skills: [...canonical.input.skills],
      context: context.provenance,
      resolved_capability_digest: canonical.capabilityDigest,
      permission_ceiling: cloneRules(canonical.permissionCeiling),
      visible_tool_names: [...canonical.visibleToolNames],
      tool_policy_revision: canonical.toolPolicyRevision,
      permission_authorities: permissionAuthorities.map((authority) => ({
        ...authority,
      })),
      budget: { ...canonical.budget },
      truncated: false,
      side_effects: {
        workspace_may_be_modified: false,
        completed_tool_calls: 0,
      },
      created_at: createdAt,
    };
    const receipt: SubagentAdmissionReceipt = {
      schema_version: 1,
      parent_run_id: caller.parentRunId,
      parent_session_id: parentSessionId,
      spawn_tool_call_id: caller.spawnToolCallId,
      canonical_spec_digest: canonical.digest,
      ...receiptToolPolicy(canonical),
      decided_at: createdAt,
      outcome: { kind: 'admitted', run_id: runId, session_id: sessionId },
    };
    const durability: AgentExecutionDurability = {
      commitAdmission: () => store.commitAdmission(receipt, record),
      updateRuntime: async (update) => {
        await store.update(runId, (current) => ({
          ...current,
          status: update.status,
          ...(update.queue_reason ? { queue_reason: update.queue_reason } : { queue_reason: undefined }),
          ...(update.started_at ? { started_at: update.started_at } : {}),
        }));
        this.notifyChanged(workspaceId, parentSessionId, runId, update.status);
      },
      commitTerminal: async (completion) => {
        await this.commitTerminal(store, runId, completion);
      },
    };

    let handle;
    const executionCaller = caller.parentExecutionCaller;
    const slotReservation = executionCaller
      ? this.executions.reserveSharedPoolSlot(executionCaller)
      : undefined;
    try {
      const spec: AgentExecutionSpec =
        {
        run_id: runId,
        session_id: sessionId,
        workspace_id: workspaceId,
        origin: {
          kind: 'subagent',
          parent_run_id: caller.parentRunId,
          parent_session_id: parentSessionId,
          root_run_id: caller.parentRunId,
          spawn_tool_call_id: caller.spawnToolCallId,
          mode: canonical.input.mode,
          ...(canonical.input.retry_of_run_id
            ? { retry_of_run_id: canonical.input.retry_of_run_id }
            : {}),
        },
        lane: canonical.input.mode === 'wait'
          ? 'interactive_waited'
          : 'interactive_background',
        initial_messages: context.messages,
        initial_message_display: context.initialMessageDisplay,
        system_context: context.system,
        permission_ceiling: cloneRules(canonical.permissionCeiling),
        inherited_permissions: true,
        visible_tool_names: [...canonical.visibleToolNames],
        tool_policy_revision: canonical.toolPolicyRevision,
        capability_digest: canonical.capabilityDigest,
        permission_authorities: permissionAuthorities.map((authority) => ({
          ...authority,
        })),
        workspace_may_be_modified: canonical.workspaceMayBeModified,
        budget: { ...canonical.budget },
        model_token_budget_mode: 'reference',
        title: `Sub-agent: ${truncate(canonical.input.task, 80)}`,
        ...((canonical.input.mode === 'wait' || executionCaller) && caller.parentAbort
          ? { parent_abort_signal: caller.parentAbort }
          : {}),
        };
      handle = executionCaller && slotReservation
        ? await this.executions.submitSharingPoolSlot(
            spec,
            executionCaller,
            slotReservation,
            durability,
          )
        : await this.executions.submit(spec, durability);
    } catch (error) {
      const authoritative = await store.readReceipt(
        caller.parentRunId,
        caller.spawnToolCallId,
      );
      if (authoritative?.outcome.kind === 'admitted') {
        const admittedRecord = await store.get(authoritative.outcome.run_id);
        if (admittedRecord) {
          this.remember(admittedRecord);
          return { record: admittedRecord };
        }
        throw new SubagentDomainError(
          'admission_rejected',
          'admitted child record is missing',
        );
      }
      if (authoritative?.outcome.kind === 'denied') {
        throw new SubagentDomainError(
          authoritative.outcome.reason,
          'the original spawn was denied',
        );
      }
      await store.writeDenied({
        schema_version: 1,
        parent_run_id: caller.parentRunId,
        parent_session_id: parentSessionId,
        spawn_tool_call_id: caller.spawnToolCallId,
        canonical_spec_digest: canonical.digest,
        ...receiptToolPolicy(canonical),
        decided_at: new Date().toISOString(),
        outcome: { kind: 'denied', reason: 'admission_rejected' },
      });
      throw new SubagentDomainError(
        'admission_rejected',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (slotReservation) {
        this.executions.releaseSharedPoolSlotReservation(slotReservation);
      }
    }
    this.remember(record);
    void handle.completion.catch(() => undefined);
    const durable = await store.get(runId);
    if (!durable) throw new SubagentDomainError('admission_rejected', 'child admission was not durable');
    return { record: durable };
  }

  private async canonicalize(
    raw: SpawnSubagentInput,
    caller: SubagentCallerContext,
  ): Promise<CanonicalAdmission> {
    if (!raw || typeof raw !== 'object') throw new SubagentDomainError('invalid_input', 'input is required');
    const task = typeof raw.task === 'string' ? raw.task.trim() : '';
    if (!task || task.length > MAX_TASK_CHARS) {
      throw new SubagentDomainError('invalid_input', `task must be 1-${MAX_TASK_CHARS} characters`);
    }
    if (raw.mode !== 'wait' && raw.mode !== 'background') {
      throw new SubagentDomainError('invalid_input', 'mode must be wait or background');
    }
    if (raw.role !== undefined && (typeof raw.role !== 'string' || raw.role.length > MAX_ROLE_CHARS)) {
      throw new SubagentDomainError('invalid_input', `role may not exceed ${MAX_ROLE_CHARS} characters`);
    }
    if ('capability_profile' in raw || 'permission_grants' in raw) {
      throw new SubagentDomainError('invalid_input', SUBAGENT_INHERITED_CAPABILITIES_MESSAGE);
    }
    if (raw.retry_of_run_id !== undefined) {
      if (typeof raw.retry_of_run_id !== 'string' || !raw.retry_of_run_id) {
        throw new SubagentDomainError('invalid_input', 'retry_of_run_id must be a run id');
      }
      const retry = await this.requireAccessible(
        caller.parentSession.meta.workspace_id,
        caller.parentSession.meta.id,
        raw.retry_of_run_id,
      );
      if (!isSubagentTerminal(retry.status)) {
        throw new SubagentDomainError('invalid_input', 'retry_of_run_id must be terminal');
      }
    }
    const skills = [...new Set(raw.skills ?? [])].sort();
    if (!skills.every((name) => typeof name === 'string' && caller.resolveSkill(name))) {
      throw new SubagentDomainError('invalid_input', 'skills must be visible in the current workspace');
    }
    const registry = caller.visibleToolNames ?? [...await this.executions.resolveToolRegistrySnapshot(
      caller.parentSession.meta.workspace_id,
    )];
    let permissionCeiling: PermissionRule[];
    let permissionAuthorities: DelegatedPermissionAuthority[];
    if (this.isMaintenanceCaller(caller)) {
      const parent = caller.parentExecutionCaller!;
      const delegation = parent.subagent_delegation!.permission_ceiling;
      const allowed = parent.permission_ceiling.filter((rule) => rule.effect === 'allow')
        .flatMap((rule) => delegation.filter((d) => d.effect === 'allow').flatMap((d) =>
          subsumes(d.pattern, rule.pattern) ? [rule] : subsumes(rule.pattern, d.pattern) ? [d] : []));
      permissionCeiling = [...new Map([...allowed, ...parent.permission_ceiling.filter((rule) => rule.effect === 'deny')]
        .filter((rule) => !FORBIDDEN_SUBAGENT_TOOL_NAMES.has(parsePattern(rule.pattern).tool))
        .filter((rule) => registry.includes(parsePattern(rule.pattern).tool))
        .map((rule) => [rule.pattern, rule])).values()];
      permissionAuthorities = this.reviewMaintenanceGrants(permissionCeiling, caller);
    } else {
      const inherited = inheritExecutionPermissions({
        manager: await this.services.permissionManagerFor(caller.parentSession.meta.workspace_id),
        sourceSessionId: caller.parentSession.meta.id,
        visibleToolNames: registry,
      });
      permissionCeiling = inherited.ceiling;
      permissionAuthorities = inherited.authorities;
    }
    let visibleToolNames: string[];
    try {
      visibleToolNames = await this.executions.resolveToolManifest(
        caller.parentSession.meta.workspace_id,
        permissionCeiling,
      );
    } catch (error) {
      if (!(error instanceof AutonomousToolPolicyError)) throw error;
      throw subagentToolPolicyError(error);
    }
    const toolPolicyRevision = AUTONOMOUS_TOOL_POLICY_REVISION;
    const mutationCapable = permissionCeiling.some((rule) =>
      isMutationPattern(rule.pattern),
    );
    const budget = resolveBudget(raw.budget);
    const canonicalInput = {
      task,
      mode: raw.mode,
      fork_context: raw.fork_context === true,
      skills,
      ...(raw.role ? { role: raw.role } : {}),
      ...(raw.retry_of_run_id ? { retry_of_run_id: raw.retry_of_run_id } : {}),
    };
    const canonicalForDigest = {
      ...canonicalInput,
      budget,
    };
    const capabilityDigest = capabilityDigestForToolPolicy({
      permission_ceiling: permissionCeiling,
      visible_tool_names: visibleToolNames,
      tool_policy_revision: toolPolicyRevision,
    });
    return {
      input: canonicalInput,
      digest: sha256(stableStringify(canonicalForDigest)),
      legacyDigests: [],
      permissionCeiling,
      visibleToolNames,
      toolPolicyRevision,
      permissionAuthorities,
      workspaceMayBeModified: mutationCapable,
      budget,
      capabilityDigest,
      toolInput: canonicalForDigest,
    };
  }

  private async assertParentEligible(caller: SubagentCallerContext): Promise<void> {
    const parent = caller.parentSession;
    const snapshot = this.services.runs.list({
      session_id: parent.meta.id,
      include_terminal: true,
    }).find((run) => run.run_id === caller.parentRunId);
    const active =
      snapshot &&
      (snapshot.state === 'running' || snapshot.state === 'waiting_for_user');
    const interactiveEligible =
      parent.meta.type === 'interactive' &&
      snapshot?.kind === 'prompt' &&
      active;
    const executionCaller = caller.parentExecutionCaller;
    const maintenanceEligible =
      parent.meta.type === 'autonomous' &&
      snapshot?.kind === 'autonomous' &&
      active &&
      parent.meta.subagent_delegation !== undefined &&
      executionCaller?.source_run_id === caller.parentRunId &&
      executionCaller.source_session_id === parent.meta.id &&
      executionCaller.source_origin.kind === 'internal' &&
      executionCaller.source_origin.source_origin_kind === undefined &&
      executionCaller.subagent_delegation !== undefined;
    if (!interactiveEligible && !maintenanceEligible) {
      throw new SubagentDomainError(
        'parent_not_eligible',
        'spawn_subagent requires an active interactive prompt or opted-in maintenance root',
      );
    }
  }

  private isMaintenanceCaller(caller: SubagentCallerContext): boolean {
    return (
      caller.parentSession.meta.type === 'autonomous' &&
      caller.parentSession.meta.subagent_delegation !== undefined &&
      caller.parentExecutionCaller?.source_origin.kind === 'internal' &&
      caller.parentExecutionCaller.source_origin.source_origin_kind === undefined &&
      caller.parentExecutionCaller.subagent_delegation !== undefined
    );
  }

  private reviewMaintenanceGrants(
    ceiling: PermissionRule[],
    caller: SubagentCallerContext,
  ): DelegatedPermissionAuthority[] {
    const executionCaller = caller.parentExecutionCaller;
    const policy = executionCaller?.subagent_delegation;
    if (!executionCaller || !policy) {
      throw new SubagentDomainError(
        'parent_not_eligible',
        'maintenance root has no delegation authority',
      );
    }
    return ceiling.map((grant) => {
      const sourceRule = grant.effect === 'deny'
        ? executionCaller.permission_ceiling.find(
            (rule) =>
              rule.effect === 'deny' && rule.pattern === grant.pattern,
          )
        : executionCaller.permission_ceiling.find(
            (rule) =>
              rule.effect === 'allow' &&
              subsumes(rule.pattern, grant.pattern),
          );
      if (!sourceRule || (
        grant.effect === 'allow' &&
        !matchesAny(grant.pattern, policy.permission_ceiling)
      )) {
        throw new SubagentDomainError(
          'permission_denied',
          `maintenance delegation does not cover ${grant.pattern}`,
        );
      }
      const coveringAuthority = executionCaller.permission_authorities?.find(
        (authority) => authority.pattern === sourceRule.pattern,
      );
      return {
        pattern: grant.pattern,
        source: coveringAuthority?.source ?? 'frozen',
        ...(coveringAuthority?.gear ? { gear: coveringAuthority.gear } : {}),
        source_session_id:
          coveringAuthority?.source_session_id ?? caller.parentSession.meta.id,
      };
    });
  }

  private async materializeContext(
    canonical: CanonicalAdmission,
    caller: SubagentCallerContext,
  ): Promise<{
    messages: LLMMessage[];
    initialMessageDisplay: { message_index: number; text: string };
    system: SystemPromptSnapshot;
    provenance: ContextSnapshotProvenance;
  }> {
    const childPolicy = renderSubagentSystemContext({
      permissionPatterns: permissionPatternsForVisibleTools(
        canonical.permissionCeiling,
        canonical.visibleToolNames,
      ),
      deniedPermissionPatterns: canonical.permissionCeiling
        .filter((rule) => rule.effect === 'deny')
        .map((rule) => rule.pattern),
    });
    const task = renderSubagentTask({
      task: canonical.input.task,
      skills: canonical.input.skills,
      ...(canonical.input.role ? { role: canonical.input.role } : {}),
    });
    const now = new Date().toISOString();
    let messages: LLMMessage[] = [{ role: 'user', content: task }];
    let baseSystem = '';
    let boundary: ContextSnapshotProvenance['source_message_boundary'];
    if (canonical.input.fork_context) {
      const parentInput = this.services.runs.modelInputSnapshot(caller.parentRunId);
      if (!parentInput) {
        throw new SubagentDomainError(
          'parent_not_eligible',
          'the parent run model-input snapshot is no longer available',
        );
      }
      messages = [
        ...parentInput.messages,
        { role: 'user', content: task },
      ];
      baseSystem = parentInput.system;
      const last = parentInput.messages.at(-1);
      boundary = {
        prefix_message_count: parentInput.messages.length,
        prefix_last_message_hash: sha256(stableStringify(last ?? null)),
      };
    }
    const finalSystem = [baseSystem, childPolicy].filter(Boolean).join('\n\n');
    const system: SystemPromptSnapshot = {
      base: canonical.input.fork_context
        ? caller.parentSession.meta.system_prompt_snapshot.base
        : '',
      plugin_contributions: canonical.input.fork_context
        ? caller.parentSession.meta.system_prompt_snapshot.plugin_contributions.map((item) => ({ ...item }))
        : [],
      user_customization: canonical.input.fork_context
        ? caller.parentSession.meta.system_prompt_snapshot.user_customization
        : '',
      final_assembled: finalSystem,
      assembled_at: now,
    };
    const digest = sha256(stableStringify({ system: finalSystem, messages }));
    return {
      messages,
      system,
      initialMessageDisplay: {
        message_index: messages.length - 1,
        text: canonical.input.task,
      },
      provenance: {
        forked: canonical.input.fork_context,
        source_parent_session_id: caller.parentSession.meta.id,
        source_parent_run_id: caller.parentRunId,
        source_conversation_version: String(
          caller.parentSession.meta.current_conversation_version,
        ),
        ...(boundary ? { source_message_boundary: boundary } : {}),
        source_context_digest: digest,
        materialized_at: now,
      },
    };
  }

  private async assertAggregateLimits(
    store: SubagentStore,
    mode: 'wait' | 'background',
    parentRunId: string,
    requestedBudget: FrozenExecutionBudget,
  ): Promise<void> {
    const records = await store.list();
    const active = records.filter((record) => !isSubagentTerminal(record.status));
    const perRun = active.filter((record) => record.parent_run_id === parentRunId).length;
    if (perRun >= (envPositiveInt('A5_SUBAGENT_MAX_ACTIVE_PER_PARENT_RUN') ?? DEFAULT_MAX_ACTIVE_PER_PARENT_RUN)) {
      throw new SubagentDomainError('admission_rejected', 'parent run active child limit reached');
    }
    if (
      mode === 'background' &&
      active.filter((record) => record.mode === 'background').length >=
        (envPositiveInt('A5_SUBAGENT_MAX_BACKGROUND_PER_SESSION') ?? DEFAULT_MAX_BACKGROUND_PER_SESSION)
    ) {
      throw new SubagentDomainError('admission_rejected', 'parent session background child limit reached');
    }
    if (
      active.filter((record) => record.status === 'queued' || record.status === 'admitting').length >=
      (envPositiveInt('A5_SUBAGENT_MAX_QUEUED_PER_SESSION') ?? DEFAULT_MAX_QUEUED_PER_SESSION)
    ) {
      throw new SubagentDomainError('admission_rejected', 'parent session queued child limit reached');
    }
    const aggregateLimit =
      envPositiveInt('A5_SUBAGENT_MAX_AGGREGATE_MODEL_TOKENS') ??
      DEFAULT_MAX_AGGREGATE_MODEL_TOKENS;
    const accountedTokens = accountedModelTokensForRoot(records, parentRunId);
    if (
      requestedBudget.max_model_tokens !== undefined &&
      accountedTokens + requestedBudget.max_model_tokens > aggregateLimit
    ) {
      throw new SubagentDomainError(
        'admission_rejected',
        'root run aggregate model-token budget reached',
      );
    }
  }

  /**
   * Persist a truncated child's COMPLETE final text next to its session so the
   * parent can read it back. Returns the workspace-relative
   * path, or `null` when there is nothing to write or the write failed.
   *
   * Best-effort by contract: a failure here must not fail the child's
   * terminal commit. The caller then omits `full_result_ref` entirely — claiming
   * a path that does not exist would be worse than admitting the preview is all
   * we have.
 */
  private async persistFullResult(
    workspaceId: string,
    sessionId: string,
    fullText: string,
  ): Promise<string | null> {
    try {
      const session = await this.services.sessions.load(workspaceId, 'autonomous', sessionId);
      const archive = await session.writeFinalResult(fullText);
      return archive.relativePath;
    } catch (error) {
      await this.reportFullResultPersistError(workspaceId, sessionId, error);
      return null;
    }
  }

  private async reportFullResultPersistError(
    workspaceId: string,
    sessionId: string,
    error: unknown,
  ): Promise<void> {
    const writer = typeof this.services.pickLog === 'function'
      ? await this.services.pickLog(workspaceId).catch(() => null)
      : null;
    await logErrorBestEffort(writer, {
      kind: 'autonomous',
      source: 'harness',
      workspaceId,
      sessionId,
      fields: {
        phase: 'subagent_full_result_persist',
        child_session_id: sessionId,
      },
    }, error);
  }

  private async commitTerminal(
    store: SubagentStore,
    runId: string,
    completion: AgentExecutionCompletion,
  ): Promise<void> {
    await store.withCompletionDelivery(async () => {
      const maxChars = envPositiveInt('A5_SUBAGENT_RESULT_PREVIEW_CHARS') ?? DEFAULT_RESULT_CHARS;
      const full = completion.final_text;
      const truncated = full !== undefined && full.length > maxChars;
      const completionSequence = await store.nextCompletionSequence();
      // Write the full text BEFORE committing the record: the ref must never be
      // visible before the file it points at exists.
      const existing = await store.get(runId);
      const fullResultPath =
        truncated && full !== undefined && existing?.session_id
          ? await this.persistFullResult(existing.workspace_id, existing.session_id, full)
          : null;
      const record = await store.commitTerminal(runId, (current) => ({
        ...current,
        status: completion.status,
        queue_reason: undefined,
        ...(full !== undefined ? { final_text: truncate(full, maxChars) } : {}),
        truncated,
        // `workspace_file` supersedes the old `child_session` ref, which named a
        // session no tool could read.
        ...(truncated && fullResultPath
          ? { full_result_ref: { kind: 'workspace_file' as const, path: fullResultPath } }
          : {}),
        ...(completion.error ? { error: completion.error } : {}),
        usage: completion.usage,
        side_effects: {
          workspace_may_be_modified: completion.workspace_may_be_modified,
          completed_tool_calls: completion.usage.tool_calls,
        },
        ended_at: new Date().toISOString(),
        stop_reason: completion.stop_reason,
        ...completionEventUpdate(current, completionSequence),
      }));
      this.parentByRun.delete(runId);
      this.notifyChanged(record.workspace_id, record.parent_session_id, runId, record.status);
      await this.enqueueCompletionUnlocked(store, record);
    });
  }

  private async enqueueCompletionUnlocked(
    store: SubagentStore,
    record: SubagentRunRecord,
  ): Promise<void> {
    const event = record.completion_event;
    if (
      record.mode !== 'background' ||
      !event ||
      event.consumed_at ||
      event.suppressed_at ||
      this.enqueuedCompletionEvents.has(event.event_id)
    ) {
      return;
    }
    let parent;
    try {
      parent = await this.services.sessions.findMetaById(
        record.workspace_id,
        record.parent_session_id,
      );
    } catch (error) {
      await this.reportCompletionDeliveryError(
        record.workspace_id,
        record.parent_session_id,
        error,
        'parent_lookup',
      );
      throw error;
    }
    if (!parent || !this.services.isWorkspaceOpen(record.workspace_id)) return;
    const parentRun = this.services.runs.list({
      session_id: record.parent_session_id,
      include_terminal: true,
    }).find((run) => run.run_id === record.parent_run_id);
    if (parentRun?.state === 'cancelled' || parentRun?.state === 'failed') {
      await this.suppressCompletionEventsUnlocked(
        store,
        record.parent_session_id,
        record.parent_run_id,
      );
      return;
    }

    this.enqueuedCompletionEvents.set(event.event_id, {
      workspaceId: record.workspace_id,
      parentSessionId: record.parent_session_id,
    });
    this.services.steeringQueue.push(record.parent_session_id, {
      message: {
        from: 'subagent',
        content: renderSubagentCompletion({
          eventId: event.event_id,
          runId: record.run_id,
          status: record.status,
          ...(record.final_text ? { result: record.final_text } : {}),
          ...(record.error ? { error: record.error.message } : {}),
        }),
      },
      arrived_at: event.committed_at,
      source: 'subagent_completion',
      completion_event_id: event.event_id,
      ...(event.causal_trace
        ? { causal_trace: { ...event.causal_trace } }
        : {}),
    });
  }

  private async waitOne(
    workspaceId: string,
    parentSessionId: string,
    runId: string,
    timeoutMs?: number,
    abort?: AbortSignal,
  ): Promise<SubagentResult> {
    const waited = await this.wait(
      workspaceId,
      parentSessionId,
      { run_ids: [runId], strategy: 'all', ...(timeoutMs ? { timeout_ms: timeoutMs } : {}) },
      abort,
    );
    const result = waited.results[0];
    if (!result || !isSubagentTerminal(result.status)) {
      throw new SubagentDomainError('admission_rejected', 'wait ended before the child reached terminal state');
    }
    return result as SubagentResult;
  }

  private async requireAccessible(
    workspaceId: string,
    parentSessionId: string,
    runId: string,
  ): Promise<SubagentRunRecord> {
    const store = await this.storeFor(workspaceId, parentSessionId);
    const record = await store.get(runId);
    if (
      !record ||
      record.workspace_id !== workspaceId ||
      record.parent_session_id !== parentSessionId
    ) {
      throw new SubagentDomainError('child_not_accessible', 'child is not owned by this parent session');
    }
    this.remember(record);
    return record;
  }

  private async ensureRecordToolManifest(
    record: SubagentRunRecord,
    registeredToolNames?: ReadonlySet<string>,
  ): Promise<SubagentRunRecord> {
    if (
      record.tool_policy_revision !== undefined &&
      (!Number.isInteger(record.tool_policy_revision) ||
        record.tool_policy_revision < 1 ||
        record.tool_policy_revision > AUTONOMOUS_TOOL_POLICY_REVISION)
    ) {
      throw new SubagentDomainError(
        'admission_rejected',
        'unsupported autonomous tool policy revision',
      );
    }
    let visibleToolNames: string[];
    try {
      visibleToolNames = await this.executions.resolveToolManifest(
        record.workspace_id,
        record.permission_ceiling,
        record.visible_tool_names,
        registeredToolNames,
      );
    } catch (error) {
      if (!(error instanceof AutonomousToolPolicyError)) throw error;
      throw subagentToolPolicyError(error);
    }
    // Restore intentionally revalidates even fully migrated records. A sweep
    // supplies one shared registry snapshot so this gate stays O(S), not O(N·S).
    if (
      record.visible_tool_names &&
      record.tool_policy_revision !== undefined
    ) {
      return record;
    }
    const toolPolicyRevision =
      record.tool_policy_revision ?? AUTONOMOUS_TOOL_POLICY_REVISION;
    const capabilityDigest = capabilityDigestForToolPolicy({
      permission_ceiling: record.permission_ceiling,
      visible_tool_names: visibleToolNames,
      tool_policy_revision: toolPolicyRevision,
    });
    const store = await this.storeFor(
      record.workspace_id,
      record.parent_session_id,
    );
    return store.update(record.run_id, (current) => ({
      ...current,
      visible_tool_names: [...visibleToolNames],
      tool_policy_revision: toolPolicyRevision,
      resolved_capability_digest: capabilityDigest,
    }));
  }

  private async locateRecord(workspaceId: string, runId: string): Promise<SubagentRunRecord | null> {
    const known = this.parentByRun.get(runId);
    if (known?.workspaceId === workspaceId) {
      return (await this.storeFor(workspaceId, known.parentSessionId)).get(runId);
    }
    const parents = [
      ...(await this.services.sessions.list(workspaceId, 'interactive')),
      ...(await this.services.sessions.list(workspaceId, 'autonomous')),
    ];
    for (const parent of parents) {
      const record = await (await this.storeFor(workspaceId, parent.id)).get(runId);
      if (record) {
        this.remember(record);
        return record;
      }
    }
    return null;
  }

  private async storeFor(workspaceId: string, parentSessionId: string): Promise<SubagentStore> {
    const key = `${workspaceId}\0${parentSessionId}`;
    const existing = this.stores.get(key);
    if (existing) return existing;
    const workspace = await this.services.workspaces.findById(workspaceId);
    if (!workspace) throw new SubagentDomainError('child_not_accessible', 'workspace not found');
    const parentMeta = await this.services.sessions.findMetaById(
      workspaceId,
      parentSessionId,
    );
    if (!parentMeta) {
      throw new SubagentDomainError(
        'child_not_accessible',
        'parent session not found',
      );
    }
    const store = new SubagentStore(
      workspace.root,
      parentSessionId,
      parentMeta.type,
      (error, phase) => this.reportStoreMaintenanceError(
        workspaceId,
        parentSessionId,
        error,
        phase,
      ),
    );
    this.stores.set(key, store);
    return store;
  }

  private remember(record: SubagentRunRecord): void {
    if (isSubagentTerminal(record.status)) {
      this.parentByRun.delete(record.run_id);
      return;
    }
    this.parentByRun.set(record.run_id, {
      workspaceId: record.workspace_id,
      parentSessionId: record.parent_session_id,
    });
  }

  private async logEvent(
    workspaceId: string,
    event: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    if (typeof this.services.pickLog !== 'function') return;
    const logger = await this.services.pickLog(workspaceId).catch(() => null);
    if (!logger) return;
    await logger.write({
      level: event === 'subagent.idempotency_conflict' ? 'warn' : 'info',
      source: 'harness',
      event,
      fields: { workspace_id: workspaceId, ...fields },
    }).catch(() => undefined);
  }

  private async reportStoreMaintenanceError(
    workspaceId: string,
    parentSessionId: string,
    error: unknown,
    phase: 'index_rebuild' | 'journal_cleanup',
  ): Promise<void> {
    const writer = typeof this.services.pickLog === 'function'
      ? await this.services.pickLog(workspaceId).catch(() => null)
      : null;
    await logErrorBestEffort(writer, {
      kind: 'autonomous',
      source: 'harness',
      workspaceId,
      sessionId: parentSessionId,
      fields: {
        phase: `subagent_store_${phase}`,
        parent_session_id: parentSessionId,
      },
    }, error);
  }

  private async reportCompletionDeliveryError(
    workspaceId: string,
    parentSessionId: string,
    error: unknown,
    phase: 'parent_lookup' | 'recovery_parent_load',
  ): Promise<void> {
    const writer = typeof this.services.pickLog === 'function'
      ? await this.services.pickLog(workspaceId).catch(() => null)
      : null;
    await logErrorBestEffort(writer, {
      kind: 'autonomous',
      source: 'harness',
      workspaceId,
      sessionId: parentSessionId,
      fields: {
        phase: `subagent_completion_${phase}`,
        parent_session_id: parentSessionId,
      },
    }, error);
  }

  private projectSnapshots(snapshots: SubagentSnapshot[]): SubagentSnapshot[] {
    let remaining = envPositiveInt('A5_SUBAGENT_RESULT_PREVIEW_CHARS') ?? DEFAULT_RESULT_CHARS;
    return snapshots.map((snapshot) => {
      const text = snapshot.final_text;
      if (text === undefined) return snapshot;
      if (text.length <= remaining) {
        remaining -= text.length;
        return snapshot;
      }
      const projected = remaining > 0 ? truncate(text, remaining) : '';
      remaining = 0;
      // This is a *second*, list-budget truncation on top of the per-record one.
      // A record whose own commit did not truncate has no `final_result.txt`, so
      // we cannot synthesize a `workspace_file` ref here — only carry forward one
      // the record already earned. The legacy `child_session` fallback is not
      // reinstated: it named a session nothing could read.
      return {
        ...snapshot,
        final_text: projected,
        truncated: true,
      };
    });
  }

  private notifyChanged(
    workspaceId: string,
    parentSessionId: string,
    runId: string,
    status: string,
  ): void {
    const payload = {
      workspace_id: workspaceId,
      parent_session_id: parentSessionId,
      run_id: runId,
      status,
    };
    this.emit('changed', payload);
    this.services.emit('subagent.changed', payload);
  }
}

/** Terminal usage plus non-terminal reservations for one root prompt run. */
export function accountedModelTokensForRoot(
  records: readonly SubagentRunRecord[],
  rootRunId: string,
): number {
  return records
    .filter((record) => record.root_run_id === rootRunId)
    .reduce(
      (sum, record) => sum + (
        isSubagentTerminal(record.status)
          ? record.usage?.model_tokens ?? 0
          : record.budget.max_model_tokens ?? 0
      ),
      0,
    );
}

function completionEventUpdate(
  record: SubagentRunRecord,
  deliverySequence: number | undefined,
): { completion_event?: SubagentCompletionEvent } {
  if (
    record.mode !== 'background' ||
    record.completion_delivery_version !== 1 ||
    deliverySequence === undefined
  ) {
    return {};
  }
  return {
    completion_event: {
      event_id: completionEventId(record.run_id),
      delivery_sequence: deliverySequence,
      ...(record.causal_trace
        ? { causal_trace: { ...record.causal_trace } }
        : {}),
      committed_at: new Date().toISOString(),
      ...(record.completion_delivery_suppressed_at
        ? {
            suppressed_at: record.completion_delivery_suppressed_at,
            suppression_reason:
              record.completion_delivery_suppression_reason ??
              'parent_cancelled_or_failed',
          }
        : {}),
    },
  };
}

function compareCompletionDeliveryOrder(
  left: SubagentRunRecord,
  right: SubagentRunRecord,
): number {
  const leftEvent = left.completion_event!;
  const rightEvent = right.completion_event!;
  if (
    leftEvent.delivery_sequence !== undefined &&
    rightEvent.delivery_sequence !== undefined
  ) {
    return leftEvent.delivery_sequence - rightEvent.delivery_sequence;
  }
  return leftEvent.committed_at.localeCompare(rightEvent.committed_at) ||
    leftEvent.event_id.localeCompare(rightEvent.event_id);
}

function publicHandle(record: SubagentRunRecord): SpawnedSubagentHandle {
  return {
    run_id: record.run_id,
    session_id: record.session_id!,
    status: (record.status === 'admitting' ? 'queued' : record.status) as SubagentPublicStatus,
    mode: record.mode,
    created_at: record.created_at,
  };
}

function publicSnapshot(record: SubagentRunRecord): SubagentSnapshot {
  if (record.status === 'admitting') {
    throw new SubagentDomainError('admission_rejected', 'child admission is not yet public');
  }
  return {
    run_id: record.run_id,
    session_id: record.session_id,
    parent_run_id: record.parent_run_id,
    parent_session_id: record.parent_session_id,
    spawn_tool_call_id: record.spawn_tool_call_id,
    task_preview: record.task_preview,
    mode: record.mode,
    status: record.status,
    ...(record.queue_reason ? { queue_reason: record.queue_reason } : {}),
    ...(record.final_text !== undefined ? { final_text: record.final_text } : {}),
    truncated: record.truncated === true,
    ...(record.full_result_ref ? { full_result_ref: record.full_result_ref } : {}),
    ...(isSubagentTerminal(record.status) && record.session_id
      ? {
          result_target: {
            parent_session_id: record.parent_session_id,
            run_id: record.run_id,
          },
        }
      : {}),
    ...(record.error ? { error: record.error } : {}),
    ...(record.usage ? { usage: record.usage } : {}),
    ...(record.stop_reason ? { stop_reason: record.stop_reason } : {}),
    workspace_may_be_modified:
      record.side_effects?.workspace_may_be_modified ?? false,
    created_at: record.created_at,
    ...(record.started_at ? { started_at: record.started_at } : {}),
    ...(record.ended_at ? { ended_at: record.ended_at } : {}),
    budget: { ...record.budget },
    permission_ceiling: cloneRules(record.permission_ceiling),
    ...(record.visible_tool_names
      ? { visible_tool_names: [...record.visible_tool_names] }
      : {}),
    ...(record.tool_policy_revision !== undefined
      ? { tool_policy_revision: record.tool_policy_revision }
      : {}),
  };
}

function completionEventId(runId: string): string {
  return `subagent-completion:${runId}`;
}

function runIdFromCompletionEvent(eventId: string): string | null {
  const prefix = 'subagent-completion:';
  const runId = eventId.startsWith(prefix) ? eventId.slice(prefix.length) : '';
  return /^[A-Za-z0-9_-]+$/.test(runId) ? runId : null;
}

function resolveBudget(input: SpawnSubagentInput['budget']): FrozenExecutionBudget {
  const maxDeadline = envPositiveInt('A5_SUBAGENT_MAX_DEADLINE_MS') ?? MAX_DEADLINE_MS;
  const maxTokens = envPositiveInt('A5_SUBAGENT_MAX_MODEL_TOKENS') ?? MAX_MODEL_TOKENS;
  const maxTools = envPositiveInt('A5_SUBAGENT_MAX_TOOL_CALLS') ?? MAX_TOOL_CALLS;
  const defaultDeadline =
    envPositiveInt('A5_SUBAGENT_DEFAULT_DEADLINE_MS') ?? DEFAULT_DEADLINE_MS;
  const defaultTokens = envPositiveInt('A5_SUBAGENT_DEFAULT_MODEL_TOKENS');
  const defaultTools =
    envPositiveInt('A5_SUBAGENT_DEFAULT_TOOL_CALLS') ?? DEFAULT_TOOL_CALLS;
  return {
    deadline_ms: clampPositive(input?.deadline_ms, defaultDeadline, maxDeadline),
    ...optionalBudgetValue(input?.max_model_tokens, defaultTokens, maxTokens),
    max_tool_calls: clampPositive(input?.max_tool_calls, defaultTools, maxTools),
  };
}

function optionalBudgetValue(
  value: number | undefined,
  fallback: number | undefined,
  max: number,
): { max_model_tokens?: number } {
  const effective = value ?? fallback;
  if (effective === undefined) return {};
  return { max_model_tokens: clampPositive(effective, effective, max) };
}

function clampPositive(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return Math.min(fallback, max);
  if (!Number.isInteger(value) || value <= 0) {
    throw new SubagentDomainError('invalid_input', 'budget values must be positive integers');
  }
  return Math.min(value, max);
}

function cloneRules(rules: readonly PermissionRule[]): PermissionRule[] {
  return rules.map((rule) => ({ ...rule }));
}

function receiptToolPolicy(
  canonical: CanonicalAdmission,
): Pick<
  SubagentAdmissionReceipt,
  | 'visible_tool_names'
  | 'tool_policy_revision'
  | 'resolved_capability_digest'
> {
  return {
    visible_tool_names: [...canonical.visibleToolNames],
    tool_policy_revision: canonical.toolPolicyRevision,
    resolved_capability_digest: canonical.capabilityDigest,
  };
}

function matchesCanonicalReceipt(
  receipt: SubagentAdmissionReceipt,
  canonical: CanonicalAdmission,
): boolean {
  return (
    receipt.canonical_spec_digest === canonical.digest ||
    (receipt.visible_tool_names === undefined &&
      canonical.legacyDigests.includes(receipt.canonical_spec_digest))
  );
}

function subagentToolPolicyError(
  error: AutonomousToolPolicyError,
): SubagentDomainError {
  const code = error.reason === 'unknown_tool'
    ? 'unknown_tool'
    : error.reason === 'forbidden_tool'
      ? 'forbidden_tool'
      : 'admission_rejected';
  return new SubagentDomainError(code, error.message);
}

function isMutationPattern(pattern: string): boolean {
  try {
    const tool = parsePattern(pattern).tool.toLowerCase();
    return (
      tool === 'bash' ||
      tool.includes('write') ||
      tool.includes('edit') ||
      tool.includes('delete') ||
      tool.includes('update') ||
      tool.includes('mutate') ||
      tool.includes('apply_patch')
    );
  } catch {
    return true;
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function normalizeTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new SubagentDomainError('invalid_input', 'timeout_ms must be a non-negative integer');
  }
  return value;
}

function waitBackstopTimeout(records: readonly SubagentRunRecord[]): number {
  const now = Date.now();
  const latestDeadline = records.reduce((latest, record) => {
    const createdAt = Date.parse(record.created_at);
    const base = Number.isFinite(createdAt) ? createdAt : now;
    return Math.max(
      latest,
      base + record.budget.deadline_ms + WAIT_FINALIZATION_GRACE_MS,
    );
  }, now);
  return Math.max(1, Math.min(MAX_WAIT_BACKSTOP_MS, latestDeadline - now));
}

function canonicalCancelReason(reason: string): string {
  const trimmed = reason.trim();
  return trimmed ? `subagent_cancelled:${truncate(trimmed, 200)}` : 'subagent_cancelled';
}

function encodeCursor(createdAt: string, runId: string): string {
  return Buffer.from(JSON.stringify({ created_at: createdAt, run_id: runId })).toString('base64url');
}

function decodeCursor(value: string | undefined): { created_at: string; run_id: string } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof parsed['created_at'] !== 'string' || typeof parsed['run_id'] !== 'string') {
      throw new Error('invalid cursor');
    }
    return { created_at: parsed['created_at'], run_id: parsed['run_id'] };
  } catch {
    throw new SubagentDomainError('invalid_input', 'invalid cursor');
  }
}
