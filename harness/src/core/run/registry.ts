import {
  computeBackoffDelay,
  runRetryBackoffFromEnv,
  type BackoffParams,
  type LLMMessage,
} from '@a5/sdk';
import { envPositiveInt } from '../../shared/env.js';
import { prefixedId } from '../../shared/ids.js';
import {
  KeyedSerialQueue,
  settlesWithin,
} from '../../shared/with-timeout.js';
import type { Session } from '../session/persister.js';
import type { GuardScope } from '../../react/error/guarded.js';
import { RunBroadcaster } from './broadcast.js';
import { InteractionCoordinator } from './interaction.js';
import { serializeRunError } from './error.js';
import { RunPersistence } from './persist.js';
import { proposalSessionDelivery } from '../proposals/session-source.js';
import {
  isExecutingState,
  isTerminalState,
  type AdmitRunSpec,
  type AdmittedRun,
  type AdmissionJournal,
  type AdmissionReceipt,
  type AttachRunResult,
  type ConnectionRef,
  type DrainOutcome,
  type DrainTarget,
  type DuplicateAdmission,
  type ExternalAdmissionLease,
  type ExternalAdmissionRollbackPermit,
  type ExternalRunRegistration,
  type InteractionRespondResult,
  type RunCancelResult,
  type RunCompletion,
  type RunKind,
  type RunSnapshot,
  type RunState,
  type SerializedRunError,
  type SessionDeleteOutcome,
  type SessionDeletePermit,
} from './types.js';

export const DEFAULT_RUN_RETAIN_TERMINAL = 32;
const ARCHIVED_SESSION_TOMBSTONE_LIMIT = 1_024;
/** Bound retry latency while a drain is actively waiting on run.released. */
const DRAIN_TERMINAL_RETRY_MAX_DELAY_MS = 100;

export interface RunModelInputSnapshot {
  messages: LLMMessage[];
  system: string;
  request_index: number;
  captured_at: string;
}

interface RunRegistryDeps {
  persistence: RunPersistence;
  loadSession(sessionId: string): Promise<Session>;
  isWorkspaceOpen(workspaceId: string): boolean;
  isCompacting(sessionId: string): boolean;
  onCompactState?(sessionId: string, compacting: boolean): void;
  proposalActivationIdFor?(workspaceId: string): string | null;
  onProposalSessionDelivery?(
    workspaceId: string,
    sessionId: string,
    requestNonce: string,
  ): void;
  reportError?(error: unknown, scope: GuardScope): void | Promise<void>;
  log?(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, unknown>,
  ): void | Promise<void>;
}

interface SessionState {
  executing: string | null;
  queued: string | null;
  epoch: number;
  runSetGeneration: number;
  gate: 'open' | 'archiving' | 'archived';
  gateGeneration: number;
}

interface InternalRun {
  snapshot: RunSnapshot;
  execute: AdmitRunSpec<unknown>['execute'];
  controller: AbortController;
  broadcaster: RunBroadcaster;
  interactions: InteractionCoordinator;
  completion: Promise<RunCompletion<unknown>>;
  resolveCompletion(value: RunCompletion<unknown>): void;
  released: Promise<void>;
  resolveReleased(): void;
  session: Session;
  terminalCommitting: boolean;
  terminalCommitAttempts: number;
  terminalRetry: NodeJS.Timeout | null;
  /** Active drain scopes that own and expedite this run's terminal retry. */
  terminalDrainOwners: number;
  terminalIntent?: TerminalCommitIntent;
  journalPresent: boolean;
  executeStarted: boolean;
  completionEffectsPending?: boolean;
  promotionEligible: boolean;
}

interface TerminalCommitIntent {
  state: 'completed' | 'failed' | 'cancelled';
  stopReason?: string;
  result?: unknown;
  error?: SerializedRunError;
}

interface ExternalRecord {
  snapshot: RunSnapshot;
  registration: ExternalRunRegistration;
  supervisorSessionId?: string;
  broadcaster: RunBroadcaster;
  released: Promise<void>;
  releasedFlag: boolean;
  cancelRequested: boolean;
}

interface ExternalLeaseRecord {
  lease: ExternalAdmissionLease;
  controller: AbortController;
  resolveReleased(): void;
  released: Promise<void>;
  releasedFlag: boolean;
  cancelOnSessionStop?: boolean;
}

interface PendingAdmissionRecord {
  admission_id: string;
  workspace_id: string;
  session_id: string;
  kind: Exclude<RunKind, 'autonomous'>;
  released: Promise<void>;
  resolveReleased(): void;
}

interface WorkspaceGate {
  state: 'open' | 'draining' | 'closed';
  generation: number;
}

interface DeleteOperation {
  hard: boolean;
  generation: number;
  promise: Promise<SessionDeleteOutcome<unknown>>;
}

export class RunAdmissionError extends Error {
  constructor(
    public readonly reason:
      | 'compact_in_flight'
      | 'turn_in_flight'
      | 'session_archiving'
      | 'session_not_found'
      | 'workspace_closing'
      | 'workspace_not_active'
      | 'proposal_source_unavailable'
      | 'daemon_shutting_down',
  ) {
    super(reason);
    this.name = 'RunAdmissionError';
  }
}

export class RunRegistry {
  private readonly releaseListeners = new Set<(snapshot: RunSnapshot) => void>();

  onReleased(listener: (snapshot: RunSnapshot) => void): () => void {
    this.releaseListeners.add(listener);
    return () => this.releaseListeners.delete(listener);
  }

  private readonly runs = new Map<string, InternalRun>();
  /** Latest complete request input for active runs; never persisted across restart. */
  private readonly modelInputs = new Map<string, RunModelInputSnapshot>();
  private readonly externalRuns = new Map<string, ExternalRecord>();
  private readonly sessionStates = new Map<string, SessionState>();
  private readonly archivedSessionIds = new Set<string>();
  private readonly sessionLocks = new KeyedSerialQueue<string>();
  private readonly connections = new Map<string, ConnectionRef>();
  private readonly externalLeases = new Map<string, ExternalLeaseRecord>();
  private readonly pendingAdmissions = new Map<string, PendingAdmissionRecord>();
  private readonly leasesByWorkspace = new Map<string, Set<string>>();
  private readonly leasesBySession = new Map<string, Set<string>>();
  /** External preparation indexed by its interactive supervisor as well as its child session. */
  private readonly leasesBySupervisorSession = new Map<string, Set<string>>();
  private readonly workspaceGates = new Map<string, WorkspaceGate>();
  private readonly terminalOrderByWorkspace = new Map<string, string[]>();
  private readonly deleteOperations = new Map<string, DeleteOperation>();
  private globalAccepting = true;
  private readonly terminalLimit: number;
  private readonly retryBackoff: BackoffParams;

  constructor(private readonly deps: RunRegistryDeps) {
    this.terminalLimit =
      envPositiveInt('A5_RUN_RETAIN_TERMINAL') ??
      DEFAULT_RUN_RETAIN_TERMINAL;
    this.retryBackoff = runRetryBackoffFromEnv();
  }

  broadcastSessionMetadata(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    return this.broadcastSessionNotification(sessionId, method, params);
  }

  get daemonInstanceId(): string {
    return this.deps.persistence.daemonInstanceId;
  }

  get persistence(): RunPersistence {
    return this.deps.persistence;
  }

  registerConnection(connection: ConnectionRef): void {
    this.connections.set(connection.connection_id, connection);
  }

  updateConnectionCapabilities(
    connectionId: string,
    capabilities: ConnectionRef['capabilities'],
  ): void {
    const connection = this.connections.get(connectionId);
    if (connection) connection.capabilities = { ...capabilities };
  }

  connection(connectionId: string): ConnectionRef | null {
    return this.connections.get(connectionId) ?? null;
  }

  detachConnection(connectionId: string): void {
    this.connections.delete(connectionId);
    for (const run of this.runs.values()) {
      run.broadcaster.detachConnection(connectionId);
    }
    for (const run of this.externalRuns.values()) {
      run.broadcaster.detachConnection(connectionId);
    }
  }

  /**
   * Capture the exact post-context-pipeline input used by an active model
   * request. A spawn tool produced by that request can fork this immutable
   * prefix without copying the spawn response itself.
 */
  recordModelInput(
    runId: string,
    snapshot: Omit<RunModelInputSnapshot, 'captured_at'>,
  ): boolean {
    const run = this.runs.get(runId) ?? this.externalRuns.get(runId);
    if (!run || isTerminalState(run.snapshot.state)) return false;
    this.modelInputs.set(runId, {
      ...structuredClone(snapshot),
      captured_at: new Date().toISOString(),
    });
    return true;
  }

  modelInputSnapshot(runId: string): RunModelInputSnapshot | null {
    const snapshot = this.modelInputs.get(runId);
    return snapshot ? structuredClone(snapshot) : null;
  }

  async admit<T>(
    spec: AdmitRunSpec<T>,
    loadedSession?: Session,
  ): Promise<AdmittedRun<T> | DuplicateAdmission> {
    if (
      spec.kind === 'prompt' &&
      !spec.requestNonce &&
      this.deps.proposalActivationIdFor
    ) {
      spec = {
        ...spec,
        requestNonce: `core-session:${prefixedId('delivery')}`,
      };
    }
    // Register before the first await. A workspace/global drain can then wait
    // for an RPC that crossed the gate but has not yet published its run.
    this.assertAdmissionOpen(spec.workspaceId, spec.sessionId);
    const pendingAdmission = this.registerPendingAdmission(
      spec.workspaceId,
      spec.sessionId,
      spec.kind,
    );
    try {
      const session =
        loadedSession ?? (await this.deps.loadSession(spec.sessionId));
      return await this.withSessionLock(spec.sessionId, async () => {
        this.assertAdmissionOpen(spec.workspaceId, spec.sessionId);
      if (session.meta.workspace_id !== spec.workspaceId) {
        throw new RunAdmissionError('session_not_found');
      }
      if (!this.deps.isWorkspaceOpen(spec.workspaceId)) {
        throw new RunAdmissionError('workspace_not_active');
      }

      const state = this.sessionState(spec.sessionId);
      if (
        spec.kind === 'compact' &&
        (state.executing !== null ||
          state.queued !== null ||
          this.deps.isCompacting(spec.sessionId))
      ) {
        throw new RunAdmissionError(
          this.deps.isCompacting(spec.sessionId)
            ? 'compact_in_flight'
            : 'turn_in_flight',
        );
      }
      if (
        (spec.kind === 'autoflush' || spec.requireIdle === true) &&
        (state.executing !== null || state.queued !== null)
      ) {
        throw new RunAdmissionError('turn_in_flight');
      }
      if (
        spec.kind === 'prompt' &&
        (this.deps.isCompacting(spec.sessionId) ||
          (state.executing
            ? this.runs.get(state.executing)?.snapshot.kind === 'compact'
            : false))
      ) {
        throw new RunAdmissionError('compact_in_flight');
      }

      if (spec.requestNonce) {
        const existing = await this.deps.persistence.readReceipt(
          session,
          spec.requestNonce,
        );
        if (existing?.admission_state === 'accepted') {
          return {
            duplicate: true,
            run_id: existing.run_id,
            receipt: existing,
          };
        }
        if (existing?.admission_state === 'preparing') {
          const journal = await this.deps.persistence.readJournal(
            session,
            existing.run_id,
          );
          if (journal) {
            const repaired = {
              ...existing,
              admission_state: 'accepted' as const,
            };
            await this.deps.persistence.writeReceipt(session, repaired);
            return {
              duplicate: true,
              run_id: repaired.run_id,
              receipt: repaired,
            };
          }
          await this.deps.persistence.removeReceipt(session, spec.requestNonce);
        }
      }

      const runId = prefixedId('run');
      const admittedAt = new Date().toISOString();
      const initialState: 'queued' | 'running' =
        state.executing === null ? 'running' : 'queued';
      const journal: AdmissionJournal = {
        run_id: runId,
        kind: spec.kind,
        state: initialState,
        admitted_at: admittedAt,
        ...(spec.requestNonce
          ? { request_nonce: spec.requestNonce }
          : {}),
        daemon_instance_id: this.daemonInstanceId,
        turn_id: null,
        ...(spec.admissionPayload?.user_text !== undefined
          ? { user_text: spec.admissionPayload.user_text }
          : {}),
        ...(spec.admissionPayload?.display_text !== undefined
          ? { display_text: spec.admissionPayload.display_text }
          : {}),
        ...(spec.admissionPayload?.display_context !== undefined
          ? { display_context: spec.admissionPayload.display_context }
          : {}),
      };
      let receipt: AdmissionReceipt | null = null;
      if (spec.requestNonce) {
        receipt = {
          request_nonce: spec.requestNonce,
          run_id: runId,
          daemon_instance_id: this.daemonInstanceId,
          admitted_at: admittedAt,
          admission_state: 'preparing',
          state: initialState,
          ended_at: null,
          stop_reason: null,
        };
        const created = await this.deps.persistence.createPreparingReceipt(
          session,
          receipt,
        );
        if (created === 'exists') {
          const existing = await this.deps.persistence.readReceipt(
            session,
            spec.requestNonce,
          );
          if (existing) {
            return {
              duplicate: true,
              run_id: existing.run_id,
              receipt: existing,
            };
          }
          throw new Error('receipt creation raced without a readable receipt');
        }
      }
      try {
        await this.deps.persistence.writeJournal(session, journal);
      } catch (err) {
        if (spec.requestNonce) {
          await this.deps.persistence
            .removeReceipt(session, spec.requestNonce)
            .catch(() => undefined);
        }
        throw err;
      }
      if (receipt) {
        receipt = { ...receipt, admission_state: 'accepted' };
        await this.promoteReceiptBeforeCommit(session, receipt, spec.workspaceId);
      }

      let resolveCompletion!: (value: RunCompletion<unknown>) => void;
      const completion = new Promise<RunCompletion<unknown>>((resolve) => {
        resolveCompletion = resolve;
      });
      let resolveReleased!: () => void;
      const released = new Promise<void>((resolve) => {
        resolveReleased = resolve;
      });
      const controller = new AbortController();
      const snapshot: RunSnapshot = {
        run_id: runId,
        session_id: spec.sessionId,
        workspace_id: spec.workspaceId,
        kind: spec.kind,
        state: initialState,
        state_generation: 1,
        turn_id: null,
        epoch: null,
        admitted_at: admittedAt,
        ...(spec.requestNonce
          ? { request_nonce: spec.requestNonce }
          : {}),
        last_seq: 0,
        tail_first_seq: 1,
        waiting: null,
        subscriber_count: 0,
      };
      let run!: InternalRun;
      const broadcaster = new RunBroadcaster(
        {
          runId,
          sessionId: spec.sessionId,
          initialLastSeq: snapshot.last_seq,
          snapshot: () => cloneSnapshot(run.snapshot),
          onSequence: (lastSeq, tailFirstSeq) => {
            run.snapshot.last_seq = lastSeq;
            run.snapshot.tail_first_seq = tailFirstSeq;
          },
          onSubscriberCount: (count) => {
            run.snapshot.subscriber_count = count;
          },
          onDetached: (attachment) =>
            run.interactions.onAttachmentDetached(attachment),
          requestPermission: (params) =>
            run.interactions.requestPermission(params),
          requestUserInput: (params) =>
            run.interactions.requestUserInput(params),
          sessionNotification: (method, params) =>
            this.broadcastSessionNotification(spec.sessionId, method, params),
          checkpoint: async (checkpoint) => {
            if (
              checkpoint.type === 'user_message_persisted' &&
              checkpoint.turn_id === run.snapshot.turn_id &&
              run.journalPresent &&
              run.snapshot.kind !== 'prompt'
            ) {
              if (run.snapshot.request_nonce) {
                try {
                  const accepted = await this.deps.persistence.readReceipt(
                    session,
                    run.snapshot.request_nonce,
                  );
                  if (
                    accepted?.admission_state !== 'accepted' ||
                    accepted.run_id !== runId
                  ) {
                    await this.reportError(
                      new Error('run receipt was not accepted at journal checkpoint'),
                      {
                        kind: 'ipc',
                        workspaceId: run.snapshot.workspace_id,
                        sessionId: run.snapshot.session_id,
                        fields: {
                          phase: 'run_journal_checkpoint_receipt',
                          run_id: runId,
                        },
                      },
                    );
                    return;
                  }
                } catch (error) {
                  await this.reportError(error, {
                    kind: 'ipc',
                    workspaceId: run.snapshot.workspace_id,
                    sessionId: run.snapshot.session_id,
                    fields: {
                      phase: 'run_journal_checkpoint_receipt',
                      run_id: runId,
                    },
                  });
                  return;
                }
              }
              await this.deps.persistence.removeJournal(session, runId);
              run.journalPresent = false;
            }
          },
        },
        controller.signal,
      );
      const interactions = new InteractionCoordinator({
        runId,
        sessionId: spec.sessionId,
        epoch: () => run.snapshot.epoch ?? 0,
        broadcaster,
        onWaiting: async (waiting) => {
          run.snapshot.waiting = waiting;
          if (run.terminalCommitting) return;
          await this.transition(
            run,
            waiting ? 'waiting_for_user' : 'running',
          );
        },
        reportError: (error, phase) =>
          this.reportError(error, {
            kind: 'ipc',
            workspaceId: spec.workspaceId,
            sessionId: spec.sessionId,
            fields: { phase, run_id: runId },
          }),
      });
      run = {
        snapshot,
        execute: spec.execute as AdmitRunSpec<unknown>['execute'],
        controller,
        broadcaster,
        interactions,
        completion,
        resolveCompletion,
        released,
        resolveReleased,
        session,
        terminalCommitting: false,
        terminalCommitAttempts: 0,
        terminalRetry: null,
        terminalDrainOwners: 0,
        journalPresent: true,
        executeStarted: false,
        promotionEligible: true,
      };

      const supersededQueued =
        spec.kind === 'prompt' && state.queued
          ? this.runs.get(state.queued) ?? null
          : null;
      const subscribers = new Map<string, ConnectionRef>();
      if (spec.inheritSessionSubscribers) {
        let predecessor: InternalRun | undefined;
        for (const candidate of this.runs.values()) {
          if (candidate.snapshot.session_id === spec.sessionId &&
            candidate.snapshot.epoch !== null &&
            (!predecessor || candidate.snapshot.epoch > (predecessor.snapshot.epoch ?? -1))) {
            predecessor = candidate;
          }
        }
        for (const attachment of predecessor?.broadcaster.attachmentsSnapshot() ?? []) {
          const connected = this.connections.get(attachment.connection_id);
          if (connected) subscribers.set(connected.connection_id, connected);
        }
      }
      if (spec.origin) subscribers.set(spec.origin.connection_id, spec.origin);
      this.runs.set(runId, run);
      this.bumpRunSet(spec.sessionId);
      if (initialState === 'running') {
        state.executing = runId;
        this.assignExecutionIdentity(run, state);
      } else {
        state.queued = runId;
      }
      for (const subscriber of subscribers.values()) broadcaster.addOrigin(subscriber);

      if (supersededQueued) {
        state.queued = runId;
        this.cancelQueuedRun(supersededQueued, 'superseded');
      }
      const executing =
        initialState === 'queued' && state.executing
          ? this.runs.get(state.executing)
          : null;
      if (spec.kind === 'prompt' && executing) {
        this.requestCancel(executing, 'superseded');
      }

      for (const subscriber of subscribers.values()) {
        void subscriber.connection
          .extNotification('_a5/run/started', {
            kind: run.snapshot.kind,
            workspace_id: run.snapshot.workspace_id,
            turn_id: run.snapshot.turn_id,
            epoch: run.snapshot.epoch,
            state_generation: run.snapshot.state_generation,
            started_at: run.snapshot.started_at,
            run_id: runId,
            session_id: spec.sessionId,
            ...(spec.requestNonce
              ? { request_nonce: spec.requestNonce }
              : {}),
            state: initialState,
          })
          .catch(() => undefined);
      }
      void this.log('info', 'run.admitted', {
        run_id: runId,
        session_id: spec.sessionId,
        workspace_id: spec.workspaceId,
        state: initialState,
      });

      if (initialState === 'running') {
        setImmediate(() => void this.executeRun(run));
      }
      return {
        run_id: runId,
        initial_state: initialState,
        completion: completion as Promise<RunCompletion<T>>,
      };
      });
    } finally {
      this.releasePendingAdmission(pendingAdmission);
    }
  }

  list(filters: {
    workspace_id?: string;
    session_id?: string;
    include_terminal?: boolean;
  } = {}): RunSnapshot[] {
    const includeTerminal = filters.include_terminal === true;
    return [...this.runs.values(), ...this.externalRuns.values()]
      .map((run) => run.snapshot)
      .filter(
        (snapshot) =>
          (!filters.workspace_id ||
            snapshot.workspace_id === filters.workspace_id) &&
          (!filters.session_id || snapshot.session_id === filters.session_id) &&
          (includeTerminal ||
            (!isTerminalState(snapshot.state) &&
              !(
                snapshot.state === 'queued' &&
                snapshot.stop_requested_reason !== undefined
              ))),
      )
      .sort((left, right) =>
        left.admitted_at.localeCompare(right.admitted_at),
      )
      .map(cloneSnapshot);
  }

  async queryNonce(input: {
    session_id: string;
    request_nonce: string;
    daemon_instance_id?: string;
  }): Promise<Record<string, unknown>> {
    return this.withSessionLock(input.session_id, async () => {
      const admissionReason = this.sessionAdmissionReason(input.session_id);
      if (admissionReason) throw new RunAdmissionError(admissionReason);
      const session = await this.deps.loadSession(input.session_id);
      const query = await this.deps.persistence.queryReceipt(
        session,
        input.request_nonce,
        input.daemon_instance_id,
      );
      const runId = query.receipt?.run_id;
      const snapshot = runId
        ? this.runs.get(runId)?.snapshot ??
          this.externalRuns.get(runId)?.snapshot
        : undefined;
      return {
        status: query.status,
        ...(query.receipt ? { receipt: query.receipt } : {}),
        ...(snapshot ? { run: cloneSnapshot(snapshot) } : {}),
      };
    });
  }

  sampleRunsForLoad(sessionId: string): {
    run_set_generation: number;
    runs: RunSnapshot[];
  } {
    const state = this.sessionState(sessionId);
    return {
      run_set_generation: state.runSetGeneration,
      runs: this.list({ session_id: sessionId, include_terminal: true }),
    };
  }

  attach(
    connection: ConnectionRef,
    input:
      | { run_id: string; from_seq?: number }
      | {
          session_id: string;
          select?: 'executing' | 'queued' | 'all';
        },
  ): AttachRunResult[] {
    const targets: Array<InternalRun | ExternalRecord> = [];
    if ('run_id' in input) {
      const run = this.runs.get(input.run_id) ?? this.externalRuns.get(input.run_id);
      if (run) targets.push(run);
    } else {
      const select = input.select ?? 'all';
      for (const run of [...this.runs.values(), ...this.externalRuns.values()]) {
        if (
          run.snapshot.session_id !== input.session_id ||
          isTerminalState(run.snapshot.state)
        ) {
          continue;
        }
        if (
          select === 'all' ||
          (select === 'queued' && run.snapshot.state === 'queued') ||
          (select === 'executing' && isExecutingState(run.snapshot.state))
        ) {
          targets.push(run);
        }
      }
    }
    return targets.map((run) => {
      const attached = run.broadcaster.attach(
        connection,
        'run_id' in input ? input.from_seq : undefined,
      );
      if ('interactions' in run) run.interactions.onAttachmentAdded();
      return attached;
    });
  }

  detach(
    connectionId: string,
    input: { run_id?: string; session_id?: string },
  ): number {
    let count = 0;
    for (const run of [...this.runs.values(), ...this.externalRuns.values()]) {
      if (
        (input.run_id && run.snapshot.run_id !== input.run_id) ||
        (input.session_id && run.snapshot.session_id !== input.session_id)
      ) {
        continue;
      }
      if (run.broadcaster.detachConnectionRun(connectionId)) count += 1;
    }
    return count;
  }

  async respond(
    runId: string,
    interactionId: string,
    response: unknown,
  ): Promise<InteractionRespondResult> {
    const run = this.runs.get(runId);
    if (!run) return { accepted: false, reason: 'stale' };
    return run.interactions.respond(interactionId, response);
  }

  cancel(runId: string, reason = 'user_cancelled'): RunCancelResult {
    const run = this.runs.get(runId);
    if (run) {
      if (isTerminalState(run.snapshot.state)) {
        return { cancelled: false, reason: 'already_terminal' };
      }
      this.requestCancel(run, reason);
      return { cancelled: true };
    }
    const external = this.externalRuns.get(runId);
    if (external) {
      if (isTerminalState(external.snapshot.state)) {
        return { cancelled: false, reason: 'already_terminal' };
      }
      this.cancelExternal(external, reason);
      return { cancelled: true };
    }
    return { cancelled: false, reason: 'stale' };
  }

  async cancelBySession(
    sessionId: string,
    reason = 'user_cancelled',
  ): Promise<number> {
    return this.withSessionLock(sessionId, async () => {
      let count = 0;
      this.cancelSessionPreparations(sessionId, reason);
      for (const run of this.runs.values()) {
        if (
          run.snapshot.session_id === sessionId &&
          !isTerminalState(run.snapshot.state)
        ) {
          this.requestCancel(run, reason);
          count += 1;
        }
      }
      for (const run of this.externalRuns.values()) {
        if (
          run.snapshot.session_id === sessionId &&
          !isTerminalState(run.snapshot.state)
        ) {
          this.cancelExternal(run, reason);
          count += 1;
        }
      }
      return count;
    });
  }

  updateExternalState(
    runId: string,
    state: 'running' | 'finalizing' | 'completed' | 'failed' | 'cancelled',
    stopReason?: string,
  ): void {
    const record = this.externalRuns.get(runId);
    if (!record || isTerminalState(record.snapshot.state)) return;
    record.snapshot.state = state;
    record.snapshot.state_generation += 1;
    if (state === 'running') {
      record.snapshot.started_at ??= new Date().toISOString();
    } else if (isTerminalState(state)) {
      record.snapshot.ended_at = new Date().toISOString();
      if (stopReason) record.snapshot.stop_reason = stopReason;
    }
    this.bumpRunSet(record.snapshot.session_id);
    record.broadcaster.emitRunEvent('_a5/run/state', {
      run_id: runId,
      session_id: record.snapshot.session_id,
      state,
      state_generation: record.snapshot.state_generation,
      ...(stopReason ? { stop_reason: stopReason } : {}),
      last_seq: record.snapshot.last_seq + 1,
    });
    if (isTerminalState(state) && record.releasedFlag) {
      this.retainTerminal(record.snapshot.workspace_id, runId);
    }
  }

  /** Called by the external execution owner before releasing its drain lease. */
  async publishExternalCompletionEffects(runId: string, completed: boolean): Promise<void> {
    const record = this.externalRuns.get(runId);
    if (record) await this.publishCompletionEffects(record, completed);
  }

  private async publishCompletionEffects(
    run: InternalRun | ExternalRecord,
    completed: boolean,
  ): Promise<void> {
    const effects = run.broadcaster.takeCompletionEffects();
    if (!completed) return;
    for (const effect of effects) {
      try { await effect(); }
      catch (error) {
        try {
          await this.reportError(error, {
            kind: 'source', workspaceId: run.snapshot.workspace_id,
            sessionId: run.snapshot.session_id,
            fields: { run_id: run.snapshot.run_id, phase: 'completion_effect' },
          });
        } catch (loggingError) {
          // An optional source or its diagnostic writer cannot strand a run
          // after the authoritative terminal commit has already succeeded.
          console.error('[a5] completion effect failed', error, loggingError);
        }
      }
    }
  }

  /** Runtime stream owned by a committed autonomous run. */
  externalRuntimeIO(runId: string): import('../../react/runtime-io.js').RuntimeIO | null {
    return this.externalRuns.get(runId)?.broadcaster ?? null;
  }

  interactiveInflightSnapshot(): Set<string> {
    return new Set(
      [...this.sessionStates.entries()]
        .filter(([, state]) => {
          const run = state.executing
            ? this.runs.get(state.executing)
            : undefined;
          return run && isExecutingState(run.snapshot.state);
        })
        .map(([sessionId]) => sessionId),
    );
  }

  hasInteractiveInflight(sessionId: string): boolean {
    const executing = this.sessionStates.get(sessionId)?.executing;
    if (!executing) return false;
    const run = this.runs.get(executing);
    return run !== undefined && isExecutingState(run.snapshot.state);
  }

  /** Serialize an idle-only metadata mutation with prompt admission. */
  runWhenSessionIdle<T>(sessionId: string, mutate: () => Promise<T>): Promise<T> {
    return this.withSessionLock(sessionId, async () => {
      const state = this.sessionState(sessionId);
      const pending = [...this.pendingAdmissions.values()].some(
        (admission) => admission.session_id === sessionId,
      );
      if (
        state.executing !== null ||
        state.queued !== null ||
        this.deps.isCompacting(sessionId) ||
        pending
      ) {
        throw new RunAdmissionError(
          this.deps.isCompacting(sessionId)
            ? 'compact_in_flight'
            : 'turn_in_flight',
        );
      }
      return mutate();
    });
  }

  hasInteractiveForWorkspace(workspaceId: string): boolean {
    const blockers = this.interactiveBlockersForWorkspace(workspaceId);
    return blockers.run_ids.length > 0 || blockers.admission_ids.length > 0;
  }

  interactiveBlockersForWorkspace(workspaceId: string): {
    run_ids: string[];
    admission_ids: string[];
  } {
    return {
      run_ids: [...this.runs.values()]
        .filter(
          (run) =>
            run.snapshot.workspace_id === workspaceId &&
            run.snapshot.kind !== 'autonomous' &&
            !isTerminalState(run.snapshot.state),
        )
        .map((run) => run.snapshot.run_id),
      admission_ids: [...this.pendingAdmissions.values()]
        .filter((admission) => admission.workspace_id === workspaceId)
        .map((admission) => admission.admission_id),
    };
  }

  sessionAdmissionReason(
    sessionId: string,
  ): 'session_archiving' | 'session_not_found' | null {
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return this.archivedSessionIds.has(sessionId)
        ? 'session_not_found'
        : null;
    }
    if (state.gate === 'archiving') return 'session_archiving';
    if (state.gate === 'archived') return 'session_not_found';
    return null;
  }

  /**
   * Undo the permanent-until-LRU-eviction `archivedSessionIds` tombstone
   * (and any lingering `'archived'` gate) left behind by
   * {@link deleteSessionAndWait} for `sessionId`.
 */
  forgetArchivedSession(sessionId: string): void {
    this.archivedSessionIds.delete(sessionId);
    const state = this.sessionStates.get(sessionId);
    if (state && state.gate !== 'open') {
      state.gate = 'open';
      state.gateGeneration += 1;
    }
  }

  closeWorkspaceAdmission(workspaceId: string): number {
    const gate = this.workspaceGate(workspaceId);
    gate.state = 'draining';
    gate.generation += 1;
    return gate.generation;
  }

  reopenWorkspaceAdmission(workspaceId: string): void {
    const gate = this.workspaceGate(workspaceId);
    gate.state = 'open';
    gate.generation += 1;
  }

  markWorkspaceClosed(workspaceId: string, generation?: number): void {
    const gate = this.workspaceGate(workspaceId);
    if (generation !== undefined && gate.generation !== generation) return;
    gate.state = 'closed';
  }

  workspaceAdmissionState(
    workspaceId: string,
  ): { state: WorkspaceGate['state']; generation: number } {
    return { ...this.workspaceGate(workspaceId) };
  }

  closeGlobalAdmissionGate(): void {
    this.globalAccepting = false;
  }

  async beginExternalAdmission(input: {
    workspace_id: string;
    session_id: string;
    supervisor_session_id?: string;
    kind: 'autonomous';
    /** Explicit input preparation shares the session Stop boundary. */
    cancel_on_session_stop?: boolean;
  }): Promise<ExternalAdmissionLease> {
    const lockIds = [...new Set([
      input.session_id,
      ...(input.supervisor_session_id ? [input.supervisor_session_id] : []),
    ])].sort();
    return this.withSessionLocks(lockIds, async () => {
      this.assertAdmissionOpen(input.workspace_id, input.session_id);
      if (input.supervisor_session_id) {
        this.assertAdmissionOpen(input.workspace_id, input.supervisor_session_id);
      }
      const state = this.sessionState(input.session_id);
      const supervisorState = input.supervisor_session_id
        ? this.sessionState(input.supervisor_session_id)
        : null;
      const controller = new AbortController();
      let resolveReleased!: () => void;
      const released = new Promise<void>((resolve) => {
        resolveReleased = resolve;
      });
      const admissionId = prefixedId('admission');
      let record!: ExternalLeaseRecord;
      const lease: ExternalAdmissionLease = {
        admission_id: admissionId,
        workspace_id: input.workspace_id,
        session_id: input.session_id,
        session_generation: state.gateGeneration,
        ...(input.supervisor_session_id
          ? {
              supervisor_session_id: input.supervisor_session_id,
              supervisor_session_generation: supervisorState!.gateGeneration,
            }
          : {}),
        signal: controller.signal,
        released,
        commit: (registration) => this.commitExternal(record, registration),
        rollback: (cleanup) => this.rollbackExternal(record, cleanup),
        release: () => {
          if (record.releasedFlag) return;
          record.releasedFlag = true;
          this.removeLease(record);
          resolveReleased();
        },
      };
      record = {
        lease,
        controller,
        resolveReleased,
        released,
        releasedFlag: false,
        cancelOnSessionStop: input.cancel_on_session_stop,
      };
      this.externalLeases.set(admissionId, record);
      addIndex(this.leasesByWorkspace, input.workspace_id, admissionId);
      addIndex(this.leasesBySession, input.session_id, admissionId);
      if (input.supervisor_session_id) {
        addIndex(
          this.leasesBySupervisorSession,
          input.supervisor_session_id,
          admissionId,
        );
      }
      return lease;
    });
  }

  private async rollbackExternal(
    record: ExternalLeaseRecord,
    cleanup: (permit: ExternalAdmissionRollbackPermit) => Promise<void>,
  ): Promise<boolean> {
    const lease = record.lease;
    return this.withSessionLock(lease.session_id, async () => {
      if (
        record.releasedFlag ||
        this.externalLeases.get(lease.admission_id) !== record
      ) {
        return false;
      }
      const state = this.sessionState(lease.session_id);
      const ownsOpenGeneration =
        state.gate === 'open' &&
        state.gateGeneration === lease.session_generation;
      const deleteOperation = this.deleteOperations.get(lease.session_id);
      const archivingGeneration =
        state.gate === 'archiving' &&
        state.gateGeneration === lease.session_generation + 1 &&
        deleteOperation?.generation === state.gateGeneration
          ? state.gateGeneration
          : undefined;
      if (!ownsOpenGeneration && archivingGeneration === undefined) {
        return false;
      }
      const permit = {
        admission_id: lease.admission_id,
        workspace_id: lease.workspace_id,
        session_id: lease.session_id,
        session_generation: lease.session_generation,
        ...(archivingGeneration !== undefined
          ? { archiving_generation: archivingGeneration }
          : {}),
      } as ExternalAdmissionRollbackPermit;
      await cleanup(permit);
      return true;
    });
  }

  async deleteSessionAndWait<T>(
    sessionId: string,
    opts: {
      deadline: number;
      reason: 'session_delete';
      hard?: boolean;
      /** Durable child sessions collected before the parent drain begins. */
      related_session_ids?: readonly string[];
      /** Collected after the parent gate closes and before any cancellation. */
      collect_related_session_ids?: () => Promise<readonly string[]>;
    },
    deleteFromStorage: (permit: SessionDeletePermit) => Promise<T>,
  ): Promise<SessionDeleteOutcome<T>> {
    const sessionScope = new Set([
      sessionId,
      ...(opts.related_session_ids ?? []),
    ]);
    if (this.archivedSessionIds.has(sessionId)) {
      throw new RunAdmissionError('session_not_found');
    }
    const existing = this.deleteOperations.get(sessionId);
    if (existing) {
      if (existing.hard !== (opts.hard === true)) {
        throw new RunAdmissionError('session_archiving');
      }
      return existing.promise as Promise<SessionDeleteOutcome<T>>;
    }

    let resolveOperation!: (value: SessionDeleteOutcome<T>) => void;
    let rejectOperation!: (reason: unknown) => void;
    const operation = new Promise<SessionDeleteOutcome<T>>((resolve, reject) => {
      resolveOperation = resolve;
      rejectOperation = reject;
    });
    const state = this.sessionState(sessionId);
    let generation = 0;
    let sharedOperation: Promise<SessionDeleteOutcome<T>> | null = null;
    let gateInstalled = false;
    const gateLockTimeoutOutcome = async (): Promise<SessionDeleteOutcome<T>> => {
      const stuckRuns = [
        ...this.runs.values(),
        ...this.externalRuns.values(),
      ].filter(
        (run) =>
          belongsToSessionScopes(run, sessionScope) && requiresDrain(run),
      );
      const stuckAdmissions = [...this.pendingAdmissions.values()].filter(
        (admission) => sessionScope.has(admission.session_id),
      );
      const stuckExternalAdmissions = this.leaseRecordsForSessionScopes(sessionScope);
      await Promise.resolve(
        this.log('error', 'run.drain_timeout', {
          reason: opts.reason,
          phase: 'session_gate_lock',
          stuck: [
            ...stuckRuns.map((run) => ({
              kind: 'run' as const,
              run_id: run.snapshot.run_id,
            })),
            ...stuckAdmissions.map((admission) => ({
              kind: 'external_admission' as const,
              admission_id: admission.admission_id,
              session_id: admission.session_id,
            })),
            ...stuckExternalAdmissions.map((admission) => ({
              kind: 'external_admission' as const,
              admission_id: admission.lease.admission_id,
              session_id: admission.lease.session_id,
            })),
          ],
        }),
      ).catch(() => undefined);
      return {
        ok: false,
        reason: 'drain_timeout',
        stuck_run_ids: stuckRuns.map((run) => run.snapshot.run_id),
        stuck_admission_ids: stuckAdmissions.map(
          (admission) => admission.admission_id,
        ).concat(
          stuckExternalAdmissions.map((admission) => admission.lease.admission_id),
        ),
      };
    };
    let gateWaitAbandoned = false;
    const gateLock = this.withSessionLock(sessionId, async () => {
      if (gateWaitAbandoned || Date.now() >= opts.deadline) return;
      if (this.archivedSessionIds.has(sessionId)) {
        throw new RunAdmissionError('session_not_found');
      }
      const current = this.deleteOperations.get(sessionId);
      if (current) {
        if (current.hard !== (opts.hard === true)) {
          throw new RunAdmissionError('session_archiving');
        }
        sharedOperation =
          current.promise as Promise<SessionDeleteOutcome<T>>;
        return;
      }
      if (state.gate === 'archived') throw new RunAdmissionError('session_not_found');
      if (state.gate === 'archiving') throw new RunAdmissionError('session_archiving');
      state.gate = 'archiving';
      state.gateGeneration += 1;
      generation = state.gateGeneration;
      this.bumpRunSet(sessionId);
      this.deleteOperations.set(sessionId, {
        hard: opts.hard === true,
        generation,
        promise: operation as Promise<SessionDeleteOutcome<unknown>>,
      });
      gateInstalled = true;
    });
    const gateLockSettled = await waitUntilDeadline(gateLock, opts.deadline);
    if (!gateLockSettled) {
      gateWaitAbandoned = true;
      // The queued callback observes gateWaitAbandoned before mutating state.
      // Keep its eventual rejection observed after this caller stops waiting.
      void gateLock.catch(() => undefined);
      return gateLockTimeoutOutcome();
    }
    // waitUntilDeadline observes both fulfillment and rejection; await the
    // settled operation once more so admission errors keep their public shape.
    await gateLock;
    if (sharedOperation) return sharedOperation;
    if (!gateInstalled) return gateLockTimeoutOutcome();

    void (async () => {
      try {
        for (const relatedSessionId of
          await opts.collect_related_session_ids?.() ?? []) {
          sessionScope.add(relatedSessionId);
        }
        const outcome = await this.drainScope(
          () =>
            [...this.runs.values(), ...this.externalRuns.values()].filter(
              (run) =>
                belongsToSessionScopes(run, sessionScope) &&
                requiresDrain(run),
            ),
          this.leaseRecordsForSessionScopes(sessionScope),
          [...this.pendingAdmissions.values()].filter(
            (admission) => sessionScope.has(admission.session_id),
          ),
          opts.deadline,
          opts.reason,
        );
        if (!outcome.ok) {
          if (
            state.gate === 'archiving' &&
            state.gateGeneration === generation
          ) {
            state.gate = 'open';
            state.gateGeneration += 1;
            this.bumpRunSet(sessionId);
          }
          resolveOperation({
            ok: false,
            reason: 'drain_timeout',
            stuck_run_ids: outcome.stuck
              .filter((target) => target.kind === 'run')
              .map((target) => target.run_id),
            stuck_admission_ids: outcome.stuck
              .filter((target) => target.kind === 'external_admission')
              .map((target) => target.admission_id),
          });
          return;
        }
        const permit = {
          session_id: sessionId,
          archiving_generation: generation,
        } as SessionDeletePermit;
        const value = await deleteFromStorage(permit);
        if (
          state.gate !== 'archiving' ||
          state.gateGeneration !== generation
        ) {
          throw new Error('session archive generation changed during commit');
        }
        state.gate = 'archived';
        state.gateGeneration += 1;
        for (const scopedSessionId of sessionScope) {
          this.clearSessionMemory(scopedSessionId);
        }
        resolveOperation({ ok: true, value });
      } catch (err) {
        if (
          state.gate === 'archiving' &&
          state.gateGeneration === generation
        ) {
          state.gate = 'open';
          state.gateGeneration += 1;
        }
        rejectOperation(err);
      } finally {
        const current = this.deleteOperations.get(sessionId);
        if (current?.generation === generation) {
          this.deleteOperations.delete(sessionId);
        }
      }
    })();
    return operation;
  }

  async cancelWorkspaceAndWait(
    workspaceId: string,
    opts: { deadline: number; reason: string },
  ): Promise<DrainOutcome> {
    if (this.workspaceGate(workspaceId).state === 'open') {
      this.closeWorkspaceAdmission(workspaceId);
    }
    return this.drainScope(
      () =>
        [...this.runs.values(), ...this.externalRuns.values()].filter(
          (run) =>
            run.snapshot.workspace_id === workspaceId &&
            requiresDrain(run),
        ),
      this.leaseRecordsFor(this.leasesByWorkspace.get(workspaceId)),
      [...this.pendingAdmissions.values()].filter(
        (admission) => admission.workspace_id === workspaceId,
      ),
      opts.deadline,
      opts.reason,
    );
  }

  async shutdown(opts: { deadline: number }): Promise<DrainOutcome> {
    this.closeGlobalAdmissionGate();
    for (const gate of this.workspaceGates.values()) {
      gate.state = 'draining';
      gate.generation += 1;
    }
    return this.drainScope(
      () =>
        [...this.runs.values(), ...this.externalRuns.values()].filter(
          requiresDrain,
        ),
      [...this.externalLeases.values()],
      [...this.pendingAdmissions.values()],
      opts.deadline,
      'daemon_shutdown',
    );
  }

  private async executeRun(run: InternalRun): Promise<void> {
    if (run.executeStarted || run.snapshot.state !== 'running') return;
    if (
      run.controller.signal.aborted &&
      !this.shouldProjectUserCancelledPrompt(run)
    ) {
      await this.commitTerminal(
        run,
        'cancelled',
        run.snapshot.stop_requested_reason ?? 'cancelled',
      );
      return;
    }
    run.executeStarted = true;
    const turnId = run.snapshot.turn_id!;
    const epoch = run.snapshot.epoch!;
    try {
      const journal = await this.deps.persistence.readJournal(
        run.session,
        run.snapshot.run_id,
      );
      if (journal) {
        await this.deps.persistence.writeJournal(run.session, {
          ...journal,
          state: 'running',
          turn_id: turnId,
        });
      }
      if (run.snapshot.kind !== 'compact') {
        run.session.meta.active_turn = {
          turn_id: turnId,
          started_at: run.snapshot.started_at!,
        };
        await run.session.saveMeta();
      }
      await this.persistExecuting(run);
      if (run.snapshot.kind === 'autoflush' && run.journalPresent) {
        await this.deps.persistence.removeJournal(
          run.session,
          run.snapshot.run_id,
        );
        run.journalPresent = false;
      }
      if (run.snapshot.kind === 'compact') {
        this.deps.onCompactState?.(run.snapshot.session_id, true);
        if (run.journalPresent) {
          await this.deps.persistence.removeJournal(
            run.session,
            run.snapshot.run_id,
          );
          run.journalPresent = false;
        }
      }

      if (
        run.controller.signal.aborted &&
        !this.shouldProjectUserCancelledPrompt(run)
      ) {
        await this.commitTerminal(
          run,
          'cancelled',
          run.snapshot.stop_requested_reason ?? 'cancelled',
        );
        return;
      }
      const result = await run.execute({
        runId: run.snapshot.run_id,
        turnId,
        epoch,
        io: run.broadcaster,
        abort: run.controller.signal,
        activeTurnOwner: 'registry',
        recordConsumedUserSteering: async (texts) => {
          if (texts.length === 0 || !run.journalPresent) return;
          const journal = await this.deps.persistence.readJournal(
            run.session,
            run.snapshot.run_id,
          );
          if (!journal) {
            throw new Error('prompt journal missing while recording consumed steering');
          }
          await this.deps.persistence.writeJournal(run.session, {
            ...journal,
            consumed_user_steering: [
              ...(journal.consumed_user_steering ?? []),
              ...texts,
            ],
          });
        },
      });
      await this.enterFinalizing(run);
      if (
        run.controller.signal.aborted ||
        run.snapshot.stop_requested_reason !== undefined
      ) {
        await this.commitTerminal(
          run,
          'cancelled',
          run.snapshot.stop_requested_reason ?? 'cancelled',
        );
      } else {
        await this.commitTerminal(run, 'completed', undefined, result);
      }
    } catch (err) {
      await this.enterFinalizing(run);
      if (
        run.controller.signal.aborted ||
        run.snapshot.stop_requested_reason !== undefined
      ) {
        await this.commitTerminal(
          run,
          'cancelled',
          run.snapshot.stop_requested_reason ?? 'cancelled',
        );
      } else {
        await this.commitTerminal(
          run,
          'failed',
          undefined,
          undefined,
          serializeRunError(err),
        );
      }
    } finally {
      if (run.snapshot.kind === 'compact') {
        this.deps.onCompactState?.(run.snapshot.session_id, false);
      }
    }
  }

  private async enterFinalizing(run: InternalRun): Promise<void> {
    try {
      await this.transition(run, 'finalizing');
    } catch (error) {
      // finalizing is observational; the terminal marker/receipt is the
      // durable authority. Never let this intermediate write replace an
      // already-known execute conclusion. commitTerminal owns retry from here.
      try {
        const logged = this.log('warn', 'run.finalizing_persist_deferred', {
          run_id: run.snapshot.run_id,
          error: error instanceof Error ? error.message : String(error),
        });
        void Promise.resolve(logged).catch(() => undefined);
      } catch {
        /* logging must not delay or replace the terminal conclusion */
      }
    }
  }

  private requestCancel(
    run: InternalRun,
    reason: string,
    deadline?: number,
  ): void {
    if (isTerminalState(run.snapshot.state)) return;
    this.cancelSessionPreparations(run.snapshot.session_id, reason);
    if (run.snapshot.state === 'queued') {
      this.cancelQueuedRun(run, reason);
      return;
    }
    if (!run.snapshot.stop_requested_reason) {
      run.snapshot.stop_requested_reason = reason;
      this.bumpStateGeneration(run);
      this.broadcastState(run);
    }
    void run.interactions
      .cancel(reason, deadline)
      // InteractionCoordinator owns the lower error boundary and logs failures;
      // this catch prevents its already-observed rejection from reaching L5.
      .catch(() => undefined)
      .finally(() => {
        run.controller.abort(reason);
      });
  }

  private cancelSessionPreparations(sessionId: string, reason: string): void {
    for (const id of this.leasesBySession.get(sessionId) ?? []) {
      const lease = this.externalLeases.get(id);
      if (lease?.cancelOnSessionStop && !lease.controller.signal.aborted) lease.controller.abort(reason);
    }
  }

  private cancelQueuedRun(run: InternalRun, reason: string): void {
    if (run.snapshot.state !== 'queued') return;
    // Fence promotion synchronously before terminal persistence awaits. Without
    // this bit, the current executing run can release its slot while the queued
    // cancellation marker is still being written and execute work that already
    // returned `{ cancelled: true }` to its caller.
    run.promotionEligible = false;
    if (!run.snapshot.stop_requested_reason) {
      run.snapshot.stop_requested_reason = reason;
      this.bumpStateGeneration(run);
      this.broadcastState(run);
    }
    if (reason === 'user_cancelled' && run.snapshot.kind === 'prompt') {
      run.controller.abort(reason);
      return;
    }
    const state = this.sessionState(run.snapshot.session_id);
    if (state.queued === run.snapshot.run_id) {
      state.queued = null;
    }
    void this.commitTerminal(run, 'cancelled', reason);
  }

  private shouldProjectUserCancelledPrompt(run: InternalRun): boolean {
    return (
      run.snapshot.kind === 'prompt' &&
      run.snapshot.stop_requested_reason === 'user_cancelled'
    );
  }

  private async transition(run: InternalRun, state: RunState): Promise<void> {
    if (run.snapshot.state === state || isTerminalState(run.snapshot.state)) {
      return;
    }
    run.snapshot.state = state;
    this.bumpStateGeneration(run);
    if (isExecutingState(state)) await this.persistExecuting(run);
    this.broadcastState(run);
  }

  private async persistExecuting(run: InternalRun): Promise<void> {
    if (!run.snapshot.turn_id || run.snapshot.epoch === null) return;
    await this.deps.persistence.writeRun(run.session, {
      run_id: run.snapshot.run_id,
      ...(run.snapshot.request_nonce
        ? { request_nonce: run.snapshot.request_nonce }
        : {}),
      turn_id: run.snapshot.turn_id,
      epoch: run.snapshot.epoch,
      kind: run.snapshot.kind as Exclude<
        RunSnapshot['kind'],
        'autonomous'
      >,
      state: run.snapshot.state,
      started_at: run.snapshot.started_at!,
      updated_at: new Date().toISOString(),
      waiting: run.snapshot.waiting
        ? {
            interaction_id: run.snapshot.waiting.interaction_id,
            kind: run.snapshot.waiting.kind,
          }
        : null,
    });
  }

  private async commitTerminal(
    run: InternalRun,
    state: 'completed' | 'failed' | 'cancelled',
    stopReason?: string,
    result?: unknown,
    error?: SerializedRunError,
  ): Promise<void> {
    if (isTerminalState(run.snapshot.state)) return;
    run.terminalIntent ??= {
      state,
      ...(stopReason ? { stopReason } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(error ? { error } : {}),
    };
    if (run.terminalCommitting) return;
    ({ state, stopReason, result, error } = run.terminalIntent);
    const compactResult =
      run.snapshot.kind === 'compact'
        ? compactTerminalResult(state, result, error)
        : undefined;
    run.terminalCommitting = true;
    const endedAt = new Date().toISOString();
    try {
      // Failure paths can arrive here while interaction creation/delivery is
      // only partially complete. Retire the daemon-owned responder before
      // publishing a terminal state so no native RPC survives the run.
      await run.interactions.cancel(stopReason ?? state);
      const activationId = state === 'completed' && run.snapshot.kind === 'prompt'
        ? await this.proposalActivationIdBestEffort(run)
        : null;
      if (run.executeStarted) {
        await this.deps.persistence.writeRun(run.session, {
          run_id: run.snapshot.run_id,
          ...(run.snapshot.request_nonce
            ? { request_nonce: run.snapshot.request_nonce }
            : {}),
          turn_id: run.snapshot.turn_id!,
          epoch: run.snapshot.epoch!,
          kind: run.snapshot.kind as Exclude<
            RunSnapshot['kind'],
            'autonomous'
          >,
          state,
          started_at: run.snapshot.started_at!,
          updated_at: endedAt,
          ended_at: endedAt,
          ...(stopReason ? { stop_reason: stopReason } : {}),
          ...(compactResult ? { result: compactResult } : {}),
          waiting: null,
        });
      } else {
        const journal =
          (await this.deps.persistence.readJournal(
            run.session,
            run.snapshot.run_id,
          )) ??
          ({
            run_id: run.snapshot.run_id,
            kind: run.snapshot.kind,
            admitted_at: run.snapshot.admitted_at,
            daemon_instance_id: this.daemonInstanceId,
            turn_id: null,
          } as AdmissionJournal);
        await this.deps.persistence.writeJournal(run.session, {
          ...journal,
          state,
          ended_at: endedAt,
          ...(stopReason ? { stop_reason: stopReason } : {}),
          ...(compactResult ? { result: compactResult } : {}),
        });
      }
      if (run.snapshot.request_nonce) {
        const receipt = await this.deps.persistence.readReceipt(
          run.session,
          run.snapshot.request_nonce,
        );
        if (receipt && receipt.run_id !== run.snapshot.run_id) {
          throw new Error('terminal receipt belongs to another run');
        }
        if (
          receipt &&
          isTerminalState(receipt.state) &&
          receipt.state !== state
        ) {
          await this.log('error', 'run.terminal_conflict', {
            run_id: run.snapshot.run_id,
            marker_state: state,
            receipt_state: receipt.state,
          });
        }
        const journal = await this.deps.persistence.readJournal(
          run.session,
          run.snapshot.run_id,
        );
        await this.deps.persistence.writeReceipt(run.session, {
          request_nonce: run.snapshot.request_nonce,
          run_id: run.snapshot.run_id,
          daemon_instance_id:
            receipt?.daemon_instance_id ?? this.daemonInstanceId,
          admitted_at: receipt?.admitted_at ?? run.snapshot.admitted_at,
          admission_state: 'accepted',
          state,
          ended_at: endedAt,
          stop_reason: stopReason ?? null,
          ...(compactResult ? { result: compactResult } : {}),
          ...(activationId && run.snapshot.turn_id
            ? {
                proposal_source_delivery: proposalSessionDelivery({
                  activationId,
                  workspaceId: run.snapshot.workspace_id,
                  sessionId: run.snapshot.session_id,
                  turnId: run.snapshot.turn_id,
                  runId: run.snapshot.run_id,
                  occurredAt: endedAt,
                  journal,
                }),
              }
            : {}),
        });
        if (activationId) {
          this.deps.onProposalSessionDelivery?.(
            run.snapshot.workspace_id,
            run.snapshot.session_id,
            run.snapshot.request_nonce,
          );
        }
      }
      if (
        run.snapshot.kind !== 'compact' &&
        run.snapshot.turn_id &&
        run.session.meta.active_turn?.turn_id === run.snapshot.turn_id
      ) {
        const activeTurn = run.session.meta.active_turn;
        run.session.meta.active_turn = undefined;
        try {
          await run.session.saveMeta();
        } catch (cleanupError) {
          // The terminal marker remains the durable authority, but publication
          // and artifact deletion must wait until the sentinel clear itself is
          // durable. Restore the in-memory value so the retry performs the same
          // fenced clear instead of incorrectly treating it as already done.
          run.session.meta.active_turn = activeTurn;
          throw cleanupError;
        }
      }
      await this.deps.persistence
        .removeJournal(run.session, run.snapshot.run_id)
        .then(() => {
          run.journalPresent = false;
        })
        .catch(async (cleanupError) => {
          await Promise.resolve(
            this.log('warn', 'run.journal_cleanup_deferred', {
              run_id: run.snapshot.run_id,
              error:
                cleanupError instanceof Error
                  ? cleanupError.message
                  : String(cleanupError),
            }),
          ).catch(() => undefined);
        });
      if (run.executeStarted) {
        await this.deps.persistence.removeRun(run.session).catch(
          async (cleanupError) => {
            await Promise.resolve(
              this.log('warn', 'run.marker_cleanup_deferred', {
                run_id: run.snapshot.run_id,
                error:
                  cleanupError instanceof Error
                    ? cleanupError.message
                    : String(cleanupError),
              }),
            ).catch(() => undefined);
          },
        );
      }

      run.completionEffectsPending = true;
      run.snapshot.state = state;
      run.snapshot.ended_at = endedAt;
      run.snapshot.waiting = null;
      if (stopReason) run.snapshot.stop_reason = stopReason;
      if (compactResult) {
        run.snapshot.result = structuredClone(compactResult);
      }
      this.bumpStateGeneration(run);
      this.broadcastState(run);
      await this.publishCompletionEffects(run, state === 'completed');
      run.completionEffectsPending = false;
      await this.releaseSessionSlot(run);
      run.resolveReleased();
      this.retainTerminal(run.snapshot.workspace_id, run.snapshot.run_id);
      if (state === 'completed') {
        run.resolveCompletion({
          state,
          result,
          ...(stopReason ? { stop_reason: stopReason } : {}),
        });
      } else if (state === 'failed') {
        run.resolveCompletion({
          state,
          error: error ?? {
            name: 'Error',
            message: 'run failed',
          },
        });
      } else {
        run.resolveCompletion({
          state,
          stop_reason: stopReason ?? 'cancelled',
        });
      }
      for (const listener of this.releaseListeners) {
        try { listener(cloneSnapshot(run.snapshot)); }
        catch (error) {
          void this.reportError(error, {
            kind: 'turn', workspaceId: run.snapshot.workspace_id,
            sessionId: run.snapshot.session_id, fields: { phase: 'run_released' },
          });
        }
      }
      if (run.terminalRetry) clearTimeout(run.terminalRetry);
      run.terminalRetry = null;
      run.terminalCommitAttempts = 0;
      run.terminalIntent = undefined;
    } catch (err) {
      run.terminalCommitAttempts += 1;
      await Promise.resolve(
        this.log('error', 'run.terminal_commit_failed', {
          run_id: run.snapshot.run_id,
          attempt: run.terminalCommitAttempts,
          error: err instanceof Error ? err.message : String(err),
        }),
      ).catch(() => undefined);
      if (!run.terminalRetry && run.terminalIntent) {
        const backoffDelay = computeBackoffDelay(
          run.terminalCommitAttempts,
          this.retryBackoff,
        );
        const delay = run.terminalDrainOwners > 0
          ? Math.min(backoffDelay, DRAIN_TERMINAL_RETRY_MAX_DELAY_MS)
          : backoffDelay;
        run.terminalRetry = setTimeout(() => {
          run.terminalRetry = null;
          const intent = run.terminalIntent;
          if (!intent || isTerminalState(run.snapshot.state)) return;
          void this.commitTerminal(
            run,
            intent.state,
            intent.stopReason,
            intent.result,
            intent.error,
          );
        }, delay);
      }
    } finally {
      run.terminalCommitting = false;
    }
  }

  private async releaseSessionSlot(run: InternalRun): Promise<void> {
    await this.withSessionLock(run.snapshot.session_id, async () => {
      const state = this.sessionState(run.snapshot.session_id);
      if (state.executing === run.snapshot.run_id) {
        state.executing = null;
        const queuedId = state.queued;
        if (queuedId) {
          const queued = this.runs.get(queuedId);
          if (
            queued &&
            queued.snapshot.state === 'queued' &&
            queued.promotionEligible &&
            !queued.terminalCommitting &&
            queued.snapshot.stop_requested_reason === undefined &&
            state.gate === 'open' &&
            this.workspaceGate(queued.snapshot.workspace_id).state === 'open' &&
            this.globalAccepting
          ) {
            state.queued = null;
            state.executing = queuedId;
            queued.snapshot.state = 'running';
            this.assignExecutionIdentity(queued, state);
            this.bumpStateGeneration(queued);
            this.broadcastState(queued);
            setImmediate(() => void this.executeRun(queued));
          } else if (queued && queued.snapshot.state === 'queued') {
            // A prompt the user stopped while it was still queued gets one
            // execution pass so the message they typed becomes visible history
            // rather than an invisible `queued → cancelled` terminal.
            // That pass never reaches the model, but it does append a
            // conversation line, so's rule that promotion
            // rechecks the gate under the same per-session mutex still applies:
            // if the session is being archived, the workspace is draining, or
            // the daemon is shutting down, there is nothing left to make
            // visible and we must not write behind a closed gate.
            if (
              this.shouldProjectUserCancelledPrompt(queued) &&
              !queued.terminalCommitting &&
              state.gate === 'open' &&
              this.workspaceGate(queued.snapshot.workspace_id).state ===
                'open' &&
              this.globalAccepting
            ) {
              state.queued = null;
              state.executing = queuedId;
              queued.snapshot.state = 'running';
              this.assignExecutionIdentity(queued, state);
              this.bumpStateGeneration(queued);
              this.broadcastState(queued);
              setImmediate(() => void this.executeRun(queued));
            } else {
              void this.commitTerminal(
                queued,
                'cancelled',
                'admission_closed',
              );
            }
          }
        }
      } else if (state.queued === run.snapshot.run_id) {
        state.queued = null;
      }
    });
  }

  private assignExecutionIdentity(
    run: InternalRun,
    state: SessionState,
  ): void {
    run.snapshot.turn_id = prefixedId(
      run.snapshot.kind === 'compact'
        ? 'compact'
        : run.snapshot.kind === 'autoflush'
          ? 'autoflush'
          : 'turn',
    );
    run.snapshot.epoch = ++state.epoch;
    run.snapshot.started_at = new Date().toISOString();
  }

  private bumpStateGeneration(run: InternalRun): void {
    run.snapshot.state_generation += 1;
    this.bumpRunSet(run.snapshot.session_id);
  }

  private broadcastState(run: InternalRun): void {
    const predictedSeq = run.snapshot.last_seq + 1;
    run.broadcaster.emitRunEvent('_a5/run/state', {
      run_id: run.snapshot.run_id,
      session_id: run.snapshot.session_id,
      state: run.snapshot.state,
      state_generation: run.snapshot.state_generation,
      turn_id: run.snapshot.turn_id,
      epoch: run.snapshot.epoch,
      ...(run.snapshot.stop_reason
        ? { stop_reason: run.snapshot.stop_reason }
        : {}),
      ...(run.snapshot.stop_requested_reason
        ? { stop_requested_reason: run.snapshot.stop_requested_reason }
        : {}),
      ...(run.snapshot.result
        ? { result: structuredClone(run.snapshot.result) }
        : {}),
      last_seq: predictedSeq,
    });
  }

  private commitExternal(
    leaseRecord: ExternalLeaseRecord,
    registration: ExternalRunRegistration,
  ):
    | { ok: true }
    | {
        ok: false;
        reason:
          | 'session_archiving'
          | 'session_not_found'
          | 'workspace_closing'
          | 'daemon_shutting_down'
          | 'stale_generation';
      } {
    const lease = leaseRecord.lease;
    if (!this.globalAccepting) {
      return { ok: false, reason: 'daemon_shutting_down' };
    }
    const workspaceGate = this.workspaceGate(lease.workspace_id);
    if (workspaceGate.state !== 'open') {
      return { ok: false, reason: 'workspace_closing' };
    }
    const sessionState = this.sessionState(lease.session_id);
    if (sessionState.gate === 'archived') {
      return { ok: false, reason: 'session_not_found' };
    }
    if (sessionState.gate === 'archiving') {
      return { ok: false, reason: 'session_archiving' };
    }
    if (sessionState.gateGeneration !== lease.session_generation) {
      return { ok: false, reason: 'stale_generation' };
    }
    if (lease.supervisor_session_id) {
      const supervisorState = this.sessionState(lease.supervisor_session_id);
      if (supervisorState.gate === 'archived') {
        return { ok: false, reason: 'session_not_found' };
      }
      if (supervisorState.gate === 'archiving') {
        return { ok: false, reason: 'session_archiving' };
      }
      if (
        supervisorState.gateGeneration !==
        lease.supervisor_session_generation
      ) {
        return { ok: false, reason: 'stale_generation' };
      }
    }
    if (leaseRecord.releasedFlag || leaseRecord.controller.signal.aborted) {
      return { ok: false, reason: 'stale_generation' };
    }
    if (this.externalRuns.has(registration.run_id)) {
      throw new Error(`duplicate external run id: ${registration.run_id}`);
    }
    this.removeLease(leaseRecord);
    leaseRecord.releasedFlag = true;
    leaseRecord.resolveReleased();

    const snapshot: RunSnapshot = {
      run_id: registration.run_id,
      session_id: lease.session_id,
      workspace_id: lease.workspace_id,
      kind: 'autonomous',
      state: registration.state ?? 'queued',
      state_generation: 1,
      turn_id: null,
      epoch: null,
      admitted_at: new Date().toISOString(),
      ...(registration.external_run_id
        ? { external_run_id: registration.external_run_id }
        : {}),
      last_seq: 0,
      tail_first_seq: 1,
      waiting: null,
      subscriber_count: 0,
    };
    let record!: ExternalRecord;
    const broadcaster = new RunBroadcaster(
      {
        runId: snapshot.run_id,
        sessionId: snapshot.session_id,
        initialLastSeq: snapshot.last_seq,
        snapshot: () => cloneSnapshot(record.snapshot),
        onSequence: (lastSeq, firstSeq) => {
          record.snapshot.last_seq = lastSeq;
          record.snapshot.tail_first_seq = firstSeq;
        },
        onSubscriberCount: (count) => {
          record.snapshot.subscriber_count = count;
        },
        requestPermission: async () => ({
          _meta: null,
          outcome: { outcome: 'cancelled' },
        }),
        requestUserInput: async () => ({
          status: 'cancelled',
          answers: {},
          answered_at: new Date().toISOString(),
        }),
      },
      new AbortController().signal,
    );
    record = {
      snapshot,
      registration,
      ...(lease.supervisor_session_id
        ? { supervisorSessionId: lease.supervisor_session_id }
        : {}),
      broadcaster,
      released: registration.released,
      releasedFlag: false,
      cancelRequested: false,
    };
    this.externalRuns.set(snapshot.run_id, record);
    this.bumpRunSet(snapshot.session_id);
    void registration.released.then(
      () => {
        record.releasedFlag = true;
        this.finishExternal(record);
      },
      async (error) => {
        record.releasedFlag = true;
        await Promise.resolve(
          this.log('warn', 'run.external_release_rejected', {
            run_id: record.snapshot.run_id,
            error: error instanceof Error ? error.message : String(error),
          }),
        ).catch(() => undefined);
        this.finishExternal(record);
      },
    );
    return { ok: true };
  }

  private finishExternal(record: ExternalRecord): void {
    if (isTerminalState(record.snapshot.state)) {
      this.retainTerminal(
        record.snapshot.workspace_id,
        record.snapshot.run_id,
      );
      return;
    }
    record.snapshot.state = record.cancelRequested ? 'cancelled' : 'completed';
    record.snapshot.ended_at = new Date().toISOString();
    record.snapshot.state_generation += 1;
    this.bumpRunSet(record.snapshot.session_id);
    record.broadcaster.emitRunEvent('_a5/run/state', {
      run_id: record.snapshot.run_id,
      state: record.snapshot.state,
      state_generation: record.snapshot.state_generation,
      ...(record.snapshot.stop_requested_reason
        ? { stop_reason: record.snapshot.stop_requested_reason }
        : {}),
      last_seq: record.snapshot.last_seq + 1,
    });
    this.retainTerminal(
      record.snapshot.workspace_id,
      record.snapshot.run_id,
    );
  }

  private cancelExternal(record: ExternalRecord, reason: string): void {
    if (record.cancelRequested || isTerminalState(record.snapshot.state)) return;
    record.cancelRequested = true;
    record.snapshot.stop_requested_reason = reason;
    record.snapshot.state_generation += 1;
    this.bumpRunSet(record.snapshot.session_id);
    record.broadcaster.emitRunEvent('_a5/run/state', {
      run_id: record.snapshot.run_id,
      state: record.snapshot.state,
      state_generation: record.snapshot.state_generation,
      stop_requested_reason: reason,
      last_seq: record.snapshot.last_seq + 1,
    });
    void record.registration.cancel(reason);
  }

  private async drainScope(
    selectRuns: () => Array<InternalRun | ExternalRecord>,
    leases: ExternalLeaseRecord[],
    pendingAdmissions: PendingAdmissionRecord[],
    deadline: number,
    reason: string,
  ): Promise<DrainOutcome> {
    const first = await this.drainSelection(
      selectRuns(),
      leases,
      deadline,
      reason,
      pendingAdmissions,
    );
    if (!first.ok) return first;

    // An admission that passed its gate check before the drain began may only
    // publish its run immediately before releasing its pending-admission
    // record. Re-sample once after all such records settle.
    const lateRuns = selectRuns();
    if (lateRuns.length === 0) return first;
    const second = await this.drainSelection(
      lateRuns,
      [],
      deadline,
      reason,
    );
    return second.ok
      ? { ok: true, drained: dedupeDrainTargets([...first.drained, ...second.drained]) }
      : {
          ok: false,
          drained: dedupeDrainTargets([...first.drained, ...second.drained]),
          stuck: second.stuck,
        };
  }

  private async drainSelection(
    runs: Array<InternalRun | ExternalRecord>,
    leases: ExternalLeaseRecord[],
    deadline: number,
    reason: string,
    pendingAdmissions: PendingAdmissionRecord[] = [],
  ): Promise<DrainOutcome> {
    const releaseTerminalDrainHolds = runs
      .filter((run): run is InternalRun => 'interactions' in run)
      .map((run) => this.holdTerminalRetryForDrain(run));
    let statuses: Array<{ target: DrainTarget; done: boolean }>;
    try {
      for (const run of runs) {
        if ('interactions' in run) this.requestCancel(run, reason, deadline);
        else this.cancelExternal(run, reason);
      }
      for (const lease of leases) {
        if (!lease.controller.signal.aborted) lease.controller.abort(reason);
      }

      const targets: Array<{
        target: DrainTarget;
        promise: Promise<void>;
      }> = [
        ...runs.map((run) => ({
          target: {
            kind: 'run' as const,
            run_id: run.snapshot.run_id,
          },
          promise: run.released,
        })),
        ...leases.map((lease) => ({
          target: {
            kind: 'external_admission' as const,
            admission_id: lease.lease.admission_id,
            session_id: lease.lease.session_id,
          },
          promise: lease.released,
        })),
        ...pendingAdmissions.map((admission) => ({
          target: {
            kind: 'external_admission' as const,
            admission_id: admission.admission_id,
            session_id: admission.session_id,
          },
          promise: admission.released,
        })),
      ];
      statuses = await Promise.all(
        targets.map(async ({ target, promise }) => ({
          target,
          done: await waitUntilDeadline(promise, deadline),
        })),
      );
    } finally {
      for (const release of releaseTerminalDrainHolds) release();
    }
    const drained = statuses
      .filter((status) => status.done)
      .map((status) => status.target);
    const stuck = statuses
      .filter((status) => !status.done)
      .map((status) => status.target);
    if (stuck.length > 0) {
      await this.log('error', 'run.drain_timeout', {
        reason,
        stuck,
      });
      return { ok: false, drained, stuck };
    }
    return { ok: true, drained };
  }

  private holdTerminalRetryForDrain(run: InternalRun): () => void {
    run.terminalDrainOwners += 1;
    if (run.terminalRetry) {
      clearTimeout(run.terminalRetry);
      run.terminalRetry = null;
    }
    const intent = run.terminalIntent;
    if (intent && !run.terminalCommitting) {
      void this.commitTerminal(
        run,
        intent.state,
        intent.stopReason,
        intent.result,
        intent.error,
      );
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      run.terminalDrainOwners = Math.max(0, run.terminalDrainOwners - 1);
    };
  }

  private retainTerminal(workspaceId: string, runId: string): void {
    this.modelInputs.delete(runId);
    const run = this.runs.get(runId) ?? this.externalRuns.get(runId);
    if (!run) return;
    const order = (
      this.terminalOrderByWorkspace.get(workspaceId) ?? []
    ).filter((retainedId) => {
      if (retainedId === runId) return false;
      const retained =
        this.runs.get(retainedId) ?? this.externalRuns.get(retainedId);
      if (!retained) return false;
      if (retained.snapshot.session_id !== run.snapshot.session_id) {
        return true;
      }
      this.evictTerminal(retainedId);
      return false;
    });
    order.push(runId);
    while (order.length > this.terminalLimit) {
      this.evictTerminal(order.shift()!);
    }
    this.terminalOrderByWorkspace.set(workspaceId, order);
  }

  private evictTerminal(runId: string): void {
    this.modelInputs.delete(runId);
    const run = this.runs.get(runId);
    if (run && isTerminalState(run.snapshot.state)) {
      run.broadcaster.detachAll();
      this.runs.delete(runId);
      this.bumpRunSet(run.snapshot.session_id);
      return;
    }
    const external = this.externalRuns.get(runId);
    if (external && isTerminalState(external.snapshot.state)) {
      external.broadcaster.detachAll();
      this.externalRuns.delete(runId);
      this.bumpRunSet(external.snapshot.session_id);
    }
  }

  private clearSessionMemory(sessionId: string): void {
    const workspaceIds = new Set<string>();
    for (const [runId, run] of this.runs) {
      if (run.snapshot.session_id === sessionId) {
        workspaceIds.add(run.snapshot.workspace_id);
        run.broadcaster.detachAll();
        this.runs.delete(runId);
        this.modelInputs.delete(runId);
      }
    }
    for (const [runId, run] of this.externalRuns) {
      if (
        run.snapshot.session_id === sessionId ||
        run.supervisorSessionId === sessionId
      ) {
        workspaceIds.add(run.snapshot.workspace_id);
        run.broadcaster.detachAll();
        this.externalRuns.delete(runId);
        this.modelInputs.delete(runId);
      }
    }
    for (const workspaceId of workspaceIds) {
      const retained = this.terminalOrderByWorkspace.get(workspaceId);
      if (!retained) continue;
      const next = retained.filter(
        (runId) =>
          this.runs.has(runId) || this.externalRuns.has(runId),
      );
      if (next.length > 0) this.terminalOrderByWorkspace.set(workspaceId, next);
      else this.terminalOrderByWorkspace.delete(workspaceId);
    }
    this.sessionStates.delete(sessionId);
    this.rememberArchivedSession(sessionId);
  }

  private rememberArchivedSession(sessionId: string): void {
    this.archivedSessionIds.delete(sessionId);
    this.archivedSessionIds.add(sessionId);
    while (this.archivedSessionIds.size > ARCHIVED_SESSION_TOMBSTONE_LIMIT) {
      const oldest = this.archivedSessionIds.values().next().value;
      if (oldest === undefined) break;
      this.archivedSessionIds.delete(oldest);
    }
  }

  private registerPendingAdmission(
    workspaceId: string,
    sessionId: string,
    kind: Exclude<RunKind, 'autonomous'>,
  ): PendingAdmissionRecord {
    let resolveReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    const record: PendingAdmissionRecord = {
      admission_id: prefixedId('admission'),
      workspace_id: workspaceId,
      session_id: sessionId,
      kind,
      released,
      resolveReleased,
    };
    this.pendingAdmissions.set(record.admission_id, record);
    return record;
  }

  private releasePendingAdmission(record: PendingAdmissionRecord): void {
    if (this.pendingAdmissions.delete(record.admission_id)) {
      record.resolveReleased();
    }
  }

  private removeLease(record: ExternalLeaseRecord): void {
    const lease = record.lease;
    this.externalLeases.delete(lease.admission_id);
    removeIndex(
      this.leasesByWorkspace,
      lease.workspace_id,
      lease.admission_id,
    );
    removeIndex(
      this.leasesBySession,
      lease.session_id,
      lease.admission_id,
    );
    if (lease.supervisor_session_id) {
      removeIndex(
        this.leasesBySupervisorSession,
        lease.supervisor_session_id,
        lease.admission_id,
      );
    }
  }

  private leaseRecordsFor(ids: Set<string> | undefined): ExternalLeaseRecord[] {
    if (!ids) return [];
    return [...ids]
      .map((id) => this.externalLeases.get(id))
      .filter((record): record is ExternalLeaseRecord => record !== undefined);
  }

  private leaseRecordsForSessionScope(sessionId: string): ExternalLeaseRecord[] {
    return this.leaseRecordsForSessionScopes(new Set([sessionId]));
  }

  private leaseRecordsForSessionScopes(
    sessionIds: ReadonlySet<string>,
  ): ExternalLeaseRecord[] {
    const ids = new Set<string>();
    for (const sessionId of sessionIds) {
      for (const id of this.leasesBySession.get(sessionId) ?? []) ids.add(id);
      for (const id of this.leasesBySupervisorSession.get(sessionId) ?? []) {
        ids.add(id);
      }
    }
    return this.leaseRecordsFor(ids);
  }

  private assertAdmissionOpen(
    workspaceId: string,
    sessionId: string,
  ): void {
    if (!this.globalAccepting) {
      throw new RunAdmissionError('daemon_shutting_down');
    }
    const workspace = this.workspaceGate(workspaceId);
    if (workspace.state !== 'open') {
      throw new RunAdmissionError('workspace_closing');
    }
    if (this.archivedSessionIds.has(sessionId)) {
      throw new RunAdmissionError('session_not_found');
    }
    const session = this.sessionState(sessionId);
    if (session.gate === 'archiving') {
      throw new RunAdmissionError('session_archiving');
    }
    if (session.gate === 'archived') {
      throw new RunAdmissionError('session_not_found');
    }
  }

  private sessionState(sessionId: string): SessionState {
    let state = this.sessionStates.get(sessionId);
    if (!state) {
      state = {
        executing: null,
        queued: null,
        epoch: 0,
        runSetGeneration: 0,
        gate: 'open',
        gateGeneration: 0,
      };
      this.sessionStates.set(sessionId, state);
    }
    return state;
  }

  private workspaceGate(workspaceId: string): WorkspaceGate {
    let gate = this.workspaceGates.get(workspaceId);
    if (!gate) {
      gate = { state: 'open', generation: 0 };
      this.workspaceGates.set(workspaceId, gate);
    }
    return gate;
  }

  private bumpRunSet(sessionId: string): void {
    this.sessionState(sessionId).runSetGeneration += 1;
  }

  private async withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.sessionLocks.run(sessionId, fn);
  }

  /** Acquire multiple session admission locks in a stable order. */
  private async withSessionLocks<T>(
    sessionIds: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const ordered = [...new Set(sessionIds)].sort();
    const acquire = (index: number): Promise<T> => {
      const sessionId = ordered[index];
      return sessionId === undefined
        ? fn()
        : this.withSessionLock(sessionId, () => acquire(index + 1));
    };
    return acquire(0);
  }

  /**
   * Admission order is receipt(preparing) → journal →
   * receipt(accepted) → in-memory publication. A transient receipt write must
   * therefore keep the admission pending instead of publishing an executable
   * run with only a preparing receipt. Once the journal commit point exists,
   * this retry is intentionally durable rather than rolled back; competing
   * session deletion bounds its wait for this lock by the delete deadline and
   * reports this pending admission as stuck.
 */
  private async promoteReceiptBeforeCommit(
    session: Session,
    receipt: AdmissionReceipt,
    workspaceId: string,
  ): Promise<void> {
    let attempt = 0;
    while (true) {
      try {
        await this.deps.persistence.writeReceipt(session, receipt);
        return;
      } catch (error) {
        attempt += 1;
        await this.reportError(error, {
          kind: 'ipc',
          workspaceId,
          sessionId: session.meta.id,
          fields: {
            phase: 'run_receipt_promotion',
            run_id: receipt.run_id,
            attempt,
          },
        });
        await Promise.resolve(
          this.log('warn', 'run.receipt_promotion_retry', {
            run_id: receipt.run_id,
            attempt,
            error: error instanceof Error ? error.message : String(error),
          }),
        ).catch(() => undefined);
        if (
          !this.globalAccepting ||
          this.workspaceGate(workspaceId).state !== 'open' ||
          this.sessionState(session.meta.id).gate !== 'open'
        ) {
          throw error;
        }
        const delay = computeBackoffDelay(attempt, this.retryBackoff);
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** Deliver session metadata outside run sequencing and EventTail. */
  private async broadcastSessionNotification(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const subscribers = new Map<string, ConnectionRef>();
    for (const run of [...this.runs.values(), ...this.externalRuns.values()]) {
      if (run.snapshot.session_id !== sessionId) continue;
      for (const attachment of run.broadcaster.attachmentsSnapshot()) {
        subscribers.set(
          attachment.connection.connection_id,
          attachment.connection,
        );
      }
    }
    await Promise.all(
      [...subscribers.values()].map(async (connection) => {
        try {
          await connection.connection.extNotification(method, params);
        } catch (error) {
          await Promise.resolve(
            this.log('debug', 'run.delivery_dropped', {
              session_id: sessionId,
              connection_id: connection.connection_id,
              method,
              error: error instanceof Error ? error.message : String(error),
            }),
          ).catch(() => undefined);
        }
      }),
    );
  }

  private reportError(
    error: unknown,
    scope: GuardScope,
  ): void | Promise<void> {
    return this.deps.reportError?.(error, scope);
  }

  /** Proposal evidence is optional to the authoritative run lifecycle. */
  private async proposalActivationIdBestEffort(
    run: InternalRun,
  ): Promise<string | null> {
    if (!this.deps.proposalActivationIdFor) return null;
    try {
      const activationId = this.deps.proposalActivationIdFor(
        run.snapshot.workspace_id,
      );
      if (activationId) return activationId;
      await Promise.resolve(
        this.log('warn', 'proposal.session_source_degraded', {
          workspace_id: run.snapshot.workspace_id,
          session_id: run.snapshot.session_id,
          run_id: run.snapshot.run_id,
          reason: 'activation_unavailable',
        }),
      ).catch(() => undefined);
      return null;
    } catch (error) {
      await this.reportError(error, {
        kind: 'turn',
        workspaceId: run.snapshot.workspace_id,
        sessionId: run.snapshot.session_id,
        fields: {
          phase: 'proposal_session_source_projection',
          run_id: run.snapshot.run_id,
        },
      });
      return null;
    }
  }

  private log(
    level: 'debug' | 'info' | 'warn' | 'error',
    event: string,
    fields: Record<string, unknown>,
  ): void | Promise<void> {
    return this.deps.log?.(level, event, fields);
  }
}

function requiresDrain(run: InternalRun | ExternalRecord): boolean {
  return (
    !isTerminalState(run.snapshot.state) ||
    ('completionEffectsPending' in run && run.completionEffectsPending === true) ||
    ('releasedFlag' in run && !run.releasedFlag)
  );
}

function belongsToSessionScope(
  run: InternalRun | ExternalRecord,
  sessionId: string,
): boolean {
  return (
    run.snapshot.session_id === sessionId ||
    ('supervisorSessionId' in run && run.supervisorSessionId === sessionId)
  );
}

function belongsToSessionScopes(
  run: InternalRun | ExternalRecord,
  sessionIds: ReadonlySet<string>,
): boolean {
  return (
    sessionIds.has(run.snapshot.session_id) ||
    ('supervisorSessionId' in run &&
      run.supervisorSessionId !== undefined &&
      sessionIds.has(run.supervisorSessionId))
  );
}

function dedupeDrainTargets(targets: DrainTarget[]): DrainTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key =
      target.kind === 'run'
        ? `run:${target.run_id}`
        : `admission:${target.admission_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function cloneSnapshot(snapshot: RunSnapshot): RunSnapshot {
  return {
    ...snapshot,
    ...(snapshot.result ? { result: structuredClone(snapshot.result) } : {}),
    waiting: snapshot.waiting
      ? {
          ...snapshot.waiting,
          request: structuredClone(snapshot.waiting.request),
        }
      : null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compactTerminalResult(
  state: 'completed' | 'failed' | 'cancelled',
  result: unknown,
  error: SerializedRunError | undefined,
): Record<string, unknown> {
  if (state === 'completed' && isRecord(result)) return result;
  if (state === 'failed') {
    return { status: 'failed', reason: error?.message ?? 'run failed' };
  }
  return { status: 'failed', reason: 'cancelled' };
}

async function waitUntilDeadline(
  promise: Promise<void>,
  deadline: number,
): Promise<boolean> {
  const remaining = deadline - Date.now();
  return settlesWithin(promise, remaining);
}

function addIndex(
  index: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  const values = index.get(key) ?? new Set<string>();
  values.add(value);
  index.set(key, values);
}

function removeIndex(
  index: Map<string, Set<string>>,
  key: string,
  value: string,
): void {
  const values = index.get(key);
  values?.delete(value);
  if (values?.size === 0) index.delete(key);
}
