import type * as schema from '@agentclientprotocol/sdk';
import { isRecord } from '@a5/sdk';
import {
  envPositiveInt,
} from '../../shared/env.js';
import type {
  RequestUserInputRuntimeRequest,
  RequestUserInputRuntimeResponse,
} from '../../react/user-input.js';
import type { RuntimeIO } from '../../react/runtime-io.js';
import type {
  AttachRunResult,
  ConnectionRef,
  RunEvent,
  RunSnapshot,
} from './types.js';

export const DEFAULT_RUN_TAIL_EVENTS = 512;
export const DEFAULT_RUN_TAIL_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ATTACHMENT_QUEUE_EVENTS = 256;
export const DEFAULT_ATTACHMENT_QUEUE_BYTES = 1024 * 1024;

export interface AttachmentView {
  attachment_id: string;
  attach_generation: number;
  connection_id: string;
  connection: ConnectionRef;
  run_id: string;
  capabilities: ConnectionRef['capabilities'];
  phase: 'priming' | 'draining' | 'live' | 'desynced';
  attached_order: number;
}

interface Attachment extends AttachmentView {
  cutover_seq: number;
  last_delivered_seq: number;
  outbound: FifoBuffer<RunEvent>;
  outbound_bytes: number;
  pumping: boolean;
  resyncSent: boolean;
}

interface BroadcasterDeps {
  runId: string;
  sessionId: string;
  initialLastSeq?: number;
  snapshot(): RunSnapshot;
  onSequence(lastSeq: number, tailFirstSeq: number): void;
  onSubscriberCount(count: number): void;
  onDetached?(attachment: AttachmentView): void;
  requestPermission(
    params: schema.RequestPermissionRequest,
  ): Promise<schema.RequestPermissionResponse>;
  requestUserInput(
    params: RequestUserInputRuntimeRequest,
  ): Promise<RequestUserInputRuntimeResponse>;
  sessionNotification?(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void>;
  checkpoint?(checkpoint: {
    type: 'user_message_persisted';
    turn_id: string;
  }): Promise<void>;
}

export class RunBroadcaster implements RuntimeIO {
  readonly abort: AbortSignal;
  private readonly completionEffects: Array<() => Promise<void>> = [];

  afterSuccessfulRun(effect: () => Promise<void>): void {
    this.completionEffects.push(effect);
  }

  takeCompletionEffects(): Array<() => Promise<void>> {
    return this.completionEffects.splice(0);
  }
  private readonly tail = new FifoBuffer<RunEvent>();
  private tailBytes = 0;
  private lastSeq: number;
  private readonly attachments = new Map<string, Attachment>();
  private readonly attachmentGenerations = new Map<string, number>();
  private attachmentOrder = 0;
  private readonly tailEventLimit: number;
  private readonly tailByteLimit: number;
  private readonly queueEventLimit: number;
  private readonly queueByteLimit: number;

  constructor(
    private readonly deps: BroadcasterDeps,
    abort: AbortSignal,
  ) {
    this.abort = abort;
    this.lastSeq = deps.initialLastSeq ?? 0;
    this.tailEventLimit =
      envPositiveInt('A5_RUN_TAIL_EVENTS') ?? DEFAULT_RUN_TAIL_EVENTS;
    this.tailByteLimit =
      envPositiveInt('A5_RUN_TAIL_BYTES') ?? DEFAULT_RUN_TAIL_BYTES;
    this.queueEventLimit =
      envPositiveInt('A5_RUN_ATTACHMENT_QUEUE_EVENTS') ??
      DEFAULT_ATTACHMENT_QUEUE_EVENTS;
    this.queueByteLimit =
      envPositiveInt('A5_RUN_ATTACHMENT_QUEUE_BYTES') ??
      DEFAULT_ATTACHMENT_QUEUE_BYTES;
  }

  readonly requestPermission = (
    params: schema.RequestPermissionRequest,
  ): Promise<schema.RequestPermissionResponse> => {
    return this.deps.requestPermission(params);
  };

  readonly requestUserInput = (
    params: RequestUserInputRuntimeRequest,
  ): Promise<RequestUserInputRuntimeResponse> => {
    return this.deps.requestUserInput(params);
  };

  async sessionUpdate(params: schema.SessionNotification): Promise<void> {
    this.emitRunEvent('session/update', params as unknown as Record<string, unknown>);
  }

  async extNotification(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    this.emitRunEvent(method, params);
  }

  async sessionNotification(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.sessionNotification?.(method, params);
  }

  async runCheckpoint(checkpoint: {
    type: 'user_message_persisted';
    turn_id: string;
  }): Promise<void> {
    await this.deps.checkpoint?.(checkpoint);
  }

  emitRunEvent(method: string, rawParams: Record<string, unknown>): RunEvent {
    const seq = this.lastSeq + 1;
    const params = withRunMeta(rawParams, this.deps.runId, seq);
    const bytes = jsonEncodedByteLength({ method, params });
    const event: RunEvent = { seq, method, params, bytes };
    this.tail.push(event);
    this.tailBytes += bytes;
    this.trimTail();
    const tailFirst = this.tail.first()?.seq ?? seq + 1;
    this.lastSeq = seq;
    this.deps.onSequence(seq, tailFirst);
    for (const attachment of [...this.attachments.values()]) {
      this.enqueue(attachment, event);
    }
    return event;
  }

  addOrigin(connection: ConnectionRef): void {
    const attachment = this.createAttachment(connection, 'live');
    attachment.cutover_seq = this.lastSeq;
    attachment.last_delivered_seq = attachment.cutover_seq;
    this.updateSubscriberCount();
  }

  attach(
    connection: ConnectionRef,
    fromSeq?: number,
  ): AttachRunResult {
    const key = attachmentKey(connection.connection_id, this.deps.runId);
    let attachment = this.attachments.get(key);
    const reused = attachment !== undefined;
    if (!attachment) {
      attachment = this.createAttachment(connection, 'priming');
    } else {
      if (attachment.phase === 'desynced') {
        // Re-arming creates a new attachment generation. Retire any native
        // interaction RPC owned by the old generation before advancing the
        // fence so its late response cannot settle the run.
        this.deps.onDetached?.(attachment);
        attachment.attach_generation += 1;
        this.attachmentGenerations.set(key, attachment.attach_generation);
        attachment.resyncSent = false;
      }
      attachment.phase = 'priming';
      attachment.connection = connection;
      attachment.capabilities = { ...connection.capabilities };
    }

    const snapshot = this.deps.snapshot();
    const cutover = snapshot.last_seq;
    attachment.cutover_seq = cutover;
    const requested = fromSeq ?? null;
    const actualFrom =
      requested === null
        ? cutover + 1
        : Math.max(requested, snapshot.tail_first_seq);
    const events =
      requested === null
        ? []
        : this.tail
            .toArray()
            .filter((event) => event.seq >= actualFrom && event.seq <= cutover)
            .map((event) => ({ method: event.method, params: event.params }));
    const truncated =
      requested !== null && requested < snapshot.tail_first_seq;

    const remainingOutbound = attachment.outbound.toArray().filter(
      (event) => event.seq > cutover,
    );
    attachment.outbound.replace(remainingOutbound);
    attachment.outbound_bytes = remainingOutbound.reduce(
      (total, event) => total + event.bytes,
      0,
    );
    this.updateSubscriberCount();

    const generation = attachment.attach_generation;
    setImmediate(() => {
      const current = this.attachments.get(key);
      if (
        current !== attachment ||
        current.attach_generation !== generation ||
        current.phase !== 'priming'
      ) {
        return;
      }
      current.phase = 'draining';
      this.pump(current);
    });

    return {
      run: this.deps.snapshot(),
      replay: {
        requested_from_seq: requested,
        from_seq: actualFrom,
        cutover_seq: cutover,
        events,
        truncated,
        needs_terminal_reload: truncated || !isTerminal(snapshot.state),
        reload_timing: isTerminal(snapshot.state)
          ? truncated
            ? 'immediate'
            : null
          : 'after_terminal',
      },
      attachment: {
        reused,
        attachment_id: attachment.attachment_id,
        attach_generation: attachment.attach_generation,
        cutover_seq: cutover,
      },
    };
  }

  detachConnection(connectionId: string): void {
    for (const attachment of [...this.attachments.values()]) {
      if (attachment.connection_id === connectionId) this.detach(attachment);
    }
  }

  detachConnectionRun(connectionId: string): boolean {
    const attachment = this.attachments.get(
      attachmentKey(connectionId, this.deps.runId),
    );
    if (!attachment) return false;
    this.detach(attachment);
    return true;
  }

  detachAll(): void {
    for (const attachment of [...this.attachments.values()]) {
      this.detach(attachment);
    }
  }

  attachmentsSnapshot(): AttachmentView[] {
    return [...this.attachments.values()]
      .sort((a, b) => a.attached_order - b.attached_order)
      .map((attachment) => ({
        attachment_id: attachment.attachment_id,
        attach_generation: attachment.attach_generation,
        connection_id: attachment.connection_id,
        connection: attachment.connection,
        run_id: attachment.run_id,
        capabilities: { ...attachment.capabilities },
        phase: attachment.phase,
        attached_order: attachment.attached_order,
      }));
  }

  hasAttachment(attachmentId: string, generation?: number): boolean {
    const attachment = [...this.attachments.values()].find(
      (candidate) => candidate.attachment_id === attachmentId,
    );
    return (
      attachment !== undefined &&
      (generation === undefined || attachment.attach_generation === generation)
    );
  }

  notifyAttachmentState(
    attachmentId: string,
    params: Record<string, unknown>,
  ): void {
    const attachment = [...this.attachments.values()].find(
      (candidate) => candidate.attachment_id === attachmentId,
    );
    if (!attachment) return;
    void attachment.connection.connection
      .extNotification('_a5/run/attachment_state', {
        attachment_id: attachment.attachment_id,
        attach_generation: attachment.attach_generation,
        run_id: this.deps.runId,
        ...params,
      })
      .catch(() => this.detach(attachment));
  }

  private createAttachment(
    connection: ConnectionRef,
    phase: Attachment['phase'],
  ): Attachment {
    const key = attachmentKey(connection.connection_id, this.deps.runId);
    const attachGeneration = (this.attachmentGenerations.get(key) ?? 0) + 1;
    this.attachmentGenerations.set(key, attachGeneration);
    const attachment: Attachment = {
      attachment_id: key,
      attach_generation: attachGeneration,
      connection_id: connection.connection_id,
      connection,
      run_id: this.deps.runId,
      cutover_seq: 0,
      last_delivered_seq: 0,
      phase,
      capabilities: { ...connection.capabilities },
      outbound: new FifoBuffer<RunEvent>(),
      outbound_bytes: 0,
      pumping: false,
      resyncSent: false,
      attached_order: ++this.attachmentOrder,
    };
    this.attachments.set(key, attachment);
    return attachment;
  }

  private enqueue(attachment: Attachment, event: RunEvent): void {
    if (attachment.phase === 'desynced') return;
    if (
      attachment.outbound.length + 1 > this.queueEventLimit ||
      attachment.outbound_bytes + event.bytes > this.queueByteLimit
    ) {
      attachment.outbound.clear();
      attachment.outbound_bytes = 0;
      attachment.phase = 'desynced';
      // Keep the per-attachment single-write invariant: when a socket write is
      // already in flight, the pump's finally sends the local resync control.
      // Deferring the idle case also keeps priming overflow behind the attach
      // response instead of racing a control notification ahead of it.
      if (!attachment.pumping) {
        setImmediate(() => this.sendResync(attachment));
      }
      return;
    }
    attachment.outbound.push(event);
    attachment.outbound_bytes += event.bytes;
    if (attachment.phase === 'live' || attachment.phase === 'draining') {
      this.pump(attachment);
    }
  }

  private pump(attachment: Attachment): void {
    if (attachment.pumping || attachment.phase === 'priming') return;
    const generation = attachment.attach_generation;
    attachment.pumping = true;
    void (async () => {
      try {
        while (
          attachment.attach_generation === generation &&
          attachment.phase !== 'desynced' &&
          attachment.phase !== 'priming' &&
          attachment.outbound.length > 0
        ) {
          const event = attachment.outbound.shift()!;
          attachment.outbound_bytes -= event.bytes;
          await sendRunEvent(attachment.connection, event);
          if (attachment.attach_generation === generation) {
            attachment.last_delivered_seq = event.seq;
          }
        }
        if (
          attachment.attach_generation === generation &&
          attachment.phase === 'draining'
        ) {
          attachment.phase = 'live';
        }
      } catch {
        if (attachment.attach_generation === generation) {
          this.detach(attachment);
        }
      } finally {
        attachment.pumping = false;
        if (attachment.attach_generation !== generation) {
          if (
            attachment.phase !== 'priming' &&
            attachment.phase !== 'desynced' &&
            attachment.outbound.length > 0
          ) {
            this.pump(attachment);
          }
          return;
        }
        if (attachment.phase === 'desynced') {
          this.sendResync(attachment);
          return;
        }
        if (
          attachment.phase !== 'priming' &&
          attachment.outbound.length > 0
        ) {
          this.pump(attachment);
        }
      }
    })();
  }

  private sendResync(attachment: Attachment): void {
    const key = attachmentKey(attachment.connection_id, this.deps.runId);
    if (this.attachments.get(key) !== attachment) return;
    if (
      attachment.phase !== 'desynced' ||
      attachment.resyncSent ||
      attachment.pumping
    ) {
      return;
    }
    const generation = attachment.attach_generation;
    attachment.resyncSent = true;
    attachment.pumping = true;
    void attachment.connection.connection
      .extNotification('_a5/run/attachment_state', {
        attachment_id: attachment.attachment_id,
        attach_generation: generation,
        run_id: this.deps.runId,
        resync: true,
        needs_terminal_reload: true,
      })
      .catch(() => {
        if (attachment.attach_generation === generation) {
          this.detach(attachment);
        }
      })
      .finally(() => {
        if (this.attachments.get(key) !== attachment) return;
        attachment.pumping = false;
        if (
          attachment.phase !== 'priming' &&
          attachment.phase !== 'desynced' &&
          attachment.outbound.length > 0
        ) {
          this.pump(attachment);
        }
      });
  }

  private detach(attachment: Attachment): void {
    const key = attachmentKey(attachment.connection_id, this.deps.runId);
    if (this.attachments.get(key) !== attachment) return;
    this.attachments.delete(key);
    attachment.outbound.clear();
    attachment.outbound_bytes = 0;
    this.updateSubscriberCount();
    this.deps.onDetached?.(attachment);
  }

  private updateSubscriberCount(): void {
    this.deps.onSubscriberCount(this.attachments.size);
  }

  private trimTail(): void {
    while (
      this.tail.length > 0 &&
      (this.tail.length > this.tailEventLimit ||
        this.tailBytes > this.tailByteLimit)
    ) {
      const removed = this.tail.shift()!;
      this.tailBytes -= removed.bytes;
    }
  }
}

/** Array-backed FIFO with an advancing head, avoiding per-event memmove. */
class FifoBuffer<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  push(value: T): void {
    this.items.push(value);
  }

  first(): T | undefined {
    return this.items[this.head];
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const value = this.items[this.head];
    this.items[this.head] = undefined;
    this.head += 1;
    if (this.head >= 1_024) this.compact();
    return value;
  }

  toArray(): T[] {
    return this.items.slice(this.head) as T[];
  }

  replace(values: T[]): void {
    this.items = [...values];
    this.head = 0;
  }

  clear(): void {
    this.items = [];
    this.head = 0;
  }

  private compact(): void {
    this.items = this.items.slice(this.head);
    this.head = 0;
  }
}

function attachmentKey(connectionId: string, runId: string): string {
  return `${connectionId}:${runId}`;
}

function withRunMeta(
  params: Record<string, unknown>,
  runId: string,
  seq: number,
): Record<string, unknown> {
  const meta = isRecord(params['_meta']) ? params['_meta'] : {};
  const oldA5 = isRecord(meta['_a5']) ? meta['_a5'] : {};
  return {
    ...params,
    _meta: {
      ...meta,
      _a5: { ...oldA5, run_id: runId, seq },
    },
  };
}

/** JSON UTF-8 byte length without allocating the serialized event string. */
function jsonEncodedByteLength(value: unknown): number {
  if (value === null) return 4;
  switch (typeof value) {
    case 'string':
      return jsonStringByteLength(value);
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean':
      return value ? 4 : 5;
    case 'undefined':
    case 'function':
    case 'symbol':
      return 0;
    case 'bigint':
      throw new TypeError('Do not know how to serialize a BigInt');
    case 'object': {
      const serializable = value as {
        toJSON?: () => unknown;
      };
      if (typeof serializable.toJSON === 'function') {
        return jsonEncodedByteLength(serializable.toJSON());
      }
      if (Array.isArray(value)) {
        let bytes = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) bytes += 1;
          const item = value[index];
          bytes += item === undefined ? 4 : jsonEncodedByteLength(item);
        }
        return bytes;
      }
      let bytes = 2;
      let written = 0;
      for (const [key, item] of Object.entries(value)) {
        if (
          item === undefined ||
          typeof item === 'function' ||
          typeof item === 'symbol'
        ) {
          continue;
        }
        if (written > 0) bytes += 1;
        bytes += jsonStringByteLength(key) + 1 + jsonEncodedByteLength(item);
        written += 1;
      }
      return bytes;
    }
    default:
      return 0;
  }
}

function jsonStringByteLength(value: string): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes +=
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
          ? 2
          : 6;
    } else if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

async function sendRunEvent(
  connection: ConnectionRef,
  event: RunEvent,
): Promise<void> {
  if (event.method === 'session/update') {
    await connection.connection.sessionUpdate(
      event.params as unknown as schema.SessionNotification,
    );
    return;
  }
  await connection.connection.extNotification(event.method, event.params);
}

function isTerminal(state: RunSnapshot['state']): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}
