import type * as schema from '@agentclientprotocol/sdk';
import { isRecord } from '@a5/sdk';
import { REQUEST_USER_INPUT_UNAVAILABLE_MESSAGE } from '../../prompts.js';
import {
  buildCreateElicitationRequest,
  cancelledUserInputResponse,
  normalizeElicitationResponse,
  type RequestUserInputRuntimeRequest,
  type RequestUserInputRuntimeResponse,
} from '../../react/user-input.js';
import { envNonNegativeInt } from '../../shared/env.js';
import { prefixedId } from '../../shared/ids.js';
import { settlesWithin } from '../../shared/with-timeout.js';
import type {
  AttachmentView,
  RunBroadcaster,
} from './broadcast.js';
import type {
  InteractionRespondResult,
  InteractionResult,
  PendingInteractionSnapshot,
} from './types.js';

export const DEFAULT_RUN_INTERACTION_TIMEOUT_MS = 86_400_000;
export const DEFAULT_RUN_NATIVE_RETIRE_GRACE_MS = 1_000;

interface ActiveNativeDelivery {
  delivery_id: string;
  attachment_id: string;
  attach_generation: number;
  phase: 'active' | 'retiring';
  released: Promise<void>;
  resolveReleased(): void;
}

interface PendingInteraction {
  snapshot: PendingInteractionSnapshot;
  initializing: boolean;
  initialized: Promise<void>;
  resolveInitialized(): void;
  resultChosen: boolean;
  result?: InteractionResult;
  active: ActiveNativeDelivery | null;
  attempted: Set<string>;
  settled: Promise<InteractionResult>;
  resolveSettled(result: InteractionResult): void;
  rejectSettled(error: unknown): void;
  timeout: NodeJS.Timeout | null;
}

interface InteractionDeps {
  runId: string;
  sessionId: string;
  epoch(): number;
  broadcaster: RunBroadcaster;
  onWaiting(snapshot: PendingInteractionSnapshot | null): Promise<void>;
  reportError?(error: unknown, phase: string): void | Promise<void>;
}

export class InteractionCoordinator {
  private pending: PendingInteraction | null = null;
  private readonly answered = new Set<string>();
  private readonly reportedErrors = new WeakSet<object>();
  private readonly interactionTimeoutMs: number;
  private readonly nativeRetireGraceMs: number;

  constructor(private readonly deps: InteractionDeps) {
    this.interactionTimeoutMs =
      envNonNegativeInt('A5_RUN_INTERACTION_TIMEOUT_MS') ??
      DEFAULT_RUN_INTERACTION_TIMEOUT_MS;
    this.nativeRetireGraceMs =
      envNonNegativeInt('A5_RUN_NATIVE_RETIRE_GRACE_MS') ??
      DEFAULT_RUN_NATIVE_RETIRE_GRACE_MS;
  }

  waitingSnapshot(): PendingInteractionSnapshot | null {
    return this.pending?.snapshot ?? null;
  }

  async requestPermission(
    request: schema.RequestPermissionRequest,
  ): Promise<schema.RequestPermissionResponse> {
    const pending = await this.create('permission', request);
    return (await pending.settled).value as schema.RequestPermissionResponse;
  }

  async requestUserInput(
    request: RequestUserInputRuntimeRequest,
  ): Promise<RequestUserInputRuntimeResponse> {
    const attachments = this.deps.broadcaster.attachmentsSnapshot();
    if (
      attachments.length > 0 &&
      !attachments.some(
        (attachment) =>
          attachment.capabilities.a5_run_subscriber ||
          attachment.capabilities.elicitation_form,
      )
    ) {
      throw new Error(REQUEST_USER_INPUT_UNAVAILABLE_MESSAGE);
    }
    const pending = await this.create('user_input', request);
    return (await pending.settled).value as RequestUserInputRuntimeResponse;
  }

  async respond(
    interactionId: string,
    response: unknown,
  ): Promise<InteractionRespondResult> {
    if (this.answered.has(interactionId)) {
      return { accepted: false, reason: 'already_answered' };
    }
    const pending = this.pending;
    if (!pending || pending.snapshot.interaction_id !== interactionId) {
      return { accepted: false, reason: 'stale' };
    }
    if (pending.initializing) {
      await pending.initialized;
      if (this.answered.has(interactionId)) {
        return { accepted: false, reason: 'already_answered' };
      }
      if (
        this.pending !== pending ||
        pending.snapshot.interaction_id !== interactionId
      ) {
        return { accepted: false, reason: 'stale' };
      }
    }
    if (pending.active?.phase === 'active') {
      return { accepted: false, reason: 'native_responder_active' };
    }
    const result = normalizeExtensionResponse(pending.snapshot, response);
    const accepted = await this.choose(pending, result, 'extension');
    return accepted
      ? { accepted: true }
      : { accepted: false, reason: 'already_answered' };
  }

  async cancel(
    via = 'cancelled',
    deadline = Date.now() + this.nativeRetireGraceMs,
  ): Promise<void> {
    let pending = this.pending;
    if (pending?.initializing) {
      await pending.initialized;
      pending = this.pending;
    }
    if (!pending) return;
    const result: InteractionResult =
      pending.snapshot.kind === 'permission'
        ? {
            kind: 'permission',
            value: {
              _meta: null,
              outcome: { outcome: 'cancelled' },
            },
            via,
          }
        : {
            kind: 'user_input',
            value: cancelledUserInputResponse(),
            via,
          };
    await this.choose(pending, result, via, deadline);
    await pending.settled;
  }

  onAttachmentDetached(attachment: AttachmentView): void {
    const pending = this.pending;
    const active = pending?.active;
    if (!pending) return;
    if (!active || active.attachment_id !== attachment.attachment_id) {
      // Detaching the last A5 extension responder may reveal a plain ACP
      // fallback that was deliberately suppressed while A5 owned the card.
      if (!active && !pending.resultChosen) {
        try {
          this.deliver(pending);
        } catch (error) {
          void this.reportError(error, 'interaction_attachment_redelivery');
        }
      }
      return;
    }
    if (active.phase === 'retiring') return;
    // Detaching the subscriber does not prove its native ACP request retired.
    // Close that responder transport and wait (bounded) before selecting a new
    // one. Late callbacks are fenced by delivery identity below.
    active.phase = 'retiring';
    attachment.connection.close('interaction_retired');
    this.observe(
      this.retireDetachedDelivery(pending, active),
      'interaction_detached_delivery_retire',
    );
  }

  onAttachmentAdded(): void {
    if (this.pending && !this.pending.active && !this.pending.resultChosen) {
      try {
        this.deliver(this.pending);
      } catch (error) {
        void this.reportError(error, 'interaction_attachment_delivery');
      }
    }
  }

  private async create(
    kind: PendingInteractionSnapshot['kind'],
    request:
      | schema.RequestPermissionRequest
      | RequestUserInputRuntimeRequest,
  ): Promise<PendingInteraction> {
    if (this.pending) {
      throw new Error('a run cannot own two pending interactions');
    }
    let resolveSettled!: (result: InteractionResult) => void;
    let rejectSettled!: (error: unknown) => void;
    const settled = new Promise<InteractionResult>((resolve, reject) => {
      resolveSettled = resolve;
      rejectSettled = reject;
    });
    // The requestPermission/requestUserInput caller normally awaits this promise,
    // but initialization and cancellation can race before that await is installed.
    // Keep a rejection observer attached without changing the original promise.
    void settled.catch(() => undefined);
    let resolveInitialized!: () => void;
    const initialized = new Promise<void>((resolve) => {
      resolveInitialized = resolve;
    });
    const pending: PendingInteraction = {
      snapshot: {
        interaction_id: prefixedId('ix'),
        run_id: this.deps.runId,
        session_id: this.deps.sessionId,
        kind,
        request,
        created_at: new Date().toISOString(),
        epoch: this.deps.epoch(),
      },
      initializing: true,
      initialized,
      resolveInitialized,
      resultChosen: false,
      active: null,
      attempted: new Set(),
      settled,
      resolveSettled,
      rejectSettled,
      timeout: null,
    };
    this.pending = pending;
    try {
      await this.deps.onWaiting(pending.snapshot);
      this.deps.broadcaster.emitRunEvent('_a5/run/interaction', {
        run_id: this.deps.runId,
        session_id: this.deps.sessionId,
        interaction_id: pending.snapshot.interaction_id,
        kind,
        phase: 'pending',
        request,
      });
      if (this.interactionTimeoutMs > 0) {
        pending.timeout = setTimeout(() => {
          this.observe(this.cancel('timeout'), 'interaction_timeout');
        }, this.interactionTimeoutMs);
        pending.timeout.unref?.();
      }
      this.deliver(pending);
      return pending;
    } catch (error) {
      if (this.pending === pending) this.pending = null;
      throw error;
    } finally {
      pending.initializing = false;
      pending.resolveInitialized();
    }
  }

  private deliver(pending: PendingInteraction): void {
    if (
      this.pending !== pending ||
      pending.resultChosen ||
      pending.active !== null
    ) {
      return;
    }
    const attachments = this.deps.broadcaster
      .attachmentsSnapshot()
      .filter((attachment) => attachment.phase !== 'desynced');
    // A5 extension cards are preferred whenever one is attached. Selecting a
    // plain native responder at the same time would unnecessarily block those
    // cards with `native_responder_active`.
    if (
      attachments.some(
        (attachment) => attachment.capabilities.a5_run_subscriber,
      )
    ) {
      return;
    }
    const candidates = attachments
      // A5 run subscribers receive the durable interaction notification and
      // answer through `_a5/run/respond`. Giving the same attachment a native
      // ACP request would leave an RPC that cannot be cancelled independently;
      // detaching one run would then require closing its shared TCP transport.
      .filter((attachment) => !attachment.capabilities.a5_run_subscriber)
      .filter(
        (attachment) =>
          pending.snapshot.kind === 'permission' ||
          attachment.capabilities.elicitation_form,
      )
      .sort((left, right) => left.attached_order - right.attached_order);
    const candidate = candidates.find((attachment) => {
      const id = deliveryId(attachment, pending.snapshot.interaction_id);
      return !pending.attempted.has(id);
    });
    if (!candidate) return;

    const id = deliveryId(candidate, pending.snapshot.interaction_id);
    pending.attempted.add(id);
    let resolveReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    const delivery: ActiveNativeDelivery = {
      delivery_id: id,
      attachment_id: candidate.attachment_id,
      attach_generation: candidate.attach_generation,
      phase: 'active',
      released,
      resolveReleased,
    };
    pending.active = delivery;

    const nativeRequest =
      pending.snapshot.kind === 'permission'
        ? candidate.connection.connection.requestPermission(
            withInteractionMeta(
              pending.snapshot.request as schema.RequestPermissionRequest,
              pending.snapshot.interaction_id,
              id,
            ),
          )
        : candidate.connection.connection
            .unstable_createElicitation(
              withInteractionMeta(
                buildCreateElicitationRequest(
                  pending.snapshot.request as RequestUserInputRuntimeRequest,
                ),
                pending.snapshot.interaction_id,
                id,
              ),
            )
            .then((response) =>
              normalizeElicitationResponse(
                pending.snapshot.request as RequestUserInputRuntimeRequest,
                response,
              ),
            );

    void nativeRequest.then(
      (value) => {
        delivery.resolveReleased();
        if (pending.active !== delivery || delivery.phase !== 'active') return;
        pending.active = null;
        if (pending.resultChosen) return;
        const result: InteractionResult =
          pending.snapshot.kind === 'permission'
            ? {
                kind: 'permission',
                value: value as schema.RequestPermissionResponse,
                via: 'native',
              }
            : {
                kind: 'user_input',
                value: value as RequestUserInputRuntimeResponse,
                via: 'native',
              };
        this.observe(
          this.choose(pending, result, 'native'),
          'interaction_native_settle',
        );
      },
      () => {
        delivery.resolveReleased();
        if (pending.active !== delivery || delivery.phase !== 'active') return;
        pending.active = null;
        if (!pending.resultChosen) {
          try {
            this.deliver(pending);
          } catch (error) {
            void this.reportError(error, 'interaction_native_redelivery');
          }
        }
      },
    ).catch((error) => this.reportError(error, 'interaction_native_callback'));
  }

  private async retireDetachedDelivery(
    pending: PendingInteraction,
    delivery: ActiveNativeDelivery,
  ): Promise<void> {
    await waitUntil(delivery.released, this.nativeRetireGraceMs);
    if (this.pending !== pending || pending.active !== delivery) return;
    pending.active = null;
    if (!pending.resultChosen) this.deliver(pending);
  }

  private async choose(
    pending: PendingInteraction,
    result: InteractionResult,
    via: string,
    deadline = Date.now() + this.nativeRetireGraceMs,
  ): Promise<boolean> {
    if (pending.resultChosen) return false;
    pending.resultChosen = true;
    pending.result = result;
    if (pending.timeout) clearTimeout(pending.timeout);
    this.answered.add(pending.snapshot.interaction_id);

    try {
      const active = pending.active;
      if (active) {
        active.phase = 'retiring';
        const remaining = Math.max(
          0,
          Math.min(this.nativeRetireGraceMs, deadline - Date.now()),
        );
        const retired = await waitUntil(active.released, remaining);
        if (!retired) {
          const attachment = this.deps.broadcaster
            .attachmentsSnapshot()
            .find(
              (candidate) =>
                candidate.attachment_id === active.attachment_id &&
                candidate.attach_generation === active.attach_generation,
            );
          attachment?.connection.close('interaction_retired');
          await waitUntil(active.released, Math.max(0, deadline - Date.now()));
        }
        if (pending.active === active) pending.active = null;
      }
      // Persist the return to `running` before publishing the settled event.
      // A failed write rejects the engine's wait instead of leaving it pending
      // forever or claiming that the interaction converged durably.
      await this.deps.onWaiting(null);
      this.deps.broadcaster.emitRunEvent('_a5/run/interaction', {
        run_id: this.deps.runId,
        session_id: this.deps.sessionId,
        interaction_id: pending.snapshot.interaction_id,
        kind: pending.snapshot.kind,
        phase: 'settled',
        via,
      });
      pending.resolveSettled(result);
      return true;
    } catch (error) {
      if (this.pending === pending) this.pending = null;
      pending.rejectSettled(error);
      await this.reportError(error, 'interaction_settlement');
      throw error;
    } finally {
      if (this.pending === pending) this.pending = null;
    }
  }

  private observe(promise: Promise<unknown>, phase: string): void {
    void promise.catch((error) => this.reportError(error, phase));
  }

  private async reportError(error: unknown, phase: string): Promise<void> {
    if (typeof error === 'object' && error !== null) {
      if (this.reportedErrors.has(error)) return;
      this.reportedErrors.add(error);
    }
    try {
      if (this.deps.reportError) {
        await this.deps.reportError(error, phase);
        return;
      }
      process.stderr.write(`[${phase}] ${String(error)}\n`);
    } catch (reportError) {
      try {
        process.stderr.write(
          `[${phase}] error reporting failed: ${String(reportError)}; original: ${String(error)}\n`,
        );
      } catch {
        // stderr unavailable
      }
    }
  }
}

function deliveryId(
  attachment: AttachmentView,
  interactionId: string,
): string {
  return `${attachment.attachment_id}#${attachment.attach_generation}@${interactionId}`;
}

function withInteractionMeta<T extends { _meta?: Record<string, unknown> | null }>(
  request: T,
  interactionId: string,
  deliveryIdValue: string,
): T {
  const meta = request._meta ?? {};
  const a5 = isRecord(meta['_a5']) ? meta['_a5'] : {};
  return {
    ...request,
    _meta: {
      ...meta,
      _a5: {
        ...a5,
        interaction_id: interactionId,
        delivery_id: deliveryIdValue,
      },
    },
  };
}

function normalizeExtensionResponse(
  snapshot: PendingInteractionSnapshot,
  response: unknown,
): InteractionResult {
  if (snapshot.kind === 'permission') {
    const value =
      isRecord(response) && isRecord(response['outcome'])
        ? (response as unknown as schema.RequestPermissionResponse)
        : {
            _meta: null,
            outcome: { outcome: 'cancelled' as const },
          };
    return { kind: 'permission', value, via: 'extension' };
  }
  if (
    isRecord(response) &&
    (response['status'] === 'answered' ||
      response['status'] === 'declined' ||
      response['status'] === 'cancelled')
  ) {
    return {
      kind: 'user_input',
      value: response as unknown as RequestUserInputRuntimeResponse,
      via: 'extension',
    };
  }
  if (isRecord(response) && typeof response['action'] === 'string') {
    return {
      kind: 'user_input',
      value: normalizeElicitationResponse(
        snapshot.request as RequestUserInputRuntimeRequest,
        response as unknown as schema.CreateElicitationResponse,
      ),
      via: 'extension',
    };
  }
  return {
    kind: 'user_input',
    value: cancelledUserInputResponse(),
    via: 'extension',
  };
}

async function waitUntil(promise: Promise<void>, ms: number): Promise<boolean> {
  return settlesWithin(promise, ms);
}
