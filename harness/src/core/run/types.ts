import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import type * as schema from '@agentclientprotocol/sdk';
import type { A5Error } from '@a5/sdk';
import type {
  RequestUserInputRuntimeRequest,
  RequestUserInputRuntimeResponse,
} from '../../react/user-input.js';
import type { RuntimeIO } from '../../react/runtime-io.js';

export type RunKind = 'prompt' | 'autoflush' | 'compact' | 'autonomous';

export type RunState =
  | 'queued'
  | 'running'
  | 'waiting_for_user'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const EXECUTING_STATES = [
  'running',
  'waiting_for_user',
  'finalizing',
] as const satisfies readonly RunState[];

export const TERMINAL_STATES = [
  'completed',
  'failed',
  'cancelled',
] as const satisfies readonly RunState[];

export function isExecutingState(state: RunState): boolean {
  return (EXECUTING_STATES as readonly RunState[]).includes(state);
}

export function isTerminalState(state: RunState): boolean {
  return (TERMINAL_STATES as readonly RunState[]).includes(state);
}

export interface AttachmentCapabilities {
  a5_run_subscriber: boolean;
  elicitation_form: boolean;
}

export interface ConnectionRef {
  connection_id: string;
  connection: AgentSideConnection;
  close(reason: 'interaction_retired' | 'server_shutdown'): void;
  capabilities: AttachmentCapabilities;
}

export interface PendingInteractionSnapshot {
  interaction_id: string;
  run_id: string;
  session_id: string;
  kind: 'permission' | 'user_input';
  request: schema.RequestPermissionRequest | RequestUserInputRuntimeRequest;
  created_at: string;
  epoch: number;
}

export interface RunSnapshot {
  run_id: string;
  session_id: string;
  workspace_id: string;
  kind: RunKind;
  state: RunState;
  state_generation: number;
  turn_id: string | null;
  epoch: number | null;
  admitted_at: string;
  started_at?: string;
  ended_at?: string;
  stop_reason?: string;
  stop_requested_reason?: string;
  /** Exact JSON result for daemon-owned compact runs. */
  result?: Record<string, unknown>;
  request_nonce?: string;
  external_run_id?: string;
  last_seq: number;
  tail_first_seq: number;
  waiting: PendingInteractionSnapshot | null;
  subscriber_count: number;
}

export interface RunEvent {
  seq: number;
  method: string;
  params: Record<string, unknown>;
  bytes: number;
}

export interface SerializedRunError {
  name: string;
  message: string;
  stack?: string;
  /** Canonical cross-boundary error retained when the rejection carried one. */
  a5_error?: A5Error;
}

export type RunCompletion<T> =
  | { state: 'completed'; result: T; stop_reason?: string }
  | { state: 'failed'; error: SerializedRunError }
  | { state: 'cancelled'; stop_reason: string };

export interface RunContext {
  runId: string;
  turnId: string;
  epoch: number;
  io: RuntimeIO;
  abort: AbortSignal;
  activeTurnOwner: 'registry';
  /** Persist user-authored steering only after a model call actually consumed it. */
  recordConsumedUserSteering(texts: string[]): Promise<void>;
}

export interface AdmitRunSpec<T> {
  sessionId: string;
  workspaceId: string;
  kind: Exclude<RunKind, 'autonomous'>;
  origin: ConnectionRef | null;
  /** Daemon continuation must not replace a prompt admitted during its async preparation. */
  requireIdle?: boolean;
  /** Continuations inherit currently connected subscribers of the preceding run. */
  inheritSessionSubscribers?: boolean;
  requestNonce?: string;
  admissionPayload?: {
    user_text: string;
    display_text?: string;
    display_context?: unknown;
  };
  execute: (ctx: RunContext) => Promise<T>;
}

export interface AdmittedRun<T> {
  duplicate?: false;
  run_id: string;
  initial_state: 'queued' | 'running';
  completion: Promise<RunCompletion<T>>;
}

export interface AdmissionReceipt {
  request_nonce: string;
  run_id: string;
  daemon_instance_id: string;
  admitted_at: string;
  admission_state: 'preparing' | 'accepted';
  state: RunState;
  ended_at: string | null;
  stop_reason: string | null;
  /** Persisted only for compact so receipt-only reconciliation keeps noop/failure details. */
  result?: Record<string, unknown>;
  /** Durable handoff; terminal receipt and pending delivery are one file. */
  proposal_source_delivery?: {
    activation_id: string;
    workspace_id: string;
    session_id: string;
    turn_id: string;
    run_id: string;
    idempotency_key: string;
    occurred_at: string;
    completed_turns: 1;
    user_text_tokens: number;
    state: 'pending' | 'delivered';
    evidence_id?: string;
  };
}

export interface DuplicateAdmission {
  duplicate: true;
  run_id: string;
  receipt: AdmissionReceipt;
}

export interface AdmissionJournal {
  run_id: string;
  kind: Exclude<RunKind, 'autonomous'>;
  state: RunState;
  admitted_at: string;
  request_nonce?: string;
  daemon_instance_id: string;
  turn_id: string | null;
  user_text?: string;
  consumed_user_steering?: string[];
  display_text?: string;
  display_context?: unknown;
  ended_at?: string;
  stop_reason?: string;
  result?: Record<string, unknown>;
}

export interface PersistedRun {
  run_id: string;
  request_nonce?: string;
  turn_id: string;
  epoch: number;
  kind: Exclude<RunKind, 'autonomous'>;
  state: RunState;
  started_at: string;
  updated_at: string;
  ended_at?: string;
  stop_reason?: string;
  result?: Record<string, unknown>;
  waiting?: {
    interaction_id: string;
    kind: 'permission' | 'user_input';
    title?: string;
  } | null;
}

export type InteractionResult =
  | {
      kind: 'permission';
      value: schema.RequestPermissionResponse;
      via: string;
    }
  | {
      kind: 'user_input';
      value: RequestUserInputRuntimeResponse;
      via: string;
    };

export interface AttachRunResult {
  run: RunSnapshot;
  replay: {
    requested_from_seq: number | null;
    from_seq: number;
    cutover_seq: number;
    events: Array<{ method: string; params: Record<string, unknown> }>;
    truncated: boolean;
    needs_terminal_reload: boolean;
    reload_timing: 'immediate' | 'after_terminal' | null;
  };
  attachment: {
    reused: boolean;
    attachment_id: string;
    attach_generation: number;
    cutover_seq: number;
  };
}

export type RunCancelResult =
  | { cancelled: true }
  | { cancelled: false; reason: 'already_terminal' | 'stale' };

export type InteractionRespondResult =
  | { accepted: true }
  | {
      accepted: false;
      reason: 'already_answered' | 'stale' | 'native_responder_active';
    };

export type DrainTarget =
  | { kind: 'run'; run_id: string }
  | {
      kind: 'external_admission';
      admission_id: string;
      session_id: string;
    };

export type DrainOutcome =
  | { ok: true; drained: DrainTarget[] }
  | { ok: false; drained: DrainTarget[]; stuck: DrainTarget[] };

export type SessionDeleteOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: 'drain_timeout';
      stuck_run_ids: string[];
      stuck_admission_ids: string[];
    };

declare const sessionDeletePermitBrand: unique symbol;
declare const externalAdmissionRollbackPermitBrand: unique symbol;

export interface SessionDeletePermit {
  readonly session_id: string;
  readonly archiving_generation: number;
  readonly [sessionDeletePermitBrand]: true;
}

export interface ExternalAdmissionRollbackPermit {
  readonly admission_id: string;
  readonly workspace_id: string;
  readonly session_id: string;
  readonly session_generation: number;
  /**
   * Present when the session delete generation that revoked this lease owns
   * the eventual directory mutation. Cleanup may retire/drain writers, but
   * must leave rename/rm to the delete callback.
 */
  readonly archiving_generation?: number;
  readonly [externalAdmissionRollbackPermitBrand]: true;
}

export interface ExternalRunRegistration {
  run_id: string;
  external_run_id?: string;
  state?: 'queued' | 'running';
  cancel(reason: string): void | Promise<void>;
  released: Promise<void>;
}

export interface ExternalAdmissionLease {
  admission_id: string;
  workspace_id: string;
  session_id: string;
  session_generation: number;
  supervisor_session_id?: string;
  supervisor_session_generation?: number;
  signal: AbortSignal;
  released: Promise<void>;
  commit(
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
      };
  /**
   * Run preparation cleanup while this lease still owns the open generation,
   * or while the immediately following delete generation is revoking it.
   * Returns false once neither generation still owns the cleanup fence.
 */
  rollback(
    cleanup: (permit: ExternalAdmissionRollbackPermit) => Promise<void>,
  ): Promise<boolean>;
  release(): void;
}
